import type { Action, ActionLifecycle, Approval, Event, EventId, RuntimeSessionSnapshot, SessionId } from "@praxis/contracts";
import type { HermesAssignment } from "@praxis/hermes-runtime";

export type RequestDetails = Extract<Event["details"], { type: "action_request" }>;

export type ActionRequest = { requestId: EventId; action: Action; actorId: RequestDetails["actorId"] };

export type DelegationScope = { scopeDigest: string; sessionId?: SessionId };

export type Stages = { [Transition in ActionLifecycle as Transition["stage"]]: Transition["value"] };

export type Stage = keyof Stages;

export type StageValue<S extends Stage> = Stages[S];

export type Evaluation = StageValue<"evaluation">;

export type ActiveEvaluation = Exclude<Evaluation, { mode: "refused" }>;

export type Decision = StageValue<"decision">;

export type ExecutionDecision = Extract<Decision, { kind: "approve" | "routine" }>;

export type Settlement = StageValue<"settlement">;

export type Binding = { assignment: HermesAssignment; scopeDigest: string };

export interface TaskDelegation {
  authorizesLocal?(request: ActionRequest): boolean;
  selectedWorkerChanged?(request: ActionRequest): boolean;
  localVisibility?(request: ActionRequest): boolean | undefined;
  sessionForDisplay?(request: ActionRequest): Promise<SessionId | undefined>;
  codexSessionForDisplay?(request: ActionRequest): Promise<SessionId | undefined>;
  hermesSessionForDisplay?(request: ActionRequest): Promise<SessionId | undefined>;
  reconcilePreparedAction?(request: ActionRequest): RuntimeSessionSnapshot | undefined;
  reconcileReviewedArchive?(request: ActionRequest): RuntimeSessionSnapshot | undefined;
  reconcileReviewedStop?(request: ActionRequest): Promise<RuntimeSessionSnapshot | { refusal: string } | undefined>;
  reconcileReviewedMessage?(request: ActionRequest): RuntimeSessionSnapshot | undefined;
  reconcileDailyDispatch?(request: ActionRequest): RuntimeSessionSnapshot | undefined;
  managedForDisplay?(request: ActionRequest): ManagedActivityScope | undefined;
  preview(request: ActionRequest): Promise<string | DelegationScope | { refusal: string } | undefined>;
  execute(request: ActionRequest, scopeDigest: string, authorize?: () => void): Promise<RuntimeSessionSnapshot>;
}

export type ActivityTicket = { nativeId: string; estimate?: { currency: string; low: number; high: number; revision: number } };

export type ManagedActivityScope = {
  scope: {
    workspace: string; repository: string; checkout: string; base: string; revision: string;
    profile: string; provider: string; model: string; ownedPaths: string[];
    attemptDetail?: string;
    workerNotSubmitted?: true;
  };
  ticket?: ActivityTicket;
};

export type ResumeReview = {
  role: string; runId: string; nativeId: string; reason: string; guidance: string; jiraIssueId?: string;
  blockKind: "needs_input" | "transient"; acknowledgedRunId?: string;
};

export type ApprovalActivity = ActionRequest & { targetName?: string; resumeReview?: ResumeReview;
  delegationRuntime?: "codex" | "hermes";
  stopReview?: { nativeId: string; runId: string };
  questionReview?: { nativeId: string; runId: string; text: string; question: string; acknowledgedRunId?: string };
  heldTicket?: {
  nativeId: string; title: string; refName: string; revision: string; allowedPaths: string[];
  archiveRunId?: string; verifiedSource?: string; stopRunId?: string;
  messageReview?: { runId: string; text: string; acknowledgedRunId?: string };
  plan?: { lane: string; ceiling: string; resources: string[] };
} } & Partial<ManagedActivityScope> & (
  | { state: "processing" }
  | { state: "attention"; approval: Approval; expiresAt: string }
  | { state: "resolved"; native: RuntimeSessionSnapshot }
  | { state: "denied" }
  | { state: "expired" | "invalidated" | "refused" | "uncertain" | "escalated"; reason: string }
);

export type ApprovalErrorCode = "invalid_input" | "not_found" | "invalid_approval" | "already_decided" | "expired"
  | "invalidated" | "control_busy";
