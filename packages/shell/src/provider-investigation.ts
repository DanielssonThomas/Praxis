import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import {
  investigationContext, investigationDecisionSchema, investigationRevokeSchema,
  investigationRunSchema, investigationSource, jiraConnectionSchema, jiraRunSchema,
} from "@praxis/contracts";
import type { InvestigationEvidence, InvestigationResource, InvestigationRun } from "@praxis/contracts";
import { githubIssueProviderFromEnv, KanbanError } from "@praxis/kanban";
import type { GitHubIssueExample, GitHubIssueProvider } from "@praxis/kanban";
import { mcpAuthoritySchema, SkillCurationError } from "@praxis/mcp";
import { InvestigationStoreError, OperationalStore } from "@praxis/state";
import { jiraPaths, jiraRoute, readJiraInvestigation, serveJiraInvestigation } from "./jira-investigation.js";
import { investigationInput, InvestigationRequestError, verifyContext } from "./provider-investigation-requests.js";
import { observeGitHubWorkflow } from "./workflow-evidence.js";
import { ManagerWorkflow, managerWorkflowRequest } from "./manager-workflow.js";
import type { LoadJiraMcpImport } from "./jira-mcp-import.js";

const route = "/api/provider-investigation";
const paths = new Set([route, `${route}/decision`, `${route}/revoke`, `${route}/investigate`]);
const workflowRoute = "/api/manager/workflow";

function send(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

function connection(): { provider?: GitHubIssueProvider; sourceKey: string } {
  const provider = githubIssueProviderFromEnv();
  return { provider, sourceKey: provider?.connectionIdentity ?? "unconfigured" };
}

function observe({ reference, body, labels, state }: GitHubIssueExample): InvestigationEvidence {
  const sections = new Set<InvestigationEvidence["sections"][number]>();
  let hasChecklist = false;
  let fence = "";
  for (const line of (body ?? "").split(/\r?\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = "";
      continue;
    }
    if (fence) continue;
    const heading = /^ {0,3}#{1,6}\s+(requirements|acceptance criteria)(?:\s+#+)?\s*$/iu.exec(line)?.[1]?.toLowerCase();
    if (heading === "requirements") sections.add("requirements");
    if (heading === "acceptance criteria") sections.add("acceptance_criteria");
    if (/^\s*[-*+]\s+\[[xX ]\]\s+\S/u.test(line)) hasChecklist = true;
  }
  return {
    repository: reference.repository, issueNumber: reference.number,
    url: `https://github.com/${reference.repository}/issues/${reference.number}`,
    bodyAvailable: typeof body === "string", sections: [...sections], hasChecklist, labels, state,
  };
}

function view(investigations: OperationalStore["providerInvestigations"]) {
  const { workspace, state } = investigations.snapshot();
  const { provider, sourceKey } = connection();
  const consent = state?.consent.provider === "github" ? state.consent : null;
  const canInvestigate = Boolean(provider && consent?.status === "approved"
    && state?.sourceKey === sourceKey && consent.context.id === investigationContext.id);
  const evidence = canInvestigate ? state?.profile.issues ?? [] : [];
  const metadata = canInvestigate ? state?.profile.metadata ?? [] : [];
  const emptySamples = canInvestigate ? state?.profile.emptySamples ?? [] : [];
  const unknowns = ["workflow_rules", "issue_field_schema"];
  if (!evidence.some(({ sections }) => sections.length > 0)) unknowns.push("requirements_location");
  if (evidence.some(({ bodyAvailable }) => !bodyAvailable)) unknowns.push("missing_issue_body");
  if (metadata.some(({ availability }) => availability === "unavailable")) unknowns.push("missing_issue_types");
  return {
    workspace: workspace && { id: workspace.id, name: workspace.name },
    ...investigationSource, connected: Boolean(provider), context: investigationContext, modelAssisted: "unavailable",
    canInvestigate, consent, evidence, metadata, emptySamples, unknowns,
  };
}

async function investigate(provider: GitHubIssueProvider, resource: InvestigationResource) {
  if (resource.kind === "issue") {
    const issue = await provider.readIssue({ provider: "github", repository: resource.repository, number: resource.issueNumber });
    return { issues: [observe(issue)], workflow: observeGitHubWorkflow(issue),
      identity: issue.issueId ? { issueId: issue.issueId, title: issue.title } : undefined };
  }
  if (resource.kind === "repository") {
    const examples = await provider.sampleIssues(resource.repository);
    return { issues: examples.map(observe) };
  }
  const repository = resource.repository;
  const url = `https://api.github.com/repos/${repository}/issue-types`;
  try {
    const issueTypes = await provider.listIssueTypes(repository);
    return { metadata: {
      repository, url, availability: issueTypes ? "available" as const : "unavailable" as const, issueTypes: issueTypes ?? [],
    } };
  } catch (error) {
    if (!(error instanceof KanbanError) || (error.code !== "not_found" && error.code !== "unauthorized")) throw error;
    return { metadata: { repository, url, availability: "unavailable" as const, issueTypes: [] } };
  }
}

async function readGitHubInvestigation(run: InvestigationRun, investigations: OperationalStore["providerInvestigations"], refreshAuthority: () => Promise<unknown>) {
  verifyContext(run.contextId);
  const { provider, sourceKey } = connection();
  if (!provider) throw new InvestigationRequestError(503, "provider_unavailable", "The local GitHub connection is unavailable.");
  const expected = investigations.admit(run, sourceKey);
  const findings = await investigate(provider, run.resource);
  await refreshAuthority();
  verifyContext(run.contextId);
  if (connection().sourceKey !== sourceKey) {
    throw new InvestigationRequestError(409, "context_changed", "The GitHub connection changed. Review a new approval.");
  }
  investigations.publish(run, sourceKey, findings, expected);
}

export function providerInvestigationRoutesFromEnv(loadJiraMcp?: LoadJiraMcpImport) {
  const { PRAXIS_OPERATOR_TOKEN_DIGEST: digest, PRAXIS_MCP_CONFIG_FILE: authorityFile } = process.env;
  if (!digest || !authorityFile) return;
  const operator = localOperatorGuard(digest);
  let active: { database: string; store: OperationalStore } | undefined;

  async function localStore(): Promise<OperationalStore> {
    const authority = mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile!, "utf8")));
    const database = resolve(authority.database);
    if ((active && active.database !== database) || authority.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new InvestigationRequestError(503, "authority_changed", "The local investigation authority is unavailable.");
    }
    active ??= { database, store: new OperationalStore(database) };
    return active.store;
  }

  const workflow = new ManagerWorkflow(authorityFile, digest, {
    async refreshEvidence(workspaceId, { source, consentId, issueTypeId }) {
      const { providerInvestigations } = await localStore();
      const scope = { workspaceId, consentId, contextId: investigationContext.id };
      if (source.provider === "github") {
        const resource = { kind: "issue", repository: source.repository, issueNumber: source.issueNumber };
        await readGitHubInvestigation(investigationRunSchema.parse({ ...scope, operation: "read_issue", resource }), providerInvestigations, localStore);
      } else {
        const issue = { kind: "jira_issue", projectId: source.projectId, issueKey: source.issueKey };
        const fields = { kind: "jira_fields", projectId: source.projectId, issueTypeId };
        await readJiraInvestigation(jiraRunSchema.parse({ ...scope, operation: "read_jira_fields", resource: fields }), providerInvestigations, localStore, source.site);
        await readJiraInvestigation(jiraRunSchema.parse({ ...scope, operation: "read_jira_issue", resource: issue }), providerInvestigations, localStore, source.site);
      }
    },
  });

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = request.url ?? "";
    const [jiraPath, query] = url.split("?", 2);
    const isJira = jiraPaths.has(jiraPath);
    const path = isJira ? jiraPath : url;
    if (!isJira && !paths.has(path) && path !== workflowRoute) return false;
    const denied = operator(request);
    if (denied) {
      send(response, denied.status, { code: "operator_required", error: denied.error });
      return true;
    }
    try {
      const method = path === route || path === jiraRoute ? "GET" : "POST";
      if (request.method !== method) {
        response.setHeader("Allow", method);
        throw new InvestigationRequestError(405, "method_denied", "This investigation route does not support that method.");
      }
      const body = method === "POST" ? await readOperatorJson(request) : undefined;
      const store = await localStore();
      if (path === workflowRoute) {
        const input = managerWorkflowRequest.safeParse(body);
        if (!input.success) throw new InvestigationRequestError(400, "invalid_input", "Select a valid workflow example or review revision.");
        send(response, 200, await workflow.request(input.data, store, active!.database));
        return true;
      }
      const investigations = store.providerInvestigations;
      if (isJira) {
        const parameters = new URLSearchParams(query);
        const connections = parameters.getAll("connection");
        const connection = jiraConnectionSchema.optional().safeParse(connections[0]);
        if (!connection.success || connections.length > 1 || Array.from(parameters.keys()).some(key => key !== "connection")) {
          throw new InvestigationRequestError(400, "invalid_input", "Choose a configured Jira connection.");
        }
        send(response, 200, await serveJiraInvestigation(path, body, investigations, localStore, loadJiraMcp, connection.data));
        return true;
      }
      if (path === `${route}/decision`) {
        const decision = investigationInput(investigationDecisionSchema, body, "GitHub");
        verifyContext(decision.contextId);
        const { provider, sourceKey } = connection();
        if (decision.decision === "approve" && !provider) {
          throw new InvestigationRequestError(503, "provider_unavailable", "Configure the local GitHub connection before approving reads.");
        }
        investigations.decide(decision, investigationContext, sourceKey);
      } else if (path === `${route}/revoke`) {
        investigations.revoke(investigationInput(investigationRevokeSchema, body, "GitHub"));
      } else if (path === `${route}/investigate`) {
        const run = investigationInput(investigationRunSchema, body, "GitHub");
        await readGitHubInvestigation(run, investigations, localStore);
      }
      send(response, 200, view(investigations));
    } catch (error) {
      if (error instanceof InvestigationRequestError) send(response, error.status, { code: error.code, error: error.message });
      else if (error instanceof SkillCurationError) send(response, error.code === "forbidden" ? 403 : error.code === "not_found" ? 404 : 409, {
        code: error.code, error: error.message,
      });
      else if (error instanceof InvestigationStoreError) send(response, error.code === "denied" ? 403 : error.code === "evidence_limit" ? 503 : 409, {
        code: error.code, error: error.message,
      });
      else if (error instanceof ApprovalError) send(response, 400, { code: "invalid_input", error: error.message });
      else if (error instanceof KanbanError) send(response, error.code === "not_found" ? 404 : error.code === "unauthorized" ? 403 : 503, {
        code: "provider_failed", error: error.message,
      });
      else send(response, 503, { code: "unavailable", error: "The local investigation state is unavailable." });
    }
    return true;
  }

  return { close: () => { workflow.close(); active?.store.close(); }, serve, workflow };
}
