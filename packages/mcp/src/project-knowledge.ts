import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { workspaceIdSchema } from "@praxis/contracts";
import { z } from "zod";

export const knowledgeRepositoryId = z.templateLiteral(["repository_", z.uuid()]);
export const knowledgeCheckoutId = z.templateLiteral(["checkout_", z.uuid()]);
const gitObject = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const relativeSourcePath = z.string().min(1).max(512).regex(/^[a-z0-9._/-]+$/i)
  .refine((path) => path.split("/").every((part) => part && part !== "." && part !== ".."));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const factIdentity = z.string().regex(/^fact_[a-f0-9]{64}$/);
const factStatus = z.enum(["declared", "observed", "inferred", "unknown"]);
const source = z.strictObject({
  commit: gitObject,
  path: relativeSourcePath.nullable(),
  blob: gitObject.nullable(),
  history: z.array(gitObject).max(12),
});
const proof = z.strictObject({ path: z.string().min(1).max(4_096), digest: digest.nullable() });
export type KnowledgeGitProof = z.infer<typeof proof>;

export const projectFactSchema = z.strictObject({
  id: factIdentity,
  category: z.enum(["purpose", "alias", "technology", "readme", "policy", "skill", "hook", "verification", "convention", "relationship"]),
  status: z.union([factStatus, z.literal("confirmed")]),
  summary: z.string().min(1).max(240),
  source,
  targetRepositoryId: knowledgeRepositoryId.nullable(),
  targetSource: z.strictObject({ repositoryId: knowledgeRepositoryId, checkoutId: knowledgeCheckoutId, source }).nullable(),
  confirmation: z.strictObject({ priorStatus: factStatus.exclude(["unknown"]), confirmedAt: z.iso.datetime() }).nullable(),
});

export const knowledgeSnapshotSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  repositoryId: knowledgeRepositoryId,
  checkoutId: knowledgeCheckoutId,
  commit: gitObject,
  inspectedAt: z.iso.datetime(),
  packageName: z.string().min(1).max(120).nullable(),
  fingerprint: digest,
  gitProof: z.array(proof).min(1).max(5),
  facts: z.array(projectFactSchema).max(48),
});
export type KnowledgeSnapshot = z.infer<typeof knowledgeSnapshotSchema>;
export type ProjectFact = z.infer<typeof projectFactSchema>;

export const knowledgeRecordSchema = z.strictObject({
  version: z.literal(1),
  current: knowledgeSnapshotSchema,
  superseded: z.array(knowledgeSnapshotSchema).max(3),
});
export type KnowledgeRecord = z.infer<typeof knowledgeRecordSchema>;

export const knowledgeRefreshSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  repositoryId: knowledgeRepositoryId,
  checkoutId: knowledgeCheckoutId,
});
export const knowledgeConfirmSchema = knowledgeRefreshSchema.extend({ factId: factIdentity, fingerprint: digest });

const repositoryIds = z.array(knowledgeRepositoryId).min(1).max(24)
  .refine((ids) => new Set(ids).size === ids.length, "Repository IDs must be unique");
export const knowledgeScopeSchema = z.strictObject({ workspaceId: workspaceIdSchema, repositoryIds });
export type KnowledgeScope = z.infer<typeof knowledgeScopeSchema>;

export function workspaceKnowledgeDirectory(workspaceRoot: string): string {
  const managed = join(workspaceRoot, "praxis");
  const knowledge = join(managed, "knowledge");
  if (realpathSync(workspaceRoot) !== workspaceRoot || !lstatSync(managed).isDirectory() || !lstatSync(knowledge).isDirectory()) {
    throw new Error("The registered workspace knowledge folder is unavailable.");
  }
  const physical = realpathSync(knowledge);
  if (dirname(physical) !== realpathSync(managed) || dirname(dirname(physical)) !== workspaceRoot) {
    throw new Error("The registered workspace knowledge folder changed.");
  }
  return physical;
}

function terms(value: string) {
  return [...new Set(value.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])].slice(0, 12);
}

export function relevantKnowledge(records: KnowledgeRecord[], scope: KnowledgeScope, query: string, limit: number) {
  const words = terms(query);
  // A relation exposes both ends of a source. Both repositories need to be in the requested grant.
  const permitted = new Set(scope.repositoryIds);
  const currentCommit = new Map(records.map(({ current }) => [current.repositoryId, current.commit]));
  const facts = records.flatMap(({ current }) => current.facts.flatMap((fact) => {
    if (fact.targetRepositoryId && !permitted.has(fact.targetRepositoryId)) return [];
    if (fact.targetSource && currentCommit.get(fact.targetSource.repositoryId) !== fact.targetSource.source.commit) return [];
    const relevant = `${fact.category} ${fact.summary} ${fact.source.path ?? ""}`.toLowerCase();
    const score = words.filter((word) => relevant.includes(word)).length;
    return score ? [{ score, workspaceId: current.workspaceId, repositoryId: current.repositoryId, checkoutId: current.checkoutId,
      inspectedAt: current.inspectedAt, ...fact }] : [];
  }));
  return facts.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .slice(0, Math.min(12, limit)).map(({ score: _score, ...fact }) => fact);
}
