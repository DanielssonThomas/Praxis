import type { ApprovalId, EventId, SessionId, TaskId, WorkspaceId, WorkerTestOutcome } from "@praxis/contracts";
import type { NativeWorktreeObservation } from "@praxis/hermes-runtime";
import type { OperationalStore, WorkerWorktreeRecord } from "@praxis/state";

export type Worktree = WorkerWorktreeRecord;

export type Board = { home: string; slug: string; identity: string };

type NativeStage = "triage" | "todo" | "ready" | "running" | "scheduled" | "blocked" | "review" | "done" | "archived" | "unknown";

export type WorkspaceWorkerSummary = Pick<Worktree, "dispatch" | "retention"> & {
  requestId: EventId;
  stage: NativeStage | Worktree["dispatch"] | "preparing" | "prepared" | "never_submitted";
  taskId: TaskId;
  sessionId: SessionId;
  name: ReturnType<OperationalStore["workerName"]>;
  ticket: ReturnType<OperationalStore["linkedTaskIssue"]>;
  cardId: string | undefined;
  nativeAvailability: "observed" | "unavailable";
  runId?: string;
  observedAt?: string;
  verification?: NonNullable<Worktree["result"]>["status"];
  nextAction?: string;
};

type Project = NonNullable<Worktree["projectReadiness"]>;

export type WorkspaceWorkerAction = Pick<Worktree, "preparation" | "dispatch"> & {
  postWorkApplication: { availability: "unavailable" } | {
    availability: "recorded"; runId: string; status: "passed" | "failed" | "interrupted" | "unavailable";
    cleanup: "closed" | "unverified" | "unknown";
  };
  projectPreparation: { status: "unknown" } | (Pick<Project, "mode" | "status"> & {
    preAssignmentApplication?: NonNullable<Project["application"]>["status"];
  });
  testOutcome: { availability: "unavailable" } |
    ({ availability: "reported"; runId: string } & WorkerTestOutcome);
  verification?: NonNullable<Worktree["result"]>["status"];
  reviewVerdict: { availability: "unavailable" } |
    { availability: "reported"; runId: string; verdict: "approve" | "request_changes" };
};

export type WorkspaceWorkerBlocker =
  | { availability: "unavailable"; action: string }
  | { availability: "observed"; kind: string; reason: string; action: string };

export type WorkspaceWorkerRuntime = {
  kind: "hermes-kanban";
  board: string;
  provenance: "observed";
  observedAt: string;
  status: NativeStage;
  runId: string | undefined;
  history: NonNullable<NativeWorktreeObservation["attempts"]>;
  blocker: WorkspaceWorkerBlocker | undefined;
} | {
  kind: "hermes-kanban";
  board?: string;
  provenance: "cached" | "unavailable";
  status: string | undefined;
  blocker?: WorkspaceWorkerBlocker;
  reason: string;
};

export type WorkspaceWorkerInspection = WorkspaceWorkerSummary & {
  workspaceId: WorkspaceId;
  workload: "active" | "history";
  assignment: {
    requestId: EventId;
    approvalId: ApprovalId;
    approvalState: string;
    approvalRecordedAt: string | undefined;
    ownerBinding: "unbound" | "current" | "previous_verified";
    profile?: string;
    model?: string;
    revision?: string;
    branch?: string;
  };
  currentAction: WorkspaceWorkerAction;
  scope: { access: "read_only"; ownedPaths?: string[]; workLocation?: string };
  runtime: WorkspaceWorkerRuntime;
};
