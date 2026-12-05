import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import { workspaceIdSchema, type TicketForecast } from "@praxis/contracts";
import { ticketIntakeBody, type HermesKanban } from "@praxis/kanban";
import { planResourceConflict, planResourceScope, workerDispatchScope, type ManagedDelegation, type OperationalStore,
  type PreparedWorkerProfile } from "@praxis/state";
import { z } from "zod";
import { formatPlanForecast, previewDay, type DailyNativeRun, type DailyPlanView } from "./daily-plan-view.js";
import { planDay, type DayInput, type PlanTicket } from "./daily-plan.js";
import type { WorkerProfileAuthority } from "./manager-delegation.js";
import { delegationRequest } from "./task-approval.js";

const localId = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const cardId = z.string().regex(/^t_[a-f0-9]{8,64}$/);
const ticketId = z.string().regex(/^[A-Za-z0-9_-]{1,96}:t_[a-f0-9]{8,64}$/);
const amount = z.int().nonnegative();
const text = (limit: number) => z.string().trim().min(1).max(limit).refine(v => !/[\p{Cc}\p{Cf}]/u.test(v));
const candidateSchema = z.strictObject({
  ticketId, repositoryId: z.string().regex(/^repository_[a-f0-9-]{36}$/),
  checkoutId: z.string().regex(/^checkout_[a-f0-9-]{36}$/),
  base: z.string().regex(/^(?:refs\/(?:heads|tags|remotes)\/[A-Za-z0-9._/-]+|[a-f0-9]{40}|[a-f0-9]{64})$/).max(256),
  revision: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  paths: z.array(text(250)).min(1).max(24), acceptance: z.array(text(420)).min(1).max(12),
  contracts: z.array(localId).max(24).optional(), lockfiles: z.array(text(250)).max(24).optional(),
  migrations: z.array(localId).max(24).optional(), exclusiveTests: z.array(localId).max(24).optional(),
  dependencies: z.array(ticketId).max(24).optional(), integrationGates: z.array(ticketId).max(24).optional(),
  priority: z.int().min(-100).max(100), minutes: z.int().min(1).max(1440), costMicros: amount,
});
const lane = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64);
const authorityFields = {
  enabled: z.boolean(), workspaceId: workspaceIdSchema,
  zone: z.string().min(1).max(64), opensAt: z.iso.datetime(), closesAt: z.iso.datetime(),
  budget: z.strictObject({ period: localId, currency: z.string().regex(/^[A-Z]{3}$/), allowanceMicros: amount }),
  tickets: z.array(candidateSchema).min(1).max(40),
};
const authoritySchema = z.discriminatedUnion("version", [
  z.strictObject({ ...authorityFields, version: z.literal(1), lane }),
  z.strictObject({ ...authorityFields, version: z.literal(2),
    lanes: z.array(lane).min(1).max(8).refine(values => new Set(values).size === values.length) }),
]).refine(value => new Set(value.tickets.map(ticket => ticket.ticketId)).size === value.tickets.length);
export const dailyPlanDispatchInput = z.strictObject({ ticketId, previewId: z.string().regex(/^[a-f0-9]{64}$/), submissionId: z.uuid() });
type Authority = z.infer<typeof authoritySchema>;
type Candidate = z.infer<typeof candidateSchema>;
type Board = Pick<HermesKanban, "intakeBoard" | "forecastBoard" | "worktreeBoard" | "readIntake" | "observePreparedWorktrees">;
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const minutes = 60_000;

function readAuthority(database: string, workspaceRoot: string): Authority | undefined {
  const path = join(dirname(database), "daily-plan-dispatch.json");
  const inWorkspace = relative(workspaceRoot, path);
  if (!inWorkspace || (!isAbsolute(inWorkspace) && inWorkspace !== ".." && !inWorkspace.startsWith(".." + sep))) return;
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 96_000 || realpathSync.native(path) !== path) return;
    return authoritySchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch { return; }
}

function dailyPlanLanes(store: OperationalStore, database: string): string[] {
  const selected = store.workspaces.snapshot().selected;
  const authority = selected && readAuthority(database, selected.root);
  return authority?.version === 2 && authority.workspaceId === selected?.id && authority.enabled ? authority.lanes : [];
}

export async function readAuthoritativeDailyPlan(store: OperationalStore, database: string, board: Board,
  workers?: Pick<WorkerProfileAuthority, "qualify" | "matches">) {
  const workspaceId = store.workspaces.snapshot().selected?.id;
  if (!workspaceId) return;
  const profiles = await Promise.all(dailyPlanLanes(store, database).map((name) => workers?.qualify(name)));
  if (store.workspaces.snapshot().selected?.id !== workspaceId) return;
  const qualified = profiles.flatMap((profile) => profile && workers?.matches(profile) ? [profile] : []);
  return previewDailyDispatch(store, database, board, { qualified });
}

function boundTicket(store: OperationalStore, board: Board, workspaceId: string, id: string) {
  const [slug, card] = id.split(":");
  if (slug !== board.intakeBoard || !cardId.safeParse(card).success) return;
  const receipt = store.ticketIntake.confirmedAdoption(slug, card, workspaceId);
  if (!receipt || receipt.original.source) return;
  return { ...receipt, slug, card };
}

function heldTicket(board: Board, bound: NonNullable<ReturnType<typeof boundTicket>>) {
  try {
    const native = board.readIntake(bound.intakeKey, { title: bound.original.title, body: ticketIntakeBody(bound.original) });
    return native?.nativeId === bound.card && native.status === "blocked" && native.assignee === null && !native.started && native.contentMatches;
  } catch { return false; }
}

function estimatedTicket(candidate: Candidate, currency: string, revision?: TicketForecast) {
  // A ticket forecast is not an authoritative price for the exact lane selected by the planner.
  const costMicros = candidate.costMicros;
  const authorized = costMicros / 1_000_000;
  const baseline: NonNullable<PlanTicket["forecast"]> = {
    ranges: { elapsedMinutes: { low: candidate.minutes, high: candidate.minutes } },
    cost: authorized === 0 ? { kind: "local" } : { kind: "priced", currency, range: { low: authorized, high: authorized } },
  };
  const ranges = revision?.ranges.elapsedMinutes || revision?.ranges.activeMinutes ? revision.ranges : baseline.ranges;
  return { costMicros, baseline, revised: revision && { ...baseline, ranges } };
}

function verifiedDependencies(store: OperationalStore, board: Board, workspaceId: ManagedDelegation["workspaceId"], candidates: Candidate[]) {
  const ids = new Set(candidates.flatMap(c => [...c.dependencies ?? [], ...c.integrationGates ?? []]));
  const known = [...ids].flatMap(id => {
    const held = boundTicket(store, board, workspaceId, id);
    const delegation = held && store.managerDelegations.latestHeld(workspaceId, held.slug, held.card);
    const record = delegation && store.workerWorktrees.findRequest(delegation.requestId)?.record;
    if (!held || !record?.adoption || record.adoption.intakeKey !== held.intakeKey || record.native?.taskId !== held.card ||
        record.board !== board.worktreeBoard || record.result?.status !== "complete" || !record.result.sourceIdentity ||
        record.result.runId !== record.native.runId) return [];
    return [{ id, record, scope: workerDispatchScope(record) }];
  });
  const snapshots = board.observePreparedWorktrees(known.map(({ scope }) => scope));
  return known.flatMap(({ id, record, scope }) => {
    const proof = snapshots.get(scope.key);
    return proof?.workerSettled && proof.outcome === "completed" && proof.runId === record.native?.runId && proof.taskId === record.native?.taskId ? [id] : [];
  });
}

function dispatchReceipt(store: OperationalStore, workspaceId: ManagedDelegation["workspaceId"], ticket: string,
    bound: NonNullable<ReturnType<typeof boundTicket>>, attempts?: readonly Pick<DailyNativeRun, "runId" | "startedAt" | "endedAt">[]) {
  const saved = store.managerDelegations.latestHeld(workspaceId, bound.slug, bound.card);
  if (!saved?.dailyPlan || saved.dailyPlan.hold.ticketId !== ticket || saved.heldCard?.intakeKey !== bound.intakeKey) return;
  const worker = store.workerWorktrees.findRequest(saved.requestId)?.record;
  const reservation = store.dailyPlanReservations.get(saved.requestId);
  const action = delegationRequest(store, saved.requestId);
  const rejected = action && store.eventsFor(action.action.id).some(({ details }) => {
    if (details?.type !== "action_lifecycle") return false;
    const step = details.transition;
    return step.stage === "decision" && ["deny", "invalidated", "expired"].includes(step.value.kind) ||
      step.stage === "settlement" && step.value.outcome === "invalidated";
  });
  if ((!reservation && rejected) || (reservation?.phase === "reconciled" && reservation.proof.disposition === "no-start")) return;
  const savedNative = reservation?.phase === "reconciled" ? reservation.proof.native : undefined;
  const exactSaved = savedNative?.card === bound.card && savedNative.workerId === worker?.id ? savedNative : undefined;
  const nativeRun = exactSaved ? exactSaved.runId :
    reservation?.phase !== "reconciled" && worker?.native?.taskId === bound.card ? worker.native.runId : undefined;
  const settled = reservation?.phase === "reconciled" && reservation.proof.disposition === "completed";
  const failed = exactSaved?.outcome === "failed";
  const state = failed ? "Native worker failed" : settled ? (nativeRun ? "Native worker settled" : "Settlement recorded")
    : nativeRun ? "Native attempt observed; reservation held"
    : reservation ? "Reconciling native dispatch; reservation held"
    : "Review request recorded in Activity";
  const reason = failed ? "The exact native run settled with a failure. The lane is available and the reserved budget was applied."
    : settled ? (nativeRun ? "Hermes confirmed the exact settled run. The reserved amount was applied to the configured period."
    : "The reservation is settled. Its exact native run is unavailable.")
    : reservation ? "Praxis will keep the lane and budget reserved until it verifies the native outcome."
    : "Review the original held ticket in Activity before the worker can start.";
  const observed = exactSaved?.startedAt
    ? [...exactSaved.priorAttempts ?? [], { runId: exactSaved.runId, startedAt: exactSaved.startedAt, endedAt: exactSaved.endedAt }]
    : attempts ?? [];
  const runs: DailyNativeRun[] = nativeRun ? observed
    .filter(({ runId }) => BigInt(runId) <= BigInt(nativeRun))
    .map(({ runId, startedAt, endedAt }) => ({ id: `${ticket}/${runId}`, card: bound.card,
      title: bound.original.title, lane: saved.dailyPlan!.hold.workerId, runId, startedAt, ...(endedAt && { endedAt }) })) : [];
  return { lane: saved.dailyPlan.hold.workerId, reason, carry: failed ? "Review the retained failed run." :
    settled ? "None." : "Follow the existing request in Activity.", runs, failed,
    verification: worker?.result?.runId === nativeRun ? worker?.result?.status : undefined,
    receipt: { requestId: saved.requestId, card: bound.card, ...(nativeRun && { runId: nativeRun }), state } };
}

type PreviewOptions = { now?: number; excludeRequestId?: string; qualified?: readonly PreparedWorkerProfile[]; ticket?: string };

export function previewDailyDispatch(store: OperationalStore, database: string, board: Board, {
  now = Date.now(), excludeRequestId, qualified = [], ticket: approvedTicket,
}: PreviewOptions = {}) {
  const selected = store.workspaces.snapshot().selected;
  if (!selected) return;
  const authority = readAuthority(database, selected.root);
  if (!authority || authority.workspaceId !== selected.id) return;
  const open = Date.parse(authority.opensAt), close = Date.parse(authority.closesAt);
  if (!(close > open) || close - open > 1440 * minutes) return;
  try { new Intl.DateTimeFormat("en", { timeZone: authority.zone }); } catch { return; }
  const current = (now - open) / minutes;
  const selectedProfile = store.managerDelegations.profile(selected.id);
  const profiles = authority.version === 1
    ? selectedProfile?.name === authority.lane ? [selectedProfile] : []
    : qualified.filter(profile => authority.lanes.includes(profile.name));
  const profilesByLane = new Map(profiles.map(profile => [profile.name, profile]));
  const { active, spent } = store.dailyPlanReservations.occupancy(authority.budget.period, authority.budget.currency, excludeRequestId);
  const heldLanes = new Set(active.map(({ workerId }) => workerId));
  const allLanesHeld = profiles.length > 0 && profiles.every(profile => heldLanes.has(profile.name));
  const allowance = BigInt(authority.budget.allowanceMicros);
  const remaining = spent >= allowance ? 0 : Number(allowance - spent);
  const candidates = approvedTicket ? authority.tickets.filter(candidate => candidate.ticketId === approvedTicket) : authority.tickets;
  const known = candidates.map(candidate => {
    const bound = boundTicket(store, board, selected.id, candidate.ticketId);
    const checkout = store.workspaces.registeredCheckout(selected.id, candidate.repositoryId, candidate.checkoutId);
    const scope = { paths: candidate.paths, contracts: candidate.contracts, lockfiles: candidate.lockfiles, migrations: candidate.migrations,
      exclusiveTests: candidate.exclusiveTests };
    const resources = planResourceScope(scope);
    const conflict = resources && active.flatMap(other => {
      const currentScope = planResourceScope(other.scope);
      if (!currentScope) return [];
      const resource = planResourceConflict(resources, currentScope, other.repo === candidate.repositoryId, true);
      return resource ? [resource] : [];
    })[0];
    const revision = authority.version === 2 && bound && board.forecastBoard
      ? store.ticketForecasts.history({ board: board.forecastBoard, cardId: bound.card }).at(-1) : undefined;
    const estimate = estimatedTicket(candidate, authority.budget.currency, revision);
    const exact = Boolean(bound && heldTicket(board, bound) && checkout && resources);
    const planned: PlanTicket = {
      id: candidate.ticketId, repo: candidate.repositoryId, priority: candidate.priority, approved: exact && !conflict, requires: [],
      dependencies: candidate.dependencies ?? [], integrationGates: candidate.integrationGates, scope,
      forecast: estimate.baseline,
    };
    return { candidate, bound, checkout, scope, planned, conflict, revision, estimate };
  });
  const verified = verifiedDependencies(store, board, selected.id, authority.tickets);
  const duration = (close - open) / minutes;
  const day: DayInput = { open: 0, close: duration, now: current,
    workers: profiles.map(profile => ({ id: profile.name, capabilities: [], available: heldLanes.has(profile.name) ? duration : 0 })),
    tickets: known.filter(({ planned }) => !verified.includes(planned.id)).map(({ planned }) => planned), verified,
    budget: { currency: authority.budget.currency, remaining: remaining / 1_000_000 } };
  const revisions = new Map(known.flatMap(({ candidate, estimate }) => estimate.revised ? [[candidate.ticketId, estimate.revised]] : []));
  const rendered = previewDay(selected.name, open, authority.zone, day, revisions);
  const historical = previewDay(selected.name, open, authority.zone, {
    ...day, verified: [], workers: [], tickets: known.filter(({ planned }) => verified.includes(planned.id)).map(({ planned }) => planned),
  }).tickets.map(ticket => ({ ...ticket, decision: "Verified predecessor", reason: "Exact settled native run and verified result observed.",
    blocker: null, carry: "None." }));
  const rows = new Map(planDay({ ...day, tickets: day.tickets.map(ticket =>
    revisions.has(ticket.id) ? { ...ticket, forecast: revisions.get(ticket.id)! } : ticket) }).map(row => [row.ticketId, row]));
  const opportunities = known.flatMap(({ candidate, bound, checkout, scope, conflict, revision: forecastRevision, estimate }) => {
    const row = rows.get(candidate.ticketId);
    const profile = row?.workerId && profilesByLane.get(row.workerId);
    if (!authority.enabled || !profile || heldLanes.has(profile.name) || conflict || !bound || !checkout ||
        estimate.costMicros > remaining || current < day.open || current >= day.close ||
        row?.workerId !== profile.name || row.earliestStart === null || row.earliestStart > current) return [];
    const { ticketId, repositoryId, checkoutId, base, revision, paths, acceptance } = candidate;
    const hold: NonNullable<ManagedDelegation["dailyPlan"]>["hold"] = { ticketId, repo: repositoryId, workerId: profile.name, scope,
      budget: { period: authority.budget.period, currency: authority.budget.currency, micros: estimate.costMicros } };
    const draft = { workspaceId: selected.id, repositoryId, checkoutId, base, revision, ownedPaths: paths,
      objective: bound.original.title, acceptance, heldTicket: { board: bound.slug, nativeId: bound.card },
      planned: { previewId: authority.version === 1 ? sha([authority, candidate, bound, checkout, profile])
        : sha([2, authority.workspaceId, authority.zone, authority.opensAt, authority.closesAt, hold.budget,
          candidate, forecastRevision?.revision, bound, checkout, profile]), hold, allowance: authority.budget.allowanceMicros,
        ...(authority.version === 2 && { version: 2 as const, profileIdentity: profile.identity }) }, profile };
    return [draft];
  });
  const journals = new Map(known.map(item => [item.candidate.ticketId, {
    scopeDigest: sha([item.candidate.paths, item.candidate.contracts, item.candidate.lockfiles, item.candidate.migrations,
      item.candidate.exclusiveTests, item.candidate.base, item.candidate.revision, item.candidate.acceptance,
      item.candidate.integrationGates, item.candidate.dependencies]),
    forecastRevision: item.revision?.revision ?? null, outcome: "",
  }]));
  const exactRuns = authority.version === 2 ? known.flatMap(({ bound }) => {
    const saved = bound && store.managerDelegations.latestHeld(selected.id, bound.slug, bound.card);
    const worktree = saved?.dailyPlan && store.workerWorktrees.findRequest(saved.requestId)?.record;
    if (!bound || !worktree?.adoption || worktree.source.workspaceId !== selected.id || worktree.board !== board.worktreeBoard ||
        worktree.adoption.card !== bound.card || worktree.adoption.intakeKey !== bound.intakeKey ||
        worktree.native?.taskId !== bound.card) return [];
    return [{ card: bound.card, scope: workerDispatchScope(worktree) }];
  }) : [];
  const observations = board.observePreparedWorktrees(exactRuns.map(({ scope }) => scope));
  const attempts = new Map(exactRuns.flatMap(({ card, scope }) => {
    const proof = observations.get(scope.key);
    return proof?.taskId === card && proof.attempts ? [[card, proof.attempts]] : [];
  }));
  const receipts = new Map(known.flatMap(item => {
    const recorded = item.bound && dispatchReceipt(store, selected.id, item.candidate.ticketId, item.bound, attempts.get(item.bound.card));
    if (!recorded) return [];
    journals.get(item.candidate.ticketId)!.outcome = JSON.stringify([recorded.receipt.runId, recorded.receipt.state, recorded.verification,
      recorded.runs]);
    return [[item.candidate.ticketId, recorded] as const];
  }));
  const view: DailyPlanView = { ...rendered, tickets: [...rendered.tickets, ...historical].map(ticket => {
    const item = known.find(({ candidate }) => candidate.ticketId === ticket.id);
    const bound = item?.bound;
    const recorded = receipts.get(ticket.id);
    const option = opportunities.find(({ planned }) => planned.hold.ticketId === ticket.id);
    const gate = item?.planned.integrationGates?.find(dependency => !verified.includes(dependency));
    const gateName = gate && (known.find(candidate => candidate.candidate.ticketId === gate)?.bound?.original.title ?? gate);
    const gateReview = gate && receipts.get(gate)?.verification;
    const gateFailed = gate && receipts.get(gate)?.failed;
    return { ...ticket, title: bound?.original.title ?? ticket.title, ...(item?.revision && { revised: formatPlanForecast(item.revision) }),
      ...(recorded ? { lane: recorded.lane, decision: recorded.receipt.state, dispatchReceipt: recorded.receipt,
        reason: recorded.reason, blocker: null, carry: recorded.carry } :
        option ? { decision: "Review before dispatch", dispatch: { previewId: option.planned.previewId } } :
        gate ? { decision: "Wait", blocker: gate, reason: gateFailed
          ? `Integration evidence required. The exact native run for ${gateName} failed.`
          : gateReview === "review_required" || gateReview === "interrupted"
          ? `Integration evidence required. Verification for ${gateName} needs review.`
          : gateReview === "verifying" ? `Integration evidence required. Verification for ${gateName} is in progress.`
          : "Integration evidence required." } :
        allLanesHeld ? { ...(authority.version === 1 && { lane: authority.lane }), decision: "Wait",
          reason: "The worker lane is reserved by a prior authorized dispatch." } :
        item?.conflict ? { decision: "Wait", reason: `An authorized dispatch holds ${item.conflict.resource}.` } :
        ticket.decision === "Projected start" && { decision: "Preview only",
          reason: authority.enabled ? ticket.reason : "Dispatch is disabled in this workspace." }) };
  }) };
  if (authority.version === 2) {
    view.timeline = [...receipts.values()].flatMap(({ runs }) => runs)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  }
  const journal = authority.version === 2 && !approvedTicket ? {
    scope: { workspaceId: selected.id, board: board.intakeBoard, period: authority.budget.period, opensAt: authority.opensAt },
    entries: view.tickets.map(({ id, title, lane, decision, reason, finish, carry }) => ({
      id, title, lane, decision, reason, finish, carry, ...journals.get(id)!,
    })),
  } : undefined;
  return { workspaceId: selected.id, view, opportunities, enabled: authority.enabled, journal,
    window: { workspaceId: selected.id, opensAt: authority.opensAt, closesAt: authority.closesAt } };
}

export type DailyDispatchDraft = NonNullable<ReturnType<typeof previewDailyDispatch>>["opportunities"][number];

export function requireDailyPlanScope(store: OperationalStore, database: string, board: Board, bound: DailyDispatchDraft["planned"],
  approved: Pick<DailyDispatchDraft, "repositoryId" | "checkoutId" | "base" | "revision" | "profile"> & { card?: string },
  excludeRequestId?: string) {
  const fresh = previewDailyDispatch(store, database, board, { excludeRequestId, ...(bound.version === 2 && {
    qualified: [approved.profile], ticket: bound.hold.ticketId,
  }) })?.opportunities.find(item => item.planned.previewId === bound.previewId);
  if (!fresh || sha(bound) !== sha(bound.version === 2 ? { ...fresh.planned, allowance: bound.allowance } : fresh.planned) ||
      fresh.repositoryId !== approved.repositoryId || fresh.checkoutId !== approved.checkoutId ||
      fresh.revision !== approved.revision || fresh.base !== approved.base || approved.card !== fresh.heldTicket.nativeId) {
    throw new ApprovalError("invalidated", "The daily plan, verified checkout, or approved held ticket changed. Review the current plan.");
  }
  return fresh.planned.allowance;
}

export function requireDailyPlanBinding(store: OperationalStore, database: string, board: Board, record: ManagedDelegation, excludeRequestId?: string) {
  if (record.dailyPlan) return requireDailyPlanScope(store, database, board, record.dailyPlan,
    { ...record, card: record.heldCard?.card }, excludeRequestId);
}
