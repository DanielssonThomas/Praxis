import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  investigationContext, investigationSource, taskIdSchema, workflowDigestSchema, workflowSourceSchema, workspaceIdSchema,
} from "@praxis/contracts";
import type { WorkflowSource } from "@praxis/contracts";
import { githubIssueProviderFromEnv } from "@praxis/kanban";
import { CuratedSkills, loadSkillValidator, mcpAuthoritySchema, queueSkillReview } from "@praxis/mcp";
import type { McpGrant } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import type { ManagedWorkflowAdoption } from "@praxis/state";
import { z } from "zod";
import { jiraConnection } from "./jira-cloud.js";
import { InvestigationRequestError } from "./provider-investigation-requests.js";
import { publicationPlan, publicationSummary, workflowScopeDigest } from "./workflow-approval.js";
import { githubWorkflowEvidence, jiraWorkflowEvidence, pinWorkflowEvidence } from "./workflow-evidence.js";
import type { WorkflowEvidence } from "./workflow-evidence.js";

const revision = z.int().positive().max(0xFFFF_FFFF);
const rationale = z.string().trim().min(1).max(500).refine((value) => !/\p{Cc}/u.test(value));
const workspace = { workspaceId: workspaceIdSchema };
const proposal = { ...workspace, findingKey: z.string().regex(/^workflow-[a-f0-9]{55}$/u), revision };
const publication = z.strictObject({ decision: z.enum(["create", "reuse", "update"]), skillId: z.string().max(64), version: revision });
export const managerWorkflowRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list"), workspaceId: workspaceIdSchema.optional() }),
  z.strictObject({ kind: z.literal("inspect_example"), ...workspace, evidenceDigest: workflowDigestSchema }),
  z.strictObject({ kind: z.literal("propose"), ...workspace, taskId: taskIdSchema, evidenceDigest: workflowDigestSchema }),
  z.strictObject({ kind: z.literal("review"), ...proposal }),
  z.strictObject({ kind: z.literal("approve"), ...proposal, expected: publication, rationale }),
  z.strictObject({ kind: z.literal("reject"), ...proposal, rationale }),
]);
type Request = z.infer<typeof managerWorkflowRequest>;
type Authority = z.infer<typeof mcpAuthoritySchema>;
type Proposal = ReturnType<CuratedSkills["workflowProposal"]>;
type WorkflowDependencies = {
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

function stale() {
  return new InvestigationRequestError(409, "stale_review", "The approved workflow evidence changed. Inspect a current exact issue observation.");
}

function requireTask(store: OperationalStore, curator: McpGrant | undefined, taskId: string): asserts curator is McpGrant {
  if (!curator?.taskIds.some((id) => id === taskId) || !store.getTask(taskId)) {
    throw new InvestigationRequestError(403, "scope_denied", "The task is outside the current curation grant.");
  }
}

function evidenceFor(examples: WorkflowEvidence[], receipt: Proposal): WorkflowEvidence {
  const evidence = examples.find(({ evidenceDigest }) => evidenceDigest === receipt.evidenceDigest);
  if (!evidence || workflowScopeDigest(evidence) !== receipt.scopeDigest) throw stale();
  return evidence;
}

function explicitSelectors(evidence: WorkflowEvidence): string[] {
  return [...new Set(evidence.claims.filter(({ classification }) => classification === "explicit").map(({ selector }) => selector))].sort();
}

function withEvidence<T>(store: OperationalStore, workspaceId: string, consume: (examples: WorkflowEvidence[]) => T, insideClaim = false): T {
  const github = githubIssueProviderFromEnv();
  const jira = jiraConnection();
  const sources = [...(github ? [investigationSource] : []), ...(jira.source && jira.provider ? [jira.source] : [])];
  return store.providerInvestigations.withWorkflowSnapshots(workspaceId, sources, (states) => {
    const examples = states.flatMap(({ consent, sourceKey, profile }) => {
      if (consent.status !== "approved" || consent.context.id !== investigationContext.id) return [];
      if (consent.provider === "github" && sourceKey === github?.connectionIdentity && consent.operations.includes("read_issue")) {
        return (profile.githubWorkflow ?? []).filter(({ repository, issueNumber }) => consent.resources.some((resource) =>
          resource.kind === "issue" && resource.repository === repository && resource.issueNumber === issueNumber))
          .map((issue) => pinWorkflowEvidence(githubWorkflowEvidence(issue), consent.id, sourceKey));
      }
      if (consent.provider !== "jira" || sourceKey !== jira.sourceKey || !profile.jira || !consent.operations.includes("read_jira_issue")) return [];
      const metadata = profile.jira.metadata.filter(({ projectId, issueTypeId }) => consent.resources.some((resource) =>
        resource.kind === "jira_fields" && resource.projectId === projectId && resource.issueTypeId === issueTypeId));
      const issues = profile.jira.issues.filter(({ project, key }) => consent.resources.some((resource) =>
        resource.kind === "jira_issue" && resource.projectId === project.id && resource.issueKey === key));
      return jiraWorkflowEvidence({ ...profile.jira, issues, metadata }, consent.site).map((evidence) =>
        pinWorkflowEvidence(evidence, consent.id, sourceKey));
    });
    return consume(examples);
  }, insideClaim);
}

export class ManagerWorkflow {
  private active?: { directory: string; service: Promise<CuratedSkills | undefined> };
  private loaded?: CuratedSkills;

  constructor(private readonly authorityFile: string, private readonly operatorDigest: string, private readonly dependencies: WorkflowDependencies) {}

  close(): void {
    void this.active?.service.then((skills) => skills?.close()).catch(() => {});
  }

  private authority(): Authority {
    const authority = mcpAuthoritySchema.parse(JSON.parse(readFileSync(this.authorityFile, "utf8")));
    if (authority.grants.some(({ tokenDigest }) => tokenDigest === this.operatorDigest)) {
      throw new InvestigationRequestError(503, "authority_changed", "The local curation authority is unavailable.");
    }
    return authority;
  }

  private curator(authority: Authority): McpGrant | undefined {
    return authority.grants.find(({ principalId }) => principalId === authority.skills?.curatorPrincipalId);
  }

  private async service(authority: Authority): Promise<CuratedSkills | undefined> {
    const root = process.env.PRAXIS_AXIOM_ROOT;
    if (!authority.skills || !root) return;
    const directory = resolve(dirname(this.authorityFile), authority.skills.directory);
    if (this.active && this.active.directory !== directory) {
      throw new InvestigationRequestError(409, "authority_changed", "The curation directory changed. Reopen Praxis to use the updated authority.");
    }
    const current = this.active ??= {
      directory, service: (this.dependencies.loadValidator ?? loadSkillValidator)(root).then((validate) => new CuratedSkills({ directory, validate })),
    };
    try {
      const result = await current.service;
      if (this.active === current) this.loaded = result;
      return result;
    }
    catch {
      if (this.active === current) this.active = undefined;
      return undefined;
    }
  }

  private requireAuthority(initial: Authority): Authority {
    const current = this.authority();
    if (resolve(current.database) !== resolve(initial.database) || current.skills?.directory !== initial.skills?.directory
      || this.curator(current)?.tokenDigest !== this.curator(initial)?.tokenDigest
      || current.skills?.curatorPrincipalId !== initial.skills?.curatorPrincipalId) {
      throw new InvestigationRequestError(409, "authority_changed", "The local curation authority changed. Reload the current scope.");
    }
    return current;
  }

  async request(input: Request, store: OperationalStore, database: string) {
    const initial = this.authority();
    if (database !== resolve(initial.database)) throw new InvestigationRequestError(409, "authority_changed", "The local workflow database changed.");
    const service = await this.service(initial);
    const current = this.requireAuthority(initial);
    const curator = this.curator(current);
    if (input.kind === "list") {
      const workspaceId = input.workspaceId ?? store.providerInvestigations.snapshot(null).workspace?.id;
      return workspaceId ? this.view(workspaceId, store, service, curator)
        : { workspaceId: null, enabled: Boolean(service && curator), tasks: [], examples: [], proposals: [] };
    }
    const { workspaceId } = input;
    if (input.kind === "inspect_example") return this.view(workspaceId, store, service, curator, input.evidenceDigest);
    if (!service || !curator) {
      throw new InvestigationRequestError(503, "curation_unavailable", "Configure the local curator and pinned Axiom validator before curation.");
    }
    if (input.kind === "propose") {
      requireTask(store, curator, input.taskId);
      withEvidence(store, workspaceId, (examples) => {
        const evidence = examples.find(({ evidenceDigest }) => evidenceDigest === input.evidenceDigest);
        if (!evidence) throw stale();
        service.submitWorkflow({ workspaceId, taskId: input.taskId, evidenceDigest: evidence.evidenceDigest,
          scopeDigest: workflowScopeDigest(evidence) }, curator.principalId);
      });
      return this.view(workspaceId, store, service, curator);
    }

    const receipt = service.workflowProposal(workspaceId, input.findingKey, input.revision);
    requireTask(store, curator, receipt.taskId);
    if (input.kind === "review") {
      withEvidence(store, workspaceId, (examples) => evidenceFor(examples, receipt));
      queueSkillReview(store, service, curator, { ...input, taskId: taskIdSchema.parse(receipt.taskId) });
    } else {
      await this.decide(input, receipt, store, service, curator, initial);
    }
    return this.view(workspaceId, store, service, this.curator(this.requireAuthority(initial)));
  }

  private async decide(input: Extract<Request, { kind: "approve" | "reject" }>, receipt: Proposal, store: OperationalStore,
    service: CuratedSkills, curator: McpGrant, initial: Authority): Promise<void> {
    const { workspaceId, findingKey, revision, rationale } = input;
    const approve = input.kind === "approve";
    // A retry after a lost response can observe the exact immutable receipt.
    if (receipt.decision && receipt.rationale === rationale && approve && receipt.skill?.skillId === input.expected.skillId
      && receipt.skill.version === input.expected.version && receipt.decision === input.expected.decision) return;
    const base = { findingKey, revision, rationale, sourceInspected: "The exact local workflow evidence linked to this proposal revision." };
    const linkedEvidence = approve ? withEvidence(store, workspaceId, (examples) => evidenceFor(examples, receipt)) : undefined;
    const decision = (() => {
      if (!approve || !linkedEvidence) return { ...base, decision: "reject" as const };
      const plan = publicationPlan(service, findingKey, linkedEvidence);
      if (JSON.stringify(publicationSummary(plan)) !== JSON.stringify(input.expected)) throw stale();
      return { ...base, ...plan };
    })();
    await service.decide(decision, curator.principalId, curator.taskIds, async (write) => {
      requireTask(store, this.curator(this.requireAuthority(initial)), receipt.taskId);
      if (linkedEvidence) {
        const currentEvidence = withEvidence(store, workspaceId, (examples) => evidenceFor(examples, receipt));
        await this.dependencies.refreshEvidence(workspaceId, currentEvidence);
      }
      return withEvidence(store, workspaceId, (examples) => {
        const current = this.curator(this.requireAuthority(initial));
        requireTask(store, current, receipt.taskId);
        if (approve) {
          const plan = publicationPlan(service, findingKey, evidenceFor(examples, receipt));
          if (JSON.stringify(publicationSummary(plan)) !== JSON.stringify(input.expected)) throw stale();
        }
        return write();
      });
    });
  }

  private view(workspaceId: string, store: OperationalStore, service?: CuratedSkills, curator?: McpGrant, inspect?: string) {
    return withEvidence(store, workspaceId, (examples) => {
      const inspected = inspect && examples.find(({ evidenceDigest }) => evidenceDigest === inspect);
      if (inspect && !inspected) throw stale();
      const tasks = (service && curator ? [...new Set(curator.taskIds)] : []).slice(0, 50).flatMap((id) => {
        const task = store.getTask(id);
        return task ? [{ id, title: task.title.slice(0, 200) }] : [];
      });
      const proposals = service?.workflowProposals(workspaceId, curator?.taskIds ?? []) ?? [];
      const latest = new Map<string, number>();
      return {
        workspaceId, enabled: Boolean(service && curator), tasks,
        examples: examples.map(({ source, schemaDigest, claims, concerns, evidenceDigest }) => ({
          source, schemaDigest, concerns, evidenceDigest,
          explicitCount: claims.filter(({ classification }) => classification === "explicit").length,
          inferredCount: claims.filter(({ classification }) => classification === "inferred").length,
        })),
        inspected: inspected ? { evidenceDigest: inspected.evidenceDigest, claims: inspected.claims } : undefined,
        proposals: proposals.map(({ scopeDigest, reviewId, ...receipt }) => {
          const current = !latest.has(receipt.findingKey);
          latest.set(receipt.findingKey, receipt.revision);
          const evidence = examples.find(({ evidenceDigest }) => evidenceDigest === receipt.evidenceDigest);
          let approval;
          if (service && current && evidence && !receipt.decision) {
            try { approval = publicationSummary(publicationPlan(service, receipt.findingKey, evidence)); }
            catch (error) { if (!(error instanceof InvestigationRequestError)) throw error; }
          }
          const skill = receipt.skill && service?.read(receipt.skill);
          const review = store.management.get(reviewId);
          return { ...receipt, stale: !evidence || (!current && !receipt.decision), approval,
            skill: skill && { skillId: skill.skillId, version: skill.version, digest: skill.digest },
            review: review && { state: review.state, result: review.result?.availability === "available" ? review.result.text.slice(0, 2_000) : undefined } };
        }),
      };
    });
  }

  private adoption(store: OperationalStore, workspaceId: string, service: CuratedSkills, curator: McpGrant | undefined, receipt: Proposal, insideClaim = false) {
    requireTask(store, curator, receipt.taskId);
    if (!receipt.skill) throw stale();
    const selected = service.read(receipt.skill);
    return withEvidence(store, workspaceId, (examples): ManagedWorkflowAdoption => {
      const evidence = evidenceFor(examples, receipt);
      const explicitCount = evidence.claims.filter(({ classification }) => classification === "explicit").length;
      if (!explicitCount || evidence.concerns.length) throw stale();
      return { findingKey: receipt.findingKey, revision: receipt.revision,
        skill: { skillId: selected.skillId, version: selected.version, digest: selected.digest },
        evidenceDigest: evidence.evidenceDigest, explicitSelectors: explicitSelectors(evidence), explicitCount,
        inferredCount: evidence.claims.length - explicitCount };
    }, insideClaim);
  }

  async availableAdoptions(store: OperationalStore, database: string, workspaceId: string) {
    const initial = this.authority();
    if (database !== resolve(initial.database)) throw stale();
    const service = await this.service(initial);
    const curator = this.curator(this.requireAuthority(initial));
    if (!service || !curator) return [];
    return service.workflowProposals(workspaceId, curator.taskIds).filter(({ skill }) => Boolean(skill)).flatMap((receipt) => {
      try { return [this.adoption(store, workspaceId, service, curator, receipt)]; }
      catch (error) { if (!(error instanceof InvestigationRequestError)) throw error; return []; }
    }).slice(0, 12);
  }

  confirmAdoption(store: OperationalStore, database: string, workspaceId: string, expected: ManagedWorkflowAdoption, insideClaim = false): boolean {
    try {
      const authority = this.authority();
      const service = this.loaded;
      const directory = authority.skills && resolve(dirname(this.authorityFile), authority.skills.directory);
      if (resolve(authority.database) !== database || !service || directory !== this.active?.directory) return false;
      const receipt = service.workflowProposal(workspaceId, expected.findingKey, expected.revision);
      return JSON.stringify(this.adoption(store, workspaceId, service, this.curator(authority), receipt, insideClaim)) === JSON.stringify(expected);
    } catch { return false; }
  }

  // Trusted on-device callers only. The worker's MCP skill read never exposes a provider observation.
  async readWorkflowRequirements(input: WorkflowRequirementRead, authenticatedPrincipalId: string) {
    const initial = this.authority();
    const service = await this.service(initial);
    if (!service) throw new InvestigationRequestError(503, "curation_unavailable", "The local workflow curation service is unavailable.");
    const source = workflowSourceSchema.parse(input.source);
    const receipt = service.workflowProposal(input.workspaceId, input.findingKey, input.revision);
    const { database } = this.requireAuthority(initial);
    const store = new OperationalStore(resolve(database));
    try {
      return withEvidence(store, input.workspaceId, (examples) => {
        const authority = this.requireAuthority(initial);
        const grant = authority.grants.find((item) => item.principalId === authenticatedPrincipalId);
        requireTask(store, grant, input.taskId);
        const access = grant.sessions.find(({ sessionId }) => sessionId === input.sessionId);
        const { skill } = input;
        if (receipt.taskId !== input.taskId || store.getSession(input.sessionId)?.taskId !== input.taskId
          || !access?.curatedSkills?.some((value) => value.skillId === skill.skillId && value.version === skill.version)
          || receipt.skill?.skillId !== skill.skillId || receipt.skill.version !== skill.version || service.read(skill).digest !== skill.digest) {
          throw new InvestigationRequestError(403, "scope_denied", "The task and session do not admit this exact reviewed skill selection.");
        }
        const reviewed = examples.find(({ evidenceDigest }) => evidenceDigest === receipt.evidenceDigest);
        const evidence = examples.find((example) => JSON.stringify(example.source) === JSON.stringify(source));
        if (!reviewed || !evidence || workflowScopeDigest(reviewed) !== receipt.scopeDigest || workflowScopeDigest(evidence) !== receipt.scopeDigest) {
          return { kind: "review_required" as const, concerns: evidence?.concerns ?? [], reason: "stale_evidence" as const };
        }
        if (evidence.concerns.length) {
          return { kind: "review_required" as const, concerns: evidence.concerns, reason: "unresolved_requirements" as const };
        }
        if (evidence.schemaDigest !== reviewed.schemaDigest || JSON.stringify(explicitSelectors(evidence)) !== JSON.stringify(explicitSelectors(reviewed))) {
          return { kind: "review_required" as const, concerns: [], reason: "mapping_changed" as const };
        }
        return { kind: "available" as const, source, skill, evidenceDigest: evidence.evidenceDigest,
          schemaDigest: evidence.schemaDigest, claims: evidence.claims, context: investigationContext };
      });
    } finally { store.close(); }
  }
}
