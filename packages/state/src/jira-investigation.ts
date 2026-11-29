import { emptyJiraProfile, jiraProfileSchema } from "@praxis/contracts";
import type { JiraIssueSnapshot, JiraLinkSnapshot, JiraMetadata, JiraProfile, JiraTransitionSnapshot } from "@praxis/contracts";

export type JiraFinding =
  | { issue: JiraIssueSnapshot }
  | { fields: JiraMetadata }
  | { transitions: JiraTransitionSnapshot }
  | { links: JiraLinkSnapshot };

type KnownSchema = JiraProfile["knownSchemas"][number];
const contextKey = ({ projectId, issueTypeId, fieldId, source }: KnownSchema) => `${projectId}:${issueTypeId}:${fieldId}:${source}`;

function replace<T>(items: T[], current: T, identify: (item: T) => string, limit: number): T[] {
  const key = identify(current);
  return [...items.filter((value) => identify(value) !== key), current].slice(-limit);
}

function compareSchemas(profile: JiraProfile, findings: KnownSchema[]): void {
  const known = new Map(profile.knownSchemas.map((item) => [contextKey(item), item]));
  for (const observation of findings) {
    const key = contextKey(observation);
    const prior = known.get(key);
    if (prior && JSON.stringify(prior.schema) !== JSON.stringify(observation.schema)) {
      const { schema, ...source } = observation;
      profile.schemaChanges.push({
        ...source, before: prior.schema, after: schema, previousUrl: prior.url, previouslyObservedAt: prior.observedAt,
      });
    }
    known.delete(key);
    known.set(key, observation);
  }
  profile.knownSchemas = [...known.values()].slice(-512);
  profile.schemaChanges = profile.schemaChanges.slice(-60);
}

export function updateJiraProfile(stored: JiraProfile | undefined, finding: JiraFinding): JiraProfile {
  const profile = stored ?? emptyJiraProfile();
  if ("issue" in finding) {
    const issue = finding.issue;
    profile.issues = replace(profile.issues, issue, (item) => `${item.project.id}:${item.key}`, 8);
    compareSchemas(profile, issue.fields.flatMap((field) => field.schema ? [{
      projectId: issue.project.id, issueTypeId: issue.issueType.id, fieldId: field.id,
      source: "issue", url: issue.url, observedAt: issue.observedAt, schema: field.schema,
    }] : []));
  } else if ("fields" in finding) {
    const metadata = finding.fields;
    profile.metadata = replace(profile.metadata, metadata, (item) => `${item.projectId}:${item.issueTypeId}`, 8);
    compareSchemas(profile, metadata.fields.flatMap((field) => field.schema ? [{
      projectId: metadata.projectId, issueTypeId: metadata.issueTypeId, fieldId: field.id,
      source: "create_metadata", url: metadata.url, observedAt: metadata.observedAt, schema: field.schema,
    }] : []));
  } else if ("transitions" in finding) {
    profile.transitions = replace(profile.transitions, finding.transitions,
      (item) => `${item.projectId}:${item.issueKey}:${item.status.id}:${item.principal}`, 12);
  } else {
    profile.links = replace(profile.links, finding.links, (item) => `${item.projectId}:${item.issueKey}`, 8);
  }
  return jiraProfileSchema.parse(profile);
}
