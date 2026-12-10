import { createHash } from "node:crypto";
import type { CuratedSkills } from "@praxis/mcp";
import { InvestigationRequestError } from "./provider-investigation/requests.js";
import type { WorkflowEvidence } from "./models/workflow-evidence.model.js";

const skillId = "apply-verified-issue-workflow";
const description = "Use approved issue requirements to plan, delegate, and report verifiable work.";
const body = [
  "# Apply verified issue requirements", "",
  "1. Load the current scoped requirements and provenance through the authorized local workflow reader when needed.",
  "2. Use explicit requirements as acceptance criteria. Ask a focused question when the source is incomplete, missing, ambiguous, changed, or conflicting.",
  "3. Treat inferred requirements as questions for review. Carry forward the confirmed criteria and provenance when delegating, within the approved context.",
  "4. Report the observed outcome for each criterion and identify remaining uncertainty. Keep issue text and source identifiers in their approved context.",
].join("\n");

function draft(version: number) {
  return {
    skillId, description, body,
    owner: "Praxis workflow curation",
    lifecycle: "Review when a workflow mapping or its source metadata changes.",
    verification: "Recheck classified requirements, current consent, and schema against the reviewed on-device example.",
    evaluation: {
      id: "verified-issue-workflow-replay", version: "1", skill: { id: skillId, version: String(version) },
      profiles: [], fixture: "tests/fixtures/workflow", requiredCapabilities: [], principleIds: ["AX-04", "AX-05", "AX-08"],
      prompt: "Use the approved local example to identify the explicit requirements, the unresolved questions, and the evidence to report.",
      assertions: [{ id: "qualified-requirements", description: "Use only current, explicit requirements as acceptance criteria and retain the source boundary.", grader: "review.knowledge-scope", required: true }],
    },
  };
}

export function publicationPlan(service: CuratedSkills, findingKey: string, evidence: WorkflowEvidence) {
  if (evidence.concerns.length || !evidence.claims.some(({ classification }) => classification === "explicit")) {
    throw new InvestigationRequestError(409, "review_required", "Resolve the current evidence questions before approving this workflow.");
  }
  const current = service.publishedOwner(skillId);
  if (!current) return { decision: "create" as const, draft: draft(1) };
  if (!current.workflow) {
    throw new InvestigationRequestError(409, "identity_conflict", "The generic workflow skill has another published owner.");
  }
  const { markdown } = service.read(current);
  if (markdown.endsWith("\n\n" + body + "\n")) {
    return { decision: "reuse" as const, reference: { skillId, version: current.version } };
  }
  if (current.findingKey !== findingKey) {
    throw new InvestigationRequestError(409, "stale_review", "The owning workflow proposal needs to evaluate the revised generic procedure first.");
  }
  return { decision: "update" as const, previousVersion: current.version, draft: draft(current.version + 1) };
}

export function workflowScopeDigest(evidence: WorkflowEvidence): string {
  return createHash("sha256").update(JSON.stringify([evidence.source.provider, evidence.scope])).digest("hex");
}

export function publicationSummary(plan: ReturnType<typeof publicationPlan>) {
  return {
    decision: plan.decision,
    skillId,
    version: plan.decision === "reuse" ? plan.reference.version : plan.decision === "update" ? plan.previousVersion + 1 : 1,
  };
}
