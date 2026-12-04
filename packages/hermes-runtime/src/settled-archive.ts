import { createHash } from "node:crypto";
import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const operation = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const card = z.string().regex(/^t_[a-f0-9]{8,64}$/);
const run = z.int().positive().max(Number.MAX_SAFE_INTEGER);

const archiveScope = z.strictObject({
  approval: digest,
  board: z.string().min(1).max(32767),
  card,
  run,
});

export const archiveAdmission = z.strictObject({ operation, scope: archiveScope, digest });
export type HermesArchiveAdmission = z.infer<typeof archiveAdmission>;

export const archiveReceipt = z.strictObject({
  operation, digest, approval: digest, card, run, archived: z.literal("archived"),
});
export type HermesArchiveReceipt = z.infer<typeof archiveReceipt>;

export function digestArchiveAdmission(scope: HermesArchiveAdmission["scope"]): string {
  return createHash("sha256").update(JSON.stringify(scope, Object.keys(scope).sort())).digest("hex");
}

export function matchesArchiveReceipt(receipt: HermesArchiveReceipt, admission: HermesArchiveAdmission): boolean {
  return receipt.operation === admission.operation && receipt.digest === admission.digest
    && receipt.approval === admission.scope.approval && receipt.card === admission.scope.card
    && receipt.run === admission.scope.run;
}
