import { createHash, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { capturePreparedInput } from "./worker-checkpoint.js";
export { capturePreparedInput } from "./worker-checkpoint.js";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { actionSchema, contractVersion, eventIdSchema, eventSchema, operationIdSchema, principalIdSchema, runtimeSessionSnapshotSchema, sessionIdSchema, taskIdSchema, workerReportMessageSchema, workerReportPhaseSchema, workerReviewVerdictSchema, workerTestOutcomeSchema, workerQuestionScopeSchema, workspaceIdSchema } from "@praxis/contracts";
import type { Action, Event, SessionId, TaskId, WorkerQuestionScope, WorkspaceId } from "@praxis/contracts";
import { hermesAssignmentSchema, inspectNativeWorktree } from "@praxis/hermes-runtime";
import { reportDaysSchema, reportMetrics } from "@praxis/settings";
import { desktopPresentationSchema, desktopTargetSchema, OperationalStoreError, systemHealthCheckIdSchema, workerReportPageSchema } from "@praxis/state";
import type { DesktopPresentationRequest, OperationalStore } from "@praxis/state";
import { z } from "zod";
import { MemoryError, memoryId, recordMemorySchema, retrieveMemorySchema } from "./memory.js";
import { ProjectMemory } from "./memory.js";
import { registerSettingsTools, settingsGrantSchema, SettingsToolError } from "./settings-tools.js";
import { knowledgeScopeSchema, relevantKnowledge, workspaceKnowledgeDirectory } from "./project-knowledge.js";
import { currentKnowledgeEvidence } from "./project-knowledge-source.js";
export { MemoryError, ProjectMemory } from "./memory.js";
export * from "./project-knowledge.js";
export { currentKnowledgeEvidence, registeredKnowledgeRoots } from "./project-knowledge-source.js";
import {
  decideProposalInputSchema, decideProposalSchema, inspectProposalsSchema, loadCuratedSkillSchema,
  proposedSkillSchema, reviewProposalsSchema, SkillCurationError, skillSelectionSchema,
} from "./skills.js";
import type { CuratedSkills } from "./skills.js";
import { cardStatus, inspectWorkspaceWorker, listWorkspaceWorkers } from "./workspace-workers.js";
import { invalidatedReview } from "./invalidated-review.js";
import { canRequestWorkerReview, preparedWorkerReviewInput, workerControlGrant, workerReplyAcknowledgementId, workerReviewGrantDigest } from "./prepared-worker-review.js";
import type { ManagedQuestionTools } from "./models/prepared-worker-review.model.js";
import type { Grant, Options, ToolErrorCode, ToolOperation } from "./models/mcp.model.js";

export { canRequestWorkerReview, workerReplyAcknowledgementId, workerReviewGrantDigest } from "./prepared-worker-review.js";
export type { PreparedWorkerReviewInput } from "./prepared-worker-review.js";
export type {
  ManagedQuestionTools,
  RequestPreparedWorkerReview,
} from "./models/prepared-worker-review.model.js";
export { CuratedSkills, SkillCurationError, skillSelectionSchema } from "./skills.js";
export type { SkillSelection } from "./skills.js";
export type { PublishedSkill } from "./models/skills.model.js";
export { loadSkillValidator } from "./skills-axiom.js";

const sessionGrant = z.strictObject({
  sessionId: sessionIdSchema,
  canReport: z.boolean(),
  assignment: hermesAssignmentSchema.optional(),
  operatorCanTakeover: z.boolean().optional(),
  curatedSkills: z.array(skillSelectionSchema).max(16).refine(
    (skills) => new Set(skills.map(({ skillId }) => skillId)).size === skills.length,
    "Each selected skill must be unique per session",
  ).optional(),
}).refine(
  ({ sessionId, assignment }) => assignment === undefined || assignment.sessionId === sessionId,
  "A native assignment must match the granted session",
);

const grantSchema = z.strictObject({
  installationReportMetrics: z.array(z.enum(reportMetrics)).max(reportMetrics.length)
    .refine(metrics => new Set(metrics).size === metrics.length).optional(),
  principalId: principalIdSchema,
  tokenDigest: z.string().regex(/^[0-9a-f]{64}$/),
  taskIds: z.array(taskIdSchema),
  sessions: z.array(sessionGrant).refine(
    (sessions) => new Set(sessions.map(({ sessionId }) => sessionId)).size === sessions.length,
    "Granted session IDs must be unique",
  ),
  actionKinds: z.array(actionSchema.shape.kind),
  workerControl: workerControlGrant.optional(),
  storageWorkspaces: z.array(workspaceIdSchema).max(16).refine(
    (ids) => new Set(ids).size === ids.length, "Storage workspace grants must be unique",
  ).optional(),
  storageReviewWorkspaces: z.array(workspaceIdSchema).max(16).refine(ids => new Set(ids).size === ids.length).optional(),
  healthWorkspaces: z.array(z.strictObject({
    workspaceId: workspaceIdSchema,
    checks: z.array(systemHealthCheckIdSchema).min(1).max(systemHealthCheckIdSchema.options.length)
      .refine(checks => new Set(checks).size === checks.length),
  })).max(16).refine(scopes => new Set(scopes.map(({ workspaceId }) => workspaceId)).size === scopes.length).optional(),

  presentation: z.array(z.strictObject({ workspaceId: workspaceIdSchema,
    targets: z.array(desktopTargetSchema).min(1).max(desktopTargetSchema.options.length)
      .refine((targets) => new Set(targets).size === targets.length),
  })).max(16).refine((scopes) => new Set(scopes.map(({ workspaceId }) => workspaceId)).size === scopes.length).optional(),
  canReviewSkills: z.boolean().optional(),
  dailyPlanWorkspaces: z.array(workspaceIdSchema).max(64).refine(
    (workspaces) => new Set(workspaces).size === workspaces.length,
    "Granted Daily plan workspaces must be unique",
  ).optional(),
  settings: settingsGrantSchema.optional(),
  memoryProjects: z.array(z.strictObject({ projectId: memoryId, canWrite: z.boolean(), knowledge: knowledgeScopeSchema.optional() })).refine(
    (projects) => new Set(projects.map(({ projectId }) => projectId)).size === projects.length,
    "Granted memory projects must be unique",
  ).optional(),
});
export { reportedWorkerReview, reportedWorkerTests, attemptDetail, confirmedPreDispatchFailure, verifiedPreDispatchFailure, confirmedStartupTimeout, inspectWorkspaceWorker, preparationDeadlineMessage, preparationFailureReason, preparationToolTimeout, settledBlock, startupFailureDetail, startupFailures, startupTimeouts } from "./workspace-workers.js";
export type McpGrant = z.infer<typeof grantSchema>;

export function desktopPresentationQuestion(store: OperationalStore, input: DesktopPresentationRequest) {
  if (input.target !== "worker_question" || !input.questionId) return;
  const workspace = store.workspaces.snapshot().selected;
  if (workspace?.id !== input.workspaceId) return;
  const report = store.getEvent(input.questionId);
  if (report?.kind !== "worker.question" || report.subject.kind !== "session" || report.details?.type !== "worker_report") return;
  const session = store.getSession(report.subject.id);
  if (!session) return;
  const task = store.getTask(session.taskId);
  const binding = task && store.workerWorktrees.preparedSession(session.id, task.id);
  const record = binding && store.workerWorktrees.find(binding.key)?.record;
  if (!task || !record || record.dispatch === "unsubmitted" || record.source?.workspaceId !== workspace.id ||
      record.source.workspaceRoot !== workspace.root) return;
  const enrollment = store.managerDelegations.request(record.requestId);
  if (enrollment?.workspaceId !== workspace.id || enrollment.taskId !== task.id || enrollment.sessionId !== session.id ||
      enrollment.repositoryId !== record.source.repositoryId || enrollment.checkoutId !== record.source.checkoutId) return;
  return { taskId: task.id, question: { sessionId: session.id, worker: store.workerName(task, session), message: report.details.message } };
}

function presentationGranted(store: OperationalStore, grant: Grant, input: DesktopPresentationRequest) {
  return store.workspaces.snapshot().selected?.id === input.workspaceId &&
    grant.presentation?.some(({ workspaceId, targets }) => workspaceId === input.workspaceId && targets.includes(input.target)) === true;
}

export function desktopPresentationAllowed(store: OperationalStore, grant: Grant, input: DesktopPresentationRequest,
  activeQuestion?: (scope: WorkerQuestionScope, sessionId: SessionId) => boolean): boolean {
  if (!presentationGranted(store, grant, input)) return false;
  if (input.target === "worker_question") {
    const report = desktopPresentationQuestion(store, input);
    if (!report || !input.questionId) return false;
    if (grant.taskIds.includes(report.taskId) && grant.sessions.some(({ sessionId }) => sessionId === report.question.sessionId)) return true;
    const details = store.getEvent(input.questionId)?.details;
    return details?.type === "worker_report" && details.questionScope !== undefined &&
      activeQuestion?.(details.questionScope, report.question.sessionId) === true;
  }
  if (!input.reviewId) return true;
  const event = store.getEvent(input.reviewId);
  const delegation = store.managerDelegations.request(input.reviewId);
  return delegation?.workspaceId === input.workspaceId && event?.kind === "action.requested"
    && event.details?.type === "action_request" && event.details.action.kind === "task.delegate"
    && event.details.action.target.kind === "task" && event.details.action.target.id === delegation.taskId;
}

export async function prepareDesktopPresentation(store: OperationalStore, grant: Grant, input: DesktopPresentationRequest,
  questions?: Pick<ManagedQuestionTools, "readScope">): Promise<() => boolean> {
  const legacy = () => desktopPresentationAllowed(store, grant, input);
  if (input.target !== "worker_question" || legacy() || !questions || !presentationGranted(store, grant, input)) return legacy;
  const report = desktopPresentationQuestion(store, input);
  const details = input.questionId && store.getEvent(input.questionId)?.details;
  if (!report || !details || details.type !== "worker_report" || !details.questionScope) return legacy;
  const sessionId = report.question.sessionId;
  const presentedScope = JSON.stringify(details.questionScope);
  const read = await questions.readScope(grant, input.workspaceId, sessionId);
  if (!read || JSON.stringify(read.scope) !== presentedScope) return legacy;
  return () => desktopPresentationAllowed(store, grant, input, (scope, session) =>
    session === sessionId && JSON.stringify(scope) === presentedScope && read.current());
}

export const mcpGrantsSchema = z.array(grantSchema).min(1).refine(
  (grants) => new Set(grants.map(({ principalId }) => principalId)).size === grants.length
    && new Set(grants.map(({ tokenDigest }) => tokenDigest)).size === grants.length,
  "Each MCP principal and token digest must be unique",
);

export const mcpAuthoritySchema = z.strictObject({
  schemaVersion: z.literal(contractVersion),
  database: z.string().min(1),
  grants: mcpGrantsSchema,
  memory: z.strictObject({ directory: z.string().min(1) }).optional(),
  skills: z.strictObject({ directory: z.string().min(1), curatorPrincipalId: principalIdSchema }).optional(),
}).refine(
  ({ skills, grants }) => skills === undefined || grants.some(({ principalId }) => principalId === skills.curatorPrincipalId),
  "The configured skill curator needs an MCP grant",
);

class ToolError extends Error {
  constructor(readonly code: ToolErrorCode, message: string) {
    super(message);
  }
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function managerOwnerBinding(authorityFile: string, database: string, board: string, principal: string): string {
  return tokenDigest(JSON.stringify([authorityFile, database, board, principal]));
}

export function managerOwnerProof(binding: string, secret: string, challenge: string): string {
  return createHmac("sha256", secret).update(JSON.stringify([binding, challenge])).digest("hex");
}

export function managerMcpBuildProof(binding: string, secret: string, challenge: string,
  evidence: { build: string; instance: string; pid: number }): string {
  return createHmac("sha256", secret).update(JSON.stringify([
    "praxis-managed-mcp-build", binding, challenge, evidence.build, evidence.instance, evidence.pid,
  ])).digest("hex");
}

function submissionDigest(grant: Grant, submissionId: string): string {
  return tokenDigest(`${grant.principalId}\0${submissionId}`);
}

function permitTask(grant: Grant, taskId: TaskId): void {
  if (!grant.taskIds.includes(taskId)) throw new ToolError("forbidden", "The task is outside the principal's scope.");
}

function permitSession(grant: Grant, sessionId: SessionId) {
  const access = grant.sessions.find((session) => session.sessionId === sessionId);
  if (access === undefined) throw new ToolError("forbidden", "The session is outside the principal's scope.");
  return access;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new ToolError("not_found", "The scoped record is unavailable.");
  return value;
}

function result(data: Record<string, unknown>, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError };
}

async function answerTool(operation: ToolOperation): Promise<CallToolResult> {
  try {
    return result(await operation());
  } catch (error) {
    if (error instanceof ToolError) return result({ code: error.code, message: error.message }, true);
    if (error instanceof MemoryError || error instanceof SkillCurationError || error instanceof SettingsToolError) {
      return result({ code: error.code, message: error.message }, true);
    }
    if (error instanceof OperationalStoreError && error.code === "identity_conflict") {
      return result({ code: "identity_conflict", message: "This submission ID already records different content." }, true);
    }
    return result({ code: "unavailable", message: "The requested Praxis operation is unavailable." }, true);
  }
}

const submission = {
  submissionId: eventIdSchema,
  occurredAt: eventSchema.shape.occurredAt,
};

export function inspectScopedTask(store: OperationalStore, grant: McpGrant, taskId: TaskId) {
  permitTask(grant, taskId);
  return required(store.getTask(taskId));
}

export async function inspectScopedWorker({ store, runtime, managedBoard }: Pick<Options, "store" | "runtime" | "managedBoard">, grant: McpGrant, sessionId: SessionId) {
  const { assignment } = permitSession(grant, sessionId);
  const session = required(store.getSession(sessionId));
  if (assignment === undefined) {
    const prepared = store.workerWorktrees.preparedSession(session.id, session.taskId);
    const unavailable = (reason: string) => ({ session, runtime: { availability: 'unavailable' as const, reason } });
    if (!prepared) return unavailable('No native assignment is bound to this session.');
    permitTask(grant, session.taskId);
    if (prepared.dispatch === 'unsubmitted') return unavailable('Prepared work is unsubmitted; no native card has been created.');
    const { key, path, assignee, taskId, adoption } = prepared;
    if (!taskId || !/^t_[a-f0-9]{8,64}$/.test(taskId)) return unavailable('No confirmed native card is recorded.');
    const live = managedBoard && await inspectNativeWorktree(managedBoard.home, managedBoard.slug, { key, path, assignee, taskId, adoption });
    if (!live) return { session, runtime: { availability: 'unavailable' as const, provenance: 'cached', taskId,
      status: cardStatus.safeParse(prepared.status).data ?? 'unknown', reason: 'No matching live card observation is available.' } };
    const runId = live.activeRunId ?? (live.workerSettled ? live.runId : undefined);
    return { session, runtime: { availability: 'observed' as const, provenance: 'observed', taskId,
      status: cardStatus.safeParse(live.status).data ?? 'unknown', ...(runId ? { runId } : { reason: 'No verified run is available for this card.' }) } };
  }
  if (runtime === undefined) return { session, runtime: { availability: "unavailable" as const, reason: "No native runtime is configured." } };
  if (assignment.taskId !== session.taskId) throw new ToolError("forbidden", "The native assignment is outside the session's scope.");
  const snapshot = runtimeSessionSnapshotSchema.parse(await runtime.inspectAssignment(assignment));
  if (snapshot.sessionId !== session.id || snapshot.taskId !== session.taskId) {
    throw new ToolError("forbidden", "The native snapshot is outside the session's scope.");
  }
  return { session, runtime: { availability: "available" as const, snapshot } };
}

async function captureManaged(store: OperationalStore, board: NonNullable<Options['managedBoard']>, grant: Grant,
  sessionId: SessionId, check: 'workspace' | 'clean', authorize: () => void) {
  permitSession(grant, sessionId);
  const digest = (v: unknown) => tokenDigest(JSON.stringify(v));
  const authority = async () => {
    const binding = required(store.workerWorktrees.reporting(grant.tokenDigest));
    assert(binding.dispatch === 'queued' && binding.sessionId === sessionId && grant.principalId === `principal_managed_${binding.identity}`);
    const { taskId, requestId } = binding; permitTask(grant, taskId);
    const task = required(store.getTask(taskId)), session = required(store.getSession(sessionId));
    const {record, revision} = required(store.workerWorktrees.findRequest(requestId));
    const enrolled = required(store.managerDelegations.request(requestId));
    assert(record.staged && record.preparation === 'ready' && record.retention === 'active' && record.native && record.dispatch === 'queued');
    assert(record.requestId === requestId && enrolled.requestId === requestId && session.taskId === taskId && record.taskId === taskId && enrolled.taskId === taskId && record.sessionId === sessionId && enrolled.sessionId === sessionId);
    assert(record.source.workspaceId === enrolled.workspaceId && store.workspaces.requireSelected(enrolled.workspaceId).root === record.source.workspaceRoot);
    assert(digest(store.workspaces.registeredCheckout(enrolled.workspaceId,enrolled.repositoryId,enrolled.checkoutId)) === enrolled.checkoutIdentity);
    assert(enrolled.profile.identity === binding.identity && enrolled.profile.name === record.assignee && store.managerDelegations.profile(enrolled.workspaceId)?.identity === binding.identity);
    const request = required(store.getEvent(requestId)); const details = request.details;
    assert(request.kind === 'action.requested' && details?.type === 'action_request' && details.actorId === 'principal_praxis_local_delegation');
    const {action,actorId} = details; assert(action.kind === 'task.delegate' && action.target.kind === 'task' && action.target.id === taskId);
    const mode=record.projectReadiness?.mode; assert(mode);
    // Earlier admissions retained the digest and preparation mode, not the numeric capacity.
    assert([1,2,3,4].some(capacity => digest(store.workerWorktrees.scopeDigestInput({requestId, action, actorId},
      {...enrolled, assignee:record.assignee},task,session,record.source,record.board,mode,capacity)) === record.scopeDigest));
    const stages = store.eventsFor(action.id).flatMap(({details:d})=>d?.type === 'action_lifecycle' && d.requestId === requestId && d.actionId === action.id ? [d.transition] : []);
    const [evaluation,decision,settlement] = stages;
    assert(stages.length === 3 && evaluation.stage === 'evaluation' && decision.stage === 'decision' && settlement.stage === 'settlement');
    assert(evaluation.value.mode === 'approval' && decision.value.kind === 'approve' && evaluation.value.approval.actionId === action.id && decision.value.approvalId === evaluation.value.approval.id);
    assert(evaluation.value.scopeDigest === record.scopeDigest && decision.value.scopeDigest === record.scopeDigest && settlement.value.outcome === 'resolved' && settlement.value.native.sessionId === sessionId && settlement.value.native.taskId === taskId);
    const live=await inspectNativeWorktree(board.home,board.slug,{key:record.id,path:record.path,assignee:record.assignee,taskId:record.native.taskId,adoption:record.adoption});
    assert(live?.activeRunId && live.status === 'running' && live.taskId === record.native.taskId);
    return {record, paths:enrolled.ownedPaths, revision, runId:live.activeRunId, approval:evaluation.value.approval.id};
  };
  const before = await authority();
  const input = capturePreparedInput(before.record, before.paths, check);
  assert.deepEqual(await authority(),before);
  if (check === 'clean') {
    // The second native authority lookup awaits. Recheck the checkout after that gap.
    assert.deepEqual(capturePreparedInput(before.record, before.paths, 'clean'), input);
    assert.deepEqual(await authority(), before);
    authorize();
    return { kind: 'host_clean_observation', check, sessionId, runId: before.runId,
      base: before.record.source.revision, digest: input.digest, clean: true };
  }
  const receipt={ kind:'host_capture', check:'workspace', sessionId, approval:before.approval, scopeDigest:before.record.scopeDigest,
    runId:before.runId, base:before.record.source.revision, ...input };
  const id=digest(receipt); assert(store.workerWorktrees.retainCheckpoint(id,before.record.requestId,JSON.stringify(receipt)));
  return {id,...receipt};
}

function makeMcp({ store, runtime, managedBoard, memory, skills, settingsPath, workspaceManager, workspaceBoard, readDailyPlan,
  ownerHandoff, loadGrants, requestPreparedWorkerReview, readInstallationReports, requestWorkspaceStorageReview, managedQuestions }: Options,
  grant: Grant, curator: Grant | undefined, managed: boolean, managedReporter: boolean, isCurrent: () => boolean): McpServer {
  const mcp = new McpServer({ name: "praxis", version: "1.0.0" });
  const changed = () => new ToolError("forbidden", "The MCP authority changed. Reconnect with the current grant.");
  const authorize = () => {
    if (!isCurrent()) throw changed();
  };
  const answer = (operation: ToolOperation) => answerTool(() => {
    authorize();
    return operation();
  });
  const append = (event: Event, exact?: () => boolean) => {
    const write = store.appendEventIf(event, () => isCurrent() && (exact?.() ?? true));
    if (write === undefined) throw changed();
    return write;
  };
  if (settingsPath && grant.settings) registerSettingsTools(mcp, settingsPath, grant.settings, answer, authorize);
  if (!managed && ownerHandoff && loadGrants && grant.principalId === workspaceManager && grant.healthWorkspaces?.length) {
    mcp.registerTool("inspect_workspace_health", {
      description: "Read the granted redacted System Health checks from the selected workspace's last desktop observation. Never runs checks.",
      inputSchema: z.strictObject({ workspaceId: workspaceIdSchema }),
      annotations: { readOnlyHint: true },
    }, ({ workspaceId }) => answer(() => {
      const permitted = grant.healthWorkspaces?.find(scope => scope.workspaceId === workspaceId);
      const forbidden = () => new ToolError("forbidden", "System Health is outside the current workspace grant.");
      if (!permitted) throw forbidden();
      const health = store.workspaces.health;
      try {
        const scope = health.scope(workspaceId);
        const result = health.inspect(scope, permitted.checks);
        authorize();
        health.verify(scope);
        return { workspaceId, ...result };
      } catch (error) {
        if (error instanceof ToolError) throw error;
        throw forbidden();
      }
    }));
  }
  const managerQuestions = !managed && ownerHandoff && grant.principalId === workspaceManager ? managedQuestions : undefined;
  if (!managed && ownerHandoff && requestPreparedWorkerReview && grant.principalId === workspaceManager && grant.workerControl?.length) {
    mcp.registerTool("request_prepared_worker_review", {
      description: "Request local operator review of a message or stop for the exact prepared worker run in the selected workspace. Reuse the same submission ID to retry.",
      inputSchema: preparedWorkerReviewInput,
      annotations: { destructiveHint: false, idempotentHint: true },
    }, input => answer(async () => {
      if (!canRequestWorkerReview(grant.workerControl, input.workspaceId, input.kind) ||
          store.workspaces.snapshot().selected?.id !== input.workspaceId) {
        throw new ToolError("forbidden", "The operation is outside the Manager's current workspace grant.");
      }
      const manager = { principalId: grant.principalId, grantDigest: workerReviewGrantDigest(grant) };
      const receipt = await requestPreparedWorkerReview(input, manager, authorize);
      if (!receipt) throw new ToolError("forbidden", "The exact prepared worker review is unavailable.");
      return receipt;
    }));
  }
  const metrics = grant.installationReportMetrics;
  if (!managed && metrics?.length) mcp.registerTool("inspect_installation_reports", {
    description: "Read approved visible metrics from installation-wide Reports, grouped by UTC day.",
    inputSchema: z.strictObject({ days: reportDaysSchema }),
    annotations: { readOnlyHint: true },
  }, ({ days }) => answer(async () => {
    if (!readInstallationReports) throw new ToolError("unavailable", "The installation Reports reader is unavailable.");
    const report = await readInstallationReports(days, metrics);
    authorize();
    return report;
  }));
  if (!managed && grant.dailyPlanWorkspaces?.length) mcp.registerTool("inspect_daily_plan", {
    description: "Read a bounded Daily plan for an explicitly granted selected workspace, including forecast and observed timing.",
    inputSchema: z.strictObject({ workspaceId: workspaceIdSchema }),
    annotations: { readOnlyHint: true },
  }, ({ workspaceId }) => answer(async () => {
    if (!grant.dailyPlanWorkspaces?.includes(workspaceId)) {
      throw new ToolError("forbidden", "The Daily plan is outside the principal's scope.");
    }
    if (!readDailyPlan) throw new ToolError("unavailable", "The app's Daily plan reader is unavailable.");
    const plan = await readDailyPlan(workspaceId);
    authorize();
    if (!plan) throw new ToolError("forbidden", "The Daily plan is outside the current workspace scope.");
    return plan;
  }));
  if (!managed && workspaceBoard && grant.principalId === workspaceManager) {
    const questionAccess = (workspaceId: WorkspaceId) => {
      const canReply = canRequestWorkerReview(grant.workerControl, workspaceId, "message");
      const canRead = canReply || grant.presentation?.some(scope =>
        scope.workspaceId === workspaceId && scope.targets.includes("worker_question"));
      return !canRead ? { access: "not_granted",
        nextAction: "Ask the operator to review the workspace workerControl message grant or worker_question presentation access." }
        : !managerQuestions ? { access: "unavailable", nextAction: "Reconnect the active Manager to the worker question owner." }
        : { access: canReply && requestPreparedWorkerReview ? "request_review" : "read_only",
          nextAction: "Use list_worker_reports with the workspaceId and sessionId for the active run. Continue with nextBefore." };
    };
    const readGuidance = " Run worker reads one at a time. If pre_tool_call times out, wait for the check to finish before retrying only the read. If Hermes reports \"Axiom's shared Hermes check is unavailable.\", pause and retry the same read once with unchanged arguments and full policy checks. Never retry a denial or a write. Keep permissions unchanged.";
    mcp.registerTool("inspect_workspace_worker_access", {
      description: "Check worker tool access in the selected workspace. Does not read jobs, list questions or grant access." + readGuidance,
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    }, () => answer(() => {
      const workspaceId = store.workspaces.snapshot().selected?.id;
      authorize();
      return workspaceId ? { workspaceId, questions: questionAccess(workspaceId) } : { selectionRequired: true };
    }));
    mcp.registerTool("list_workspace_workers", {
      description: "Find approved workers newest first. Check admissions for approvals without reservations. Use observed stage and runId for native status. Dispatch is a receipt. Use inspect_workspace_worker for missing evidence and check currentAction.testOutcome for worker-reported checks. Verification alone confirms neither tests nor approval. Keep the same view and continue with nextOffset even after an empty page." + readGuidance,
      inputSchema: z.strictObject({ offset: z.int().nonnegative().optional(), view: z.enum(["active", "history"]).default("active") }),
      annotations: { readOnlyHint: true },
    }, ({ offset, view }) => answer(() => {
      const page = listWorkspaceWorkers(store, workspaceBoard, offset, view);
      const { workspaceId } = page;
      const access = workspaceId && questionAccess(workspaceId).access;
      const allowed = access === "read_only" || access === "request_review";
      authorize();
      return { ...page, questionAccess: allowed
        ? { availability: "check_session", action: "Use list_worker_reports with workspaceId and sessionId for each active worker." }
        : { availability: "unavailable", reason: "No active question access. Pending questions are unknown. Check the operator's Activity view." } };
    }));
    mcp.registerTool("inspect_workspace_worker", {
      description: "Read one worker by sessionId from list_workspace_workers. A ready checkout can have deferred dependencies. Check currentAction.projectPreparation separately for project setup. Check currentAction.postWorkApplication for the final application status and cleanup. Retention refers to the checkout. Check currentAction.reviewVerdict for the reported advisory outcome. Passing verification alone cannot establish approval. To check a known local review invalidated before approval, supply only workspaceId and requestId. This receipt never grants access." + readGuidance,
      inputSchema: z.strictObject({ sessionId: sessionIdSchema.optional(), workspaceId: workspaceIdSchema.optional(),
        requestId: eventIdSchema.optional() }),
      annotations: { readOnlyHint: true },
    }, ({ sessionId, workspaceId, requestId }) => answer(() => {
      if (!sessionId || workspaceId || requestId) {
        const review = !sessionId && workspaceId && requestId && invalidatedReview(store, workspaceBoard, workspaceId, requestId);
        authorize();
        if (!review) throw new ToolError("forbidden", "The review is outside the current workspace scope.");
        return { review };
      }
      const worker = inspectWorkspaceWorker(store, workspaceBoard, sessionId);
      authorize();
      if (!worker) throw new ToolError("forbidden", "The worker is outside the current workspace scope.");
      return { worker, questions: questionAccess(worker.workspaceId) };
    }));
  }
  if (managed && managedBoard) mcp.registerTool('capture_checkpoint', {
    description: 'For the active prepared Windows worker, use workspace to capture approved changed input before commit or clean to verify an unchanged index and working files at the approved base. Neither mode executes a check.',
    inputSchema: z.strictObject({ sessionId: sessionIdSchema, check: z.enum(['workspace', 'clean']) }),
  }, ({ sessionId, check }) => answer(() => captureManaged(store, managedBoard, grant, sessionId, check, authorize)));
  if (grant.storageWorkspaces?.length) mcp.registerTool("inspect_workspace_storage", {
    description: "Read the recorded logical-byte observation for the selected, explicitly granted Praxis workspace.",
    inputSchema: z.strictObject({ workspaceId: workspaceIdSchema }),
    annotations: { readOnlyHint: true },
  }, ({ workspaceId }) => answer(() => {
    if (!grant.storageWorkspaces?.includes(workspaceId)) {
      throw new ToolError("forbidden", "Workspace storage is outside the principal's scope.");
    }
    return store.workspaces.storage.inspect(workspaceId);
  }));
  if (grant.presentation?.length) {
    const forbidden = () => new ToolError("forbidden", "The presentation is outside the principal's current workspace and target scope.");
    mcp.registerTool("request_desktop_presentation", {
      description: "Request an explicitly granted view, Activity panel, exact Activity review or exact recorded worker question in the open operator desktop.",
      inputSchema: desktopPresentationSchema,
      annotations: { idempotentHint: true },
    }, (input) => answer(async () => {
      const owner = store.desktopPresentation;
      const prepared = await prepareDesktopPresentation(store, grant, input, managerQuestions);
      const receipt = owner.submit(grant, input, () => isCurrent() && prepared());
      if (!receipt) throw forbidden();
      return receipt;
    }));
    mcp.registerTool("read_desktop_presentation", {
      description: "Read the current receipt for your exact desktop presentation request.",
      inputSchema: z.strictObject({ workspaceId: workspaceIdSchema, submissionId: z.uuid() }),
      annotations: { readOnlyHint: true },
    }, ({ workspaceId, submissionId }) => answer(async () => {
      const owner = store.desktopPresentation;
      const question = owner.questionForReader(grant, workspaceId, submissionId);
      const prepared = question && await prepareDesktopPresentation(store, grant, question, managerQuestions);
      const receipt = owner.read(grant, workspaceId, submissionId, (input) => isCurrent() &&
        (question && JSON.stringify(question) === JSON.stringify(input) ? prepared?.() === true : desktopPresentationAllowed(store, grant, input)));
      if (!receipt) throw forbidden();
      return receipt;
    }));
  }
  if (!managed && ownerHandoff && requestWorkspaceStorageReview && grant.principalId === workspaceManager &&
      grant.storageReviewWorkspaces?.length) {
    const authorizeWorkspace = (workspaceId: WorkspaceId) => {
      if (!grant.storageReviewWorkspaces?.includes(workspaceId) || store.workspaces.snapshot().selected?.id !== workspaceId) {
        throw new ToolError("forbidden", "Workspace storage review is outside the current Manager grant.");
      }
    };
    mcp.registerTool("request_workspace_storage_review", {
      description: "Request operator review for one bounded observation of the selected workspace's storage. No files are changed.",
      inputSchema: z.strictObject({ workspaceId: workspaceIdSchema, submissionId: eventIdSchema }),
      annotations: { destructiveHint: false, idempotentHint: true },
    }, ({ workspaceId, submissionId }) => answer(async () => {
      authorizeWorkspace(workspaceId);
      const manager = { principalId: grant.principalId, grantDigest: workerReviewGrantDigest(grant) };
      const receiptId = operationIdSchema.parse("operation_storage_review_" + workerReviewGrantDigest([manager, workspaceId, submissionId]));
      const review = await requestWorkspaceStorageReview({ workspaceId, receiptId, manager }, authorize);
      if (!review) throw new ToolError("unavailable", "The workspace observation review could not be recorded.");
      return review;
    }));
    mcp.registerTool("read_workspace_storage_review", {
      description: "Read a recorded workspace storage review receipt without advancing the observation.",
      inputSchema: z.strictObject({ workspaceId: workspaceIdSchema, receiptId: operationIdSchema }),
      annotations: { readOnlyHint: true },
    }, ({ workspaceId, receiptId }) => answer(() => {
      authorizeWorkspace(workspaceId);
      return required(store.workspaceStorageReviews.read(workspaceId, receiptId));
    }));
  }
  mcp.registerTool("inspect_task", {
    description: "Read a task in the authenticated principal's scope.",
    inputSchema: z.strictObject({ taskId: taskIdSchema }),
    annotations: { readOnlyHint: true },
  }, ({ taskId }) => answer(() => ({ task: inspectScopedTask(store, grant, taskId) })));

  mcp.registerTool("inspect_worker", {
    description: "Read a scoped worker session and its native runtime snapshot when available.",
    inputSchema: z.strictObject({ sessionId: sessionIdSchema }),
    annotations: { readOnlyHint: true },
  }, ({ sessionId }) => answer(() => inspectScopedWorker({ store, runtime, managedBoard }, grant, sessionId)));

  mcp.registerTool("report_worker", {
    description: "Record progress, a question, a result or a blocker for a worker session authorized to report. "
      + "Use phase progress and the exact replyId from the reviewed note only after observing that answer. "
      + "For a review assignment report one result with reviewVerdict approve or request_changes before completing the run. This is advisory. "
      + "If assigned tests, include testOutcome with status pass, fail or incomplete and optional counts in one result before completing the run.",
    inputSchema: z.strictObject({
      ...submission,
      sessionId: sessionIdSchema,
      phase: workerReportPhaseSchema,
      reviewVerdict: workerReviewVerdictSchema.optional(),
      testOutcome: workerTestOutcomeSchema.optional(),
      message: workerReportMessageSchema,
      replyId: eventIdSchema.optional(),
    }),
    annotations: { destructiveHint: false, idempotentHint: true },
  }, ({ sessionId, phase, message, occurredAt, submissionId, replyId, reviewVerdict, testOutcome }) => answer(() => {
    if (!permitSession(grant, sessionId).canReport) throw new ToolError("forbidden", "This principal cannot report for the session.");
    required(store.getSession(sessionId));
    const reportsEvidence = Boolean(reviewVerdict || testOutcome);
    if (reportsEvidence && (!managedReporter || phase !== "result" || replyId)) {
      throw new ToolError("forbidden", "Only the assigned worker can record a review or test outcome with its result.");
    }
    const unavailableQuestion = () => new ToolError("forbidden", "The exact active worker question or reviewed reply is unavailable.");
    if (replyId) {
      const acknowledgementScope = workerQuestionScopeSchema.safeParse(managedQuestions?.bind(grant, sessionId)).data;
      const current = () => managed && phase === "progress" && acknowledgementScope !== undefined &&
        managedQuestions?.mayAcknowledge(grant, sessionId, replyId) === true &&
        JSON.stringify(managedQuestions.bind(grant, sessionId)) === JSON.stringify(acknowledgementScope);
      if (!current()) throw unavailableQuestion();
      const id = workerReplyAcknowledgementId(replyId);
      const event = store.getEvent(id) ?? eventSchema.parse({ schemaVersion: contractVersion, id, occurredAt,
        kind: "worker.progress", subject: { kind: "session", id: sessionId },
        details: { type: "worker_report", actorId: grant.principalId, message: "Worker acknowledged the reviewed answer.", acknowledgesReply: replyId, acknowledgementScope } });
      return { event, write: append(event, current) };
    }
    const activeQuestion = managedReporter && phase === "question";
    const currentScope = () => workerQuestionScopeSchema.safeParse(managedQuestions?.bind(grant, sessionId)).data;
    const questionScope = activeQuestion ? currentScope() : undefined;
    if (activeQuestion && !questionScope) throw unavailableQuestion();
    const reviewScope = reportsEvidence ? currentScope() : undefined;
    if (reportsEvidence && !reviewScope) throw new ToolError("forbidden", "The active assignment could not be verified.");
    const event = eventSchema.parse({
      schemaVersion: contractVersion,
      id: `event_${submissionDigest(grant, submissionId)}`,
      occurredAt,
      kind: `worker.${phase}`,
      subject: { kind: "session", id: sessionId },
      details: { type: "worker_report", actorId: grant.principalId, message, ...(questionScope && { questionScope }),
        ...(reviewScope && { reviewScope }), ...(reviewVerdict && { reviewVerdict }), ...(testOutcome && { testOutcome }) },
    });
    const exact = questionScope ?? reviewScope;
    const write = append(event, exact && (() => {
      if (JSON.stringify(currentScope()) !== JSON.stringify(exact)) return false;
      if (reviewScope) {
        for (const field of ["reviewVerdict", "testOutcome"] as const) {
          if (!(field === "reviewVerdict" ? reviewVerdict : testOutcome)) continue;
          const prior = store.workerReviewsFor(sessionId, reviewScope.run, field);
          if (prior.length && (prior.length !== 1 || prior[0]?.id !== event.id)) {
            throw new ToolError("forbidden", "This run already has a report for this field. Inspect the original result.");
          }
        }
      }
      return true;
    }));
    return { event, write };
  }));

  if (grant.sessions.length || managerQuestions && (grant.workerControl?.length || grant.presentation?.length)) mcp.registerTool("list_worker_reports", {
    description: "Read a bounded page of recorded worker progress, questions, blockers and results for a granted task and session. "
      + "The managed Manager can supply its selected workspaceId to read exact active questions and their reply state. Reports are newest first.",
    inputSchema: workerReportPageSchema.extend({ sessionId: sessionIdSchema, workspaceId: workspaceIdSchema.optional() }),
    annotations: { readOnlyHint: true },
  }, ({ sessionId, workspaceId, ...page }) => answer(async () => {
    const active = workspaceId && await managerQuestions?.readScope(grant, workspaceId, sessionId);
    if (workspaceId) {
      if (!active) throw new ToolError("forbidden", "The active worker is outside this Manager's selected workspace.");
    } else permitSession(grant, sessionId);
    const { taskId } = required(store.getSession(sessionId));
    if (!workspaceId) permitTask(grant, taskId);
    const { events, nextBefore } = required(store.workerReportsFor(sessionId, page));
    const reports = events.flatMap(({ id, kind, occurredAt, details }) => {
      if (details?.type !== "worker_report") return [];
      if (active && JSON.stringify(details.questionScope) !== JSON.stringify(active.scope)) return [];
      return [{ id, phase: kind.slice("worker.".length), occurredAt, message: details.message,
        ...(workspaceId && managerQuestions && { reply: managerQuestions.delivery(id) }) }];
    });
    if (active && !active.current()) throw changed();
    authorize();
    return { sessionId, taskId, reports, ...(nextBefore && { nextBefore }) };
  }));

  mcp.registerTool("request_action", {
    description: "Record a pending request for a scoped action. This tool does not execute actions.",
    inputSchema: z.strictObject({
      ...submission,
      kind: actionSchema.shape.kind,
      target: actionSchema.shape.target,
    }),
    annotations: { destructiveHint: false, idempotentHint: true },
  }, ({ target, kind, occurredAt, submissionId }) => answer(() => {
    if (kind === "task.stop" || kind === "task.message") {
      throw new ToolError("forbidden", "Prepared worker control requires an exact worker review.");
    }
    if (!grant.actionKinds.includes(kind)) throw new ToolError("forbidden", "This principal cannot request that action kind.");
    if (target.kind === "task") {
      permitTask(grant, target.id);
      required(store.getTask(target.id));
    } else {
      permitSession(grant, target.id);
      required(store.getSession(target.id));
    }

    const digest = submissionDigest(grant, submissionId);
    const action: Action = actionSchema.parse({ schemaVersion: contractVersion, id: `action_${digest}`, kind, target });
    const event = eventSchema.parse({
      schemaVersion: contractVersion,
      id: `event_${digest}`,
      occurredAt,
      kind: "action.requested",
      subject: target,
      details: { type: "action_request", actorId: grant.principalId, action },
    });
    return { status: "pending", event, write: append(event) };
  }));

  if (memory && grant.memoryProjects?.some((project) => memory.service || project.knowledge)) {
    const permitMemory = async (projectId: string, write: boolean) => {
      const project = grant.memoryProjects?.find((item) => item.projectId === projectId);
      if (!project || (write && !project.canWrite)) {
        throw new ToolError("forbidden", "The memory operation is outside the principal's project scope.");
      }
      if (!await memory.enabled()) throw new MemoryError("disabled", "Engineering memory is disabled in Praxis settings.");
      return project;
    };
    mcp.registerTool("retrieve_memory", {
      description: "Retrieve project notes or search relevant sourced facts from explicitly granted workspace repositories.",
      inputSchema: retrieveMemorySchema,
      annotations: { readOnlyHint: true },
    }, (input) => answer(async () => {
      const project = await permitMemory(input.projectId, false);
      if (!input.knowledge) {
        if (!memory.service) throw new MemoryError("disabled", "No legacy project note vault is configured.");
        return memory.service.retrieve(input);
      }
      const scope = input.knowledge;
      if (project.knowledge?.workspaceId !== scope.workspaceId || !scope.repositoryIds.every((id) => project.knowledge?.repositoryIds.includes(id))) {
        throw new ToolError("forbidden", "The requested repositories are outside the principal's project knowledge scope.");
      }
      const workspace = store.workspaces.snapshot().selected;
      if (workspace?.id !== scope.workspaceId) throw new ToolError("forbidden", "The requested workspace is outside the selected scope.");
      const registered = store.workspaces.repositoriesFor(scope.workspaceId);
      if (!scope.repositoryIds.every((id) => registered.some((repository) => repository.id === id))) {
        throw new ToolError("forbidden", "The requested repository is unavailable in the registered workspace.");
      }
      const knowledge = new ProjectMemory(workspaceKnowledgeDirectory(workspace.root));
      const snapshots = knowledge.knowledge(scope).map(({ current }) => current);
      const evidence = currentKnowledgeEvidence(store.workspaces, scope.workspaceId, registered, snapshots);
      return { facts: relevantKnowledge(evidence.sources.values(), input.query!, input.limit, evidence.factCurrent) };
    }));
    const notes = memory.service;
    if (notes) mcp.registerTool("record_memory", {
      description: "Save a project decision or verified finding. Supply verification evidence for a finding and reuse the note ID when retrying.",
      inputSchema: recordMemorySchema,
      annotations: { destructiveHint: false, idempotentHint: true },
    }, (input) => answer(async () => {
      await permitMemory(input.projectId, true);
      const authorizeWrite = () => { if (!isCurrent()) throw changed(); };
      authorizeWrite();
      return notes.record(input, authorizeWrite);
    }));
  }

  if (skills && curator) registerSkillTools(mcp, store, grant, curator, skills.service, answer, () => {
    if (!isCurrent()) throw changed();
  });

  return mcp;
}

export function queueSkillReview(store: OperationalStore, skills: CuratedSkills, grant: McpGrant, input: z.infer<typeof reviewProposalsSchema>) {
  const { findingKey, revision, taskId } = input;
  permitTask(grant, taskId);
  const workId = skills.review(findingKey, revision, grant.taskIds, taskId);
  const instruction = "Review this proposal using the installed Axiom knowledge skill (axiom:knowledge). "
    + "Read the scoped evidence through inspect_skill_proposals with " + JSON.stringify({ findingKey, revision })
    + ". Follow nextBefore at that revision to read older findings. Inspect the authoritative owner and return a rationale, verification and advice "
    + "to reuse, update, create or reject. Use list_curated_skills to check for existing skills.";
  const write = store.management.enqueue({ id: workId, taskId, kind: "maintenance", instruction }, Date.now());
  return { workId, write };
}

function registerSkillTools(mcp: McpServer, store: OperationalStore, grant: Grant, curator: Grant, skills: CuratedSkills,
  answer: typeof answerTool, authorizeCommit: () => void): void {
  const canCurate = grant.principalId === curator.principalId;
  if (!canCurate && grant.sessions.some(({ canReport }) => canReport)) {
    mcp.registerTool("propose_skill", {
      description: "Record a verified worker finding for skill curation. Use a stable generic key for the recurring problem and cite scoped reproduction evidence.",
      inputSchema: proposedSkillSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
    }, (input) => answer(() => {
      if (!permitSession(grant, input.sessionId).canReport) {
        throw new ToolError("forbidden", "This principal cannot submit for the worker session.");
      }
      const session = required(store.getSession(input.sessionId));
      permitTask(grant, session.taskId);
      permitTask(curator, session.taskId);
      return skills.submit(input, grant.principalId, session.taskId);
    }));
  }

  if (canCurate || grant.canReviewSkills) {
    mcp.registerTool("inspect_skill_proposals", {
      description: "Inspect grouped findings and their scoped evidence. Select an exact review revision and use nextBefore to retrieve older findings at that revision.",
      inputSchema: inspectProposalsSchema,
      annotations: { readOnlyHint: true },
    }, (input) => answer(() => skills.inspect(input, grant.taskIds, canCurate)));
    mcp.registerTool("list_curated_skills", {
      description: "Search existing owners by listing published skill names, descriptions and latest versions.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    }, () => answer(() => ({ skills: skills.catalog() })));
  }

  if (canCurate) {
    mcp.registerTool("request_skill_review", {
      description: "Queue a bounded background review of the exact proposal revision using Axiom knowledge. Reuse the same task for retries.",
      inputSchema: reviewProposalsSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
    }, (input) => answer(() => queueSkillReview(store, skills, grant, input)));
    mcp.registerTool("decide_skill_proposal", {
      description: "As the configured curator, record a decision and rationale after applying the installed Axiom knowledge workflow. "
        + "Create and update require verified generic Markdown, owner and maintenance lifecycle. Update requires the current version.",
      inputSchema: decideProposalInputSchema,
      annotations: { idempotentHint: true },
    }, (input) => answer(() => skills.decide(decideProposalSchema.parse(input), grant.principalId, grant.taskIds, undefined, authorizeCommit)));
  }

  if (grant.sessions.some(({ curatedSkills }) => curatedSkills?.length)) {
    mcp.registerTool("load_curated_skill", {
      description: "Load a published skill's generic Markdown at the exact version selected for an authorized session.",
      inputSchema: loadCuratedSkillSchema,
      annotations: { readOnlyHint: true },
    }, ({ sessionId, skillId, version }) => answer(() => {
      const access = permitSession(grant, sessionId);
      const session = required(store.getSession(sessionId));
      permitTask(grant, session.taskId);
      if (!access.curatedSkills?.some((selection) => selection.skillId === skillId && selection.version === version)) {
        throw new ToolError("forbidden", "This skill version is outside the session's selection.");
      }
      return { skill: skills.read({ skillId, version }) };
    }));
  }
}

function reject(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function validLocalRequest(request: IncomingMessage): boolean {
  const localOrigin = new URL(`http://127.0.0.1:${request.socket.localPort}`);
  return request.socket.localAddress === "127.0.0.1" && request.headers.host === localOrigin.host
    && (request.headers.origin === undefined || request.headers.origin === localOrigin.origin);
}

export function reportingProof(identity: string, taskId: TaskId, sessionId: SessionId) {
  return tokenDigest(JSON.stringify([identity, taskId, sessionId]));
}

export function conflictsWithReporting(grants: Iterable<McpGrant>, digest: string, identity: string, taskId: TaskId, sessionId: SessionId) {
  for (const grant of grants) if (grant.tokenDigest === digest || grant.principalId === `principal_managed_${identity}` ||
      grant.taskIds.includes(taskId) || grant.sessions.some((access) => access.sessionId === sessionId)) return true;
  return false;
}

export function createPraxisMcpServer(options: Options) {
  const initialGrants = mcpGrantsSchema.parse(options.grants);
  const readGrants = () => options.loadGrants ? mcpGrantsSchema.parse(options.loadGrants()) : initialGrants;
  const readCurator = (grants: Grant[]) => grants.find(({ principalId }) => principalId === options.skills?.curatorPrincipalId);
  if (options.skills && !readCurator(initialGrants)) throw new Error("The configured skill curator needs an MCP grant.");

  function credential(digest: string, grants: Grant[]) {
    const binding = options.managedReporting ? options.store.workerWorktrees.reporting(digest) : undefined;
    if (!binding) return { grant: grants.find(({ tokenDigest }) => tokenDigest === digest) };
    if (conflictsWithReporting(grants, digest, binding.identity, binding.taskId, binding.sessionId)) return { conflict: true };
    const principalId = principalIdSchema.parse(`principal_managed_${binding.identity}`);
    const grant: Grant | undefined = binding.dispatch === "unsubmitted" ? undefined : {
      principalId, tokenDigest: digest, taskIds: [binding.taskId],
      sessions: [{ sessionId: binding.sessionId, canReport: true }], actionKinds: [],
    };
    return { binding, grant };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.url !== "/mcp") {
      reject(response, 404, "MCP is available at /mcp.");
      return;
    }
    if (!validLocalRequest(request)) {
      reject(response, 403, "Use the local Praxis MCP address.");
      return;
    }

    const token = /^Bearer ([A-Za-z0-9._~-]{32,256})$/i.exec(request.headers.authorization ?? "")?.[1];
    const grants = token ? readGrants() : [];
    const { binding, grant, conflict } = token ? credential(tokenDigest(token), grants) : {};
    if (conflict) {
      reject(response, 403, "The reporting credential conflicts with existing authority.");
      return;
    }
    // Observe the pending reservation without authorizing any tools before the native claim commits.
    if (binding && request.method === "HEAD") {
      response.writeHead(204, { "cache-control": "no-store", "x-praxis-reporting-proof":
        reportingProof(binding.identity, binding.taskId, binding.sessionId) }).end();
      return;
    }
    if (!grant) {
      response.setHeader("WWW-Authenticate", "Bearer");
      reject(response, 401, "A valid Praxis MCP credential is required.");
      return;
    }

    const curator = readCurator(grants);
    const authority = JSON.stringify([grant, curator, binding]);
    const isCurrent = () => {
      try {
        const current = readGrants();
        const admitted = credential(grant.tokenDigest, current);
        return JSON.stringify([admitted.grant, readCurator(current), admitted.binding]) === authority;
      } catch {
        return false;
      }
    };
    const challenge = request.headers["x-praxis-owner-challenge"];
    if (request.method === "HEAD" && options.loadGrants && (options.ownerHandoff || options.managedBuild) &&
        grant.principalId === options.workspaceManager && typeof challenge === "string" && /^[a-f0-9]{64}$/.test(challenge)) {
      if (!isCurrent()) return reject(response, 401, "The Manager authority changed.");
      const owner = options.ownerHandoff;
      if (owner) response.setHeader("x-praxis-owner-proof", managerOwnerProof(owner.binding, owner.secret, challenge));
      const managed = options.managedBuild;
      if (managed) {
        const evidence = { build: managed.build, instance: managed.instance, pid: process.pid };
        response.setHeader("x-praxis-managed-build", evidence.build);
        response.setHeader("x-praxis-managed-instance", evidence.instance);
        response.setHeader("x-praxis-managed-pid", String(evidence.pid));
        response.setHeader("x-praxis-managed-proof", managerMcpBuildProof(managed.binding, managed.secret, challenge, evidence));
      }
      response.writeHead(204, { "cache-control": "no-store" }).end();
      return;
    }
    const mcp = makeMcp(options, grant, curator, binding?.dispatch === "queued", binding !== undefined, isCurrent);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.setHeader("Cache-Control", "no-store");
    response.once("close", () => { void mcp.close().catch(() => {}); });
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  }

  return createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else reject(response, 500, "Praxis MCP is unavailable.");
    });
  });
}
