import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { ApprovalError } from "@praxis/approvals";
import type { ApprovalActivity, TaskDelegation } from "@praxis/approvals";
import { contractVersion, eventIdSchema, eventSchema, sessionIdSchema, taskIdSchema, usageSchema, workspaceIdSchema } from "@praxis/contracts";
import type { CompletionAttempt, RuntimeSessionSnapshot, SessionId, TaskId } from "@praxis/contracts";
import { HermesKanban, KanbanError, ticketIntakeBody } from "@praxis/kanban";
import type { KanbanTask, ReviewedWorkerRuntime } from "@praxis/kanban";
import type { TicketExecutionRequest } from "@praxis/kanban/http";
import { attemptDetail, verifiedPreDispatchFailure, settledBlock, startupFailureDetail, mcpAuthoritySchema } from "@praxis/mcp";
import type { RequestPreparedWorkerReview } from "@praxis/mcp";
import { observeWorkerScope, ReportingAdmissionError } from "./worker/scope.js";
import { preparedView } from "./worker/overview.js";
import { attemptObservation, type AttemptObservation, type AttemptPreference } from "./worker/overview-attempts.js";
import { rejectRedirects } from "./git-layout.js";
import { parseSettings, readSettings, settingsPath, type ProjectPreparationMode, type Settings } from "@praxis/settings";
import { ManagerCollaborationError, OperationalStore, workerDispatchScope as scope, WorkspaceRegistryError } from "@praxis/state";
import type { CollaborationAttemptScope, CollaborationEntry, CollaborationHandoff, HeldJiraAdmission, ManagedDelegation, WorkerArchiveRequest } from "@praxis/state";
import { z } from "zod";
import { confirmedTaskApproval, delegationRequest, taskActionRequest, taskApprovalStatus } from "./task-approval.js";
import type { DelegationRequest } from "./models/task-approval.model.js";
import { canRetryVerification, localDelegationActor } from "./manager/delegation.js";
import type { HeldTicketSelection } from "./manager/delegation.js";
import type { HeldTicketReview, WorkerProfileAuthority } from "./manager/models/delegation.model.js";
import type { HeldJiraImportProof, VerifyHeldJiraImport } from "./jira/models/mcp-import.model.js";
import type { ManagerWorkflow } from "./manager/workflow.js";
import { ManagerResumeService, proposedBlockingAnswer, matchesResumeProfile, originalResumeCard, repeatedBlockingQuestion,
  unansweredBlockingQuestion, type BeginResume } from "./manager/resume.js";
import { WorkerStopReview } from "./worker/stop-review.js";
import { WorkerMessageReview } from "./worker/message-review.js";
import { managerReviewFence } from "./worker/review-scope.js";
import { WorkerQuestions } from "./worker/questions.js";
import type { ProveSharedManagerReview } from "./worker/models/review-scope.model.js";
import { workerKnowledgeFacts } from "./project-knowledge.js";
import { prepareProject, stoppedReadiness } from "./project-preparation/index.js";
import { priorNpmRevisions } from "./project-preparation/npm-downloads.js";
import { workerBrowserDirectory } from "./project-preparation/browser.js";
import { SettledWorktreeRetention } from "./worktree-retention.js";
import { applicationBudget, verifyWorkerApplication } from "./worker-application/index.js";
import { readOwnedPreview } from "./worker-application/preview.js";
import { readAuthoritativeDailyPlan, requireDailyPlanBinding, requireDailyPlanScope } from "./daily-plan/dispatch.js";
import type { DailyDispatchDraft } from "./daily-plan/models/dispatch.model.js";
import {
  collaborationWorkerChanges, inspectWorktreeRetention, prepareWorkerWorktree, qualifyWorkerMerge, WorkerCheckoutError,
  resolveWorkerBase, UntrackedWorkerFilesError, verifyWorkerPreparation, workerApplicationGitState, workerApplicationSource, workerChangedPaths, workerRootFor,
} from "./worker/worktree-git.js";
import type {
  Request,
  Allocation,
  Stored,
  NativeEvidence,
  HeldJiraBinding,
  ReadHeldJiraAdmission,
  InteractivePreview,
} from "./models/hermes-worktrees.model.js";
export type { ReadHeldJiraAdmission } from "./models/hermes-worktrees.model.js";

const checkoutId = z.string().regex(/^checkout_[a-f0-9-]{36}$/);
const repositoryId = z.string().regex(/^repository_[a-f0-9-]{36}$/);
const portablePath = z.string().max(250).regex(/^[^\u0000-\u001f:\\/]+(?:\/[^\u0000-\u001f:\\/]+)*$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const enrollmentSchema = z.strictObject({
  taskId: taskIdSchema, sessionId: sessionIdSchema, workspaceId: workspaceIdSchema, repositoryId, checkoutId,
  base: z.string().min(1).max(256), assignee: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  brief: z.string().trim().min(1).max(12_000), ownedPaths: z.array(portablePath).min(1).max(32),
});
const configSchema = z.strictObject({ schemaVersion: z.literal(1), assignments: z.array(enrollmentSchema).max(64) })
  .refine(({ assignments }) => new Set(assignments.map(({ taskId }) => taskId)).size === assignments.length);
type Enrollment = z.infer<typeof enrollmentSchema>;
type Grants = z.infer<typeof mcpAuthoritySchema>["grants"];

class HeldJiraRefusal extends ApprovalError {
  constructor(reason: string) { super("invalidated", reason); }
}

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type PendingMeasurement = {
  item: Stored; id: string; attempt: CompletionAttempt & { endedAt: string }; last: number;
};
const workerUsageId = (record: Allocation, run: { runId: string; startedAt: string; endedAt?: string }) =>
  "usage_kanban_" + fingerprint([record.board, record.native?.taskId, record.sessionId, run.runId, run.startedAt, run.endedAt]);
class ScopeChanged extends ApprovalError {}
class PlanRefusal extends ScopeChanged {
  constructor(message: string) { super("invalidated", message); }
}

// Revalidation never forwards a subprocess error or a local path to Activity.
const planRecovery = {
  "repository revision": "Check the Git reference in the selected checkout",
  "worktree folder": "Check access to the workspace folder",
  "worker profile": "Check the selected worker in Manager",
  "board support for prepared workers": "Check the Hermes installation and Kanban access",
} as const;
const planUnavailable = (source: keyof typeof planRecovery) =>
  new PlanRefusal(`Praxis could not verify the ${source}. ${planRecovery[source]} before making a new request.`);

async function planCheck<T>(source: keyof typeof planRecovery, read: () => Promise<T>) {
  try { return await read(); }
  catch { throw planUnavailable(source); }
}
const invalidated = () => new ScopeChanged("invalidated", "The approved Hermes worktree scope changed. A new request is required.");
export function preparationFailure(readiness: NonNullable<Allocation["projectReadiness"]>): Error {
  const detail = startupFailureDetail(readiness);
  if (detail) return new ApprovalError("invalidated", detail + " Start a newly authorized worker session for a fresh checkout.");
  return new Error("The declared project preparation failed.");
}
function refuseChangedPlan(error: unknown): never {
  throw error instanceof HeldJiraRefusal || error instanceof PlanRefusal ? error : invalidated();
}
const uncertain = () => new Error("The transferred Hermes task could not be verified. See Overview for its retained worktree.");
const archiveActor = "principal_praxis_local_archive";
const retentionExplanation: Record<Allocation["retention"], string> = {
  active: "The workspace is reserved for its prepared worker.",
  review: "Praxis retained the checkout for operator review.",
  unpublished: "Praxis retained unpublished changes.",
  modified: "Praxis retained checkout changes.",
  unverified: "Praxis retained the checkout because ownership or safety checks are incomplete.",
  removing: "Hermes released the checkout and Praxis is applying the cleanup checks.",
  removed: "Hermes released the clean checkout. It had no unpublished work, so Praxis removed it and kept its verification history.",
};

async function supportsWorkspaceChecks(record: Allocation): Promise<boolean> {
  if (process.platform !== "win32" || !/^[A-Z]:\\/i.test(record.path)) return false;
  try {
    await rejectRedirects(join(record.source.workspaceRoot, "praxis", "artifacts"));
    await rejectRedirects(join(record.path, "scripts"));
    const manifest = join(record.path, "package.json");
    const info = await lstat(manifest);
    return info.isFile() && info.size < 64_000 && JSON.parse(await readFile(manifest, "utf8")).name === "praxis" &&
      (await lstat(join(record.path, "scripts", "praxis-worker-checks.mjs"))).isFile();
  } catch { return false; }
}

function mayBeAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function currentVerification(record: Allocation, native = record.native) {
  return record.retention !== "unverified" && record.dispatch === "settled" &&
    (native?.status === "done" || native?.status === "archived") && record.result?.runId === native.runId
    ? record.result : undefined;
}

function snapshot(record: Allocation, evidence?: NativeEvidence): RuntimeSessionSnapshot {
  const status = record.retention === "unverified" && record.dispatch !== "settled"
    ? undefined : evidence?.status ?? record.native?.status;
  const native = evidence ?? record.native;
  const result = currentVerification(record, native);
  return {
    schemaVersion: contractVersion, taskId: record.taskId, sessionId: record.sessionId,
    status: status === "running" ? "running" : status === "ready" || status === "todo" ? "queued"
      : record.preparedBrief && status === "done" && !result ? "unknown"
      : status === "review" || status === "blocked" ? "waiting_for_approval"
      : native?.outcome === "completed" ? "completed" : native?.outcome === "failed" ? "failed" : "unknown",
    output: result?.summary ? { availability: "available", text: result.summary, truncated: result.summary.length >= 3_000 }
      : { availability: "unavailable", reason: "Open the native Hermes Kanban card for its output." },
  };
}

function overviewSnapshot(record: Allocation, live: NativeEvidence): RuntimeSessionSnapshot {
  const view = snapshot(record, live);
  if (record.dispatch === "unsubmitted" && !record.native && !record.adoption) {
    return { ...view, status: "unknown", output: { availability: "unavailable",
      reason: attemptDetail(record) ?? "The approved worker has not been submitted to Hermes." } };
  }
  if (!live || live.taskId !== record.native?.taskId) {
    if (!record.native || record.retention === "removed") return view;
    const lastBlock = record.native.blocked && record.retention === "unverified" ? attemptDetail(record) : undefined;
    return { ...view, status: "unknown", output: { availability: "unavailable",
      reason: lastBlock ?? "The current native state is unavailable. Reconnect to Hermes and refresh this attempt." } };
  }
  if (live.status === "blocked" || live.status === "triage") {
    const detail = attemptDetail(record) ?? "The worker is blocked. Refresh this attempt before deciding.";
    return { ...view, status: "blocked", output: record.native.blocked?.reason
      ? { availability: "available", text: detail, truncated: record.native.blocked.reason.length >= 320 }
      : { availability: "unavailable", reason: detail } };
  }
  if ((live.status === "done" || live.status === "archived") && !live.workerSettled) {
    return { ...view, status: "unknown", output: { availability: "unavailable",
      reason: "Praxis cannot confirm worker exit. Wait and check this run again. Do not repeat the job." } };
  }
  return view;
}

export class HermesWorktreeService implements TaskDelegation {
  private readonly store: OperationalStore;
  private readonly lifecycle: OperationalStore["workerWorktrees"];
  private readonly resumes: ManagerResumeService;
  private readonly stops: WorkerStopReview;
  private readonly messages: WorkerMessageReview;
  readonly questions: WorkerQuestions;
  private readonly retention: SettledWorktreeRetention;
  private scanning?: ReturnType<HermesWorktreeService["observe"]>;
  private readonly verifying = new Map<string, Promise<void>>();
  private readonly admitting = new Set<{ workspaceId: string; identity: string }>();
  private readonly previews = new Map<string, InteractivePreview>();
  private closing = false;

  constructor(private readonly file: string | undefined, private readonly authorityFile: string, private readonly database: string,
    private readonly operatorDigest: string, private readonly board: HermesKanban, private readonly workers?: WorkerProfileAuthority,
    private readonly workflows?: ManagerWorkflow, private readonly jiraAdmission?: ReadHeldJiraAdmission, proveShared?: ProveSharedManagerReview,
    private readonly proveHeldJiraImport?: VerifyHeldJiraImport) {
    this.store = new OperationalStore(database);
    this.lifecycle = this.store.workerWorktrees;
    this.retention = new SettledWorktreeRetention(this.store, database, board);
    this.resumes = new ManagerResumeService(this.store, database, board,
      () => { this.readGrants(readFileSync(this.authorityFile, "utf8")); }, this.workers);
    const operatorAuthority = () => { this.readGrants(readFileSync(this.authorityFile, "utf8")); };
    const currentManager = managerReviewFence(authorityFile, database, operatorDigest, proveShared);
    this.stops = new WorkerStopReview(this.store, board, operatorAuthority, currentManager);
    this.messages = new WorkerMessageReview(this.store, board, operatorAuthority, currentManager);
    this.questions = new WorkerQuestions(this.store, board, currentManager);
  }

  close() {
    this.closing = true;
    const active = [...this.previews.values()];
    for (const { controller } of active) controller.abort();
    const pending: Promise<unknown>[] = active.map(({ done }) => done);
    if (this.scanning) pending.push(this.scanning);
    const retention = this.retention.close();
    if (retention) pending.push(retention);
    if (pending.length) void Promise.allSettled(pending).then(() => this.store.close());
    else this.store.close();
  }

  private readonly lastMeterCheck = new Map<string, { allocationId: string; at: number }>();

  /** Headless accounting only: no dispatch, verification or checkout cleanup. */
  async collectCompletionActuals() {
    const candidates = this.lifecycle.list().filter(({ record }) => record.native && record.board === this.board.worktreeBoard);
    const batchSize = 8;
    const pending: PendingMeasurement[] = [];
    const allocations = new Set(candidates.map(({ record }) => record.id));
    const retryBefore = Date.now() - 60_000;
    let remaining = batchSize;
    for (let offset = 0; offset < candidates.length; offset += batchSize) {
      if (offset > 0) await yieldToHost();
      if (this.closing) return;
      const batch = candidates.slice(offset, offset + batchSize);
      const observations = this.board.observePreparedWorktrees(batch.map(({ record }) => scope(record)));
      for (const item of batch) {
        const { record } = item;
        let observed = observations.get(record.id);
        // The native reader can return a partial batch after its own time limit.
        if (!observed && batch.length > 1) {
          await yieldToHost();
          if (this.closing) return;
          observed = this.board.observePreparedWorktrees([scope(record)]).get(record.id);
        }
        if (!observed?.board || observed.taskId !== record.native?.taskId || record.board !== this.board.worktreeBoard) continue;
        let next: PendingMeasurement | undefined;
        for (const { heartbeatAt: _heartbeat, ...interval } of observed.attempts ?? []) {
          if (!remaining) {
            await yieldToHost();
            if (this.closing) return;
            remaining = batchSize;
          }
          remaining--;
          const attempt: CompletionAttempt = { schemaVersion: 1, runtime: "hermes", taskId: record.taskId, sessionId: record.sessionId,
            ticket: { board: observed.board, cardId: observed.taskId }, attemptId: interval.runId, ...interval };
          const { endedAt } = interval;
          if (endedAt && observed.workerSettled && !observed.activeRunId) {
            const id = workerUsageId(record, interval);
            const usage = this.store.getUsage(id);
            if (usage?.metering === "reported" && usage.sessionId === record.sessionId) attempt.usage = usage;
            if (usage) this.lastMeterCheck.delete(id);
            else {
              const last = this.lastMeterCheck.get(id)?.at ?? 0;
              if ((!last || last <= retryBefore) && (!next || last <= next.last))
                next = { item, id, attempt: { ...attempt, endedAt }, last };
            }
          }
          this.store.completionActuals.observe(attempt);
        }
        if (next) pending.push(next);
      }
    }
    // A native scan can omit a card or some attempts even after the delay expires.
    // Forget a miss only after measurement or removal from the local allocation list.
    for (const [id, { allocationId }] of this.lastMeterCheck) {
      if (!allocations.has(allocationId)) this.lastMeterCheck.delete(id);
    }
    // Probe at most one interval per card. Give new measurements priority over delayed
    // sessions, then rotate through older misses without rescanning a card per retry.
    let probes = 0;
    for (const entry of pending.reverse().sort((a, b) => a.last - b.last)) {
      if (probes >= batchSize) break;
      await yieldToHost();
      if (this.closing) return;
      const { item: { record, revision }, id, attempt } = entry;
      const request = delegationRequest(this.store, record.requestId);
      const managed = request && this.managed(request);
      if (!managed || managed.workspaceId !== record.source.workspaceId || managed.taskId !== record.taskId ||
          managed.sessionId !== record.sessionId || managed.profile.name !== record.assignee ||
          !this.workers?.matches(managed.profile) || record.board !== this.board.worktreeBoard ||
          this.lifecycle.find(record.id)?.revision !== revision) continue;
      probes++;
      const counts = this.board.workerUsage?.(scope(record), attempt);
      this.lastMeterCheck.delete(id);
      if (!counts) {
        this.lastMeterCheck.set(id, { allocationId: record.id, at: Date.now() });
        continue;
      }
      const usage = usageSchema.parse({ schemaVersion: 1, id, sessionId: record.sessionId, metering: "reported", ...counts });
      // Replaying the interval repairs an interrupted second write without moving
      // the daily receipt past a history cutoff.
      this.store.recordUsageObservation(usage, attempt.endedAt);
      this.store.completionActuals.observe({ ...attempt, usage });
    }
  }

  private savedWorkerUsage(record: Allocation, live: NativeEvidence) {
    if (!record.native || record.board !== this.board.worktreeBoard) return;
    // Removed checkouts have no live observation. Recover only the final recorded attempt
    // and recompute its identity before returning any previously verified measurement.
    const run = record.retention === "removed" && record.dispatch === "settled"
      ? this.store.completionActuals.history(record.taskId).find(item => item.runtime === "hermes" &&
        item.sessionId === record.sessionId && item.ticket?.cardId === record.native?.taskId &&
        item.attemptId === record.native?.runId && item.runId === item.attemptId)
      : live?.workerSettled && !live.activeRunId && live.taskId === record.native.taskId &&
        live.attempts?.find(item => item.runId === live.runId);
    if (!run || !run.endedAt) return;
    const usage = this.store.getUsage(workerUsageId(record, run));
    return usage?.sessionId === record.sessionId && usage.metering === "reported" ? usage : undefined;
  }

  private parseEnrollment(taskId: TaskId, content: string) {
    return configSchema.parse(JSON.parse(content)).assignments.find((item) => item.taskId === taskId);
  }

  private async enrollment(taskId: TaskId) {
    if (!this.file) return;
    try {
      const info = await lstat(this.file);
      if (!info.isFile() || info.size > 64 * 1024) throw invalidated();
      return this.parseEnrollment(taskId, await readFile(this.file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw invalidated();
    }
  }

  private readGrants(content: string) {
    const authority = mcpAuthoritySchema.parse(JSON.parse(content));
    if (resolve(authority.database) !== this.database || authority.grants.some(({ tokenDigest }) => tokenDigest === this.operatorDigest)) {
      throw invalidated();
    }
    return authority.grants;
  }

  private async grants() {
    return this.readGrants(await readFile(this.authorityFile, "utf8"));
  }

  private verifyGrant(request: Request, taskId: TaskId, sessionId: SessionId, grants: Grants, managed: ManagedDelegation | undefined) {
    if ((!managed && !grants.some((grant) => grant.principalId === request.actorId &&
        grant.taskIds.includes(taskId) && grant.actionKinds.includes("task.delegate"))) ||
        grants.some(({ sessions }) => sessions.some(({ assignment }) => assignment &&
          (assignment.taskId === taskId || assignment.sessionId === sessionId)))) throw invalidated();
  }

  private selectedCheckout({ workspaceId, repositoryId, checkoutId }: Enrollment) {
    const workspace = this.store.workspaces.requireSelected(workspaceId);
    const checkout = this.store.workspaces.registeredCheckout(workspaceId, repositoryId, checkoutId);
    if (!checkout?.repositoryAnchor || !checkout.checkoutAnchor) throw invalidated();
    return { workspaceRoot: workspace.root, identity: { path: checkout.path, repositoryAnchor: checkout.repositoryAnchor,
      checkoutAnchor: checkout.checkoutAnchor, checkoutRootAnchor: checkout.checkoutRootAnchor } };
  }

  async applies(request: Request): Promise<boolean> {
    if (request.action.kind === "task.resume") return this.resumes.localRecord(request) !== undefined;
    if (request.action.kind === "task.archive") return this.archiveBinding(request) !== undefined;
    if (request.action.kind === "task.stop") return this.stops.binding(request) !== undefined;
    if (request.action.kind === "task.message") return this.messages.binding(request) !== undefined;
    return request.action.kind === "task.delegate" && request.action.target.kind === "task" &&
      (this.managed(request) !== undefined || await this.enrollment(request.action.target.id) !== undefined);
  }

  private managed(request: DelegationRequest): ManagedDelegation | undefined {
    if (request.actorId !== localDelegationActor || request.action.kind !== "task.delegate" || request.action.target.kind !== "task") return;
    const enrolled = this.store.managerDelegations.request(request.requestId);
    const recorded = delegationRequest(this.store, request.requestId);
    if (enrolled?.taskId === request.action.target.id && recorded && fingerprint(recorded) === fingerprint(request)) {
      return enrolled;
    }
  }

  localVisibility(request: Request): boolean | undefined {
    if (request.action.kind === "task.resume") {
      const resume = this.resumes.localRecord(request);
      return resume !== undefined && this.store.workspaces.snapshot().selected?.id === resume.record.workspaceId;
    }
    if (request.action.kind === "task.archive") return this.archiveBinding(request) !== undefined;
    if (request.action.kind === "task.stop") return this.stops.binding(request) !== undefined;
    if (request.action.kind === "task.message") return this.messages.binding(request) !== undefined;
    const managed = this.managed(request);
    if (managed) return this.store.workspaces.snapshot().selected?.id === managed.workspaceId;
  }

  managedForDisplay(request: Request): ReturnType<NonNullable<TaskDelegation["managedForDisplay"]>> {
    try {
      const managed = this.managed(request);
      if (!managed || this.store.workspaces.snapshot().selected?.id !== managed.workspaceId) return;
      const record = this.lifecycle.findRequest(request.requestId)?.record;
      const verifiedFailure = record && verifiedPreDispatchFailure(this.store, managed.workspaceId, this.board.worktreeBoard, record);
      const detail = record?.board === this.board.worktreeBoard && record.taskId === managed.taskId &&
        record.sessionId === managed.sessionId && (record.admissionFailure !== "checkout" || verifiedFailure)
        ? attemptDetail(record) : undefined;
      const scope = {
        workspace: managed.workspaceId, repository: managed.repositoryId, checkout: managed.checkoutId,
        base: managed.base, revision: managed.revision, profile: managed.profile.name,
        provider: managed.profile.provider, model: managed.profile.model, ownedPaths: managed.ownedPaths,
        ...(detail && { attemptDetail: detail }),
        ...(detail && verifiedFailure && { workerNotSubmitted: true as const }),
      };
      const held = managed.heldCard;
      const nativeId = record?.board === this.board.worktreeBoard && record.taskId === managed.taskId
        && record.sessionId === managed.sessionId ? record.native?.taskId : undefined;
      const intake = held && held.board === this.board.intakeBoard
        ? this.store.ticketIntake.confirmedAdoption(held.board, held.card, managed.workspaceId) : undefined;
      const ticket = nativeId ?? (held && intake?.intakeKey === held.intakeKey ? held.card : undefined);
      if (!ticket || !this.board.intakeBoard || this.store.ticketIntake.forecastScope(this.board.intakeBoard, this.board.worktreeBoard,
        ticket, managed.workspaceId) !== "selected") return { scope };
      const forecast = this.board.forecastBoard
        ? this.store.ticketForecasts.history({ board: this.board.forecastBoard, cardId: ticket }).at(-1) : undefined;
      const cost = forecast?.cost;
      return {
        scope,
        ticket: {
          nativeId: ticket,
          ...(forecast?.dimensionBasis === "managed_delegation" && forecast.dimensions?.repository === managed.repositoryId &&
            cost?.kind === "priced" && cost.tariff.executor === "hermes" && cost.tariff.model === managed.profile.model &&
            { estimate: { currency: cost.currency, ...cost.range, revision: forecast.revision } }),
        },
      };
    } catch { return; }
  }

  authorizesLocal(request: Request): boolean {
    if (request.action.kind === "task.resume") return this.localVisibility(request) === true;
    if (request.action.kind === "task.archive") return this.archiveBinding(request) !== undefined;
    if (request.action.kind === "task.stop") return this.stops.binding(request) !== undefined;
    if (request.action.kind === "task.message") return this.messages.binding(request) !== undefined;
    try {
      const managed = this.managed(request);
      if (!managed) return false;
      const current = managed.dailyPlan?.version === 2 ? managed.profile : this.store.managerDelegations.profile(managed.workspaceId);
      return this.store.workspaces.requireSelected(managed.workspaceId).id === managed.workspaceId &&
        current?.identity === managed.profile.identity && this.workers?.matches(current) === true;
    } catch { return false; }
  }

  // Explain a refusal only for an exact local assignment with two verifiable
  // workers. Missing authorization or a changed credential is a different case.
  selectedWorkerChanged(request: Request): boolean {
    try {
      const managed = this.managed(request);
      if (!managed || managed.clientRequest || managed.dailyPlan || managed.collaboration) return false;
      this.store.workspaces.requireSelected(managed.workspaceId);
      const current = this.store.managerDelegations.profile(managed.workspaceId);
      return !!current && current.name !== managed.profile.name && current.identity !== managed.profile.identity
        && this.workers?.matches(managed.profile) === true && this.workers.matches(current);
    } catch { return false; }
  }

  private admittedScope(request: Request, taskId: TaskId, legacy: Enrollment | undefined, grants: Grants, settings: Settings | undefined,
    insideClaim = false) {
    const managed = this.managed(request);
    if (managed && (legacy || !this.authorizesLocal(request))) throw invalidated();
    const enrollment: Enrollment | undefined = managed ? { ...managed, assignee: managed.profile.name } : legacy;
    const recorded = delegationRequest(this.store, request.requestId);
    const task = this.store.getTask(taskId);
    const session = enrollment && this.store.getSession(enrollment.sessionId);
    if (!recorded || fingerprint(recorded) !== fingerprint(request) ||
        !enrollment || !task || session?.taskId !== taskId) throw invalidated();
    this.verifyGrant(request, taskId, session.id, grants, managed);
    const mode: ProjectPreparationMode = settings?.projectPreparation ?? "on_demand";
    const checkout = this.selectedCheckout(enrollment);
    if (managed) {
      const registered = this.store.workspaces.registeredCheckout(managed.workspaceId, managed.repositoryId, managed.checkoutId);
      if (!registered || fingerprint(registered) !== managed.checkoutIdentity) throw invalidated();
      const existing = this.lifecycle.findRequest(managed.requestId)?.record;
      if (managed.heldCard) {
        const intake = this.heldIntake(managed, insideClaim);
        if (!intake || ((!existing || existing.dispatch === "unsubmitted") &&
            !this.matchesHeldCard(managed.heldCard, intake))) throw invalidated();
      }
      if (managed.knowledgeDigest && (settings?.memory.enabled === false || fingerprint(workerKnowledgeFacts(this.store.workspaces,
        managed.workspaceId, managed.repositoryId, managed.checkoutId, managed.revision)) !== managed.knowledgeDigest)) throw invalidated();
      if (managed.workflow &&
          !this.workflows?.confirmAdoption(this.store, this.database, managed.workspaceId, managed.workflow, insideClaim)) throw invalidated();
      if (managed.collaboration) this.store.managerCollaborations.requireAttempt(managed.workspaceId, managed.collaboration, managed.requestId);
      if (!existing || existing.dispatch === "unsubmitted") requireDailyPlanBinding(this.store, this.database, this.board, managed);
    }
    return { enrollment, task, session, ...checkout, ...(managed && { managed }), mode,
      applicationCapacity: settings?.workerApplicationCapacity ?? 2 };
  }

  private heldIntake(managed: ManagedDelegation, insideClaim = false, proof?: HeldJiraImportProof) {
    const held = managed.heldCard;
    if (held && held.board === this.board.intakeBoard) {
      const current = this.store.ticketIntake.confirmedAdoption(held.board, held.card, managed.workspaceId);
      if (current?.intakeKey !== held.intakeKey) return;
      if (managed.clientRequest && fingerprint({ title: current.original.title, body: ticketIntakeBody(current.original) })
          !== managed.clientRequest.originalDigest) return;
      if (current.original.source?.provider !== "jira") return held.jira ? undefined : current.original;
      const binding = this.heldJiraBinding(managed.workspaceId, held, current, insideClaim, proof);
      if (held.jira && binding && this.matchesJiraReceipt(binding, held.jira)) return current.original;
    }
  }

  private heldJiraBinding(
    workspaceId: ManagedDelegation["workspaceId"],
    held: NonNullable<ManagedDelegation["heldCard"]>,
    current: NonNullable<ReturnType<OperationalStore["ticketIntake"]["confirmedAdoption"]>>,
    insideClaim = false,
    proof?: HeldJiraImportProof,
  ): HeldJiraBinding | undefined {
    const { source, revision } = current.original;
    if (current.intakeKey !== held.intakeKey || source?.provider !== "jira" || !revision || !current.jiraIssueId) return;
    const preview = this.store.ticketIntake.heldJiraPreview(held.board, held.card, workspaceId, insideClaim, proof);
    if (preview?.revision !== revision || preview.issueId !== current.jiraIssueId) return;
    return { workspaceId, intakeKey: held.intakeKey, sourceRevision: revision, boardIdentity: held.board,
      site: source.site, issueId: current.jiraIssueId, cardId: held.card };
  }

  private matchesJiraReceipt(binding: HeldJiraBinding, receipt: HeldJiraAdmission): boolean {
    return receipt.boardIdentity === binding.boardIdentity && receipt.scope.site === binding.site &&
      receipt.scope.issueId === binding.issueId && receipt.scope.cardId === binding.cardId &&
      receipt.held.workspaceId === binding.workspaceId && receipt.held.intakeKey === binding.intakeKey &&
      receipt.held.sourceRevision === binding.sourceRevision;
  }

  private async verifyHeldImport(workspaceId: Allocation["source"]["workspaceId"],
    held: NonNullable<ManagedDelegation["heldCard"]>,
    current: NonNullable<ReturnType<OperationalStore["ticketIntake"]["confirmedAdoption"]>>) {
    const { source } = current.original;
    if (source?.provider !== "jira" || source.connection !== "atlassian_mcp") return;
    const proof = await this.proveHeldJiraImport?.(this.store, { workspaceId, source }).catch(() => undefined);
    if (!proof || !this.heldJiraBinding(workspaceId, held, current, false, proof)) {
      throw new HeldJiraRefusal("The Atlassian sign-in could not verify the approved held ticket.");
    }
    return proof;
  }

  private async verifyHeldJira(managed: ManagedDelegation | undefined, proveImport = false) {
    const held = managed?.heldCard;
    if (!managed || !held?.jira) return;
    const current = this.store.ticketIntake.confirmedAdoption(held.board, held.card, managed.workspaceId);
    const binding = current && this.heldJiraBinding(managed.workspaceId, held, current);
    const proof = proveImport && current ? await this.verifyHeldImport(managed.workspaceId, held, current) : undefined;
    const observed = binding && await this.jiraAdmission?.(binding, held.jira);
    if (observed && "refusal" in observed) throw new HeldJiraRefusal(observed.refusal);
    if (!observed || fingerprint(observed.receipt) !== fingerprint(held.jira)) throw invalidated();
    return proof;
  }

  private matchesHeldCard(held: NonNullable<ManagedDelegation["heldCard"]>, original: NonNullable<ReturnType<HermesWorktreeService["heldIntake"]>>) {
    const ticket = this.board.readIntake(held.intakeKey, { title: original.title, body: ticketIntakeBody(original) });
    return ticket?.nativeId === held.card && ticket.status === "blocked" && !ticket.started &&
      ticket.assignee === null && ticket.contentMatches;
  }

  async reviewHeldTicket(workspaceId: Allocation["source"]["workspaceId"], selection: HeldTicketSelection): Promise<HeldTicketReview | undefined> {
    this.store.workspaces.requireSelected(workspaceId);
    await this.grants();
    if (selection.board !== this.board.intakeBoard) return;
    const confirmed = this.store.ticketIntake.confirmedAdoption(selection.board, selection.nativeId, workspaceId);
    if (!confirmed) return;
    const held = { board: selection.board, card: selection.nativeId, intakeKey: confirmed.intakeKey };
    const binding = this.heldJiraBinding(workspaceId, held, confirmed);
    if (confirmed.original.source?.provider === "jira" && (!binding || !this.jiraAdmission)) {
      throw new ApprovalError("invalidated", "This Jira ticket requires current verified Jira admission before it can request dispatch.");
    }
    if (!(await this.board.triageOwner.preparedCapability()).available) return;
    if (!this.matchesHeldCard(held, confirmed.original)) return;
    const observed = binding && await this.jiraAdmission?.(binding);
    if (observed && "refusal" in observed) throw new HeldJiraRefusal(observed.refusal);
    const jira = observed?.receipt;
    if (confirmed.original.source?.provider === "jira" &&
        (!binding || !jira || !this.matchesJiraReceipt(binding, jira) || !this.matchesHeldCard(held, confirmed.original))) {
      throw new ApprovalError("invalidated", "This Jira ticket requires current verified Jira admission before it can request dispatch.");
    }
    const importProof = await this.verifyHeldImport(workspaceId, held, confirmed);
    this.store.workspaces.requireSelected(workspaceId);
    return { heldCard: { ...held, ...(jira && { jira }) }, importProof };
  }

  ticketExecution(workspaceId: Allocation["source"]["workspaceId"], tasks: KanbanTask[], activity: ApprovalActivity[],
    controls = { stop: false, message: false }) {
    const views = new Map<string, object>();
    if (this.store.workspaces.snapshot().selected?.id !== workspaceId) return views;
    const decisions = new Map(activity.map((item) => [item.requestId, item.state]));
    const board = this.board.intakeBoard;
    for (const task of tasks) {
      const card = task.nativeId;
      const confirmed = this.store.ticketIntake.confirmedAdoption(board, card, workspaceId);
      if (!confirmed) continue;
      const latest = this.store.managerDelegations.latestHeld(workspaceId, board, card);
      const request = latest?.heldCard?.intakeKey === confirmed.intakeKey ? latest : undefined;
      const candidate = request && this.lifecycle.findRequest(request.requestId)?.record;
      const record = candidate?.source.workspaceId === workspaceId && candidate.board === this.board.worktreeBoard &&
        (!candidate.native || candidate.native.taskId === card) ? candidate : undefined;
      const active = (controls.stop || controls.message) && record?.adoption && task.status === "running"
        ? this.board.observePreparedWorktrees([scope(record)]).get(record.id) : undefined;
      const stopRunId = controls.stop && record && active?.taskId === card ? this.stops.runForReview(record, active.activeRunId) : undefined;
      const messageRunId = controls.message && active?.taskId === card ? active.activeRunId : undefined;
      const heldReview = record?.resumeReview && record.native?.runId === record.resumeReview.runId &&
        (record.native.status === "triage" || record.native.status === "blocked") && record.resumeReview;
      const decision = request && decisions.get(request.requestId);
      const archive = record?.native?.runId && this.lifecycle.latestArchive(record.id, Number(record.native.runId));
      const archiveState = archive && decisions.get(archive.requestId);
      const archiveReceipt = archive && this.board.observeReviewedArchive(archive.admission);
      const canReapply = !request || Boolean(decision && ["denied", "expired", "invalidated", "refused"].includes(decision) &&
        (!record || record.dispatch === "unsubmitted"));
      const jira = confirmed.original.source?.provider === "jira";
      const jiraReviewable = jira && this.jiraAdmission && this.heldJiraBinding(workspaceId,
        { board, card, intakeKey: confirmed.intakeKey }, confirmed);
      let canPrepare = false;
      if (canReapply && (!jira || jiraReviewable) && task.status === "blocked" && task.assignee === null) {
        try { canPrepare = this.matchesHeldCard({ board, card, intakeKey: confirmed.intakeKey }, confirmed.original) === true; }
        catch { /* An unreadable native board cannot confirm eligibility. */ }
      }
      const worker = request && (decision || record) && {
        requestId: request.requestId,
        stage: archiveReceipt ? "archived" : record?.native?.status ?? decision ?? record?.dispatch,
        runId: active?.activeRunId ?? record?.native?.runId,
        branch: record?.branch,
        retention: record?.retention,
        retentionReason: record && retentionExplanation[record.retention],
        verification: record ? this.verificationHistoryForTicket(record) : [],
        retryRunId: record?.result?.runId === record?.native?.runId && canRetryVerification(record?.result) &&
          record && !["removing", "removed", "unverified"].includes(record.retention) ? record.result?.runId : undefined,
        interactivePreviewRunId: record && this.previewSource(record) ? record.native?.runId : undefined,
        archiveRunId: record && this.archiveReady(record) && (!archive ||
          archiveState && ["denied", "expired", "invalidated", "refused"].includes(archiveState)) ? record.native?.runId : undefined,
        mergedReleaseRunId: archiveReceipt && record && !record.mergedRelease && this.previewSource(record)
          ? record.native?.runId : undefined,
        mergedRelease: record?.mergedRelease && {
          releaseId: record.mergedRelease.id, mergeCommit: record.mergedRelease.mergeCommit,
          destinationRef: record.mergedRelease.destinationRef,
        },
        ...(stopRunId && { stopRunId }),
        ...(messageRunId && { messageRunId }),
        ...(heldReview && { heldReview }),
        ...(archive && { archiveRequestId: archive.requestId, archiveState: archiveReceipt ? "resolved" : archiveState }),
        ...(archiveReceipt && { archiveReceipt }),
      };
      views.set(card, {
        workspaceId, board, canPrepare,
        admissionStatus: canPrepare ? (jira ? "Praxis checks current Jira source evidence before requesting approval." : "Original held Hermes ticket.")
            : request ? "Review the existing prepared request and result." : "The original held state could not be verified.",
        ...(worker && { worker }),
      });
    }
    return views;
  }

  async retainedTicketExecution(workspaceId: Allocation["source"]["workspaceId"], live: KanbanTask[],
    activity: ApprovalActivity[] | (() => Promise<ApprovalActivity[]>), page?: "counts" | { offset: number; limit: number }) {
    const tasks = [...live];
    if (this.store.workspaces.snapshot().selected?.id !== workspaceId) return { tasks, views: new Map<string, object>() };
    const board = this.board.intakeBoard;
    const requireScope = () => { this.store.workspaces.requireSelected(workspaceId); };
    const visible = (cards: KanbanTask[]) => page === "counts" ? [] :
      page ? cards.slice(page.offset, page.offset + page.limit) : cards;
    for (const { nativeId, status } of visible(live)) {
      if (status !== "done" && status !== "triage" && status !== "archived") continue;
      const confirmed = this.store.ticketIntake.confirmedAdoption(board, nativeId, workspaceId);
      if (!confirmed) continue;
      const request = this.store.managerDelegations.latestHeld(workspaceId, board, nativeId);
      if (request?.heldCard?.intakeKey !== confirmed.intakeKey) continue;
      const state = this.lifecycle.findRequest(request.requestId);
      const record = state?.record;
      if (!state || record?.source.workspaceId !== workspaceId || record.board !== this.board.worktreeBoard ||
          record.adoption?.card !== nativeId || record.adoption.intakeKey !== confirmed.intakeKey) continue;
      if (status === "archived" && (!record.mergedRelease || record.retention === "removed")) continue;
      try {
        requireScope();
        await this.reconcile(state, requireScope);
        requireScope();
      } catch (error) {
        if (!(error instanceof WorkspaceRegistryError)) throw error;
        return { tasks, views: new Map<string, object>() };
      }
    }
    const seen = new Set(live.map((task) => task.nativeId));
    for (const archive of this.lifecycle.reviewedArchiveHistory(workspaceId)) {
      if (archive.board !== board || seen.has(archive.card)) continue;
      const state = this.lifecycle.find(archive.workerId);
      const current = state?.record;
      const confirmed = this.store.ticketIntake.confirmedAdoption(board, archive.card, workspaceId);
      if (!current || !confirmed || current.adoption?.card !== archive.card || current.adoption.intakeKey !== confirmed.intakeKey ||
          current.source.workspaceId !== workspaceId || current.board !== this.board.worktreeBoard) continue;
      try {
        if (this.boardIdentity(archive.admission.scope.board) !== archive.boardIdentity ||
            !this.board.observeReviewedArchive(archive.admission)) continue;
        const ticket = this.board.readIntake(confirmed.intakeKey);
        if (ticket?.nativeId !== archive.card || ticket.status !== "archived") continue;
        if (state && current.mergedRelease && current.retention !== "removed") {
          requireScope();
          await this.reconcile(state, requireScope);
          requireScope();
        }
        const { nativeId, status, assignee, task } = ticket;
        tasks.push({ nativeId, status, assignee, task, links: this.store.eventsFor(task.id)
          .flatMap(({ details }) => details?.type === "issue_link" ? [details.issue] : []) });
        seen.add(nativeId);
      } catch { /* An unreadable native board cannot confirm an archived ticket. */ }
    }
    // Keep all card IDs for pagination and forecasts. A standalone run or an off-page card
    // must not start two native capability probes or load the full approval history.
    const held = visible(tasks).filter(task => this.store.ticketIntake.confirmedAdoption(board, task.nativeId, workspaceId));
    if (!held.length) return { tasks, views: new Map<string, object>() };
    const actions = typeof activity === "function" ? await activity() : activity;
    requireScope();
    const active = held.some(({ status }) => status === "running");
    const owner = active ? this.board.triageOwner : undefined;
    const [stop, message] = await Promise.all([owner?.stopCapability?.(), owner?.messageCapability?.()]);
    return { tasks, views: this.ticketExecution(workspaceId, held, actions,
      { stop: stop?.available === true, message: message?.available === true }) };
  }

  requestOperatorStop(input: Parameters<WorkerStopReview["requestOperator"]>[0], verify: () => void) {
    return this.stops.requestOperator(input, verify);
  }

  async operatorQuestions(input: import("./worker/questions.js").OperatorQuestions, verify: () => void,
    paired?: import("./worker/models/review-scope.model.js").PairedReviewSubmission) {
    verify();
    if (input.kind === "questions") return this.questions.operatorPage(input);
    const lookup = () => {
      verify();
      const current = this.questions.operatorScope(input)?.record;
      if (!current || this.store.sessionControl(current.sessionId)) return;
      if (!current.adoption) return this.store.managerDelegations.request(current.requestId)?.heldCard ? undefined : current;
      const held = this.store.ticketIntake.confirmedAdoption(this.board.intakeBoard, current.adoption.card, input.workspaceId);
      if (current.adoption.card === current.native?.taskId && held?.intakeKey === current.adoption.intakeKey) return current;
    };
    const record = lookup();
    if (!record) return;
    const review = await this.messages.request(record, input.submissionId, input.runId, input.message, lookup, undefined, input.questionId, paired);
    return { status: "review_requested" as const, requestId: review.requestId,
      nextAction: "Inspect this request in Activity. Review the exact question, answer and active run before deciding." };
  }

  pairedStopStatus(record: Allocation) {
    return this.stops.pairedStatus(record);
  }

  async requestPairedStop(input: Pick<ManagedDelegation, "workspaceId" | "requestId"> & { runId: string; submissionId: string },
    paired: import("./worker/models/review-scope.model.js").PairedReviewSubmission) {
    const lookup = () => {
      if (this.store.workspaces.snapshot().selected?.id !== input.workspaceId || paired.client.delegationId !== input.requestId) return;
      const managed = this.store.managerDelegations.request(input.requestId);
      const record = this.lifecycle.findRequest(input.requestId)?.record;
      const card = record?.native?.taskId;
      if (!managed || !record || !card || record.dispatch !== "queued" || record.requestId !== input.requestId ||
          managed.workspaceId !== input.workspaceId || record.source.workspaceId !== input.workspaceId ||
          managed.sessionId !== record.sessionId || managed.taskId !== record.taskId ||
          managed.repositoryId !== record.source.repositoryId || managed.checkoutId !== record.source.checkoutId ||
          record.board !== this.board.worktreeBoard || this.store.sessionControl(record.sessionId)) return;
      if (!record.adoption && !managed.heldCard) return record;
      if (record.adoption?.card !== card || managed.heldCard?.card !== card || managed.heldCard.board !== this.board.intakeBoard) return;
      const adoption = this.store.ticketIntake.confirmedAdoption(this.board.intakeBoard, card, input.workspaceId);
      if (adoption?.intakeKey === record.adoption.intakeKey) return record;
    };
    const record = lookup();
    if (!record) return;
    return this.stops.request(record, input.submissionId, input.runId, lookup, undefined, paired);
  }

  readonly requestPreparedWorkerReview: RequestPreparedWorkerReview = async (input, manager, authorize) => {
    const lookup = () => {
      if (this.store.workspaces.snapshot().selected?.id !== input.workspaceId) return;
      const session = this.store.getSession(input.sessionId);
      const prepared = session && this.lifecycle.preparedSession(input.sessionId, session.taskId);
      const record = prepared && this.lifecycle.find(prepared.key)?.record;
      const card = record?.native?.taskId;
      if (!record || !card || record.dispatch !== "queued" || record.source.workspaceId !== input.workspaceId ||
          record.board !== this.board.worktreeBoard || this.store.sessionControl(record.sessionId)) return;
      if (!record.adoption && input.kind === "message" && input.questionId) {
        const active = this.questions.operatorScope({ workspaceId: input.workspaceId,
          requestId: record.requestId, runId: input.runId });
        if (active?.record.id === record.id && !this.store.managerDelegations.request(record.requestId)?.heldCard) return record;
      }
      if (record.adoption?.card !== card) return;
      const adoption = this.store.ticketIntake.confirmedAdoption(this.board.intakeBoard, card, input.workspaceId);
      if (adoption?.intakeKey === record.adoption.intakeKey) return record;
    };
    authorize();
    const record = lookup();
    const active = record && this.board.observePreparedWorktrees([scope(record)]).get(record.id);
    if (!record || !active || active.status !== "running" || active.activeRunId !== input.runId ||
        active.taskId !== record.native?.taskId) return;
    try {
      const submitter = { manager, authorize };
      const review = input.kind === "message"
        ? await this.messages.request(record, input.submissionId, input.runId, input.message, lookup, submitter, input.questionId)
        : await this.stops.request(record, input.submissionId, input.runId, lookup, submitter);
      return { status: "pending", requestId: review.requestId };
    } catch (error) {
      if (error instanceof ApprovalError && error.code === "invalidated") return;
      throw error;
    }
  };

  private verificationHistoryForTicket(record: Allocation) {
    const history = this.lifecycle.verificationHistory(record.id);
    if (record.result?.status === "verifying") history.unshift(record.result);
    return history.map(({ attempt, runId, status, detail, sourceIdentity, application }) => ({
      attempt: attempt ?? 1, runId, status, detail, sourceIdentity, cleanup: application?.cleanup,
      previewAvailable: status === "complete" && application?.cleanup === "closed" && Boolean(application.verifiedPreview),
    }));
  }

  async ticketExecutionAction(input: TicketExecutionRequest) {
    const { workspaceId, board, nativeId, runId } = input;
    await this.grants();
    const lookup = () => {
      if (this.store.workspaces.snapshot().selected?.id !== workspaceId || this.board.intakeBoard !== board) return;
      const current = this.store.ticketIntake.confirmedAdoption(board, nativeId, workspaceId);
      const request = this.store.managerDelegations.latestHeld(workspaceId, board, nativeId);
      if (!current || request?.heldCard?.intakeKey !== current.intakeKey) return;
      const stored = this.lifecycle.findRequest(request.requestId);
      const record = stored?.record;
      if (record?.source.workspaceId === workspaceId && record.board === this.board.worktreeBoard &&
          record.native?.taskId === nativeId && record.adoption?.card === nativeId &&
          record.adoption.intakeKey === current.intakeKey) return record;
    };
    const record = lookup();
    if (!record) throw new KanbanError("not_found", "The ticket is unavailable in this workspace.");
    if (input.kind === "close_preview") {
      const current = this.previews.get(record.id);
      if (current?.id === input.previewId && current.run === runId) {
        current.controller.abort();
        if (!await current.done) throw new KanbanError("unavailable", "Praxis could not confirm the preview application closed.");
      }
      return { kind: "close_preview" as const };
    }
    if (input.kind === "open_preview") {
      const current = await this.openInteractivePreview(record, runId, lookup);
      const endpoint = await current.ready;
      if (!endpoint || current.controller.signal.aborted || this.previews.get(record.id) !== current ||
          lookup()?.result?.sourceIdentity !== record.result?.sourceIdentity) {
        current.controller.abort();
        throw new KanbanError("unavailable", "Praxis could not open the exact verified worker application.");
      }
      return { kind: "open_preview" as const, previewId: current.id, endpoint };
    }
    if (input.kind === "archive") {
      return this.requestArchive(record, input.submissionId, runId, lookup);
    }
    if (input.kind === "release_merged") return this.releaseMergedCheckout(input, record, lookup);
    if (input.kind === "stop") {
      return this.stops.request(record, input.submissionId, runId, lookup);
    }
    if (input.kind === "message") {
      return this.messages.request(record, input.submissionId, runId, input.message, lookup);
    }
    if (input.kind === "retry") {
      await this.retryVerification(record.requestId, workspaceId, runId);
      return { kind: "retry" as const };
    }
    const receipt = this.lifecycle.verificationHistory(record.id).find((attempt) =>
      attempt.runId === runId && (attempt.attempt ?? 1) === input.attempt && attempt.status === "complete");
    const application = receipt?.application;
    const preview = application?.verifiedPreview;
    if (application?.cleanup === "closed" && application.artifactDirectory && preview &&
        receipt?.sourceIdentity && receipt.sourceIdentity === application.sourceIdentity) {
      const file = await readOwnedPreview(join(record.source.workspaceRoot, "praxis", "artifacts"), application.artifactDirectory, preview.anchor);
      if (file?.sha256 === preview.sha256 && lookup()?.id === record.id) {
        return { kind: "preview" as const, pngBase64: file.bytes.toString("base64") };
      }
    }
    throw new KanbanError("not_found", "The retained preview could not be verified.");
  }

  private previewSource(record: Allocation) {
    const { native, result } = record;
    return record.dispatch === "settled" && native?.runId && result?.runId === native.runId &&
      native.outcome === "completed" && ["done", "archived"].includes(native.status) &&
      result.status === "complete" && result.application?.status === "passed" &&
      result.application.cleanup === "closed" && result.sourceIdentity === result.application.sourceIdentity &&
      !["removed", "removing", "unverified"].includes(record.retention) ? result.sourceIdentity : undefined;
  }

  private archiveReady(record: Allocation) {
    return record.native?.status === "done" && this.previewSource(record) !== undefined &&
      !this.lifecycle.applications.preventsCleanup(record.id);
  }

  private verifiedReleaseArchive(record: Allocation, sourceIdentity: string) {
    const archive = this.lifecycle.latestArchive(record.id, Number(record.native?.runId));
    if (archive?.sourceIdentity !== sourceIdentity || archive.card !== record.native?.taskId ||
        archive.board !== this.board.intakeBoard || archive.workspaceId !== record.source.workspaceId ||
        this.boardIdentity(archive.admission.scope.board) !== archive.boardIdentity ||
        !this.board.observeReviewedArchive(archive.admission)) return;
    return archive;
  }

  private async releaseMergedCheckout(input: Extract<TicketExecutionRequest, { kind: "release_merged" }>,
    record: Allocation, lookup: () => Allocation | undefined) {
    if (record.native?.runId !== input.runId) throw invalidated();
    const start = this.lifecycle.find(record.id);
    if (!start || start.record.native?.runId !== input.runId) throw invalidated();
    const prior = start.record.mergedRelease;
    const { destinationRef, mergeCommit } = input;
    if (prior) {
      if (prior.destinationRef !== destinationRef || prior.mergeCommit !== mergeCommit ||
          prior.sourceIdentity !== start.record.result?.sourceIdentity) throw invalidated();
      const updated = start.record.retention === "removed" ? start : await this.reconcile(start);
      return { kind: "release_merged", releaseId: prior.id, retention: updated.record.retention };
    }
    const sourceIdentity = this.previewSource(start.record);
    if (!sourceIdentity || this.lifecycle.applications.preventsCleanup(record.id)) throw invalidated();
    const archive = this.verifiedReleaseArchive(start.record, sourceIdentity);
    if (!archive) throw invalidated();
    const native = await this.board.observePreparedWorktree(scope(start.record));
    if (native?.status !== "archived" || native.outcome !== "completed" || !native.workerSettled ||
        !native.release || native.taskId !== archive.card || native.runId !== input.runId) throw invalidated();
    const proof = await qualifyWorkerMerge(start.record, sourceIdentity, { mergeCommit, destinationRef }).catch(() => {
      throw new KanbanError("unavailable", "Confirm a local two-parent merge containing the exact verified Worker history.");
    });
    await this.grants();
    if (lookup()?.id !== record.id || this.verifiedReleaseArchive(start.record, sourceIdentity)?.requestId !== archive.requestId ||
        this.lifecycle.applications.preventsCleanup(record.id)) throw invalidated();
    const saved = this.lifecycle.advance(start, { mergedRelease: { ...proof, id: input.submissionId, sourceIdentity,
      archiveRequestId: archive.requestId, confirmedAt: new Date().toISOString() } });
    if (!saved) throw invalidated();
    const updated = await this.reconcile(saved);
    return { kind: "release_merged", releaseId: input.submissionId, retention: updated.record.retention };
  }

  private boardIdentity(path: string) {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw invalidated();
    return fingerprint([stat.dev, stat.ino, stat.birthtimeNs].map(String));
  }

  private async requestArchive(record: Allocation, submissionId: string, runId: string, lookup: () => Allocation | undefined) {
    const run = Number(runId);
    if (!Number.isSafeInteger(run) || runId !== record.native?.runId) throw invalidated();
    const key = fingerprint([record.id, run, submissionId]);
    const requestId = eventIdSchema.parse(`event_archive_${key}`);
    const previous = this.lifecycle.archiveRequest(requestId);
    if (previous?.workerId === record.id) return { kind: "archive" as const, requestId };
    const sourceIdentity = this.previewSource(record);
    if (!sourceIdentity || !this.archiveReady(record)) throw invalidated();
    const operation = `archive_${key}`;
    const card = record.native!.taskId;
    const scopeDigest = fingerprint([operation, record.id, record.source.workspaceId, record.scopeDigest, record.adoption,
      card, run, sourceIdentity]);
    const admission = await this.board.prepareReviewedArchive(operation, { approval: scopeDigest, card, run });
    const archive: WorkerArchiveRequest = { requestId, workerId: record.id, workspaceId: record.source.workspaceId,
      board: this.board.intakeBoard, boardIdentity: this.boardIdentity(admission.scope.board), card,
      run, sourceIdentity, scopeDigest, admission };
    await this.verifyArchiveSource(archive, record);
    const target = { kind: "task", id: record.taskId };
    const event = eventSchema.parse({ schemaVersion: contractVersion, id: requestId, occurredAt: new Date().toISOString(),
      subject: target, kind: "action.requested", details: { type: "action_request", actorId: archiveActor,
        action: { schemaVersion: contractVersion, id: `action_archive_${key}`, kind: "task.archive", target } } });
    const saved = this.store.appendEventIf(event, () => {
      const current = lookup();
      if (!current || !this.archiveReady(current) || this.previewSource(current) !== sourceIdentity ||
          current.native?.runId !== runId || this.boardIdentity(admission.scope.board) !== archive.boardIdentity) throw invalidated();
      const prior = this.lifecycle.latestArchive(record.id, run);
      if (prior?.requestId === requestId) return false;
      if (prior && !this.archiveRequestExpired(prior)) throw invalidated();
      return this.lifecycle.reserveArchive(archive);
    });
    if (!saved && !this.lifecycle.archiveRequest(requestId)) throw invalidated();
    return { kind: "archive" as const, requestId };
  }

  private archiveRequestExpired(archive: WorkerArchiveRequest) {
    const request = taskActionRequest(this.store, archive.requestId, "task.archive");
    return request && this.store.eventsFor(request.action.id).some(({ details }) => {
      if (details?.type !== "action_lifecycle" || details.requestId !== archive.requestId) return false;
      const { stage, value } = details.transition;
      return (stage === "evaluation" && value.mode === "refused") ||
        (stage === "decision" && ["deny", "invalidated", "expired"].includes(value.kind)) ||
        (stage === "settlement" && value.outcome === "invalidated");
    });
  }

  private archiveBinding(request: Request) {
    if (request.actorId !== archiveActor || request.action.kind !== "task.archive" || request.action.target.kind !== "task") return;
    const archived = this.lifecycle.archiveRequest(request.requestId);
    const event = taskActionRequest(this.store, request.requestId, "task.archive");
    if (!archived || !event || fingerprint(event) !== fingerprint(request) || archived.board !== this.board.intakeBoard ||
        this.store.workspaces.snapshot().selected?.id !== archived.workspaceId) return;
    const current = this.lifecycle.find(archived.workerId)?.record;
    const adopted = current && this.store.ticketIntake.confirmedAdoption(archived.board, archived.card, archived.workspaceId);
    if (current?.native?.taskId === archived.card && adopted && current.adoption?.intakeKey === adopted.intakeKey &&
        current.taskId === request.action.target.id && current.source.workspaceId === archived.workspaceId &&
        current.board === this.board.worktreeBoard) return { archive: archived, record: current };
  }

  private async verifyArchiveSource(archive: WorkerArchiveRequest, record: Allocation) {
    if (!this.archiveReady(record) || this.previewSource(record) !== archive.sourceIdentity ||
        record.native?.runId !== String(archive.run) || record.native.taskId !== archive.card) throw invalidated();
    const observed = await this.board.observePreparedWorktree(scope(record));
    if (!observed?.workerSettled || observed.taskId !== archive.card || observed.runId !== String(archive.run) ||
        observed.status !== "done" || observed.outcome !== "completed" ||
        (await workerApplicationSource(record, "post_work")).fingerprint !== archive.sourceIdentity ||
        this.boardIdentity(archive.admission.scope.board) !== archive.boardIdentity) throw invalidated();
  }

  reconcileReviewedArchive(request: Request) {
    const bound = this.archiveBinding(request);
    try {
      if (bound && this.boardIdentity(bound.archive.admission.scope.board) === bound.archive.boardIdentity &&
          this.board.observeReviewedArchive(bound.archive.admission)) return snapshot(bound.record, {
        taskId: bound.archive.card, status: "archived", outcome: "completed", runId: String(bound.archive.run),
        workerSettled: true, release: false,
      });
    } catch { /* The unavailable native board cannot resolve the archive. */ }
  }

  private async openInteractivePreview(record: Allocation, run: string, lookup: () => Allocation | undefined) {
    const sourceIdentity = this.previewSource(record);
    if (!sourceIdentity || record.native?.runId !== run) {
      throw new KanbanError("not_found", "The exact verified worker checkout is unavailable for preview.");
    }
    const existing = this.previews.get(record.id);
    if (existing?.run === run && !existing.controller.signal.aborted) return existing;
    if (existing) throw new KanbanError("unavailable", "The previous preview is still closing.");
    const controller = new AbortController();
    const id = randomUUID();
    let resolveReady!: (value: string | undefined) => void;
    const ready = new Promise<string | undefined>((resolve) => { resolveReady = resolve; });
    const timer = setTimeout(() => controller.abort(), 10 * 60_000);
    timer.unref();
    const authorize = async () => {
      if (this.closing || controller.signal.aborted) throw invalidated();
      const current = lookup();
      if (!current || this.previewSource(current) !== sourceIdentity) throw invalidated();
      const observed = await this.board.observePreparedWorktree(scope(current));
      if (observed?.taskId !== current.native?.taskId || observed?.runId !== run ||
          observed?.status !== current.native?.status || !observed.workerSettled || observed.outcome !== "completed") throw invalidated();
      if (lookup()?.id !== current.id) throw invalidated();
    };
    const done = (async () => {
      try {
        await authorize();
        const capacity = (await readSettings(settingsPath()).catch(() => undefined))?.workerApplicationCapacity ?? 2;
        const deadline = performance.now() + 85_000;
        const receipt = await verifyWorkerApplication({ lifecycle: this.lifecycle, workerId: record.id,
          capacity, stage: "post_work", sourceIdentity, authorize, progress: () => {},
          budget: applicationBudget(deadline, "preview"),
          preview: { signal: controller.signal, ready: resolveReady },
        });
        return receipt.cleanup === "closed";
      } catch {
        return !this.closing && !this.lifecycle.applications.preventsCleanup(record.id);
      } finally {
        clearTimeout(timer);
        resolveReady(undefined);
        this.previews.delete(record.id);
      }
    })();
    const current = { id, run, controller, ready, done };
    this.previews.set(record.id, current);
    return current;
  }

  private async admit(request: Request) {
    if (request.action.kind !== "task.delegate" || request.action.target.kind !== "task") throw invalidated();
    const taskId = request.action.target.id;
    const managed = this.managed(request);
    if (managed?.workflow) await this.workflows?.availableAdoptions(this.store, this.database, managed.workspaceId);
    const [enrollment, grants, settings] = await Promise.all([
      this.enrollment(taskId), this.grants(), readSettings(settingsPath()).catch(() => undefined),
    ]);
    return this.admittedScope(request, taskId, enrollment, grants, settings);
  }

  private finalAdmission(request: Request, taskId: TaskId) {
    let enrollment;
    if (this.file) {
      try {
        const entry = lstatSync(this.file);
        if (!entry.isFile() || entry.size > 64 * 1024) throw invalidated();
        enrollment = this.parseEnrollment(taskId, readFileSync(this.file, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !this.managed(request)) throw error;
      }
    }
    const grants = this.readGrants(readFileSync(this.authorityFile, "utf8"));
    let settings;
    try { settings = parseSettings(JSON.parse(readFileSync(settingsPath(), "utf8"))); }
    catch { /* Match the admission defaults for missing or invalid optional settings. */ }
    return this.admittedScope(request, taskId, enrollment, grants, settings, this.managed(request) !== undefined);
  }

  async hermesSessionForDisplay(request: Request) {
    // Keep Activity reads local. Do not start a plan, contact Jira, or qualify
    // workers just to classify the currently enrolled destination.
    if (request.action.kind !== "task.delegate" || request.action.target.kind !== "task") return;
    try { return this.finalAdmission(request, request.action.target.id).session.id; }
    catch { return undefined; }
  }

  private async plan(request: Request) {
    const admission = await this.admit(request);
    const prior = this.lifecycle.findRequest(request.requestId)?.record;
    if (prior?.dispatch !== "queued") await this.verifyHeldJira(admission.managed);
    const { enrollment, task, session, identity, workspaceRoot } = admission;
    const { workspaceId, repositoryId, checkoutId, base } = enrollment;
    const [revision, worktreeRoot, supported] = await Promise.all([
      planCheck("repository revision", () => resolveWorkerBase(identity, base)),
      planCheck("worktree folder", () => workerRootFor(workspaceRoot)),
      planCheck("board support for prepared workers", () => admission.managed?.heldCard
        ? this.board.triageOwner.preparedCapability().then(({ available }) => available)
        : this.board.supportsPreparedWorktrees()),
    ]);
    if (!supported) throw planUnavailable("board support for prepared workers");
    if (admission.managed) {
      if (admission.managed.revision !== revision) {
        throw new PlanRefusal("The repository revision changed. Review the current revision before making a new request.");
      }
      const qualified = await planCheck("worker profile", async () => this.workers?.qualify(enrollment.assignee));
      if (!qualified) throw planUnavailable("worker profile");
      if (qualified.identity !== admission.managed.profile.identity) {
        throw new PlanRefusal("The worker profile changed. Review the selected worker before making a new request.");
      }
      if ((admission.managed.collaboration || admission.managed.requiresTerminalGit) && !qualified.terminalGit) {
        throw new PlanRefusal("Choose a worker with local terminal and Git access before making a new request.");
      }
    }
    if (admission.managed?.collaboration?.integration) await this.verifyCollaborationInputs(admission.managed);
    const source = {
      workspaceId, repositoryId, checkoutId, ...identity, base, revision,
      workspaceRoot, worktreeRoot: worktreeRoot.path, worktreeRootAnchor: worktreeRoot.anchor,
    };
    const board = this.board.worktreeBoard;
    const scopeDigest = fingerprint(this.lifecycle.scopeDigestInput(request, enrollment, task, session, source, board,
      admission.mode, admission.applicationCapacity));
    const id = "worker_" + fingerprint([request.requestId, session.id]);
    return { admission, enrollment, task, session, source, board, scopeDigest, id };
  }

  async preview(request: Request): ReturnType<TaskDelegation["preview"]> {
    if (request.action.kind === "task.resume") return this.resumes.preview(request);
    if (request.action.kind === "task.stop") {
      try { return await this.stops.preview(request); }
      catch { return undefined; }
    }
    if (request.action.kind === "task.message") {
      try { return await this.messages.preview(request); }
      catch { return undefined; }
    }
    if (request.action.kind === "task.archive") {
      try {
        await this.grants();
        const bound = this.archiveBinding(request);
        if (!bound) return;
        await this.verifyArchiveSource(bound.archive, bound.record);
        if (this.archiveBinding(request)?.archive.scopeDigest === bound.archive.scopeDigest) return bound.archive.scopeDigest;
      } catch { return undefined; }
      return;
    }
    try { return (await this.plan(request)).scopeDigest; } catch (error) {
      if (error instanceof HeldJiraRefusal || error instanceof PlanRefusal) return { refusal: error.message };
    }
  }

  private approval(request: Request, scopeDigest: string) {
    const managed = this.store.managerDelegations.request(request.requestId);
    const origin = managed?.clientRequest;
    if (managed && origin && (!this.store.mcpClients.permitted(managed.workspaceId, origin.id, origin.version, "execute") ||
        this.store.mcpClients.origin(managed.workspaceId, request.requestId) !== origin.id)) {
      throw new ApprovalError("invalidated", "The requesting client grant changed. Review access before requesting work again.");
    }
    const status = taskApprovalStatus(this.store, request.requestId, scopeDigest);
    if (status === "expired") throw new ApprovalError("expired", "The approval expired during preparation before dispatch. Request a new approval.");
    if (!status) throw invalidated();
  }

  private qualifyCollaborationBoard(workspaceId: Allocation["source"]["workspaceId"], current: CollaborationAttemptScope): number {
    const released = this.store.managerCollaborations.releasedAttempts(workspaceId).flatMap((attempt) => {
      const record = this.lifecycle.findRequest(attempt.requestId)?.record;
      return record?.native && record.dispatch !== "unsubmitted" ? [{ ...attempt, native: scope(record) }] : [];
    });
    const observed = this.board.observePreparedWorktrees(released.map(({ native }) => native));
    for (const { requestId, handoff } of current.integration ?? []) {
      const input = released.find((item) => item.requestId === requestId);
      const proof = input && observed.get(input.native.key);
      if (!proof?.workerSettled || proof.outcome !== "completed" ||
          proof.taskId !== handoff.nativeTaskId || proof.runId !== handoff.runId) {
        throw new ManagerCollaborationError("collaboration_scope", "An exact reviewed coordinator input is no longer settled.");
      }
    }
    const unresolved = released.filter(({ native }) => !observed.get(native.key)?.workerSettled);
    if (unresolved.some(({ planId, roleId }) => current.planId === planId && current.roleId === roleId)) {
      throw new ManagerCollaborationError("collaboration_scope", "An earlier native card for this role is active or unverified.");
    }
    return unresolved.length;
  }

  changingActiveProfile(workspaceId: string, identity?: string): boolean {
    for (const active of this.admitting) {
      if (active.workspaceId === workspaceId && active.identity !== identity) return true;
    }
    return false;
  }

  async execute(request: Request, expected: string, authorize?: () => void): Promise<RuntimeSessionSnapshot> {
    authorize?.();
    if (request.action.kind === "task.resume") return this.resumes.execute(request, expected);
    if (request.action.kind === "task.stop") return this.stops.execute(request, expected, authorize);
    if (request.action.kind === "task.message") return this.messages.execute(request, expected, authorize);
    if (request.action.kind === "task.archive") {
      const current = this.archiveBinding(request);
      if (!current || current.archive.scopeDigest !== expected) throw invalidated();
      const { archive, record } = current;
      const receipt = await this.board.archiveReviewedRun(archive.admission, async () => {
        try {
          await this.verifyArchiveSource(archive, record);
          this.readGrants(readFileSync(this.authorityFile, "utf8"));
          const fresh = this.archiveBinding(request);
          if (fresh?.archive.scopeDigest === expected && this.archiveReady(fresh.record) &&
              this.previewSource(fresh.record) === archive.sourceIdentity &&
              fresh.record.native?.runId === String(archive.run) &&
              confirmedTaskApproval(this.store, request.requestId, expected, Date.now(), "task.archive")) return;
        } catch { /* An unavailable or changed review source invalidates the request before dispatch. */ }
        throw invalidated();
      });
      if ("denied" in receipt || "unavailable" in receipt) throw invalidated();
      const resolved = this.reconcileReviewedArchive(request);
      if (!resolved) throw uncertain();
      return resolved;
    }
    const managed = this.managed(request);
    // Only the live admission depends on the default. A restart, rejection or finished
    // dispatch must never leave a persisted lock on the next parallel assignment.
    if (!managed || managed.dailyPlan?.version === 2) return this.dispatchApproved(request, expected, authorize);
    const active = { workspaceId: managed.workspaceId, identity: managed.profile.identity };
    this.admitting.add(active);
    try { return await this.dispatchApproved(request, expected, authorize); }
    finally { this.admitting.delete(active); }
  }

  private async dispatchApproved(request: Request, expected: string, authorize?: () => void): Promise<RuntimeSessionSnapshot> {
    const recorded = this.reconcileDailyDispatch(request, expected);
    if (recorded) {
      await this.grants();
      const current = this.reconcileDailyDispatch(request, expected);
      if (current) return current;
      throw invalidated();
    }
    const plan = await this.plan(request).catch(refuseChangedPlan);
    if (plan.scopeDigest !== expected) throw invalidated();
    const record: Allocation = {
      schemaVersion: 1, id: plan.id, requestId: request.requestId, taskId: plan.task.id, sessionId: plan.session.id,
      source: plan.source, scopeDigest: expected, board: plan.board, assignee: plan.enrollment.assignee,
      path: join(plan.source.worktreeRoot, plan.id), branch: "praxis/worker/" + plan.id.slice(7),
      ownerPid: process.pid, preparation: "preparing", dispatch: "unsubmitted", retention: "active",
    };
    const collaborative = plan.admission.managed?.collaboration;
    const reporting = (managed: ManagedDelegation, recover: boolean) => observeWorkerScope(managed, this.workers, this.lifecycle,
      () => this.readGrants(readFileSync(this.authorityFile, "utf8")), this.operatorDigest, recover);
    const prior = this.lifecycle.findRequest(request.requestId)?.record;
    if (plan.admission.managed && prior?.dispatch === "queued" && prior.native && prior.scopeDigest === expected) {
      const confirm = await reporting(plan.admission.managed, true);
      const observed = await this.board.observePreparedWorktree(scope(prior));
      if (observed?.taskId !== prior.native.taskId) throw uncertain();
      confirm();
      if (!this.authorizesLocal(request)) throw invalidated();
      return snapshot(prior, observed);
    }
    authorize?.();
    this.approval(request, expected);
    try {
      const reserved = collaborative ? this.store.reserveCollaborativeWorktree(record, () => {
        if (fingerprint(this.finalAdmission(request, record.taskId)) !== fingerprint(plan.admission)) throw invalidated();
        this.approval(request, expected);
        return this.qualifyCollaborationBoard(record.source.workspaceId, collaborative);
      }) : this.lifecycle.reserve(record);
      if (!reserved) throw invalidated();
    } catch (error) {
      if (error instanceof ManagerCollaborationError) throw new ApprovalError("invalidated", error.message);
      throw error;
    }
    let state = this.lifecycle.find(record.id);
    if (!state) throw uncertain();
    try {
      let staged: NonNullable<Allocation["staged"]> = await prepareWorkerWorktree(record);
      if (plan.admission.managed?.heldCard) {
        const ownerIdentity = await this.board.triageOwner.checkoutIdentity(record.path);
        if (!ownerIdentity) throw invalidated();
        await verifyWorkerPreparation({ ...record, staged }).catch(() => { throw invalidated(); });
        staged = { ...staged, ownerIdentity };
      }
      const allocated = this.lifecycle.advance(state, { staged });
      if (!allocated) throw uncertain();
      state = allocated;
      const reauthorize = async () => {
        const admitted = await this.admit(request).catch(() => { throw invalidated(); });
        authorize?.();
        if (fingerprint(admitted) !== fingerprint(plan.admission)) throw invalidated();
        this.approval(request, expected);
      };
      let checkedClean = false;
      const readiness = await prepareProject({
        checkout: record.path, workspace: record.source.workspaceRoot, revision: record.source.revision, mode: plan.admission.mode,
        previousNpmRevisions: () => priorNpmRevisions(record.source, this.lifecycle.list().map(item => item.record)),
        recordNpmInstall: (inventory) => {
          if (!state) throw uncertain();
          this.lifecycle.npmInstalls.record(record.id, state.revision, inventory);
        },
        runApplication: (authorize, budget, progress) => verifyWorkerApplication({
          lifecycle: this.lifecycle, workerId: record.id, capacity: plan.admission.applicationCapacity,
          stage: "pre_assignment", authorize, budget, progress,
        }),
      }, async () => {
        await verifyWorkerPreparation(allocated.record);
        if (!checkedClean) {
          if (await inspectWorktreeRetention(allocated.record) !== "clean") throw invalidated();
          checkedClean = true;
        }
        await reauthorize();
      }, (progress) => {
        if (!state) throw uncertain();
        const updated = this.lifecycle.advance(state, { projectReadiness: progress });
        if (!updated) throw uncertain();
        state = updated;
      });
      if (readiness.status === "failed" || readiness.status === "interrupted") {
        throw preparationFailure(readiness);
      }
      const prepared = this.lifecycle.advance(state, { preparation: "ready" });
      if (!prepared) throw uncertain();
      state = prepared;
      const current = await this.plan(request).catch(refuseChangedPlan);
      if (current.scopeDigest !== expected) throw invalidated();
      await reauthorize();
      if (plan.admission.managed?.collaboration?.integration) {
        await this.verifyCollaborationInputs(plan.admission.managed).catch(() => { throw invalidated(); });
      }
      const jira = plan.admission.managed?.heldCard?.jira;
      const requireCommitted = Boolean(collaborative || jira);
      const verifyFinalSource = async (ready: Stored) => {
        const application = readiness.application;
        if (application) {
          try {
            if (application.status === "passed") {
              const latest = await workerApplicationSource(ready.record, "pre_assignment", requireCommitted);
              if (latest.fingerprint !== application.sourceIdentity) throw invalidated();
            } else {
              await workerApplicationGitState(ready.record, "pre_assignment", requireCommitted);
            }
          } catch {
            const detail = "The approved worker source changed before dispatch. The checkout and prior evidence were preserved.";
            const interrupted = this.lifecycle.advance(ready, { projectReadiness: {
              ...readiness, status: "interrupted", detail, application: { ...application, status: "interrupted", detail },
              phases: readiness.phases.map((phase) => phase.id === "verification" ? { ...phase, status: "failed", detail } : phase),
            } });
            if (interrupted) state = interrupted;
            throw invalidated();
          }
        } else if (requireCommitted) {
          await workerApplicationGitState(ready.record, "pre_assignment", true).catch(() => { throw invalidated(); });
        } else await verifyWorkerPreparation(ready.record);
      };
      if (!jira) await verifyFinalSource(state);
      const confirmReporting = plan.admission.managed && await reporting(plan.admission.managed, false);
      let importProof: HeldJiraImportProof | undefined;
      let reportingFailure: ApprovalError | undefined;
      const authorizeClaim = () => {
        authorize?.();
        try { confirmReporting?.(); } catch {
          reportingFailure = new ReportingAdmissionError("invalidated", "The reporting credential or grant changed. Verify the worker connector and request approval again.");
          throw reportingFailure;
        }
        const admission = this.finalAdmission(request, record.taskId);
        if (fingerprint(admission) !== fingerprint(plan.admission)) throw invalidated();
        if (importProof && (!admission.managed || !this.heldIntake(admission.managed, true, importProof))) throw invalidated();
        this.approval(request, expected);
        if (collaborative) this.store.managerCollaborations.requireCapacity(record.source.workspaceId,
          this.qualifyCollaborationBoard(record.source.workspaceId, collaborative));
        if (plan.admission.managed?.dailyPlan?.version === 2) {
          return requireDailyPlanBinding(this.store, this.database, this.board, plan.admission.managed);
        }
      };
      // Paired reviewers authorize the complete brief. Keep preparation diagnostics and local paths out of it.
      const brief = plan.admission.managed?.clientRequest ? plan.enrollment.brief : [
        plan.enrollment.brief, "Approved source revision: " + record.source.revision,
        ...(plan.admission.managed ? [
          "Prepared branch: " + record.branch,
          "Preparation: " + readiness.detail,
          ...(await supportsWorkspaceChecks(record) ? ["After committing, run node scripts/praxis-worker-checks.mjs <full-local-HEAD> with the pinned Node. Return the commit, printed receipt path and check log paths. Do not build in the reviewed checkout. For Rust-backed work, if this revision includes scripts/praxis-worker-native-checks.mjs, also run the same command with --native. Return the native receipt, including any qualification cause and repair action."] : []),
          ...(readiness.application?.status === "passed"
            ? ["Praxis completed and closed the pre-work application check."] : []),
          ...(readiness.application && (!collaborative || plan.admission.managed.collaboration?.integration)
            ? ["Commit the approved work and complete the Hermes handoff first. After the worker exits, Praxis can start a fresh owned application check and show its result in Manager."] : []),
        ] : []),
        ...(readiness.phases.some(({ id, status }) => id === "browser" && status === "completed")
          ? ["For Playwright commands, set PLAYWRIGHT_BROWSERS_PATH to " + join(record.path, workerBrowserDirectory)] : []),
        "Use the prepared checkout. Edit only the approved paths:",
        ...plan.enrollment.ownedPaths.map((path) => "- " + path),
      ].join("\n");
      const managed = plan.admission.managed;
      const held = managed?.heldCard;
      const intake = held && managed && this.heldIntake(managed);
      const checkoutIdentity = state.record.staged?.ownerIdentity;
      if (held && (!intake || !checkoutIdentity)) throw invalidated();
      const adoption = held && intake && checkoutIdentity ? await this.board.prepareHeldCardAdoption(record.id, {
        approval: expected, branch: record.branch, card: held.card, checkout: record.path, intakeKey: held.intakeKey,
        preparedKey: record.id, receiver: record.assignee, revision: record.source.revision, checkoutIdentity,
        title: intake.title, instructions: brief,
        body: ticketIntakeBody(intake),
      }) : undefined;
      const reconciliation = adoption && {
        operation: adoption.operation, digest: adoption.digest, approval: expected, card: adoption.scope.card,
        intakeKey: adoption.scope.intakeKey, branch: record.branch, checkoutIdentity: adoption.scope.checkoutIdentity,
      };
      if (jira) {
        if (!adoption) throw invalidated();
        importProof = await this.verifyHeldJira(managed, true);
        await verifyFinalSource(state);
      }
      let submitting;
      try {
        if (managed) submitting = this.store.claimPreparedManagerDispatch(state, brief, authorizeClaim, reconciliation);
        else {
          authorizeClaim();
          submitting = this.lifecycle.advance(state, { dispatch: "submitting" });
        }
      } catch (error) {
        if (error instanceof ApprovalError && error.code === "expired") throw error;
        throw reportingFailure ?? invalidated();
      }
      if (!submitting) throw invalidated();
      state = submitting;
      let receipt;
      if (adoption) {
        const adopted = await this.board.adoptPreparedWorktree(adoption);
        if ("denied" in adopted && managed?.dailyPlan && held && intake && this.matchesHeldCard(held, intake)) {
          const refused = this.store.settleDeclinedDailyPlanDispatch(state,
            eventIdSchema.parse(`event_${fingerprint([record.requestId, adoption.operation, adoption.digest, adopted.denied])}`));
          if (!refused) throw uncertain();
          state = refused;
          throw invalidated();
        }
        if (!("released" in adopted)) throw uncertain();
        receipt = { taskId: adopted.card, status: adopted.released };
      } else {
        receipt = await this.board.submitPreparedWorktree(scope(record), plan.task.title, brief);
      }
      const queued = this.lifecycle.advance(state, { dispatch: "queued", native: receipt });
      if (!queued) throw uncertain();
      return snapshot(queued.record);
    } catch (error) {
      if (state.record.dispatch === "submitting") {
        this.lifecycle.advance(state, { dispatch: "uncertain", retention: "unverified" });
        throw uncertain();
      }
      this.lifecycle.releaseReporting(record.requestId);
      const projectReadiness = state.record.projectReadiness;
      const stopped = this.lifecycle.advance(state, { preparation: "interrupted", retention: "unverified",
        ...(error instanceof WorkerCheckoutError && { admissionFailure: "checkout" as const }),
        ...(error instanceof ReportingAdmissionError && { admissionFailure: "reporting" as const }),
        ...(error instanceof ScopeChanged && { admissionFailure: "scope" as const }),
        ...(error instanceof ApprovalError && error.code === "expired" && { admissionFailure: "expired" as const }),
        ...(projectReadiness?.status === "preparing"
          ? { projectReadiness: stoppedReadiness(projectReadiness, "interrupted",
            "Project preparation was interrupted. Start a newly authorized worker session for a fresh checkout.") } : {}) });
      if (collaborative && stopped) this.reconcilePreparationReservation(stopped.record);
      if (error instanceof ApprovalError) throw error;
      throw new Error("Praxis could not prepare the approved worktree. See Overview for the retained allocation.");
    }
  }

  async dailyDispatchPreview(authorizeJournal?: () => void) {
    const preview = await readAuthoritativeDailyPlan(this.store, this.database, this.board, this.workers);
    if (authorizeJournal && preview?.journal) {
      const { scope, entries } = preview.journal;
      authorizeJournal();
      preview.view.journal = this.store.dailyPlanJournal.observe(scope, entries, () => {
        authorizeJournal();
        this.store.workspaces.requireSelected(scope.workspaceId);
      });
    }
    return preview;
  }

  confirmDailyDispatch(draft: DailyDispatchDraft) {
    if (!this.workers?.matches(draft.profile)) throw invalidated();
    requireDailyPlanScope(this.store, this.database, this.board, draft.planned, { ...draft, card: draft.heldTicket.nativeId });
  }

  reconcileDailyDispatch(request: Request, expected?: string): RuntimeSessionSnapshot | undefined {
    const managed = this.managed(request);
    if (!managed?.dailyPlan || !this.authorizesLocal(request)) return;
    const { heldCard } = managed;
    const worker = this.lifecycle.findRequest(managed.requestId)?.record;
    const reservation = this.store.dailyPlanReservations.get(managed.requestId);
    if (!heldCard || !worker?.adoption || !reservation || (expected && worker.scopeDigest !== expected) ||
        worker.board !== this.board.worktreeBoard || worker.source.workspaceId !== managed.workspaceId ||
        worker.adoption.card !== heldCard.card || worker.adoption.intakeKey !== heldCard.intakeKey || !this.heldIntake(managed)) return;
    if (reservation.phase === "reconciled") {
      const native = reservation.proof.native;
      if (native?.card === heldCard.card && native.workerId === worker.id) {
        return { ...snapshot(worker), status: native.outcome === "failed" ? "failed" : "completed" };
      }
    } else if (worker.native?.taskId === heldCard.card) {
      return snapshot(worker);
    }
  }

  async refreshDailyDispatch() {
    const selected = this.store.workspaces.snapshot().selected;
    if (!selected) return;
    const requireScope = () => { this.store.workspaces.requireSelected(selected.id); };
    for (const managed of this.store.managerDelegations.forWorkspace(selected.id, true)) {
      if (!managed.dailyPlan) continue;
      const hold = this.store.dailyPlanReservations.get(managed.requestId);
      if (!hold || hold.phase === "reconciled") continue;
      const worker = this.lifecycle.findRequest(managed.requestId);
      if (worker?.record.source.workspaceId !== selected.id) continue;
      requireScope();
      const checked = await this.reconcile(worker, requireScope);
      if (!checked.record.native && !mayBeAlive(checked.record.ownerPid) &&
          ["submitting", "uncertain"].includes(checked.record.dispatch)) await this.replayDailyDispatch(checked, managed, requireScope);
    }
    requireScope();
  }

  private async replayDailyDispatch(current: Stored, managed: ManagedDelegation, requireScope: () => void) {
    const record = current.record;
    const { adoption, preparedBrief } = record;
    const held = managed.heldCard;
    if (!held || !adoption || !preparedBrief) return;
    const approved = () => confirmedTaskApproval(this.store, record.requestId, record.scopeDigest, Date.now(), "task.delegate", true);
    const request = approved();
    if (!request) return;
    try {
      const intake = this.heldIntake(managed);
      if (!intake || !this.matchesHeldCard(held, intake)) return;
      const plan = await this.plan(request);
      if (plan.scopeDigest !== record.scopeDigest || plan.board !== record.board) return;
      const confirmReporting = await observeWorkerScope(managed, this.workers, this.lifecycle,
        () => this.readGrants(readFileSync(this.authorityFile, "utf8")), this.operatorDigest, true);
      const descriptor = await this.board.prepareHeldCardAdoption(adoption.operation, {
        approval: record.scopeDigest, branch: record.branch, card: held.card, checkout: record.path, intakeKey: held.intakeKey,
        preparedKey: record.id, receiver: record.assignee, revision: record.source.revision, checkoutIdentity: adoption.checkoutIdentity,
        title: intake.title, instructions: preparedBrief, body: ticketIntakeBody(intake),
      });
      if (descriptor.operation !== adoption.operation || descriptor.digest !== adoption.digest) return;
      if (await this.board.observePreparedWorktree(scope(record))) return; // A late owner receipt gets read back without replay.
      const observedCheckout = await verifyWorkerPreparation(record);
      if (!record.staged || !record.staged.ownerIdentity ||
          fingerprint({ ...observedCheckout, ownerIdentity: record.staged.ownerIdentity }) !== fingerprint(record.staged) ||
          await inspectWorktreeRetention(record) !== "clean") return;
      requireScope();
      const fresh = this.finalAdmission(request, record.taskId);
      if (fingerprint(fresh) !== fingerprint(plan.admission) || !approved() || !this.matchesHeldCard(held, intake)) return;
      requireDailyPlanBinding(this.store, this.database, this.board, managed, record.requestId);
      confirmReporting();
      const claimed = this.lifecycle.advance(current, { ownerPid: process.pid, dispatch: "uncertain" });
      if (!claimed) return;
      const reply = await this.board.adoptPreparedWorktree(descriptor);
      if ("released" in reply) this.lifecycle.advance(claimed, { dispatch: "queued", native: { taskId: reply.card, status: reply.released } });
      if ("denied" in reply && this.matchesHeldCard(held, intake)) {
        this.store.settleDeclinedDailyPlanDispatch(claimed,
          eventIdSchema.parse(`event_${fingerprint([record.requestId, adoption.operation, adoption.digest, reply.denied])}`));
      }
    } catch { /* The same exact approval remains held when recovery is inconclusive. */ }
  }

  private reconcileDailyPlan(managed: ManagedDelegation, proof: NonNullable<Allocation["adoption"]>,
    native: NonNullable<Parameters<OperationalStore["dailyPlanReservations"]["reconcile"]>[1]["native"]>) {
    if (!managed.dailyPlan) return;
    const ledger = this.store.dailyPlanReservations;
    const reservation = ledger.get(managed.requestId);
    if (!reservation || reservation.phase === "reconciled") return;
    ledger.reconcile(managed.requestId, { disposition: "completed", native,
      evidenceId: eventIdSchema.parse(`event_${fingerprint([managed.requestId, proof, native])}`) });
  }

  get reportingBoard() { return this.board; }

  telemetry(managed: ManagedDelegation, after: number, limit: number, runId?: string) {
    this.store.workspaces.requireSelected(managed.workspaceId);
    const record = this.lifecycle.findRequest(managed.requestId)?.record;
    if (!record?.native || record.board !== this.board.worktreeBoard || record.taskId !== managed.taskId ||
        record.sessionId !== managed.sessionId || record.assignee !== managed.profile.name ||
        !this.workers?.matches(managed.profile)) return;
    return this.board.workerTelemetry?.(scope(record), after, limit, runId);
  }

  list() {
    return this.scanning ??= this.observe().finally(() => { this.scanning = undefined; });
  }

  // Recheck the exact native claim without reconciliation, dispatch, or reporting changes.
  async observeAttempt(workspaceId: AttemptPreference["workspaceId"], requestId: AttemptPreference["requestId"]):
    Promise<AttemptObservation | undefined> {
    const stored = this.lifecycle.findRequest(requestId);
    if (!stored || stored.record.source.workspaceId !== workspaceId ||
        this.store.workspaces.snapshot().selected?.id !== workspaceId) return;
    const { record, revision } = stored;
    const live = record.native ? await this.board.observePreparedWorktree(scope(record)) : undefined;
    if (this.lifecycle.findRequest(requestId)?.revision !== revision) return;
    return attemptObservation(requestId, live);
  }

  requestResume(input: BeginResume, verify: () => void) {
    return this.resumes.request(input, verify);
  }

  reconcilePreparedAction(request: Request) {
    return request.action.kind === "task.resume" ? this.resumes.reconcile(request) : undefined;
  }

  reconcileReviewedStop(request: Request) {
    return this.stops.observe(request);
  }

  reconcileReviewedMessage(request: Request) {
    return this.messages.observe(request);
  }

  async refreshManaged(workspaceId: Allocation["source"]["workspaceId"], preferredPlan?: string): Promise<void> {
    const requireScope = () => { this.store.workspaces.requireSelected(workspaceId); };
    requireScope();
    await this.grants();
    const collaborations = this.store.managerCollaborations;
    const requests = new Set([
      ...this.store.managerDelegations.forWorkspace(workspaceId, true).map(({ requestId }) => requestId),
      ...collaborations.reservedRequests(workspaceId),
      ...collaborations.plans(workspaceId, preferredPlan).flatMap(({ id }) =>
        collaborations.attempts(id).map(({ requestId }) => requestId)),
    ]);
    let index = 0;
    for (const requestId of requests) {
      if (index && index % 8 === 0) {
        await yieldToHost();
        await this.grants();
        if (this.closing) throw new Error("The worker history is closing.");
      }
      index++;
      requireScope();
      const current = this.lifecycle.findRequest(requestId);
      const request = delegationRequest(this.store, requestId);
      if (current?.record.source.workspaceId === workspaceId && request && this.managed(request)) {
        await this.reconcile(current, requireScope);
      }
    }
    requireScope();
  }

  private requireResultScope(record: Allocation, managed: ManagedDelegation) {
    const checkout = this.store.workspaces.registeredCheckout(managed.workspaceId, managed.repositoryId, managed.checkoutId);
    if (!checkout || fingerprint(checkout) !== managed.checkoutIdentity || record.source.workspaceId !== managed.workspaceId ||
        record.board !== this.board.worktreeBoard) throw invalidated();
  }

  private reconcilePreparationReservation(record: Allocation) {
    const collaborations = this.store.managerCollaborations;
    if (["preparing", "interrupted"].includes(record.projectReadiness?.status ?? "") || this.lifecycle.applications.preventsCleanup(record.id)) {
      collaborations.retainReservation(record.requestId, "Preparation resource ownership is unverified. The checkout and slot are retained.");
      return;
    }
    collaborations.settle(record.requestId, "failed", "Preparation ended before native dispatch. Request a new approved attempt.");
  }

  private async verifyCollaborationInputs(managed: ManagedDelegation) {
    const integration = managed.collaboration?.integration;
    if (!integration) return;
    for (const input of integration) {
      const prior = this.lifecycle.findRequest(input.requestId)?.record;
      const enrollment = this.store.managerDelegations.request(input.requestId);
      if (!prior || !enrollment?.collaboration || enrollment.workspaceId !== managed.workspaceId ||
          enrollment.collaboration.planId !== managed.collaboration?.planId) throw invalidated();
      this.requireResultScope(prior, enrollment);
      const observed = await this.board.observePreparedWorktree(scope(prior));
      if (!observed?.workerSettled || observed.outcome !== "completed" || observed.taskId !== input.handoff.nativeTaskId ||
          observed.runId !== input.handoff.runId) throw invalidated();
    }
  }

  private async recordCollaborationHandoff(record: Allocation, managed: ManagedDelegation, native: NonNullable<NativeEvidence>,
    requireScope?: () => void): Promise<CollaborationHandoff | undefined> {
    const collaborations = this.store.managerCollaborations;
    const prior = collaborations.attempt(record.requestId);
    if (prior?.phase === "settled") {
      return prior.handoff?.runId === native.runId && prior.handoff?.nativeTaskId === native.taskId ? prior.handoff : undefined;
    }
    if (prior?.phase !== "reserved" || !native.runId || !native.workerSettled || native.outcome !== "completed") return;
    let handoff: CollaborationHandoff | undefined;
    try {
      this.requireResultScope(record, managed);
      const { head, changes } = await collaborationWorkerChanges(record, managed.ownedPaths, true);
      const source = await workerApplicationSource(record, "post_work", true);
      if (source.head !== head) throw invalidated();
      const recordedAt = new Date().toISOString();
      const reported = native.collaboration;
      const entries: CollaborationEntry[] = [
        ...(reported?.facts ?? []).map((text) => ({ kind: "fact" as const, text, recordedAt })),
        ...(reported?.decisions ?? []).map((text) => ({ kind: "decision" as const, text, recordedAt })),
        ...(reported?.messages ?? []).map((text) => ({ kind: "message" as const, text, recordedAt })),
        ...(reported?.evidence ?? []).map((text) => ({ kind: "evidence" as const, text, recordedAt })),
      ];
      handoff = { runId: native.runId, nativeTaskId: native.taskId, commit: head, sourceIdentity: source.fingerprint, changes, entries };
    } catch { /* A terminal native response alone does not qualify the source. */ }
    const fresh = await this.board.observePreparedWorktree(scope(record));
    if (!fresh?.workerSettled || fresh.outcome !== "completed" || fresh.taskId !== native.taskId || fresh.runId !== native.runId) return;
    requireScope?.();
    this.requireResultScope(record, managed);
    collaborations.settle(record.requestId, handoff ? "settled" : "failed",
      handoff ? "The exact scoped worker commit is ready for integration review."
        : "The worker did not provide one clean commit within the approved paths. Its checkout was retained.", handoff);
    return collaborations.attempt(record.requestId)?.handoff;
  }

  async retryVerification(requestId: Allocation["requestId"], workspaceId: Allocation["source"]["workspaceId"], runId: string) {
    this.store.workspaces.requireSelected(workspaceId);
    await this.grants();
    const request = delegationRequest(this.store, requestId);
    const managed = request && this.managed(request);
    const state = this.lifecycle.findRequest(requestId);
    if (!managed || managed.workspaceId !== workspaceId || !state || state.record.result?.runId !== runId
        || !canRetryVerification(state.record.result) || ["removing", "removed"].includes(state.record.retention)
        || this.lifecycle.applications.preventsCleanup(state.record.id)) throw invalidated();
    const native = await this.board.observePreparedWorktree(scope(state.record));
    this.store.workspaces.requireSelected(workspaceId);
    this.requireResultScope(state.record, managed);
    if (!native || native.runId !== runId || !this.scheduleResult(state, managed, native, true)) {
      throw new ApprovalError("invalidated", "Retry requires the same verified settled worker and its retained checkout.");
    }
  }

  private scheduleResult(state: Stored, managed: ManagedDelegation, native: NonNullable<NativeEvidence>, retry = false): boolean {
    if (!native.runId || !native.workerSettled || native.outcome !== "completed" ||
        !["done", "archived"].includes(native.status) || !state.record.staged) return false;
    const latest = state.record.result;
    if (this.verifying.has(state.record.id) ||
        (latest?.runId === native.runId && !(retry && canRetryVerification(latest)))) return false;
    const started = {
      runId: native.runId, attempt: latest?.runId === native.runId ? (latest.attempt ?? 1) + 1 : 1,
      status: "verifying" as const, detail: "Checking the exact settled worker's changes.",
      ownerPid: process.pid, ...(native.summary && { summary: native.summary }),
      ...(retry && latest?.sourceIdentity && { sourceIdentity: latest.sourceIdentity }),
    };
    const claim = this.lifecycle.advance(state, { result: started });
    if (!claim) return false;
    const record = claim.record;
    let receipt: NonNullable<Allocation["result"]>["application"];
    const remember = (change: Partial<NonNullable<Allocation["result"]>>) => {
      if (change.application) receipt = change.application;
      if (this.closing) return;
      const current = this.lifecycle.find(record.id);
      if (!current?.record.result || current.record.result.runId !== started.runId ||
          current.record.result.attempt !== started.attempt || current.record.result.ownerPid !== process.pid) return;
      this.lifecycle.advance(current, { result: { ...current.record.result, ...change } });
    };
    const verify = async () => {
      // Only report the proof currently being checked, never a provider's exception or raw path.
      const applicationCheck = "The application owner or its verification inputs could not be confirmed.";
      const sourceCheck = "The worker source could not be read.";
      const unavailable = "The settled native attempt is unavailable.";
      let proof = applicationCheck;
      const authorize = async () => {
        proof = "The verification host is closing.";
        if (this.closing) throw invalidated();
        proof = unavailable;
        const fresh = await this.board.observePreparedWorktree(scope(record));
        if (!fresh) throw invalidated();
        proof = "The settled native attempt no longer matches the approved task, run or completion.";
        if (fresh.taskId !== native.taskId || fresh.runId !== started.runId ||
            !fresh.workerSettled || fresh.outcome !== "completed" || fresh.status !== native.status) throw invalidated();
        proof = "The selected workspace could not be confirmed.";
        if (retry) this.store.workspaces.requireSelected(managed.workspaceId);
        proof = "Checkout authority could not be confirmed.";
        this.requireResultScope(record, managed);
        if (managed.collaboration?.integration) {
          proof = "The reviewed collaboration inputs could not be confirmed.";
          await this.verifyCollaborationInputs(managed);
        }
        proof = applicationCheck;
      };
      try {
        await authorize();
        const integration = managed.collaboration?.integration;
        proof = sourceCheck;
        const source = await workerApplicationSource(record, "post_work", Boolean(integration));
        proof = "The worker source no longer matches the original verification.";
        if (retry && latest?.sourceIdentity && latest.sourceIdentity !== source.fingerprint) throw invalidated();
        proof = "The worker changes could not be confirmed against the approved paths.";
        let changedPaths: string[];
        if (integration) {
          const combined = await collaborationWorkerChanges(record, managed.ownedPaths, false);
          const reviewed = integration.flatMap(({ handoff }) => handoff.changes).sort((first, second) =>
            first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
          if (combined.head !== source.head || fingerprint(combined.changes) !== fingerprint(reviewed)) {
            remember({ status: "review_required", detail: "The combined checkout differs from the exact reviewed worker commits. It was retained." });
            return;
          }
          changedPaths = combined.changes.map(({ path }) => path);
        } else changedPaths = await workerChangedPaths(record, managed.ownedPaths);
        remember({ sourceIdentity: source.fingerprint, changedPaths });
        proof = applicationCheck;
        const deadline = performance.now() + 120_000;
        const application = await verifyWorkerApplication({
          lifecycle: this.lifecycle, workerId: record.id, capacity: (await readSettings(settingsPath()).catch(() => undefined))?.workerApplicationCapacity ?? 2,
          stage: "post_work", sourceIdentity: source.fingerprint, authorize,
          budget: applicationBudget(deadline, "verification"),
          progress: (receipt) => remember({ application: receipt }),
        });
        receipt = application;
        await authorize();
        proof = sourceCheck;
        const finalSource = await workerApplicationSource(record, "post_work");
        proof = "The worker source no longer matches the original verification.";
        if (finalSource.fingerprint !== source.fingerprint) throw invalidated();
        const verified = application.status === "passed";
        remember({
          status: verified ? "complete" : "review_required", application,
          detail: verified ? "The settled worker's approved changes passed owned application verification." : application.detail,
        });
      } catch (error) {
        const cleanup = receipt?.cleanup === "closed" ? " Application cleanup closed." : "";
        const retryable = canRetryVerification({ ...started, status: "review_required", application: receipt });
        const next = receipt?.cleanup === "unverified"
          ? "Application cleanup is unverified. Confirm the application owner has stopped before proceeding."
          : proof === unavailable && retryable
            ? "Refresh the board, confirm the original attempt, then retry verification on the same run."
            : "Review the original run and its approved checkout before continuing.";
        const detail = error instanceof UntrackedWorkerFilesError && !receipt
          ? "Untracked files remain in the worker checkout. Commit approved source changes or move generated files to the workspace artifacts folder, then retry verification."
          : proof + " The checkout was retained." + cleanup + " " + next;
        remember({ status: "review_required", detail, ...(receipt && { application: receipt }) });
      }
    };
    this.verifying.set(record.id, verify().catch(() => {}).finally(() => { this.verifying.delete(record.id); }));
    return true;
  }

  private async observe() {
    let grants = await this.grants();
    const rows = [];
    // The board uses synchronous SQLite reads, even behind its async API.
    // Yield between groups and re-read any later allocation before acting.
    for (const [index, snapshot] of this.lifecycle.list().entries()) {
      if (index && index % 8 === 0) {
        await yieldToHost();
        grants = await this.grants();
        if (this.closing) throw new Error("The worker history is closing.");
      }
      const initial = index < 8 ? snapshot : this.lifecycle.find(snapshot.record.id);
      if (!initial || initial.record.requestId !== snapshot.record.requestId) continue;
      const prior = initial.record;
      const request = this.store.getEvent(prior.requestId);
      if (request?.details?.type !== "action_request") continue;
      const { actorId } = request.details;
      const local = delegationRequest(this.store, prior.requestId);
      const managed = local && this.managed(local);
      if (managed) {
        if (this.store.workspaces.snapshot().selected?.id !== prior.source.workspaceId) continue;
      } else if (!grants.some((grant) => grant.principalId === actorId &&
            grant.taskIds.includes(prior.taskId) && grant.actionKinds.includes("task.delegate"))) continue;
      const collaboration = managed?.collaboration;
      const requireScope = collaboration ? () => { this.store.workspaces.requireSelected(prior.source.workspaceId); } : undefined;
      let observed;
      let nativeReceipt: NativeEvidence;
      try {
        observed = await this.reconcile(initial, requireScope, receipt => { nativeReceipt = receipt; });
        requireScope?.();
      } catch (error) {
        if (requireScope && error instanceof WorkspaceRegistryError) continue;
        throw error;
      }
      const record = observed.record;
      const plan = collaboration && this.store.managerCollaborations.plan(record.source.workspaceId, collaboration.planId);
      const role = plan && [plan.coordinator, ...plan.workers].find(({ id }) => id === collaboration?.roleId);
      const attempt = role && this.store.managerCollaborations.attempt(record.requestId);
      const currentResult = currentVerification(record);
      // Prior owner identities permit exact readback on the configured board, never reconciliation or cleanup.
      if (!nativeReceipt && managed && record.board !== this.board.worktreeBoard && record.native?.taskId) {
        nativeReceipt = await this.board.observePreparedWorktree(scope(record));
        if (this.store.workspaces.snapshot().selected?.id !== prior.source.workspaceId ||
            this.lifecycle.find(record.id)?.revision !== observed.revision) continue;
      }
      const usage = managed && managed.workspaceId === record.source.workspaceId && managed.taskId === record.taskId &&
        managed.sessionId === record.sessionId && managed.profile.name === record.assignee
        ? this.savedWorkerUsage(record, nativeReceipt) : undefined;
      const retired = this.lifecycle.workload(record, nativeReceipt) === "history";
      const stopped = nativeReceipt?.runId && nativeReceipt.workerSettled && this.stops.confirmedStop(record, nativeReceipt.runId);
      const stopPending = Boolean(record.adoption && nativeReceipt?.activeRunId &&
        !this.stops.runForReview(record, nativeReceipt.activeRunId));
      const overview = record.admissionFailure === "checkout" &&
        !verifiedPreDispatchFailure(this.store, record.source.workspaceId, this.board.worktreeBoard, record)
        ? { view: "attention" as const, reason: "Checkout ownership is unverified. Reconnect and inspect the original approval." }
        : preparedView(record, nativeReceipt, { retired, stopped: Boolean(stopped), stopPending });
      rows.push({ taskId: record.taskId, sessionId: record.sessionId, snapshot: overviewSnapshot(record, nativeReceipt), retired,
        overview, usage, managedWorkspace: managed ? prior.source.workspaceId : undefined,
        ...(managed && { attempt: attemptObservation(record.requestId, nativeReceipt) }), worktree: {
        preparation: record.preparation, retention: record.retention, revision: record.source.revision, branch: record.branch,
        projectReadiness: record.projectReadiness,
        ...(currentResult && { verification: { runId: currentResult.runId, status: currentResult.status, detail: currentResult.detail } }),
        ...(plan && role && attempt && { collaboration: {
          objective: plan.objective, role: role.name, integrationOwner: plan.coordinator.name, attempt: attempt.number,
          phase: attempt.phase, detail: currentResult?.detail ?? attempt.detail, runId: record.native?.runId,
          commit: record.native?.runId === attempt.handoff?.runId && record.dispatch === "settled" ? attempt.handoff?.commit : undefined,
          application: currentResult?.application,
        } }),
      } });
    }
    const selected = rows.some(({ managedWorkspace }) => managedWorkspace)
      ? this.store.workspaces.snapshot().selected?.id : undefined;
    return rows.filter(({ managedWorkspace }) => !managedWorkspace || managedWorkspace === selected);
  }

  private async reconcile(initial: Stored, requireScope?: () => void, onObservation?: (receipt: NativeEvidence) => void): Promise<Stored> {
    let state = initial;
    const save = (change: Parameters<typeof this.lifecycle.advance>[1]) => {
      requireScope?.();
      if (Object.entries(change).every(([key, value]) => JSON.stringify(state.record[key as keyof Allocation]) === JSON.stringify(value))) return true;
      const updated = this.lifecycle.advance(state, change);
      state = updated ?? this.lifecycle.find(state.record.id) ?? state;
      return updated !== undefined;
    };
    const record = initial.record;
    const managed = record.preparedBrief || record.dispatch === "unsubmitted"
      ? this.store.managerDelegations.request(record.requestId) : undefined;
    const collaborative = managed?.collaboration;
    if (record.retention === "removed" || record.board !== this.board.worktreeBoard) return state;
    if (record.retention === "removing") {
      return mayBeAlive(record.ownerPid) ? state : this.retention.recoverRemoval(state, requireScope);
    }
    if (record.preparation === "preparing") {
      if (mayBeAlive(record.ownerPid)) return state;
      const staged = await verifyWorkerPreparation(record).catch(() => undefined);
      const projectReadiness = record.projectReadiness;
      save({ preparation: staged && !projectReadiness ? "ready" : "interrupted", retention: "unverified", staged,
        ...(projectReadiness?.status === "preparing"
          ? { projectReadiness: stoppedReadiness(projectReadiness, "interrupted",
            "The previous owner stopped during preparation. Start a newly authorized worker session for a fresh checkout.") } : {}) });
      if (collaborative && state.record.dispatch === "unsubmitted") this.reconcilePreparationReservation(state.record);
      return state;
    }
    if (record.dispatch === "unsubmitted") {
      if (record.preparation === "interrupted" || !mayBeAlive(record.ownerPid)) {
        this.lifecycle.releaseReporting(record.requestId);
        save({ retention: "unverified" });
        if (collaborative && state.record.dispatch === "unsubmitted") this.reconcilePreparationReservation(state.record);
      }
      return state;
    }
    if (record.dispatch === "submitting" && mayBeAlive(record.ownerPid)) return state;

    const observed = await this.board.observePreparedWorktree(scope(record));
    if (!observed) {
      save({ retention: "unverified", resumeReview: undefined });
      return state;
    }
    const { release, workerSettled, summary, collaboration: reported, attempts, board: _board,
      blockLoop, triage, blockedQuestion, triageQuestionUncertain, ...native } = observed;
    const recovery = blockedQuestion ?? triage;
    const reason = recovery?.reason ?? summary;
    const expectedCard = managed && originalResumeCard(this.store, record, managed, this.board.intakeBoard);
    let resumeReview: Allocation["resumeReview"];
    const repeated = native.status === "triage" && native.runId && workerSettled && blockedQuestion
      ? repeatedBlockingQuestion(this.store, record, Number(native.runId), blockedQuestion) : undefined;
    const blocking = (native.status === "blocked" || repeated?.evidence) && native.runId ? blockedQuestion : undefined;
    const blockingQuestion = blocking && workerSettled && unansweredBlockingQuestion(this.store, record, Number(native.runId), blocking);
    const mayReview = native.status === "triage" && blockLoop ||
      (blocking && (blockingQuestion || proposedBlockingAnswer(this.store, this.board, record, Number(native.runId), blocking)));
    if (managed && mayReview && native.runId && workerSettled && reason) {
      const owner = await this.board.triageOwner.recoveryCapability();
      const originalScope = expectedCard && recovery && recovery.title === expectedCard.title && recovery.body === expectedCard.body &&
        recovery.maxRetries === 1;
      const verified = originalScope && matchesResumeProfile(this.store, managed, this.workers);
      let unavailable: string | undefined;
      if (triageQuestionUncertain || (repeated && !repeated.evidence)) {
        unavailable = "The exact triage question and its unchanged checkpoint could not be verified.";
      } else if (!owner.available || (blocking && (!owner.answers || (blocking.checkpoint && !owner.checkpointAnswers) ||
          (repeated && !owner.triageAnswers)))) {
        unavailable = "Install the reviewed Hermes recovery upgrade in System health.";
      } else if (!verified) {
        unavailable = "The original prepared card or worker profile could not be verified.";
      }
      resumeReview = { role: record.assignee, runId: native.runId, reason,
        ...(unavailable && { unavailable }), ...(verified && blockingQuestion && { blockingQuestion }) };
    }
    const settledFailure = Boolean(collaborative && workerSettled && native.outcome === "failed" && native.status !== "triage");
    const dailyFailure = managed?.dailyPlan?.version === 2 && workerSettled && native.outcome === "failed" &&
      ["blocked", "done", "archived"].includes(native.status);
    const settled = ["done", "archived"].includes(native.status) || settledFailure || dailyFailure;
    const retention = native.status === "review" ? "review"
      : !settled ? "active" : (record.retention === "active" || record.retention === "unverified") ? "review" : record.retention;
    const blocked = settledBlock(observed);
    if (!save({ native: blocked ? { ...native, blocked } : native, resumeReview, dispatch: settled ? "settled" : "queued", retention })) return state;
    onObservation?.(observed);
    if (settled && workerSettled) this.lifecycle.releaseReporting(record.requestId);
    else if (workerSettled && native.status === "blocked" && native.outcome === "failed" && native.runId) {
      const stop = this.stops.confirmedStop(state.record, native.runId);
      if (stop) this.lifecycle.releaseStoppedReporting(state, stop);
    }
    if (managed?.dailyPlan && settled && workerSettled && (native.outcome === "completed" || dailyFailure) &&
        record.adoption?.card === native.taskId && native.runId) {
      const interval = attempts?.find(entry => entry.runId === native.runId);
      const priorAttempts = attempts?.flatMap(({ runId, startedAt, endedAt }) =>
        runId !== native.runId && endedAt ? [{ runId, startedAt, endedAt }] : []);
      this.reconcileDailyPlan(managed, record.adoption,
        { card: native.taskId, runId: native.runId, workerId: record.id,
          ...(dailyFailure && { outcome: "failed" }),
          ...(managed.dailyPlan.version === 2 && priorAttempts?.length && { priorAttempts }),
          ...(interval && { startedAt: interval.startedAt, ...(interval.endedAt && { endedAt: interval.endedAt }) }) });
    }
    if (dailyFailure) return state;
    if (settledFailure) {
      this.store.managerCollaborations.settle(record.requestId, "failed", "The exact native worker settled without a successful handoff. Request a new approved attempt.");
      return state;
    }
    let retainedSource: string | undefined;
    if (collaborative && managed && !collaborative.integration) {
      const handoff = await this.recordCollaborationHandoff(state.record, managed, { ...native, workerSettled, release, summary,
        collaboration: reported }, requireScope);
      if (!handoff) return state;
      retainedSource = handoff.sourceIdentity;
    } else if (record.preparedBrief) {
      if (collaborative && workerSettled && native.outcome === "completed") {
        this.store.managerCollaborations.settle(record.requestId, "settled", "The integration owner settled. Follow the combined verification result.");
      }
      const result = state.record.result;
      if (result?.runId === native.runId && result?.status === "verifying" && !mayBeAlive(result.ownerPid) &&
          !this.lifecycle.applications.preventsCleanup(record.id)) {
        save({ result: { ...result, status: "interrupted", detail: "Verification was interrupted. The checkout and its evidence were retained." } });
      }
      if (managed) this.scheduleResult(state, managed, { ...native, workerSettled, release, summary });
      if (state.record.result?.status !== "complete" || state.record.result.runId !== native.runId) return state;
      retainedSource = state.record.result.sourceIdentity;
    }
    const mergedRelease = state.record.mergedRelease;
    const requireRetentionScope = mergedRelease ? () => {
      requireScope?.();
      this.readGrants(readFileSync(this.authorityFile, "utf8"));
      this.store.workspaces.requireSelected(record.source.workspaceId);
      if (retainedSource !== mergedRelease.sourceIdentity || observed.status !== "archived" || !observed.workerSettled ||
          this.verifiedReleaseArchive(state.record, mergedRelease.sourceIdentity)?.requestId !== mergedRelease.archiveRequestId) throw invalidated();
    } : requireScope;
    if (mergedRelease) {
      try { requireRetentionScope?.(); }
      catch { return state; }
    }
    return this.retention.apply(state, observed, { managed: Boolean(managed), retainedSource, requireScope: requireRetentionScope,
      requireNpmAuthority: () => {
        const grants = this.readGrants(readFileSync(this.authorityFile, "utf8"));
        if (managed) return;
        const details = this.store.getEvent(record.requestId)?.details;
        if (details?.type !== "action_request" || !grants.some((grant) => grant.principalId === details.actorId &&
            grant.taskIds.includes(record.taskId) && grant.actionKinds.includes("task.delegate"))) throw invalidated();
      },
    });
  }
}

export async function hermesWorktreesFromEnv(workers?: WorkerProfileAuthority, workflows?: ManagerWorkflow, jiraAdmission?: ReadHeldJiraAdmission,
  reviewedRuntime?: () => ReviewedWorkerRuntime | null | undefined, proveShared?: ProveSharedManagerReview,
  proveHeldJiraImport?: VerifyHeldJiraImport) {
  const { PRAXIS_HERMES_WORKTREES_FILE: file, PRAXIS_MCP_CONFIG_FILE: authorityFile, PRAXIS_OPERATOR_TOKEN_DIGEST: operatorDigest,
    PRAXIS_KANBAN_HERMES_HOME: home, PRAXIS_KANBAN_HERMES_RUNTIME_HOME: runtimeHome, PRAXIS_KANBAN_BOARD: board,
    PRAXIS_KANBAN_HERMES_RELEASE_ROOT: releaseRoot } = process.env;
  if ((!file && !workers) || (file && !isAbsolute(file)) || !authorityFile || !operatorDigest || !home) return;
  const { database } = mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile, "utf8")));
  const kanban = new HermesKanban({ executable: process.env.PRAXIS_KANBAN_HERMES_BIN ?? "hermes", home, runtimeHome, board, releaseRoot, reviewedRuntime });
  return new HermesWorktreeService(file ? resolve(file) : undefined, resolve(authorityFile), resolve(database), operatorDigest, kanban, workers, workflows,
    jiraAdmission, proveShared, proveHeldJiraImport);
}
