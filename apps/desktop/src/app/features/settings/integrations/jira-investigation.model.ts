import type { JiraAvailability, JiraOperation, JiraResource } from "../../../../generated/desktop-ipc";

export type JiraAction = "mirror" | "load" | "decision" | "investigate" | "revoke";
export const jiraOperations: Record<JiraResource["kind"], { code: JiraOperation; label: string }> = {
  jira_issue: { code: "read_jira_issue", label: "Read issue" },
  jira_fields: { code: "read_jira_fields", label: "Read project fields" },
  jira_transitions: { code: "read_jira_transitions", label: "Observe issue transitions" },
  jira_links: { code: "read_jira_links", label: "Read issue repository links" },
};

export const jiraAvailability: Record<JiraAvailability, string> = {
  available: "Observed", permission_denied: "Permission unavailable", unavailable: "Unavailable",
};

export function jiraResourceName(resource: JiraResource): string {
  return "issueKey" in resource ? resource.issueKey : `Project ${resource.projectId}, issue type ${resource.issueTypeId}`;
}

export function jiraResourceKey(resource: JiraResource): string {
  return `${resource.kind}:${resource.projectId}:${jiraResourceName(resource)}`;
}

export function hasIssueForRelatedReads(resources: JiraResource[]): boolean {
  return resources.every((resource) => resource.kind !== "jira_transitions" && resource.kind !== "jira_links"
    || resources.some((issue) => issue.kind === "jira_issue" && issue.projectId === resource.projectId && issue.issueKey === resource.issueKey));
}
