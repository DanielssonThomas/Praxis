import type { WorkerAssignment, WorkerAssignmentRequest } from "@praxis/contracts";
import type { CodexSkillResource } from "./curated-skills.model.js";
import type { CodexRun } from "../native.js";

export interface Staging {
  workspace: string;
  codexHome: string;
  userHome: string;
  task: WorkerAssignmentRequest["task"];
  session: WorkerAssignmentRequest["session"];
  signal: AbortSignal;
}

export interface CodexExecutorOptions {
  program: string;
  axiomRoot: string;
  root: string;
  model: string;
  workspaceOnly?: boolean;
  prepareWorkspace?: (scope: Staging) => Promise<void>;
  prepareProfile?: (scope: Staging) => Promise<void>;
  selectedSkills?: (scope: Pick<Staging, "task" | "session" | "signal">) => Promise<readonly CodexSkillResource[]>;
  authorizeLaunch?: (scope: Staging) => Promise<void>;
}

export type ErrorCode = "invalid_input" | "unsupported" | "assignment_mismatch" | "not_found" | "unavailable";

export interface Entry {
  assignment: WorkerAssignment;
  run: CodexRun;
  workspace: string;
  closed: Promise<void>;
  cleanup: { state: "pending" | "complete" | "failed" };
}
