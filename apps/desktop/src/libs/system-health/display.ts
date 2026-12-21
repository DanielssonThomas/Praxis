import type { Check } from "./models/system-health.model";

export const features: Record<Check["id"], { label: string; impact: string; action: string }> = {
  host: { label: "Local host", impact: "Manager, tasks, approvals and reports require the local host.", action: "Retry the local host." },
  manager: { label: "Manager", impact: "Manager chat and new delegation require a connected Manager.", action: "Open Setup and check the Manager connection." },
  workers: { label: "Workers and agents", impact: "New assignments require a configured worker.", action: "Open Setup and check the worker profile." },
  provider: { label: "Provider sign-in", impact: "This check reads Manager configuration. It does not verify provider sign-in or test a model response.", action: "Open Setup and test the provider connection." },
  board: { label: "Kanban board", impact: "Task updates and native board inspection require Hermes Kanban.", action: "Check the managed board connection, then run checks again." },
  repositories: { label: "Repositories", impact: "Project discovery and scoped delegation require a registered repository.", action: "Check that the selected workspace and its repositories are available." },
  worktrees: { label: "Worktrees", impact: "Prepared workers need a separate checkout in the selected workspace.", action: "Check the selected workspace and Hermes runtime." },
  approvals: { label: "Approvals", impact: "Review and execution approvals may be unavailable.", action: "Check local access and the selected workspace." },
  metering: { label: "Metering", impact: "Reports and usage history depend on metering.", action: "Check collection in Settings when the workspace is available." },
  sync: { label: "Last Jira sync", impact: "Linked Jira cards may show older information.", action: "Check the configured Jira mirror, then run checks again." },
};

export const unverified: Partial<Record<Check["id"], { impact: string; action: string }>> = {
  worktrees: { impact: "Praxis can read the workspace and board. This does not verify worktree creation.",
    action: "Open Manager and review the checkout and preparation result for the assignment." },
  repositories: { impact: "This workspace has more than 24 registered checkouts, the limit for this check.",
    action: "Review the repository and checkout selected for the assignment in Manager." },
};

export const boardCheckUnavailable = {
  impact: "Praxis could not confirm Kanban board access or worktree creation.",
  action: "Check the selected workspace and Kanban board, then choose Run checks.",
};

export const workspaceCheckUnavailable = {
  impact: "Praxis could not confirm availability for this workspace.",
  action: "Check the selected workspace and choose Run checks before changing settings.",
};

export const states: Record<Check["state"], string> = {
  ready: "Available", starting: "Starting", unavailable: "Unavailable", unconfigured: "Not configured",
  disabled: "Disabled", stale: "Stale", unverified: "Unverified",
};
