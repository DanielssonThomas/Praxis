import { z } from "zod";
import { activityObservationFields } from "./activity-operations.js";
import {
  githubIssueNumberSchema, githubRepositorySchema, investigationConsentFields, investigationContextChoiceSchema, investigationIdSchema,
  investigationOperationSchema, investigationResourcesSchema, investigationResourceSchema, investigationSourceSchema,
  investigationStatusSchema,
} from "./provider-investigation.js";
import { jiraIssueKeySchema, jiraProjectIdSchema, jiraOperationSchema, jiraResourceSchema, jiraResourcesSchema, jiraSourceSchema } from "./jira-investigation.js";
import { investigationContextSchema } from "./provider-investigation.js";
export * from "./ticket-forecast.js";
import { forecastIdentitySchema } from "./ticket-forecast.js";
export * from "./jira-investigation.js";
export * from "./provider-investigation.js";

export const contractVersion = 1;
const version = { schemaVersion: z.literal(contractVersion) };
const nonblankText = z.string().refine((value) => value.trim().length > 0, "Expected nonblank text");
const recordKind = z.string().regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);

function recordId<const Kind extends string>(kind: Kind) {
  return z.string().regex(new RegExp(`^${kind}_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)).brand<Kind>();
}

export const taskIdSchema = recordId("task");
export const sessionIdSchema = recordId("session");
export const eventIdSchema = recordId("event");
export const actionIdSchema = recordId("action");
export const approvalIdSchema = recordId("approval");
export const usageIdSchema = recordId("usage");
export const principalIdSchema = recordId("principal");
export const workspaceIdSchema = recordId("workspace");

export const operationIdSchema = recordId("operation");
export const activityObservationSchema = z.strictObject({
  ...version, operationId: operationIdSchema, workspaceId: workspaceIdSchema,
  taskId: taskIdSchema.optional(), sessionId: sessionIdSchema.optional(), ...activityObservationFields,
}).refine(record => (record.kind === "success") === (record.changedState === "completed"),
  "Completion requires an explicit success outcome");
export type ActivityObservation = z.infer<typeof activityObservationSchema>;
export type ActivityRecord = ActivityObservation & { sequence: number };
export const activityReplaySchema = z.strictObject({
  workspaceId: workspaceIdSchema, operationId: operationIdSchema.optional(),
  after: z.int().nonnegative().default(0), limit: z.int().min(1).max(100).default(100),
});
export type ActivityReplay = z.input<typeof activityReplaySchema>;

const intakeSourceSchema = z.discriminatedUnion("provider", [
  z.strictObject({ ...investigationSourceSchema, repository: githubRepositorySchema, issueNumber: githubIssueNumberSchema }),
  z.strictObject({ ...jiraSourceSchema, projectId: jiraProjectIdSchema, issueKey: jiraIssueKeySchema }),
]);
export const importTargetSchema = z.strictObject({ workspaceId: workspaceIdSchema, source: intakeSourceSchema });
export type ImportTarget = z.infer<typeof importTargetSchema>;
export type ImportPreview = { issueId: string; url: string; title: string; explicit: string[]; inferred: string[]; missing: string[]; revision: string };

export const ticketIntakeRequestSchema = z.strictObject({
  workspaceId: workspaceIdSchema, requestId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  title: z.string().trim().min(1).max(300),
  requirements: z.string().max(32000).refine(text => text.trim().length > 0),
  source: intakeSourceSchema.optional(),
  revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  firstRun: z.literal(true).optional(),
});
export type TicketIntakeRequest = z.infer<typeof ticketIntakeRequestSchema>;
export type TicketIntakeReceipt = { receiptId: string } & (
  { status: "pending" } | { status: "saved"; openTicket: { board: string; nativeId: string; taskId: TaskId } }
);

export type TaskId = z.infer<typeof taskIdSchema>;
export type SessionId = z.infer<typeof sessionIdSchema>;
export type EventId = z.infer<typeof eventIdSchema>;
export type ActionId = z.infer<typeof actionIdSchema>;
export type ApprovalId = z.infer<typeof approvalIdSchema>;
export type UsageId = z.infer<typeof usageIdSchema>;
export type WorkspaceId = z.infer<typeof workspaceIdSchema>;

export const workspaceKindSchema = z.enum(["personal", "work"]);
export const workspaceModeSchema = z.enum(["new", "existing"]);
export const workspaceMilestoneSchema = z.enum(["discovery", "managerInit"]);
export const workspaceStatusSchema = z.enum(["ready", "preparing", "waiting", "failed", "skipped", "unavailable"]);
export type WorkspaceMilestone = z.infer<typeof workspaceMilestoneSchema>;
export type WorkspaceStatus = z.infer<typeof workspaceStatusSchema>;

const workspaceName = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}]+$/u);
const workspaceRoot = z.string().min(1).max(2048).regex(/^[^\p{Cc}]+$/u);
export const createWorkspaceSchema = z.strictObject({
  name: workspaceName, root: workspaceRoot, kind: workspaceKindSchema, mode: workspaceModeSchema,
});
export const workspaceRecordSchema = createWorkspaceSchema.extend({
  ...version,
  id: workspaceIdSchema,
  onboarding: z.strictObject({ discovery: workspaceStatusSchema, managerInit: workspaceStatusSchema }),
});
export type WorkspaceRecord = z.infer<typeof workspaceRecordSchema>;

export const taskSchema = z.strictObject({
  ...version,
  id: taskIdSchema,
  title: nonblankText,
});
export type Task = z.infer<typeof taskSchema>;

export const sessionSchema = z.strictObject({
  ...version,
  id: sessionIdSchema,
  taskId: taskIdSchema,
  name: nonblankText.optional(),
});
export type Session = z.infer<typeof sessionSchema>;

export const runtimeSessionStatusSchema = z.enum([
  "queued", "running", "blocked", "waiting_for_approval", "stopping", "stopped",
  "completed", "failed", "interrupted", "unknown",
]);
export type RuntimeSessionStatus = z.infer<typeof runtimeSessionStatusSchema>;

export const runtimeOutputLimit = 16_384;
export const runtimeOutputSchema = z.discriminatedUnion("availability", [
  z.strictObject({
    availability: z.literal("available"),
    text: z.string().max(runtimeOutputLimit),
    truncated: z.boolean(),
  }),
  z.strictObject({ availability: z.literal("unavailable"), reason: nonblankText }),
]);
export type RuntimeOutput = z.infer<typeof runtimeOutputSchema>;

export const runtimeSessionSnapshotSchema = z.strictObject({
  ...version,
  taskId: taskIdSchema,
  sessionId: sessionIdSchema,
  status: runtimeSessionStatusSchema,
  output: runtimeOutputSchema,
});
export type RuntimeSessionSnapshot = z.infer<typeof runtimeSessionSnapshotSchema>;

export const workerAssignmentRequestSchema = z.strictObject({
  task: taskSchema, session: sessionSchema, brief: z.unknown().refine((value) => value !== undefined),
}).refine(({ task, session }) => session.taskId === task.id, "The session must belong to the assigned task");
export type WorkerAssignmentRequest = z.infer<typeof workerAssignmentRequestSchema>;

export const workerAssignmentSchema = z.strictObject({
  ...version, taskId: taskIdSchema, sessionId: sessionIdSchema,
  runtime: z.enum(["codex", "claude", "hermes"]),
  runId: recordId("worker"),
});
export type WorkerAssignment = z.infer<typeof workerAssignmentSchema>;

export type WorkerCapability = { available: true } | { available: false; reason: string };
export interface WorkerCapabilities {
  host: { runtime: WorkerAssignment["runtime"]; version?: string; os: string; architecture: string; surface: string };
  launch: WorkerCapability;
  output: WorkerCapability;
  cancellation: WorkerCapability;
  completion: WorkerCapability;
}

export interface WorkerObservation {
  snapshot: RuntimeSessionSnapshot;
  usage: Usage;
}

export interface WorkerExecutor {
  capabilities(): Promise<WorkerCapabilities>;
  createAssignment(request: WorkerAssignmentRequest): Promise<WorkerAssignment>;
  inspectAssignment(assignment: WorkerAssignment): WorkerObservation | Promise<WorkerObservation>;
  stopAssignment(assignment: WorkerAssignment): WorkerObservation | Promise<WorkerObservation>;
  waitAssignment(assignment: WorkerAssignment): Promise<WorkerObservation>;
}

const taskReference = z.strictObject({ kind: z.literal("task"), id: taskIdSchema });
const sessionReference = z.strictObject({ kind: z.literal("session"), id: sessionIdSchema });
const actionReference = z.strictObject({ kind: z.literal("action"), id: actionIdSchema });
const approvalReference = z.strictObject({ kind: z.literal("approval"), id: approvalIdSchema });
const usageReference = z.strictObject({ kind: z.literal("usage"), id: usageIdSchema });

export const actionSchema = z.strictObject({
  ...version,
  id: actionIdSchema,
  kind: recordKind,
  target: z.discriminatedUnion("kind", [taskReference, sessionReference]),
});
export type Action = z.infer<typeof actionSchema>;

export const approvalSchema = z.strictObject({
  ...version,
  id: approvalIdSchema,
  actionId: actionIdSchema,
});
export type Approval = z.infer<typeof approvalSchema>;

const scopeDigest = z.string().regex(/^[0-9a-f]{64}$/);
const actionEvaluation = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("routine"), scopeDigest }),
  z.strictObject({
    mode: z.literal("approval"),
    scopeDigest,
    approval: approvalSchema,
    expiresAt: z.iso.datetime(),
    sessionId: sessionIdSchema.optional(),
  }),
  z.strictObject({ mode: z.literal("refused"), reason: nonblankText }),
]);
const actionDecision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("routine"), scopeDigest }),
  z.strictObject({ kind: z.literal("approve"), scopeDigest, approvalId: approvalIdSchema }),
  z.strictObject({ kind: z.literal("deny"), scopeDigest, approvalId: approvalIdSchema }),
  z.strictObject({ kind: z.enum(["invalidated", "expired"]), scopeDigest, reason: nonblankText }),
]);
const actionSettlement = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("resolved"), native: runtimeSessionSnapshotSchema }),
  z.strictObject({ outcome: z.literal("invalidated"), reason: nonblankText }),
  z.strictObject({ outcome: z.literal("uncertain"), reason: nonblankText }),
]);
const actionLifecycleSchema = z.discriminatedUnion("stage", [
  z.strictObject({ stage: z.literal("evaluation"), value: actionEvaluation }),
  z.strictObject({ stage: z.literal("decision"), value: actionDecision }),
  z.strictObject({ stage: z.literal("settlement"), value: actionSettlement }),
]);
export type ActionLifecycle = z.infer<typeof actionLifecycleSchema>;

export const workerReportPhaseSchema = z.enum(["progress", "result", "blocked", "question"]);
export const workerReviewVerdictSchema = z.enum(["approve", "request_changes"]);
const testCount = z.int().min(0).max(1_000_000);
export const workerTestOutcomeSchema = z.strictObject({
  status: z.enum(["pass", "fail", "incomplete"]),
  counts: z.strictObject({ passed: testCount, failed: testCount, cancelled: testCount, skipped: testCount }).optional(),
}).refine(({ status, counts }) => {
  if (!counts) return true;
  if (status === "fail") return counts.failed > 0;
  if (counts.failed) return false;
  return status === "incomplete" || (counts.passed > 0 && !counts.cancelled);
}, "The worker test status must agree with the reported counts.");
export type WorkerTestOutcome = z.infer<typeof workerTestOutcomeSchema>;
export const workerReportMessageSchema = nonblankText.max(8_192);
const githubWorkReference = z.strictObject({
  provider: z.literal("github"),
  repository: githubRepositorySchema,
  number: githubIssueNumberSchema,
});
export const githubIssueReferenceSchema = githubWorkReference;
export type GitHubIssueReference = z.infer<typeof githubIssueReferenceSchema>;

export const investigationDecisionSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  ...investigationSourceSchema,
  contextId: investigationContextChoiceSchema,
  decision: z.enum(["approve", "decline"]),
  resources: investigationResourcesSchema,
}).refine(({ decision, resources }) => decision === "decline" || resources.length > 0);
export type InvestigationDecision = z.infer<typeof investigationDecisionSchema>;

export const investigationRevokeSchema = z.strictObject({ workspaceId: workspaceIdSchema, consentId: investigationIdSchema });
export type InvestigationRevoke = z.infer<typeof investigationRevokeSchema>;
export const investigationRunSchema = investigationRevokeSchema.extend({
  contextId: investigationContextChoiceSchema,
  operation: investigationOperationSchema,
  resource: investigationResourceSchema,
});
export type InvestigationRun = z.infer<typeof investigationRunSchema>;

export const investigationConsentSchema = z.strictObject({
  ...version,
  ...investigationConsentFields,
  id: investigationIdSchema,
  workspaceId: workspaceIdSchema,
  status: investigationStatusSchema,
  decidedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
export type InvestigationConsent = z.infer<typeof investigationConsentSchema>;

export const jiraDecisionSchema = z.strictObject({
  workspaceId: workspaceIdSchema, ...jiraSourceSchema, contextId: investigationContextChoiceSchema,
  connectionRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  decision: z.enum(["approve", "decline"]), resources: jiraResourcesSchema,
}).refine(({ decision, resources }) => decision === "decline" || resources.length > 0);
export type JiraDecision = z.infer<typeof jiraDecisionSchema>;

export const jiraRunSchema = investigationRevokeSchema.extend({
  contextId: investigationContextChoiceSchema, operation: jiraOperationSchema, resource: jiraResourceSchema,
});
export type JiraRun = z.infer<typeof jiraRunSchema>;

export const jiraConsentSchema = z.strictObject({
  ...version, ...jiraSourceSchema, context: investigationContextSchema,
  id: investigationIdSchema, workspaceId: workspaceIdSchema, status: investigationStatusSchema,
  decidedAt: z.iso.datetime(), revokedAt: z.iso.datetime().nullable(),
  resources: jiraResourcesSchema, operations: z.array(jiraOperationSchema).max(4),
});
export type JiraConsent = z.infer<typeof jiraConsentSchema>;

export const providerDeliveryEventKindSchema = z.enum([
  "provider.pr_opened", "provider.pr_merged", "provider.ticket_completed",
]);
const workerReportKind = z.templateLiteral(["worker.", workerReportPhaseSchema]);
const policyDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const authorityRevision = z.int().positive();
const questionDigest = z.string().regex(/^[a-f0-9]{64}$/u);
export const workerQuestionScopeSchema = z.strictObject({
  workspaceId: workspaceIdSchema, requestId: eventIdSchema, workerId: z.string().min(1).max(128),
  boardIdentity: questionDigest, card: z.string().regex(/^t_[a-f0-9]{8,64}$/u), run: z.int().positive(), claim: questionDigest,
});
export type WorkerQuestionScope = z.infer<typeof workerQuestionScopeSchema>;
const eventDetailsSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("worker_report"),
    actorId: principalIdSchema,
    message: workerReportMessageSchema,
    questionScope: workerQuestionScopeSchema.optional(),
    reviewVerdict: workerReviewVerdictSchema.optional(),
    testOutcome: workerTestOutcomeSchema.optional(),
    reviewScope: workerQuestionScopeSchema.optional(),
    acknowledgesReply: eventIdSchema.optional(),
    acknowledgementScope: workerQuestionScopeSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("action_request"),
    actorId: principalIdSchema,
    action: actionSchema,
  }),
  z.strictObject({
    type: z.literal("action_lifecycle"),
    requestId: eventIdSchema,
    actionId: actionIdSchema,
    transition: actionLifecycleSchema,
  }),
  z.strictObject({ type: z.literal("issue_link"), issue: githubIssueReferenceSchema }),
  z.strictObject({ type: z.literal("provider_delivery"), reference: githubWorkReference }),
  z.strictObject({
    type: z.literal("management_escalation"), workId: eventIdSchema, actorId: principalIdSchema, reason: nonblankText.max(1_024),
    action: actionSchema,
  }),
  z.strictObject({
    type: z.literal("policy_authority"), revision: authorityRevision, authorityDigest: policyDigest,
    protectedSourceDigest: policyDigest, planDigest: policyDigest,
  }),
  z.strictObject({
    type: z.literal("policy_admission"), requestId: eventIdSchema, sessionId: sessionIdSchema,
    revision: authorityRevision, fingerprint: policyDigest, sourceDigest: policyDigest, sourceRevision: nonblankText.optional(),
  }),
  z.strictObject({ type: z.literal("policy_stage"), admissionId: eventIdSchema, workspaceDigest: policyDigest }),
  z.strictObject({ type: z.literal("policy_launch"), admissionId: eventIdSchema, assignment: workerAssignmentSchema }),
  z.strictObject({
    type: z.literal("policy_settlement"), admissionId: eventIdSchema, receiptDigest: policyDigest,
    status: runtimeSessionStatusSchema.extract(["completed", "failed", "stopped", "interrupted"]),
  }),
  z.strictObject({
    type: z.literal("policy_completion"), admissionId: eventIdSchema, reviewerId: principalIdSchema,
    sourceDigest: policyDigest, receiptDigest: policyDigest, runId: workerAssignmentSchema.shape.runId,
    sourceRevision: nonblankText.optional(),
    verificationRunId: z.string().regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/),
  }),
]);

const policyEventKinds: Readonly<Partial<Record<string, string>>> = {
  policy_authority: "task.policy_authorized", policy_admission: "task.delegation_admitted",
  policy_stage: "task.delegation_staged", policy_launch: "task.delegation_launched",
  policy_settlement: "task.delegation_settled", policy_completion: "task.completed",
};

export const eventSchema = z.strictObject({
  ...version,
  id: eventIdSchema,
  kind: recordKind,
  occurredAt: z.iso.datetime(),
  subject: z.discriminatedUnion("kind", [
    taskReference,
    sessionReference,
    actionReference,
    approvalReference,
    usageReference,
  ]),
  details: eventDetailsSchema.optional(),
}).superRefine(({ kind, subject, details }, context) => {
  if (details?.type === "worker_report" && (subject.kind !== "session" || !workerReportKind.safeParse(kind).success)) {
    context.addIssue({ code: "custom", path: ["details"], message: "Worker report details require a worker event and a session subject" });
  }
  if (details?.type === "worker_report" && (details.reviewScope || details.reviewVerdict || details.testOutcome) &&
      (kind !== "worker.result" || !details.reviewScope || !(details.reviewVerdict || details.testOutcome))) {
    context.addIssue({ code: "custom", path: ["details"], message: "Worker checks and reviews require a result with an exact run scope." });
  }
  if (details?.type === "worker_report" &&
      ((details.questionScope && kind !== "worker.question") || (details.acknowledgesReply && kind !== "worker.progress") ||
        (details.acknowledgementScope && !details.acknowledgesReply))) {
    context.addIssue({ code: "custom", path: ["details"], message: "Question scope and reply acknowledgement require their exact worker event kind" });
  }
  if (details?.type === "action_request" && (kind !== "action.requested"
    || subject.kind !== details.action.target.kind || subject.id !== details.action.target.id)) {
    context.addIssue({ code: "custom", path: ["details"], message: "Action request details require the exact action target as subject" });
  }
  if (details?.type === "action_lifecycle" && (kind !== `action.${details.transition.stage}`
    || subject.kind !== "action" || subject.id !== details.actionId)) {
    context.addIssue({ code: "custom", path: ["details"], message: "Action lifecycle details require their exact action and stage" });
  }
  if (details?.type === "issue_link" && (kind !== "task.issue_linked" || subject.kind !== "task")) {
    context.addIssue({ code: "custom", path: ["details"], message: "An issue link requires the task subject it links to" });
  }
  if (details?.type === "provider_delivery"
    && (subject.kind !== "task" || !providerDeliveryEventKindSchema.safeParse(kind).success)) {
    context.addIssue({ code: "custom", path: ["details"], message: "Provider delivery details require a delivery event and a task subject" });
  }
  if (details?.type === "management_escalation" && (kind !== "management.escalated" || subject.kind !== "task"
    || details.action.kind !== "management.review" || details.action.target.kind !== "task" || details.action.target.id !== subject.id)) {
    context.addIssue({ code: "custom", path: ["details"], message: "Management review requires its exact task subject" });
  }
  const policyKind = details && policyEventKinds[details.type];
  if (details && policyKind !== undefined) {
    if (subject.kind !== "task" || kind !== policyKind
      || (details.type === "policy_launch" && details.assignment.taskId !== subject.id)) {
      context.addIssue({ code: "custom", path: ["details"], message: "Policy records require their exact task event" });
    }
  }
});
export type Event = z.infer<typeof eventSchema>;

const usageIdentity = { ...version, id: usageIdSchema, sessionId: sessionIdSchema };

const unknownUsageSchema = z.strictObject({
  ...usageIdentity,
  metering: z.literal("unknown"),
  reason: nonblankText,
});

const reportedUsageSchema = z.strictObject({
  ...usageIdentity,
  metering: z.literal("reported"),
  inputTokens: z.int().nonnegative().optional(),
  outputTokens: z.int().nonnegative().optional(),
  cost: z.strictObject({
    amount: z.number().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }).optional(),
}).refine(
  ({ inputTokens, outputTokens, cost }) =>
    inputTokens !== undefined || outputTokens !== undefined || cost !== undefined,
  "Reported usage requires at least one measurement",
);

export const usageSchema = z.discriminatedUnion("metering", [unknownUsageSchema, reportedUsageSchema]);
export type Usage = z.infer<typeof usageSchema>;

/** One native execution attempt; absent boundaries or meter fields are not zero. */
export const completionAttemptSchema = z.strictObject({
  schemaVersion: z.literal(1), taskId: taskIdSchema, sessionId: sessionIdSchema,
  runtime: z.enum(["hermes", "codex"]), runId: z.string().min(1).max(160), attemptId: z.string().min(1).max(160),
  ticket: forecastIdentitySchema.optional(), provider: z.string().min(1).max(160).optional(), model: z.string().min(1).max(160).optional(),
  profileIdentity: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  startedAt: z.iso.datetime(), endedAt: z.iso.datetime().optional(), usage: usageSchema.optional(),
}).refine(a => (!a.endedAt || Date.parse(a.endedAt) >= Date.parse(a.startedAt)) && (!a.usage || a.usage.sessionId === a.sessionId));
export type CompletionAttempt = z.infer<typeof completionAttemptSchema>;

export * from "./workspace-relocation.js";
export * from "./workflow.js";
