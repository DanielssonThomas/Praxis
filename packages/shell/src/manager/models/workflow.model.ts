import type { WorkflowSource } from "@praxis/contracts";
import type { CuratedSkills } from "@praxis/mcp";
import type { WorkflowEvidence } from "../../models/workflow-evidence.model.js";

export type Proposal = ReturnType<CuratedSkills["workflowProposal"]>;

export type WorkflowDependencies = {
  refreshEvidence(workspaceId: string, evidence: WorkflowEvidence): Promise<void>;
  loadValidator?: (root: string) => Promise<ConstructorParameters<typeof CuratedSkills>[0]["validate"]>;
};

export interface WorkflowRequirementRead {
  workspaceId: string;
  taskId: string;
  sessionId: string;
  findingKey: string;
  revision: number;
  skill: { skillId: string; version: number; digest: string };
  source: WorkflowSource;
}
