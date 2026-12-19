import type { EventId, SessionId, TaskId, WorkspaceId } from "@praxis/contracts";
import type { CollaborationAttemptScope } from "./manager-collaborations.model.js";
import type { ReservationRequest } from "../daily-plan-reservations.js";

export type PreparedWorkerProfile = {
  name: string;
  provider: string;
  model: string;
  identity: string;
  terminalGit?: boolean;
};

export type ManagedWorkflowAdoption = {
  findingKey: string;
  revision: number;
  skill: { skillId: string; version: number; digest: string };
  evidenceDigest: string;
  explicitSelectors: string[];
  explicitCount: number;
  inferredCount: number;
};

export type HeldJiraAdmission = {
  scope: { cloudId: string; site: string; issueId: string; board: string; cardId: string };
  boardIdentity: string;
  held: { workspaceId: string; intakeKey: string; sourceRevision: string };
  updatedAt: string;
  statusId: string;
  statusName: string;
};

export type ManagedDelegation = {
  workspaceId: WorkspaceId;
  taskId: TaskId;
  sessionId: SessionId;
  requestId: EventId;
  inputDigest: string;
  title: string;
  repositoryId: string;
  checkoutId: string;
  base: string;
  revision: string;
  checkoutIdentity: string;
  ownedPaths: string[];
  requiresTerminalGit?: boolean;
  clientRequest?: { id: string; version: number; acceptance: string[]; dependencies: string[]; uncertainties: string[];
    originalDigest?: string };
  profile: PreparedWorkerProfile;
  brief: string;
  heldCard?: { board: string; card: string; intakeKey: string; jira?: HeldJiraAdmission };
  dailyPlan?: { previewId: string; hold: Omit<ReservationRequest, "requestId">; allowance: number;
    version?: 2; profileIdentity?: string };
  knowledgeDigest?: string;
  workflow?: ManagedWorkflowAdoption;
  collaboration?: CollaborationAttemptScope;
};
