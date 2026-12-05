import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApprovalError, type TaskDelegation } from "@praxis/approvals";
import { digestReviewedMessage } from "@praxis/hermes-runtime";
import { actionSchema, contractVersion, eventIdSchema, eventSchema, workspaceIdSchema } from "@praxis/contracts";
import type { RuntimeSessionSnapshot } from "@praxis/contracts";
import { ticketIntakeBody, type HermesKanban } from "@praxis/kanban";
import { workerDispatchScope, type ManagedDelegation, type ManagerResume, type OperationalStore } from "@praxis/state";
import { z } from "zod";
import { localDelegationActor } from "./manager-delegation.js";
import type { WorkerProfileAuthority } from "./manager-delegation.js";
import { confirmedTaskApproval, taskActionRequest } from "./task-approval.js";
import { workerRecoverySource } from "./worker-worktree-git.js";
import { exactWorkerQuestion } from "./worker-questions.js";
import { workerReviewBoardIdentity } from "./worker-review-scope.js";

type Request = Parameters<TaskDelegation["preview"]>[0];
type Worker = NonNullable<ReturnType<OperationalStore["workerWorktrees"]["find"]>>["record"];
type OwnerScope = ManagerResume["admission"]["scope"];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = (value: unknown) => sha256(JSON.stringify(value ?? null));
function matchesRecoveryBoard(path: string, expected: ManagerResume["recoveryBoard"]) {
  if (!expected || realpathSync.native(path) !== path) return false;
  const file = lstatSync(path, { bigint: true });
  return file.isFile() && file.ino !== 0n && file.dev.toString() === expected.device && file.ino.toString() === expected.file;
}
const invalidated = () => new ApprovalError("invalidated", "The prepared recovery scope changed or is unavailable. Review the current card.");
const resumeRunId = z.string().regex(/^[1-9][0-9]{0,15}$/).refine((value) => Number.isSafeInteger(Number(value)));
const guidance = z.string().trim().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= 512 &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u.test(value));
export const resumeRequest = z.strictObject({
  kind: z.literal("request_resume"), workspaceId: workspaceIdSchema, requestId: eventIdSchema,
  runId: resumeRunId, submissionId: z.uuid(), guidance,
});
export type BeginResume = z.infer<typeof resumeRequest>;

export function matchesResumeProfile(store: OperationalStore, original: ManagedDelegation, workers?: WorkerProfileAuthority) {
  const plan = original.dailyPlan?.version === 2 ? original.dailyPlan : undefined;
  const profile = plan ? original.profile : store.managerDelegations.profile(original.workspaceId);
  return Boolean(profile && profile.identity === original.profile.identity && profile.name === original.profile.name &&
    (!plan || (plan.profileIdentity === profile.identity && plan.hold.workerId === profile.name)) &&
    workers?.matches(profile));
}

export function originalResumeCard(store: OperationalStore, worker: Worker, original: ManagedDelegation, intakeBoard: string) {
  const { heldCard } = original;
  const { adoption, preparedBrief } = worker;
  if (!heldCard) return !adoption && preparedBrief ? { title: original.title, body: preparedBrief } : undefined;
  if (!adoption || heldCard.board !== intakeBoard || heldCard.card !== worker.native?.taskId ||
      adoption.card !== heldCard.card || adoption.intakeKey !== heldCard.intakeKey || adoption.branch !== worker.branch ||
      adoption.checkoutIdentity !== worker.staged?.ownerIdentity || adoption.approval !== worker.scopeDigest) return;
  const intake = store.ticketIntake.confirmedAdoption(heldCard.board, heldCard.card, original.workspaceId);
  if (intake?.intakeKey !== heldCard.intakeKey) return;
  return { title: intake.original.title, body: ticketIntakeBody(intake.original), source: intake.original.source, adoption };
}

const preparedLinks = z.object({
  site: z.string().min(1).max(2048), cloudId: z.string().min(1).max(256),
  links: z.array(z.object({
    issueId: z.string().regex(/^[1-9][0-9]{0,20}$/), project: z.string().regex(/^[A-Z][A-Z0-9]*$/),
    taskId: z.string(), worktreeId: z.string(), checkout: z.string(), assignee: z.string(),
  })).max(100),
});

export function proposedBlockingAnswer(store: OperationalStore, board: HermesKanban, worker: Worker, run: number,
  block: { boardPath: string; claim: string; questionId: string }) {
  const questionId = eventIdSchema.safeParse(block.questionId).data;
  const physical = workerReviewBoardIdentity(block.boardPath);
  const card = worker.native?.taskId;
  if (!questionId || !physical || !card || store.sessionControl(worker.sessionId) ||
      !exactWorkerQuestion(store, questionId, worker, { card, run, claim: block.claim }, physical)) return;
  const reply = store.workerWorktrees.latestQuestionReply(questionId);
  if (!reply?.manager || reply.questionId !== questionId || reply.workerId !== worker.id || reply.workspaceId !== worker.source.workspaceId ||
      reply.board !== board.intakeBoard || reply.boardIdentity !== physical || reply.card !== card || reply.run !== run) return;
  const request = taskActionRequest(store, reply.requestId, "task.message");
  const { admission: { scope } } = reply;
  if (!request || request.action.target.id !== worker.taskId || request.actorId !== reply.manager.principalId ||
      scope.author !== request.actorId || scope.approval !== reply.scopeDigest || scope.board !== block.boardPath ||
      scope.card !== card || scope.run !== run || scope.claim !== block.claim ||
      reply.admission.operation !== reply.requestId.replace("event_message_", "message_") ||
      digestReviewedMessage(scope) !== reply.admission.digest) return;
  // The pending answer is proposal text. The new operator decision is the only continuation authority.
  if (store.eventsFor(request.action.id).some(({ details }) => details?.type === "action_lifecycle" &&
      details.requestId === request.requestId && (details.transition.stage === "decision" || details.transition.stage === "settlement"))) return;
  const prefix = `Reply to worker question ${questionId}. After reading the answer, acknowledge it with report_worker (phase progress, replyId ${reply.requestId}).\n\n`;
  const question = store.getEvent(questionId);
  const questionText = question?.details?.type === "worker_report" ? question.details.message : undefined;
  if (!scope.text.startsWith(prefix) || !questionText) return;
  const answer = scope.text.slice(prefix.length);
  if (!answer || answer.trim() !== answer || Buffer.byteLength(answer) > 1400) return;
  return { questionId, replyId: reply.requestId, priorClaim: block.claim, answer, questionText };
}
export class ManagerResumeService {
  constructor(private readonly store: OperationalStore, private readonly database: string,
    private readonly board: HermesKanban, private readonly authority: () => void, private readonly workers?: WorkerProfileAuthority) {}

  private jiraBinding(worker: Worker) {
    const path = join(dirname(this.database), "jira-prepared-status.json");
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.size > 128_000) throw invalidated();
      const { site, cloudId, links } = preparedLinks.parse(JSON.parse(readFileSync(path, "utf8")));
      const matching = links.filter(({ taskId, worktreeId }) => taskId === worker.native?.taskId || worktreeId === worker.id);
      if (!matching.length) return undefined;
      const [link] = matching;
      if (matching.length !== 1 || link.taskId !== worker.native?.taskId || link.worktreeId !== worker.id ||
          link.checkout !== worker.path || link.assignee !== worker.assignee ||
          links.filter(({ issueId }) => issueId === link.issueId).length !== 1) throw invalidated();
      return { site, cloudId, issueId: link.issueId, project: link.project };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw invalidated();
    }
  }

  private requireScope(requestId: BeginResume["requestId"], workspaceId: BeginResume["workspaceId"]) {
    this.authority();
    this.store.workspaces.requireSelected(workspaceId);
    const original = this.store.managerDelegations.request(requestId);
    const worker = this.store.workerWorktrees.findRequest(requestId)?.record;
    if (!original || !worker?.native || !worker.staged || !worker.preparedBrief || original.workspaceId !== workspaceId ||
        worker.source.workspaceId !== workspaceId || worker.taskId !== original.taskId || worker.sessionId !== original.sessionId ||
        worker.board !== this.board.worktreeBoard || worker.assignee !== original.profile.name ||
        worker.preparation !== "ready" || !["queued", "settled"].includes(worker.dispatch) ||
        ["unverified", "removing", "removed"].includes(worker.retention) || this.store.workerWorktrees.applications.preventsCleanup(worker.id)) {
      throw invalidated();
    }
    const checkout = this.store.workspaces.registeredCheckout(workspaceId, original.repositoryId, original.checkoutId);
    if (!matchesResumeProfile(this.store, original, this.workers) ||
        !checkout || fingerprint(checkout) !== original.checkoutIdentity ||
        checkout.path !== worker.source.path || checkout.checkoutRootAnchor !== worker.source.checkoutRootAnchor) throw invalidated();
    return { worker, original, jira: this.jiraBinding(worker) };
  }

  private async descriptor(input: Pick<BeginResume, "requestId" | "workspaceId" | "runId" | "guidance">) {
    const { worker, original, jira } = this.requireScope(input.requestId, input.workspaceId);
    const expected = originalResumeCard(this.store, worker, original, this.board.intakeBoard);
    if (!expected) throw invalidated();
    const maxRetries = expected.adoption ? null : 1;
    const native = await this.board.observePreparedWorktree(workerDispatchScope(worker));
    if (!native || native.taskId !== worker.native?.taskId || !native.workerSettled || native.runId !== input.runId) throw invalidated();
    const question = native.status === "blocked" ? native.blockedQuestion : undefined;
    const recovery = question ?? (native.status === "triage" && native.blockLoop ? native.triage : undefined);
    if (!recovery || recovery.title !== expected.title || recovery.body !== expected.body || recovery.maxRetries !== maxRetries) throw invalidated();
    const proposed = question && proposedBlockingAnswer(this.store, this.board, worker, Number(input.runId), question);
    const owner = this.board.triageOwner;
    const capability = await owner.recoveryCapability();
    if (!capability.available || (question && (!proposed || !capability.answers))) throw invalidated();
    const blockKind = recovery.blockKind;
    const recoveryBinding = capability.binding;
    const [boardPath, device, file] = capability.board;
    if (boardPath !== recovery.boardPath) throw invalidated();
    const recoveryBoard = { device, file };
    const checkoutIdentity = await owner.checkoutIdentity(worker.path);
    if (!checkoutIdentity || (expected.adoption && expected.adoption.checkoutIdentity !== checkoutIdentity)) throw invalidated();
    const recoverySource = await workerRecoverySource(worker, original.ownedPaths).catch(() => { throw invalidated(); });
    const current = this.requireScope(input.requestId, input.workspaceId);
    if (current.worker.id !== worker.id || fingerprint(current.jira) !== fingerprint(jira)) throw invalidated();
    const { questionText, ...answer } = proposed ?? {};
    const scope: OwnerScope = {
      board: recovery.boardPath, card: native.taskId, prior: Number(input.runId), title: recovery.title,
      body: recovery.body, receiver: worker.assignee, checkout: worker.path, checkoutIdentity,
      reason: recovery.reason, guidance: input.guidance,
      blockKind, maxRetries, ...answer,
    };
    const digest = fingerprint(Object.fromEntries((Object.keys(scope) as (keyof OwnerScope)[]).sort().map(key => [key, scope[key]])));
    const scopeDigest = fingerprint([worker.id, worker.scopeDigest, worker.source, original.ownedPaths, recoverySource,
      expected.source, expected.adoption, jira, digest, recoveryBinding, recoveryBoard, ...(questionText ? [questionText] : [])]);
    return { worker, jira, scope, digest, scopeDigest, recoverySource, recoveryBinding, recoveryBoard, questionText };
  }

  async request(input: BeginResume, verify: () => void) {
    const requestId = eventIdSchema.parse(`event_${fingerprint(["resume", input.requestId, input.submissionId])}`);
    const recorded = this.store.managerResumes.request(requestId)?.record;
    if (recorded) {
      if (recorded.workspaceId !== input.workspaceId || recorded.admission.scope.prior !== Number(input.runId) ||
          recorded.admission.scope.guidance !== input.guidance) throw invalidated();
      this.requireScope(recorded.originalRequestId, recorded.workspaceId);
      return requestId;
    }
    const { worker, jira, scope, digest, scopeDigest, recoverySource, recoveryBinding, recoveryBoard, questionText } = await this.descriptor(input);
    const pending = this.pending(worker.id, scope.prior);
    if (pending) {
      if (pending.scopeDigest === scopeDigest) return pending.requestId;
      throw new ApprovalError("invalidated", "Decide the current resume review in Activity before changing its guidance.");
    }
    const operation = requestId.replace("event_", "resume_");
    const record = {
      requestId, originalRequestId: input.requestId, workerId: worker.id, workspaceId: input.workspaceId,
      taskId: worker.taskId, sessionId: worker.sessionId, ...(jira && { jira }), scopeDigest, recoverySource, recoveryBinding, recoveryBoard,
      ...(questionText && { questionText }), admission: { operation, scope, digest },
    };
    this.store.recordManagerResume(record, eventSchema.parse({
      schemaVersion: contractVersion, id: requestId, kind: "action.requested", occurredAt: new Date().toISOString(),
      subject: { kind: "task", id: worker.taskId },
      details: { type: "action_request", actorId: localDelegationActor, action: actionSchema.parse({
        schemaVersion: contractVersion, id: requestId.replace("event_", "action_"), kind: "task.resume",
        target: { kind: "task", id: worker.taskId },
      }) },
    }), () => {
      verify();
      const current = this.requireScope(input.requestId, input.workspaceId);
      if (current.worker.id !== worker.id || fingerprint(current.jira) !== fingerprint(jira)) throw invalidated();
      this.requireAnswer(record, current.worker);
      if (this.pending(worker.id, scope.prior)) throw invalidated();
    });
    return requestId;
  }

  private requireAnswer(record: ManagerResume, worker: Worker) {
    const { prior, questionId, replyId, priorClaim, answer } = record.admission.scope;
    if (!questionId) return;
    const observed = this.board.observePreparedWorktrees([workerDispatchScope(worker)]).get(worker.id);
    const block = observed?.blockedQuestion;
    const proposal = block && proposedBlockingAnswer(this.store, this.board, worker, prior, block);
    if (!proposal || observed?.runId !== String(prior) ||
        fingerprint(proposal) !== fingerprint({ questionId, replyId, priorClaim, answer, questionText: record.questionText })) throw invalidated();
  }
  private pending(workerId: string, prior: number) {
    const row = this.store.managerResumes.latest(workerId, prior);
    if (!row || row.phase === "refused") return;
    if (row.phase !== "requested") throw invalidated();
    const request = taskActionRequest(this.store, row.record.requestId, "task.resume");
    if (!request) throw invalidated();
    const closed = this.store.eventsFor(request.action.id).some(({ details }) => {
      if (details?.type !== "action_lifecycle" || details.requestId !== request.requestId) return false;
      const { stage, value } = details.transition;
      return (stage === "evaluation" && value.mode === "refused") ||
        (stage === "decision" && ["deny", "invalidated", "expired"].includes(value.kind)) ||
        (stage === "settlement" && value.outcome === "invalidated");
    });
    if (!closed) return row.record;
  }

  localRecord(request: Request) {
    const recorded = taskActionRequest(this.store, request.requestId, "task.resume");
    if (request.actorId !== localDelegationActor || !recorded || fingerprint(request) !== fingerprint(recorded)) return;
    const row = this.store.managerResumes.request(request.requestId);
    return row?.record.taskId === request.action.target.id ? row : undefined;
  }

  async preview(request: Request) {
    const row = this.localRecord(request);
    if (row?.phase !== "requested") return;
    const { record } = row;
    try {
      const descriptor = await this.descriptor({
        requestId: record.originalRequestId, workspaceId: record.workspaceId,
        runId: String(record.admission.scope.prior), guidance: record.admission.scope.guidance,
      });
      if (descriptor.scopeDigest === record.scopeDigest && descriptor.recoveryBinding === record.recoveryBinding &&
          fingerprint(descriptor.recoveryBoard) === fingerprint(record.recoveryBoard)) {
        return { scopeDigest: record.scopeDigest, sessionId: record.sessionId };
      }
    } catch { /* An unread current scope cannot authorize the recovery. */ }
  }

  async execute(request: Request, expected: string): Promise<RuntimeSessionSnapshot> {
    const row = this.localRecord(request);
    if (!row || (await this.preview(request))?.scopeDigest !== expected) throw invalidated();
    const { record } = row;
    if (!record.recoveryBinding || !record.recoveryBoard) throw invalidated();
    if (!this.store.admitManagerResume(record, () => {
      const { jira } = this.requireScope(record.originalRequestId, record.workspaceId);
      if (fingerprint(jira) !== fingerprint(record.jira) ||
          !confirmedTaskApproval(this.store, record.requestId, expected, Date.now(), "task.resume")) throw invalidated();
    })) throw invalidated();
    const owner = this.board.triageOwner;
    try {
      const { worker, original } = this.requireScope(record.originalRequestId, record.workspaceId);
      const finalSource = await workerRecoverySource(worker, original.ownedPaths);
      this.requireAnswer(record, worker);
      const final = this.requireScope(record.originalRequestId, record.workspaceId);
      if (worker.id !== record.workerId || final.worker.id !== record.workerId ||
          finalSource !== record.recoverySource || fingerprint(final.jira) !== fingerprint(record.jira) ||
          !confirmedTaskApproval(this.store, record.requestId, expected, Date.now(), "task.resume")) throw invalidated();
    } catch {
      this.store.managerResumes.settle(record.requestId, "refused");
      throw invalidated();
    }
    const result = await owner.releaseAdmitted(record.admission, record.recoveryBinding);
    if ("released" in result) {
      this.store.managerResumes.settle(record.requestId, "released");
      return this.snapshot(record);
    }
    if ("denied" in result || "unavailable" in result) {
      this.store.managerResumes.settle(record.requestId, "refused");
      throw invalidated();
    }
    throw new Error("The native release outcome needs the matching owner receipt.");
  }

  reconcile(request: Request) {
    const row = this.localRecord(request);
    if (!row || row.phase === "requested" || row.phase === "refused") return;
    const { record } = row;
    try {
      const { worker, jira } = this.requireScope(record.originalRequestId, record.workspaceId);
      if (worker.id !== record.workerId || fingerprint(jira) !== fingerprint(record.jira)) return;
      if (row.phase === "admitted") {
        const { operation, digest, scope } = record.admission;
        if (!matchesRecoveryBoard(scope.board, record.recoveryBoard)) return;
        const database = new DatabaseSync(scope.board, { readOnly: true, timeout: 250 });
        try {
          const rows = database.prepare(`SELECT payload FROM task_events WHERE task_id=? AND run_id=?
            AND kind=? AND json_extract(payload,'$.operation')=?
            AND json_extract(payload,'$.digest')=? AND json_extract(payload,'$.released')='todo' LIMIT 2`)
            .all(scope.card, scope.prior, scope.questionId ? "admitted_question_continuation" : "admitted_triage_release", operation, digest);
          if (rows.length !== 1 || typeof rows[0].payload !== "string" || rows[0].payload.length > 1024 ||
              !matchesRecoveryBoard(scope.board, record.recoveryBoard)) return;
          if (scope.questionId) {
            const receipt = JSON.parse(rows[0].payload);
            if (receipt.questionId !== scope.questionId || receipt.replyId !== scope.replyId ||
                !Number.isSafeInteger(receipt.commentId) || receipt.commentId <= 0 ||
                !database.prepare("SELECT 1 FROM task_comments WHERE id=? AND task_id=? AND author='native-recovery' AND body=?")
                  .get(receipt.commentId, scope.card,
                    `Operator-reviewed answer to Worker question ${scope.questionId} (reply ${scope.replyId}).\n\n${scope.answer}`)) return;
          }
        } finally { database.close(); }
        if (!matchesRecoveryBoard(scope.board, record.recoveryBoard)) return;
        this.store.managerResumes.settle(record.requestId, "released");
      }
      return this.snapshot(record);
    } catch { /* Never repeat a release merely to inspect its outcome. */ }
  }

  private snapshot(record: ManagerResume): RuntimeSessionSnapshot {
    return { schemaVersion: contractVersion, taskId: record.taskId, sessionId: record.sessionId, status: "queued",
      output: { availability: "unavailable", reason: "Hermes released the original card. Its dispatcher owns the next claim." } };
  }
}
