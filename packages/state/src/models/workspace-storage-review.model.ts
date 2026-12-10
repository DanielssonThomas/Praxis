import type { operationIdSchema } from "@praxis/contracts";
import type { WorkspaceId } from "@praxis/contracts";
import type { WorkerReviewManager } from "./worker-worktrees.model.js";
import type { WorkspaceStorage } from "../workspace-storage.js";

export type ReceiptId = ReturnType<typeof operationIdSchema.parse>;

export type Observation = NonNullable<ReturnType<WorkspaceStorage["inspect"]>["current"]>;

export type ReviewState = "pending" | "observing" | "denied" | "observed" | "changed" | "interrupted";

export type Review = {
  workspaceId: WorkspaceId; receiptId: ReceiptId; manager: WorkerReviewManager;
  binding: string; basis: string; digest: string; requestedAt: string; state: ReviewState;
  observer?: { pid: number; lease: string };
  observation?: Pick<Observation, "scanId" | "status" | "measuredTargets" | "totalTargets">;
};

export type Key = Pick<Review, "workspaceId" | "receiptId">;

export type Submission = Key & { manager: WorkerReviewManager };

export type Decision = Key & { digest: string; choice: "approve" | "deny" };

export type Fence = (manager: WorkerReviewManager) => boolean;
