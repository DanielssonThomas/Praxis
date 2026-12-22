import type { EventId, SessionId, TaskId, WorkspaceId, principalIdSchema } from "@praxis/contracts";
import type { WorkerApplicationReceipt } from "./worker-applications.model.js";

export type Source = {
  workspaceId: WorkspaceId; repositoryId: string; checkoutId: string;
  path: string; repositoryAnchor: string; checkoutAnchor: string; checkoutRootAnchor: string;
  workspaceRoot: string; worktreeRoot: string; worktreeRootAnchor: string; base: string; revision: string;
};

export type Preparation = "preparing" | "ready" | "interrupted";

export type Dispatch = "unsubmitted" | "submitting" | "queued" | "uncertain" | "settled";

export type Retention = "active" | "review" | "unpublished" | "modified" | "unverified" | "removing" | "removed";

export type ProjectPreparationPhase = {
  id: "downloads" | "install" | "lifecycle" | "browser" | "verification";
  status: "running" | "completed" | "unavailable" | "failed" | "skipped" | "waiting";
  detail: string;
  durationMs?: number;
};

export type ProjectReadiness = {
  mode: "on_demand" | "compatible_downloads" | "evaluate_migration";
  status: "deferred" | "preparing" | "prepared" | "unavailable" | "failed" | "interrupted";
  detail: string;
  manager?: "npm" | "pnpm";
  managerVersion?: string;
  cache?: "cold" | "warm";
  application?: WorkerApplicationReceipt;
  phases: ProjectPreparationPhase[];
};

export type ManagedWorkerResult = {
  runId: string;
  attempt?: number;
  status: "verifying" | "complete" | "review_required" | "interrupted";
  detail: string;
  ownerPid: number;
  summary?: string;
  changedPaths?: string[];
  sourceIdentity?: string;
  application?: WorkerApplicationReceipt;
};

export type WorkerCardAdoption = {
  operation: string; digest: string; approval: string; card: string; intakeKey: string; branch: string; checkoutIdentity: string;
};

export type WorkerArchiveRequest = {
  requestId: EventId; workspaceId: WorkspaceId; workerId: string; card: string; run: number;
  board: string; boardIdentity: string; sourceIdentity: string; scopeDigest: string;
  admission: { operation: string; digest: string; scope: { approval: string; board: string; card: string; run: number } };
};

export type WorkerReviewManager = { principalId: ReturnType<typeof principalIdSchema.parse>; grantDigest: string };

export type WorkerStopRequest = {
  requestId: EventId; workspaceId: WorkspaceId; workerId: string; card: string; run: number;
  board: string; boardIdentity: string; scopeDigest: string;
  manager?: WorkerReviewManager;
  operatorDelegation?: EventId;
  client?: { id: string; version: number; delegationId: EventId };
  admission: { operation: string; digest: string; scope: {
    approval: string; board: string; card: string; claim: string; epoch: number; generation: number; identity: string; run: number;
  } };
  outcome?: "confirmed" | "superseded";
};

export type WorkerMessageRequest = {
  requestId: EventId; workspaceId: WorkspaceId; workerId: string; card: string; run: number;
  board: string; boardIdentity: string; scopeDigest: string;
  manager?: WorkerReviewManager;
  client?: { id: string; version: number; delegationId: EventId };
  questionId?: EventId;
  admission: { operation: string; digest: string; scope: {
    approval: string; author: string; board: string; card: string; claim: string; run: number; text: string;
  } };
};

export type WorkerWorktreeRecord = {
  schemaVersion: 1; id: string; requestId: EventId; taskId: TaskId; sessionId: SessionId;
  source: Source; scopeDigest: string; board: string; assignee: string;
  path: string; branch: string; ownerPid: number;
  preparation: Preparation; dispatch: Dispatch; retention: Retention;
  admissionFailure?: "reporting" | "scope" | "expired" | "checkout";
  staged?: { rootAnchor: string; gitAnchor: string; ownerIdentity?: string };
  projectReadiness?: ProjectReadiness;
  preparedBrief?: string;
  adoption?: WorkerCardAdoption;
  result?: ManagedWorkerResult;
  mergedRelease?: {
    id: string; confirmedAt: string; archiveRequestId: EventId; sourceIdentity: string;
    workerHead: string; mergeCommit: string; destinationRef: string;
  };
  resumeReview?: { role: string; runId: string; reason: string; unavailable?: string; blockingQuestion?: { id: EventId; text: string } };
  native?: { taskId: string; status: string; runId?: string; outcome?: "completed" | "failed" | "unknown";
    blocked?: { reason?: string; reasonWithheld?: true; endedAt?: string } };
};

export type Transition = Partial<Pick<WorkerWorktreeRecord,
  "preparation" | "dispatch" | "retention" | "staged" | "projectReadiness" | "preparedBrief" | "adoption" | "result" | "native" | "ownerPid" |
  "resumeReview" | "mergedRelease" | "admissionFailure">>;

export type WorkloadObservation = { taskId: string; runId?: string; status: string;
  outcome?: "completed" | "failed" | "unknown"; workerSettled: boolean };

export type Stored = { payload: string; revision: number };
