import type { TaskDelegation } from "@praxis/approvals";
import type { WorkspaceId } from "@praxis/contracts";
import type { WorkerReviewManager, WorkerStopRequest, WorkerMessageRequest } from "@praxis/state";

export type Request = Parameters<TaskDelegation["preview"]>[0];

export type Scope = Pick<WorkerStopRequest, "workspaceId" | "workerId" | "board" | "card">;

export type ManagerReviewSubmission = { manager: WorkerReviewManager; authorize: () => void };

export type PairedReviewClient = NonNullable<WorkerMessageRequest["client"]> & NonNullable<WorkerStopRequest["client"]>;
export type PairedReviewSubmission = { client: PairedReviewClient; checkAllowance: () => void };

export type ReviewKind = "message" | "stop" | "question" | "storage";

export type ReviewGuard = () => boolean;

export type ProveSharedManagerReview = (tokenDigest: string) => Promise<ReviewGuard | undefined>;

export type ManagerReviewFence = {
  current(manager: WorkerReviewManager, workspace: WorkspaceId, kind: ReviewKind): boolean;
  prepare(manager: WorkerReviewManager, workspace: WorkspaceId, kind: ReviewKind): Promise<ReviewGuard | undefined>;
};
