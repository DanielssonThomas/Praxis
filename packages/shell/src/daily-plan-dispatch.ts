import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import { workspaceIdSchema } from "@praxis/contracts";
import { ticketIntakeBody, type HermesKanban } from "@praxis/kanban";
import { planResourceConflict, planResourceScope, workerDispatchScope, type ManagedDelegation, type OperationalStore } from "@praxis/state";
import { z } from "zod";
import { previewDay, type DailyPlanView } from "./daily-plan-view.js";
import { planDay, type DayInput, type PlanTicket } from "./daily-plan.js";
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
const authoritySchema = z.strictObject({
  version: z.literal(1), enabled: z.boolean(), workspaceId: workspaceIdSchema,
  zone: z.string().min(1).max(64), opensAt: z.iso.datetime(), closesAt: z.iso.datetime(),
  lane: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
  budget: z.strictObject({ period: localId, currency: z.string().regex(/^[A-Z]{3}$/), allowanceMicros: amount }),
  tickets: z.array(candidateSchema).min(1).max(40),
}).refine(value => new Set(value.tickets.map(ticket => ticket.ticketId)).size === value.tickets.length);
export const dailyPlanDispatchInput = z.strictObject({ ticketId, previewId: z.string().regex(/^[a-f0-9]{64}$/), submissionId: z.uuid() });
type Authority = z.infer<typeof authoritySchema>;
type Candidate = z.infer<typeof candidateSchema>;
type Board = Pick<HermesKanban, "intakeBoard" | "worktreeBoard" | "readIntake" | "observePreparedWorktrees">;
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

function verifiedDependencies(store: OperationalStore, board: Board, workspaceId: ManagedDelegation["workspaceId"], candidates: Candidate[]) {
  const ids = new Set(candidates.flatMap(c => [...c.dependencies ?? [], ...c.integrationGates ?? []]));
  const known = [...ids].flatMap(id => {
    const held = boundTicket(store, board, workspaceId, id);
    const delegation = held && store.managerDelegations.latestHeld(workspaceId, held.slug, held.card);
    const record = delegation && store.workerWorktrees.findRequest(delegation.requestId)?.record;
    if (!held || !record?.adoption || record.adoption.intakeKey !== held.intakeKey || record.native?.taskId !== held.card ||
        record.board !== board.worktreeBoard || record.result?.status !== "complete" || record.result.runId !== record.native.runId) return [];
    return [{ id, record, scope: workerDispatchScope(record) }];
  });
  const snapshots = board.observePreparedWorktrees(known.map(({ scope }) => scope));
  return known.flatMap(({ id, record, scope }) => {
    const proof = snapshots.get(scope.key);
    return proof?.workerSettled && proof.outcome === "completed" && proof.runId === record.native?.runId && proof.taskId === record.native?.taskId ? [id] : [];
  });
}

function dispatchReceipt(store: OperationalStore, workspaceId: ManagedDelegation["workspaceId"], ticket: string,
    bound: NonNullable<ReturnType<typeof boundTicket>>) {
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
  const nativeRun = savedNative?.card === bound.card && savedNative.workerId === worker?.id ? savedNative.runId :
    reservation?.phase !== "reconciled" && worker?.native?.taskId === bound.card ? worker.native.runId : undefined;
  const settled = reservation?.phase === "reconciled" && reservation.proof.disposition === "completed";
  const state = settled ? (nativeRun ? "Native worker settled" : "Settlement recorded")
    : nativeRun ? "Native attempt observed; reservation held"
    : reservation ? "Reconciling native dispatch; reservation held"
    : "Review request recorded in Activity";
  const reason = settled ? (nativeRun ? "Hermes confirmed the exact settled run. The reserved amount was applied to the configured period."
    : "The reservation is settled. Its exact native run is unavailable.")
    : reservation ? "Praxis will keep the lane and budget reserved until it verifies the native outcome."
    : "Review the original held ticket in Activity before the worker can start.";
  return { lane: saved.dailyPlan.hold.workerId, reason, carry: settled ? "None." : "Follow the existing request in Activity.",
    receipt: { requestId: saved.requestId, card: bound.card, ...(nativeRun && { runId: nativeRun }), state } };
}

export function previewDailyDispatch(store: OperationalStore, database: string, board: Board, now = Date.now(), excludeRequestId?: string) {
  const selected = store.workspaces.snapshot().selected;
  if (!selected) return;
  const authority = readAuthority(database, selected.root);
  if (!authority || authority.workspaceId !== selected.id) return;
  const open = Date.parse(authority.opensAt), close = Date.parse(authority.closesAt);
  if (!(close > open) || close - open > 1440 * minutes) return;
  try { new Intl.DateTimeFormat("en", { timeZone: authority.zone }); } catch { return; }
  const current = (now - open) / minutes;
  const profile = store.managerDelegations.profile(selected.id);
  const laneCurrent = profile?.name === authority.lane;
  const { active, spent } = store.dailyPlanReservations.occupancy(authority.budget.period, authority.budget.currency, excludeRequestId);
  const laneHeld = active.some(({ workerId }) => workerId === authority.lane);
  const allowance = BigInt(authority.budget.allowanceMicros);
  const remaining = spent >= allowance ? 0 : Number(allowance - spent);
  const known = authority.tickets.map(candidate => {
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
    const exact = Boolean(bound && heldTicket(board, bound) && checkout && resources);
    const estimate = candidate.costMicros / 1_000_000;
    const planned: PlanTicket = {
      id: candidate.ticketId, repo: candidate.repositoryId, priority: candidate.priority, approved: exact, requires: [],
      dependencies: candidate.dependencies ?? [], integrationGates: candidate.integrationGates, scope,
      forecast: { ranges: { elapsedMinutes: { low: candidate.minutes, high: candidate.minutes } },
        cost: estimate === 0 ? { kind: "local" } : { kind: "priced", currency: authority.budget.currency, range: { low: estimate, high: estimate } } },
    };
    return { candidate, bound, checkout, scope, planned, conflict };
  });
  const verified = verifiedDependencies(store, board, selected.id, authority.tickets);
  const duration = (close - open) / minutes;
  const day: DayInput = { open: 0, close: duration, now: current, workers: laneCurrent ? [{ id: authority.lane, capabilities: [], available: laneHeld ? duration : 0 }] : [],
    tickets: known.filter(({ planned }) => !verified.includes(planned.id)).map(({ planned }) => planned), verified,
    budget: { currency: authority.budget.currency, remaining: remaining / 1_000_000 } };
  const rendered = previewDay(selected.name, open, authority.zone, day);
  const historical = previewDay(selected.name, open, authority.zone, {
    ...day, verified: [], workers: [], tickets: known.filter(({ planned }) => verified.includes(planned.id)).map(({ planned }) => planned),
  }).tickets.map(ticket => ({ ...ticket, lane: authority.lane, decision: "Verified predecessor", reason: "Exact settled native run and verified result observed.",
    blocker: null, carry: "None." }));
  const rows = new Map(planDay(day).map(row => [row.ticketId, row]));
  const opportunities = known.flatMap(({ candidate, bound, checkout, scope, conflict }) => {
    const row = rows.get(candidate.ticketId);
    if (!authority.enabled || !profile || !laneCurrent || laneHeld || conflict || !bound || !checkout ||
        candidate.costMicros > remaining || current < day.open || current >= day.close ||
        row?.workerId !== profile.name || row.earliestStart === null || row.earliestStart > current) return [];
    const { ticketId, repositoryId, checkoutId, base, revision, paths, acceptance } = candidate;
    const hold = { ticketId, repo: repositoryId, workerId: authority.lane, scope,
      budget: { period: authority.budget.period, currency: authority.budget.currency, micros: candidate.costMicros } };
    const draft = { workspaceId: selected.id, repositoryId, checkoutId, base, revision, ownedPaths: paths,
      objective: bound.original.title, acceptance, heldTicket: { board: bound.slug, nativeId: bound.card },
      planned: { previewId: sha([authority, candidate, bound, checkout, profile]), hold, allowance: authority.budget.allowanceMicros } };
    return [draft];
  });
  const view: DailyPlanView = { ...rendered, tickets: [...rendered.tickets, ...historical].map(ticket => {
    const item = known.find(({ candidate }) => candidate.ticketId === ticket.id);
    const bound = item?.bound;
    const recorded = bound && dispatchReceipt(store, selected.id, ticket.id, bound);
    const option = opportunities.find(({ planned }) => planned.hold.ticketId === ticket.id);
    return { ...ticket, title: bound?.original.title ?? ticket.title,
      ...(recorded ? { lane: recorded.lane, decision: recorded.receipt.state, dispatchReceipt: recorded.receipt,
        reason: recorded.reason, blocker: null, carry: recorded.carry } :
        option ? { decision: "Review before dispatch", dispatch: { previewId: option.planned.previewId } } :
        laneHeld ? { lane: authority.lane, decision: "Wait", reason: "The worker lane is reserved by a prior authorized dispatch." } :
        item?.conflict ? { decision: "Wait", reason: `An authorized dispatch holds ${item.conflict.resource}.` } :
        ticket.decision === "Projected start" && { decision: "Preview only",
          reason: authority.enabled ? ticket.reason : "Dispatch is disabled in this workspace." }) };
  }) };
  return { view, opportunities, enabled: authority.enabled };
}

export function requireDailyPlanBinding(store: OperationalStore, database: string, board: Board, record: ManagedDelegation, excludeRequestId?: string) {
  const bound = record.dailyPlan;
  if (!bound) return;
  const fresh = previewDailyDispatch(store, database, board, Date.now(), excludeRequestId)?.opportunities.find(item => item.planned.previewId === bound.previewId);
  if (!fresh || sha(bound) !== sha(fresh.planned) || fresh.repositoryId !== record.repositoryId || fresh.checkoutId !== record.checkoutId ||
      fresh.revision !== record.revision || fresh.base !== record.base || record.heldCard?.card !== fresh.heldTicket.nativeId) {
    throw new ApprovalError("invalidated", "The daily plan, verified checkout, or approved held ticket changed. Review the current plan.");
  }
}
