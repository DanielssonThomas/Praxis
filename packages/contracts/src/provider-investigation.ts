import { z } from "zod";

export const githubRepositorySchema = z.string()
  .regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/i)
  .toLowerCase()
  .refine((value) => !value.endsWith("/.") && !value.endsWith("/.."));

export const githubIssueNumberSchema = z.int().positive();
export const investigationResourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("issue"), repository: githubRepositorySchema, issueNumber: githubIssueNumberSchema }),
  z.strictObject({ kind: z.literal("repository"), repository: githubRepositorySchema }),
  z.strictObject({ kind: z.literal("issue_types"), repository: githubRepositorySchema }),
]);
export type InvestigationResource = z.infer<typeof investigationResourceSchema>;

export function investigationResourceKey(resource: InvestigationResource): string {
  return resource.kind === "issue" ? `issue:${resource.repository}#${resource.issueNumber}` : `${resource.kind}:${resource.repository}`;
}

export const investigationResourcesSchema = z.array(investigationResourceSchema).max(8)
  .refine((resources) => new Set(resources.map(investigationResourceKey)).size === resources.length);

const processingContextId = "on-device-workflow-v1";
export const investigationContextSchema = z.strictObject({
  id: z.string().regex(/^on-device-workflow-v[1-9]\d{0,4}$/u), provider: z.literal("local"), model: z.null(),
});

export const investigationContext = { id: processingContextId, provider: "local", model: null } as const;

export const investigationSource = { provider: "github", site: "github.com" } as const;
export const investigationSourceSchema = {
  provider: z.literal(investigationSource.provider), site: z.literal(investigationSource.site),
};
export const investigationContextChoiceSchema = z.string().min(1).max(100);
export const investigationOperationSchema = z.enum(["read_issue", "sample_issues", "read_issue_types"]);
export function investigationOperation(resource: InvestigationResource): z.infer<typeof investigationOperationSchema> {
  return ({ issue: "read_issue", repository: "sample_issues", issue_types: "read_issue_types" } as const)[resource.kind];
}

export const investigationIdSchema = z.templateLiteral(["investigation_", z.uuid()]).brand<"investigation">();
export const investigationConsentFields = {
  ...investigationSourceSchema, context: investigationContextSchema,
  resources: investigationResourcesSchema,
  operations: z.array(investigationOperationSchema).max(3),
};

export const investigationStatusSchema = z.enum(["approved", "declined", "revoked"]);
export const investigationEvidenceSchema = z.strictObject({
  repository: githubRepositorySchema,
  issueNumber: githubIssueNumberSchema,
  url: z.string().max(210),
  bodyAvailable: z.boolean(),
  sections: z.array(z.enum(["requirements", "acceptance_criteria"])).max(2),
  hasChecklist: z.boolean(),
  labels: z.array(z.string().min(1).max(50)).max(12),
  state: z.enum(["open", "closed"]).nullable(),
});
export type InvestigationEvidence = z.infer<typeof investigationEvidenceSchema>;

export const investigationMetadataSchema = z.strictObject({
  repository: githubRepositorySchema,
  url: z.string().max(210),
  availability: z.enum(["available", "unavailable"]),
  issueTypes: z.array(z.string().min(1).max(50)).max(20),
});
export type InvestigationMetadata = z.infer<typeof investigationMetadataSchema>;
