import { z } from "zod";

export const relocationIdSchema = z.uuid();
export const relocationDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const relocationStatusSchema = z.enum(["review", "skipped", "moving", "recovery", "completed", "stale"]);

export const relocationWorktreeSchema = z.strictObject({
  path: z.string(),
  revision: z.string(),
  branch: z.string().nullable(),
  registered: z.boolean(),
  locked: z.boolean(),
});

export const relocationDetailsSchema = z.strictObject({
  repositoryId: z.string(),
  checkoutId: z.string(),
  name: z.string(),
  alias: z.string(),
  source: z.string(),
  destination: z.string(),
  revision: z.string().nullable(),
  branch: z.string().nullable(),
  linked: z.boolean(),
  worktrees: z.array(relocationWorktreeSchema),
  submodules: z.array(z.string()),
  references: z.array(z.string()),
  activeWork: z.array(z.string()),
  blockers: z.array(z.string()),
});

export const relocationPlanSchema = relocationDetailsSchema.extend({
  planId: relocationIdSchema,
  digest: relocationDigestSchema,
  status: relocationStatusSchema,
  message: z.string().nullable(),
});

export type RelocationDetails = z.infer<typeof relocationDetailsSchema>;
export type RelocationPlan = z.infer<typeof relocationPlanSchema>;
export type RelocationStatus = z.infer<typeof relocationStatusSchema>;
