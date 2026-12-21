import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { initializeMcpClients, McpClients } from "./mcp-clients.js";
export type { McpClient, McpClientAudit, McpClientGrant, McpClientNote, McpPermission } from "./mcp-clients.js";
export { fenceIdleManagedMcpOperations } from "./managed-mcp-upgrade.js";
import { DailyPlanReservations, initializeDailyPlanReservations } from './daily-plan-reservations.js';
import { DailyPlanJournal, initializeDailyPlanJournal } from "./daily-plan-journal.js";
export type { DailyDecisionObservation, DailyPlanRevision } from "./models/daily-plan-journal.model.js";
export { planResourceScope, planResourceConflict } from './daily-plan-reservations.js';
export type { PlanResourceScope, ReservationRequest } from './daily-plan-reservations.js';
import { ActivityOperations, initializeActivityOperations } from "./activity-operations.js";
import { DesktopRequests } from "./desktop-requests.js";
import { DesktopPresentation, initializeDesktopPresentation } from "./desktop-presentation.js";
export { desktopPresentationSchema, desktopTargetSchema } from "./desktop-presentation.js";
export type { DesktopPresentationRequest } from "./desktop-presentation.js";
import { initializeWorkspaceStorageReviews, WorkspaceStorageReviews } from "./workspace-storage-review.js";
export type { StorageReviewReceipt } from "./workspace-storage-review.js";
import { initializeIntake, TicketIntakeLedger } from "./ticket-intake.js";
import {
  actionIdSchema,
  contractVersion,
  eventIdSchema,
  eventSchema,
  sessionIdSchema,
  sessionSchema,
  taskIdSchema,
  taskSchema,
  usageIdSchema,
  usageSchema,
} from "@praxis/contracts";
import type { Event, Session, Task, Usage } from "@praxis/contracts";
import type { ZodType } from "zod";
import { z } from "zod";
import { initializeManagement, ManagementQueue } from "./management.js";
import { initializeTicketForecasts, TicketForecasts } from "./ticket-forecasts.js";
import { CompletionActuals } from "./completion-actuals.js";
export { TicketForecasts } from "./ticket-forecasts.js";
import { initializeWorkspaces, WorkspaceRegistry, WorkspaceRegistryError } from "./workspaces.js";
export { systemHealthCheckIdSchema } from "./workspace-health.js";
export type { SystemHealthCheck } from "./workspace-health.js";
import { initializeWorkerWorktrees, WorkerWorktrees } from "./worker-worktrees.js";
import type { WorkerCardAdoption } from "./models/worker-worktrees.model.js";
export type {
  ManagedWorkerResult,
  WorkerArchiveRequest,
  WorkerMessageRequest,
  WorkerReviewManager,
  WorkerStopRequest,
  WorkerWorktreeRecord,
} from "./models/worker-worktrees.model.js";
export { workerDispatchScope } from "./worker-worktrees.js";
import { initializeProviderInvestigations, ProviderInvestigations, InvestigationStoreError } from "./provider-investigation.js";
import { WorkspaceRelocationConflict } from "./workspace-relocations.js";
import { initializeManagerDelegations, ManagerDelegations } from "./manager-delegations.js";
import { initializeOverviewPreferences, OverviewPreferences } from "./overview-preferences.js";
import { initializeManagerResumes, ManagerResumes } from "./manager-resumes.js";
import type { ManagerResume } from "./models/manager-resumes.model.js";
export type { ManagerResume } from "./models/manager-resumes.model.js";
import { initializeManagerCollaborations, ManagerCollaborations, ManagerCollaborationError } from "./manager-collaborations.js";
import type {
  CollaborationEntry,
  CollaborationPlan,
  CollaborationPreferences,
} from "./models/manager-collaborations.model.js";
export { ManagerCollaborationError } from "./manager-collaborations.js";
export type {
  CollaborationAttempt,
  CollaborationAttemptScope,
  CollaborationChange,
  CollaborationEntry,
  CollaborationHandoff,
  CollaborationPlan,
  CollaborationPreferences,
  CollaborationRole,
} from "./models/manager-collaborations.model.js";
import type { ManagedDelegation, PreparedWorkerProfile } from "./models/manager-delegations.model.js";
import type { StoredRecord, WriteResult, StoreErrorCode } from "./models/state.model.js";

export { managementWorkSchema } from "./management.js";
export type {
  HeldJiraAdmission,
  ManagedDelegation,
  ManagedWorkflowAdoption,
  PreparedWorkerProfile,
} from "./models/manager-delegations.model.js";
export type { ManagementWork } from "./management.js";
export type { ManagementClaim, ManagementEntry } from "./models/management.model.js";
export { WorkspaceRegistryError } from "./workspaces.js";
export { InvestigationStoreError } from "./provider-investigation.js";
export { WorkspaceRelocationConflict };
export const workerReportPageSchema = z.strictObject({
  before: eventIdSchema.optional(),
  limit: z.int().min(1).max(20).default(10),
});
const workerIdentifier = /^(?:(?:task|session|run|worker|t)_[a-z0-9._-]+|[a-f0-9]{16,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|\d+)$/i;

function readableWorkerLabel(value?: string): string | undefined {
  const label = value?.trim();
  return label && !workerIdentifier.test(label) ? label : undefined;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const controlStateSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("automated_write"), revision: z.uuid(), actionId: actionIdSchema }),
  z.strictObject({
    mode: z.literal("manual"), revision: z.uuid(), assignmentDigest: digest,
    draftRevision: z.uuid().optional(),
    pending: z.strictObject({
      afterMessageId: z.int().nonnegative(),
      textDigest: digest,
      outcome: z.enum(["submitting", "accepted", "uncertain"]),
    }).optional(),
  }),
]);
export type SessionControlState = z.infer<typeof controlStateSchema>;

export class OperationalStoreError extends Error {
  constructor(readonly code: StoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OperationalStoreError";
  }
}

function storage<T>(operation: string, execute: () => T): T {
  try {
    return execute();
  } catch (error) {
    if (error instanceof OperationalStoreError || error instanceof WorkspaceRegistryError || error instanceof ManagerCollaborationError
      || error instanceof InvestigationStoreError || error instanceof WorkspaceRelocationConflict) throw error;
    throw new OperationalStoreError("storage_failure", `Could not ${operation} operational state`, { cause: error });
  }
}

function parseInput<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new OperationalStoreError("invalid_record", "Invalid operational record or ID", { cause: parsed.error });
}

function initialize(database: DatabaseSync): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    const version = database.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) {
      database.exec(`
        CREATE TABLE operational_records (
          sequence INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          payload TEXT NOT NULL,
          parent_id TEXT REFERENCES operational_records(id),
          subject_id TEXT
        ) STRICT;
        CREATE INDEX operational_events_by_subject ON operational_records(subject_id, sequence)
          WHERE subject_id IS NOT NULL;
        PRAGMA user_version = 1;
      `);
    } else if (version !== 1) {
      throw new OperationalStoreError("unsupported_version", `Unsupported operational database version ${version}`);
    }
    database.exec(`
      CREATE INDEX IF NOT EXISTS operational_events_by_kind
        ON operational_records(json_extract(payload, '$.kind'), sequence)
        WHERE subject_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS session_controls (
        session_id TEXT PRIMARY KEY REFERENCES operational_records(id),
        revision TEXT NOT NULL,
        payload TEXT NOT NULL
      ) STRICT
    `);
    initializeManagement(database);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export class OperationalStore {
  readonly #database: DatabaseSync;
  readonly management: ManagementQueue;
  #mcpClients?: McpClients;
  get mcpClients(): McpClients {
    if (!this.#mcpClients) {
      const workspaces = this.workspaces;
      this.#transaction(() => initializeMcpClients(this.#database));
      this.#mcpClients = new McpClients(this.#database, fn => this.#transaction(fn), id => workspaces.requireSelected(id));
    }
    return this.#mcpClients;
  }
  #dailyPlanReservations?: DailyPlanReservations;
  #dailyPlanJournal?: DailyPlanJournal;
  get dailyPlanJournal(): DailyPlanJournal {
    if (!this.#dailyPlanJournal) {
      this.#transaction(() => initializeDailyPlanJournal(this.#database));
      this.#dailyPlanJournal = new DailyPlanJournal(this.#database, fn => this.#transaction(fn));
    }
    return this.#dailyPlanJournal;
  }
  get dailyPlanReservations(): DailyPlanReservations {
    if (!this.#dailyPlanReservations) {
      this.#transaction(() => initializeDailyPlanReservations(this.#database));
      this.#dailyPlanReservations = new DailyPlanReservations(this.#database, fn => this.#transaction(fn));
    }
    return this.#dailyPlanReservations;
  }
  #workspaces?: WorkspaceRegistry;
  #workerWorktrees?: WorkerWorktrees;
  #providerInvestigations?: ProviderInvestigations;
  #managerDelegations?: ManagerDelegations;
  #overviewPreferences?: OverviewPreferences;
  get overviewPreferences(): OverviewPreferences {
    if (!this.#overviewPreferences) {
      const workspaces = this.workspaces;
      void this.managerDelegations;
      this.#transaction(() => initializeOverviewPreferences(this.#database));
      this.#overviewPreferences = new OverviewPreferences(this.#database, fn => this.#transaction(fn),
        id => workspaces.snapshot().selected?.id === id);
    }
    return this.#overviewPreferences;
  }
  #managerResumes?: ManagerResumes;
  #managerCollaborations?: ManagerCollaborations;
  #ticketForecasts?: TicketForecasts;
  #completionActuals?: CompletionActuals;
  get completionActuals(): CompletionActuals {
    return this.#completionActuals ??= new CompletionActuals(this.#database, fn => this.#transaction(fn));
  }
  #ticketIntake?: TicketIntakeLedger;

  #activityOperations?: ActivityOperations;
  #desktopPresentation?: DesktopPresentation;
  #desktopRequests?: DesktopRequests;

  get desktopRequests(): DesktopRequests {
    return this.#desktopRequests ??= new DesktopRequests(this.#database, fn => this.#transaction(fn), this.mcpClients);
  }

  get desktopPresentation(): DesktopPresentation {
    if (!this.#desktopPresentation) {
      void this.workspaces;
      void this.managerDelegations;
      this.#transaction(() => initializeDesktopPresentation(this.#database));
      this.#desktopPresentation = new DesktopPresentation(this.#database, (write) => this.#transaction(write));
    }
    return this.#desktopPresentation;
  }
  // A background observation must yield to the event loop while another connection
  // holds the writer lock. Restore the connection policy before yielding.
  withoutBusyWait<T>(attempt: () => T): T {
    const previous = Number(this.#database.prepare("PRAGMA busy_timeout").get()!.timeout);
    this.#database.exec("PRAGMA busy_timeout=0");
    try { return attempt(); }
    finally { this.#database.exec("PRAGMA busy_timeout=" + previous); }
  }

  get activityOperations(): ActivityOperations {
    if (!this.#activityOperations) {
      void this.workspaces;
      this.#transaction(() => initializeActivityOperations(this.#database));
      this.#activityOperations = new ActivityOperations(this.#database, fn => this.#transaction(fn));
    }
    return this.#activityOperations;
  }

  #workspaceStorageReviews?: WorkspaceStorageReviews;
  get workspaceStorageReviews(): WorkspaceStorageReviews {
    if (!this.#workspaceStorageReviews) {
      const storage = this.workspaces.storage;
      const activity = this.activityOperations;
      this.#transaction(() => initializeWorkspaceStorageReviews(this.#database));
      this.#workspaceStorageReviews = new WorkspaceStorageReviews(this.#database, fn => this.#transaction(fn), storage,
        activity, id => this.workspaces.snapshot().selected?.id === id);
    }
    return this.#workspaceStorageReviews;
  }

  get ticketIntake(): TicketIntakeLedger {
    if (!this.#ticketIntake) {
      const investigations = this.providerInvestigations;
      this.#transaction(() => initializeIntake(this.#database));
      this.#ticketIntake = new TicketIntakeLedger(this.#database, fn => this.#transaction(fn), investigations,
        () => this.workspaces.snapshot().selected?.id);
    }
    return this.#ticketIntake;
  }

  constructor(path: string) {
    this.#database = storage("open", () => new DatabaseSync(path, { timeout: 5_000 }));
    try {
      storage("initialize", () => initialize(this.#database));
    } catch (error) {
      this.#database.close();
      throw error;
    }
    this.management = new ManagementQueue(this.#database, {
      transaction: (write) => this.#transaction(write),
      getTask: (id) => this.getTask(id),
      getSession: (id) => this.getSession(id),
      recordSession: (session) => this.recordSession(session),
      recordUsage: (usage) => this.recordUsage(usage),
      appendEvent: (event) => this.appendEvent(event),
    });
  }

  get ticketForecasts(): TicketForecasts {
    if (!this.#ticketForecasts) {
      this.#transaction(() => initializeTicketForecasts(this.#database));
      this.#ticketForecasts = new TicketForecasts(this.#database, (write) => this.#transaction(write));
    }
    return this.#ticketForecasts;
  }

  get workspaces(): WorkspaceRegistry {
    if (!this.#workspaces) {
      this.#transaction(() => initializeWorkspaces(this.#database));
      this.#workspaces = new WorkspaceRegistry(this.#database, (write) => this.#transaction(write));
    }
    return this.#workspaces;
  }

  get workerWorktrees(): WorkerWorktrees {
    if (!this.#workerWorktrees) {
      this.#transaction(() => initializeWorkerWorktrees(this.#database));
      this.#workerWorktrees = new WorkerWorktrees(this.#database);
    }
    return this.#workerWorktrees;
  }

  get providerInvestigations(): ProviderInvestigations {
    if (!this.#providerInvestigations) {
      const registry = this.workspaces;
      this.#transaction(() => initializeProviderInvestigations(this.#database));
      this.#providerInvestigations = new ProviderInvestigations(
        this.#database, (write) => this.#transaction(write), () => registry.snapshot().selected,
      );
    }
    return this.#providerInvestigations;
  }

  get managerDelegations(): ManagerDelegations {
    if (!this.#managerDelegations) {
      this.#transaction(() => initializeManagerDelegations(this.#database));
      this.#managerDelegations = new ManagerDelegations(this.#database);
    }
    return this.#managerDelegations;
  }

  get managerResumes(): ManagerResumes {
    if (!this.#managerResumes) {
      this.#transaction(() => initializeManagerResumes(this.#database));
      this.#managerResumes = new ManagerResumes(this.#database);
    }
    return this.#managerResumes;
  }

  get managerCollaborations(): ManagerCollaborations {
    if (!this.#managerCollaborations) {
      void this.managerDelegations;
      this.#transaction(() => initializeManagerCollaborations(this.#database));
      this.#managerCollaborations = new ManagerCollaborations(this.#database);
    }
    return this.#managerCollaborations;
  }

  saveCollaborationPreferences(workspaceId: ManagedDelegation["workspaceId"], preferences: CollaborationPreferences): void {
    const workspaces = this.workspaces;
    const collaborations = this.managerCollaborations;
    this.#transaction(() => {
      workspaces.requireSelected(workspaceId);
      collaborations.savePreferences(workspaceId, preferences);
    });
  }

  recordCollaborationPlan(plan: CollaborationPlan, authorize: () => void): CollaborationPlan {
    const workspaces = this.workspaces;
    const collaborations = this.managerCollaborations;
    return this.#transaction(() => {
      collaborations.requireEnabled(plan.workspaceId);
      const checkout = workspaces.registeredCheckout(plan.workspaceId, plan.repositoryId, plan.checkoutId);
      if (!checkout || createHash("sha256").update(JSON.stringify(checkout)).digest("hex") !== plan.checkoutIdentity) {
        throw new WorkspaceRegistryError("conflict", "The registered checkout changed. Review the plan again.");
      }
      authorize();
      return collaborations.insert(plan);
    });
  }

  recordCollaborationEntry(workspaceId: ManagedDelegation["workspaceId"], planId: string, entry: CollaborationEntry): void {
    const workspaces = this.workspaces;
    const collaborations = this.managerCollaborations;
    this.#transaction(() => {
      workspaces.requireSelected(workspaceId);
      if (!collaborations.plan(workspaceId, planId)) {
        throw new ManagerCollaborationError("collaboration_scope", "Choose a collaboration in the selected workspace.");
      }
      collaborations.addEntry(planId, entry);
    });
  }

  selectPreparedWorker(workspaceId: ManagedDelegation["workspaceId"], profile: PreparedWorkerProfile | undefined,
    preserveExisting = false): void {
    const workspaces = this.workspaces;
    const delegations = this.managerDelegations;
    this.#transaction(() => {
      workspaces.requireSelected(workspaceId);
      if (preserveExisting) {
        const previous = delegations.profile(workspaceId);
        if (previous) {
          if (previous.name === profile?.name && previous.identity === profile.identity) return;
          throw new OperationalStoreError("identity_conflict", "This workspace already has a selected Worker. Review it in Settings.");
        }
      }
      delegations.selectProfile(workspaceId, profile);
    });
  }

  recordManagerDelegation(delegation: ManagedDelegation, task: Task, session: Session, event: Event, authorize?: () => void): ManagedDelegation {
    const workspaces = this.workspaces;
    const delegations = this.managerDelegations;
    const collaborations = delegation.collaboration && this.managerCollaborations;
    return this.#transaction(() => {
      workspaces.requireSelected(delegation.workspaceId);
      const previous = delegations.request(delegation.requestId);
      if (previous) {
        if (previous.inputDigest === delegation.inputDigest) return previous;
        throw new OperationalStoreError("identity_conflict", "This submission already records a different task.");
      }
      const profile = delegations.profile(delegation.workspaceId);
      const lane = delegation.dailyPlan?.version === 2 ? delegation.dailyPlan : undefined;
      const qualifiedProfile = lane
        ? Boolean(authorize && delegation.heldCard && !delegation.heldCard.jira && !delegation.collaboration &&
          lane.profileIdentity === delegation.profile.identity && lane.hold.workerId === delegation.profile.name)
        : profile?.identity === delegation.profile.identity;
      const checkout = workspaces.registeredCheckout(delegation.workspaceId, delegation.repositoryId, delegation.checkoutId);
      if (!qualifiedProfile || !checkout ||
          createHash("sha256").update(JSON.stringify(checkout)).digest("hex") !== delegation.checkoutIdentity) {
        throw new WorkspaceRegistryError("conflict", "The selected worker profile or checkout changed. Review the task scope again.");
      }
      if (delegation.taskId !== task.id || delegation.sessionId !== session.id || session.taskId !== task.id
          || delegation.requestId !== event.id || event.subject.kind !== "task" || event.subject.id !== task.id
          || event.kind !== "action.requested" || event.details?.type !== "action_request"
          || event.details.action.kind !== "task.delegate" || event.details.action.target.kind !== "task"
          || event.details.action.target.id !== task.id) {
        throw new OperationalStoreError("invalid_record", "The Manager delegation records identify different tasks.");
      }
      authorize?.();
      if (this.recordTask(task) !== "inserted" || this.recordSession(session) !== "inserted" || this.appendEvent(event) !== "inserted") {
        throw new OperationalStoreError("identity_conflict", "The Manager delegation record is already in use.");
      }
      delegations.insert(delegation);
      if (collaborations && delegation.collaboration) collaborations.attachAttempt(delegation.collaboration, delegation.requestId);
      return delegation;
    });
  }

  recordManagerResume(record: ManagerResume, event: Event, authorize: () => void): ManagerResume {
    const resumes = this.managerResumes;
    const workspaces = this.workspaces;
    return this.#transaction(() => {
      workspaces.requireSelected(record.workspaceId);
      const previous = resumes.request(record.requestId)?.record;
      if (previous?.scopeDigest === record.scopeDigest) return previous;
      if (previous) throw new OperationalStoreError("identity_conflict", "This review already identifies different recovery guidance.");
      if (event.id !== record.requestId || event.kind !== "action.requested" || event.subject.kind !== "task" ||
          event.subject.id !== record.taskId || event.details?.type !== "action_request" ||
          event.details.action.kind !== "task.resume" || event.details.action.target.kind !== "task" ||
          event.details.action.target.id !== record.taskId || this.getSession(record.sessionId)?.taskId !== record.taskId) {
        throw new OperationalStoreError("invalid_record", "The resume review must identify the original prepared task and session.");
      }
      authorize();
      if (!resumes.record(record) || this.appendEvent(event) !== "inserted") {
        throw new OperationalStoreError("identity_conflict", "The recovery review is already in use.");
      }
      return record;
    });
  }

  // Serialize the profile, application and pending resume checks with release.
  // Never wait on another writer while the native board is reserved.
  commitReportingReview<T>(workspaceId: ManagedDelegation["workspaceId"], review: () => T): T {
    const workspaces = this.workspaces;
    void this.managerDelegations;
    void this.managerResumes;
    void this.workerWorktrees;
    return this.withoutBusyWait(() => this.#transaction(() => {
      workspaces.requireSelected(workspaceId);
      return review();
    }));
  }

  admitManagerResume(record: ManagerResume, authorize: () => void): boolean {
    const resumes = this.managerResumes;
    const workspaces = this.workspaces;
    return this.#transaction(() => {
      workspaces.requireSelected(record.workspaceId);
      authorize();
      return resumes.admit(record.requestId, record.scopeDigest);
    });
  }

  reserveCollaborativeWorktree(record: Parameters<WorkerWorktrees["reserve"]>[0], authorize: () => number): boolean {
    const workspaces = this.workspaces;
    const collaborations = this.managerCollaborations;
    const lifecycle = this.workerWorktrees;
    return this.#transaction(() => {
      workspaces.requireSelected(record.source.workspaceId);
      const outsideReservations = authorize();
      if (lifecycle.findRequest(record.requestId)) return false;
      collaborations.reserve(record.source.workspaceId, record.requestId, outsideReservations);
      if (!lifecycle.reserve(record)) throw new OperationalStoreError("identity_conflict", "The prepared checkout is already reserved.");
      return true;
    });
  }

  claimPreparedManagerDispatch(current: Parameters<WorkerWorktrees["advance"]>[0], brief: string, authorize: () => number | void,
      adoption?: WorkerCardAdoption) {
    const delegations = this.managerDelegations;
    const lifecycle = this.workerWorktrees;
    const reservations = delegations.request(current.record.requestId)?.dailyPlan && this.dailyPlanReservations;
    return this.#transaction(() => {
      const enrollment = delegations.request(current.record.requestId);
      if (!enrollment || enrollment.taskId !== current.record.taskId || enrollment.sessionId !== current.record.sessionId) {
        throw new OperationalStoreError("invalid_record", "The prepared dispatch is missing its exact local enrollment.");
      }
      const held = enrollment.heldCard;
      if (held ? !adoption || current.record.dispatch !== "unsubmitted" || current.record.adoption !== undefined ||
          adoption.card !== held.card || adoption.intakeKey !== held.intakeKey || adoption.approval !== current.record.scopeDigest ||
          adoption.branch !== current.record.branch || adoption.checkoutIdentity !== current.record.staged?.ownerIdentity
        : adoption !== undefined) {
        throw new OperationalStoreError("invalid_record", "The prepared dispatch is missing its exact held-card adoption.");
      }
      const currentAllowance = authorize();
      if (enrollment.dailyPlan?.version === 2 && currentAllowance === undefined) return;
      if (enrollment.dailyPlan && (!held || !reservations?.reserveForDispatch({
        ...enrollment.dailyPlan.hold, requestId: enrollment.requestId,
      }, currentAllowance ?? enrollment.dailyPlan.allowance))) return;
      const submitting = lifecycle.advance(current, { dispatch: "submitting", preparedBrief: brief, ...(adoption && { adoption }) });
      if (!submitting && enrollment.dailyPlan) {
        throw new OperationalStoreError("identity_conflict", "The daily plan dispatch claim is no longer current.");
      }
      return submitting;
    });
  }

  settleDeclinedDailyPlanDispatch(current: Parameters<WorkerWorktrees["advance"]>[0], evidenceId: ReturnType<typeof eventIdSchema.parse>) {
    const reservations = this.dailyPlanReservations;
    const lifecycle = this.workerWorktrees;
    const { requestId, dispatch, adoption } = current.record;
    if (!adoption || (dispatch !== "submitting" && dispatch !== "uncertain")) return;
    return this.#transaction(() => {
      if (reservations.get(requestId)?.phase !== "uncertain") return;
      const stopped = lifecycle.advance(current, {
        dispatch: "unsubmitted", adoption: undefined, preparation: "interrupted", retention: "unverified",
      });
      if (!stopped) return;
      reservations.reconcileCurrent(requestId, { disposition: "no-start", evidenceId });
      lifecycle.releaseReporting(requestId);
      return stopped;
    });
  }

  close(): void {
    if (this.#database.isOpen) storage("close", () => this.#database.close());
  }

  recordTask(value: unknown): WriteResult {
    return this.#write(parseInput(taskSchema, value));
  }

  recordSession(value: unknown): WriteResult {
    const record = parseInput(sessionSchema, value);
    return this.#write(record, { parentId: record.taskId });
  }

  appendEvent(value: unknown): WriteResult {
    const record = parseInput(eventSchema, value);
    return this.#write(record, { subjectId: record.subject.id });
  }

  appendEventIf(value: unknown, isCurrent: () => boolean): WriteResult | undefined {
    return this.#transaction(() => isCurrent() ? this.appendEvent(value) : undefined);
  }

  claimPolicyAdmission(authorityEvent: Event, admissionEvent: Event, limits: { maxAttempts: number; maxConcurrency: number }): WriteResult {
    const authority = parseInput(eventSchema, authorityEvent);
    const admission = parseInput(eventSchema, admissionEvent);
    const { details: decision, subject } = admission;
    const version = authority.details;
    if (subject.kind !== "task" || decision?.type !== "policy_admission" || version?.type !== "policy_authority"
      || authority.subject.id !== subject.id || version.revision !== decision.revision
      || !Number.isSafeInteger(limits.maxAttempts) || limits.maxAttempts < 1
      || !Number.isSafeInteger(limits.maxConcurrency) || limits.maxConcurrency < 1) {
      throw new OperationalStoreError("invalid_record", "Expected matching task policy authority, admission and limits");
    }
    return this.#transaction(() => {
      const events = this.eventsFor(subject.id);
      const prior = events.find(({ id }) => id === admission.id);
      if (prior !== undefined) {
        return this.#write({ ...admission, occurredAt: prior.occurredAt }, { subjectId: subject.id });
      }
      if (events.some(({ details }) => details?.type === "policy_completion"
        || (details?.type === "policy_authority" && details.revision > version.revision))) {
        throw new OperationalStoreError("policy_stale", "The task was completed or a later authority version was recorded");
      }
      const priorAuthority = events.find(({ id }) => id === authority.id);
      this.#write(priorAuthority ? { ...authority, occurredAt: priorAuthority.occurredAt } : authority, { subjectId: subject.id });
      const used = events.filter(({ details }) => details?.type === "policy_admission");
      const settled = new Set(events.flatMap(({ details }) => details?.type === "policy_settlement" ? [details.admissionId] : []));
      if (used.some(({ details }) => details?.type === "policy_admission" && details.sessionId === decision.sessionId)
        || used.length >= limits.maxAttempts || used.filter(({ id }) => !settled.has(id)).length >= limits.maxConcurrency) {
        throw new OperationalStoreError("policy_limit", "The destination session or task delegation limit has already been reserved");
      }
      return this.#write(admission, { subjectId: subject.id });
    });
  }

  recordUsage(value: unknown): WriteResult {
    const record = parseInput(usageSchema, value);
    return this.#write(record, { parentId: record.sessionId });
  }

  recordUsageObservation(value: unknown, occurredAt: string): WriteResult {
    const usage = parseInput(usageSchema, value);
    if (usage.metering !== "reported") {
      throw new OperationalStoreError("invalid_record", "An observation requires reported usage");
    }
    const observation = parseInput(eventSchema, {
      schemaVersion: contractVersion,
      id: `event_usage_${createHash("sha256").update(usage.id).digest("hex")}`,
      kind: "usage.observed",
      occurredAt,
      subject: { kind: "usage", id: usage.id },
    });
    const hasObservation = () => this.eventsFor(usage.id).some(
      ({ kind, subject }) => kind === observation.kind && subject.kind === "usage",
    );
    const saved = this.getUsage(usage.id);
    if (saved !== undefined && JSON.stringify(saved) === JSON.stringify(usage) && hasObservation()) return "duplicate";

    return this.#transaction(() => {
      const written = this.#write(usage, { parentId: usage.sessionId });
      if (hasObservation()) return written;
      return this.#write(observation, { subjectId: usage.id });
    });
  }

  getTask(id: string): Task | undefined {
    return this.#read(parseInput(taskIdSchema, id), taskSchema);
  }

  getSession(id: string): Session | undefined {
    return this.#read(parseInput(sessionIdSchema, id), sessionSchema);
  }

  linkedTaskIssue(id: Task["id"]) {
    const event = this.eventsFor(id).reverse().find(({ details }) => details?.type === "issue_link");
    if (event?.details?.type === "issue_link") {
      const { repository, number } = event.details.issue;
      return `${repository}#${number}`;
    }
  }

  workerName(task: Task, session?: Session): string {
    return readableWorkerLabel(session?.name) ?? readableWorkerLabel(task.title)
      ?? this.linkedTaskIssue(task.id) ?? (session ? "Worker session" : "Delegated task");
  }

  getEvent(id: string): Event | undefined {
    return this.#read(parseInput(eventIdSchema, id), eventSchema);
  }

  getUsage(id: string): Usage | undefined {
    return this.#read(parseInput(usageIdSchema, id), usageSchema);
  }

  eventsFor(subjectId: string): Event[] {
    return storage("read", () => this.#database
      .prepare("SELECT payload FROM operational_records WHERE subject_id = ? ORDER BY sequence")
      .all(subjectId)
      .map((row) => eventSchema.parse(JSON.parse(String(row.payload)))));
  }

  workerReportsFor(id: Session["id"], page: z.input<typeof workerReportPageSchema>) {
    const sessionId = parseInput(sessionIdSchema, id);
    const { before, limit } = parseInput(workerReportPageSchema, page);
    return storage("read", () => {
      const reports = `subject_id = ? AND json_extract(payload, '$.details.type') = 'worker_report'`;
      const cursor = this.#database.prepare(`SELECT sequence FROM operational_records WHERE ${reports} AND id = ?`);
      // Use the journal order rather than the worker-supplied occurredAt time.
      cursor.setReadBigInts(true);
      const position = before === undefined ? undefined : cursor.get(sessionId, before)?.sequence;
      if (before !== undefined && typeof position !== "bigint") return;
      const rows = typeof position === "bigint"
        ? this.#database.prepare(`SELECT payload FROM operational_records WHERE ${reports} AND sequence < ?
          ORDER BY sequence DESC LIMIT ?`).all(sessionId, position, limit + 1)
        : this.#database.prepare(`SELECT payload FROM operational_records WHERE ${reports}
          ORDER BY sequence DESC LIMIT ?`).all(sessionId, limit + 1);
      const events = rows.slice(0, limit).map(row => eventSchema.parse(JSON.parse(String(row.payload))));
      return { events, nextBefore: rows.length > limit ? events.at(-1)?.id : undefined };
    });
  }

  workerReviewsFor(id: Session["id"], run: number, field: "reviewVerdict" | "testOutcome" = "reviewVerdict"): Event[] {
    const sessionId = parseInput(sessionIdSchema, id);
    if (!Number.isSafeInteger(run) || run <= 0) return [];
    // Two records are enough to detect conflicting evidence without reading a session transcript.
    return storage("read", () => this.#database.prepare(`
      SELECT payload FROM operational_records WHERE subject_id = ?
        AND json_extract(payload, '$.kind') = 'worker.result'
        AND json_extract(payload, '$.details.reviewScope.run') = ?
        AND json_type(payload, ?) IS NOT NULL
      ORDER BY sequence DESC LIMIT 2`).all(sessionId, run, "$.details." + field).map(row => eventSchema.parse(JSON.parse(String(row.payload)))));
  }

  eventsOfKind(kind: string): Event[] {
    return storage("read", () => this.#database.prepare(`
      SELECT payload FROM operational_records
      WHERE subject_id IS NOT NULL AND json_extract(payload, '$.kind') = ?
      ORDER BY sequence
    `).all(kind).map((row) => eventSchema.parse(JSON.parse(String(row.payload)))));
  }

  sessionControl(id: string): SessionControlState | undefined {
    const sessionId = parseInput(sessionIdSchema, id);
    return storage("read", () => {
      const row = this.#database.prepare("SELECT payload FROM session_controls WHERE session_id = ?").get(sessionId);
      return row === undefined ? undefined : controlStateSchema.parse(JSON.parse(String(row.payload)));
    });
  }

  compareSessionControl(
    id: string, expected: string | undefined, next: SessionControlState | undefined, event?: Event,
  ): boolean {
    const sessionId = parseInput(sessionIdSchema, id);
    const revision = expected === undefined ? undefined : parseInput(z.uuid(), expected);
    const state = next === undefined ? undefined : parseInput(controlStateSchema, next);
    const observed = event === undefined ? undefined : parseInput(eventSchema, event);
    const compare = () => {
      if (state === undefined) {
        if (revision === undefined) return false;
        return this.#database.prepare("DELETE FROM session_controls WHERE session_id = ? AND revision = ?")
          .run(sessionId, revision).changes === 1;
      }
      const payload = JSON.stringify(state);
      if (revision === undefined) {
        return this.#database.prepare(`
          INSERT INTO session_controls (session_id, revision, payload) VALUES (?, ?, ?)
          ON CONFLICT(session_id) DO NOTHING
        `).run(sessionId, state.revision, payload).changes === 1;
      }
      return this.#database.prepare(`
        UPDATE session_controls SET revision = ?, payload = ? WHERE session_id = ? AND revision = ?
      `).run(state.revision, payload, sessionId, revision).changes === 1;
    };
    if (observed === undefined) return storage("write", compare);
    return this.#transaction(() => {
      const changed = compare();
      if (changed && this.#write(observed, { subjectId: observed.subject.id }) !== "inserted") {
        throw new OperationalStoreError("identity_conflict", "The control event was already recorded");
      }
      return changed;
    });
  }

  #transaction<T>(write: () => T): T {
    return storage("write", () => {
      this.#database.exec("BEGIN IMMEDIATE");
      try {
        const result = write();
        this.#database.exec("COMMIT");
        return result;
      } catch (error) {
        this.#database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  #read<T>(id: string, schema: ZodType<T>): T | undefined {
    return storage("read", () => {
      const row = this.#database.prepare("SELECT payload FROM operational_records WHERE id = ?").get(id);
      return row === undefined ? undefined : schema.parse(JSON.parse(String(row.payload)));
    });
  }

  #write(record: StoredRecord, { parentId, subjectId }: { parentId?: string; subjectId?: string } = {}): WriteResult {
    return storage("write", () => {
      if (parentId !== undefined) {
        const parent = this.#database.prepare("SELECT 1 FROM operational_records WHERE id = ?").get(parentId);
        if (parent === undefined) {
          throw new OperationalStoreError("missing_reference", `Operational record ${parentId} is required`);
        }
      }

      const payload = JSON.stringify(record);
      const insert = this.#database.prepare(`
        INSERT INTO operational_records (id, payload, parent_id, subject_id) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO NOTHING
      `).run(record.id, payload, parentId ?? null, subjectId ?? null);
      if (insert.changes === 1) return "inserted";

      const existing = this.#database.prepare("SELECT payload FROM operational_records WHERE id = ?").get(record.id);
      if (existing?.payload === payload) return "duplicate";
      throw new OperationalStoreError("identity_conflict", `Operational record ${record.id} already exists with different content`);
    });
  }
}
