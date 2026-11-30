import { createHash } from "node:crypto";
import { githubWorkflowObservationSchema, jiraRequirementTextLimit } from "@praxis/contracts";
import type { GitHubWorkflowObservation, JiraProfile, WorkflowClaim, WorkflowConcern, WorkflowSource } from "@praxis/contracts";
import type { GitHubIssueExample } from "@praxis/kanban";

const claimLimit = 24;
const bodyLimit = 65_536;
const textLimit = 2_000;
const heading = /^ {0,3}(#{1,6})[\t ]+(.+?)[\t ]*#*\s*$/u;
const requirementHeading = /^(requirements?|acceptance criteria)\s*:?$/iu;
const imperative = /^(?:must|shall)\b/iu;
const referenceLine = /^(?:references?|refs?|related|fixes|closes|resolves):?\s+(?:\S+\/)?(?:[\w.-]+)?#\d+\b/iu;
const inspectedJiraField = /^(?:summary|description|environment|customfield_[1-9]\d*)$/u;

function addConcern(concerns: WorkflowConcern[], kind: WorkflowConcern["kind"], selectors: string[] = []): void {
  if (concerns.length < claimLimit && !concerns.some((item) => item.kind === kind && item.selectors.join("\0") === selectors.join("\0"))) {
    concerns.push({ kind, selectors });
  }
}

function addConflicts(claims: readonly WorkflowClaim[], concerns: WorkflowConcern[]): void {
  const assertions = new Map<string, { positive?: string; negative?: string }>();
  for (const { text, selector } of claims) {
    const phrase = text.toLowerCase().replace(/\s+/gu, " ").replace(/[.!?]+$/u, "");
    const negation = /^(?:must|shall|do) not (.+)$/u.exec(phrase)?.[1];
    const predicate = negation ?? phrase.replace(/^(?:must|shall) /u, "");
    const value = assertions.get(predicate) ?? {};
    if (negation) value.negative ??= selector;
    else value.positive ??= selector;
    assertions.set(predicate, value);
  }
  for (const { positive, negative } of assertions.values()) {
    if (positive && negative) addConcern(concerns, "conflict", [...new Set([positive, negative])]);
  }
}

export function observeGitHubWorkflow({ reference, body }: GitHubIssueExample): GitHubWorkflowObservation {
  const claims: WorkflowClaim[] = [];
  const concerns: WorkflowConcern[] = [];
  if (body && Buffer.byteLength(body) > bodyLimit) addConcern(concerns, "incomplete");
  const lines = (body ?? "").slice(0, bodyLimit).replace(/<!--[\s\S]*?(?:-->|$)/gu, "").split(/\r?\n/u);
  let section: { selector: string; level: number } | undefined;
  let fence: string | undefined;
  for (const line of lines) {
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line)?.[1];
      if (closing?.[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    fence = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || /^(?: {4}|\t| {0,3}>)/u.test(line)) continue;
    const match = heading.exec(line);
    if (match) {
      const [, markers, label] = match;
      const criterion = requirementHeading.exec(label)?.[1].toLowerCase();
      if (criterion) section = { selector: criterion === "acceptance criteria" ? "acceptance_criteria" : "requirements", level: markers.length };
      else if (section && markers.length <= section.level) section = undefined;
      continue;
    }
    const clean = line.trim().replace(/^(?:[-*+]|\d{1,9}[.)])\s+(?:\[[xX ]\]\s+)?/u, "").trim();
    if (!clean || referenceLine.test(clean) || (!section && !imperative.test(clean))) continue;
    if (clean.length > textLimit || claims.length === claimLimit) {
      addConcern(concerns, "incomplete");
      continue;
    }
    claims.push({ classification: section ? "explicit" : "inferred", selector: section?.selector ?? "body", text: clean });
  }
  if (!claims.some(({ classification }) => classification === "explicit")) addConcern(concerns, "missing_requirements");
  addConflicts(claims, concerns);
  return githubWorkflowObservationSchema.parse({ repository: reference.repository, issueNumber: reference.number, claims, concerns });
}

type Evidence = { source: WorkflowSource; scope: string; claims: WorkflowClaim[]; concerns: WorkflowConcern[]; schemaDigest?: string; issueTypeId?: string };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function githubWorkflowEvidence(observation: GitHubWorkflowObservation): Evidence {
  const { repository, issueNumber, claims, concerns } = observation;
  return { source: { provider: "github", repository, issueNumber }, scope: repository, claims, concerns };
}

function missing(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);
}

export function jiraWorkflowEvidence(profile: JiraProfile, site: string): Evidence[] {
  return profile.issues.map((issue) => {
    const source = { provider: "jira" as const, site, projectId: issue.project.id, issueKey: issue.key };
    const scope = `${site}/${source.projectId}/${issue.issueType.id}`;
    const sameType = (item: { projectId: string; issueTypeId: string }) => item.projectId === source.projectId && item.issueTypeId === issue.issueType.id;
    const metadata = profile.metadata.find(sameType);
    const known = profile.knownSchemas.filter(sameType);
    const claims = issue.requirements.slice(0, claimLimit).map(({ kind, fieldId, text }) => ({ classification: kind, selector: fieldId, text }));
    const concerns: WorkflowConcern[] = [];
    if (!claims.some(({ classification }) => classification === "explicit")) addConcern(concerns, "missing_requirements");
    if (!metadata || metadata.availability !== "available" || !metadata.pageComplete) addConcern(concerns, "schema_unavailable");
    const requirementsOmitted = issue.requirementsOmitted ?? issue.requirements.some(({ text }) => text.length === jiraRequirementTextLimit);
    if (requirementsOmitted || issue.fieldsOmitted || issue.fields.some(({ truncated }) => truncated) || issue.requirements.length > claimLimit) {
      addConcern(concerns, "incomplete");
    }
    for (const field of metadata?.fields ?? []) {
      const value = issue.fields.find(({ id }) => id === field.id);
      if (field.required && missing(value?.value) && !["project", "issuetype", "status"].includes(field.id)) {
        addConcern(concerns, inspectedJiraField.test(field.id) && !value?.truncated ? "missing_field" : "incomplete", [field.id]);
      }
      if (value?.schema && field.schema && digest(value.schema) !== digest(field.schema)) addConcern(concerns, "schema_changed", [field.id]);
    }
    for (const field of issue.fields) {
      const current = known.find((item) => item.fieldId === field.id && item.source === "issue");
      if (current && digest(current.schema) !== digest(field.schema)) addConcern(concerns, "schema_changed", [field.id]);
    }
    for (const question of issue.questions) addConcern(concerns, question.kind, question.fields);
    const schemaDigest = digest({
      metadata: metadata && [metadata.availability, metadata.pageComplete, metadata.fields.map(({ id, schema, required }) => [id, schema, required]).sort()],
      issue: issue.fields.map(({ id, schema }) => [id, schema]).sort(),
      known: known.map(({ fieldId, source, schema }) => [fieldId, source, schema]).sort(),
    });
    return { source, scope, claims, concerns, schemaDigest, issueTypeId: issue.issueType.id };
  });
}

export function pinWorkflowEvidence(evidence: Evidence, consentId: string, connectionKey: string) {
  const evidenceDigest = digest([consentId, connectionKey, evidence]);
  return { ...evidence, consentId, evidenceDigest };
}

export type WorkflowEvidence = ReturnType<typeof pinWorkflowEvidence>;
