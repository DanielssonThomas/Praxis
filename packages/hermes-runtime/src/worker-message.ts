import { createHash } from "node:crypto";
import { z } from "zod";

const checksum = z.string().regex(/^[0-9a-f]{64}$/);
const card = z.string().regex(/^t_[a-f0-9]{8,64}$/);
const operation = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
export const reviewedWorkerMessageText = z.string().min(1)
  .refine(text => text === text.trim() && Array.from(text).length <= 1000 && !/[\u0000-\u0008\u000b-\u001f\u007f\p{Surrogate}]/u.test(text));

export const workerMessageAdmission = z.strictObject({ operation, digest: checksum, scope: z.strictObject({
  approval: checksum, author: z.string().regex(/^principal_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  board: z.string().min(1).max(32767), card, claim: checksum, run: z.int().positive(), text: reviewedWorkerMessageText,
}) });
export type HermesMessageAdmission = z.infer<typeof workerMessageAdmission>;
export const workerMessageReceipt = z.strictObject({ operation, digest: checksum, approval: checksum, card,
  run: z.int().positive(), commentId: z.int().positive(), state: z.literal("queued") });
export type HermesMessageReceipt = z.infer<typeof workerMessageReceipt>;

export function digestReviewedMessage(scope: HermesMessageAdmission["scope"]) {
  return createHash("sha256").update(JSON.stringify(scope, Object.keys(scope).sort())).digest("hex");
}

export function matchesMessageReceipt(receipt: HermesMessageReceipt, input: HermesMessageAdmission) {
  return receipt.operation === input.operation && receipt.digest === input.digest && receipt.approval === input.scope.approval &&
    receipt.card === input.scope.card && receipt.run === input.scope.run;
}
