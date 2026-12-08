import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { jiraSiteSchema } from "@praxis/contracts";
import { investigationContext, type ImportTarget, type JiraSource, type WorkspaceRecord } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import { KanbanError } from "@praxis/kanban";
import { jiraIssueIdentity, JiraReadError } from "./jira-cloud.js";
import { object, observeIssue } from "./jira-evidence.js";
import { InvestigationRequestError } from "./provider-investigation-requests.js";

type Tool = "getAccessibleAtlassianResources" | "atlassianUserInfo" | "getJiraIssue";
type Session = { call(tool: Tool, args: Record<string, unknown>): Promise<unknown>; close(): void };
export type LoadJiraMcpImport = () => Promise<{
  site: string; cloudId: string; launcherIdentity?: string; open(signal: AbortSignal): Promise<Session>;
} | undefined>;
type Scope = { projectId: string; issueKey: string };
type Candidate = NonNullable<Awaited<ReturnType<LoadJiraMcpImport>>>;
const cloudPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const accountPattern = /^[A-Za-z0-9:_-]{1,128}$/u;
const customFieldPattern = /^customfield_[1-9]\d{0,18}$/u;

const scopeChanged = () => new InvestigationRequestError(409, "context_changed", "The Atlassian account, Jira site or selected workspace changed. Review a new approval.");
const unavailable = () => new InvestigationRequestError(503, "provider_unavailable", "The existing Atlassian sign-in could not verify access to the configured Jira site.");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function workspaceIdentity(workspace: WorkspaceRecord | null) {
  if (!workspace) return;
  try {
    const root = lstatSync(workspace.root, { bigint: true });
    if (!root.isDirectory() || root.ino === 0n || realpathSync(workspace.root) !== workspace.root) return;
    return [workspace.id, workspace.root, String(root.dev), String(root.ino), String(root.birthtimeNs)];
  } catch { return; }
}

function siteMatches(resource: unknown, configured: Candidate) {
  const { cloudId, url } = object(resource);
  const address = typeof url === "string" && URL.parse(url);
  return cloudId === configured.cloudId && address && address.href === `https://${configured.site}/`;
}

async function verifyIdentity(session: Session, config: Candidate) {
  const result = await session.call("getAccessibleAtlassianResources", {});
  const resources = Array.isArray(result) ? result : object(result).resources;
  if (!Array.isArray(resources) || resources.length > 200 || resources.filter(resource => siteMatches(resource, config)).length !== 1) {
    throw unavailable();
  }
  const { accountId } = object(await session.call("atlassianUserInfo", {}));
  if (typeof accountId !== "string" || !accountPattern.test(accountId)) throw unavailable();
  return accountId;
}

function oneIssue(result: unknown) {
  const { issues } = object(result);
  const nodes = object(issues).nodes;
  if (!Array.isArray(nodes) || nodes.length !== 1) throw new JiraReadError(409, "The Atlassian sign-in did not return one verified Jira issue.");
  return object(nodes[0]);
}

function evidenceFor(raw: Record<string, unknown>) {
  const fields = object(raw.fields);
  const values: Record<string, unknown> = {
    project: fields.project, issuetype: fields.issuetype, status: fields.status,
    summary: fields.summary, description: fields.description, environment: fields.environment,
  };
  const names: Record<string, unknown> = {};
  for (const [label, entry] of Object.entries(object(fields.customFields))) {
    const { id, value } = object(entry);
    if (typeof id !== "string" || !customFieldPattern.test(id)) continue;
    if (Object.hasOwn(values, id)) throw new JiraReadError(409, "The Jira issue returned competing values for a custom field.");
    values[id] = value;
    names[id] = label;
  }
  return { id: raw.id, key: raw.key, fields: values, names, schema: object(raw.schema) };
}

export async function usingJiraMcpImport<T>(load: LoadJiraMcpImport, workspace: () => WorkspaceRecord | null,
  work: (connection: {
    source: JiraSource; principal: string; sourceKey: string; revision?: string;
    assertCurrent(): void; verifyConnection(): Promise<void>;
    readIssue(scope: Scope, issueId?: string): Promise<ReturnType<typeof evidenceFor>>;
  }) => Promise<T>): Promise<T> {
  // Two app-server sessions must fit inside the desktop's request deadline.
  const signal = AbortSignal.timeout(24_000);
  const config = await load();
  if (!config || !jiraSiteSchema.safeParse(config.site).success || !cloudPattern.test(config.cloudId)) throw unavailable();
  const source: JiraSource = { provider: "jira", site: config.site, connection: "atlassian_mcp" };
  const selected = workspaceIdentity(workspace());
  const configIdentity = (candidate: Candidate) => [candidate.site, candidate.cloudId, candidate.launcherIdentity];
  const target = hash(configIdentity(config));
  let session: Session | undefined;
  try {
    session = await config.open(signal).catch(() => { throw unavailable(); });
    const owner = session;
    const identity = await verifyIdentity(owner, config).catch(() => { throw unavailable(); });
    const revision = hash(["praxis-atlassian-sign-in-v1", target, identity, selected]);
    const assertCurrent = () => {
      if (signal.aborted) throw unavailable();
      if (hash(workspaceIdentity(workspace()) ?? null) !== hash(selected ?? null)) throw scopeChanged();
    };
    const verifyConnection = async () => {
      const current = await load();
      if (!current || target !== hash(configIdentity(current))) throw scopeChanged();
      // Reopen the existing sign-in so a cached app-server session cannot conceal an account switch.
      owner.close();
      session = undefined;
      const observed = await current.open(signal).catch(() => { throw unavailable(); });
      try {
        const currentIdentity = await verifyIdentity(observed, current).catch(() => { throw unavailable(); });
        const latest = await load();
        if (identity !== currentIdentity || !latest || target !== hash(configIdentity(latest))) throw scopeChanged();
      } finally { observed.close(); }
      assertCurrent();
    };
    assertCurrent();
    return await work({ source, principal: `Atlassian sign-in · account ending ${identity.slice(-8)}`,
      sourceKey: `atlassian-mcp:${revision}`, revision: selected ? revision : undefined, assertCurrent, verifyConnection,
      async readIssue(scope, issueId) {
        if (!selected) throw scopeChanged();
        assertCurrent();
        const result = await owner.call("getJiraIssue", { cloudId: config.cloudId, issueIdOrKey: issueId ?? scope.issueKey,
          view: "evidence", expand: "names,schema", responseContentFormat: "markdown" })
          .catch(() => { throw new JiraReadError(503, "Atlassian could not read the approved Jira issue."); });
        const raw = oneIssue(result);
        const { id } = jiraIssueIdentity(raw, scope);
        if ((issueId && id !== issueId) || raw.webUrl !== `https://${config.site}/browse/${scope.issueKey}`) {
          throw new JiraReadError(409, "Atlassian returned a different Jira issue or site.");
        }
        return evidenceFor(raw);
      } });
  } finally { session?.close(); }
}

export type VerifyHeldJiraImport = (store: OperationalStore, target: ImportTarget) => ReturnType<typeof verifyJiraMcpIntake>;
export type HeldJiraImportProof = NonNullable<Awaited<ReturnType<VerifyHeldJiraImport>>>;

export async function verifyJiraMcpIntake(load: LoadJiraMcpImport, store: OperationalStore, target: ImportTarget, confirm: boolean) {
  const { workspaceId, source } = target;
  if (source.provider !== "jira" || source.connection !== "atlassian_mcp") return;
  const { providerInvestigations } = store;
  const workspace = () => store.workspaces.snapshot().selected;
  if (workspace()?.id !== workspaceId) return;
  try {
    return await usingJiraMcpImport(load, workspace, async current => {
      if (current.source.site !== source.site || !current.revision) return;
      const { state } = providerInvestigations.snapshot(source);
      const issue = state?.profile.jira?.issues.find(issue => issue.key === source.issueKey && issue.project.id === source.projectId);
      if (!state || !issue) return;
      const run = { workspaceId, consentId: state.consent.id, contextId: investigationContext.id, operation: "read_jira_issue",
        resource: { kind: "jira_issue", projectId: source.projectId, issueKey: source.issueKey } } as const;
      providerInvestigations.admit(run, current.sourceKey, source);
      if (confirm) {
        const fresh = observeIssue(await current.readIssue(source, issue.id), issue.url, true);
        const stableEvidence = ({ observedAt: _observedAt, ...observed }: typeof issue) => hash(observed);
        if (stableEvidence(fresh) !== stableEvidence(issue)) return;
      }
      await current.verifyConnection();
      providerInvestigations.admit(run, current.sourceKey, source);
      return { sourceKey: current.sourceKey, issueId: issue.id, verify() {
        try { current.assertCurrent(); return workspace()?.id === workspaceId; } catch { return false; }
      } };
    });
  } catch (error) {
    if ((error instanceof InvestigationRequestError || error instanceof JiraReadError) && error.status === 503) {
      throw new KanbanError("unavailable", "Atlassian sign-in verification is unavailable. Retry the held import.");
    }
    return;
  }
}
