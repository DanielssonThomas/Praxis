import type { SessionId, TaskId } from "@praxis/contracts";
import type { OperationalStore, WorkerWorktreeRecord } from "@praxis/state";

export type Worktree = WorkerWorktreeRecord;

export type Board = { home: string; slug: string; identity: string };

export type WorkspaceWorkerSummary = Pick<Worktree, "dispatch" | "retention"> & {
  taskId: TaskId;
  sessionId: SessionId;
  name: ReturnType<OperationalStore["workerName"]>;
  ticket: ReturnType<OperationalStore["linkedTaskIssue"]>;
  cardId: string | undefined;
  nativeAvailability?: string;
};

export type WorkspaceWorkerAction = Pick<Worktree, "preparation" | "dispatch"> & {
  verification?: NonNullable<Worktree["result"]>["status"];
};
