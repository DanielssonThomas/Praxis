import type { WorkspaceId, WorkspaceStatus } from "@praxis/contracts";
import type { HermesAssignment } from "@praxis/hermes-runtime";

export interface TurnRow {
  turn_id: string;
  session_id: string;
  prompt_digest: string;
  run_id: string | null;
  settled: number;
}

export type WorkspaceInitIntent = "initial" | "refresh";

export type WorkspaceInitReceipt = {
  turn_id: string;
  intent: WorkspaceInitIntent;
  gateway: string;
  sent_at: number | null;
  preparation_failed: number;
  batch: number;
  outcome: "completed" | "failed" | "stopped" | "interrupted" | null;
  assignment?: HermesAssignment;
};

export type ManagerTurn =
  | { kind: "busy" | "stale" | "unconfirmed" }
  | { kind: "ready"; assignment?: HermesAssignment; skillPrompt?: string; handover?: ResetHandover };

export type BriefingActivityScope = { workspaceId: WorkspaceId; anchor: string };

export type BriefingGeneration = {
  binding: string; generation: string; activity: BriefingActivityScope; lastActivity: number;
};

export type ManagerHandover = {
  workspaceId: string;
  repositories: number;
  initialization: WorkspaceStatus;
};

export type ResetHandover = { binding: string; handover: ManagerHandover };

export type ManagerResetScope = {
  binding: string;
  handover?: ManagerHandover;
  verify(): void;
};

export type ResetRequest = { key: string; generation: string };

export type ResetResult = { kind: "completed"; generation: string } | { kind: "busy" | "conflict" };

export type Replacement = { reset_id: string; profile: string; binding: string; generation: string; completed: number };

export type ResetRow = {
  profile: string; binding: string; previous_generation: string; next_session: string;
  workspace_id: string | null; repositories: number | null; initialization: ManagerHandover["initialization"] | null;
};
