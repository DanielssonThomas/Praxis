import type { RuntimeOutput, RuntimeSessionSnapshot, Usage } from "@praxis/contracts";
import type { RunActions } from "../run-actions.js";

export type Capability = { available: true } | { available: false; reason: string };

export type ReadHermesTurnReceipt = (query: {
  profile: string; nativeSession: string; idempotencyKey: string; fingerprint: string;
}) => Promise<string | undefined>;

export interface HermesCapabilities {
  submission: Capability;
  inspection: Capability;
  stop: Capability;
  liveOutput: Capability;
  manualGuidance: Capability;
  kanban: Capability;
}

export interface HermesOutputCursor {
  runId: string;
  seq: number;
  output: RuntimeOutput;
  truncated: boolean;
  tools?: RunActions;
}

export interface RunInspection {
  snapshot: RuntimeSessionSnapshot;
  usage: Usage;
}

export type RuntimeErrorCode =
  | "invalid_input"
  | "invalid_response"
  | "unauthorized"
  | "unsupported"
  | "assignment_mismatch"
  | "not_found"
  | "native_refused"
  | "unavailable";
