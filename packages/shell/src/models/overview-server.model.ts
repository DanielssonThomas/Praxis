import type { previewDailyDispatch } from "../daily-plan/dispatch.js";
import type { ApprovalActivity } from "@praxis/approvals";
import type { RuntimeSessionSnapshot, Session, Task, Usage, WorkerAssignment, WorkerObservation } from "@praxis/contracts";
import type { HermesRuntime } from "@praxis/hermes-runtime";
import type { HermesOutputCursor } from "@praxis/hermes-runtime";
import type { McpGrant } from "@praxis/mcp";
import type { OperationalStore } from "@praxis/state";
import type { CommitDailyPlanReview } from "../manager/models/delegation.model.js";
import type { SessionControlService } from "../session-control.js";
import type { HermesWorktreeService } from "../hermes-worktrees.js";
import type { SessionControlView } from "./session-control.model.js";
import type { AttemptObservation, AttemptPreference } from "../worker/overview-attempts.js";

export type PaneRuntime = { availability: "available"; snapshot: RuntimeSessionSnapshot; usage: Usage }
  | { availability: "unavailable"; reason: string };

export type WorktreeRegistration = Awaited<ReturnType<HermesWorktreeService["list"]>>[number];

export type LoadWorktrees = () => Promise<readonly WorktreeRegistration[]>;

export type OverviewView = "active" | "attention" | "history";

export interface OverviewPane {
  task: Task;
  session: Session;
  sessionName: string;
  ticket: string;
  highlighted: boolean;
  runtime: PaneRuntime;
  control: SessionControlView & { unavailableReason?: string };
  worker?: { runtime: "codex"; runId: string };
  worktree?: WorktreeRegistration["worktree"];
  usageNotice?: string;
  reason?: string;
  preference?: AttemptPreference;
  replacement?: { sessionId: Session["id"]; runId: string; page: number };
}

export interface OverviewProjection {
  panes: OverviewPane[];
  association: { available: true } | { available: false; reason: string };
  page: { number: number; count: number };
  sources: { codex: "available" | "unavailable" | "unconfigured";
    worktrees: "available" | "unavailable" | "unconfigured"; observedAt: string };
  counts?: Record<OverviewView, number>;
  manual?: { sessionId: string; page: number; draftKey?: string }[];
}

export type LoadCodex = () => Promise<readonly { assignment: WorkerAssignment; observation: WorkerObservation }[]>;

export interface OverviewOptions {
  store: OperationalStore;
  runtime: Pick<HermesRuntime, "inspectLiveAssignment">;
  loadGrants: () => Promise<McpGrant[]>;
  loadActivity?: () => Promise<ApprovalActivity[]>;
  preferenceActivity?: (store: OperationalStore, targets: ReadonlySet<string>) => ApprovalActivity[] | undefined;
  loadCodex?: LoadCodex;
  loadWorktrees?: LoadWorktrees;
  observeAttempt?: (workspaceId: AttemptPreference["workspaceId"], requestId: AttemptPreference["requestId"]) =>
    Promise<AttemptObservation | undefined>;
  managerPrincipal?: string;
  controls: SessionControlService;
}

export interface AssignmentObservation {
  cursor?: HermesOutputCursor;
  pending?: Promise<PaneRuntime>;
  completed?: boolean;
}

export type DailyDispatchPreview = NonNullable<ReturnType<typeof previewDailyDispatch>>;

export type DailyDispatchRoute = {
  preview(authorizeJournal?: () => void): Promise<DailyDispatchPreview | undefined>;
  reconcile?(): Promise<void>;
  confirm(draft: DailyDispatchPreview["opportunities"][number]): void;
  request(draft: DailyDispatchPreview["opportunities"][number], submissionId: string,
    store: OperationalStore, database: string, verify: () => void, commit?: CommitDailyPlanReview): Promise<{ requestId: string }>;
};
