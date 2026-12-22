import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import type { ApprovalActivity } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { actionSchema, contractVersion, eventIdSchema, eventSchema, sessionIdSchema, taskIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { EventId, Session, Task, TaskId, WorkspaceId } from "@praxis/contracts";
import { attemptDetail, mcpAuthoritySchema, preparationFailureReason } from "@praxis/mcp";
import { ManagerCollaborationError, OperationalStore, OperationalStoreError, WorkspaceRegistryError } from "@praxis/state";
import type { CollaborationAttempt, CollaborationAttemptScope, CollaborationHandoff, CollaborationPlan, CollaborationRole, ManagedDelegation, ManagedWorkerResult, ManagedWorkflowAdoption, PreparedWorkerProfile } from "@praxis/state";
import { z } from "zod";
import { resolveWorkerBase, workerGitEnvironment, workerInstructions } from "../worker/worktree-git.js";
import { preflightWorkerScope, reportingIssue } from "../worker/scope.js";
import type { ManagerWorkflow } from "./workflow.js";
import { readManagerInitSettings } from "./onboarding.js";
import { settingsPath } from "@praxis/settings";
import { workerKnowledgeFacts } from "../project-knowledge.js";
import { missingPreparedBrowsers } from "../worker-application/index.js";
import { reviewReporting } from "../worker/reporting-review.js";
import { clientAccess, ClientAccessError, pairedTicket, requireReviewableBrief, requireVisibleScope } from "./client-access.js";
import { operatorQuestions } from "../worker/questions.js";
import { resumeRequest } from "./resume.js";
import type { CommitDailyPlanReview, DelegationDependencies } from "./models/delegation.model.js";
export type {
  WorkerProfileAuthority,
  CommitDailyPlanReview,
  HeldTicketReview,
} from "./models/delegation.model.js";

export const localDelegationActor = "principal_praxis_local_delegation";
export async function createDailyPlanDelegation(
  draft: Pick<z.infer<typeof create>, "workspaceId" | "repositoryId" | "checkoutId" | "base" | "objective" | "acceptance" | "ownedPaths" | "heldTicket">,
  planned: NonNullable<ManagedDelegation["dailyPlan"]>, revision: string, submissionId: string,
  store: OperationalStore, database: string, verify: () => void, dependencies: DelegationDependencies,
  commit?: CommitDailyPlanReview,
) {
  const parsed = create.safeParse({ ...draft, kind: "create", submissionId, dependencies: [], uncertainties: [] });
  if (!parsed.success) throw new ApprovalError("invalidated", "The configured daily plan scope is unavailable.");
  return createDelegation(parsed.data, store, database, verify, dependencies, undefined, { planned, revision }, commit);
}
export const hashDelegation = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function existingDailyPlanReview(store: OperationalStore, workspaceId: WorkspaceId, submissionId: string, previewId: string) {
  const record = store.managerDelegations.request(eventIdSchema.parse(`event_${hashDelegation([workspaceId, submissionId])}`));
  return record?.workspaceId === workspaceId && record.dailyPlan?.previewId === previewId ? { requestId: record.requestId } : undefined;
}
const profileName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64);
const reference = z.string().regex(/^(?:refs\/(?:heads|tags|remotes)\/[A-Za-z0-9._/-]+|[a-f0-9]{40}|[a-f0-9]{64})$/).max(256);
const repositoryId = z.string().regex(/^repository_[a-f0-9-]{36}$/);
const checkoutId = z.string().regex(/^checkout_[a-f0-9-]{36}$/);
const line = (limit: number) => z.string().trim().min(1).max(limit).refine((value) => !/\p{Cc}|\p{Cf}/u.test(value));
const path = z.string().max(250).regex(/^[^\u0000-\u001f:\\/]+(?:\/[^\u0000-\u001f:\\/]+)*$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const heldTicketSelection = z.strictObject({
  board: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/), nativeId: z.string().regex(/^t_[a-f0-9]{8,64}$/),
});
export type HeldTicketSelection = z.infer<typeof heldTicketSelection>;
const create = z.strictObject({
  kind: z.literal("create"), workspaceId: workspaceIdSchema, submissionId: z.uuid(), repositoryId, checkoutId,
  requiresTerminalGit: z.boolean().optional(),
  base: reference, objective: line(450), acceptance: z.array(line(420)).min(1).max(12),
  ownedPaths: z.array(path).min(1).max(24), dependencies: z.array(line(270)).max(8), uncertainties: z.array(line(270)).max(8),
  workflow: z.strictObject({ findingKey: z.string().regex(/^workflow-[a-f0-9]{55}$/), revision: z.int().positive().max(0xffff_ffff),
    skillDigest: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  heldTicket: heldTicketSelection.optional(),
}).refine(({ ownedPaths }) => new Set(ownedPaths).size === ownedPaths.length, { path: ["ownedPaths"] });
const collaborationId = z.string().regex(/^collaboration_[a-f0-9]{64}$/);
const collaborationRoleId = z.string().regex(/^(?:coordinator|worker-[1-4])$/);
const collaborationRole = z.strictObject({
  name: line(70), objective: line(450), ownedPaths: z.array(path).min(1).max(6),
});
const createCollaboration = z.strictObject({
  kind: z.literal("create_collaboration"), workspaceId: workspaceIdSchema, submissionId: z.uuid(),
  repositoryId, checkoutId, base: reference, objective: line(450), acceptance: z.array(line(420)).min(1).max(12),
  coordinator: line(70), workers: z.array(collaborationRole).min(2).max(4),
});
const requestAttempt = z.strictObject({
  kind: z.literal("request_collaboration_attempt"), workspaceId: workspaceIdSchema, submissionId: z.uuid(),
  planId: collaborationId, roleId: collaborationRoleId,
});
const input = z.union([
  operatorQuestions,
  z.strictObject({ kind: z.literal("list"), workspaceId: workspaceIdSchema.optional(), taskId: taskIdSchema.optional() }),
  z.strictObject({ kind: z.literal("telemetry"), workspaceId: workspaceIdSchema, requestId: eventIdSchema,
    runId: z.string().regex(/^[1-9]\d{0,15}$/).optional(), after: z.int().nonnegative(), limit: z.int().min(1).max(50) }),
  z.strictObject({ kind: z.literal("request_stop"), workspaceId: workspaceIdSchema, requestId: eventIdSchema,
    runId: z.string().regex(/^[1-9]\d{0,15}$/).refine(value => Number.isSafeInteger(Number(value))), submissionId: z.uuid() }),
  z.strictObject({ kind: z.literal("review_reporting"), workspaceId: workspaceIdSchema, requestId: eventIdSchema }),
  z.strictObject({ kind: z.literal("settle_reporting"), workspaceId: workspaceIdSchema, requestId: eventIdSchema,
    runId: z.string().regex(/^[1-9]\d{0,15}$/), reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.literal("release_reporting_only") }),
  z.strictObject({ kind: z.literal("read_profile"), workspaceId: workspaceIdSchema }),
  z.strictObject({ kind: z.literal("select_profile"), workspaceId: workspaceIdSchema, profile: profileName.nullable(),
    preserveExisting: z.boolean().optional(), expectedIdentity: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  z.strictObject({ kind: z.literal("retry_verification"), workspaceId: workspaceIdSchema, requestId: eventIdSchema,
    runId: z.string().regex(/^[1-9][0-9]{0,15}$/) }),
  z.strictObject({ kind: z.literal("select_collaboration"), workspaceId: workspaceIdSchema,
    enabled: z.boolean(), capacity: z.int().min(1).max(4) }),
  z.strictObject({ kind: z.literal("record_collaboration_entry"), workspaceId: workspaceIdSchema, planId: collaborationId,
    entryKind: z.enum(["fact", "decision", "message", "evidence"]), text: line(500) }),
  requestAttempt,
  resumeRequest,
  createCollaboration,
  create,
]);

class DelegationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function invalidDelegationInput(body: unknown): string {
  const kind = body && typeof body === "object" && "kind" in body ? body.kind : undefined;
  const schema = kind === "create" ? create : kind === "create_collaboration" ? createCollaboration : undefined;
  if (!schema) return "Check the delegation operation, workspace and required fields.";
  // The union includes other operations. Diagnose only the selected schema and never echo input.
  const issue = schema.safeParse(body).error?.issues[0];
  const path = issue?.path ?? [];
  const worker = path[0] === "workers" && typeof path[1] === "number" ? path[1] + 1 : undefined;
  const field = worker ? path[2] : path[0];
  const prefix = worker ? "Worker " + worker + ". " : "";
  const index = typeof path[worker ? 3 : 1] === "number" ? Number(path[worker ? 3 : 1]) + 1 : undefined;
  switch (field) {
    case "ownedPaths":
      if (issue?.code === "too_big" || issue?.code === "too_small") {
        if (issue.origin === "array") return prefix + "Supply between 1 and " + (worker ? 6 : 24) + " entries in ownedPaths.";
      }
      return prefix + (index ? `Check ownedPaths item ${index}. ` : "") + "Enter distinct repository-relative paths in ownedPaths. Use forward slashes with no trailing slash, .git, dot or parent segments. Limit each path to 250 characters.";
    case "base":
      return "Set base to a full Git ref such as refs/heads/main or a full commit hash from the registered checkout.";
    case "objective": return prefix + "Enter a single-line objective of 1 to 450 characters.";
    case "workspaceId": return "Select a workspace and supply its workspaceId.";
    case "checkoutId": case "repositoryId": return "Choose a registered repositoryId and checkoutId from this workspace.";
    case "submissionId": return "Supply a UUID as submissionId and reuse it for the same request.";
    case "acceptance": return (index ? `Check acceptance item ${index}. ` : "") + "Enter 1 to 12 acceptance criteria, each on one line of 1 to 420 characters.";
    case "workers": return "Supply 2 to 4 workers with a name, objective and separate allowed paths.";
    case "coordinator": case "name": return prefix + "Enter a single-line name of 1 to 70 characters.";
    case "dependencies": case "uncertainties":
      return (index ? `Check ${field} item ${index}. ` : "") + "Supply dependencies and uncertainties as lists of up to 8 entries, each on one line of 1 to 270 characters.";
    case "workflow":
      if (path[1] === "findingKey") return "Check workflow.findingKey: use a current workflow selection.";
      if (path[1] === "revision") return "Check workflow.revision: use the positive revision from the current workflow selection.";
      if (path[1] === "skillDigest") return "Check workflow.skillDigest: use the 64-character digest from the current workflow selection.";
      return "Check workflow: use the exact current workflow selection or omit it.";
    case "heldTicket": return "Check heldTicket: use the board and nativeId from the current held ticket selection or omit it.";
    case "requiresTerminalGit": return "Use true or false for requiresTerminalGit, or omit it for file-only work.";
    default: return "Check the fields for this delegation. Remove unsupported fields and use the exact operation schema.";
  }
}

function exactCheckout(store: OperationalStore, scope: { workspaceId: WorkspaceId; repositoryId: string; checkoutId: string }) {
  const current = store.workspaces.registeredCheckout(scope.workspaceId, scope.repositoryId, scope.checkoutId);
  if (!current?.repositoryAnchor || !current.checkoutAnchor) {
    throw new DelegationError(409, "scope_changed", "Choose a physically verified registered checkout.");
  }
  return { ...current, repositoryAnchor: current.repositoryAnchor, checkoutAnchor: current.checkoutAnchor };
}

// Only preflight reads can recover. Never re-enter the submission, approval or checkout path.
function registeredGit(store: OperationalStore, scope: Parameters<typeof exactCheckout>[1] & { base: string },
  verify: () => void, plan = false) {
  const identity = exactCheckout(store, scope);
  const selection = store.workspaces.selectionRevision();
  let recovered = false;
  function current() {
    verify();
    if (store.workspaces.selectionRevision() !== selection || hashDelegation(exactCheckout(store, scope)) !== hashDelegation(identity)) {
      throw new DelegationError(409, "scope_changed", "The registered checkout or workspace changed. Review the current selection.");
    }
  }
  async function read<T>(probe: () => Promise<T>): Promise<T> {
    for (;;) {
      let result: T;
      try { result = await probe(); }
      catch (e) {
        const error = e as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        if (!(error?.killed && error.signal === "SIGTERM") && !["ETIMEDOUT", "EAGAIN", "EBUSY"].includes(error?.code ?? "")) throw e;
        current();
        if (recovered) throw new DelegationError(503, "git_check_unavailable",
          "The local Git check was interrupted again. No new review or plan was saved. Refresh Workers and verify the checkout before requesting work.");
        recovered = true;
        continue;
      }
      current();
      return result;
    }
  }
  const base = () => read(() => resolveWorkerBase(identity, scope.base)).catch(error => {
    if (error instanceof DelegationError || error instanceof ClientAccessError || error instanceof WorkspaceRegistryError) throw error;
    if (plan) throw new ManagerCollaborationError("collaboration_scope", "The selected local Git ref could not be resolved.");
    throw new DelegationError(409, "scope_changed", "The selected local Git ref could not be resolved in the registered checkout.");
  });
  return { identity, base, read };
}

function displayProfile(profile: PreparedWorkerProfile | undefined) {
  return profile ? { name: profile.name, provider: profile.provider, model: profile.model } : null;
}

function listLines(label: string, values: string[]) {
  return [label, ...values.map((value, number) => `${number + 1}. ${value}`)].join("\n");
}

async function planCollaboration(request: z.infer<typeof createCollaboration>, store: OperationalStore, verify: () => void) {
  const { workspaceId, repositoryId: repo, checkoutId: checkout, base, objective, acceptance } = request;
  store.workspaces.requireSelected(workspaceId);
  store.managerCollaborations.requireEnabled(workspaceId);
  const git = registeredGit(store, request, verify, true);
  const { identity } = git;
  const normalize = (value: string) => value.normalize("NFC").toLowerCase();
  const names = [request.coordinator, ...request.workers.map(({ name }) => name)].map(normalize);
  const scopes: string[] = [];
  if (new Set(names).size !== names.length) {
    throw new ManagerCollaborationError("collaboration_scope", "Use a distinct name for each collaboration role.");
  }
  for (const { ownedPaths } of request.workers) {
    for (const owned of ownedPaths) {
      const current = normalize(owned);
      const portable = !/[<>"|?*\p{Cf}]/u.test(current) && current.split("/").every((part) =>
        !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/.test(part));
      if (!portable || scopes.some((other) => other === current || other.startsWith(current + "/") || current.startsWith(other + "/"))) {
        throw new ManagerCollaborationError("collaboration_scope", "Choose disjoint portable Git paths for the worker roles.");
      }
      scopes.push(current);
    }
  }
  const revision = await git.base();
  const workers = request.workers.map((worker, index) => ({ ...worker, id: "worker-" + (index + 1) }));
  return store.recordCollaborationPlan({
    id: "collaboration_" + hashDelegation([workspaceId, request.submissionId]), inputDigest: hashDelegation(request),
    workspaceId, repositoryId: repo, checkoutId: checkout, checkoutIdentity: hashDelegation(identity), revision, base,
    objective, acceptance, workers, coordinator: { id: "coordinator", name: request.coordinator, objective,
      ownedPaths: workers.flatMap(({ ownedPaths }) => ownedPaths) },
  }, verify);
}

async function createDelegation(request: z.infer<typeof create>, store: OperationalStore, database: string,
  verify: () => void, { workers, workflows, reviewHeldTicket }: DelegationDependencies,
  collaborative?: { plan: CollaborationPlan; role: CollaborationRole; scope: CollaborationAttemptScope; authorize: () => void },
  daily?: { planned: NonNullable<ManagedDelegation["dailyPlan"]>; revision: string },
  commit?: CommitDailyPlanReview, client?: { id: string; version: number; remaining: number }) {
  const { workspaceId, repositoryId: repo, checkoutId: checkout, objective, base, submissionId } = request;
  store.workspaces.requireSelected(workspaceId);
  const key = hashDelegation(client ? [workspaceId, client.id, submissionId] : [workspaceId, submissionId]);
  const requestId = eventIdSchema.parse(`event_${key}`);
  const inputDigest = hashDelegation(collaborative ? [request, collaborative.scope] : daily ? [request, daily] : request);
  const previous = store.managerDelegations.request(requestId);
  if (previous) {
    if (client && previous.clientRequest?.id !== client.id) throw new DelegationError(409, "scope_changed", "Check the original client.");
    if (previous.inputDigest !== inputDigest) throw new DelegationError(409, "scope_changed", "This submission already records a different task.");
    return previous;
  }
  const quota = () => new ClientAccessError(409, "quota", "preflight",
    "The approved request limit was reached.", "Review the original requests or ask the owner to renew this grant.");
  if (client && !client.remaining) throw quota();
  const heldReview = request.heldTicket && await reviewHeldTicket?.(workspaceId, request.heldTicket);
  const heldCard = heldReview?.heldCard;
  if (request.heldTicket && !heldCard) {
    throw new DelegationError(409, "scope_changed", "The held ticket is unavailable for prepared review.");
  }
  const plannedLane = daily?.planned.version === 2 ? daily.planned.hold.workerId : undefined;
  const profile = plannedLane ? await workers?.qualify(plannedLane) : store.managerDelegations.profile(workspaceId);
  const qualified = plannedLane ? profile : profile && await workers?.qualify(profile.name);
  if (!profile || qualified?.identity !== profile.identity) {
    throw new DelegationError(409, "profile_required", "Select a currently qualified native worker profile in Settings.");
  }
  if ((collaborative || request.requiresTerminalGit) && !qualified.terminalGit) {
    throw new DelegationError(409, collaborative ? "collaboration_profile" : "profile_required",
      "Select a worker with an effective local terminal tool and Git for this task.");
  }
  const taskId = taskIdSchema.parse(`task_${key}`);
  const sessionId = sessionIdSchema.parse(`session_${key}`);
  const preflight = () => preflightWorkerScope(profile, taskId, sessionId, workers, store.workerWorktrees, () => {
    const file = process.env.PRAXIS_MCP_CONFIG_FILE;
    if (!file) throw new Error("Missing local authority");
    const authority = mcpAuthoritySchema.parse(JSON.parse(readFileSync(file, "utf8")));
    if (resolve(authority.database) !== resolve(database)) throw new Error("Local authority changed");
    return authority.grants;
  }, process.env.PRAXIS_OPERATOR_TOKEN_DIGEST);
  preflight();
  const git = registeredGit(store, request, verify);
  const { identity } = git;
  const revision = await git.base();
  if (daily && (revision !== daily.revision || profile.name !== daily.planned.hold.workerId || !heldCard ||
      (plannedLane && profile.identity !== daily.planned.profileIdentity))) {
    throw new ApprovalError("invalidated", "The daily plan checkout, selected worker or original held ticket changed.");
  }
  if (collaborative && (revision !== collaborative.plan.revision || hashDelegation(identity) !== collaborative.plan.checkoutIdentity)) {
    throw new ManagerCollaborationError("collaboration_scope", "The collaboration base or registered checkout changed.");
  }
  const instructions = await git.read(() => workerInstructions(identity, revision, request.ownedPaths));
  const currentFacts = () => readManagerInitSettings(settingsPath()).memory.enabled
    ? workerKnowledgeFacts(store.workspaces, workspaceId, repo, checkout, revision) : [];
  const facts = currentFacts();
  const knowledgeDigest = facts.length ? hashDelegation(facts) : undefined;
  let workflow: ManagedWorkflowAdoption | undefined;
  if (request.workflow) {
    const selection = request.workflow;
    const choices = await workflows?.availableAdoptions(store, database, workspaceId);
    workflow = choices?.find((candidate) => candidate.findingKey === selection.findingKey && candidate.revision === selection.revision &&
      candidate.skill.digest === selection.skillDigest);
    if (!workflow) throw new DelegationError(409, "scope_changed", "Review the current on-device workflow version before adopting it.");
  }
  const task: Task = { schemaVersion: contractVersion, id: taskId, title: objective };
  const name = collaborative ? `${collaborative.role.name} · ${objective}` : objective;
  const session: Session = { schemaVersion: contractVersion, id: sessionId, taskId, name };
  const brief = [
    "Objective", objective,
    ...(heldCard ? ["Original held Hermes card: " + heldCard.card] : []),
    listLines("Explicit acceptance criteria", request.acceptance),
    `Repository ${identity.alias} · Approved ref ${base} · Commit ${revision}`,
    `Prepared session ${name} (${session.id}) · Worker profile ${profile.name} · Model ${profile.model}`,
    ...(collaborative ? collaborationBrief(collaborative.plan, collaborative.role, collaborative.scope) : []),
    listLines("Allowed repository-relative paths", request.ownedPaths),
    listLines("Interfaces and dependencies", request.dependencies.length ? request.dependencies : ["Inspect the declared interfaces and locked dependencies in the approved checkout."]),
    ...(instructions.sources.length ? ["Scoped repository instructions", ...instructions.sources.map(({ path, text }) => `${path} @ ${revision}\n${text}`)]
      : ["No bounded scoped repository instructions were available at the approved revision."]),
    ...(facts.length ? ["Current repository facts", ...facts.map((fact) => `${fact.summary} [${fact.path} @ ${fact.revision}]`)] : []),
    listLines("Known uncertainties", [...request.uncertainties,
      ...(instructions.omitted ? ["Additional repository instructions need review from the approved checkout."] : []),
      ...(workflow ? ["A provider workflow was selected for local review. Use the operator-entered criteria above."] : [])]),
    ...(client ? [
      "Use the prepared checkout. Edit only the approved repository-relative paths at the approved revision.",
      "For eligible Windows Praxis checkouts with scripts/praxis-worker-checks.mjs, use the repository's isolated check procedure after committing. Use the pinned Node and full local HEAD. Report receipts and any missing prerequisites. Never install or build in the reviewed checkout. For Rust changes include the supported --native checks.",
      "If a prepared .praxis-playwright directory is available, set PLAYWRIGHT_BROWSERS_PATH to that directory for Playwright checks.",
      "Complete the native handoff before the separate post-work application check. Do not start a copy of the user's application.",
    ] : []),
    "Verification and completion",
    collaborative && !collaborative.scope.integration
      ? "Commit only the approved role paths. Include the role findings and evidence as short string arrays in metadata.praxisCollaboration (facts, decisions, messages and evidence) when calling the native Kanban completion tool."
      : "Run focused checks and report the observed result for every acceptance criterion, changed paths, commands and evidence. Call the native Kanban completion tool when work and evidence are ready for review.",
  ].join("\n\n");
  if (client) requireReviewableBrief(brief);
  const originalDigest = client && heldCard ? pairedTicket(store, workspaceId, heldCard).digest : undefined;
  if (await git.base() !== revision || !workers?.matches(profile)) {
    throw new DelegationError(409, "scope_changed", "The worker profile or approved Git revision changed. Review the task again.");
  }
  const target = { kind: "task" as const, id: taskId };
  const event = eventSchema.parse({
    schemaVersion: contractVersion, id: requestId, occurredAt: new Date().toISOString(), subject: target, kind: "action.requested",
    details: { type: "action_request", actorId: localDelegationActor,
      action: actionSchema.parse({ schemaVersion: contractVersion, id: `action_${key}`, kind: "task.delegate", target }) },
  });
  const lifecycle = heldCard && store.workerWorktrees;
  const heldIntakes = heldCard && store.ticketIntake;
  const planReservations = heldCard && store.dailyPlanReservations;
  verify();
  const write = () => store.recordManagerDelegation({
    workspaceId, taskId, sessionId, requestId, inputDigest, title: objective, repositoryId: repo, checkoutId: checkout, base,
    revision, checkoutIdentity: hashDelegation(identity), ownedPaths: request.ownedPaths, profile, brief,
    ...(client && { clientRequest: { id: client.id, version: client.version, acceptance: request.acceptance,
      dependencies: request.dependencies, uncertainties: request.uncertainties, ...(originalDigest && { originalDigest }) } }),
    ...(request.requiresTerminalGit && { requiresTerminalGit: true }),
    ...(workflow && { workflow }), ...(knowledgeDigest && { knowledgeDigest }), ...(heldCard && { heldCard }),
    ...(daily && { dailyPlan: daily.planned }),
    ...(collaborative && { collaboration: collaborative.scope }),
  }, task, session, event, () => {
    verify();
    preflight();
    if (client) {
      store.mcpClients.bind(workspaceId, requestId, client.id, client.version);
    }
    collaborative?.authorize();
    if (heldCard) {
      const current = heldIntakes?.confirmedAdoption(heldCard.board, heldCard.card, workspaceId);
      if (current?.intakeKey !== heldCard.intakeKey ||
          (client && pairedTicket(store, workspaceId, heldCard).digest !== originalDigest)) {
        throw new OperationalStoreError("identity_conflict", "The confirmed held ticket or its admission changed.");
      }
      const { source, revision } = current.original;
      if (source?.provider === "jira") {
        const jira = heldCard.jira;
        const preview = heldIntakes?.heldJiraPreview(heldCard.board, heldCard.card, workspaceId, true, heldReview?.importProof);
        if (!jira || !preview || jira.scope.issueId !== current.jiraIssueId || jira.scope.issueId !== preview.issueId ||
            jira.scope.site !== source.site || jira.held.sourceRevision !== revision || jira.held.sourceRevision !== preview.revision) {
          throw new OperationalStoreError("identity_conflict", "The verified Jira intake or its admission changed.");
        }
      }
      const prior = store.managerDelegations.latestHeld(workspaceId, heldCard.board, heldCard.card);
      if (prior) {
        const worker = lifecycle && lifecycle.findRequest(prior.requestId)?.record;
        const reservation = prior.dailyPlan && planReservations?.get(prior.requestId);
        const provenNoStart = reservation?.phase === "reconciled" && reservation.proof.disposition === "no-start";
        const details = store.getEvent(prior.requestId)?.details;
        const terminal = details?.type === "action_request" && store.eventsFor(details.action.id).some(({ details: entry }) => {
          if (entry?.type !== "action_lifecycle" || entry.requestId !== prior.requestId) return false;
          const { stage, value } = entry.transition;
          return (stage === "evaluation" && value.mode === "refused")
            || (stage === "decision" && ["deny", "invalidated", "expired"].includes(value.kind))
            || (stage === "settlement" && value.outcome === "invalidated");
        });
        if ((!terminal && !provenNoStart) || (worker && worker.dispatch !== "unsubmitted")) {
          throw new OperationalStoreError("identity_conflict", "This ticket already has an approval or a prepared worker.");
        }
      }
    }
    if (!workers?.matches(profile) || (knowledgeDigest && hashDelegation(currentFacts()) !== knowledgeDigest)
      || (workflow && !workflows?.confirmAdoption(store, database, workspaceId, workflow, true))) {
      throw new OperationalStoreError("identity_conflict", "The selected worker profile or workflow changed. Review the current scope.");
    }
  });
  try { return commit ? commit(write) : write(); }
  catch (error) {
    if (client && error instanceof OperationalStoreError) {
      verify();
      const current = store.mcpClients.list(workspaceId).find(item => item.id === client.id);
      if (current && current.used >= current.maxRequests) throw quota();
    }
    throw error;
  }
}

function collaborationBrief(plan: CollaborationPlan, role: CollaborationRole, scope: CollaborationAttemptScope): string[] {
  return [
    `Collaboration ${plan.id} · ${role.name} · Attempt ${scope.number}`,
    `Shared objective: ${plan.objective}`,
    `Integration and verification owner: ${plan.coordinator.name}`,
    ["Git command environment", ...Object.entries(workerGitEnvironment).map(([name, value]) => name + "=" + value)].join("\n"),
    "Pass this environment to each Git command in the prepared checkout. Keep the checkout's repository-local Git settings and .gitattributes.",
    ...(scope.shared.length ? [listLines("Operator collaboration entries", scope.shared.map(({ kind, text }) => `${kind} · ${text}`))] : []),
    ...(scope.integration ? [
      "Integrate only the approved native worker commits into this separate coordinator checkout. Apply them in the listed order with Git cherry-pick and stop if there is a conflict.",
      listLines("Reviewed worker commits", scope.integration.filter(({ handoff }) => handoff.changes.length).map(({ handoff }) =>
        `${handoff.commit} · native task ${handoff.nativeTaskId} · run ${handoff.runId}`)),
    ] : ["Work only in the prepared role checkout. Leave other roles' paths to their owners."]),
  ];
}

const retryableApproval = new Set(["denied", "expired", "invalidated", "refused"]);

function canRequestRole(store: OperationalStore, history: CollaborationAttempt[], approval: ApprovalActivity | undefined): boolean {
  const last = history[0];
  if (!last) return true;
  if (last.number >= 3) return false;
  const lifecycle = store.workerWorktrees;
  if (history.some(({ requestId, phase }) => {
    if (phase !== "failed" && phase !== "settled") return false;
    const record = lifecycle.findRequest(requestId)?.record;
    return record?.native && (record.dispatch !== "settled" || record.retention === "unverified");
  })) return false;
  if (last.phase === "failed" || last.phase === "requested" && approval && retryableApproval.has(approval.state)) return true;
  if (last.roleId !== "coordinator" || last.phase !== "settled") return false;
  const record = lifecycle.findRequest(last.requestId)?.record;
  return Boolean(record?.dispatch === "settled" && record.result?.status === "review_required" &&
    record.result.runId === record.native?.runId && !record.result.application && !lifecycle.applications.preventsCleanup(record.id));
}

function currentHandoff(store: OperationalStore, requestId: EventId, handoff: CollaborationHandoff): boolean {
  const record = store.workerWorktrees.findRequest(requestId)?.record;
  return Boolean(record?.native?.taskId === handoff.nativeTaskId && record.native.runId === handoff.runId &&
    record.dispatch === "settled" && ["done", "archived"].includes(record.native.status) && record.retention !== "unverified");
}

function currentIntegrationInputs(store: OperationalStore, plan: Pick<CollaborationPlan, "id" | "workers">) {
  const inputs = store.managerCollaborations.integrationInputs(plan);
  return inputs?.every(({ requestId, handoff }) => currentHandoff(store, requestId, handoff)) ? inputs : undefined;
}

async function createCollaborationAttempt(request: z.infer<typeof requestAttempt>, store: OperationalStore, database: string,
  verify: () => void, dependencies: DelegationDependencies) {
  const { workspaceId, planId, roleId, submissionId } = request;
  store.workspaces.requireSelected(workspaceId);
  const collaborations = store.managerCollaborations;
  collaborations.requireEnabled(workspaceId);
  const plan = collaborations.plan(workspaceId, planId);
  const role = plan && [plan.coordinator, ...plan.workers].find(({ id }) => id === roleId);
  if (!plan || !role) throw new ManagerCollaborationError("collaboration_scope", "Choose a role from the selected collaboration.");
  const existing = store.managerDelegations.request(eventIdSchema.parse("event_" + hashDelegation([workspaceId, submissionId])));
  if (existing) {
    if (existing.collaboration?.planId === planId && existing.collaboration.roleId === roleId) return existing;
    throw new ManagerCollaborationError("collaboration_scope", "This submission already records a different task.");
  }
  if (roleId === plan.coordinator.id || collaborations.attempts(planId).some((attempt) => attempt.roleId === roleId)) {
    await dependencies.refresh?.(workspaceId, planId);
    verify();
  }
  const approvals = await dependencies.activity?.();
  const basis = () => {
    collaborations.requireEnabled(workspaceId);
    const history = collaborations.attempts(planId).filter((attempt) => attempt.roleId === roleId);
    const last = history[0];
    const approval = approvals?.find(({ requestId }) => requestId === last?.requestId);
    if (!canRequestRole(store, history, approval)) {
      throw new ManagerCollaborationError("collaboration_scope", "The previous role attempt is still current or its attempt limit was reached.");
    }
    const integration = roleId === plan.coordinator.id ? currentIntegrationInputs(store, plan) : undefined;
    if (roleId === plan.coordinator.id && !integration) {
      throw new ManagerCollaborationError("collaboration_scope", "Wait for exact settled handoffs from every worker before requesting integration.");
    }
    return { planId, roleId, number: (last?.number ?? 0) + 1, shared: collaborations.entries(planId).slice(0, 6),
      ...(integration && { integration }) };
  };
  const scope = basis();
  const authorize = () => {
    if (hashDelegation(basis()) !== hashDelegation(scope)) throw new ManagerCollaborationError("collaboration_scope", "The collaboration changed. Refresh and review again.");
  };
  return createDelegation({
    kind: "create", workspaceId, submissionId, repositoryId: plan.repositoryId, checkoutId: plan.checkoutId,
    base: plan.base, objective: role.objective, acceptance: scope.integration ? plan.acceptance : [role.objective],
    ownedPaths: role.ownedPaths, dependencies: [], uncertainties: [],
  }, store, database, verify, dependencies, { plan, role, scope, authorize });
}

const inactiveApprovals = new Set(["denied", "expired", "invalidated", "refused", "uncertain"]);

export function canRetryVerification(result: ManagedWorkerResult | undefined): boolean {
  if (result?.status === "interrupted") return true;
  if (result?.status !== "review_required") return false;
  if (!result.application) return result.sourceIdentity === undefined;
  if (result.application.status === "unavailable" && result.application.stage === "post_work" &&
      result.application.cleanup === undefined && result.application.detail === missingPreparedBrowsers &&
      result.sourceIdentity !== undefined && result.application.sourceIdentity === result.sourceIdentity) return true;
  return result.application.cleanup === "closed"
    && (result.application.status === "failed" || result.application.status === "interrupted");
}

function summarize(delegation: ManagedDelegation, store: OperationalStore, database: string, workflows: ManagerWorkflow | undefined,
  activity: ApprovalActivity | undefined) {
  const { requestId, title, taskId, sessionId, base, revision } = delegation;
  const native = store.workerWorktrees.findRequest(requestId)?.record;
  const released = native?.native?.runId && store.workerWorktrees.reviewedReporting(requestId)?.runId === native.native.runId;
  const workflow = delegation.workflow;
  const currentWorkflow = workflow && workflows?.confirmAdoption(store, database, delegation.workspaceId, workflow) === true;
  const recovered = activity?.state === "uncertain" && native?.native !== undefined && native.retention !== "unverified";
  const stage = activity && inactiveApprovals.has(activity.state) && !recovered ? activity.state
    : native?.retention === "unverified" ? "unverified" : native?.native?.status ?? native?.dispatch ?? "pending_approval";
  const result = native?.result && native.native?.runId === native.result.runId && (stage === "done" || stage === "archived")
    ? native.result : undefined;
  const retryAvailable = canRetryVerification(result) && native?.retention !== "removed" && native?.retention !== "removing";
  const browserHelp = retryAvailable && result?.status === "review_required" &&
    result.application?.status === "unavailable" && result.application.detail === missingPreparedBrowsers &&
    result.detail === missingPreparedBrowsers
    ? (native?.projectReadiness?.mode === "on_demand" ? "Project setup was on demand. " : "") +
      "Prepare the locked dependencies and compatible Playwright browsers in this same checkout first. " +
      "Then choose Retry verification for this run. Retry does not install dependencies or start another worker."
    : undefined;
  const interruptedInstall = native?.projectReadiness?.status === "interrupted" && !native.projectReadiness.application &&
    native.projectReadiness.phases.some(p => p.id === "install" && p.status === "failed");
  const unverifiedPreparation = (native?.admissionFailure === "checkout" || interruptedInstall) &&
    (activity?.state !== "uncertain" || !activity.scope?.workerNotSubmitted);
  const preparationReason = native && activity?.state === "uncertain" && !unverifiedPreparation ? preparationFailureReason(native) : undefined;
  const detail = native && !unverifiedPreparation ? attemptDetail(native) : undefined;
  const approvalReason = preparationReason ?? (recovered ? "Hermes confirmed this task after the original dispatch response was lost."
    : activity && "reason" in activity ? activity.reason : undefined);
  return { requestId, title, taskId, sessionId, base, revision, branch: native?.branch ?? null, nativeId: native?.native?.taskId ?? null,
    ...(delegation.collaboration && { collaboration: {
      planId: delegation.collaboration.planId, roleId: delegation.collaboration.roleId, number: delegation.collaboration.number,
    } }),
    stage, retention: native?.retention ?? null,
    ...(detail && { attemptDetail: detail }),
    ...(released && { reportingReleased: true }),
    ...(!released && (stage === "triage" || stage === "blocked") && native?.resumeReview && native.native?.runId === native.resumeReview.runId &&
      { resumeReview: native.resumeReview }),
    ...(result && { result: {
      ...result, retryAvailable, ...(browserHelp && { detail: browserHelp }),
    } }),
    ...(approvalReason && { approvalReason }),
    ...(workflow && { workflow: { ...workflow, explicitSelectors: currentWorkflow ? workflow.explicitSelectors : [],
      context: "on_device", inference: "review_required", current: currentWorkflow === true } }),
  };
}

export function managerDelegationRoutesFromEnv(dependencies: DelegationDependencies = {}) {
  const { workers, workflows, refresh, activity, retryVerification } = dependencies;
  const { PRAXIS_OPERATOR_TOKEN_DIGEST: digest, PRAXIS_MCP_CONFIG_FILE: authorityFile } = process.env;
  if (!digest || !authorityFile) return;
  const guard = localOperatorGuard(digest);
  const authority = (clientKey?: string) => {
    const current = mcpAuthoritySchema.parse(JSON.parse(readFileSync(authorityFile, "utf8")));
    if (clientKey && (clientKey === digest || current.grants.some(({ tokenDigest }) => tokenDigest === clientKey))) {
      throw new ClientAccessError(403, "identity_required", "pairing", "Use an independent client credential.",
        "Connect through the paired client adapter.");
    }
    if (current.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new DelegationError(503, "unavailable", "The local delegation authority is unavailable.");
    }
    return resolve(current.database);
  };
  let active: { database: string; store: OperationalStore } | undefined;
  function view(store: OperationalStore, database: string, approvals: Map<string, ApprovalActivity>,
    scope?: WorkspaceId, preferredPlan?: string, taskId?: TaskId) {
    const selected = scope ? store.workspaces.requireSelected(scope) : store.workspaces.snapshot().selected;
    if (!selected) return { workspaceId: null, checkouts: [], profile: null, requests: [], availability: "workspace_required" };
    const id = selected.id;
    const checkouts = store.workspaces.repositoriesFor(id).flatMap(({ id: repositoryId, alias, checkouts }) => checkouts.map(({ id: checkoutId, path }) =>
      ({ repositoryId, checkoutId, alias, path }))).slice(0, 100);
    const savedProfile = store.managerDelegations.profile(id);
    const profile = displayProfile(savedProfile);
    const requests = (taskId ? store.managerDelegations.individualForTask(id, taskId) : store.managerDelegations.forWorkspace(id, true))
      .map((record) => summarize(record, store, database, workflows, approvals.get(record.requestId)));
    const qualified = workers && savedProfile && workers.matches(savedProfile);
    const issue = qualified ? reportingIssue(savedProfile, workers, store, id) : undefined;
    const availability = !workers ? "runtime_unavailable"
      : !qualified || issue ? "profile_required"
      : !checkouts.length ? "checkout_required" : "ready";
    const collaboration = store.managerCollaborations.preferences(id);
    const collaborations = store.managerCollaborations.plans(id, preferredPlan).map(({ inputDigest: _digest, checkoutIdentity: _identity, ...plan }) => {
      const attempts = store.managerCollaborations.attempts(plan.id);
      const roleView = (role: CollaborationRole) => {
        const history = attempts.filter(({ roleId }) => roleId === role.id);
        const last = history[0];
        const approval = last && approvals.get(last.requestId);
        const canRequest = collaboration.enabled && canRequestRole(store, history, approval) &&
          (role.id !== plan.coordinator.id || Boolean(currentIntegrationInputs(store, plan)));
        return { ...role, canRequest, attempts: history.map(({ handoff, ...attempt }) => {
          const delegation = store.managerDelegations.request(attempt.requestId);
          const current = handoff && currentHandoff(store, attempt.requestId, handoff);
          return { ...attempt, ...(delegation && { task: summarize(delegation, store, database, workflows, approvals.get(attempt.requestId)) }),
            ...(handoff && { handoff: { commit: handoff.commit, sourceIdentity: handoff.sourceIdentity, runId: handoff.runId,
              nativeTaskId: handoff.nativeTaskId, entries: handoff.entries, changedPaths: handoff.changes.map(({ path }) => path),
              current: Boolean(current) } }) };
        }) };
      };
      return { ...plan, coordinator: roleView(plan.coordinator), workers: plan.workers.map(roleView),
        entries: store.managerCollaborations.entries(plan.id) };
    });
    const reporting = issue?.reason === "reporting_reserved" ? { ...issue, nextAction:
      "Wait or choose another qualified profile. For a stopped standalone blocked worker, use review_reporting before settle_reporting." }
      : undefined;
    return { workspaceId: id, checkouts, profile, requests, availability, collaboration, collaborations, reporting,
      profileIssue: issue?.reason };
  }
  const send = (response: ServerResponse, status: number, data: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data));
  };
  function sendView(response: ServerResponse, data: Omit<ReturnType<typeof view>, "requests" | "collaborations"> & {
    requests: ReturnType<typeof summarize>[];
    collaborations?: NonNullable<ReturnType<typeof view>["collaborations"]>;
    workflows?: Awaited<ReturnType<ManagerWorkflow["availableAdoptions"]>>;
    created?: ReturnType<typeof summarize>;
    resumeRequestId?: EventId;
  }) {
    if (!data.collaborations?.length) { send(response, 200, data); return; }
    const limit = 1024 * 1024;
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const base = { ...data, collaborations: [] as NonNullable<typeof data.collaborations> };
    const compactReceipt = (receipt: ReturnType<typeof summarize>) => {
      if (!receipt.result) return receipt;
      const { summary: _summary, changedPaths, ...result } = receipt.result;
      return { ...receipt, result: { ...result, detail: changedPaths?.length
        ? result.detail + " Review the retained checkout for the complete changed paths." : result.detail } };
    };
    if (bytes(base) > limit) {
      base.requests = base.requests.map(compactReceipt);
      if (base.created) base.created = compactReceipt(base.created);
    }
    let remaining = limit - bytes(base);
    const details = [];
    for (const plan of data.collaborations) {
      const compactRole = (role: typeof plan.coordinator) => ({ ...role, attempts: role.attempts.map(({ task, handoff, ...attempt }) => {
        const core = { ...attempt, ...(task && { task: compactReceipt(task) }) };
        if (!handoff) return core;
        const recent = handoff.entries.slice(0, 4);
        const paths = handoff.changedPaths.slice(0, 8);
        const limited = recent.length < handoff.entries.length || paths.length < handoff.changedPaths.length;
        const detail = limited ? [attempt.detail,
          `Showing ${paths.length} of ${handoff.changedPaths.length} paths and ${recent.length} of ${handoff.entries.length} entries. Full handoff remains in local records.`,
        ].filter(Boolean).join(" ") : attempt.detail;
        return { ...core, detail, handoff: { ...handoff, entries: recent, changedPaths: paths } };
      }) });
      const compact = { ...plan, entries: plan.entries.slice(0, 4),
        coordinator: compactRole(plan.coordinator), workers: plan.workers.map(compactRole) };
      const size = bytes(compact) + 1;
      if (size <= remaining) {
        details.push({ index: base.collaborations.length, plan, size });
        base.collaborations.push(compact);
        remaining -= size;
      }
    }
    for (const { plan, index, size } of details) {
      const more = bytes(plan) + 1 - size;
      if (more <= remaining) {
        base.collaborations[index] = plan;
        remaining -= more;
      }
    }
    send(response, 200, base);
  }
  return {
    close: () => active?.store.close(),
    async serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      if (request.url === "/api/mcp/client" || request.url === "/api/mcp/clients") {
        const owner = request.url === "/api/mcp/clients";
        const refusal = owner && guard(request);
        if (refusal) { send(response, refusal.status, { error: refusal.error }); return true; }
        if (request.method !== "POST") { send(response, 405, { error: "Use a client POST request." }); return true; }
        try {
          const database = authority();
          if (active && active.database !== database) throw new Error("Authority changed.");
          const { store } = active ??= { database, store: new OperationalStore(database) };
          const result = await clientAccess(request, {
            store, dependencies, check: key => { if (authority(key) !== database) throw new Error("Authority changed."); },
            submit: async (value, client, verify) => {
              const parsed = create.safeParse(value);
              if (!parsed.success) throw new ClientAccessError(400, "invalid_input", "preflight",
                "The task scope is invalid.", invalidDelegationInput(value));
              if (parsed.data.workflow) throw new ClientAccessError(400, "invalid_input", "preflight",
                "A paired request cannot select a provider workflow.", "Remove workflow and submit the approved task scope.");
              const { objective, base, ownedPaths, acceptance, dependencies: prerequisites, uncertainties } = parsed.data;
              requireVisibleScope([objective, base, ...ownedPaths, ...acceptance, ...prerequisites, ...uncertainties]);
              return createDelegation(parsed.data, store, database, verify, dependencies, undefined, undefined, undefined, client);
            },
          }, owner);
          send(response, 200, result);
        } catch (error) {
          const failure = error instanceof ClientAccessError ? error :
            error instanceof DelegationError ? new ClientAccessError(error.status, error.code, "preflight", error.message,
              "Review worker capabilities and the exact task scope before requesting work.") :
            error instanceof ApprovalError && error.code === "invalid_input" ?
              new ClientAccessError(400, "invalid_input", "validation", "The client request is invalid.", "Send a bounded JSON request.") :
              new ClientAccessError(503, "unavailable", "connection", "Praxis could not verify the current source.",
                "Reconnect and inspect the original request before trying again.");
          send(response, failure.status, { availability: "unavailable", stage: failure.stage, code: failure.code,
            reason: failure.message, error: failure.message, nextAction: failure.nextAction });
        }
        return true;
      }
      if (request.url !== "/api/manager/delegation") return false;
      const denied = guard(request);
      if (denied) { send(response, denied.status, { code: "operator_required", error: denied.error }); return true; }
      try {
        if (request.method !== "POST") throw new DelegationError(405, "method_denied", "Use the local Manager delegation interface.");
        const body = await readOperatorJson(request, 65_536);
        const parsed = input.safeParse(body);
        if (!parsed.success) throw new DelegationError(400, "invalid_input", invalidDelegationInput(body));
        const database = authority();
        if (active && active.database !== database) throw new DelegationError(409, "scope_changed", "The local authority changed. Reopen Praxis.");
        const { store } = active ??= { database, store: new OperationalStore(database) };
        const data = parsed.data;
        const verify = () => { if (authority() !== database) throw new DelegationError(409, "scope_changed", "The local authority changed."); };
        if (data.kind === "questions" || data.kind === "request_answer") {
          if (!dependencies.questions) throw new DelegationError(503, "unavailable",
            "The live worker question reader is unavailable. Reconnect the workspace worker owner.");
          const result = await dependencies.questions(data, verify);
          verify();
          store.workspaces.requireSelected(data.workspaceId);
          if (!result) throw new DelegationError(409, "scope_changed",
            "Refresh the exact running worker and its question page. Answers require an eligible live worker.");
          send(response, 200, result);
          return true;
        }
        if (data.kind === "request_stop") {
          if (!dependencies.operatorStop) throw new DelegationError(503, "unavailable",
            "The local worker owner is unavailable. Reconnect and check Activity before requesting a stop.");
          const review = await dependencies.operatorStop(data, verify);
          verify();
          store.workspaces.requireSelected(data.workspaceId);
          if (!review) throw new DelegationError(409, "scope_changed",
            "Check the selected workspace and exact active standalone run. For an adopted ticket use Kanban. Check Activity for an existing review.");
          send(response, 200, review);
          return true;
        }
        if (data.kind === "review_reporting" || data.kind === "settle_reporting") {
          const managed = store.managerDelegations.request(data.requestId);
          const board = dependencies.reportingBoard;
          if (!board || !managed || managed.workspaceId !== data.workspaceId)
            throw new DelegationError(409, "scope_changed", "Check the selected workspace and blocked worker.");
          const result = reviewReporting(store, board, workers, managed, verify,
            data.kind === "settle_reporting" ? data : undefined);
          if (!result) throw new DelegationError(409, "scope_changed",
            "A matching standalone blocked worker with confirmed exit and a current reporting reservation is required. Refresh workers.");
          send(response, 200, result);
          return true;
        }
        if (data.kind === "telemetry") {
          const { requestId, workspaceId, after, limit, runId } = data;
          const managed = store.managerDelegations.request(requestId);
          if (managed?.workspaceId !== workspaceId || store.workspaces.snapshot().selected?.id !== workspaceId)
            throw new DelegationError(409, "scope_changed", "Worker not in the selected workspace.");
          const entry = (await activity?.())?.find(item => item.requestId === requestId);
          verify();
          store.workspaces.requireSelected(workspaceId);
          const current = summarize(managed, store, database, workflows, entry);
          const trace = dependencies.telemetry?.(managed, after, limit, runId);
          const result = current.result;
          const record = store.workerWorktrees.findRequest(requestId)?.record;
          const preparation = record?.projectReadiness;
          const exact = record?.native ? record.native.runId === trace?.runId && record.native.runId !== undefined : !runId && !trace?.runId;
          send(response, 200, { workspaceId, requestId, taskId: managed.taskId,
            ...store.workerWorktrees.transitions(workspaceId, requestId),
            stage: trace?.nativeStage ?? current.stage, preparation: preparation?.status, application: preparation?.application?.status,
            ...(exact && current.attemptDetail && { attemptDetail: current.attemptDetail }),
            ...(result && result.runId === trace?.runId && { verification: result.status,
              attempt: result.attempt, changedPaths: result.changedPaths?.slice(0, 100) }),
            ...(trace ?? { status: "unavailable", events: [], more: false }) });
          return true;
        }
        if (data.kind === "select_profile") {
          store.workspaces.requireSelected(data.workspaceId);
          const profile = data.profile ? await workers?.qualify(data.profile) : undefined;
          if (data.profile && !profile) {
            throw new DelegationError(409, "profile_required", "Choose a separate file-capable Hermes 0.23.5 profile on the managed dispatcher.");
          }
          verify();
          if ((data.expectedIdentity && profile?.identity !== data.expectedIdentity) || (profile && !workers?.matches(profile))) {
            throw new DelegationError(409, "scope_changed", "The native worker profile changed. Verify it again.");
          }
          if (dependencies.changingActiveProfile?.(data.workspaceId, profile?.identity)) {
            throw new DelegationError(409, "profile_in_use",
              "The current profile is preparing an approved worker. Retry after dispatch or a confirmed failure in Activity.");
          }
          store.selectPreparedWorker(data.workspaceId, profile, data.preserveExisting);
        }
        if (data.kind === "retry_verification") {
          if (!retryVerification) throw new DelegationError(503, "unavailable", "The local prepared worker is unavailable.");
          await retryVerification(data.requestId, data.workspaceId, data.runId);
        }
        let resumeRequestId: EventId | undefined;
        if (data.kind === "request_resume") {
          if (!dependencies.requestResume) throw new DelegationError(503, "unavailable", "The local recovery owner is unavailable.");
          resumeRequestId = await dependencies.requestResume(data, verify);
        }
        if (data.kind === "select_collaboration") {
          verify();
          store.saveCollaborationPreferences(data.workspaceId, data);
        }
        const planned = data.kind === "create_collaboration" ? await planCollaboration(data, store, verify) : undefined;
        if (data.kind === "record_collaboration_entry") {
          verify();
          store.recordCollaborationEntry(data.workspaceId, data.planId, {
            kind: data.entryKind, text: data.text, recordedAt: new Date().toISOString(),
          });
        }
        const created = data.kind === "create" ? await createDelegation(data, store, database, verify, dependencies)
          : data.kind === "request_collaboration_attempt" ? await createCollaborationAttempt(data, store, database, verify, dependencies) : undefined;
        verify();
        const profileOnly = data.kind === "read_profile" || data.kind === "select_profile" || data.kind === "select_collaboration";
        const workspaceId = data.workspaceId ?? store.workspaces.snapshot().selected?.id;
        if (data.kind === "list" && workspaceId && refresh) {
          store.workspaces.requireSelected(workspaceId);
          await refresh(workspaceId);
          verify();
        }
        const choices = !profileOnly && workspaceId
          ? await workflows?.availableAdoptions(store, database, workspaceId).catch(() => []) : undefined;
        const entries = !profileOnly && workspaceId ? await activity?.() : undefined;
        const approvals = new Map(entries?.map((item) => [item.requestId, item]));
        verify();
        const preferredPlan = planned?.id ?? ("planId" in data ? data.planId : undefined);
        const current = view(store, database, approvals, workspaceId, preferredPlan, data.kind === "list" ? data.taskId : undefined);
        sendView(response, { ...current, ...(profileOnly && { checkouts: [], requests: [], collaborations: [] }),
          ...(choices?.length && { workflows: choices }),
          ...(resumeRequestId && { resumeRequestId }),
          ...(created && { created: summarize(created, store, database, workflows, approvals.get(created.requestId)) }) });
      } catch (error) {
        if (error instanceof DelegationError) send(response, error.status, { code: error.code, error: error.message });
        else if (error instanceof ManagerCollaborationError) send(response, 409, { code: error.code, error: error.message });
        else if (error instanceof ApprovalError) send(response, error.code === "invalidated" ? 409 : 400, { code: error.code, error: error.message });
        else if (error instanceof WorkspaceRegistryError || (error instanceof OperationalStoreError && error.code === "identity_conflict")) {
          send(response, 409, { code: "scope_changed", error: error.message });
        } else send(response, 503, { code: "unavailable", error: "The local Manager delegation is unavailable. Refresh and retry." });
      }
      return true;
    },
  };
}
