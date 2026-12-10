import type { EventId, WorkspaceId } from "@praxis/contracts";

export type CollaborationPreferences = { enabled: boolean; capacity: number };

export type CollaborationRole = { id: string; name: string; objective: string; ownedPaths: string[] };

export type CollaborationPlan = {
  id: string;
  workspaceId: WorkspaceId;
  inputDigest: string;
  repositoryId: string;
  checkoutId: string;
  checkoutIdentity: string;
  base: string;
  revision: string;
  objective: string;
  acceptance: string[];
  coordinator: CollaborationRole;
  workers: CollaborationRole[];
};

export type CollaborationEntryKind = "fact" | "decision" | "message" | "evidence";

export type CollaborationEntry = { kind: CollaborationEntryKind; text: string; recordedAt: string };

export type CollaborationChange = { path: string; mode: string | null; object: string | null };

export type CollaborationHandoff = {
  runId: string;
  nativeTaskId: string;
  commit: string;
  sourceIdentity: string;
  changes: CollaborationChange[];
  entries: CollaborationEntry[];
};

export type CollaborationAttemptScope = {
  planId: string;
  roleId: string;
  number: number;
  shared: CollaborationEntry[];
  integration?: { requestId: EventId; handoff: CollaborationHandoff }[];
};

export type CollaborationAttempt = {
  requestId: EventId;
  planId: string;
  roleId: string;
  number: number;
  phase: "requested" | "reserved" | "failed" | "settled";
  handoff?: CollaborationHandoff;
  detail?: string;
};

export type AttemptRow = Omit<CollaborationAttempt, "handoff" | "detail"> & { handoff: string | null; detail: string | null };
