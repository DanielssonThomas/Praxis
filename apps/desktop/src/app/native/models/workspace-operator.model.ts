import type { WorkspaceRegistry } from "../../../generated/desktop-ipc";

export type WorkspaceScope = "overview" | "reports" | "kanban" | "activity" | "workspaces" | "investigation" | "jira-investigation";
export type ScopeAccess = "managed" | "manual" | "locked";
export type SelectedWorkspace = { kind: "verified"; selected: WorkspaceRegistry["selected"] }
  | { kind: "unavailable" | "denied" };
