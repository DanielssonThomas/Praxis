import type { ActivityCard } from "../../app/native/desktop-bridge.service";
import type { ActivityReview } from "./models/activity-review.model";

export function isActivityReview(card: ActivityCard | undefined): card is ActivityReview {
  return card?.phase.state === "attention";
}

export function matchesActivityReview(card: ActivityCard | undefined, review: ActivityReview): boolean {
  return isActivityReview(card)
    && card.requestId === review.requestId
    && card.phase.approval.id === review.phase.approval.id
    && card.phase.expiresAt === review.phase.expiresAt
    && card.actorId === review.actorId
    && card.action.kind === review.action.kind
    && card.action.target.kind === review.action.target.kind
    && card.action.target.id === review.action.target.id
    && (review.action.kind !== "task.delegate" || (card.delegationRuntime === review.delegationRuntime
      && JSON.stringify(card.scope) === JSON.stringify(review.scope)))
    && JSON.stringify(card.heldTicket) === JSON.stringify(review.heldTicket)
    && JSON.stringify(card.questionReview) === JSON.stringify(review.questionReview)
    && JSON.stringify(card.stopReview) === JSON.stringify(review.stopReview)
    && (review.action.kind !== "task.resume" || matchesResumeReview(card.resumeReview, review.resumeReview));
}

function matchesResumeReview(current: ActivityCard["resumeReview"], displayed: ActivityCard["resumeReview"]): boolean {
  return Boolean(current && displayed
    && current.nativeId === displayed.nativeId
    && current.runId === displayed.runId
    && current.role === displayed.role
    && current.jiraIssueId === displayed.jiraIssueId
    && current.blockKind === displayed.blockKind
    && current.reason === displayed.reason
    && current.guidance === displayed.guidance);
}

export function approvalIsOpen(review: ActivityReview, now: number): boolean {
  return Date.parse(review.phase.expiresAt) > now;
}
