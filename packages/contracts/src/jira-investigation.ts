import { z } from "zod";

export const jiraSiteSchema = z.string().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/u);
export const jiraProjectIdSchema = z.string().regex(/^[1-9]\d{0,18}$/u);
export const jiraIssueKeySchema = z.string().toUpperCase().regex(/^[A-Z][A-Z0-9_]{0,39}-[1-9]\d{0,18}$/u);
export const jiraFieldIdSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,95}$/u);
export const jiraConnectionSchema = z.enum(["bearer", "atlassian_mcp"]);
export type JiraConnectionKind = z.infer<typeof jiraConnectionSchema>;
export const jiraSourceSchema = { provider: z.literal("jira"), site: jiraSiteSchema, connection: z.literal("atlassian_mcp").optional() };
export type JiraSource = { provider: "jira"; site: string; connection?: "atlassian_mcp" };

const issueScope = { projectId: jiraProjectIdSchema, issueKey: jiraIssueKeySchema };
export const jiraResourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("jira_issue"), ...issueScope }),
  z.strictObject({ kind: z.literal("jira_fields"), projectId: jiraProjectIdSchema, issueTypeId: jiraProjectIdSchema }),
  z.strictObject({ kind: z.literal("jira_transitions"), ...issueScope }),
  z.strictObject({ kind: z.literal("jira_links"), ...issueScope }),
]);
export type JiraResource = z.infer<typeof jiraResourceSchema>;
export const jiraOperationSchema = z.enum(["read_jira_issue", "read_jira_fields", "read_jira_transitions", "read_jira_links"]);

export function jiraOperation(resource: JiraResource): z.infer<typeof jiraOperationSchema> {
  return ({
    jira_issue: "read_jira_issue", jira_fields: "read_jira_fields",
    jira_transitions: "read_jira_transitions", jira_links: "read_jira_links",
  } as const)[resource.kind];
}

export function jiraResourceKey(resource: JiraResource): string {
  return `${resource.kind}:${resource.projectId}:${"issueKey" in resource ? resource.issueKey : resource.issueTypeId}`;
}
export const jiraResourcesSchema = z.array(jiraResourceSchema).max(8).refine((resources) =>
  new Set(resources.map(jiraResourceKey)).size === resources.length &&
  resources.every((resource) => !("issueKey" in resource) || resource.kind === "jira_issue" ||
    resources.some((issue) => issue.kind === "jira_issue" && resource.projectId === issue.projectId && resource.issueKey === issue.issueKey)));

const name = z.string().min(1).max(200);
const url = z.url().max(500);
const instant = z.iso.datetime();
export const jiraNamedIdSchema = z.strictObject({ id: jiraProjectIdSchema, name });
export const jiraFieldSchema = z.strictObject({
  type: name.optional(),
  items: name.optional(),
  system: name.optional(),
  custom: name.optional(),
  customId: jiraProjectIdSchema.optional(),
});
const fieldIdentity = { id: jiraFieldIdSchema, name: name.nullable(), schema: jiraFieldSchema.nullable() };

const jiraFieldEvidence = z.strictObject({
  ...fieldIdentity, value: z.json(), truncated: z.boolean(),
});
export const jiraRequirementTextLimit = 2_000;
export const jiraRequirementCountLimit = 80;
const jiraRequirement = z.strictObject({
  kind: z.enum(["explicit", "inferred"]), fieldId: jiraFieldIdSchema, text: z.string().min(1).max(jiraRequirementTextLimit),
});
const jiraQuestion = z.strictObject({
  kind: z.enum(["ambiguous_field", "conflict"]), fields: z.array(jiraFieldIdSchema).min(1).max(2),
  text: z.string().min(1).max(2_500),
});
export const jiraIssueSnapshotSchema = z.strictObject({
  id: jiraProjectIdSchema, key: jiraIssueKeySchema, url, observedAt: instant,
  project: jiraNamedIdSchema.extend({ key: z.string().min(1).max(40) }),
  issueType: jiraNamedIdSchema, status: jiraNamedIdSchema,
  fields: z.array(jiraFieldEvidence).max(180), fieldsOmitted: z.boolean(),
  requirements: z.array(jiraRequirement).max(jiraRequirementCountLimit), requirementsOmitted: z.boolean().optional(),
  questions: z.array(jiraQuestion).max(40),
});
export type JiraIssueSnapshot = z.infer<typeof jiraIssueSnapshotSchema>;

export const jiraMetadataSchema = z.strictObject({
  projectId: jiraProjectIdSchema, issueTypeId: jiraProjectIdSchema, url, observedAt: instant,
  availability: z.enum(["available", "permission_denied", "unavailable"]),
  pageComplete: z.boolean(),
  administrativeContext: z.literal("unknown"),
  fields: z.array(z.strictObject({ ...fieldIdentity, required: z.boolean().nullable() })).max(60),
});
export type JiraMetadata = z.infer<typeof jiraMetadataSchema>;

export const jiraTransitionSnapshotSchema = z.strictObject({
  projectId: jiraProjectIdSchema, issueKey: jiraIssueKeySchema, status: jiraNamedIdSchema,
  url, observedAt: instant, principal: name,
  availability: z.enum(["available", "permission_denied", "unavailable"]),
  transitions: z.array(jiraNamedIdSchema.extend({
    to: jiraNamedIdSchema,
    available: z.boolean().nullable(),
    fields: z.array(z.strictObject({ ...fieldIdentity, required: z.boolean().nullable() })).max(30),
  })).max(25),
});
export type JiraTransitionSnapshot = z.infer<typeof jiraTransitionSnapshotSchema>;

export const jiraLinkSnapshotSchema = z.strictObject({
  projectId: jiraProjectIdSchema, issueKey: jiraIssueKeySchema, url, observedAt: instant,
  availability: z.enum(["available", "permission_denied", "unavailable"]),
  links: z.array(z.strictObject({ id: jiraProjectIdSchema, relationship: name.nullable(), url })).max(30),
});
export type JiraLinkSnapshot = z.infer<typeof jiraLinkSnapshotSchema>;

const schemaEvidence = {
  projectId: jiraProjectIdSchema, issueTypeId: jiraProjectIdSchema, fieldId: jiraFieldIdSchema,
  source: z.enum(["issue", "create_metadata"]), url, observedAt: instant,
};
const jiraKnownSchema = z.strictObject({ ...schemaEvidence, schema: jiraFieldSchema });
const jiraSchemaChange = z.strictObject({
  ...schemaEvidence, before: jiraFieldSchema, after: jiraFieldSchema,
  previousUrl: url, previouslyObservedAt: instant,
});
export const jiraProfileSchema = z.strictObject({
  issues: z.array(jiraIssueSnapshotSchema).max(8),
  metadata: z.array(jiraMetadataSchema).max(8),
  transitions: z.array(jiraTransitionSnapshotSchema).max(12),
  links: z.array(jiraLinkSnapshotSchema).max(8),
  knownSchemas: z.array(jiraKnownSchema).max(512),
  schemaChanges: z.array(jiraSchemaChange).max(60),
});
export type JiraProfile = z.infer<typeof jiraProfileSchema>;

export function emptyJiraProfile(): JiraProfile {
  return { issues: [], metadata: [], transitions: [], links: [], knownSchemas: [], schemaChanges: [] };
}
