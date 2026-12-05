import type { Action, EventId, principalIdSchema } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";

export type DelegationRequest = { requestId: EventId; action: Action; actorId: ReturnType<typeof principalIdSchema.parse> };
type ReviewedTaskAction = "task.delegate" | "task.archive" | "task.resume" | "task.stop" | "task.message";

export function taskActionRequest(store: OperationalStore, requestId: string, kind: ReviewedTaskAction): DelegationRequest | undefined {
  const record = store.getEvent(requestId);
  if (record?.kind !== "action.requested" || record.details?.type !== "action_request") return;
  const { action, actorId } = record.details;
  if (action.kind === kind && action.target.kind === "task") return { requestId: record.id, action, actorId };
}

export function delegationRequest(store: OperationalStore, requestId: string): DelegationRequest | undefined {
  return taskActionRequest(store, requestId, "task.delegate");
}

export function confirmedTaskApproval(store: OperationalStore, requestId: string, scopeDigest: string,
  now = Date.now(), kind: ReviewedTaskAction = "task.delegate", recoveringDailyPlan = false) {
  const request = taskActionRequest(store, requestId, kind);
  if (!request) return;
  const stages = store.eventsFor(request.action.id).flatMap(({ details }) => details?.type === "action_lifecycle"
    && details.requestId === requestId && details.actionId === request.action.id ? [details.transition] : []);
  const evaluations = stages.filter((transition) => transition.stage === "evaluation");
  const decisions = stages.filter((transition) => transition.stage === "decision");
  const evaluation = evaluations[0]?.value;
  const decision = decisions[0]?.value;
  const settlements = stages.filter((transition) => transition.stage === "settlement");
  if (evaluations.length !== 1 || decisions.length !== 1 || settlements.some(({ value }) =>
      !recoveringDailyPlan || kind !== "task.delegate" || settlements.length !== 1 || value.outcome !== "uncertain")
    || evaluation?.mode !== "approval" || decision?.kind !== "approve"
    || evaluation.approval.actionId !== request.action.id || evaluation.approval.id !== decision.approvalId
    || evaluation.scopeDigest !== scopeDigest || decision.scopeDigest !== scopeDigest || Date.parse(evaluation.expiresAt) <= now) return;
  return request;
}
