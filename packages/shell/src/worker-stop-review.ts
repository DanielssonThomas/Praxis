import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { ApprovalError, type TaskDelegation } from "@praxis/approvals";
import { contractVersion, eventIdSchema, eventSchema, principalIdSchema, type RuntimeSessionSnapshot } from "@praxis/contracts";
import { digestReviewedStop } from "@praxis/hermes-runtime";
import type { HermesKanban } from "@praxis/kanban";
import { workerDispatchScope, type OperationalStore, type WorkerStopRequest } from "@praxis/state";
import { confirmedTaskApproval, taskActionRequest } from "./task-approval.js";

type Request = Parameters<TaskDelegation["preview"]>[0];
type WorkerRecord = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];
const stopActor = principalIdSchema.parse("principal_local_worker_stop");
const releasableReviews = new Set(["denied", "expired", "invalidated", "refused"]);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const changed = () => new ApprovalError("invalidated", "The exact active worker stop scope changed. Request a new review.");

function boardIdentity(path: string) {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n) throw changed();
  return digest([file.dev, file.ino, file.birthtimeNs].map(String));
}

const reviewDigest = (record: WorkerRecord, physicalBoard: string, facts: object) =>
  digest([record.id, record.source.workspaceId, record.scopeDigest, record.adoption, physicalBoard, facts]);

export class WorkerStopReview {
  constructor(private readonly store: OperationalStore, private readonly board: HermesKanban,
    private readonly checkOperatorAuthority: () => void) {}

  binding(request: Request) {
    if (request.actorId !== stopActor || request.action.kind !== "task.stop" || request.action.target.kind !== "task") return;
    const saved = this.store.workerWorktrees.stopRequest(request.requestId);
    const event = taskActionRequest(this.store, request.requestId, "task.stop");
    if (!saved || !event || digest(event) !== digest(request) || saved.board !== this.board.intakeBoard ||
        this.store.workspaces.snapshot().selected?.id !== saved.workspaceId) return;
    const record = this.store.workerWorktrees.find(saved.workerId)?.record;
    const confirmed = record && this.store.ticketIntake.confirmedAdoption(saved.board, saved.card, saved.workspaceId);
    if (record && confirmed && record.adoption?.intakeKey === confirmed.intakeKey && record.adoption.card === saved.card &&
        record.taskId === request.action.target.id && record.native?.taskId === saved.card &&
        record.source.workspaceId === saved.workspaceId && record.board === this.board.worktreeBoard) return { saved, record };
  }

  private reviewReleased(saved: WorkerStopRequest) {
    const request = taskActionRequest(this.store, saved.requestId, "task.stop");
    return request && this.store.eventsFor(request.action.id).some(({ details }) => {
      if (details?.type !== "action_lifecycle" || details.requestId !== saved.requestId) return false;
      const { stage, value } = details.transition;
      return (stage === "evaluation" && value.mode === "refused") ||
        (stage === "decision" && (value.kind === "deny" || releasableReviews.has(value.kind))) ||
        (stage === "settlement" && value.outcome === "invalidated");
    });
  }

  runForReview(record: WorkerRecord, runId: string | undefined) {
    if (!runId || record.dispatch !== "queued" || !record.adoption || record.native?.taskId !== record.adoption.card) return;
    const previous = this.store.workerWorktrees.latestStop(record.id, Number(runId));
    if (!previous || this.reviewReleased(previous)) return runId;
  }

  async request(record: WorkerRecord, submissionId: string, runId: string, lookup: () => WorkerRecord | undefined) {
    const run = Number(runId);
    const card = record.native?.taskId;
    if (!card || !Number.isSafeInteger(run) || run <= 0) throw changed();
    const key = digest([record.id, run, submissionId]);
    const requestId = eventIdSchema.parse(`event_stop_${key}`);
    if (this.store.workerWorktrees.stopRequest(requestId)?.workerId === record.id) return { kind: "stop" as const, requestId };
    if (!this.runForReview(record, runId)) throw changed();
    const base = await this.board.triageOwner.stopScope(card, run);
    if (!("card" in base)) throw changed();
    const physicalBoard = boardIdentity(base.board);
    const scopeDigest = reviewDigest(record, physicalBoard, base);
    const scope = { ...base, approval: scopeDigest };
    const saved: WorkerStopRequest = { requestId, workerId: record.id, workspaceId: record.source.workspaceId,
      board: this.board.intakeBoard, boardIdentity: physicalBoard, card, run, scopeDigest,
      admission: { operation: `stop_${key}`, digest: digestReviewedStop(scope), scope } };
    const target = { kind: "task", id: record.taskId };
    const event = eventSchema.parse({ schemaVersion: contractVersion, id: requestId, occurredAt: new Date().toISOString(),
      subject: target, kind: "action.requested", details: { type: "action_request", actorId: stopActor,
        action: { schemaVersion: contractVersion, id: `action_stop_${key}`, kind: "task.stop", target } } });
    const inserted = this.store.appendEventIf(event, () => {
      this.checkOperatorAuthority();
      const current = lookup();
      const active = current && this.board.observePreparedWorktrees([workerDispatchScope(current)]).get(current.id);
      if (current?.id !== record.id || current.scopeDigest !== record.scopeDigest || active?.activeRunId !== runId ||
          active.taskId !== card || boardIdentity(base.board) !== physicalBoard) throw changed();
      const previous = this.store.workerWorktrees.latestStop(record.id, run);
      if (previous?.requestId === requestId) return false;
      if (previous && !this.reviewReleased(previous)) throw changed();
      return this.store.workerWorktrees.reserveStop(saved);
    });
    if (!inserted && !this.store.workerWorktrees.stopRequest(requestId)) throw changed();
    return { kind: "stop" as const, requestId };
  }

  private verify(request: Request, expected?: string) {
    const bound = this.binding(request);
    this.checkOperatorAuthority();
    if (!bound || this.store.sessionControl(bound.record.sessionId)) throw changed();
    const { approval, ...facts } = bound.saved.admission.scope;
    if ((expected !== undefined && bound.saved.scopeDigest !== expected) ||
        boardIdentity(facts.board) !== bound.saved.boardIdentity ||
        approval !== reviewDigest(bound.record, bound.saved.boardIdentity, facts)) throw changed();
    return bound;
  }

  async preview(request: Request) {
    const { saved, record } = this.verify(request);
    const live = await this.board.triageOwner.stopScope(saved.card, saved.run);
    const { approval, ...reviewed } = saved.admission.scope;
    if (!("card" in live) || digest(live) !== digest(reviewed)) throw changed();
    this.verify(request, approval);
    return { scopeDigest: saved.scopeDigest, sessionId: record.sessionId };
  }

  async execute(request: Request, expected: string) {
    await this.preview(request);
    const { saved, record } = this.verify(request, expected);
    const receipt = await this.board.triageOwner.requestStop(saved.admission, () => {
      this.verify(request, expected);
      if (!confirmedTaskApproval(this.store, request.requestId, expected, Date.now(), "task.stop")) throw changed();
    });
    if ("denied" in receipt || "unavailable" in receipt) throw changed();
    if (!("state" in receipt)) throw new Error("The exact stop request could not be verified.");
    if (receipt.state !== "requested") this.store.workerWorktrees.settleStop(saved, receipt.state);
    if (receipt.state === "superseded") throw changed();
    return this.snapshot(record, receipt.state === "confirmed");
  }

  async observe(request: Request) {
    try {
      const { saved, record } = this.verify(request);
      if (saved.outcome === "confirmed") return this.snapshot(record, true);
      const superseded = { refusal: "The reviewed stop was superseded by a separate native outcome." };
      if (saved.outcome === "superseded") return superseded;
      const receipt = await this.board.triageOwner.observeStop(saved.admission, () => this.verify(request, saved.scopeDigest));
      if (!("state" in receipt)) return;
      if (receipt.state !== "requested") this.store.workerWorktrees.settleStop(saved, receipt.state);
      return receipt.state === "superseded" ? superseded : this.snapshot(record, receipt.state === "confirmed");
    } catch { /* An unverified binding never settles the operator's stop. */ }
  }

  confirmedStop(record: WorkerRecord, runId: string): WorkerStopRequest | undefined {
    const stop = this.store.workerWorktrees.latestStop(record.id, Number(runId));
    if (stop?.outcome !== "confirmed" || String(stop.run) !== runId || stop.card !== record.native?.taskId) return;
    try {
      const request = taskActionRequest(this.store, stop.requestId, "task.stop");
      if (request) return this.verify(request, stop.scopeDigest).saved;
    } catch { /* The historical receipt must still match the exact owner and board. */ }
  }

  private snapshot(record: WorkerRecord, confirmed: boolean): RuntimeSessionSnapshot {
    return { schemaVersion: contractVersion, taskId: record.taskId, sessionId: record.sessionId,
      status: confirmed ? "stopped" : "stopping",
      output: { availability: "available", truncated: false, text: confirmed
        ? "Hermes confirmed the exact worker exited. The retained checkout is ready for review."
        : "Stop requested for the exact run. Waiting for Hermes to confirm worker exit." } };
  }
}
