import { z } from "zod";
import { githubIssueNumberSchema, githubRepositorySchema } from "./provider-investigation.js";
import { jiraIssueKeySchema, jiraProjectIdSchema, jiraSiteSchema } from "./jira-investigation.js";

export const workflowDigestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const workflowSourceSchema = z.discriminatedUnion("provider", [
  z.strictObject({ provider: z.literal("github"), repository: githubRepositorySchema, issueNumber: githubIssueNumberSchema }),
  z.strictObject({ provider: z.literal("jira"), site: jiraSiteSchema, projectId: jiraProjectIdSchema, issueKey: jiraIssueKeySchema }),
]);
export type WorkflowSource = z.infer<typeof workflowSourceSchema>;

export const workflowClaimSchema = z.strictObject({
  classification: z.enum(["explicit", "inferred"]),
  selector: z.string().min(1).max(96),
  text: z.string().min(1).max(2_000),
});
export type WorkflowClaim = z.infer<typeof workflowClaimSchema>;

export const workflowConcernSchema = z.strictObject({
  kind: z.enum(["missing_requirements", "missing_field", "ambiguous_field", "conflict", "incomplete", "schema_unavailable", "schema_changed"]),
  selectors: z.array(z.string().min(1).max(96)).max(2),
});
export type WorkflowConcern = z.infer<typeof workflowConcernSchema>;

export const githubWorkflowObservationSchema = z.strictObject({
  repository: githubRepositorySchema,
  issueNumber: githubIssueNumberSchema,
  claims: z.array(workflowClaimSchema).max(24),
  concerns: z.array(workflowConcernSchema).max(24),
});
export type GitHubWorkflowObservation = z.infer<typeof githubWorkflowObservationSchema>;
