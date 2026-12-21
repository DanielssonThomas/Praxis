import type { SessionId } from "@praxis/contracts";
import type { HermesAssignment, HermesRuntime } from "@praxis/hermes-runtime";
import type { SessionControlState } from "@praxis/state";

export type ManualState = Extract<SessionControlState, { mode: "manual" }>;

export type NativeProof = "delivered" | "recorded";

export type ControlRuntime = Pick<HermesRuntime, "guidanceReady" | "guidanceBaseline" | "steerAssignment" | "reconcileGuidance">;

export type LoadControlBinding = (id: SessionId) => Promise<ControlBinding | undefined>;

export interface ControlBinding {
  assignment: HermesAssignment;
  enabled: boolean;
}

export interface SessionControlView {
  mode: "read_only" | "manual" | "automated_write";
  canTakeover: boolean;
  canGuide: boolean;
  draftKey?: string;
  canReturn: boolean;
  guidance: "none" | "pending" | "uncertain" | NativeProof;
}
