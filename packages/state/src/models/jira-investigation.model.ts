import type { JiraIssueSnapshot, JiraLinkSnapshot, JiraMetadata, JiraProfile, JiraTransitionSnapshot } from "@praxis/contracts";

export type JiraFinding =
  | { issue: JiraIssueSnapshot }
  | { fields: JiraMetadata }
  | { transitions: JiraTransitionSnapshot }
  | { links: JiraLinkSnapshot };

export type KnownSchema = JiraProfile["knownSchemas"][number];
