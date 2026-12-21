import { ApprovalError } from "@praxis/approvals";
import { contractVersion, eventIdSchema, eventSchema, principalIdSchema, type EventId, type RuntimeSessionSnapshot } from "@praxis/contracts";
import { digestReviewedMessage, reviewedWorkerMessageText } from "@praxis/hermes-runtime";
import type { HermesKanban } from "@praxis/kanban";
import { workerDispatchScope, type OperationalStore, type WorkerMessageRequest, type WorkerReviewManager } from "@praxis/state";
import { confirmedTaskApproval, taskActionRequest } from "../task-approval.js";
import { currentPairedReview, selectedWorkerReview, workerReviewBoardIdentity as boardIdentity, workerReviewDigest as digest } from "./review-scope.js";
import type { ManagerReviewFence, ManagerReviewSubmission, PairedReviewSubmission } from "./models/review-scope.model.js";
import { exactWorkerQuestion } from "./questions.js";
import type { Request, WorkerRecord } from "./models/message-review.model.js";

const messageActor = principalIdSchema.parse("principal_local_worker_message");
const changed = () => new ApprovalError("invalidated", "The exact active worker message scope changed. Request a new review.");
const reviewedScope = (record: WorkerRecord, physicalBoard: string, facts: object, manager?: WorkerReviewManager, client?: WorkerMessageRequest["client"]) =>
  digest([record.id, record.sessionId, record.source.workspaceId, record.scopeDigest, record.adoption, physicalBoard, facts,
    ...(manager ? [manager] : []), ...(client ? [client] : [])]);

export class WorkerMessageReview {
  constructor(private readonly store: OperationalStore, private readonly board: HermesKanban,
    private readonly checkOperatorAuthority: () => void, private readonly managerCurrent?: ManagerReviewFence) {}

  binding(request: Request) {
    return selectedWorkerReview(this.store, this.board, request, messageActor, "task.message",
      this.store.workerWorktrees.messageRequest(request.requestId));
  }

  async request(record: WorkerRecord, submissionId: string, runId: string, text: string, lookup: () => WorkerRecord | undefined,
    submitter?: ManagerReviewSubmission, questionId?: EventId, paired?: PairedReviewSubmission) {
    const run = Number(runId);
    const card = record.native?.taskId;
    if (!card || !Number.isSafeInteger(run) || run <= 0 || !reviewedWorkerMessageText.safeParse(text).success) throw changed();
    const manager = submitter?.manager;
    const client = paired?.client;
    if (client && (manager || !questionId || record.requestId !== client.delegationId)) throw changed();
    const actor = client ? principalIdSchema.parse("principal_paired_" + client.id) : manager?.principalId ?? messageActor;
    // Each submitter needs a separate idempotency key and the same exact question proof.
    const key = digest([record.id, run, submissionId, ...(manager ? [manager] : []), ...(client ? [client] : []), ...(questionId ? [questionId] : [])]);
    const requestId = eventIdSchema.parse(`event_message_${key}`);
    if (questionId) {
      text = `Reply to worker question ${questionId}. After reading the answer, acknowledge it with report_worker (phase progress, replyId ${requestId}).\n\n${text}`;
      if (!reviewedWorkerMessageText.safeParse(text).success || Buffer.byteLength(text) > 1800) {
        throw new ApprovalError("invalid_input", "Shorten the answer to leave room for the worker acknowledgement instruction.");
      }
    }
    if (!(await this.board.triageOwner.messageCapability()).available) throw changed();
    const base = this.board.reviewedMessageClaim(workerDispatchScope(record), run);
    const physicalBoard = base && boardIdentity(base.board);
    if (!base || !physicalBoard) throw changed();
    if (questionId && !exactWorkerQuestion(this.store, questionId, record, base, physicalBoard)) throw changed();
    const facts = { ...base, author: actor, text };
    const scopeDigest = reviewedScope(record, physicalBoard, facts, manager, client);
    const managerCurrent = manager && await this.managerCurrent?.prepare(manager, record.source.workspaceId, "message");
    const verifySubmitter = () => {
      submitter?.authorize();
      if (client && !currentPairedReview(this.store, record.source.workspaceId, client)) throw changed();
      this.checkOperatorAuthority();
      if (manager && !managerCurrent?.()) throw changed();
    };
    verifySubmitter();
    const previous = this.store.workerWorktrees.messageRequest(requestId);
    if (previous) {
      if (previous.workerId !== record.id || previous.scopeDigest !== scopeDigest ||
          (questionId && this.store.workerWorktrees.latestQuestionReply(questionId)?.requestId !== requestId)) throw changed();
      return { kind: "message" as const, requestId };
    }
    if (questionId && !this.canReserveReply(questionId)) {
      throw new ApprovalError("invalidated", "This question already has a reply request. Inspect its Activity review before retrying.");
    }
    paired?.checkAllowance();
    const scope = { ...facts, approval: scopeDigest };
    const saved: WorkerMessageRequest = { requestId, workerId: record.id, workspaceId: record.source.workspaceId,
      board: this.board.intakeBoard, boardIdentity: physicalBoard, card, run, scopeDigest,
      ...(manager && { manager }),
      ...(client && { client }),
      ...(questionId && { questionId }),
      admission: { operation: `message_${key}`, digest: digestReviewedMessage(scope), scope } };
    const target = { kind: "task", id: record.taskId };
    const event = eventSchema.parse({ schemaVersion: contractVersion, id: requestId, occurredAt: new Date().toISOString(),
      subject: target, kind: "action.requested", details: { type: "action_request", actorId: actor,
        action: { schemaVersion: contractVersion, id: `action_message_${key}`, kind: "task.message", target } } });
    const inserted = this.store.appendEventIf(event, () => {
      verifySubmitter();
      const current = lookup();
      const live = current && this.board.reviewedMessageClaim(workerDispatchScope(current), run);
      if (current?.id !== record.id || current.dispatch !== "queued" || !live || boardIdentity(live.board) !== physicalBoard ||
          reviewedScope(current, physicalBoard, { ...live, author: actor, text }, manager, client) !== scopeDigest) throw changed();
      if (questionId && (!exactWorkerQuestion(this.store, questionId, current, live, physicalBoard) ||
          !this.canReserveReply(questionId))) throw changed();
      if (!this.store.workerWorktrees.reserveMessage(saved)) return false;
      if (paired) {
        paired.checkAllowance();
        this.store.mcpClients.bind(saved.workspaceId, requestId, paired.client.id, paired.client.version);
      }
      return true;
    });
    if (!inserted && this.store.workerWorktrees.messageRequest(requestId)?.admission.digest !== saved.admission.digest) throw changed();
    return { kind: "message" as const, requestId };
  }

  private canReserveReply(questionId: EventId): boolean {
    const prior = this.store.workerWorktrees.latestQuestionReply(questionId);
    if (!prior) return true;
    const request = taskActionRequest(this.store, prior.requestId, "task.message");
    if (!request) return false;
    const stages = this.store.eventsFor(request.action.id).flatMap(({ details }) => details?.type === "action_lifecycle" &&
      details.requestId === request.requestId && details.actionId === request.action.id ? [details.transition] : []);
    // Only a refusal before approval can free the question. A lost native receipt remains ambiguous.
    if (stages.some(stage => stage.stage === "settlement")) return false;
    const decisions = stages.filter(stage => stage.stage === "decision");
    const decision = decisions[0]?.value;
    if (decisions.length === 1 && decision?.scopeDigest === prior.scopeDigest &&
        (decision.kind === "deny" || decision.kind === "expired" || decision.kind === "invalidated")) return true;
    if (decisions.length !== 0) return false;
    if (prior.client) return !currentPairedReview(this.store, prior.workspaceId, prior.client);
    return prior.manager !== undefined && !this.managerCurrent?.current(prior.manager, prior.workspaceId, "message");
  }

  private verify(request: Request, expected?: string) {
    const bound = this.binding(request);
    this.checkOperatorAuthority();
    if (!bound) throw changed();
    const { approval, ...facts } = bound.saved.admission.scope;
    if ((expected !== undefined && bound.saved.scopeDigest !== expected) ||
        boardIdentity(facts.board) !== bound.saved.boardIdentity ||
        approval !== reviewedScope(bound.record, bound.saved.boardIdentity, facts, bound.saved.manager, bound.saved.client)) throw changed();
    return bound;
  }

  private requireActive(request: Request, expected?: string, managerCurrent?: () => boolean) {
    const bound = this.verify(request, expected);
    const { saved, record } = bound;
    if (saved.manager && !managerCurrent?.()) throw changed();
    if (saved.client && !currentPairedReview(this.store, saved.workspaceId, saved.client)) throw changed();
    if (this.store.sessionControl(record.sessionId)) throw changed();
    const current = this.board.reviewedMessageClaim(workerDispatchScope(record), saved.run);
    const { approval, author, text } = saved.admission.scope;
    if (!current || approval !== reviewedScope(record, saved.boardIdentity, { ...current, author, text }, saved.manager, saved.client)) throw changed();
    if (saved.questionId && (this.store.workerWorktrees.latestQuestionReply(saved.questionId)?.requestId !== saved.requestId ||
      !exactWorkerQuestion(this.store, saved.questionId, record, current, saved.boardIdentity))) throw changed();
    return bound;
  }

  private async prepareManager(request: Request, expected?: string) {
    const { saved } = this.verify(request, expected);
    if (saved.manager) return this.managerCurrent?.prepare(saved.manager, saved.workspaceId, "message");
  }

  async preview(request: Request) {
    const managerCurrent = await this.prepareManager(request);
    const { saved, record } = this.requireActive(request, undefined, managerCurrent);
    return { scopeDigest: saved.scopeDigest, sessionId: record.sessionId };
  }

  async execute(request: Request, expected: string, authorize?: () => void) {
    const managerCurrent = await this.prepareManager(request, expected);
    const { saved, record } = this.requireActive(request, expected, managerCurrent);
    authorize?.();
    const receipt = await this.board.triageOwner.appendMessage(saved.admission, () => {
      authorize?.();
      this.requireActive(request, expected, managerCurrent);
      if (!confirmedTaskApproval(this.store, request.requestId, expected, Date.now(), "task.message")) throw changed();
    });
    if ("denied" in receipt || "unavailable" in receipt) throw changed();
    if (!("state" in receipt)) throw new Error("The exact queued message receipt could not be verified.");
    return this.snapshot(record);
  }

  observe(request: Request) {
    try {
      const { saved, record } = this.verify(request);
      if (this.board.observeReviewedMessage(saved.admission)) return this.snapshot(record);
    } catch { /* An unverified binding or receipt cannot corroborate a message. */ }
  }

  private snapshot(record: WorkerRecord): RuntimeSessionSnapshot {
    return { schemaVersion: contractVersion, taskId: record.taskId, sessionId: record.sessionId, status: "queued",
      output: { availability: "available", truncated: false, text: "The note is queued on the Hermes card. Worker delivery is unverified." } };
  }
}
