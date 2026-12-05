import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { emptyJiraProfile, investigationContext, investigationRevokeSchema, jiraDecisionSchema, jiraRunSchema } from "@praxis/contracts";
import type { JiraConnectionKind, JiraRun, JiraSource } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import { jiraConnection, JiraReadError } from "./jira-cloud.js";
import type { JiraCloud } from "./jira-cloud.js";
import { observeIssue } from "./jira-evidence.js";
import { investigationInput, InvestigationRequestError, verifyContext } from "./provider-investigation-requests.js";
import { usingJiraMcpImport, type LoadJiraMcpImport } from "./jira-mcp-import.js";

export const jiraRoute = "/api/provider-investigation/jira";
export const mirrorChanges = new EventEmitter();
const paths = [jiraRoute, `${jiraRoute}/mirror`, `${jiraRoute}/decision`, `${jiraRoute}/revoke`, `${jiraRoute}/investigate`] as const;
export const jiraPaths: ReadonlySet<string> = new Set(paths);
type Store = OperationalStore["providerInvestigations"];

type ConnectionView = { source: JiraSource | null; principal: string; provider: unknown; sourceKey: string; revision?: string };

function view(investigations: Store, choices: JiraConnectionKind[] = [], active?: ConnectionView) {
  const { source, principal, provider, sourceKey, revision } = active ?? { ...jiraConnection(), revision: undefined };
  const { workspace, state } = investigations.snapshot(source);
  const consent = state?.consent.provider === "jira" ? state.consent : null;
  const canInvestigate = Boolean(provider && consent?.status === "approved"
    && state?.sourceKey === sourceKey && consent.context.id === investigationContext.id);
  const { issues, metadata, transitions, links, schemaChanges } =
    (canInvestigate ? state?.profile.jira : undefined) ?? emptyJiraProfile();
  return {
    workspace: workspace && { id: workspace.id, name: workspace.name },
    mirrorStatus: process.env.PRAXIS_JIRA_MIRROR_STATUS ?? null,
    mirrorEnabled: process.env.PRAXIS_JIRA_MIRROR_ENABLED ? process.env.PRAXIS_JIRA_MIRROR_ENABLED === "true" : null,
    provider: "jira", site: source?.site ?? null, principal, connected: Boolean(provider), context: investigationContext,
    connection: source?.connection ?? "bearer", connections: choices, connectionRevision: revision,
    modelAssisted: "unavailable", canInvestigate, consent, issues, metadata, transitions, links, schemaChanges,
  };
}

async function investigate(provider: JiraCloud, run: JiraRun, admit: (request?: JiraRun) => Promise<void>) {
  const resource = run.resource;
  await admit();
  await provider.verifySite();
  await admit();
  if (resource.kind === "jira_fields") {
    return { fields: await provider.fields(resource.projectId, resource.issueTypeId) };
  }
  if (resource.kind === "jira_issue") {
    const { raw } = await provider.issue(resource);
    return { issue: observeIssue(raw, provider.issueUrl(resource.issueKey)) };
  }

  // The related Jira APIs return no issue identity. Check the exact approved
  // project's work item and authorize each call before relying on the receipt.
  const exact: JiraRun = {
    ...run, operation: "read_jira_issue",
    resource: { kind: "jira_issue", projectId: resource.projectId, issueKey: resource.issueKey },
  };
  await admit(exact);
  const { identity: before } = await provider.issue(resource, true);
  await admit();
  const scope = { projectId: resource.projectId, issueKey: resource.issueKey };
  const result = resource.kind === "jira_links"
    ? { links: await provider.links(before.id, scope) }
    : { transitions: await provider.transitions(before.id, scope, before.status) };
  await admit(exact);
  const { identity: after } = await provider.issue(resource, true);
  if (after.id !== before.id || after.typeId !== before.typeId || after.status.id !== before.status.id) {
    throw new InvestigationRequestError(409, "invalidated", "The Jira issue changed during the read. Retry to observe its current state.");
  }
  return result;
}

export async function serveJiraInvestigation(
  path: string, body: unknown, investigations: Store, refreshAuthority: () => Promise<unknown>,
  loadMcp?: LoadJiraMcpImport, connection?: JiraConnectionKind,
) {
  const bearer = jiraConnection();
  const managed = await loadMcp?.().catch(() => undefined);
  const choices: JiraConnectionKind[] = [...(bearer.source ? ["bearer" as const] : []), ...(managed ? ["atlassian_mcp" as const] : [])];
  if (path === jiraRoute + "/mirror") {
    const root = process.env.PRAXIS_MANAGED_HOME;
    if (typeof body !== "boolean" || !root || !process.env.PRAXIS_JIRA_MIRROR_ENABLED) {
      throw new InvestigationRequestError(400, "invalid_input", "Configure a Jira mirror before changing its state.");
    }
    await refreshAuthority();
    const path = join(root, "jira-mirror.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    const temp = path + "." + randomUUID();
    await writeFile(temp, JSON.stringify({ ...config, enabled: body }), { flag: "wx" });
    await rename(temp, path);
    process.env.PRAXIS_JIRA_MIRROR_ENABLED = String(body);
    process.env.PRAXIS_JIRA_MIRROR_STATUS = body ? "Checking Jira boards…" : "Kanban mirror paused.";
    mirrorChanges.emit("change");
  }
  if (connection === "atlassian_mcp" || (connection === undefined && !bearer.source && managed)) {
    if (!managed || !loadMcp) throw new InvestigationRequestError(503, "provider_unavailable", "Configure the existing Atlassian sign-in for Jira.");
    return serveMcpJira(path, body, investigations, refreshAuthority, loadMcp, managed.site, choices);
  }
  if (path === jiraRoute || path === jiraRoute + "/mirror") return view(investigations, choices);
  const { source, provider, sourceKey } = bearer;
  if (!source) {
    throw new InvestigationRequestError(503, "provider_unavailable", "Configure a local Jira Cloud site.");
  }
  if (path === `${jiraRoute}/decision`) {
    const decision = investigationInput(jiraDecisionSchema, body, "Jira");
    verifyContext(decision.contextId);
    if (decision.site !== source.site || decision.connection !== undefined || decision.connectionRevision !== undefined) {
      throw new InvestigationRequestError(409, "context_changed", "The configured Jira site changed. Review a new approval.");
    }
    if (decision.decision === "approve" && !provider) {
      throw new InvestigationRequestError(503, "provider_unavailable", "Configure the scoped Jira connection before approving reads.");
    }
    investigations.decide(decision, investigationContext, sourceKey);
  } else if (path === `${jiraRoute}/revoke`) {
    investigations.revoke(investigationInput(investigationRevokeSchema, body, "Jira"), source);
  } else {
    const run = investigationInput(jiraRunSchema, body, "Jira");
    await readJiraInvestigation(run, investigations, refreshAuthority, source.site);
  }
  return view(investigations, choices);
}

async function serveMcpJira(path: string, body: unknown, investigations: Store, refreshAuthority: () => Promise<unknown>,
  load: LoadJiraMcpImport, site: string, choices: JiraConnectionKind[]) {
  const source: JiraSource = { provider: "jira", site, connection: "atlassian_mcp" };
  const render = path === jiraRoute || path === `${jiraRoute}/mirror` || path === `${jiraRoute}/revoke`;
  if (path === `${jiraRoute}/revoke`) {
    await refreshAuthority();
    investigations.revoke(investigationInput(investigationRevokeSchema, body, "Jira"), source);
  }
  try {
    return await usingJiraMcpImport(load, () => investigations.snapshot(source).workspace, async current => {
      if (current.source.site !== site) throw new InvestigationRequestError(409, "context_changed", "The configured Jira site changed.");
      if (path === `${jiraRoute}/decision`) {
        const decision = investigationInput(jiraDecisionSchema, body, "Jira");
        verifyContext(decision.contextId);
        if (decision.site !== site || !current.revision || decision.connectionRevision !== current.revision) {
          throw new InvestigationRequestError(409, "context_changed", "Review the current Atlassian sign-in and selected workspace.");
        }
        if (decision.decision === "approve" && (decision.resources.length !== 1 || decision.resources[0].kind !== "jira_issue")) {
          throw new InvestigationRequestError(403, "denied", "The Atlassian sign-in may read one approved exact issue.");
        }
        await refreshAuthority();
        await current.verifyConnection();
        await refreshAuthority();
        current.assertCurrent();
        investigations.decide({ ...decision, connection: "atlassian_mcp" }, investigationContext, current.sourceKey);
      } else if (path === `${jiraRoute}/investigate`) {
        const run = investigationInput(jiraRunSchema, body, "Jira");
        verifyContext(run.contextId);
        if (run.operation !== "read_jira_issue" || run.resource.kind !== "jira_issue" || !current.revision) {
          throw new InvestigationRequestError(403, "denied", "The Atlassian sign-in may read one approved exact issue.");
        }
        await refreshAuthority();
        current.assertCurrent();
        const expected = investigations.admit(run, current.sourceKey, source);
        const resource = run.resource;
        const issueId = investigations.snapshot(source).state?.profile.jira?.issues.find(issue => issue.key === resource.issueKey
          && issue.project.id === resource.projectId)?.id;
        const raw = await current.readIssue(resource, issueId);
        const issue = observeIssue(raw, `https://${site}/browse/${resource.issueKey}`, true);
        await refreshAuthority();
        await current.verifyConnection();
        await refreshAuthority();
        current.assertCurrent();
        investigations.publishJira(run, current.sourceKey, source, { issue }, expected);
      }
      return view(investigations, choices, { ...current, provider: true });
    });
  } catch (error) {
    if (render && error instanceof InvestigationRequestError && error.status === 503) {
      return view(investigations, choices, { source, principal: "Existing Atlassian sign-in unavailable", provider: false, sourceKey: "unconfigured" });
    }
    if (error instanceof JiraReadError) throw new InvestigationRequestError(error.status, error.code, error.message);
    throw error;
  }
}

export async function readJiraInvestigation(run: JiraRun, investigations: Store, refreshAuthority: () => Promise<unknown>, site: string) {
  verifyContext(run.contextId);
  const { source, provider, sourceKey } = jiraConnection();
  if (!provider || !source || source.site !== site) {
    throw new InvestigationRequestError(503, "provider_unavailable", "The scoped Jira connection is unavailable.");
  }
  async function confirmConnection() {
    await refreshAuthority();
    if (jiraConnection().sourceKey !== sourceKey) {
      throw new InvestigationRequestError(409, "context_changed", "The Jira connection or principal changed. Review a new approval.");
    }
  }
  await confirmConnection();
  const expected = investigations.admit(run, sourceKey, source);
  const finding = await investigate(provider, run, async (request = run) => {
    await confirmConnection();
    investigations.admit(request, sourceKey, source);
  }).catch((error: unknown) => {
    if (error instanceof JiraReadError) {
      throw new InvestigationRequestError(error.status === 401 ? 403 : error.status, error.code, error.message);
    }
    throw error;
  });
  await confirmConnection();
  investigations.publishJira(run, sourceKey, source, finding, expected);
}
