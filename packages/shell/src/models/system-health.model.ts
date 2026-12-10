import type { SystemHealthCheck } from "@praxis/state";
import type { WorkerProfileAuthority } from "../manager/models/delegation.model.js";
import type { workspaceRoutesFromEnv } from "../workspace/index.js";

export type State = SystemHealthCheck["state"];

export type Observation = Pick<SystemHealthCheck, "state" | "observedAt">;

export type Dependencies = {
  managerStatus(): Promise<"connected" | "unavailable" | "unconfigured">;
  workspaces: ReturnType<typeof workspaceRoutesFromEnv>;
  workers?: WorkerProfileAuthority;
  worktreesEnabled: boolean;
  approvalsEnabled: boolean;
  boardEnabled: boolean;
  reportsEnabled: boolean;
  settingsFile: string;
};
