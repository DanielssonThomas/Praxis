import type { Event, TaskId, WorkerAssignment, WorkerAssignmentRequest, WorkerObservation } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import type { VerificationRun } from "./effective-policy-axiom.model.js";

export interface EffectiveTaskAuthority {
  revision: number;
  root: string;
  brief: unknown;
  requirements: readonly unknown[];
  protectedPaths: readonly string[];
  verificationHost: unknown;
  reviewerId: string;
}

export interface Options {
  store: OperationalStore;
  loadGrants(): Promise<unknown>;
  loadAuthority(taskId: TaskId): Promise<EffectiveTaskAuthority | undefined>;
}

export interface IntegrationResult {
  admissionId: string;
  assignment: WorkerAssignment;
  observation: WorkerObservation;
  workerRoot: string;
}

export interface Completion extends IntegrationResult {
  review: { reviewerId: string; sourceDigest: string; receiptDigest: string };
  verification: VerificationRun;
}

export type Details = Extract<NonNullable<Event["details"]>, { type: `policy_${string}` }>;

export type AuthorityDetails = Extract<Details, { type: "policy_authority" }>;

export type SettlementDetails = Extract<Details, { type: "policy_settlement" }>;

export interface IntegrationScope {
  admission: Event;
  request: WorkerAssignmentRequest;
  plan: VerificationRun["plan"];
  version: AuthorityDetails;
  guardedPaths: readonly string[];
}

export type Write = "inserted" | "duplicate";

export type ErrorCode = "invalid_input" | "forbidden" | "not_found" | "authority_conflict" | "stale" | "unavailable" | "limit";
