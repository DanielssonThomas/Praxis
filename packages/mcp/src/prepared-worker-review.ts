import { createHash } from "node:crypto";
import { eventIdSchema, sessionIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { EventId, WorkspaceId } from "@praxis/contracts";
import { reviewedWorkerMessageText } from "@praxis/hermes-runtime";
import type { WorkerReviewManager } from "@praxis/state";
import { z } from "zod";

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
  z.strictObject({ ...target, kind: z.literal("message"), message: reviewedWorkerMessageText }),
  z.strictObject({ ...target, kind: z.literal("stop") }),
]);
export type PreparedWorkerReviewInput = z.infer<typeof preparedWorkerReviewInput>;
export type RequestPreparedWorkerReview = (input: PreparedWorkerReviewInput, manager: WorkerReviewManager,
  authorize: () => void) => Promise<{ requestId: EventId; status: "pending" } | undefined>;

export function workerReviewGrantDigest(grant: unknown) {
  return createHash("sha256").update(JSON.stringify(grant)).digest("hex");
}

export function canRequestWorkerReview(scopes: z.infer<typeof workerControlGrant> | undefined,
  workspaceId: WorkspaceId, kind: z.infer<typeof operation>) {
  return scopes?.some(scope => scope.workspaceId === workspaceId && scope.actions.includes(kind)) === true;
}
