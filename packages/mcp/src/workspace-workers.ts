import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import type { EventId, SessionId, TaskId, WorkspaceId } from "@praxis/contracts";
import { inspectNativeWorktrees, matchesSettledReview } from "@praxis/hermes-runtime";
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

function reportedEvidence(store: OperationalStore, record: Worktree,
  live: NativeWorktreeObservation | undefined, field: "reviewVerdict" | "testOutcome") {
  if (!live?.workerSettled || !live.runId || !["done", "archived"].includes(live.status) ||
      live.outcome !== "completed" || record.native?.taskId !== live.taskId ||
      record.native.runId !== live.runId || record.dispatch !== "settled" || record.retention === "unverified") return;
  const reports = store.workerReviewsFor(record.sessionId, Number(live.runId), field);
  const report = reports[0];
  const details = report?.details;
  if (reports.length !== 1 || report?.subject.kind !== "session" || report.subject.id !== record.sessionId ||
      details?.type !== "worker_report" || !details[field] || !details.reviewScope) return;
  const proof = details.reviewScope;
  const managed = store.managerDelegations.request(record.requestId);
  if (!managed || managed.workspaceId !== store.workspaces.snapshot().selected?.id ||
      managed.sessionId !== record.sessionId || managed.taskId !== record.taskId ||
      managed.workspaceId !== record.source.workspaceId || managed.profile.name !== record.assignee ||
      managed.repositoryId !== record.source.repositoryId || managed.checkoutId !== record.source.checkoutId ||
      details.actorId !== "principal_managed_" + managed.profile.identity ||
      proof.workspaceId !== managed.workspaceId || proof.requestId !== record.requestId ||
      proof.workerId !== record.id || !matchesSettledReview(live, proof)) return;
  return { details, runId: live.runId };
}

export function reportedWorkerReview(store: OperationalStore, record: Worktree,
  live?: NativeWorktreeObservation): WorkspaceWorkerAction["reviewVerdict"] {
  const report = reportedEvidence(store, record, live, "reviewVerdict");
  return report?.details.reviewVerdict
    ? { availability: "reported", verdict: report.details.reviewVerdict, runId: report.runId }
    : { availability: "unavailable" };
}

export function reportedWorkerTests(store: OperationalStore, record: Worktree,
  live?: NativeWorktreeObservation): WorkspaceWorkerAction["testOutcome"] {
  const report = reportedEvidence(store, record, live, "testOutcome");
  return report?.details.testOutcome
    ? { availability: "reported", runId: report.runId, ...report.details.testOutcome }
    : { availability: "unavailable" };
}

function recordedApproval(store: OperationalStore, requestId: EventId, taskId: TaskId) {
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
      !evaluation.value.scopeDigest || decision.value.scopeDigest !== evaluation.value.scopeDigest) return;
  return { action, actorId, scopeDigest: evaluation.value.scopeDigest, approvalId: evaluation.value.approval.id,
    approvedAt: stages[1]?.at, recordedAt: stages.at(-1)?.at, settlement };
}

function awaitingReservation(store: OperationalStore, workspaceId: WorkspaceId, requestId: EventId) {
  const enrollment = store.managerDelegations.request(requestId);
  if (!enrollment || enrollment.workspaceId !== workspaceId || enrollment.requestId !== requestId) return;
  const { taskId, sessionId } = enrollment;
  const approval = recordedApproval(store, requestId, taskId);
  if (!approval || approval.settlement || taskId !== requestId.replace(/^event_/, "task_") ||
      sessionId !== requestId.replace(/^event_/, "session_") || store.getSession(sessionId)?.taskId !== taskId) return;
  const checkout = store.workspaces.registeredCheckout(workspaceId, enrollment.repositoryId, enrollment.checkoutId);
  const task = store.getTask(taskId);
  if (!task || !checkout || fingerprint(checkout) !== enrollment.checkoutIdentity ||
      store.workerWorktrees.findRequest(requestId)) return;
  // An approval attests the request, never a worker binding, live session, profile or file access.
  return { requestId, stage: "approved", approvedAt: approval.approvedAt, name: store.workerName(task),
    reason: "Approved. Checkout reservation is unconfirmed. Refresh this request before deciding whether to retry." };
}

function workerScope(store: OperationalStore, workspaceId: WorkspaceId, board: Pick<Board, "identity">, record: Worktree) {
  if (record.source?.workspaceId !== workspaceId || !/^[0-9a-f]{64}$/.test(record.board)) return;
  if (record.admissionFailure === "checkout" && record.board !== board.identity) return;
  if (interruptedInstall(record) && (record.board !== board.identity || store.workerWorktrees.applications.hasLease(record.id))) return;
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

  const approval = recordedApproval(store, requestId, taskId);
  if (!approval || approval.scopeDigest !== record.scopeDigest) return;
  const { action, actorId, settlement } = approval;
  if (settlement && (settlement.stage !== "settlement" || settlement.value.outcome === "invalidated" ||
        (settlement.value.outcome === "resolved" && (settlement.value.native.taskId !== taskId ||
          settlement.value.native.sessionId !== sessionId)))) return;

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
    approvalId: approval.approvalId, approvalState: settlement?.stage === "settlement" ? settlement.value.outcome : "approved",
    approvalRecordedAt: approval.recordedAt };
}

type WorkerScope = NonNullable<ReturnType<typeof workerScope>>;

export const startupTimeouts = {
  listener: "Timed out waiting for the worker application's owned listener.",
  http: "Timed out waiting for the owned worker application's HTTP readiness check.",
} as const;

export const startupFailures = {
  launch: "The declared worker application could not start.",
  bind: "The selected loopback port is already in use. Praxis left the other listener alone.",
  missing: "The verified application is no longer listening. Check its startup and process lifetime.",
  outside: "The listener is now outside the worker job. Review the application process tree before retrying.",
  conflict: "Multiple listeners or an address conflict prevent confirming the local endpoint. Check the bind address.",
  changed: "The application listener changed after its native owner was verified. Check which process restarted it.",
  ownership: "Praxis could not verify the application listener's native owner. Check local process access.",
  liveness: "Praxis could not confirm whether the application is running. Check local process access.",
  build: "The application exited before opening a listener. Check its build and start script.",
  http: "The application exited during the HTTP readiness check.",
} as const;

export const preparationToolTimeout = "The preparation tool timed out. Its process family is unverified. The checkout and temporary files were retained.";
export const preparationDeadlineMessage = "The project preparation reached its deadline.";

export function startupFailureDetail(readiness: Worktree["projectReadiness"]): string | undefined {
  const app = readiness?.application;
  if (!app && readiness?.status === "failed" && readiness.detail === preparationDeadlineMessage)
    return preparationDeadlineMessage;
  if (readiness?.status !== "failed" || app?.stage !== "pre_assignment" || app.status !== "failed" ||
      app.cleanup !== "closed") return;
  if (app.detail === preparationDeadlineMessage) return preparationDeadlineMessage;
  if (app.detail === "The exact worker application did not become ready in time.") {
    return "The worker application did not become ready in time.";
  }
  return [...Object.values(startupTimeouts), ...Object.values(startupFailures)].find(detail => detail === app.detail);
}

export function confirmedStartupTimeout(readiness: Worktree["projectReadiness"]): boolean {
  const detail = startupFailureDetail(readiness);
  return detail !== undefined && detail !== preparationDeadlineMessage && !Object.values(startupFailures).some(message => message === detail);
}

const recordedPreparation = z.object({
  mode: z.enum(["on_demand", "compatible_downloads", "evaluate_migration"]),
  status: z.enum(["deferred", "preparing", "prepared", "unavailable", "failed", "interrupted"]),
});
const recordedApplication = z.object({
  stage: z.literal("pre_assignment"),
  status: z.enum(["waiting_capacity", "starting", "verifying", "passed", "failed", "unavailable", "interrupted"]),
});

// A ready checkout can have deferred dependencies. Project the admission receipt, never today's setting.
export function projectPreparationEvidence(value: Worktree["projectReadiness"]): WorkspaceWorkerAction["projectPreparation"] {
  const project = recordedPreparation.safeParse(value);
  if (!project.success) return { status: "unknown" };
  const app = recordedApplication.safeParse(value?.application);
  return app.success ? { ...project.data, preAssignmentApplication: app.data.status } : project.data;
}

const recordedPostWork = z.object({
  stage: z.literal("post_work"),
  status: z.enum(["passed", "failed", "interrupted", "unavailable"]),
  cleanup: z.enum(["closed", "unverified"]).optional(),
  sourceIdentity: z.string().regex(/^[a-f0-9]{64}$/),
});

// A retained checkout and a finished worker say nothing about the test application's cleanup.
export function postWorkApplication(record: Worktree,
  live?: NativeWorktreeObservation): WorkspaceWorkerAction["postWorkApplication"] {
  const missing = { availability: "unavailable" } as const;
  const { native, result } = record;
  if (!live?.workerSettled || live.activeRunId || !live.runId || !/^[1-9][0-9]{0,15}$/.test(live.runId) ||
      !Number.isSafeInteger(Number(live.runId)) || !["done", "archived"].includes(live.status) ||
      live.outcome !== "completed" || record.dispatch !== "settled" || record.retention === "unverified" ||
      !native || native.taskId !== live.taskId || native.runId !== live.runId ||
      !["done", "archived"].includes(native.status) || native.outcome !== "completed" ||
      result?.runId !== live.runId || !["complete", "review_required", "interrupted"].includes(result.status)) return missing;
  const receipt = recordedPostWork.safeParse(result.application);
  if (!receipt.success || receipt.data.sourceIdentity !== result.sourceIdentity) return missing;
  const { status, cleanup } = receipt.data;
  return { availability: "recorded", runId: live.runId, status, cleanup: cleanup ?? "unknown" };
}

function interruptedInstall(record: Worktree): boolean {
  const readiness = record.projectReadiness;
  if (record.admissionFailure || record.preparedBrief || !record.staged?.rootAnchor || !record.staged.gitAnchor ||
      record.retention !== "unverified" || readiness?.mode !== "compatible_downloads" ||
      readiness.status !== "interrupted" || readiness.application || !readiness.phases?.length) return false;
  const phases = readiness.phases;
  return phases.length === 2 && phases.every(phase => phase.status === "failed") &&
    phases.some(phase => phase.id === "downloads") && phases.some(phase => phase.id === "install");
}

export function confirmedPreDispatchFailure(record: Worktree): boolean {
  const readiness = record.projectReadiness;
  const app = readiness?.application;
  if (record.dispatch !== "unsubmitted" || record.native || record.adoption || record.result ||
      record.preparation !== "interrupted") return false;
  if (record.admissionFailure === "checkout") return !record.staged && !readiness && record.retention === "unverified";
  if (interruptedInstall(record)) return true;
  return readiness?.status === "failed" && app?.stage === "pre_assignment" && app.status === "failed" && app.cleanup === "closed";
}

export function verifiedPreDispatchFailure(store: OperationalStore, workspaceId: WorkspaceId, identity: string, record: Worktree) {
  if (!confirmedPreDispatchFailure(record)) return false;
  const scope = workerScope(store, workspaceId, { identity }, record);
  return scope?.currentOwner === true && scope.approvalState === "uncertain";
}

// Project retained evidence without replaying arbitrary diagnostics or changing the approval ledger.
export function preparationFailureReason(record: Worktree): string | undefined {
  const readiness = record.projectReadiness;
  if (record.dispatch !== "unsubmitted" || record.native || record.adoption || record.result ||
      record.preparation !== "interrupted") return;
  const prefix = "The approved worker has not been submitted to Hermes.";
  if (readiness?.application?.cleanup === "unverified")
    return prefix + " Application cleanup is unverified. Check the retained checkout before starting another worker.";
  if (record.admissionFailure === "checkout" && confirmedPreDispatchFailure(record)) return prefix +
    " Git did not confirm checkout creation. The folder is unverified. Wait for Git to finish and inspect the folder before requesting a fresh checkout with a new approval.";
  if (record.admissionFailure === "expired") return prefix +
    " The approval expired during preparation before dispatch. Check available capacity and request a new approval.";
  if (record.admissionFailure === "reporting") return prefix +
    " Reporting authorization failed before dispatch. Verify the worker connector, profile and reporting grant, then request approval again.";
  if (!readiness || (readiness.status !== "failed" && readiness.status !== "interrupted")) {
    if (record.admissionFailure === "scope") return prefix +
      " The approved scope changed before dispatch. Review the profile and checkout, then request a new approval.";
    return prefix + " Preparation stopped. The cause is unknown. Check the original approval before requesting a fresh checkout.";
  }
  const app = readiness.application;
  if (app && app.stage !== "pre_assignment") return;
  // Older Windows builds used one diagnostic for several missing, replaced or conflicting listeners.
  if (confirmedPreDispatchFailure(record) &&
      app?.detail === "The application listener changed after its native owner was verified.") {
    return prefix + " The application listener could not be confirmed. Cleanup finished. Check startup and request a fresh checkout with a new approval.";
  }
  const failure = startupFailureDetail(readiness);
  const phases = readiness.phases?.filter(p => ["downloads", "install", "lifecycle", "browser", "verification"].includes(p.id));
  const phase = phases?.reverse().find(p => p.status === "failed" || p.status === "running");
  const progress = phases?.find(p => p.status === "completed");
  if (!app && readiness.status === "interrupted" && readiness.detail === preparationToolTimeout &&
      phase?.status === "failed" && (phase.id === "install" || phase.id === "browser") &&
      phase.detail === preparationToolTimeout) {
    return prefix + " The " + phase.id + " step timed out. The process family is unverified." +
      " Check for remaining processes before requesting a fresh checkout. Leave the retained files in place.";
  }
  if (failure === preparationDeadlineMessage) return prefix + " " + failure +
    (progress ? " Last completed step was " + progress.id + "." : " No completed step is confirmed.") +
    " Check available capacity before requesting a fresh checkout.";
  if (failure) return prefix + (confirmedStartupTimeout(readiness) ? " Application startup timed out. " : " ") +
    failure + " Check startup and request a fresh checkout." +
    (confirmedPreDispatchFailure(record) ? " This requires a new approval." : "");
  if (interruptedInstall(record)) return prefix +
    " Project preparation was interrupted during install. Keep the checkout and temporary files. Check for remaining processes before requesting a fresh checkout with a new approval.";
  return prefix + (readiness.status === "failed" ? " Project preparation failed." : " Project preparation was interrupted.") +
    (phase ? " Check the " + phase.id + " step." : " The step and cause are unknown.") +
    (progress ? " Last completed step was " + progress.id + "." : " No completed step is confirmed.") +
    " Verify the project prerequisites before requesting a fresh checkout.";
}

// Keep native text out of recovery authority. Only the exact settled run may supply a display hint.
function displayReason(value?: string) {
  const text = value?.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
  const sensitive = /(?:bearer|password|passwd|authorization|cookie|secret|credential|token|(?:api|private)[_ -]?key|[a-z0-9_=-]{32,})/i;
  const location = /[\\/]|\S+@\S+\.\S+/;
  if (!text || sensitive.test(text) || location.test(text)) return;
  return text.slice(0, 320);
}

export function settledBlock(live: NativeWorktreeObservation): NonNullable<Worktree["native"]>["blocked"] {
  if (!live.workerSettled || !live.runId || !["blocked", "triage"].includes(live.status)) return;
  const report = live.triage?.reason ?? live.summary;
  const reason = displayReason(report);
  const endedAt = live.attempts?.find(attempt => attempt.runId === live.runId)?.endedAt;
  return { ...(reason ? { reason } : report?.trim() ? { reasonWithheld: true } : {}),
    ...(endedAt && { endedAt }) };
}

// Read only the bounded readiness vocabulary. Project scripts and native tools can put
// arbitrary data in detail fields. A phase describes preparation and never proves dispatch.
function preparingDetail(record: Worktree): string {
  const prefix = "Preparing the approved checkout. No submission yet. ";
  const unknown = "Current step unconfirmed. Wait and refresh the original request.";
  const readiness = record.projectReadiness;
  if (record.retention !== "active" || readiness?.status !== "preparing" ||
      !Array.isArray(readiness.phases)) return prefix + unknown;
  const labels = {
    downloads: "download check", install: "dependency installation", lifecycle: "install scripts",
    browser: "browser check", verification: "application check",
  };
  const phases = readiness.phases;
  if (phases.length > 5 || phases.some(p => !p || !Object.hasOwn(labels, p.id) ||
      !["running", "waiting", "completed", "skipped", "unavailable"].includes(p.status)) ||
      new Set(phases.map(p => p.id)).size !== phases.length) return prefix + unknown;
  const last = phases.filter(p => p.status === "completed").at(-1);
  const progress = last ? " Last completed step was " + labels[last.id] + "." : "";
  const active = phases.filter(p => p.status === "running" || p.status === "waiting");
  const current = active.at(-1);
  // The download store stays open throughout dependency installation.
  if (!current || (active.length > 1 && !(active.length === 2 && active[0].id === "downloads" &&
      active[0].status === "running" && current.id === "install"))) return prefix + unknown + progress;
  const app = readiness.application;
  let step;
  if (current.id === "verification" && app?.stage === "pre_assignment") {
    if (current.status === "waiting" && app.status === "waiting_capacity") step = "Waiting for an application slot.";
    if (current.status === "running" && app.status === "starting") step = "Starting the application.";
    if (current.status === "running" && app.status === "verifying") step = "Checking the application.";
  } else if (current.status === "running" && !app) {
    if (current.id === "downloads") step = "Checking the download cache.";
    if (current.id === "install") step = "Installing project dependencies.";
    if (current.id === "browser") step = "Checking the project browsers.";
  }
  return prefix + (step ? step + " Wait for preparation to finish." : unknown) + progress;
}

export function attemptDetail(record: Worktree): string | undefined {
  const { dispatch, preparation, native } = record;
  if (dispatch === "uncertain") return "Worker submission outcome unknown. Refresh the original request before authorizing another attempt.";
  if (dispatch === "submitting") return "Submission is in progress. Wait for confirmation before retrying.";
  if (dispatch === "unsubmitted" && !native && !record.adoption && !record.result) {
    if (preparation === "preparing") return preparingDetail(record);
    if (preparation === "ready") return "Checkout prepared. Wait for worker admission before retrying.";
    return preparationFailureReason(record);
  }
  if (!native) return;
  const offline = record.retention === "unverified";
  const prefix = offline ? "Current worker state unavailable. Refresh to reconnect. Last confirmed state follows. " : "";
  if (!["blocked", "triage"].includes(native.status)) return offline ? "Current worker state unavailable. Reconnect and refresh this attempt." : undefined;
  const run = native.runId ? "Worker run " + native.runId : "Worker (run unknown)";
  const stage = native.status === "triage" ? " needs triage." : " blocked.";
  const endedAt = native.blocked?.endedAt;
  const progress = native.blocked ? " Exit confirmed" + (endedAt ? " at " + endedAt : "") + "." : " Exit is unconfirmed.";
  const reason = displayReason(native.blocked?.reason);
  const report = reason ? " Worker report: " + reason
    : native.blocked?.reasonWithheld ? " Cause unknown. Report withheld for privacy."
    : " Cause unknown. No safe report is available.";
  const staged = record.staged && native.runId && ["active", "review", "unpublished", "modified"].includes(record.retention);
  const next = !native.blocked || offline ? " Refresh before deciding."
    : record.resumeReview?.runId && record.resumeReview.runId === native.runId
      ? " Review the original run in Manager before requesting a resume."
      : !reason && staged ? " Check whether the checkout still exists and matches this run. Review any retained changes before authorizing another attempt."
      : " Check the assigned steps and resolve the blocker before authorizing another attempt.";
  return prefix + run + stage + progress + report + next;
}

function unsubmitted({ record, approvalState }: WorkerScope) {
  return record.dispatch === "unsubmitted" && !record.native && !record.adoption && !record.result &&
    (approvalState === "approved" || approvalState === "uncertain");
}

function summary(store: OperationalStore, scope: WorkerScope, observed?: WorkspaceWorkerRuntime): WorkspaceWorkerSummary {
  const { record, task, session, cardId } = scope;
  const exact = observed?.provenance === "observed" ? observed : undefined;
  const stage = unsubmitted(scope) ? record.preparation === "interrupted" || scope.approvalState === "uncertain"
    ? "never_submitted" : record.preparation === "ready" ? "prepared" : "preparing"
    : exact?.status ?? (record.dispatch === "queued" || record.dispatch === "settled" ? "unknown" : record.dispatch);
  const verification = exact?.runId && (exact.status === "done" || exact.status === "archived") &&
      record.result?.runId === exact.runId
    ? record.result.status : undefined;
  const preparation = stage === "preparing" ? preparingDetail(record)
    : stage === "never_submitted" ? preparationFailureReason(record) : undefined;
  return { requestId: record.requestId, stage, taskId: task.id, sessionId: session.id, name: store.workerName(task, session),
    ticket: store.linkedTaskIssue(task.id), cardId, dispatch: record.dispatch, retention: record.retention,
    ...(exact ? { nativeAvailability: "observed", observedAt: exact.observedAt, runId: exact.runId, verification }
      : { nativeAvailability: "unavailable",
        nextAction: preparation ? preparation + " Use inspect_workspace_worker with this sessionId to refresh."
          : "Use inspect_workspace_worker with this sessionId. A dispatch receipt does not prove a live run." }) };
}

function observe(board: Board, { record, cardId }: WorkerScope) {
  return cardId ? inspectNativeWorktrees(board.home, board.slug, [workerDispatchScope(record)]).get(record.id) : undefined;
}

function exactObservation(scope: WorkerScope, live?: NativeWorktreeObservation) {
  return scope.cardId !== undefined && live?.taskId === scope.cardId;
}

function blocker(status: string | undefined, live?: NativeWorktreeObservation): WorkspaceWorkerBlocker | undefined {
  if (status !== "triage" && status !== "blocked") return;
  const reason = displayReason(live?.triage?.reason ?? live?.summary);
  if (!live?.workerSettled || !live.runId) return { availability: "unavailable",
    action: "Cause unknown. Refresh the original run and check its assigned steps before retrying." };
  if (!reason) {
    const report = settledBlock(live)?.reasonWithheld ? "Report withheld for privacy." : "No safe report is available.";
    return { availability: "unavailable",
      action: "Cause unknown. " + report + " Review any retained changes for this run before authorizing another attempt." };
  }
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
  const enrolled = store.managerDelegations.discoveryPage(selected.id, offset, pageSize + 1);
  const admissions: NonNullable<ReturnType<typeof awaitingReservation>>[] = [];
  const requestOrder: EventId[] = [];
  let unavailable = 0;
  const entries = enrolled.slice(0, pageSize).map(requestId => {
    const row = store.workerWorktrees.findRequest(requestId);
    const scope = row?.record.requestId === requestId && workerScope(store, selected.id, board, row.record);
    return { requestId, row, scope };
  });
  // One bounded, read-only snapshot for all current bindings on this page.
  const observed = inspectNativeWorktrees(board.home, board.slug, entries.flatMap(({ scope }) =>
    scope && scope.currentOwner && scope.cardId ? [workerDispatchScope(scope.record)] : []));
  const page = entries.flatMap(({ requestId, row, scope }) => {
    if (!row) {
      const admission = view === "active" && awaitingReservation(store, selected.id, requestId);
      if (admission) {
        admissions.push(admission);
        requestOrder.push(requestId);
      }
      return [];
    }
    if (!scope) return [];
    const { revision } = row;
    // Give each previous binding its own bounded read so one unavailable native card cannot starve the rest.
    const live = scope.currentOwner ? observed.get(scope.record.id) : observe(board, scope);
    const confirmed = unsubmitted(scope) || scope.currentOwner || exactObservation(scope, live);
    if (store.workerWorktrees.find(scope.record.id)?.revision !== revision) return [];
    if (!confirmed) {
      unavailable++;
      return [];
    }
    if (store.workerWorktrees.workload(scope.record, live) !== view) return [];
    requestOrder.push(requestId);
    return [summary(store, scope, runtime(board, scope, live))];
  });
  if (store.workspaces.snapshot().selected?.id !== selected.id) return { view, workers: [] };
  return { workspaceId: selected.id, view, requestOrder, admissions, workers: page,
    unavailablePreviousBindings: unavailable ? { count: unavailable,
      reason: "The configured Hermes board could not verify those approved attempts by card, checkout, and receiver." } : undefined,
    nextOffset: enrolled.length > pageSize ? offset + pageSize : undefined };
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
  const currentAction: WorkspaceWorkerAction = { preparation: record.preparation, dispatch: record.dispatch,
    postWorkApplication: postWorkApplication(record, live),
    projectPreparation: projectPreparationEvidence(record.projectReadiness),
    reviewVerdict: { availability: "unavailable" }, testOutcome: { availability: "unavailable" } };
  if (unsubmitted(current)) return { ...summary(store, current), workspaceId: selected.id, workload: "active",
    assignment: { requestId: record.requestId, approvalId, approvalState, approvalRecordedAt, ownerBinding: "unbound" },
    currentAction,
    scope: { access: "read_only" }, runtime: { kind: "hermes-kanban", provenance: "unavailable", status: "unknown",
      reason: attemptDetail(record) ?? "The approved worker has not been submitted to Hermes." } };
  if (!current.currentOwner && !exactObservation(current, live)) return;
  const observed = runtime(board, current, live);
  const overview = summary(store, current, observed);
  currentAction.verification = overview.verification;
  currentAction.reviewVerdict = reportedWorkerReview(store, record, live);
  currentAction.testOutcome = reportedWorkerTests(store, record, live);
  return { ...overview, workspaceId: selected.id, workload: store.workerWorktrees.workload(record, live),
    assignment: { requestId: record.requestId, approvalId, approvalState, approvalRecordedAt,
      ownerBinding: current.currentOwner ? "current" : "previous_verified",
      profile: enrollment.profile.name, model: enrollment.profile.model, revision: record.source.revision, branch: record.branch },
    currentAction,
    scope: { access: "read_only", ownedPaths: enrollment.ownedPaths, workLocation },
    runtime: observed };
}
