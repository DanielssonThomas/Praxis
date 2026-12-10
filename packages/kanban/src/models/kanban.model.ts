import type { GitHubIssueReference, ImportTarget, Task } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";

export type NativeTask = { nativeId: string; task: Task; status: string; assignee: string | null };

export type KanbanTask = NativeTask & { links: GitHubIssueReference[] };

export interface KanbanProjection {
  tasks: KanbanTask[];
  provider: { available: true } | { available: false; reason: string };
}

export type ErrorCode = "invalid_input" | "not_found" | "unavailable" | "unauthorized" | "unsupported";

export type ReviewedWorkerRuntime = { executable: string; releaseRoot: string; current(): Promise<boolean> };

export type VerifyJiraImport = (target: ImportTarget, confirm: boolean) =>
  Promise<Parameters<OperationalStore["ticketIntake"]["reserve"]>[2]>;

export type GitHubIssueExample = {
  issueId?: string;
  title?: string;
  reference: GitHubIssueReference;
  body?: string;
  labels: string[];
  state: "open" | "closed" | null;
};
