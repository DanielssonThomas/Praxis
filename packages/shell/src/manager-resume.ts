import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApprovalError, type TaskDelegation } from "@praxis/approvals";
import { digestReviewedMessage } from "@praxis/hermes-runtime";
import type { NativeBlockedQuestion } from "@praxis/hermes-runtime";
import { actionSchema, contractVersion, eventIdSchema, eventSchema, workspaceIdSchema } from "@praxis/contracts";
import type { EventId, RuntimeSessionSnapshot } from "@praxis/contracts";
import { ticketIntakeBody, type HermesKanban } from "@praxis/kanban";
import { capturePreparedInput } from "@praxis/mcp";
import { workerDispatchScope, type ManagedDelegation, type ManagerResume, type OperationalStore } from "@praxis/state";
import { z } from "zod";
import { localDelegationActor } from "./manager-delegation.js";
import type { WorkerProfileAuthority } from "./manager-delegation.js";
import { confirmedTaskApproval, taskActionRequest } from "./task-approval.js";
import { workerRecoverySource } from "./worker-worktree-git.js";
import { exactWorkerQuestion } from "./worker-questions.js";
import { workerReviewBoardIdentity } from "./worker-review-scope.js";
import { matchesRecoveryBoard, observeContinuation } from "./worker-continuation.js";

type Request = Parameters<TaskDelegation["preview"]>[0];
type Worker = NonNullable<ReturnType<OperationalStore["workerWorktrees"]["find"]>>["record"];
type OwnerScope = ManagerResume["admission"]["scope"];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = (value: unknown) => sha256(JSON.stringify(value ?? null));
const invalidated = () => new ApprovalError("invalidated", "The prepared recovery scope changed or is unavailable. Review the current card.");
const resumeRunId = z.string().regex(/^[1-9][0-9]{0,15}$/).refine((value) => Number.isSafeInteger(Number(value)));
const guidance = z.string().trim().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= 512 &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u.test(value));
const blockingAnswer = z.strictObject({ questionId: eventIdSchema, text: z.string().trim().min(1).refine((value) =>
  Buffer.byteLength(value, "utf8") <= 1400 && !/[\p{C}\p{Z}]/u.test(value.replace(/[ \t\n]/g, ""))) });
export const resumeRequest = z.strictObject({
  kind: z.literal("request_resume"), workspaceId: workspaceIdSchema, requestId: eventIdSchema,
  runId: resumeRunId, submissionId: z.uuid(), guidance, blockingAnswer: blockingAnswer.optional(),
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

const checkpointDigest = z.string().regex(/^[a-f0-9]{64}$/);
const checkpointReceipt = z.strictObject({
  kind: z.literal("host_capture"), check: z.literal("workspace"), sessionId: z.string(),
  approval: z.string(), scopeDigest: checkpointDigest, runId: resumeRunId,
  base: z.string().regex(/^[a-f0-9]{40}$/), paths: z.array(z.string().min(1)).min(1).max(128), digest: checkpointDigest,
});

function authenticCheckpoint(store: OperationalStore, worker: Worker, checkpoint: string, runs: readonly (number | undefined)[]) {
  const raw = store.workerWorktrees.checkpoint(checkpoint, worker.requestId);
  if (!raw || sha256(raw) !== checkpoint) return false;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return false; }
  const result = checkpointReceipt.safeParse(value);
  const original = store.managerDelegations.request(worker.requestId);
  const request = taskActionRequest(store, worker.requestId, "task.delegate");
  if (!result.success || JSON.stringify(result.data) !== raw || !original ||
      request?.actorId !== localDelegationActor || request.action.target.id !== worker.taskId) return false;
  const { data: receipt } = result;
  if (receipt.sessionId !== worker.sessionId || receipt.scopeDigest !== worker.scopeDigest ||
      !runs.includes(Number(receipt.runId)) || receipt.base !== worker.source.revision ||
      !receipt.paths.every(path => original.ownedPaths.some(owned => path === owned || path.startsWith(owned + "/")))) return false;
  const stages = store.eventsFor(request.action.id).flatMap(({ details }) => details?.type === "action_lifecycle" &&
    details.requestId === worker.requestId && details.actionId === request.action.id ? [details.transition] : []);
  const [evaluation, decision, settlement] = stages;
  if (stages.length === 3 && evaluation.stage === "evaluation" && evaluation.value.mode === "approval" &&
    evaluation.value.approval.actionId === request.action.id && evaluation.value.approval.id === receipt.approval &&
    evaluation.value.scopeDigest === worker.scopeDigest && decision.stage === "decision" && decision.value.kind === "approve" &&
    decision.value.approvalId === receipt.approval && decision.value.scopeDigest === worker.scopeDigest &&
    settlement.stage === "settlement" && settlement.value.outcome === "resolved" &&
    settlement.value.native.sessionId === worker.sessionId && settlement.value.native.taskId === worker.taskId) {
    return { receipt, ownedPaths: original.ownedPaths };
  }
}

function exactBlockingQuestion(store: OperationalStore, worker: Worker, run: number, block: NativeBlockedQuestion) {
  const physical = workerReviewBoardIdentity(block.boardPath);
  const card = worker.native?.taskId;
  if (!physical || !card || store.sessionControl(worker.sessionId)) return;
  const nativeClaim = { card, run, claim: block.claim };
  let questionId = eventIdSchema.safeParse(block.questionId).data;
  if (block.checkpoint) {
    if (block.questionId !== undefined || !authenticCheckpoint(store, worker, block.checkpoint, [run])) return;
    const matches = store.eventsFor(worker.sessionId).filter(({ id, kind }) => kind === "worker.question" &&
      exactWorkerQuestion(store, id, worker, nativeClaim, physical));
    if (matches.length !== 1) return;
    questionId = matches[0].id;
  }
  if (!questionId || !exactWorkerQuestion(store, questionId, worker, nativeClaim, physical)) return;
  const question = store.getEvent(questionId);
  if (question?.details?.type === "worker_report") {
    return { questionId, questionText: question.details.message, card, physical };
  }
}

export function repeatedBlockingQuestion(store: OperationalStore, worker: Worker, run: number, block: NativeBlockedQuestion) {
  if (!block.blockLoop) return;
  const question = exactBlockingQuestion(store, worker, run, block);
  if (!question) return;
  const nativeClaim = { card: question.card, run, claim: block.claim };
  const matches = store.eventsFor(worker.sessionId).filter(({ id, kind }) => kind === "worker.question" &&
    exactWorkerQuestion(store, id, worker, nativeClaim, question.physical));
  if (matches.length !== 1) return { question };
  const references = question.questionText.match(/(?<![A-Za-z0-9_])[a-f0-9]{64}(?![A-Za-z0-9_])/gi);
  const checkpoint = references?.length === 1 ? references[0] : undefined;
  if (!checkpoint) return { question };
  const previous = block.previousRun && block.previousRun < run ? block.previousRun : undefined;
  const proof = authenticCheckpoint(store, worker, checkpoint, [run, previous]);
  if (!proof) return { question };
  try {
    const source = capturePreparedInput(worker, proof.ownedPaths);
    if (source.digest === proof.receipt.digest && fingerprint(source.paths) === fingerprint(proof.receipt.paths)) {
      return { question, evidence: { blockLoop: true as const, checkpoint, checkpointRun: Number(proof.receipt.runId),
        blockRecurrences: block.blockRecurrences } };
    }
  } catch { /* An incomplete or changed materialized checkout supplies no answer scope. */ }
  return { question };
}

export function unansweredBlockingQuestion(store: OperationalStore, worker: Worker, run: number, block: NativeBlockedQuestion) {
  const question = exactBlockingQuestion(store, worker, run, block);
  if (question && !store.workerWorktrees.latestQuestionReply(question.questionId)) {
    return { id: question.questionId, text: question.questionText };
  }
}

export function proposedBlockingAnswer(store: OperationalStore, board: HermesKanban, worker: Worker, run: number,
  block: NativeBlockedQuestion) {
  const question = exactBlockingQuestion(store, worker, run, block);
  if (!question) return;
  const { questionId, questionText, card, physical } = question;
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
  // An expired review can supply the original answer text. Continuation still requires a new operator decision.
  const outcomes = store.eventsFor(request.action.id).flatMap(({ details }) => details?.type === "action_lifecycle" &&
    details.requestId === request.requestId && (details.transition.stage === "decision" || details.transition.stage === "settlement")
    ? [details.transition] : []);
  if (outcomes.length > 1 || outcomes.some(outcome => outcome.stage !== "decision" ||
      outcome.value.kind !== "expired" || outcome.value.scopeDigest !== reply.scopeDigest)) return;
  const prefix = `Reply to worker question ${questionId}. After reading the answer, acknowledge it with report_worker (phase progress, replyId ${reply.requestId}).\n\n`;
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

  private answer(worker: Worker, prior: number, question: NativeBlockedQuestion, requestId: EventId,
    direct?: BeginResume["blockingAnswer"]) {
    if (!direct) return proposedBlockingAnswer(this.store, this.board, worker, prior, question);
    const unanswered = unansweredBlockingQuestion(this.store, worker, prior, question);
    if (unanswered?.id !== direct.questionId) return;
    return { questionId: unanswered.id, replyId: eventIdSchema.parse(requestId.replace(/^event_/, "event_message_")),
      priorClaim: question.claim, answer: direct.text, questionText: unanswered.text };
  }

  private directAnswer(record: ManagerResume) {
    const { questionId, answer: text } = record.admission.scope;
    if (record.localBlockingAnswer && questionId && text) return { questionId, text };
  }

  private async descriptor(input: Omit<BeginResume, "kind" | "submissionId">, requestId: EventId, binding?: string) {
    const { worker, original, jira } = this.requireScope(input.requestId, input.workspaceId);
    const expected = originalResumeCard(this.store, worker, original, this.board.intakeBoard);
    if (!expected) throw invalidated();
    const maxRetries = 1;
    const native = await this.board.observePreparedWorktree(workerDispatchScope(worker));
    if (!native || native.taskId !== worker.native?.taskId || !native.workerSettled || native.runId !== input.runId) throw invalidated();
    const prior = Number(input.runId);
    const block = native.blockedQuestion;
    const repeated = native.status === "triage" && block ? repeatedBlockingQuestion(this.store, worker, prior, block) : undefined;
    const owner = this.board.triageOwner;
    const capability = await owner.recoveryCapability(binding);
    if (!capability.available || native.triageQuestionUncertain) throw invalidated();
    const historicalGenericReview = binding !== undefined && !input.blockingAnswer && !capability.triageAnswers;
    const question = native.status === "blocked" || (repeated && !historicalGenericReview) ? block : undefined;
    const recovery = question ?? (native.status === "triage" && native.blockLoop ? native.triage : undefined);
    if (!recovery || recovery.title !== expected.title || recovery.body !== expected.body || recovery.maxRetries !== maxRetries) throw invalidated();
    const proposed = question && this.answer(worker, prior, question, requestId, input.blockingAnswer);
    if ((question && (!proposed || !capability.answers || (question.checkpoint && !capability.checkpointAnswers) ||
        (question.blockLoop && (!capability.triageAnswers || !repeated?.evidence)))) || (input.blockingAnswer && !question)) throw invalidated();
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
    const nativeGuidance = proposed
      ? `${input.guidance} After reading the operator-reviewed answer, call report_worker (phase progress, replyId ${proposed.replyId}).`
      : input.guidance;
    if (!guidance.safeParse(nativeGuidance).success) throw invalidated();
    const scope: OwnerScope = {
      board: recovery.boardPath, card: native.taskId, prior, title: recovery.title,
      body: recovery.body, receiver: worker.assignee, checkout: worker.path, checkoutIdentity,
      reason: recovery.reason, guidance: nativeGuidance,
      blockKind, maxRetries, ...answer, ...(question?.checkpoint && { checkpoint: question.checkpoint }),
      ...(question?.blockLoop && repeated?.evidence),
    };
    const digest = fingerprint(Object.fromEntries((Object.keys(scope) as (keyof OwnerScope)[]).sort().map(key => [key, scope[key]])));
    const scopeDigest = fingerprint([worker.id, worker.scopeDigest, worker.source, original.ownedPaths, recoverySource,
      expected.source, expected.adoption, jira, digest, recoveryBinding, recoveryBoard, ...(questionText ? [questionText] : []),
      ...(input.blockingAnswer ? ["local_operator"] : [])]);
    return { worker, jira, scope, digest, scopeDigest, recoverySource, recoveryBinding, recoveryBoard, questionText };
  }

  async request(input: BeginResume, verify: () => void) {
    const requestId = eventIdSchema.parse(`event_${fingerprint(["resume", input.requestId, input.submissionId])}`);
    const recorded = this.store.managerResumes.request(requestId)?.record;
    if (recorded) {
      if (recorded.workspaceId !== input.workspaceId || recorded.admission.scope.prior !== Number(input.runId) ||
          (recorded.reviewerGuidance ?? recorded.admission.scope.guidance) !== input.guidance ||
          fingerprint(this.directAnswer(recorded)) !== fingerprint(input.blockingAnswer)) throw invalidated();
      this.requireScope(recorded.originalRequestId, recorded.workspaceId);
      return requestId;
    }
    const { worker, jira, scope, digest, scopeDigest, recoverySource, recoveryBinding, recoveryBoard, questionText } = await this.descriptor(input, requestId);
    const pending = this.pending(worker.id, scope.prior);
    if (pending) {
      if (pending.scopeDigest === scopeDigest) return pending.requestId;
      throw new ApprovalError("invalidated", "Decide the current resume review in Activity before changing its guidance.");
    }
    const operation = requestId.replace("event_", "resume_");
    const record = {
      requestId, originalRequestId: input.requestId, workerId: worker.id, workspaceId: input.workspaceId,
      taskId: worker.taskId, sessionId: worker.sessionId, ...(jira && { jira }), scopeDigest, recoverySource, recoveryBinding, recoveryBoard,
      ...(input.blockingAnswer && { localBlockingAnswer: true as const }),
      ...(questionText && { questionText, reviewerGuidance: input.guidance }), admission: { operation, scope, digest },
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
    const { prior, questionId, replyId, priorClaim, answer, checkpoint, blockLoop, checkpointRun, blockRecurrences } = record.admission.scope;
    if (!questionId) return;
    const observed = this.board.observePreparedWorktrees([workerDispatchScope(worker)]).get(worker.id);
    const block = observed?.blockedQuestion;
    const proposal = block && this.answer(worker, prior, block, record.requestId, this.directAnswer(record));
    const repeated = block?.blockLoop && repeatedBlockingQuestion(this.store, worker, prior, block)?.evidence;
    if (!proposal || !observed?.workerSettled || observed.runId !== String(prior) || block?.blockLoop !== blockLoop ||
        (blockLoop ? fingerprint(repeated) !== fingerprint({ blockLoop, checkpoint, checkpointRun, blockRecurrences }) :
          block?.checkpoint !== checkpoint) ||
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
        runId: String(record.admission.scope.prior), guidance: record.reviewerGuidance ?? record.admission.scope.guidance,
        blockingAnswer: this.directAnswer(record),
      }, record.requestId, record.recoveryBinding);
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
        if (scope.questionId) {
          if (!observeContinuation(record)) return;
        } else {
          const database = new DatabaseSync(scope.board, { readOnly: true, timeout: 250 });
          try {
            const matching = database.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND run_id=?
              AND kind='admitted_triage_release' AND json_extract(payload,'$.operation')=?
              AND json_extract(payload,'$.digest')=? AND json_extract(payload,'$.released')='todo' LIMIT 1`)
              .get(scope.card, scope.prior, operation, digest);
            if (!matching) return;
          } finally { database.close(); }
        }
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
