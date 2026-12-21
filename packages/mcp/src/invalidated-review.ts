import { createHash } from "node:crypto";
import { join } from "node:path";
import type { EventId, WorkspaceId } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import type { Board } from "./models/workspace-workers.model.js";
import { workerDirectoryAnchor } from "./worker-checkpoint.js";

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// A known local request can have a terminal decision without ever creating an approved worker.
// Read existing evidence only. Running an approval inspection here could itself decide a pending request.
export function invalidatedReview(store: OperationalStore, board: Board, workspaceId: WorkspaceId, requestId: EventId) {
  try {
    if (!/^event_[a-f0-9]{64}$/.test(requestId) || !/^[a-f0-9]{64}$/.test(board.identity)) return;
    const selection = store.workspaces.selectionRevision();
    const workspace = store.workspaces.requireSelected(workspaceId);
    const enrollment = store.managerDelegations.request(requestId);
    if (!enrollment || enrollment.workspaceId !== workspaceId || enrollment.requestId !== requestId ||
        enrollment.clientRequest || enrollment.heldCard || enrollment.dailyPlan || enrollment.collaboration) return;

    const { taskId, sessionId, repositoryId, checkoutId, base, revision } = enrollment;
    const key = requestId.slice(6);
    const request = store.getEvent(requestId);
    const details = request?.details;
    if (taskId !== "task_" + key || sessionId !== "session_" + key ||
        request?.id !== requestId || request.kind !== "action.requested" ||
        request.subject.kind !== "task" || request.subject.id !== taskId ||
        details?.type !== "action_request" || details.actorId !== "principal_praxis_local_delegation" ||
        details.action.id !== "action_" + key || details.action.kind !== "task.delegate" ||
        details.action.target.kind !== "task" || details.action.target.id !== taskId) return;
    const { action, actorId } = details;
    const stages = store.eventsFor(action.id);
    if (stages.length !== 2 || store.getEvent("event_" + fingerprint([action.id, "settlement"]))) return;
    const [evaluation, decision] = stages.map(event => {
      const entry = event.details;
      if (entry?.type !== "action_lifecycle" || entry.requestId !== requestId || entry.actionId !== action.id ||
          event.subject.kind !== "action" || event.subject.id !== action.id ||
          event.kind !== "action." + entry.transition.stage ||
          event.id !== "event_" + fingerprint([action.id, entry.transition.stage])) return;
      return entry.transition;
    });
    if (evaluation?.stage !== "evaluation" || evaluation.value.mode !== "approval" ||
        evaluation.value.approval.actionId !== action.id || evaluation.value.approval.id !== "approval_" + fingerprint(action.id) ||
        (evaluation.value.sessionId && evaluation.value.sessionId !== sessionId) ||
        decision?.stage !== "decision" || decision.value.kind !== "invalidated" ||
        decision.value.scopeDigest !== evaluation.value.scopeDigest) return;

    const task = store.getTask(taskId);
    const session = store.getSession(sessionId);
    const checkout = store.workspaces.registeredCheckout(workspaceId, repositoryId, checkoutId);
    if (task?.id !== taskId || session?.id !== sessionId || session.taskId !== taskId ||
        !checkout?.repositoryAnchor || !checkout.checkoutAnchor || !checkout.checkoutRootAnchor ||
        fingerprint(checkout) !== enrollment.checkoutIdentity) return;
    const workspaceRoot = workspace.root;
    const worktreeRoot = join(workspaceRoot, "praxis", "worktrees");
    const source = { workspaceId, repositoryId, checkoutId, path: checkout.path,
      repositoryAnchor: checkout.repositoryAnchor, checkoutAnchor: checkout.checkoutAnchor,
      checkoutRootAnchor: checkout.checkoutRootAnchor, base, revision,
      workspaceRoot, worktreeRoot, worktreeRootAnchor: workerDirectoryAnchor(worktreeRoot) };

    // The supported modes and capacities were bound by the preview but are absent without a reservation.
    const modes = ["on_demand", "compatible_downloads", "evaluate_migration"];
    const { scopeDigest } = evaluation.value;
    const workers = store.workerWorktrees;
    if (!modes.some(mode => [1, 2, 3, 4].some(capacity => fingerprint(workers.scopeDigestInput(
      { requestId, action, actorId }, { ...enrollment, assignee: enrollment.profile.name }, task, session,
      source, board.identity, mode, capacity)) === scopeDigest))) return;
    const id = "worker_" + fingerprint([requestId, sessionId]);
    if (workers.findRequest(requestId) || workers.find(id) || workers.preparedSession(sessionId, taskId) ||
        workers.applications.hasLease(id) || store.workspaces.selectionRevision() !== selection) return;

    return { workspaceId, requestId, state: "invalidated", dispatch: "unsubmitted", reusable: false,
      nextAction: "Check the original decision in Activity. Review the selected worker before making a new request." } as const;
  } catch {
    // Missing or unreadable local evidence has the same response as a foreign request.
    return;
  }
}
