import type { WorkflowClaim, WorkflowConcern, WorkflowSource } from "@praxis/contracts";
import type { pinWorkflowEvidence } from "../workflow-evidence.js";

export type Evidence = { source: WorkflowSource; scope: string; claims: WorkflowClaim[]; concerns: WorkflowConcern[]; schemaDigest?: string; issueTypeId?: string };

export type WorkflowEvidence = ReturnType<typeof pinWorkflowEvidence>;
