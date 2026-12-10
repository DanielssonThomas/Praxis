import type { EventId, SessionId, WorkerQuestionScope, WorkspaceId } from "@praxis/contracts";
import type { WorkerReviewManager } from "@praxis/state";
import type { McpGrant } from "../index.js";
import type { PreparedWorkerReviewInput } from "../prepared-worker-review.js";

export type RequestPreparedWorkerReview = (input: PreparedWorkerReviewInput, manager: WorkerReviewManager,
  authorize: () => void) => Promise<{ requestId: EventId; status: "pending" } | undefined>;

export type ManagedQuestionTools = {
  bind(grant: McpGrant, sessionId: SessionId): WorkerQuestionScope | undefined;
  readScope(grant: McpGrant, workspaceId: WorkspaceId, sessionId: SessionId):
    Promise<{ scope: WorkerQuestionScope; current(): boolean } | undefined>;
  delivery(questionId: EventId): "unresolved" | "queued" | "worker_acknowledged";
  mayAcknowledge(grant: McpGrant, sessionId: SessionId, replyId: EventId): boolean;
};
