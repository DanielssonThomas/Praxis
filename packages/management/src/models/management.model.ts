import type { HermesRuntime } from "@praxis/hermes-runtime";
import type { McpGrant } from "@praxis/mcp";
import type { OperationalStore } from "@praxis/state";

export type Runtime = Pick<HermesRuntime, "submitTurn" | "inspectAssignment" | "inspectLiveAssignment">;

export interface Options {
  store: OperationalStore;
  runtime: Runtime;
  loadGrant: () => Promise<McpGrant>;
  profile: string;
  principalId: string;
  concurrency: number;
  maxAttempts: number;
  pollMs?: number;
  now?: () => number;
}
