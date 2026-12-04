import type { Action, EventId } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";

export type DelegationRequest = { requestId: EventId; action: Action; actorId: string };

export function taskActionRequest(store: OperationalStore, requestId: string, kind: "task.delegate" | "task.archive"): DelegationRequest | undefined {
  const record = store.getEvent(requestId);
  if (record?.kind !== "action.requested" || record.details?.type !== "action_request") return;
  const { action, actorId } = record.details;
  if (action.kind === kind && action.target.kind === "task") return { requestId: record.id, action, actorId };
}

export function delegationRequest(store: OperationalStore, requestId: string): DelegationRequest | undefined {
  return taskActionRequest(store, requestId, "task.delegate");
}

export function confirmedTaskApproval(store: OperationalStore, requestId: string, scopeDigest: string,
  now = Date.now(), kind: "task.delegate" | "task.archive" = "task.delegate") {
  const request = taskActionRequest(store, requestId, kind);
  if (!request) return;
  const stages = store.eventsFor(request.action.id).flatMap(({ details }) => details?.type === "action_lifecycle"
    && details.requestId === requestId && details.actionId === request.action.id ? [details.transition] : []);
  const evaluations = stages.filter((transition) => transition.stage === "evaluation");
  const decisions = stages.filter((transition) => transition.stage === "decision");
  const evaluation = evaluations[0]?.value;
  const decision = decisions[0]?.value;
  if (evaluations.length !== 1 || decisions.length !== 1 || stages.some(({ stage }) => stage === "settlement")
    || evaluation?.mode !== "approval" || decision?.kind !== "approve"
    || evaluation.approval.actionId !== request.action.id || evaluation.approval.id !== decision.approvalId
    || evaluation.scopeDigest !== scopeDigest || decision.scopeDigest !== scopeDigest || Date.parse(evaluation.expiresAt) <= now) return;
  return request;
}
