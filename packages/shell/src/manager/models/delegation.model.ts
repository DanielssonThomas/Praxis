import type { ApprovalActivity } from "@praxis/approvals";
import type { EventId, WorkspaceId } from "@praxis/contracts";
import type { ManagedDelegation, PreparedWorkerProfile } from "@praxis/state";
import type { ManagerWorkflow } from "../workflow.js";
import type { HeldJiraImportProof } from "../../jira/models/mcp-import.model.js";
import type { BeginResume } from "../resume.js";
import type { HeldTicketSelection } from "../delegation.js";

export type WorkerProfileAuthority = {
  qualify(name: string): Promise<PreparedWorkerProfile | undefined>;
  matches(profile: PreparedWorkerProfile): boolean;
  reporting?(profile: PreparedWorkerProfile): { token: string; endpoint: string } | undefined;
};

export type CommitDailyPlanReview = <T>(write: () => T) => T;

export type HeldTicketReview = { heldCard: NonNullable<ManagedDelegation["heldCard"]>; importProof?: HeldJiraImportProof };

export type DelegationDependencies = {
  operatorStop?: import("../../hermes-worktrees.js").HermesWorktreeService["requestOperatorStop"];
  questions?: import("../../hermes-worktrees.js").HermesWorktreeService["operatorQuestions"];
  pairedStop?: import("../../hermes-worktrees.js").HermesWorktreeService["requestPairedStop"];
  pairedStopStatus?: import("../../hermes-worktrees.js").HermesWorktreeService["pairedStopStatus"];
  reportingBoard?: import("@praxis/kanban").HermesKanban;
  telemetry?(managed: ManagedDelegation, after: number, limit: number, runId?: string):
    ReturnType<import("@praxis/kanban").HermesKanban["workerTelemetry"]>;
  workers?: WorkerProfileAuthority;
  changingActiveProfile?(workspaceId: WorkspaceId, identity?: string): boolean;
  workflows?: ManagerWorkflow;
  refresh?(workspaceId: WorkspaceId, preferredPlan?: string): Promise<void>;
  activity?(): Promise<ApprovalActivity[]>;
  inspect?(requestId: EventId): Promise<ApprovalActivity>;
  decide?(input: unknown, authorize: () => void): Promise<ApprovalActivity>;
  retryVerification?(requestId: ManagedDelegation["requestId"], workspaceId: WorkspaceId, runId: string): Promise<void>;
  requestResume?(input: BeginResume, verify: () => void): Promise<EventId>;
  reviewHeldTicket?(workspaceId: WorkspaceId, ticket: HeldTicketSelection): Promise<HeldTicketReview | undefined>;
};
