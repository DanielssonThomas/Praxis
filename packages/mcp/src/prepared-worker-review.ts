import { createHash } from "node:crypto";
import { eventIdSchema, sessionIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { EventId, SessionId, WorkerQuestionScope, WorkspaceId } from "@praxis/contracts";
import { reviewedWorkerMessageText } from "@praxis/hermes-runtime";
import type { WorkerReviewManager } from "@praxis/state";
import { z } from "zod";
import type { McpGrant } from "./index.js";

const operation = z.enum(["message", "stop"]);
const workspaceOperations = z.strictObject({
  workspaceId: workspaceIdSchema,
  actions: z.array(operation).min(1).max(2).refine(actions => new Set(actions).size === actions.length),
});

export const workerControlGrant = z.array(workspaceOperations).max(64)
  .refine(workspaces => new Set(workspaces.map(scope => scope.workspaceId)).size === workspaces.length);

const target = {
  workspaceId: workspaceIdSchema,
  sessionId: sessionIdSchema,
  runId: z.string().regex(/^[1-9][0-9]{0,15}$/).refine(run => Number.isSafeInteger(Number(run))),
  submissionId: eventIdSchema,
};

export const preparedWorkerReviewInput = z.discriminatedUnion("kind", [
  z.strictObject({ ...target, kind: z.literal("message"), message: reviewedWorkerMessageText, questionId: eventIdSchema.optional() }),
  z.strictObject({ ...target, kind: z.literal("stop") }),
]);
export type PreparedWorkerReviewInput = z.infer<typeof preparedWorkerReviewInput>;
export type RequestPreparedWorkerReview = (input: PreparedWorkerReviewInput, manager: WorkerReviewManager,
  authorize: () => void) => Promise<{ requestId: EventId; status: "pending" } | undefined>;

export type ManagedQuestionTools = {
  bind(grant: McpGrant, sessionId: SessionId): WorkerQuestionScope | undefined;
  readScope(grant: McpGrant, workspaceId: WorkspaceId, sessionId: SessionId):
    Promise<{ scope: WorkerQuestionScope; current(): boolean } | undefined>;
  mayRead(grant: McpGrant, workspaceId: WorkspaceId, question: WorkerQuestionScope, sessionId: SessionId): boolean;
  delivery(questionId: EventId): "unresolved" | "queued" | "worker_acknowledged";
  mayAcknowledge(grant: McpGrant, sessionId: SessionId, replyId: EventId): boolean;
};

export function workerReplyAcknowledgementId(replyId: EventId) {
  return eventIdSchema.parse("event_worker_answer_" + createHash("sha256").update(replyId).digest("hex"));
}

export function workerReviewGrantDigest(grant: unknown) {
  return createHash("sha256").update(JSON.stringify(grant)).digest("hex");
}

export function canRequestWorkerReview(scopes: z.infer<typeof workerControlGrant> | undefined,
  workspaceId: WorkspaceId, kind: z.infer<typeof operation>) {
  return scopes?.some(scope => scope.workspaceId === workspaceId && scope.actions.includes(kind)) === true;
}
