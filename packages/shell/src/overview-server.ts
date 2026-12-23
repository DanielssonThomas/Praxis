import { createHash } from "node:crypto";
import { readDailyPlan } from './daily-plan/view.js';
import { attemptPreference, inspectAttempt } from "./worker/overview-attempts.js";
import { dailyPlanDispatchInput } from "./daily-plan/dispatch.js";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { ApprovalError, recordedAttemptActivity } from "@praxis/approvals";
import type { ApprovalActivity } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { principalIdSchema, runtimeSessionSnapshotSchema, taskIdSchema, usageSchema, workerAssignmentSchema } from "@praxis/contracts";
import type { RuntimeSessionSnapshot, Usage } from "@praxis/contracts";
import { HermesRuntime, HermesRuntimeError } from "@praxis/hermes-runtime";
import type { HermesAssignment } from "@praxis/hermes-runtime";
import { mcpAuthoritySchema } from "@praxis/mcp";
import type { McpGrant } from "@praxis/mcp";
import { OperationalStore, OperationalStoreError } from "@praxis/state";
import type { ManagerBriefingDependencies } from "./manager/models/briefing.model.js";
import { existingDailyPlanReview } from "./manager/delegation.js";
import { resolveManagerResource, unavailableManagerResources } from "./manager/resources.js";
import type { ManagerReference, ManagerWorkspaceAccess } from "./manager/models/resources.model.js";
import { SessionControlError, SessionControlService } from "./session-control.js";
import type { ControlBinding } from "./models/session-control.model.js";
import type {
  PaneRuntime,
  LoadWorktrees,
  OverviewPane,
  OverviewProjection,
  OverviewView,
  LoadCodex,
  OverviewOptions,
  AssignmentObservation,
  DailyDispatchRoute,
} from "./models/overview-server.model.js";
export type { OverviewPane, OverviewProjection } from "./models/overview-server.model.js";

const overviewPath = "/api/overview";
const paneLimit = 10;
const maximumPage = 0xffff_ffff;
const invalidPage = "Supply a positive whole Overview page number.";
const settledStatuses = new Set<RuntimeSessionSnapshot["status"]>(["completed", "failed", "stopped", "interrupted"]);

function saveSettledUsage(store: OperationalStore, status: RuntimeSessionSnapshot["status"], usage: Usage) {
  if (usage.metering !== "reported" || !settledStatuses.has(status)) return;
  try {
    store.recordUsageObservation(usage, new Date().toISOString());
  } catch (error) {
    return error instanceof OperationalStoreError && error.code === "identity_conflict"
      ? "A local record conflicts with this Reports measurement."
      : "Could not save runtime usage to Reports.";
  }
}

function assignmentsFor(grants: McpGrant[]): ControlBinding[] {
  const registered = new Map<string, ControlBinding>();
  const conflicting = new Set<string>();
  for (const grant of grants) {
    for (const { sessionId, assignment, operatorCanTakeover } of grant.sessions) {
      if (assignment === undefined) continue;
      const prior = registered.get(sessionId);
      if (prior !== undefined && (prior.assignment.runId !== assignment.runId || prior.assignment.taskId !== assignment.taskId)) {
        conflicting.add(sessionId);
      }
      registered.set(sessionId, { assignment, enabled: prior?.enabled === true || operatorCanTakeover === true });
    }
  }
  return [...registered.values()].filter(({ assignment }) => !conflicting.has(assignment.sessionId));
}

function assignmentKey({ taskId, sessionId, runId }: HermesAssignment) {
  return JSON.stringify([taskId, sessionId, runId]);
}

function isPageNumber(page: number): boolean {
  return Number.isInteger(page) && page >= 1 && page <= maximumPage;
}

function readPage(query: string): { page: number; view?: OverviewView; taskId?: string } | undefined {
  const params = new URLSearchParams(query);
  if ([...params.keys()].some(key => !["page", "view", "taskId"].includes(key) || params.getAll(key).length !== 1)) return;
  const taskId = params.get("taskId") ?? undefined;
  if (taskId !== undefined && (params.has("view") || !taskIdSchema.safeParse(taskId).success)) return;
  const view = params.get("view");
  if (view !== null && view !== "active" && view !== "attention" && view !== "history") return;
  const value = params.get("page");
  if (value !== null && !/^[1-9][0-9]{0,9}$/.test(value)) return;
  const page = value === null ? 1 : Number(value);
  return isPageNumber(page) ? { page, taskId, view: view ?? undefined } : undefined;
}

function classifyPane(pane: OverviewPane, prepared?: { view: OverviewView; reason: string }): { view: OverviewView; reason: string } {
  if (pane.control.mode !== "read_only" || pane.control.guidance === "pending" || pane.control.guidance === "uncertain") {
    return { view: "attention", reason: "Session control requires resolution." };
  }
  if (prepared) return prepared;
  if (pane.runtime.availability === "unavailable") return { view: "attention", reason: pane.runtime.reason };
  const { status } = pane.runtime.snapshot;
  if (status === "running") return { view: "active", reason: "The worker is running." };
  if (pane.usageNotice) return { view: "attention", reason: pane.usageNotice };
  if (status === "completed" || status === "stopped") return { view: "history", reason: "The attempt has settled." };
  return { view: "attention", reason: `The worker state is ${status.replaceAll("_", " ")}.` };
}

async function readOptionalSource<T>(load?: () => Promise<readonly T[]>): Promise<{
  availability: "available" | "unavailable" | "unconfigured"; entries: readonly T[];
}> {
  if (!load) return { availability: "unconfigured", entries: [] };
  try {
    return { availability: "available", entries: await load() };
  } catch {
    return { availability: "unavailable", entries: [] };
  }
}

export class OverviewService {
  readonly #observations = new Map<string, AssignmentObservation>();
  readonly #pending = new Map<string, Promise<OverviewProjection>>();
  readonly #options: OverviewOptions;

  constructor(options: OverviewOptions) {
    this.#options = options;
  }

  async changeAttempt(input: unknown, authorize: () => void = () => {}): Promise<boolean> {
    const parsed = attemptPreference.safeParse(input);
    const { store, observeAttempt, preferenceActivity } = this.#options;
    if (!parsed.success || !observeAttempt || !preferenceActivity) return false;
    const { workspaceId, requestId, revision, dismissed, evidence } = parsed.data;
    if (store.workspaces.snapshot().selected?.id !== workspaceId || store.managerDelegations.request(requestId)?.workspaceId !== workspaceId)
      return false;
    const current = await observeAttempt(workspaceId, requestId);
    if (!current || current.requestId !== requestId) return false;
    const valid = () => {
      authorize();
      const request = store.managerDelegations.request(requestId);
      if (request?.workspaceId !== workspaceId) return false;
      const activity = preferenceActivity(store, new Set([request.taskId, request.sessionId]));
      if (!activity) return false;
      const observed = inspectAttempt(store, workspaceId, current, activity)?.preference;
      return observed?.evidence === evidence && observed.dismissed !== dismissed;
    };
    // Prime the lazy stores outside the transaction, then compare again under the write lock.
    return valid() && store.overviewPreferences.change(workspaceId, requestId, revision, dismissed, evidence, valid);
  }

  rememberCompletion(assignment: HermesAssignment, snapshot: RuntimeSessionSnapshot) {
    // HermesRuntime has already checked the native run ID and its scoped native session.
    if (snapshot.status === "completed" && snapshot.taskId === assignment.taskId && snapshot.sessionId === assignment.sessionId) {
      this.#observations.set(assignmentKey(assignment), { completed: true });
    }
  }

  list(requestedPage = 1, view?: OverviewView, taskId?: string): Promise<OverviewProjection> {
    if (!isPageNumber(requestedPage)) return Promise.reject(new RangeError(invalidPage));
    if (view !== undefined && !["active", "attention", "history"].includes(view)) return Promise.reject(new RangeError("Invalid Overview view."));
    if (taskId !== undefined && (view || !taskIdSchema.safeParse(taskId).success))
      return Promise.reject(new RangeError("Supply one task ID without an Overview view."));
    const key = JSON.stringify([requestedPage, view, taskId]);
    const pending = this.#pending.get(key);
    if (pending !== undefined) return pending;
    const read = this.#project(requestedPage, view, taskId).finally(() => { this.#pending.delete(key); });
    this.#pending.set(key, read);
    return read;
  }

  async #project(requestedPage: number, view?: OverviewView, targetTask?: string): Promise<OverviewProjection> {
    const { store, loadGrants, loadActivity, loadCodex, loadWorktrees, managerPrincipal, controls } = this.#options;
    const grants = await loadGrants();
    const hermes = assignmentsFor(grants).flatMap((binding) => {
      const { assignment } = binding;
      const session = store.getSession(assignment.sessionId);
      const task = store.getTask(assignment.taskId);
      return session !== undefined && task !== undefined && session.taskId === task.id
        ? [{ kind: "hermes" as const, binding, assignment, session, task, key: assignmentKey(assignment) }] : [];
    });
    const seen = new Set(hermes.map(({ session }) => session.id));
    const codexSource = await readOptionalSource(loadCodex);
    const codex = codexSource.entries.flatMap((entry) => {
      if (targetTask && entry.assignment?.taskId !== targetTask) return [];
      const assignment = workerAssignmentSchema.safeParse(entry.assignment);
      const snapshot = runtimeSessionSnapshotSchema.safeParse(entry.observation.snapshot);
      const usage = usageSchema.safeParse(entry.observation.usage);
      if (!assignment.success || assignment.data.runtime !== "codex" || !snapshot.success || !usage.success) return [];
      const { taskId, sessionId, runId } = assignment.data;
      const session = store.getSession(sessionId);
      const task = store.getTask(taskId);
      if (session?.taskId !== taskId || task === undefined || seen.has(sessionId) || snapshot.data.taskId !== taskId
        || snapshot.data.sessionId !== sessionId || usage.data.sessionId !== sessionId || usage.data.id !== `usage_${runId}`) return [];
      seen.add(sessionId);
      const usageNotice = saveSettledUsage(store, snapshot.data.status, usage.data);
      if (!view && snapshot.data.status === "completed" && !usageNotice) return [];
      return [{ kind: "codex" as const, task, session, runId, snapshot: snapshot.data, usage: usage.data, usageNotice }];
    });
    const worktreeSource = await readOptionalSource(loadWorktrees);
    const worktrees = worktreeSource.entries.flatMap((entry) => {
      if (targetTask && (entry.taskId !== targetTask || entry.snapshot.taskId !== targetTask ||
          entry.snapshot.sessionId !== entry.sessionId)) return [];
      const task = store.getTask(entry.taskId);
      const session = store.getSession(entry.sessionId);
      if (!task || session?.taskId !== task.id || seen.has(session.id)) return [];
      seen.add(session.id);
      if (!view && !targetTask && entry.retired) return [];
      return [{ kind: "worktree" as const, task, session, ...entry }];
    });
    // Keep all grant keys for cursor revocation, but only inspect the requested task.
    const relevant = targetTask ? hermes.filter(entry => entry.task.id === targetTask) : hermes;
    const activeHermes = relevant.filter(({ key, binding }) =>
      !this.#observations.get(key)?.completed || controls.view(binding, false).mode !== "read_only");
    const eligible = [...(view ? hermes : activeHermes), ...codex, ...worktrees];
    const count = Math.max(1, Math.ceil(eligible.length / paneLimit));
    const number = Math.min(requestedPage, count);
    const offset = (number - 1) * paneLimit;
    const page = { number, count };

    const active = new Set(hermes.map(({ key }) => key));
    for (const key of this.#observations.keys()) {
      if (!active.has(key)) this.#observations.delete(key);
    }
    const managed = view && worktrees.some(pane => pane.managedWorkspace);
    const selectedWorkspace = managed ? store.workspaces.snapshot().selected?.id : undefined;
    const registered = view ? eligible.filter(pane => pane.kind !== "worktree" || !pane.managedWorkspace || pane.managedWorkspace === selectedWorkspace)
      : eligible.slice(offset, offset + paneLimit);

    const manager = managerPrincipal && grants.find(grant => grant.principalId === managerPrincipal);
    let association: OverviewProjection["association"] = {
      available: false, reason: "Manager highlights are off. Open Activity to review pending requests.",
    };
    const unavailable = { available: false as const, reason: "Manager activity is unavailable. Check System health and try again." };
    let reviews: ApprovalActivity[] | undefined;
    // Managed attempts need Activity for their own reviews even without a Manager badge.
    if (loadActivity && (manager || managed)) {
      try { reviews = await loadActivity(); }
      catch { association = unavailable; }
    }

    const panes = await Promise.all(registered.map(async (pane): Promise<OverviewPane> => {
      const { session, task } = pane;
      const ticket = store.linkedTaskIssue(task.id) ?? task.id;
      let observed: PaneRuntime;
      let control: OverviewPane["control"];
      let worker: OverviewPane["worker"];
      if (pane.kind === "codex") {
        observed = { availability: "available", snapshot: pane.snapshot, usage: pane.usage };
        control = {
          mode: "read_only", canTakeover: false, canGuide: false, canReturn: false, guidance: "none",
          unavailableReason: "Takeover, guidance, and handback are unavailable for this Codex worker.",
        };
        worker = { runtime: "codex", runId: pane.runId };
      } else if (pane.kind === "worktree") {
        const usage = pane.usage?.sessionId === session.id && pane.usage.metering === "reported" ? pane.usage : usageSchema.parse({
          schemaVersion: 1, id: "usage_" + session.id, sessionId: session.id,
          metering: "unknown", reason: "No verified token counts are available for this worker run yet.",
        });
        observed = { availability: "available", snapshot: pane.snapshot, usage };
        control = {
          mode: "read_only", canTakeover: false, canGuide: false, canReturn: false, guidance: "none",
          unavailableReason: "Hermes Kanban owns this worker’s lifecycle.",
        };
      } else {
        const observation = this.#observations.get(pane.key) ?? {};
        this.#observations.set(pane.key, observation);
        observed = await this.#observe(pane.assignment, observation);
        control = controls.view(pane.binding, observed.availability === "available" && observed.snapshot.status === "running");
      }
      const usageNotice = pane.kind === "codex" ? pane.usageNotice : observed.availability === "available"
        ? saveSettledUsage(store, observed.snapshot.status, observed.usage) : undefined;
      if (!view && pane.kind === "hermes" && observed.availability === "available" && !usageNotice) {
        this.rememberCompletion(pane.assignment, observed.snapshot);
      }
      return {
        task, session, sessionName: store.workerName(task, session), ticket, runtime: observed, usageNotice,
        highlighted: false,
        control, worker, ...(pane.kind === "worktree" ? { worktree: pane.worktree } : {}),
      };
    }));
    if (manager && reviews) {
      // Both Activity and worker inspection can finish after the Manager changes.
      try {
        const current = (await loadGrants()).find(grant => grant.principalId === managerPrincipal);
        if (JSON.stringify(current) === JSON.stringify(manager)) {
          association = { available: true };
          const sessions = new Map(panes.map(pane => [pane.session.id, pane]));
          for (let i = reviews.length - 1; i >= 0; i--) {
            const item = reviews[i];
            if (item.actorId !== managerPrincipal || item.action.target.kind !== "session" ||
                (item.state !== "processing" && item.state !== "attention")) continue;
            const pane = sessions.get(item.action.target.id);
            if (pane) { pane.highlighted = true; break; }
          }
        }
      } catch { association = unavailable; }
    }
    if (view) {
      // Session inspection may finish after a workspace switch. Never count or return the old rows.
      const workspaceChanged = managed && store.workspaces.snapshot().selected?.id !== selectedWorkspace;
      const counts: Record<OverviewView, number> = { active: 0, attention: 0, history: 0 };
      const filtered: OverviewPane[] = [];
      const manual: NonNullable<OverviewProjection["manual"]> = [];
      // A reconciled Activity view may report success before a durable settlement.
      // Keep outstanding live actions visible, and use the same recorded evidence as the write.
      let recorded: ApprovalActivity[] | undefined;
      if (reviews && selectedWorkspace && !workspaceChanged && this.#options.preferenceActivity) {
        const targets = new Set(registered.flatMap(source =>
          source.kind === "worktree" && source.managedWorkspace === selectedWorkspace && source.attempt
            ? [source.task.id, source.session.id] : []));
        if (targets.size) recorded = this.#options.preferenceActivity(store, targets);
      }
      const checked = registered.map((source, i) => {
        if (workspaceChanged || !selectedWorkspace || source.kind !== "worktree" || !source.attempt ||
            source.managedWorkspace !== selectedWorkspace ||
            source.snapshot.status === "running" || source.snapshot.status === "queued") return;
        const live = inspectAttempt(store, selectedWorkspace, source.attempt, reviews);
        const row = live?.preference || live?.runId
          ? inspectAttempt(store, selectedWorkspace, source.attempt, recorded)
          : live;
        if (panes[i].usageNotice && !row?.pending) return;
        return row?.sessionId === source.session.id && row.taskId === source.task.id ? row : undefined;
      });
      const replacements = new Map<string, NonNullable<typeof checked[number]>>();
      checked.forEach((row, i) => {
        const source = registered[i];
        if (row?.lineage && row.runId && source.kind === "worktree" && source.overview.view === "history" &&
            row.number > (replacements.get(row.lineage)?.number ?? 0)) replacements.set(row.lineage, row);
      });
      panes.forEach((pane, index) => {
        const source = registered[index];
        if (workspaceChanged && source.kind === "worktree" && source.managedWorkspace) return;
        let classification = classifyPane(pane, source.kind === "worktree" ? source.overview : undefined);
        if (pane.usageNotice && classification.view === "history") classification = { view: "attention", reason: pane.usageNotice };
        const attempt = checked[index];
        if (attempt?.pending && classification.view === "history") {
          // Only the lifecycle owner can establish the outcome of this exact run.
          const reason = attempt.earlierQuestion
            ? `${classification.reason} ${attempt.pending} This run cannot receive replies.`
            : attempt.pending;
          classification = { view: "attention", reason };
        }
        if (classification.view === "attention" && attempt?.preference) {
          const replacement = attempt.lineage && replacements.get(attempt.lineage);
          if (replacement && replacement.runId && replacement.number > attempt.number) {
            pane.replacement = { sessionId: replacement.sessionId, runId: replacement.runId, page: 1 };
            classification = { view: "history", reason: "Replaced by verified run " + replacement.runId + " for the same role." };
          } else {
            pane.preference = attempt.preference;
            if (attempt.preference.dismissed) classification = { view: "history", reason: "Dismissed from Needs attention. " + classification.reason };
          }
        }
        counts[classification.view]++;
        if (pane.control.mode === "manual") {
          manual.push({ sessionId: pane.session.id, page: Math.ceil(counts.attention / paneLimit),
            ...(pane.control.draftKey && { draftKey: pane.control.draftKey }) });
        }
        if (classification.view === view) filtered.push({ ...pane, reason: classification.reason });
      });
      if (view === "history") {
        const pages = new Map(filtered.map((pane, i) => [pane.session.id, 1 + Math.floor(i / paneLimit)]));
        for (const pane of filtered) if (pane.replacement) pane.replacement.page = pages.get(pane.replacement.sessionId) ?? 1;
      }
      const count = Math.max(1, Math.ceil(filtered.length / paneLimit));
      const number = Math.min(requestedPage, count);
      return { panes: filtered.slice((number - 1) * paneLimit, number * paneLimit), association, page: { number, count }, counts, manual,
        sources: { codex: codexSource.availability, worktrees: workspaceChanged ? "unavailable" : worktreeSource.availability,
          observedAt: new Date().toISOString() } };
    }
    const selected = registered.some((pane) => pane.kind === "worktree" && pane.managedWorkspace)
      ? store.workspaces.snapshot().selected?.id : undefined;
    return { panes: panes.filter((_, index) => {
      const source = registered[index];
      return source.kind !== "worktree" || !source.managedWorkspace || source.managedWorkspace === selected;
    }), association, page, sources: { codex: codexSource.availability, worktrees: worktreeSource.availability,
      observedAt: new Date().toISOString() } };
  }

  #observe(assignment: HermesAssignment, observation: AssignmentObservation): Promise<PaneRuntime> {
    observation.pending ??= this.#inspect(assignment, observation).finally(() => { observation.pending = undefined; });
    return observation.pending;
  }

  async #inspect(assignment: HermesAssignment, observation: AssignmentObservation): Promise<PaneRuntime> {
    try {
      const live = await this.#options.runtime.inspectLiveAssignment(assignment, observation.cursor);
      if (live.snapshot.taskId !== assignment.taskId || live.snapshot.sessionId !== assignment.sessionId
        || live.usage.sessionId !== assignment.sessionId) {
        throw new HermesRuntimeError("assignment_mismatch", "The native Overview receipt identified another session.");
      }
      observation.cursor = live.cursor;
      return { availability: "available", snapshot: live.snapshot, usage: live.usage };
    } catch (error) {
      const reason = error instanceof HermesRuntimeError ? error.message : "The native session is unavailable.";
      return { availability: "unavailable", reason };
    }
  }
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

export async function overviewRoutesFromEnv(loadActivity?: () => Promise<ApprovalActivity[]>, loadCodex?: LoadCodex,
    loadWorktrees?: LoadWorktrees, dailyDispatch?: DailyDispatchRoute, managerApiKey?: () => string,
    observeAttempt?: OverviewOptions["observeAttempt"]) {
  const file = process.env.PRAXIS_MCP_CONFIG_FILE;
  const origin = process.env.PRAXIS_HERMES_ORIGIN;
  const key = process.env.PRAXIS_HERMES_API_KEY;
  const digest = process.env.PRAXIS_OPERATOR_TOKEN_DIGEST;
  if (!file || !origin || !key || !digest) return;
  const authorityFile = file;
  const suppliedPrincipal = process.env.PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID;
  const managerPrincipal = suppliedPrincipal === undefined ? undefined : principalIdSchema.parse(suppliedPrincipal);
  const readAuthority = async () => mcpAuthoritySchema.parse(JSON.parse(await readFile(file, "utf8")));
  const database = resolve((await readAuthority()).database);
  const loadGrants = async () => {
    const config = await readAuthority();
    if (resolve(config.database) !== database || config.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new Error("The Overview authority is unavailable.");
    }
    return config.grants;
  };
  const requireCurrentAuthority = () => {
    const current = mcpAuthoritySchema.parse(JSON.parse(readFileSync(authorityFile, "utf8")));
    if (resolve(current.database) !== database || current.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new ApprovalError("invalidated", "The daily plan or local authority changed. Review it again.");
    }
    return current.grants;
  };
  const guard = localOperatorGuard(digest);
  const store = new OperationalStore(database);
  const briefingReview: ManagerBriefingDependencies["review"] = dailyDispatch && {
    managerGrant() {
      if (!managerPrincipal) return;
      const grant = requireCurrentAuthority().find(({ principalId }) => principalId === managerPrincipal);
      return grant ? createHash("sha256").update(JSON.stringify(grant)).digest("hex") : null;
    },
    async existing(workspaceId, submissionId, previewId) {
      await loadGrants();
      store.workspaces.requireSelected(workspaceId);
      requireCurrentAuthority();
      return existingDailyPlanReview(store, workspaceId, submissionId, previewId);
    },
    async request(draft, submissionId, verifyProposal, commit) {
      await loadGrants();
      const verify = () => {
        requireCurrentAuthority();
        verifyProposal();
        dailyDispatch.confirm(draft);
      };
      return dailyDispatch.request(draft, submissionId, store, database, verify, commit);
    },
  };
  const runtime = new HermesRuntime({ origin, apiKey: managerApiKey ?? key });
  const controls = new SessionControlService({
    store, runtime,
    loadBinding: async (id) => {
      const binding = assignmentsFor(await loadGrants()).find(({ assignment }) => assignment.sessionId === id);
      if (binding !== undefined && store.getSession(id)?.taskId === binding.assignment.taskId) return binding;
    },
  });
  const view = new OverviewService({ store, runtime, loadGrants, loadActivity, loadCodex, loadWorktrees, managerPrincipal,
    controls, observeAttempt, preferenceActivity: loadActivity && recordedAttemptActivity });

  // Static Hermes API assignments publish final usage but not canonical native
  // attempt intervals. Do not invent a start or end from the polling clock.
  let collecting = false, closed = false;
  async function collectUsage() {
    if (collecting || closed) return;
    collecting = true;
    try {
      for (const { assignment } of assignmentsFor(await loadGrants())) {
        if (closed) break;
        if (store.getSession(assignment.sessionId)?.taskId !== assignment.taskId) continue;
        const live = await runtime.inspectLiveAssignment(assignment).catch(() => undefined);
        if (!live || closed || live.snapshot.taskId !== assignment.taskId || live.snapshot.sessionId !== assignment.sessionId ||
            live.usage.sessionId !== assignment.sessionId || !settledStatuses.has(live.snapshot.status)) continue;
        const authorized = assignmentsFor(await loadGrants()).some(({assignment:a}) => a.sessionId === assignment.sessionId &&
          a.taskId === assignment.taskId && a.runId === assignment.runId);
        if (authorized && !closed) {
          if (live.usage.metering === "reported") store.recordUsageObservation(live.usage, new Date().toISOString());
          view.rememberCompletion(assignment, live.snapshot);
        }
      }
    } finally { collecting = false; }
  }

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const target = request.url ?? "";
    const queryStart = target.indexOf("?");
    const path = queryStart === -1 ? target : target.slice(0, queryStart);
    const controlRoute = target === "/api/overview/control";
    const preference = target === "/api/overview/preference";
    const daily = target === '/api/overview/daily-plan';
    const requestDispatch = target === '/api/overview/daily-plan/dispatch';
    if (!controlRoute && !daily && !requestDispatch && !preference && path !== overviewPath) return false;
    const method = controlRoute || requestDispatch || preference ? "POST" : "GET";
    const denied = guard(request);
    if (denied !== undefined) send(response, denied.status, { error: denied.error });
    else if (request.method !== method) {
      response.setHeader("Allow", method);
      send(response, 405, { error: "This Overview route does not support that method." });
    } else {
      try {
        if (daily) {
          await loadGrants(); // Revalidate the configured authority before accessing the selected workspace.
          await dailyDispatch?.reconcile?.();
          const preview = await dailyDispatch?.preview(requireCurrentAuthority);
          requireCurrentAuthority();
          send(response, 200, preview?.view ?? readDailyPlan(store));
        } else if (requestDispatch) {
          await loadGrants();
          const preview = await dailyDispatch?.preview();
          if (!dailyDispatch || !preview?.enabled) {
            send(response, 403, { error: "Daily plan dispatch is disabled for this workspace." });
          } else {
            const input = dailyPlanDispatchInput.safeParse(await readOperatorJson(request));
            const draft = input.success && preview.opportunities.find(item =>
              item.planned.hold.ticketId === input.data.ticketId && item.planned.previewId === input.data.previewId);
            if (!input.success || !draft) send(response, 409, { error: "Review the current daily plan before requesting dispatch." });
            else {
              const verify = () => {
                requireCurrentAuthority();
                dailyDispatch.confirm(draft);
              };
              const receipt = await dailyDispatch.request(draft, input.data.submissionId, store, database, verify);
              send(response, 200, { requestId: receipt.requestId });
            }
          }
        } else if (preference) {
          await loadGrants();
          const changed = await view.changeAttempt(await readOperatorJson(request), requireCurrentAuthority);
          if (changed) send(response, 200, { changed });
          else send(response, 409, { error: "This attempt changed or needs attention. Refresh Overview and review the current status." });
        } else if (controlRoute) {
          send(response, 200, await controls.operate(await readOperatorJson(request)));
        } else {
          const query = readPage(queryStart === -1 ? "" : target.slice(queryStart + 1));
          if (query === undefined) send(response, 400, { code: "invalid_input", error: invalidPage });
          else if (query.taskId) {
            const revision = store.workspaces.selectionRevision();
            const projection = await view.list(query.page, undefined, query.taskId);
            requireCurrentAuthority();
            if (store.workspaces.selectionRevision() !== revision) {
              send(response, 409, { error: "Workspace changed during Overview. Refresh the selection." });
            } else send(response, 200, projection);
          } else send(response, 200, await view.list(query.page, query.view));
        }
      } catch (error) {
        if (error instanceof SessionControlError || error instanceof ApprovalError) {
          send(response, error instanceof SessionControlError ? error.status : error.code === "invalidated" ? 409 : 400, { error: error.message });
        } else if (controlRoute && error instanceof HermesRuntimeError) {
          send(response, 503, { error: error.message });
        } else {
          send(response, 503, { error: "The local Overview source is unavailable." });
        }
      }
    }
    return true;
  }

  const readManagerResources = async (references: ManagerReference[], workspace?: ManagerWorkspaceAccess) => {
    const grant = (await loadGrants()).find(({ principalId }) => principalId === managerPrincipal);
    if (!grant) return unavailableManagerResources(references);
    const selected = workspace && store.workspaces.snapshot().selected?.id;
    const resources = await Promise.all(references.map(reference => resolveManagerResource(store, runtime, grant, reference, workspace)));
    const current = (await loadGrants()).find(entry => entry.principalId === managerPrincipal);
    if (JSON.stringify(current) !== JSON.stringify(grant) || (workspace && store.workspaces.snapshot().selected?.id !== selected)) {
      return unavailableManagerResources(references);
    }
    return resources;
  };
  return { serve, readManagerResources, briefingReview, collectUsage, close: () => { closed = true; store.close(); } };
}
