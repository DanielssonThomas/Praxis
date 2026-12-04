import type { DesktopBridge } from "../../native/desktop-bridge.service";

export type Health = Extract<Awaited<ReturnType<DesktopBridge["inspectSystemHealth"]>>, { status: "ok" }>["data"];
type Check = Health["checks"][number];

export const features: Record<Check["id"], { label: string; impact: string; action: string }> = {
  host: { label: "Local host", impact: "Manager, tasks, approvals and reports require the local host.", action: "Retry the local host." },
  manager: { label: "Manager", impact: "Manager chat and new delegation require a connected Manager.", action: "Open Setup and check the Manager connection." },
  workers: { label: "Workers and agents", impact: "New assignments require a configured worker.", action: "Open Setup and check the worker profile." },
  provider: { label: "Provider sign-in", impact: "Provider access is needed for model responses.", action: "Open Setup to verify provider sign-in and then run checks again." },
  board: { label: "Kanban board", impact: "Task updates and native board inspection require Hermes Kanban.", action: "Check the managed board connection, then run checks again." },
  repositories: { label: "Repositories", impact: "Project discovery and scoped delegation require a registered repository.", action: "Check that the selected workspace and its repositories are available." },
  worktrees: { label: "Worktrees", impact: "Prepared worker checkouts require the supported native runtime and an available workspace.", action: "Check the workspace and Hermes runtime, then run checks again." },
  approvals: { label: "Approvals", impact: "Review and execution approvals may be unavailable.", action: "Check local access and the selected workspace." },
  metering: { label: "Metering", impact: "Reports and usage history depend on metering.", action: "Check collection in Settings when the workspace is available." },
  sync: { label: "Last Jira sync", impact: "Linked Jira cards may show older information.", action: "Check the configured Jira mirror, then run checks again." },
};

export const states: Record<Check["state"], string> = {
  ready: "Available", starting: "Starting", unavailable: "Unavailable", unconfigured: "Not configured",
  disabled: "Disabled", stale: "Stale", unverified: "Unverified",
};
