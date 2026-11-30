import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import type { ApprovalActivity } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { actionSchema, contractVersion, eventIdSchema, eventSchema, sessionIdSchema, taskIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { Session, Task, WorkspaceId } from "@praxis/contracts";
import { mcpAuthoritySchema } from "@praxis/mcp";
import { OperationalStore, OperationalStoreError, WorkspaceRegistryError } from "@praxis/state";
import type { ManagedDelegation, ManagedWorkerResult, ManagedWorkflowAdoption, PreparedWorkerProfile } from "@praxis/state";
import { z } from "zod";
import { resolveWorkerBase, workerInstructions } from "./worker-worktree-git.js";
import type { ManagerWorkflow } from "./manager-workflow.js";
import { readManagerInitSettings } from "./manager-onboarding.js";
import { settingsPath } from "@praxis/settings";
import { workerKnowledgeFacts } from "./project-knowledge.js";

export const localDelegationActor = "principal_praxis_local_delegation";
export type WorkerProfileAuthority = {
  qualify(name: string): Promise<PreparedWorkerProfile | undefined>;
  matches(profile: PreparedWorkerProfile): boolean;
};
type DelegationDependencies = {
  workers?: WorkerProfileAuthority;
  workflows?: ManagerWorkflow;
  refresh?(workspaceId: WorkspaceId): Promise<void>;
  activity?(): Promise<ApprovalActivity[]>;
  retryVerification?(requestId: ManagedDelegation["requestId"], workspaceId: WorkspaceId, runId: string): Promise<void>;
};
export const hashDelegation = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const profileName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64);
const reference = z.string().regex(/^(?:refs\/(?:heads|tags|remotes)\/[A-Za-z0-9._/-]+|[a-f0-9]{40}|[a-f0-9]{64})$/).max(256);
const repositoryId = z.string().regex(/^repository_[a-f0-9-]{36}$/);
const checkoutId = z.string().regex(/^checkout_[a-f0-9-]{36}$/);
const line = (limit: number) => z.string().trim().min(1).max(limit).refine((value) => !/\p{Cc}|\p{Cf}/u.test(value));
const path = z.string().max(250).regex(/^[^\u0000-\u001f:\\/]+(?:\/[^\u0000-\u001f:\\/]+)*$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const create = z.strictObject({
  kind: z.literal("create"), workspaceId: workspaceIdSchema, submissionId: z.uuid(), repositoryId, checkoutId,
  base: reference, objective: line(450), acceptance: z.array(line(420)).min(1).max(12),
  ownedPaths: z.array(path).min(1).max(24), dependencies: z.array(line(270)).max(8), uncertainties: z.array(line(270)).max(8),
  workflow: z.strictObject({ findingKey: z.string().regex(/^workflow-[a-f0-9]{55}$/), revision: z.int().positive().max(0xffff_ffff),
    skillDigest: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
}).refine(({ ownedPaths }) => new Set(ownedPaths).size === ownedPaths.length);
const input = z.union([
  z.strictObject({ kind: z.literal("list"), workspaceId: workspaceIdSchema.optional() }),
  z.strictObject({ kind: z.literal("read_profile"), workspaceId: workspaceIdSchema }),
  z.strictObject({ kind: z.literal("select_profile"), workspaceId: workspaceIdSchema, profile: profileName.nullable() }),
  z.strictObject({ kind: z.literal("retry_verification"), workspaceId: workspaceIdSchema, requestId: eventIdSchema,
    runId: z.string().regex(/^[1-9][0-9]{0,15}$/) }),
  create,
]);

class DelegationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function exactCheckout(store: OperationalStore, scope: { workspaceId: WorkspaceId; repositoryId: string; checkoutId: string }) {
  const current = store.workspaces.registeredCheckout(scope.workspaceId, scope.repositoryId, scope.checkoutId);
  if (!current?.repositoryAnchor || !current.checkoutAnchor) {
    throw new DelegationError(409, "scope_changed", "Choose a physically verified registered checkout.");
  }
  return { ...current, repositoryAnchor: current.repositoryAnchor, checkoutAnchor: current.checkoutAnchor };
}

function displayProfile(profile: PreparedWorkerProfile | undefined) {
  return profile ? { name: profile.name, provider: profile.provider, model: profile.model } : null;
}

function listLines(label: string, values: string[]) {
  return [label, ...values.map((value, number) => `${number + 1}. ${value}`)].join("\n");
}

async function createDelegation(request: z.infer<typeof create>, store: OperationalStore, database: string,
  verify: () => void, { workers, workflows }: DelegationDependencies) {
  const { workspaceId, repositoryId: repo, checkoutId: checkout, objective, base, submissionId } = request;
  store.workspaces.requireSelected(workspaceId);
  const key = hashDelegation([workspaceId, submissionId]);
  const requestId = eventIdSchema.parse(`event_${key}`);
  const inputDigest = hashDelegation(request);
  const previous = store.managerDelegations.request(requestId);
  if (previous) {
    if (previous.inputDigest !== inputDigest) throw new DelegationError(409, "scope_changed", "This submission already records a different task.");
    return previous;
  }
  const profile = store.managerDelegations.profile(workspaceId);
  if (!profile || !workers || (await workers.qualify(profile.name))?.identity !== profile.identity) {
    throw new DelegationError(409, "profile_required", "Select a currently qualified native worker profile in Settings.");
  }
  const identity = exactCheckout(store, request);
  const revision = await resolveWorkerBase(identity, base).catch(() => {
    throw new DelegationError(409, "scope_changed", "The selected local Git ref could not be resolved in the registered checkout.");
  });
  const instructions = await workerInstructions(identity, revision, request.ownedPaths);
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
  const taskId = taskIdSchema.parse(`task_${key}`);
  const sessionId = sessionIdSchema.parse(`session_${key}`);
  const brief = [
    "Objective", objective,
    listLines("Explicit acceptance criteria", request.acceptance),
    `Repository ${identity.alias} · Approved ref ${base} · Commit ${revision}`,
    `Prepared session ${sessionId} · Worker profile ${profile.name} · Model ${profile.model}`,
    listLines("Allowed repository-relative paths", request.ownedPaths),
    listLines("Interfaces and dependencies", request.dependencies.length ? request.dependencies : ["Inspect the declared interfaces and locked dependencies in the approved checkout."]),
    ...(instructions.sources.length ? ["Scoped repository instructions", ...instructions.sources.map(({ path, text }) => `${path} @ ${revision}\n${text}`)]
      : ["No bounded scoped repository instructions were available at the approved revision."]),
    ...(facts.length ? ["Current repository facts", ...facts.map((fact) => `${fact.summary} [${fact.path} @ ${fact.revision}]`)] : []),
    listLines("Known uncertainties", [...request.uncertainties,
      ...(instructions.omitted ? ["Additional repository instructions need review from the approved checkout."] : []),
      ...(workflow ? ["A provider workflow was selected for local review. Use the operator-entered criteria above."] : [])]),
    "Verification and completion",
    "Report the observed result for every acceptance criterion, changed paths, commands and evidence. Use the verification URL supplied by the owned application runner. Call the native Kanban completion tool when work and evidence are ready for review.",
  ].join("\n\n");
  if (await resolveWorkerBase(identity, base) !== revision || !workers.matches(profile)) {
    throw new DelegationError(409, "scope_changed", "The worker profile or approved Git revision changed. Review the task again.");
  }
  const task: Task = { schemaVersion: contractVersion, id: taskId, title: objective };
  const session: Session = { schemaVersion: contractVersion, id: sessionId, taskId };
  const target = { kind: "task" as const, id: taskId };
  const event = eventSchema.parse({
    schemaVersion: contractVersion, id: requestId, occurredAt: new Date().toISOString(), subject: target, kind: "action.requested",
    details: { type: "action_request", actorId: localDelegationActor,
      action: actionSchema.parse({ schemaVersion: contractVersion, id: `action_${key}`, kind: "task.delegate", target }) },
  });
  verify();
  return store.recordManagerDelegation({
    workspaceId, taskId, sessionId, requestId, inputDigest, title: objective, repositoryId: repo, checkoutId: checkout, base,
    revision, checkoutIdentity: hashDelegation(identity), ownedPaths: request.ownedPaths, profile, brief,
    ...(workflow && { workflow }), ...(knowledgeDigest && { knowledgeDigest }),
  }, task, session, event, () => {
    verify();
    if (!workers.matches(profile) || (knowledgeDigest && hashDelegation(currentFacts()) !== knowledgeDigest)
      || (workflow && !workflows?.confirmAdoption(store, database, workspaceId, workflow, true))) {
      throw new OperationalStoreError("identity_conflict", "The selected worker profile or workflow changed. Review the current scope.");
    }
  });
}

const inactiveApprovals = new Set(["denied", "expired", "invalidated", "refused", "uncertain"]);

export function canRetryVerification(result: ManagedWorkerResult | undefined): boolean {
  if (result?.status === "interrupted") return true;
  return result?.status === "review_required" && result.application?.cleanup === "closed"
    && (result.application.status === "failed" || result.application.status === "interrupted");
}

function summarize(delegation: ManagedDelegation, store: OperationalStore, database: string, workflows: ManagerWorkflow | undefined,
  activity: ApprovalActivity | undefined) {
  const { requestId, title, taskId, sessionId, base, revision } = delegation;
  const native = store.workerWorktrees.findRequest(requestId)?.record;
  const workflow = delegation.workflow;
  const currentWorkflow = workflow && workflows?.confirmAdoption(store, database, delegation.workspaceId, workflow) === true;
  const recovered = activity?.state === "uncertain" && native?.native !== undefined && native.retention !== "unverified";
  const stage = activity && inactiveApprovals.has(activity.state) && !recovered ? activity.state
    : native?.retention === "unverified" ? "unverified" : native?.native?.status ?? native?.dispatch ?? "pending_approval";
  const result = native?.result && native.native?.runId === native.result.runId && (stage === "done" || stage === "archived")
    ? native.result : undefined;
  const approvalReason = recovered ? "Hermes confirmed this task after the original dispatch response was lost."
    : activity && "reason" in activity ? activity.reason : undefined;
  return { requestId, title, taskId, sessionId, base, revision, branch: native?.branch ?? null, nativeId: native?.native?.taskId ?? null,
    stage, retention: native?.retention ?? null, ...(result && { result: {
      ...result, retryAvailable: canRetryVerification(result) && native?.retention !== "removed" && native?.retention !== "removing",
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
  const authority = () => {
    const current = mcpAuthoritySchema.parse(JSON.parse(readFileSync(authorityFile, "utf8")));
    if (current.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new DelegationError(503, "unavailable", "The local delegation authority is unavailable.");
    }
    return resolve(current.database);
  };
  let active: { database: string; store: OperationalStore } | undefined;
  function view(store: OperationalStore, database: string, approvals: Map<string, ApprovalActivity>, scope?: WorkspaceId) {
    const selected = scope ? store.workspaces.requireSelected(scope) : store.workspaces.snapshot().selected;
    if (!selected) return { workspaceId: null, checkouts: [], profile: null, requests: [], availability: "workspace_required" };
    const id = selected.id;
    const checkouts = store.workspaces.repositoriesFor(id).flatMap(({ id: repositoryId, alias, checkouts }) => checkouts.map(({ id: checkoutId, path }) =>
      ({ repositoryId, checkoutId, alias, path }))).slice(0, 100);
    const savedProfile = store.managerDelegations.profile(id);
    const profile = displayProfile(savedProfile);
    const requests = store.managerDelegations.forWorkspace(id)
      .map((record) => summarize(record, store, database, workflows, approvals.get(record.requestId)));
    const availability = !workers ? "runtime_unavailable" : !savedProfile || !workers.matches(savedProfile) ? "profile_required"
      : !checkouts.length ? "checkout_required" : "ready";
    return { workspaceId: id, checkouts, profile, requests, availability };
  }
  const send = (response: ServerResponse, status: number, data: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data));
  };
  return {
    close: () => active?.store.close(),
    async serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      if (request.url !== "/api/manager/delegation") return false;
      const denied = guard(request);
      if (denied) { send(response, denied.status, { code: "operator_required", error: denied.error }); return true; }
      try {
        if (request.method !== "POST") throw new DelegationError(405, "method_denied", "Use the local Manager delegation interface.");
        const parsed = input.safeParse(await readOperatorJson(request, 18_000));
        if (!parsed.success) throw new DelegationError(400, "invalid_input", "Choose a workspace, checkout, exact Git ref, and explicit task scope.");
        const database = authority();
        if (active && active.database !== database) throw new DelegationError(409, "scope_changed", "The local authority changed. Reopen Praxis.");
        const { store } = active ??= { database, store: new OperationalStore(database) };
        const data = parsed.data;
        const verify = () => { if (authority() !== database) throw new DelegationError(409, "scope_changed", "The local authority changed."); };
        if (data.kind === "select_profile") {
          store.workspaces.requireSelected(data.workspaceId);
          const profile = data.profile ? await workers?.qualify(data.profile) : undefined;
          if (data.profile && !profile) {
            throw new DelegationError(409, "profile_required", "Choose a separate file-capable Hermes 0.23.5 profile on the managed dispatcher.");
          }
          verify();
          if (profile && !workers?.matches(profile)) throw new DelegationError(409, "scope_changed", "The native worker profile changed. Verify it again.");
          store.selectPreparedWorker(data.workspaceId, profile);
        }
        if (data.kind === "retry_verification") {
          if (!retryVerification) throw new DelegationError(503, "unavailable", "The local prepared worker is unavailable.");
          await retryVerification(data.requestId, data.workspaceId, data.runId);
        }
        const created = data.kind === "create" ?
          await createDelegation(data, store, database, verify, dependencies) : undefined;
        verify();
        const profileOnly = data.kind === "read_profile" || data.kind === "select_profile";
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
        const current = view(store, database, approvals, workspaceId);
        send(response, 200, { ...current, ...(profileOnly && { checkouts: [], requests: [] }),
          ...(choices?.length && { workflows: choices }),
          ...(created && { created: summarize(created, store, database, workflows, approvals.get(created.requestId)) }) });
      } catch (error) {
        if (error instanceof DelegationError) send(response, error.status, { code: error.code, error: error.message });
        else if (error instanceof ApprovalError) send(response, error.code === "invalidated" ? 409 : 400, { code: error.code, error: error.message });
        else if (error instanceof WorkspaceRegistryError || (error instanceof OperationalStoreError && error.code === "identity_conflict")) {
          send(response, 409, { code: "scope_changed", error: error.message });
        } else send(response, 503, { code: "unavailable", error: "The local Manager delegation is unavailable. Refresh and retry." });
      }
      return true;
    },
  };
}
