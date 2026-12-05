import { createHash } from "node:crypto";
import { z } from "zod";

const checksum = z.string().regex(/^[0-9a-f]{64}$/);
const card = z.string().regex(/^t_[a-f0-9]{8,64}$/);
const operation = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
export const workerStopScope = z.strictObject({
  board: z.string().min(1).max(32767), card, claim: checksum, epoch: z.int().positive(),
  generation: z.int().positive(), identity: checksum, run: z.int().positive(),
});
const admittedScope = workerStopScope.extend({ approval: checksum });
export const workerStopAdmission = z.strictObject({ operation, scope: admittedScope, digest: checksum });
export type HermesStopScope = z.infer<typeof workerStopScope>;
export type HermesStopAdmission = z.infer<typeof workerStopAdmission>;

const receipt = z.strictObject({ operation, digest: checksum, approval: checksum, card, run: z.int().positive() });
export const workerStopReceipt = z.discriminatedUnion("state", [
  receipt.extend({ state: z.literal("requested") }),
  receipt.extend({ state: z.literal("confirmed"), outcome: z.literal("interrupted") }),
  receipt.extend({ state: z.literal("superseded") }),
]);
export type HermesStopReceipt = z.infer<typeof workerStopReceipt>;

export function digestReviewedStop(scope: HermesStopAdmission["scope"]) {
  return createHash("sha256").update(JSON.stringify(scope, Object.keys(scope).sort())).digest("hex");
}

export function matchesStopReceipt(receipt: HermesStopReceipt, input: HermesStopAdmission) {
  return receipt.operation === input.operation && receipt.digest === input.digest && receipt.approval === input.scope.approval &&
    receipt.card === input.scope.card && receipt.run === input.scope.run;
}
