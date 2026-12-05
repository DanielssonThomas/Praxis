import { ApprovalError, type TaskDelegation } from "@praxis/approvals";
import { contractVersion, eventIdSchema, eventSchema, principalIdSchema, type RuntimeSessionSnapshot } from "@praxis/contracts";
import { digestReviewedMessage, reviewedWorkerMessageText } from "@praxis/hermes-runtime";
import type { HermesKanban } from "@praxis/kanban";
import { workerDispatchScope, type OperationalStore, type WorkerMessageRequest } from "@praxis/state";
import { confirmedTaskApproval } from "./task-approval.js";
import { selectedWorkerReview, workerReviewBoardIdentity as boardIdentity, workerReviewDigest as digest } from "./worker-review-scope.js";

type Request = Parameters<TaskDelegation["preview"]>[0];
type WorkerRecord = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];
const messageActor = principalIdSchema.parse("principal_local_worker_message");
const changed = () => new ApprovalError("invalidated", "The exact active worker message scope changed. Request a new review.");
const reviewedScope = (record: WorkerRecord, physicalBoard: string, facts: object) =>
  digest([record.id, record.sessionId, record.source.workspaceId, record.scopeDigest, record.adoption, physicalBoard, facts]);

export class WorkerMessageReview {
  constructor(private readonly store: OperationalStore, private readonly board: HermesKanban,
    private readonly checkOperatorAuthority: () => void) {}

  binding(request: Request) {
    return selectedWorkerReview(this.store, this.board, request, messageActor, "task.message",
      this.store.workerWorktrees.messageRequest(request.requestId));
  }

  async request(record: WorkerRecord, submissionId: string, runId: string, text: string, lookup: () => WorkerRecord | undefined) {
    const run = Number(runId);
    const card = record.native?.taskId;
    if (!card || !Number.isSafeInteger(run) || run <= 0 || !reviewedWorkerMessageText.safeParse(text).success) throw changed();
    const key = digest([record.id, run, submissionId]);
    const requestId = eventIdSchema.parse(`event_message_${key}`);
    if (!(await this.board.triageOwner.messageCapability()).available) throw changed();
    const base = this.board.reviewedMessageClaim(workerDispatchScope(record), run);
    const physicalBoard = base && boardIdentity(base.board);
    if (!base || !physicalBoard) throw changed();
    const facts = { ...base, author: messageActor, text };
    const scopeDigest = reviewedScope(record, physicalBoard, facts);
    this.checkOperatorAuthority();
    const previous = this.store.workerWorktrees.messageRequest(requestId);
    if (previous) {
      if (previous.workerId !== record.id || previous.scopeDigest !== scopeDigest) throw changed();
      return { kind: "message" as const, requestId };
    }
    const scope = { ...facts, approval: scopeDigest };
    const saved: WorkerMessageRequest = { requestId, workerId: record.id, workspaceId: record.source.workspaceId,
      board: this.board.intakeBoard, boardIdentity: physicalBoard, card, run, scopeDigest,
      admission: { operation: `message_${key}`, digest: digestReviewedMessage(scope), scope } };
    const target = { kind: "task", id: record.taskId };
    const event = eventSchema.parse({ schemaVersion: contractVersion, id: requestId, occurredAt: new Date().toISOString(),
      subject: target, kind: "action.requested", details: { type: "action_request", actorId: messageActor,
        action: { schemaVersion: contractVersion, id: `action_message_${key}`, kind: "task.message", target } } });
    const inserted = this.store.appendEventIf(event, () => {
      this.checkOperatorAuthority();
      const current = lookup();
      const live = current && this.board.reviewedMessageClaim(workerDispatchScope(current), run);
      if (current?.id !== record.id || current.dispatch !== "queued" || !live || boardIdentity(live.board) !== physicalBoard ||
          reviewedScope(current, physicalBoard, { ...live, author: messageActor, text }) !== scopeDigest) throw changed();
      return this.store.workerWorktrees.reserveMessage(saved);
    });
    if (!inserted && this.store.workerWorktrees.messageRequest(requestId)?.admission.digest !== saved.admission.digest) throw changed();
    return { kind: "message" as const, requestId };
  }

  private verify(request: Request, expected?: string) {
    const bound = this.binding(request);
    this.checkOperatorAuthority();
    if (!bound) throw changed();
    const { approval, ...facts } = bound.saved.admission.scope;
    if ((expected !== undefined && bound.saved.scopeDigest !== expected) ||
        boardIdentity(facts.board) !== bound.saved.boardIdentity ||
        approval !== reviewedScope(bound.record, bound.saved.boardIdentity, facts)) throw changed();
    return bound;
  }

  private requireActive(request: Request, expected?: string) {
    const bound = this.verify(request, expected);
    const { saved, record } = bound;
    if (this.store.sessionControl(record.sessionId)) throw changed();
    const current = this.board.reviewedMessageClaim(workerDispatchScope(record), saved.run);
    const { approval, author, text } = saved.admission.scope;
    if (!current || approval !== reviewedScope(record, saved.boardIdentity, { ...current, author, text })) throw changed();
    return bound;
  }

  preview(request: Request) {
    const { saved, record } = this.requireActive(request);
    return { scopeDigest: saved.scopeDigest, sessionId: record.sessionId };
  }

  async execute(request: Request, expected: string) {
    const { saved, record } = this.requireActive(request, expected);
    const receipt = await this.board.triageOwner.appendMessage(saved.admission, () => {
      this.requireActive(request, expected);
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
