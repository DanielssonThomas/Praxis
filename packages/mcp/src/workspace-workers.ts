import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import type { SessionId, WorkspaceId } from "@praxis/contracts";
import { inspectNativeWorktrees } from "@praxis/hermes-runtime";
import type { NativeWorktreeObservation } from "@praxis/hermes-runtime";
import { workerDispatchScope } from "@praxis/state";
import type { OperationalStore } from "@praxis/state";
import { z } from "zod";
import type {
  Board, Worktree, WorkspaceWorkerAction, WorkspaceWorkerBlocker, WorkspaceWorkerInspection,
  WorkspaceWorkerRuntime, WorkspaceWorkerSummary,
} from "./models/workspace-workers.model.js";

const nativeCardId = /^t_[a-f0-9]{8,64}$/;
const pageSize = 20;
export const cardStatus = z.enum(["triage", "todo", "ready", "running", "scheduled", "blocked", "review", "done", "archived"]);

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function workerScope(store: OperationalStore, workspaceId: WorkspaceId, board: Board, record: Worktree) {
  if (record.source?.workspaceId !== workspaceId || !/^[0-9a-f]{64}$/.test(record.board)) return;
  const { taskId, sessionId, requestId, source } = record;
  const prepared = store.workerWorktrees.preparedSession(sessionId, taskId);
  const enrollment = store.managerDelegations.request(requestId);
  const task = store.getTask(taskId);
  const session = store.getSession(sessionId);
  if (!prepared || prepared.key !== record.id || !enrollment || !task || session?.taskId !== taskId ||
      enrollment.requestId !== requestId || enrollment.sessionId !== sessionId || enrollment.taskId !== taskId ||
      enrollment.workspaceId !== workspaceId || enrollment.repositoryId !== source.repositoryId ||
      enrollment.checkoutId !== source.checkoutId || enrollment.revision !== source.revision ||
      enrollment.base !== source.base || enrollment.profile.name !== record.assignee ||
      record.id !== "worker_" + fingerprint([requestId, sessionId])) return;

  const workspace = store.workspaces.requireSelected(workspaceId);
  const checkout = store.workspaces.registeredCheckout(workspaceId, enrollment.repositoryId, enrollment.checkoutId);
  if (workspace.root !== source.workspaceRoot || !checkout || fingerprint(checkout) !== enrollment.checkoutIdentity ||
      checkout.path !== source.path || checkout.repositoryAnchor !== source.repositoryAnchor ||
      checkout.checkoutAnchor !== source.checkoutAnchor || checkout.checkoutRootAnchor !== source.checkoutRootAnchor) return;
  if (source.worktreeRoot !== join(workspace.root, "praxis", "worktrees") ||
      record.path !== join(source.worktreeRoot, record.id) || record.branch !== "praxis/worker/" + record.id.slice(7)) return;
  const workLocation = relative(workspace.root, record.path).split(sep).join("/");

  const request = store.getEvent(requestId);
  const details = request?.details;
  if (request?.kind !== "action.requested" || details?.type !== "action_request" ||
      details.actorId !== "principal_praxis_local_delegation" || details.action.kind !== "task.delegate" ||
      details.action.target.kind !== "task" || details.action.target.id !== taskId) return;
  const { action, actorId } = details;
  const stages = store.eventsFor(action.id).flatMap((event) => {
    const { details } = event;
    return details?.type === "action_lifecycle" && details.requestId === requestId && details.actionId === action.id
      ? [{ transition: details.transition, at: event.occurredAt }] : [];
  });
  const [evaluation, decision, settlement] = stages.map(({ transition }) => transition);
  if (stages.length > 3 || evaluation?.stage !== "evaluation" || evaluation.value.mode !== "approval" ||
      decision?.stage !== "decision" || decision.value.kind !== "approve" ||
      evaluation.value.approval.actionId !== action.id || decision.value.approvalId !== evaluation.value.approval.id ||
      evaluation.value.scopeDigest !== record.scopeDigest || decision.value.scopeDigest !== record.scopeDigest ||
      (settlement && (settlement.stage !== "settlement" || settlement.value.outcome === "invalidated" ||
        (settlement.value.outcome === "resolved" && (settlement.value.native.taskId !== taskId ||
          settlement.value.native.sessionId !== sessionId))))) return;

  // Older admissions retained the digest and a supported range for capacity. An interrupted preparation may lack the mode.
  const modes = record.projectReadiness ? [record.projectReadiness.mode] : ["on_demand", "compatible_downloads", "evaluate_migration"];
  if (!modes.some((mode) => [1, 2, 3, 4].some((capacity) => fingerprint(store.workerWorktrees.scopeDigestInput(
    { requestId, action, actorId }, { ...enrollment, assignee: record.assignee }, task, session, source, record.board,
    mode, capacity)) === record.scopeDigest))) return;
  // The staged path alone cannot attest an attempt. A retained reservation without preparation proof stays unsubmitted.
  const cardId = record.preparation === "ready" && record.staged && record.dispatch !== "unsubmitted" && record.native &&
      nativeCardId.test(record.native.taskId) && (!record.adoption ||
        (record.adoption.card === record.native.taskId && record.adoption.approval === record.scopeDigest))
    ? record.native.taskId : undefined;
  return { record, enrollment, task, session, cardId, workLocation,
    currentOwner: record.board === board.identity,
    approvalId: evaluation.value.approval.id, approvalState: settlement?.stage === "settlement" ? settlement.value.outcome : "approved",
    approvalRecordedAt: stages.at(-1)?.at };
}

type WorkerScope = NonNullable<ReturnType<typeof workerScope>>;

export const startupTimeouts = {
  listener: "Timed out waiting for the worker application's owned listener.",
  http: "Timed out waiting for the owned worker application's HTTP readiness check.",
} as const;

export const startupFailures = {
  launch: "The declared worker application could not start.",
  build: "The application exited before opening a listener. Check its build and start script.",
  http: "The application exited during the HTTP readiness check.",
} as const;

export function startupFailureDetail(readiness: Worktree["projectReadiness"]): string | undefined {
  const app = readiness?.application;
  if (readiness?.status !== "failed" || app?.stage !== "pre_assignment" || app.status !== "failed" ||
      app.cleanup !== "closed") return;
  if (app.detail === "The exact worker application did not become ready in time.") {
    return "The worker application did not become ready in time.";
  }
  return [...Object.values(startupTimeouts), ...Object.values(startupFailures)].find(detail => detail === app.detail);
}

export function confirmedStartupTimeout(readiness: Worktree["projectReadiness"]): boolean {
  const detail = startupFailureDetail(readiness);
  return detail !== undefined && !Object.values(startupFailures).some(message => message === detail);
}

// Project retained evidence without replaying arbitrary diagnostics or changing the approval ledger.
export function preparationFailureReason(record: Worktree): string | undefined {
  const readiness = record.projectReadiness;
  if (record.dispatch !== "unsubmitted" || record.native || record.adoption || record.result ||
      record.preparation !== "interrupted" || !readiness ||
      (readiness.status !== "failed" && readiness.status !== "interrupted")) return;
  const app = readiness.application;
  if (app && app.stage !== "pre_assignment") return;
  const prefix = "The approved worker has not been submitted to Hermes.";
  if (app?.cleanup === "unverified")
    return prefix + " Application cleanup is unverified. Check the retained checkout before starting another worker.";
  const failure = startupFailureDetail(readiness);
  if (failure) return prefix + (confirmedStartupTimeout(readiness) ? " Application startup timed out. " : " ") +
    failure + " Check startup and request a fresh checkout.";
  return prefix + (readiness.status === "failed" ? " Project preparation failed." : " Project preparation was interrupted.") +
    " Review preparation in Overview before requesting a fresh checkout.";
}

function unsubmitted({ record, approvalState }: WorkerScope) {
  return record.dispatch === "unsubmitted" && !record.native && !record.adoption && !record.result &&
    (approvalState === "approved" || approvalState === "uncertain");
}

function summary(store: OperationalStore, scope: WorkerScope): WorkspaceWorkerSummary {
  const { record, task, session, cardId } = scope;
  return { taskId: task.id, sessionId: session.id, name: store.workerName(task, session),
    ticket: store.linkedTaskIssue(task.id), cardId, dispatch: record.dispatch, retention: record.retention,
    ...(unsubmitted(scope) && { nativeAvailability: "unavailable" }) };
}

function observe(board: Board, { record, cardId }: WorkerScope) {
  return cardId ? inspectNativeWorktrees(board.home, board.slug, [workerDispatchScope(record)]).get(record.id) : undefined;
}

function exactObservation(scope: WorkerScope, live?: NativeWorktreeObservation) {
  return scope.cardId !== undefined && live?.taskId === scope.cardId;
}

function blocker(status: string | undefined, live?: NativeWorktreeObservation): WorkspaceWorkerBlocker | undefined {
  if (status !== "triage" && status !== "blocked") return;
  const reason = (live?.triage?.reason ?? live?.summary)?.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 320);
  if (!live?.workerSettled || !reason) return { availability: "unavailable",
    action: "Review the exact card in Hermes to establish the blocker and its next action." };
  return { availability: "observed", kind: live.triage?.blockKind ?? "native_blocked", reason,
    action: live.triage ? "Review the recorded requirements and request Activity approval before resuming the exact attempt."
      : "Review the worker outcome and resolve the blocker before authorizing another action." };
}

function runtime(board: Board, scope: WorkerScope, live?: NativeWorktreeObservation): WorkspaceWorkerRuntime {
  const { record, cardId } = scope;
  if (cardId && live?.taskId === cardId) {
    const runId = live.activeRunId ?? (live.workerSettled ? live.runId : undefined);
    return { kind: "hermes-kanban", board: board.slug, provenance: "observed", observedAt: new Date().toISOString(),
      status: cardStatus.safeParse(live.status).data ?? "unknown", runId, history: live.attempts?.slice(-10) ?? [],
      blocker: blocker(live.status, live) };
  }
  return { kind: "hermes-kanban", board: board.slug, provenance: cardId ? "cached" : "unavailable",
    status: cardId ? cardStatus.safeParse(record.native?.status).data ?? "unknown" : undefined,
    blocker: cardId ? blocker(record.native?.status) : undefined,
    reason: cardId ? "No matching live card observation is available." : "No native card is verified for this worker." };
}

export function listWorkspaceWorkers(store: OperationalStore, board: Board, offset = 0, view: "active" | "history" = "active") {
  const selected = store.workspaces.snapshot().selected;
  if (!selected) return { view, workers: [] };
  const enrolled = store.workerWorktrees.list().flatMap(({ record, revision }) => {
    const scope = workerScope(store, selected.id, board, record);
    return scope ? [{ scope, revision }] : [];
  });
  let unavailable = 0;
  const page = enrolled.slice(offset, offset + pageSize).flatMap(({ scope, revision }) => {
    // Give each previous binding its own bounded read so one unavailable native card cannot starve the rest.
    const live = !scope.currentOwner || scope.record.result?.status === "complete" ? observe(board, scope) : undefined;
    const confirmed = unsubmitted(scope) || scope.currentOwner || exactObservation(scope, live);
    if (store.workerWorktrees.find(scope.record.id)?.revision !== revision) return [];
    if (!confirmed) {
      unavailable++;
      return [];
    }
    return store.workerWorktrees.workload(scope.record, live) === view ? [scope] : [];
  });
  if (store.workspaces.snapshot().selected?.id !== selected.id) return { view, workers: [] };
  return { workspaceId: selected.id, view, workers: page.map((scope) => summary(store, scope)),
    unavailablePreviousBindings: unavailable ? { count: unavailable,
      reason: "The configured Hermes board could not verify those approved attempts by card, checkout, and receiver." } : undefined,
    nextOffset: enrolled.length > offset + pageSize ? offset + pageSize : undefined };
}

export function inspectWorkspaceWorker(store: OperationalStore, board: Board, sessionId: SessionId): WorkspaceWorkerInspection | undefined {
  const selected = store.workspaces.snapshot().selected;
  const session = store.getSession(sessionId);
  if (!selected || !session) return;
  const prepared = store.workerWorktrees.preparedSession(sessionId, session.taskId);
  const row = prepared && store.workerWorktrees.find(prepared.key);
  const scope = row && workerScope(store, selected.id, board, row.record);
  if (!scope) return;
  const live = observe(board, scope);
  // Keep the result tied to the same selection and retained revision after the native read.
  if (store.workspaces.snapshot().selected?.id !== selected.id || store.workerWorktrees.find(scope.record.id)?.revision !== row.revision) return;
  const current = workerScope(store, selected.id, board, row.record);
  if (!current) return;
  const { record, enrollment, workLocation, approvalId, approvalState, approvalRecordedAt } = current;
  const currentAction: WorkspaceWorkerAction = { preparation: record.preparation, dispatch: record.dispatch };
  if (unsubmitted(current)) return { ...summary(store, current), workspaceId: selected.id, workload: "active",
    assignment: { requestId: record.requestId, approvalId, approvalState, approvalRecordedAt, ownerBinding: "unbound" },
    currentAction,
    scope: { access: "read_only" }, runtime: { kind: "hermes-kanban", provenance: "unavailable", status: "unknown",
      reason: preparationFailureReason(record) ?? "The approved worker has not been submitted to Hermes." } };
  if (!current.currentOwner && !exactObservation(current, live)) return;
  const observed = runtime(board, current, live);
  currentAction.verification = observed.provenance === "observed" && observed.runId &&
    record.result?.runId === observed.runId ? record.result.status : undefined;
  return { ...summary(store, current), workspaceId: selected.id, workload: store.workerWorktrees.workload(record, live),
    assignment: { requestId: record.requestId, approvalId, approvalState, approvalRecordedAt,
      ownerBinding: current.currentOwner ? "current" : "previous_verified",
      profile: enrollment.profile.name, model: enrollment.profile.model, revision: record.source.revision, branch: record.branch },
    currentAction,
    scope: { access: "read_only", ownedPaths: enrollment.ownedPaths, workLocation },
    runtime: observed };
}
