import { createHash } from "node:crypto";
import type { ApprovalActivity } from "@praxis/approvals";
import { eventIdSchema, workspaceIdSchema } from "@praxis/contracts";
import { workerReplyAcknowledgementId } from "@praxis/mcp";
import type { ManagedDelegation, OperationalStore } from "@praxis/state";
import { z } from "zod";
import type { NativeEvidence } from "../models/hermes-worktrees.model.js";

export const attemptPreference = z.strictObject({
  workspaceId: workspaceIdSchema, requestId: eventIdSchema, revision: z.int().nonnegative(),
  evidence: z.string().regex(/^[a-f0-9]{64}$/), dismissed: z.boolean(),
});
export type AttemptPreference = z.infer<typeof attemptPreference>;
export function attemptObservation(requestId: AttemptPreference["requestId"], receipt: NativeEvidence) {
  // Keep native messages, summaries, paths and prior runs out of the display projection.
  return { requestId, live: receipt && {
    taskId: receipt.taskId, runId: receipt.runId, activeRunId: receipt.activeRunId, status: receipt.status,
    outcome: receipt.outcome, workerSettled: receipt.workerSettled, blockedQuestion: Boolean(receipt.blockedQuestion),
    triageQuestionUncertain: receipt.triageQuestionUncertain,
  } };
}
export type AttemptObservation = ReturnType<typeof attemptObservation>;
type OverviewAttempt = Pick<ManagedDelegation, "taskId" | "sessionId"> & {
  number: number; lineage?: string; pending?: string; earlierQuestion?: boolean; preference?: AttemptPreference; runId?: string;
};

export function inspectAttempt(store: OperationalStore, workspaceId: AttemptPreference["workspaceId"],
  { requestId, live }: AttemptObservation, activity: ApprovalActivity[] | undefined): OverviewAttempt | undefined {
  const request = store.managerDelegations.request(requestId);
  const lifecycle = store.workerWorktrees;
  const stored = lifecycle.findRequest(requestId);
  if (!request || !stored || request.workspaceId !== workspaceId || stored.record.source.workspaceId !== workspaceId ||
      store.workspaces.snapshot().selected?.id !== workspaceId) return;
  const { record, revision } = stored;
  const { native, taskId, sessionId, result, dispatch } = record;
  if (request.taskId !== taskId || request.sessionId !== sessionId) return;
  const pending = (reason: string) => ({ taskId, sessionId, number: 0, pending: reason });
  if (store.sessionControl(sessionId)) return pending("Session control requires resolution.");
  if (live?.blockedQuestion || live?.triageQuestionUncertain) return pending("Review the current worker question in Manager.");
  if (record.resumeReview) return pending("Review the worker resume request in Activity.");
  // A repeated title, issue key, card, or even an identical commit is not a retry relationship.
  const scope = request.collaboration;
  const lineage = scope && JSON.stringify([workspaceId, scope.planId, scope.roleId, record.source.repositoryId,
    record.source.checkoutId, record.source.revision]);
  const number = scope?.number ?? 0;
  const interrupted = !native && !live && !result && !record.adoption && dispatch === "unsubmitted" &&
    record.preparation === "interrupted" && record.projectReadiness?.application?.cleanup !== "unverified";
  const related = (activity ?? []).filter(item => item.requestId === requestId || item.action.target.id === taskId ||
    item.action.target.id === sessionId);
  if (related.some(item => ["processing", "attention", "escalated"].includes(item.state) ||
        (item.state === "uncertain" && !(interrupted && item.requestId === requestId)) ||
        (item.state === "resolved" && item.native?.status === "stopping"))) return pending("Review the current Activity request.");
  const settled = native?.runId && live?.workerSettled && !live.activeRunId &&
    live.taskId === native.taskId && live.runId === native.runId &&
    live.status === native.status && live.outcome === native.outcome && record.retention !== "unverified";
  const verified = settled && native?.outcome === "completed" && (native.status === "done" || native.status === "archived") &&
      dispatch === "settled" && result?.status === "complete" && result.runId === native.runId &&
      result.application?.stage === "post_work" && result.application.status === "passed" &&
      result.application.cleanup === "closed" && result.sourceIdentity && result.sourceIdentity === result.application.sourceIdentity;
  const failed = settled && native?.outcome === "failed" && ["blocked", "done", "archived"].includes(native.status) &&
    (dispatch === "settled" || (dispatch === "queued" && native.status === "blocked" &&
      lifecycle.reviewedReporting(requestId)?.runId === native.runId)) && !result;
  // Surface actionable events before ruling out a replacement or a display preference.
  const events = store.eventsFor(sessionId);
  const taskEvents = store.eventsFor(taskId);
  if ([...events, ...taskEvents].some(event => event.kind === "action.requested" && event.id !== requestId &&
      !related.some(item => item.requestId === event.id))) {
    return pending(activity ? "Review the new Activity request." : "Activity is unavailable. Reconnect and check the new request.");
  }
  for (const event of events) {
    if (event.kind !== "worker.question") continue;
    const reply = lifecycle.latestQuestionReply(event.id);
    const ack = reply && store.getEvent(workerReplyAcknowledgementId(reply.requestId));
    if (!reply || ack?.details?.type !== "worker_report" || ack.subject.id !== sessionId ||
        ack.details.acknowledgesReply !== reply.requestId) {
      const reason = reply
        ? "Receipt of the reply is unconfirmed. Review the question in Manager."
        : "Review the unanswered worker question in Manager.";
      // Removed checkouts have no live reader. Only the lifecycle owner can confirm their release.
      const released = !live && record.retention === "removed" && lifecycle.workload(record) === "history" &&
        (!result || result.runId === native?.runId);
      return { ...pending(reason), earlierQuestion: Boolean(settled || released) };
    }
  }
  if (!interrupted && !failed && !verified) return;
  if (!related.some(item => item.requestId === requestId) || record.retention === "removing" || record.retention === "removed" ||
      lifecycle.reportingOwner(requestId) || lifecycle.applications.preventsCleanup(record.id)) return;
  if (verified) return { taskId, sessionId, lineage, number, runId: native.runId };
  const evidence = createHash("sha256").update(JSON.stringify([workspaceId, requestId, revision, native?.runId,
    events.at(-1)?.id, taskEvents.at(-1)?.id, related.map(item => [item.requestId, item.state])])).digest("hex");
  const saved = store.overviewPreferences.read(workspaceId, requestId);
  return { taskId, sessionId, lineage, number, preference: { workspaceId, requestId, revision: saved.revision, evidence,
    dismissed: saved.dismissed && saved.evidence === evidence } };
}
