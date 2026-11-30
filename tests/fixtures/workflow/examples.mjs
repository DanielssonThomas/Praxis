// Everything in this fixture belongs to synthetic work items.
export const requirement = "Verify the application using the URL allocated to this worker.";
export const inferred = "Must preserve the source branch.";

export const githubWorkflowIssue = {
  reference: { provider: "github", repository: "fixture-labs/marker-app", number: 27 },
  body: [
    "## Background", "<!--", "## Requirements", "- Hidden example.", "-->",
    "~~~markdown", "## Requirements", "- Fenced example.", "~~~",
    "## Acceptance criteria", "- [ ] " + requirement, "> - Quoted example.",
    "- [ ] Attach the Playwright trace to the worker evidence.", "Refs fixture-labs/marker-app#54",
    "## Other notes", inferred,
  ].join("\n"),
};

export const projectId = "20140";
export const issueTypeId = "20141";
export const richField = "customfield_20143";
export const booleanField = "customfield_20145";
export const numericField = "customfield_20146";
export const issueKey = "FIXTURE-27";
export const jiraSite = "fixture.atlassian.net";
export const jiraUrl = `https://${jiraSite}/browse/${issueKey}`;
const paragraph = (text) => ({ type: "paragraph", content: [{ type: "text", text }] });
const heading = (text) => ({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text }] });
const doc = (...content) => ({ type: "doc", version: 1, content });

export const jiraWorkflowIssue = {
  id: "20147", key: issueKey,
  names: { [richField]: "Implementation details", [booleanField]: "Visibility", [numericField]: "Minimal count" },
  schema: {
    [richField]: { type: "string", custom: "fixture-rich-text" },
    [booleanField]: { type: "boolean" }, [numericField]: { type: "number" },
  },
  fields: {
    summary: "Verify the fixture", description: doc(paragraph(inferred)),
    project: { id: projectId, key: "FIXTURE", name: "Synthetic workspace" },
    issuetype: { id: issueTypeId, name: "Task" }, status: { id: "20149", name: "In Progress" },
    [richField]: doc(heading("Acceptance criteria"), paragraph(requirement)),
    [booleanField]: false, [numericField]: 0,
  },
};

export const jiraWorkflowMetadata = {
  projectId, issueTypeId, url: `https://${jiraSite}/rest/api/3/issue/createmeta/${projectId}/issuetypes/${issueTypeId}`,
  observedAt: "2026-01-01T00:00:00.000Z", availability: "available", pageComplete: true, administrativeContext: "unknown",
  fields: Object.entries(jiraWorkflowIssue.schema).map(([id, schema]) => ({ id, name: jiraWorkflowIssue.names[id], schema, required: true })),
};
