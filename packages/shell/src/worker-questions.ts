import { eventIdSchema, type EventId, type SessionId, type WorkerQuestionScope, type WorkspaceId } from "@praxis/contracts";
import type { HermesKanban } from "@praxis/kanban";
import { workerReplyAcknowledgementId, workerReviewGrantDigest } from "@praxis/mcp";
import type { ManagedQuestionTools, McpGrant } from "@praxis/mcp";
import { workerDispatchScope, type OperationalStore, type WorkerMessageRequest } from "@praxis/state";
import { workerReviewBoardIdentity, workerReviewDigest } from "./worker-review-scope.js";
import type { ManagerReviewFence } from "./worker-review-scope.js";
import { observeContinuation } from "./worker-continuation.js";

type WorkerRecord = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];
type MessageClaim = NonNullable<ReturnType<HermesKanban["reviewedMessageClaim"]>>;

function questionScope(record: WorkerRecord, claim: Pick<MessageClaim, "card" | "run" | "claim">, boardIdentity: string): WorkerQuestionScope {
  return { workspaceId: record.source.workspaceId, requestId: record.requestId, workerId: record.id,
    boardIdentity, card: claim.card, run: claim.run, claim: claim.claim };
}

export function exactWorkerQuestion(store: OperationalStore, questionId: EventId, record: WorkerRecord,
  claim: Pick<MessageClaim, "card" | "run" | "claim">, boardIdentity: string): boolean {
  const question = store.getEvent(questionId);
  const identity = store.workerWorktrees.reportingOwner(record.requestId);
  return identity !== undefined && question?.kind === "worker.question" && question.subject.kind === "session" &&
    question.subject.id === record.sessionId && question.details?.type === "worker_report" &&
    question.details.actorId === `principal_managed_${identity}` && question.details.questionScope !== undefined &&
    workerReviewDigest(question.details.questionScope) === workerReviewDigest(questionScope(record, claim, boardIdentity));
}

export class WorkerQuestions implements ManagedQuestionTools {
  constructor(private readonly store: OperationalStore, private readonly board: HermesKanban,
    private readonly review?: ManagerReviewFence) {}

  private live(sessionId: SessionId) {
    const session = this.store.getSession(sessionId);
    const enrolled = session && this.store.workerWorktrees.preparedSession(sessionId, session.taskId);
    const record = enrolled && this.store.workerWorktrees.find(enrolled.key)?.record;
    if (!record || record.dispatch !== "queued" || record.board !== this.board.worktreeBoard ||
      !this.store.workerWorktrees.reportingOwner(record.requestId)) return;
    const workspace = this.store.workspaces.snapshot().records.find(({ id }) => id === record.source.workspaceId);
    if (!workspace || record.source.workspaceRoot !== workspace.root) return;
    const reservation = this.store.managerDelegations.request(record.requestId);
    if (reservation?.workspaceId !== workspace.id || reservation.sessionId !== sessionId || reservation.taskId !== record.taskId ||
      reservation.repositoryId !== record.source.repositoryId || reservation.checkoutId !== record.source.checkoutId) return;
    const active = this.board.observePreparedWorktrees([workerDispatchScope(record)]).get(record.id);
    if (active?.status !== "running" || !active.activeRunId || active.taskId !== record.native?.taskId) return;
    const claim = this.board.reviewedMessageClaim(workerDispatchScope(record), Number(active.activeRunId));
    const boardIdentity = claim && workerReviewBoardIdentity(claim.board);
    if (claim && boardIdentity) return { record, scope: questionScope(record, claim, boardIdentity) };
  }

  bind(grant: McpGrant, sessionId: SessionId) {
    const reporter = this.store.workerWorktrees.reporting(grant.tokenDigest);
    if (reporter?.dispatch !== "queued" || reporter.sessionId !== sessionId || grant.principalId !== `principal_managed_${reporter.identity}`) return;
    const current = this.live(sessionId);
    if (current?.record.requestId === reporter.requestId && current.record.taskId === reporter.taskId) return current.scope;
  }

  async readScope(grant: McpGrant, workspaceId: WorkspaceId, sessionId: SessionId) {
    if (this.store.workspaces.snapshot().selected?.id !== workspaceId) return;
    const authorize = await this.review?.prepare({ principalId: grant.principalId, grantDigest: workerReviewGrantDigest(grant) },
      workspaceId, "question");
    const currentScope = () => {
      if (!authorize?.() || this.store.workspaces.snapshot().selected?.id !== workspaceId) return;
      const { scope } = this.live(sessionId) ?? {};
      if (scope?.workspaceId === workspaceId) return scope;
    };
    const scope = currentScope();
    if (!scope) return;
    return { scope, current: () => JSON.stringify(currentScope()) === JSON.stringify(scope) };
  }

  private continuation(answer: WorkerMessageRequest) {
    const row = this.store.managerResumes.latest(answer.workerId, answer.run);
    if (!row || (row.phase !== "admitted" && row.phase !== "released")) return;
    const { record } = row;
    const { scope } = record.admission;
    if (record.workspaceId === answer.workspaceId && scope.card === answer.card && scope.prior === answer.run &&
        scope.board === answer.admission.scope.board && scope.priorClaim === answer.admission.scope.claim &&
        scope.questionId === answer.questionId && scope.replyId === answer.requestId) return record;
  }

  delivery(questionId: EventId) {
    const answer = this.store.workerWorktrees.latestQuestionReply(questionId);
    if (!answer) return "unresolved" as const;
    const continuation = this.continuation(answer);
    if (!this.board.observeReviewedMessage(answer.admission) && (!continuation || !observeContinuation(continuation))) {
      return "unresolved" as const;
    }
    const acknowledgement = this.store.getEvent(workerReplyAcknowledgementId(answer.requestId));
    return acknowledgement?.details?.type === "worker_report" && acknowledgement.details.acknowledgesReply === answer.requestId
      ? "worker_acknowledged" as const : "queued" as const;
  }

  mayAcknowledge(grant: McpGrant, sessionId: SessionId, replyId: EventId): boolean {
    const answer = this.store.workerWorktrees.messageRequest(replyId);
    if (!answer) return this.acknowledgeLocalContinuation(grant, sessionId, replyId);
    if (!answer?.questionId || this.store.workerWorktrees.latestQuestionReply(answer.questionId)?.requestId !== replyId) return false;
    const current = this.bind(grant, sessionId);
    const worker = current && this.store.workerWorktrees.find(current.workerId)?.record;
    if (!current || !worker || answer.workerId !== current.workerId || answer.card !== current.card ||
        answer.boardIdentity !== current.boardIdentity || answer.workspaceId !== current.workspaceId ||
        !exactWorkerQuestion(this.store, answer.questionId, worker,
          { card: answer.card, run: answer.run, claim: answer.admission.scope.claim }, answer.boardIdentity)) return false;
    if (current.run === answer.run) {
      return answer.admission.scope.claim === current.claim && this.board.observeReviewedMessage(answer.admission) !== undefined;
    }
    const continuation = current.run > answer.run && this.continuation(answer);
    return Boolean(continuation && continuation.originalRequestId === worker.requestId && continuation.sessionId === sessionId &&
      continuation.taskId === worker.taskId && observeContinuation(continuation, current));
  }

  private acknowledgeLocalContinuation(grant: McpGrant, sessionId: SessionId, replyId: EventId): boolean {
    if (!/^event_message_[a-f0-9]{64}$/.test(replyId)) return false;
    const requestId = eventIdSchema.parse(replyId.replace(/^event_message_/, "event_"));
    const row = this.store.managerResumes.request(requestId);
    if (!row?.record.localBlockingAnswer || (row.phase !== "admitted" && row.phase !== "released")) return false;
    const { record } = row;
    const { scope } = record.admission;
    if (scope.replyId !== replyId || !scope.questionId || !scope.priorClaim || record.sessionId !== sessionId ||
        this.store.workerWorktrees.latestQuestionReply(scope.questionId)) return false;
    const current = this.bind(grant, sessionId);
    const worker = current && this.store.workerWorktrees.find(current.workerId)?.record;
    return Boolean(current && worker && current.run > scope.prior && current.card === scope.card &&
      current.workspaceId === record.workspaceId && current.requestId === record.originalRequestId &&
      current.workerId === record.workerId && worker.taskId === record.taskId &&
      exactWorkerQuestion(this.store, scope.questionId, worker,
        { card: scope.card, run: scope.prior, claim: scope.priorClaim }, current.boardIdentity) && observeContinuation(record, current));
  }
}
