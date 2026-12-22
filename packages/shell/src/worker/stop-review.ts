import { ApprovalError } from "@praxis/approvals";
import { contractVersion, eventIdSchema, eventSchema, principalIdSchema, type RuntimeSessionSnapshot } from "@praxis/contracts";
import { digestReviewedStop } from "@praxis/hermes-runtime";
import type { HermesKanban } from "@praxis/kanban";
import { workerDispatchScope, type OperationalStore, type WorkerReviewManager, type WorkerStopRequest } from "@praxis/state";
import { confirmedTaskApproval, taskActionRequest } from "../task-approval.js";
import { currentPairedReview, selectedWorkerReview, workerReviewBoardIdentity as boardIdentity, workerReviewDigest as digest } from "./review-scope.js";
import type { ManagerReviewFence, ManagerReviewSubmission, PairedReviewSubmission } from "./models/review-scope.model.js";
import type { Request, WorkerRecord } from "./models/stop-review.model.js";

const stopActor = principalIdSchema.parse("principal_local_worker_stop");
const releasableReviews = new Set(["denied", "expired", "invalidated", "refused"]);
const changed = () => new ApprovalError("invalidated", "The exact active worker stop scope changed. Request a new review.");

const reviewDigest = (record: WorkerRecord, physicalBoard: string, facts: object, manager?: WorkerReviewManager, client?: WorkerStopRequest["client"]) =>
  digest([record.id, record.source.workspaceId, record.scopeDigest, record.adoption, physicalBoard, facts,
    ...(manager ? [record.sessionId, manager] : []), ...(client ? [record.sessionId, client] : [])]);

export class WorkerStopReview {
  constructor(private readonly store: OperationalStore, private readonly board: HermesKanban,
    private readonly checkOperatorAuthority: () => void, private readonly managerCurrent?: ManagerReviewFence) {}

  binding(request: Request) {
    return selectedWorkerReview(this.store, this.board, request, stopActor, "task.stop",
      this.store.workerWorktrees.stopRequest(request.requestId));
  }

  private reviewReleased(saved: WorkerStopRequest) {
    const request = taskActionRequest(this.store, saved.requestId, "task.stop");
    if (!request) return false;
    const stages = this.store.eventsFor(request.action.id).flatMap(({ details }) =>
      details?.type === "action_lifecycle" && details.requestId === saved.requestId ? [details.transition] : []);
    const released = stages.some(({ stage, value }) =>
      (stage === "evaluation" && value.mode === "refused") ||
      (stage === "decision" && (value.kind === "deny" || releasableReviews.has(value.kind))) ||
      (stage === "settlement" && value.outcome === "invalidated"));
    if (released) return true;
    if ((saved.manager && !this.managerCurrent?.current(saved.manager, saved.workspaceId, "stop")) ||
        (saved.client && !currentPairedReview(this.store, saved.workspaceId, saved.client))) {
      return !stages.some(({ stage, value }) => stage === "decision" && value.kind === "approve");
    }
    return false;
  }

  runForReview(record: WorkerRecord, runId: string | undefined, client?: WorkerStopRequest["client"]) {
    if (!runId || record.dispatch !== "queued" || !record.native?.taskId) return;
    if (record.adoption ? record.native.taskId !== record.adoption.card : client?.delegationId !== record.requestId) return;
    const previous = this.store.workerWorktrees.latestStop(record.id, Number(runId));
    if (!previous || this.reviewReleased(previous)) return runId;
  }

  async request(record: WorkerRecord, submissionId: string, runId: string, lookup: () => WorkerRecord | undefined,
    submitter?: ManagerReviewSubmission, paired?: PairedReviewSubmission) {
    const run = Number(runId);
    const card = record.native?.taskId;
    if (!card || !Number.isSafeInteger(run) || run <= 0) throw changed();
    const manager = submitter?.manager;
    const client = paired?.client;
    if (client && (manager || record.requestId !== client.delegationId)) throw changed();
    const actor = client ? principalIdSchema.parse("principal_paired_" + client.id) : manager?.principalId ?? stopActor;
    const key = client ? digest(["paired", client.id, submissionId]) :
      digest([record.id, run, submissionId, ...(manager ? [manager] : [])]);
    const requestId = eventIdSchema.parse(`event_stop_${key}`);
    const managerCurrent = manager && await this.managerCurrent?.prepare(manager, record.source.workspaceId, "stop");
    const verifySubmitter = () => {
      submitter?.authorize();
      this.checkOperatorAuthority();
      if (manager && !managerCurrent?.()) throw changed();
      if (client && !currentPairedReview(this.store, record.source.workspaceId, client)) throw changed();
    };
    if (submitter || client) verifySubmitter();
    const prior = this.store.workerWorktrees.stopRequest(requestId);
    if (prior) {
      if (prior.workerId !== record.id || prior.run !== run || prior.card !== card ||
          prior.client?.id !== client?.id || prior.client?.version !== client?.version ||
          prior.client?.delegationId !== client?.delegationId) throw changed();
      return { kind: "stop" as const, requestId };
    }
    if (!this.runForReview(record, runId, client)) throw changed();
    paired?.checkAllowance();
    if (client) {
      const active = this.board.observePreparedWorktrees([workerDispatchScope(record)]).get(record.id);
      if (active?.activeRunId !== runId || active.status !== "running" || active.taskId !== card) throw changed();
    }
    const base = await this.board.triageOwner.stopScope(card, run);
    if (!("card" in base)) throw changed();
    const physicalBoard = boardIdentity(base.board);
    if (!physicalBoard) throw changed();
    const scopeDigest = reviewDigest(record, physicalBoard, base, manager, client);
    const scope = { ...base, approval: scopeDigest };
    const saved: WorkerStopRequest = { requestId, workerId: record.id, workspaceId: record.source.workspaceId,
      board: this.board.intakeBoard, boardIdentity: physicalBoard, card, run, scopeDigest,
      ...(manager && { manager }), ...(client && { client }),
      admission: { operation: `stop_${key}`, digest: digestReviewedStop(scope), scope } };
    const target = { kind: "task", id: record.taskId };
    const event = eventSchema.parse({ schemaVersion: contractVersion, id: requestId, occurredAt: new Date().toISOString(),
      subject: target, kind: "action.requested", details: { type: "action_request", actorId: actor,
        action: { schemaVersion: contractVersion, id: `action_stop_${key}`, kind: "task.stop", target } } });
    const inserted = this.store.appendEventIf(event, () => {
      verifySubmitter();
      const current = lookup();
      const active = current && this.board.observePreparedWorktrees([workerDispatchScope(current)]).get(current.id);
      if (current?.id !== record.id || current.scopeDigest !== record.scopeDigest || active?.activeRunId !== runId ||
          active.taskId !== card || (client && active.status !== "running") || boardIdentity(base.board) !== physicalBoard) throw changed();
      const previous = this.store.workerWorktrees.latestStop(record.id, run);
      if (previous?.requestId === requestId) return false;
      if (previous && !this.reviewReleased(previous)) throw changed();
      if (!this.store.workerWorktrees.reserveStop(saved)) return false;
      if (paired) {
        paired.checkAllowance();
        this.store.mcpClients.bind(saved.workspaceId, requestId, paired.client.id, paired.client.version);
      }
      return true;
    });
    if (!inserted && !this.store.workerWorktrees.stopRequest(requestId)) throw changed();
    return { kind: "stop" as const, requestId };
  }

  private verify(request: Request, expected?: string, requireCurrentGrant = true) {
    const bound = this.binding(request);
    this.checkOperatorAuthority();
    if (!bound || this.store.sessionControl(bound.record.sessionId)) throw changed();
    if (requireCurrentGrant && bound.saved.client &&
        !currentPairedReview(this.store, bound.saved.workspaceId, bound.saved.client)) throw changed();
    if (requireCurrentGrant && bound.saved.manager &&
        !this.managerCurrent?.current(bound.saved.manager, bound.saved.workspaceId, "stop")) throw changed();
    const { approval, ...facts } = bound.saved.admission.scope;
    if ((expected !== undefined && bound.saved.scopeDigest !== expected) ||
        boardIdentity(facts.board) !== bound.saved.boardIdentity ||
        approval !== reviewDigest(bound.record, bound.saved.boardIdentity, facts, bound.saved.manager, bound.saved.client)) throw changed();
    return bound;
  }

  private async prepareActiveReview(request: Request, expected?: string) {
    const { saved, record } = this.verify(request, expected);
    const live = await this.board.triageOwner.stopScope(saved.card, saved.run);
    const { approval, ...reviewed } = saved.admission.scope;
    if (!("card" in live) || digest(live) !== digest(reviewed)) throw changed();
    const current = saved.manager && await this.managerCurrent?.prepare(saved.manager, saved.workspaceId, "stop");
    const verify = () => {
      if (saved.manager && !current?.()) throw changed();
      return this.verify(request, approval);
    };
    verify();
    return { saved, record, verify };
  }

  async preview(request: Request) {
    const { saved, record } = await this.prepareActiveReview(request);
    return { scopeDigest: saved.scopeDigest, sessionId: record.sessionId };
  }

  async execute(request: Request, expected: string, authorize?: () => void) {
    const { saved, record, verify } = await this.prepareActiveReview(request, expected);
    authorize?.();
    const receipt = await this.board.triageOwner.requestStop(saved.admission, () => {
      authorize?.();
      verify();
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
      const { saved, record } = this.verify(request, undefined, false);
      if (saved.outcome === "confirmed") return this.snapshot(record, true);
      const superseded = { refusal: "The reviewed stop was superseded by a separate native outcome." };
      if (saved.outcome === "superseded") return superseded;
      const receipt = await this.board.triageOwner.observeStop(saved.admission, () => this.verify(request, saved.scopeDigest, false));
      if (!("state" in receipt)) return;
      if (receipt.state !== "requested") this.store.workerWorktrees.settleStop(saved, receipt.state);
      return receipt.state === "superseded" ? superseded : this.snapshot(record, receipt.state === "confirmed");
    } catch { /* An unverified binding never settles the operator's stop. */ }
  }

  pairedStatus(record: WorkerRecord): "confirmed" | "pending" | undefined {
    const runId = record.native?.runId;
    if (!runId || record.retention === "unverified") return;
    const stop = this.store.workerWorktrees.latestStop(record.id, Number(runId));
    if (!stop?.client || stop.client.delegationId !== record.requestId || stop.card !== record.native?.taskId ||
        String(stop.run) !== runId || stop.outcome === "superseded") return;
    const request = taskActionRequest(this.store, stop.requestId, "task.stop");
    if (!request) return;
    try {
      const bound = this.verify(request, stop.scopeDigest);
      if (bound.record.native?.runId !== runId || bound.record.sessionId !== record.sessionId) return;
      if (bound.saved.outcome === "confirmed") return "confirmed";
      if (!bound.saved.outcome && !this.reviewReleased(bound.saved)) return "pending";
    } catch { /* An unverified binding cannot establish a stop for this assignment. */ }
  }

  confirmedStop(record: WorkerRecord, runId: string): WorkerStopRequest | undefined {
    const stop = this.store.workerWorktrees.latestStop(record.id, Number(runId));
    if (stop?.outcome !== "confirmed" || String(stop.run) !== runId || stop.card !== record.native?.taskId) return;
    try {
      const request = taskActionRequest(this.store, stop.requestId, "task.stop");
      if (request) return this.verify(request, stop.scopeDigest, false).saved;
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
