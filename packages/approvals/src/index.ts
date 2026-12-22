import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldToHost } from "node:timers/promises";
import {
  approvalIdSchema,
  approvalSchema,
  contractVersion,
  eventIdSchema,
  eventSchema,
  runtimeSessionSnapshotSchema,
} from "@praxis/contracts";
import type { Action, ActionLifecycle, Event, EventId, RuntimeSessionSnapshot, SessionId } from "@praxis/contracts";
import { HermesRuntimeError } from "@praxis/hermes-runtime";
import type { HermesRuntime } from "@praxis/hermes-runtime";
import { mcpGrantsSchema, workerReplyAcknowledgementId } from "@praxis/mcp";
import type { McpGrant } from "@praxis/mcp";
import { OperationalStoreError } from "@praxis/state";
import type { ManagerResume, OperationalStore, WorkerMessageRequest } from "@praxis/state";
import { z } from "zod";
import type {
  ActionRequest,
  DelegationScope,
  Stage,
  StageValue,
  Evaluation,
  ActiveEvaluation,
  Decision,
  ExecutionDecision,
  Settlement,
  Binding,
  TaskDelegation,
  ApprovalActivity,
  ApprovalErrorCode,
} from "./models/approvals.model.js";
export type { TaskDelegation, ApprovalActivity } from "./models/approvals.model.js";

export class ApprovalError extends Error {
  constructor(readonly code: ApprovalErrorCode, message: string) {
    super(message);
    this.name = "ApprovalError";
  }
}

const decisionInput = z.strictObject({
  requestId: eventIdSchema,
  approvalId: approvalIdSchema,
  decision: z.enum(["approve", "deny"]),
  returnAfterAcceptance: z.literal(true).optional(),
});
const approvalLifetimeMs = 5 * 60 * 1_000;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function stageId(action: Action, stage: Stage): string {
  return `event_${digest([action.id, stage])}`;
}

function readRequest(event: Event | undefined): ActionRequest {
  if (event?.details?.type !== "action_request" || event.kind !== "action.requested") {
    throw new ApprovalError("not_found", "The requested activity is unavailable.");
  }
  const { action, actorId } = event.details;
  return { requestId: event.id, action, actorId };
}

function recordedStage<S extends Stage>(store: OperationalStore, request: ActionRequest, stage: S): StageValue<S> | undefined {
  const event = store.getEvent(stageId(request.action, stage));
  if (event === undefined) return;
  const details = event.details;
  if (details?.type !== "action_lifecycle" || details.requestId !== request.requestId
    || details.actionId !== request.action.id || details.transition.stage !== stage) {
    throw new Error("The activity journal does not match the exact request.");
  }
  return details.transition.value as StageValue<S>;
}

// A display preference may run under a store transaction. Read the recorded facts only.
// Never expire a decision, reconcile native work or contact a provider on this path.
export function recordedAttemptActivity(store: OperationalStore, targets: ReadonlySet<string>): ApprovalActivity[] {
  const relevant = (action: Action) => targets.has(action.target.id);
  const activity: ApprovalActivity[] = [];
  for (const event of store.eventsOfKind("action.requested")) {
    if (event.details?.type !== "action_request" || !relevant(event.details.action)) continue;
    const request = readRequest(event);
    const settlement = recordedStage(store, request, "settlement");
    if (settlement?.outcome === "resolved") {
      activity.push({ ...request, state: "resolved", native: settlement.native });
    } else if (settlement) {
      activity.push({ ...request, state: settlement.outcome, reason: settlement.reason });
    } else {
      const decision = recordedStage(store, request, "decision");
      const evaluation = recordedStage(store, request, "evaluation");
      if (decision?.kind === "deny") activity.push({ ...request, state: "denied" });
      else if (decision?.kind === "expired" || decision?.kind === "invalidated")
        activity.push({ ...request, state: decision.kind, reason: decision.reason });
      else if (!decision && evaluation?.mode === "refused")
        activity.push({ ...request, state: "refused", reason: evaluation.reason });
      else if (decision) activity.push({ ...request, state: "uncertain", reason: "No recorded settlement." });
      else activity.push({ ...request, state: "processing" });
    }
  }
  for (const { id, details } of store.eventsOfKind("management.escalated")) {
    if (details?.type === "management_escalation" && relevant(details.action))
      activity.push({ requestId: id, actorId: details.actorId, action: details.action, state: "escalated", reason: details.reason });
  }
  return activity;
}

function isPreparedTaskAction({ action }: ActionRequest): boolean {
  return ["task.delegate", "task.archive", "task.resume", "task.stop", "task.message"].includes(action.kind) && action.target.kind === "task";
}

function isConflict(error: unknown): boolean {
  return error instanceof OperationalStoreError && error.code === "identity_conflict";
}

export class ApprovalService {
  readonly #store: OperationalStore;
  readonly #loadGrants: () => Promise<unknown>;
  readonly #runtime: Pick<HermesRuntime, "inspectAssignment" | "stopAssignment">;
  readonly #taskDelegation?: TaskDelegation;
  readonly #now: () => number;
  readonly #inFlight = new Set<string>();

  constructor(options: {
    store: OperationalStore;
    loadGrants: () => Promise<unknown>;
    runtime: Pick<HermesRuntime, "inspectAssignment" | "stopAssignment">;
    taskDelegation?: TaskDelegation;
    now?: () => number;
  }) {
    this.#store = options.store;
    this.#loadGrants = options.loadGrants;
    this.#runtime = options.runtime;
    this.#taskDelegation = options.taskDelegation;
    this.#now = options.now ?? Date.now;
  }

  async list(): Promise<ApprovalActivity[]> {
    const grants = await this.#grants();
    const events = this.#store.eventsOfKind("action.requested");
    const requests: ApprovalActivity[] = [];
    // Display and visibility checks can both run synchronous database reads.
    // Yield to the host between groups so a pending Manager probe can finish.
    const batchSize = 8;
    for (let offset = 0; offset < events.length; offset += batchSize) {
      if (offset > 0) await yieldToHost();
      const batch = events.slice(offset, offset + batchSize)
        .filter(event => event.details?.type === "action_request")
        .map(readRequest)
        .filter(request => this.#visible(request));
      requests.push(...await Promise.all(batch.map(request => this.#present(request, this.#activity(request, grants)))));
    }
    const escalations: ApprovalActivity[] = this.#store.eventsOfKind("management.escalated").flatMap(({ id, details }) =>
      details?.type === "management_escalation" ? [{
        requestId: id, actorId: details.actorId, action: details.action, state: "escalated", reason: details.reason,
      }] : []);
    return [...requests.filter(({ requestId, action, actorId }) => this.#visible({ requestId, action, actorId })), ...escalations];
  }

  async advanceRoutine(): Promise<void> {
    let remaining = 8;
    for (const event of this.#store.eventsOfKind("action.requested")) {
      if (event.details?.type !== "action_request" || event.details.action.kind !== "session.inspect") continue;
      const request = readRequest(event);
      if (this.#readStage(request, "decision") !== undefined || this.#readStage(request, "evaluation")?.mode === "refused") continue;
      await this.inspect(request.requestId);
      remaining -= 1;
      if (remaining === 0) break;
    }
  }

  async inspect(requestId: unknown): Promise<ApprovalActivity> {
    const id = eventIdSchema.safeParse(requestId);
    if (!id.success) throw new ApprovalError("invalid_input", "Supply a valid action request ID.");
    const request = readRequest(this.#store.getEvent(id.data));
    this.#requireVisible(request);
    const grants = await this.#grants();
    this.#requireVisible(request);
    const review = this.#readStage(request, "evaluation") ?? await this.#evaluate(request, grants);
    if (review.mode === "routine" && this.#readStage(request, "decision") === undefined) {
      try {
        await this.#execute(request, review, { kind: "routine", scopeDigest: review.scopeDigest });
      } catch (error) {
        if (!(error instanceof ApprovalError && error.code === "already_decided")) throw error;
      }
    }
    const currentGrants = await this.#grants();
    this.#requireVisible(request);
    const activity = await this.#present(request, this.#activity(request, currentGrants));
    this.#requireVisible(request);
    return activity;
  }

  async decide(input: unknown, authorize?: () => void): Promise<ApprovalActivity> {
    const parsed = decisionInput.safeParse(input);
    if (!parsed.success) throw new ApprovalError("invalid_input", "Supply an exact request, approval and decision.");
    const request = readRequest(this.#store.getEvent(parsed.data.requestId));
    this.#requireVisible(request);
    if (parsed.data.returnAfterAcceptance && request.action.kind !== "task.delegate") {
      throw new ApprovalError("invalid_input", "Only prepared worker decisions support a preparation receipt.");
    }
    const prior = this.#readStage(request, "decision");
    if (prior?.kind === "expired" || prior?.kind === "invalidated") {
      throw new ApprovalError(prior.kind, prior.reason);
    }
    if (prior !== undefined) {
      throw new ApprovalError("already_decided", "This activity already has a decision.");
    }
    const review = this.#readStage(request, "evaluation");
    if (review?.mode !== "approval" || review.approval.id !== parsed.data.approvalId
      || review.approval.actionId !== request.action.id) {
      throw new ApprovalError("invalid_approval", "This approval does not match the exact action.");
    }

    const decision = { scopeDigest: review.scopeDigest, approvalId: review.approval.id };
    const grants = await this.#grants();
    this.#requireVisible(request);
    authorize?.();
    if (parsed.data.decision === "deny") {
      try { this.#requireUnexpired(review); }
      catch (error) {
        this.#invalidate(request, review, error);
        throw error;
      }
      this.#claim(request, { ...decision, kind: "deny" });
    } else {
      try {
        if (isPreparedTaskAction(request)) await this.#requireDelegation(request, review, grants);
        else this.#requireBinding(request, review, grants);
      } catch (error) {
        this.#requireVisible(request);
        this.#invalidate(request, review, error);
        throw error;
      }
      if (parsed.data.returnAfterAcceptance) {
        // The durable claim and second authorization check precede acknowledgement.
        // Race settlement too, so refusals and errors before admission reach the caller.
        let accept!: () => void;
        const accepted = new Promise<void>(resolve => { accept = resolve; });
        const settled = this.#execute(request, review, { ...decision, kind: "approve" }, authorize, accept);
        await Promise.race([settled, accepted]);
      } else {
        await this.#execute(request, review, { ...decision, kind: "approve" }, authorize);
      }
    }
    const currentGrants = await this.#grants();
    this.#requireVisible(request);
    const outcome = this.#activity(request, currentGrants);
    const activity = await this.#present(request, outcome,
      outcome.state !== "resolved" || outcome.native.status !== "stopping");
    this.#requireVisible(request);
    return activity;
  }

  async #grants(): Promise<McpGrant[]> {
    return mcpGrantsSchema.parse(await this.#loadGrants());
  }

  #visible(request: ActionRequest): boolean {
    const visibility = this.#taskDelegation?.localVisibility?.(request);
    return ["task.resume", "task.archive", "task.stop", "task.message"].includes(request.action.kind) ? visibility === true : visibility !== false;
  }

  #requireVisible(request: ActionRequest): void {
    if (!this.#visible(request)) throw new ApprovalError("not_found", "The requested activity is unavailable in this workspace.");
  }

  #binding({ action, actorId }: ActionRequest, grants: McpGrant[]): Binding | undefined {
    if (action.target.kind !== "session" || (action.kind !== "session.inspect" && action.kind !== "session.stop")) return;
    const { id } = action.target;
    const grant = grants.find((entry) => entry.principalId === actorId && entry.actionKinds.includes(action.kind));
    if (grant === undefined) return;
    const assignment = grant.sessions.find((entry) => entry.sessionId === id)?.assignment;
    const session = this.#store.getSession(id);
    if (assignment === undefined || session === undefined
      || assignment.sessionId !== session.id || assignment.taskId !== session.taskId) return;
    return { assignment, scopeDigest: digest({ actorId, action, grant, assignment }) };
  }

  #invalidDelegation(request: ActionRequest, fallback: string): ApprovalError {
    const changed = request.action.kind === "task.delegate" && this.#taskDelegation?.selectedWorkerChanged?.(request);
    return new ApprovalError("invalidated", changed
      ? "The selected worker changed. Review the current worker and make a new request to delegate this task."
      : fallback);
  }

  #canDelegate(request: ActionRequest, grants: McpGrant[]): boolean {
    const { action, actorId } = request;
    const { target } = action;
    return this.#taskDelegation !== undefined && target.kind === "task"
      && (this.#taskDelegation.authorizesLocal?.(request) === true
        || action.kind === "task.delegate" && grants.some((grant) => grant.principalId === actorId && grant.actionKinds.includes(action.kind)
          && grant.taskIds.includes(target.id)));
  }

  async #delegationScope(request: ActionRequest, grants: McpGrant[]): Promise<DelegationScope | { refusal: string } | undefined> {
    if (!this.#canDelegate(request, grants)) return;
    const preview = await this.#taskDelegation?.preview(request);
    if (preview && typeof preview === "object" && "refusal" in preview) return preview;
    const scope = typeof preview === "string" ? { scopeDigest: preview } : preview;
    if (!scope || !/^[a-f0-9]{64}$/.test(scope.scopeDigest)) return;
    if (scope.sessionId && this.#store.getSession(scope.sessionId)?.taskId !== request.action.target.id) return;
    return scope;
  }

  async #evaluate(request: ActionRequest, grants: McpGrant[]): Promise<Evaluation> {
    const delegation = isPreparedTaskAction(request);
    const scope = delegation ? await this.#delegationScope(request, grants) : this.#binding(request, grants);
    this.#requireVisible(request);
    let value: Evaluation;
    if (!scope) {
      value = { mode: "refused", reason: "No trusted runtime scope authorizes this action and target." };
    } else if ("refusal" in scope) {
      value = { mode: "refused", reason: scope.refusal };
    } else if (request.action.kind === "session.inspect") {
      value = { mode: "routine", scopeDigest: scope.scopeDigest };
    } else {
      value = {
        mode: "approval",
        scopeDigest: scope.scopeDigest,
        ...("sessionId" in scope && scope.sessionId !== undefined && { sessionId: scope.sessionId }),
        approval: approvalSchema.parse({
          schemaVersion: contractVersion,
          id: `approval_${digest(request.action.id)}`,
          actionId: request.action.id,
        }),
        expiresAt: new Date(this.#now() + approvalLifetimeMs).toISOString(),
      };
    }
    try {
      this.#writeStage(request, { stage: "evaluation", value });
    } catch (error) {
      const concurrent = isConflict(error) ? this.#readStage(request, "evaluation") : undefined;
      if (concurrent !== undefined) return concurrent;
      throw error;
    }
    return value;
  }

  #requireUnexpired(review: ActiveEvaluation): void {
    if (review.mode === "approval" && this.#now() >= Date.parse(review.expiresAt)) {
      throw new ApprovalError("expired", "This approval expired. A new action request is required.");
    }
  }

  async #requireDelegation(request: ActionRequest, review: ActiveEvaluation, grants: McpGrant[]): Promise<void> {
    this.#requireUnexpired(review);
    const scope = await this.#delegationScope(request, grants);
    if (scope && "refusal" in scope) throw new ApprovalError("invalidated", scope.refusal);
    if (!scope && request.action.kind === "task.delegate") {
      throw this.#invalidDelegation(request, "Praxis could not confirm the authorization and scope. Check current access before making a new request.");
    }
    if (scope?.scopeDigest !== review.scopeDigest
      || (review.mode === "approval" && review.sessionId !== undefined && scope.sessionId !== review.sessionId)) {
      throw new ApprovalError("invalidated", "The approved task delegation scope changed. A new request is required.");
    }
    this.#requireUnexpired(review);
  }

  #requireBinding(request: ActionRequest, review: ActiveEvaluation, grants: McpGrant[]): Binding {
    this.#requireUnexpired(review);
    const binding = this.#binding(request, grants);
    if (binding?.scopeDigest !== review.scopeDigest) {
      throw new ApprovalError("invalidated", "The actor grant or native assignment changed. A new request is required.");
    }
    return binding;
  }

  #claim(request: ActionRequest, value: Decision, revision?: string): void {
    try {
      const transition: ActionLifecycle = { stage: "decision", value };
      if (revision === undefined) {
        if (this.#writeStage(request, transition) === "inserted") return;
      } else {
        const { id: sessionId } = request.action.target;
        if (this.#store.compareSessionControl(sessionId, undefined, {
          mode: "automated_write", revision, actionId: request.action.id,
        }, this.#stageEvent(request, transition))) return;
        const owner = this.#store.sessionControl(sessionId);
        if ((owner?.mode !== "automated_write" || owner.actionId !== request.action.id)
          && this.#readStage(request, "decision") === undefined) {
          throw new ApprovalError("control_busy", "Session control holds this action. Wait for control to return before approving it.");
        }
      }
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
    throw new ApprovalError("already_decided", "This activity already has a decision.");
  }

  #invalidate(request: ActionRequest, review: ActiveEvaluation, error: unknown): void {
    if (!(error instanceof ApprovalError) || (error.code !== "expired" && error.code !== "invalidated")) return;
    try {
      this.#claim(request, { kind: error.code, reason: error.message, scopeDigest: review.scopeDigest });
    } catch (conflict) {
      if (!(conflict instanceof ApprovalError && conflict.code === "already_decided")) throw conflict;
    }
  }

  async #execute(request: ActionRequest, review: ActiveEvaluation, decision: ExecutionDecision,
    authorize?: () => void, accept?: () => void): Promise<void> {
    const delegate = isPreparedTaskAction(request);
    const routine = request.action.kind === "session.inspect" && review.mode === "routine" && decision.kind === "routine";
    const approved = (request.action.kind === "session.stop" || delegate) && review.mode === "approval" && decision.kind === "approve"
      && review.approval.actionId === request.action.id && review.approval.id === decision.approvalId;
    if (!routine && !approved) throw new ApprovalError("invalid_approval", "The decision does not authorize this exact action.");
    const { id: sessionId } = request.action.target;
    const revision = approved && !delegate ? randomUUID() : undefined;
    authorize?.();
    this.#claim(request, decision, revision);
    this.#inFlight.add(request.action.id);
    let mayHaveDispatched = false;
    try {
      let result: Settlement;
      try {
        if (delegate && this.#taskDelegation !== undefined) {
          await this.#requireDelegation(request, review, await this.#grants());
          const confirm = authorize && (() => {
            try { authorize(); }
            catch { throw new ApprovalError("invalidated", "Client access changed before dispatch. Review the current grants."); }
          });
          confirm?.();
          const execution = this.#taskDelegation.execute(request, review.scopeDigest, confirm);
          accept?.();
          const native = runtimeSessionSnapshotSchema.parse(await execution);
          if (native.taskId !== request.action.target.id || this.#store.getSession(native.sessionId)?.taskId !== native.taskId
            || (review.mode === "approval" && review.sessionId !== undefined && native.sessionId !== review.sessionId)) {
            throw new Error("The native receipt identified another delegated task");
          }
          result = { outcome: "resolved", native };
        } else {
          const binding = this.#requireBinding(request, review, await this.#grants());
          const native = runtimeSessionSnapshotSchema.parse(routine
            ? await this.#runtime.inspectAssignment(binding.assignment)
            : await this.#runtime.stopAssignment(binding.assignment, async () => {
              this.#requireBinding(request, review, await this.#grants());
              mayHaveDispatched = true;
            }));
          if (native.taskId !== binding.assignment.taskId || native.sessionId !== binding.assignment.sessionId) {
            throw new Error("The native receipt identified another assignment");
          }
          result = { outcome: "resolved", native };
        }
      } catch (error) {
        const refused = error instanceof HermesRuntimeError
          && ["native_refused", "unauthorized", "not_found", "unsupported"].includes(error.code);
        result = error instanceof ApprovalError || refused
          ? { outcome: "invalidated", reason: error.message }
          : { outcome: "uncertain", reason: "The native execution outcome could not be verified. The claim cannot be retried." };
      }
      const settlement: ActionLifecycle = { stage: "settlement", value: result };
      if (revision === undefined || (mayHaveDispatched && result.outcome === "uncertain")) {
        this.#writeStage(request, settlement);
      } else if (!this.#store.compareSessionControl(sessionId, revision, undefined, this.#stageEvent(request, settlement))) {
        throw new Error("The scoped execution lost its durable session control.");
      }
    } finally {
      this.#inFlight.delete(request.action.id);
    }
  }

  async #targetName(request: ActionRequest, native?: RuntimeSessionSnapshot): Promise<string | undefined> {
    const { action, requestId } = request;
    const target = action.target;
    if (target.kind === "session") {
      const session = this.#store.getSession(target.id);
      const task = session && this.#store.getTask(session.taskId);
      if (task) return this.#store.workerName(task, session);
    } else if (action.kind === "task.delegate" || action.kind === "task.resume") {
      const task = this.#store.getTask(target.id);
      if (!task) return;
      const delegation = action.kind === "task.resume" ? this.#store.managerResumes.request(requestId)?.record
        : this.#store.managerDelegations.request(requestId);
      let sessionId: SessionId | undefined;
      if (native?.taskId === task.id) sessionId = native.sessionId;
      else if (delegation?.taskId === task.id) sessionId = delegation.sessionId;
      else {
        const evaluation = this.#readStage(request, "evaluation");
        if (evaluation?.mode === "approval") sessionId = evaluation.sessionId;
        if (!evaluation) sessionId = await (this.#taskDelegation?.codexSessionForDisplay?.(request) ??
          this.#taskDelegation?.sessionForDisplay?.(request));
      }
      const session = sessionId && this.#store.getSession(sessionId);
      return this.#store.workerName(task, session?.taskId === task.id ? session : undefined);
    }
  }

  #replyAcknowledgement(replyId: EventId, sessionId: SessionId) {
    const event = this.#store.getEvent(workerReplyAcknowledgementId(replyId));
    if (event?.kind !== "worker.progress" || event.subject.kind !== "session" ||
        event.subject.id !== sessionId || event.details?.type !== "worker_report" || event.details.acknowledgesReply !== replyId) return;
    return event.details;
  }

  #acknowledgedRun(message: WorkerMessageRequest, activity: ApprovalActivity): string | undefined {
    if (!message.questionId || activity.state !== "resolved" || activity.native.status !== "queued") return;
    const scope = this.#replyAcknowledgement(message.requestId, activity.native.sessionId)?.acknowledgementScope;
    if (scope?.workerId === message.workerId && scope.workspaceId === message.workspaceId &&
        scope.boardIdentity === message.boardIdentity && scope.card === message.card &&
        (scope.run > message.run || (scope.run === message.run && scope.claim === message.admission.scope.claim))) {
      return String(scope.run);
    }
  }

  #acknowledgedResumeRun(request: ActionRequest, activity: ApprovalActivity, resume: ManagerResume): string | undefined {
    const { card, board, prior, priorClaim, questionId, replyId, answer } = resume.admission.scope;
    if (!questionId || !replyId || !answer || !priorClaim || activity.state !== "resolved" || activity.native.status !== "queued" ||
        resume.requestId !== request.requestId || resume.taskId !== request.action.target.id ||
        activity.native.sessionId !== resume.sessionId || activity.native.taskId !== resume.taskId) return;
    const evaluation = this.#readStage(request, "evaluation");
    const decision = this.#readStage(request, "decision");
    if (evaluation?.mode !== "approval" || decision?.kind !== "approve" || evaluation.approval.id !== decision.approvalId ||
        evaluation.scopeDigest !== resume.scopeDigest || decision.scopeDigest !== resume.scopeDigest) return;

    const question = this.#store.getEvent(questionId);
    const opened = question?.details?.type === "worker_report" ? question.details : undefined;
    const previous = opened?.questionScope;
    if (question?.kind !== "worker.question" || question.subject.kind !== "session" || question.subject.id !== resume.sessionId ||
        previous?.workerId !== resume.workerId || previous.workspaceId !== resume.workspaceId || previous.card !== card ||
        previous.requestId !== resume.originalRequestId || previous.run !== prior || previous.claim !== priorClaim) return;
    if (resume.localBlockingAnswer) {
      if (replyId !== request.requestId.replace(/^event_/, "event_message_")) return;
    } else {
      const message = this.#store.workerWorktrees.messageRequest(replyId);
      if (message?.questionId !== questionId || message.workerId !== resume.workerId || message.workspaceId !== resume.workspaceId ||
          message.boardIdentity !== previous.boardIdentity || message.card !== card || message.run !== prior ||
          message.admission.scope.board !== board || message.admission.scope.claim !== priorClaim) return;
    }

    // The report admission has already verified the native continuation receipt and the successor's live claim.
    const acknowledged = this.#replyAcknowledgement(replyId, resume.sessionId);
    const successor = acknowledged?.acknowledgementScope;
    if (acknowledged?.actorId === opened?.actorId && successor?.workerId === previous.workerId &&
        successor.requestId === previous.requestId && successor.workspaceId === previous.workspaceId &&
        successor.card === card && successor.boardIdentity === previous.boardIdentity && successor.run > prior) {
      return String(successor.run);
    }
  }

  async #present(request: ActionRequest, activity: ApprovalActivity, observeStop = true): Promise<ApprovalActivity> {
    const observed = observeStop ? await this.#observeStop(request, activity) : activity;
    const targetName = await this.#targetName(request, observed.state === "resolved" ? observed.native : undefined);
    const resumeRow = request.action.kind === "task.resume" ? this.#store.managerResumes.request(request.requestId) : undefined;
    const resume = resumeRow?.record;
    const resumeScope = resume?.admission.scope;
    const acknowledgedResumeRun = resumeRow && (resumeRow.phase === "admitted" || resumeRow.phase === "released")
      ? this.#acknowledgedResumeRun(request, observed, resumeRow.record) : undefined;
    const archive = request.action.kind === "task.archive" ? this.#store.workerWorktrees.archiveRequest(request.requestId) : undefined;
    const stop = request.action.kind === "task.stop" ? this.#store.workerWorktrees.stopRequest(request.requestId) : undefined;
    const message = request.action.kind === "task.message" ? this.#store.workerWorktrees.messageRequest(request.requestId) : undefined;
    const acknowledgedRunId = message && this.#acknowledgedRun(message, observed);
    const question = message?.questionId && this.#store.getEvent(message.questionId);
    const workerId = archive?.workerId ?? stop?.workerId ?? message?.workerId;
    const record = workerId ? this.#store.workerWorktrees.find(workerId)?.record : undefined;
    const managed = isPreparedTaskAction(request) && this.#store.managerDelegations.request(record?.requestId ?? request.requestId);
    const held = managed && managed.heldCard;
    const confirmed = held && this.#store.ticketIntake.confirmedAdoption(held.board, held.card, managed.workspaceId);
    const display = this.#taskDelegation?.managedForDisplay?.(request);
    let delegationRuntime: ApprovalActivity["delegationRuntime"];
    if (request.action.kind === "task.delegate" && request.action.target.kind === "task") {
      // An absent managed scope alone cannot identify Codex. Match both the reviewed
      // session and the current authorized enrollment, including after a reconnect.
      if (display?.scope && managed) {
        const sessionId = managed.sessionId;
        if (this.#store.getSession(sessionId)?.taskId === request.action.target.id &&
            (observed.state === "resolved" ? observed.native.sessionId === sessionId :
              (observed.state === "attention" || observed.state === "processing") &&
              await this.#taskDelegation?.hermesSessionForDisplay?.(request).catch(() => undefined) === sessionId)) {
          delegationRuntime = "hermes";
        }
      } else if (!display?.scope) {
        const evaluation = this.#readStage(request, "evaluation");
        const sessionId = evaluation?.mode === "approval" ? evaluation.sessionId : undefined;
        if (sessionId && !managed && this.#store.getSession(sessionId)?.taskId === request.action.target.id &&
            (observed.state !== "resolved" || observed.native.sessionId === sessionId) &&
            await this.#taskDelegation?.codexSessionForDisplay?.(request).catch(() => undefined) === sessionId) {
          delegationRuntime = "codex";
        }
      }
    }
    // Keep the original settlement and claim immutable. Only the exact closed preflight can explain this receipt.
    const failure = observed.state === "uncertain" && request.action.kind === "task.delegate" &&
      display?.scope.workerNotSubmitted && display.scope.attemptDetail;
    return { ...observed, ...display, ...(failure && { reason: failure }),
      ...(delegationRuntime && { delegationRuntime }), ...(targetName !== undefined && { targetName }),
      ...(stop && record && managed && !held && !record.adoption && stop.workerId === record.id &&
        stop.workspaceId === managed.workspaceId && managed.taskId === record.taskId && managed.sessionId === record.sessionId &&
        stop.card === record.native?.taskId && request.action.target.id === record.taskId &&
        { stopReview: { nativeId: stop.card, runId: String(stop.run) } }),
      ...(message && question?.kind === "worker.question" && question.subject.kind === "session" &&
        question.subject.id === record?.sessionId && question.details?.type === "worker_report" && {
        questionReview: { nativeId: message.card, runId: String(message.run), question: question.details.message,
          text: message.admission.scope.text, ...(acknowledgedRunId && { acknowledgedRunId }) },
      }),
      ...(resumeScope && { resumeReview: { role: resumeScope.receiver, runId: String(resumeScope.prior), nativeId: resumeScope.card,
        reason: resumeScope.reason, blockKind: resumeScope.blockKind ?? "needs_input",
        guidance: resume.questionText && resumeScope.answer
          ? `Worker question\n${resume.questionText}\n\nProposed answer\n${resumeScope.answer}\n\nRecovery guidance\n${resume.reviewerGuidance ?? resumeScope.guidance}`
          : resumeScope.guidance,
        ...(resume.jira && { jiraIssueId: resume.jira.issueId }),
        ...(acknowledgedResumeRun && { acknowledgedRunId: acknowledgedResumeRun }) } }),
      ...(managed && held && confirmed && confirmed.intakeKey === held.intakeKey && { heldTicket: {
        nativeId: held.card, title: confirmed.original.title, refName: managed.base,
        revision: managed.revision, allowedPaths: managed.ownedPaths,
        ...(managed.dailyPlan && { plan: {
          lane: managed.dailyPlan.hold.workerId,
          ceiling: `${managed.dailyPlan.hold.budget.currency} ${(managed.dailyPlan.hold.budget.micros / 1_000_000).toFixed(6)}`,
          resources: Object.entries(managed.dailyPlan.hold.scope).flatMap(([kind, values]) =>
            kind === "paths" ? [] : (values ?? []).map((value: string) => `${kind} · ${value}`)),
        } }),
        ...(archive && { archiveRunId: String(archive.run), verifiedSource: archive.sourceIdentity }),
        ...(stop && { stopRunId: String(stop.run) }),
        ...(message && { messageReview: { runId: String(message.run), text: message.admission.scope.text,
          ...(acknowledgedRunId && { acknowledgedRunId }) } }),
      } }),
    };
  }

  async #observeStop(request: ActionRequest, activity: ApprovalActivity): Promise<ApprovalActivity> {
    if (request.action.kind !== "task.stop" || !this.#visible(request) ||
        !(activity.state === "uncertain" || activity.state === "resolved" && activity.native.status === "stopping")) return activity;
    const latest = await this.#taskDelegation?.reconcileReviewedStop?.(request);
    if (!latest || !this.#visible(request)) return activity;
    if ("refusal" in latest) return { ...request, state: "invalidated", reason: latest.refusal };
    const review = this.#readStage(request, "evaluation");
    if (request.action.target.kind === "task" && latest.taskId === request.action.target.id &&
        review?.mode === "approval" && review.sessionId === latest.sessionId) {
      return { ...request, state: "resolved", native: latest };
    }
    return activity;
  }

  #activity(request: ActionRequest, grants: McpGrant[]): ApprovalActivity {
    const settlement = this.#readStage(request, "settlement");
    if (settlement?.outcome === "resolved") return { ...request, state: "resolved", native: settlement.native };
    if (request.action.kind === "task.resume" && (settlement?.outcome === "uncertain" ||
        (!settlement && this.#readStage(request, "decision")?.kind === "approve"))) {
      const native = this.#taskDelegation?.reconcilePreparedAction?.(request);
      if (native) return { ...request, state: "resolved", native };
    }
    if (request.action.kind === "task.archive" && (settlement?.outcome === "uncertain" ||
        (!settlement && this.#readStage(request, "decision")?.kind === "approve"))) {
      const native = this.#taskDelegation?.reconcileReviewedArchive?.(request);
      if (native) return { ...request, state: "resolved", native };
    }
    if (request.action.kind === "task.message" && (settlement?.outcome === "uncertain" ||
        (!settlement && this.#readStage(request, "decision")?.kind === "approve"))) {
      const native = this.#taskDelegation?.reconcileReviewedMessage?.(request);
      if (native) return { ...request, state: "resolved", native };
    }
    if (request.action.kind === "task.delegate" && (settlement?.outcome === "uncertain" ||
        (!settlement && this.#readStage(request, "decision")?.kind === "approve"))) {
      const native = this.#taskDelegation?.reconcileDailyDispatch?.(request);
      if (native) return { ...request, state: "resolved", native };
    }
    if (settlement !== undefined) return { ...request, state: settlement.outcome, reason: settlement.reason };

    const decision = this.#readStage(request, "decision");
    if (decision?.kind === "deny") return { ...request, state: "denied" };
    if (decision?.kind === "expired" || decision?.kind === "invalidated") {
      return { ...request, state: decision.kind, reason: decision.reason };
    }
    if (decision !== undefined && !this.#inFlight.has(request.action.id)) {
      return { ...request, state: "uncertain", reason: "A durable claim exists without a native receipt. The action cannot be retried." };
    }

    const evaluation = this.#readStage(request, "evaluation");
    if (decision !== undefined || evaluation === undefined || evaluation.mode === "routine") {
      return { ...request, state: "processing" };
    }
    if (evaluation.mode === "refused") return { ...request, state: "refused", reason: evaluation.reason };

    try {
      if (isPreparedTaskAction(request)) {
        this.#requireUnexpired(evaluation);
        if (!this.#canDelegate(request, grants)) {
          throw this.#invalidDelegation(request, "The actor no longer has scope to delegate this task.");
        }
      } else {
        this.#requireBinding(request, evaluation, grants);
      }
    } catch (error) {
      if (error instanceof ApprovalError && (error.code === "expired" || error.code === "invalidated")) {
        this.#invalidate(request, evaluation, error);
        return this.#activity(request, grants);
      }
      throw error;
    }
    return { ...request, state: "attention", approval: evaluation.approval, expiresAt: evaluation.expiresAt };
  }

  #readStage<S extends Stage>(request: ActionRequest, stage: S): StageValue<S> | undefined {
    return recordedStage(this.#store, request, stage);
  }

  #writeStage(request: ActionRequest, transition: ActionLifecycle) {
    const event = this.#stageEvent(request, transition);
    const delegation = this.#taskDelegation;
    if (transition.stage === "settlement" || delegation?.localVisibility?.(request) === undefined) {
      return this.#store.appendEvent(event);
    }
    const written = this.#store.appendEventIf(event, () => delegation.localVisibility?.(request) === true);
    if (written === undefined) throw new ApprovalError("not_found", "The requested activity is unavailable in this workspace.");
    return written;
  }

  #stageEvent(request: ActionRequest, transition: ActionLifecycle): Event {
    return eventSchema.parse({
      schemaVersion: contractVersion,
      id: stageId(request.action, transition.stage),
      occurredAt: new Date(this.#now()).toISOString(),
      kind: `action.${transition.stage}`,
      subject: { kind: "action", id: request.action.id },
      details: { type: "action_lifecycle", requestId: request.requestId, actionId: request.action.id, transition },
    });
  }
}
