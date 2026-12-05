import { createHmac } from "node:crypto";
import { jiraIssueKeySchema, jiraProjectIdSchema, jiraSiteSchema } from "@praxis/contracts";
import type { JiraLinkSnapshot, JiraMetadata, JiraSource, JiraTransitionSnapshot } from "@praxis/contracts";
import { label, metadataField, namedId, object } from "./jira-evidence.js";

const gateway = "https://api.atlassian.com";
const maxResponseBytes = 2 * 1024 * 1024;

export class JiraReadError extends Error {
  constructor(
    readonly status: number, message: string, readonly code: "provider_failed" | "site_unverified" = "provider_failed",
  ) { super(message); }
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing Jira response body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > maxResponseBytes) {
      await reader.cancel();
      throw new Error("Jira response exceeded the size limit.");
    }
    chunks.push(part.value);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

type Scope = { projectId: string; issueKey: string };

export function jiraIssueIdentity(value: unknown, scope: Scope) {
  const raw = object(value);
  const fields = object(raw.fields);
  const project = namedId(fields.project);
  const projectKey = label(object(fields.project).key);
  const status = namedId(fields.status);
  const issueType = namedId(fields.issuetype);
  const id = jiraProjectIdSchema.safeParse(raw.id);
  const key = jiraIssueKeySchema.safeParse(raw.key);
  if (!id.success || !key.success || !project || !projectKey || !status || !issueType
    || key.data !== scope.issueKey || project.id !== scope.projectId
    || !key.data.startsWith(projectKey.toUpperCase() + "-")) {
    throw new JiraReadError(409, "Jira returned a different work item or project. Review the approved source.");
  }
  return { id: id.data, typeId: issueType.id, status };
}

function absence(error: unknown): "permission_denied" | "unavailable" {
  if (!(error instanceof JiraReadError) || ![401, 403, 404].includes(error.status)) throw error;
  return error.status === 404 ? "unavailable" : "permission_denied";
}

function projectUrl(site: string, projectId: string, typeId: string): string {
  return `https://${site}/rest/api/3/issue/createmeta/${projectId}/issuetypes/${typeId}`;
}

class JiraCloud {
  readonly #token: string;
  readonly #base: string;
  readonly connectionIdentity: string;

  constructor(
    readonly source: JiraSource, readonly principal: string,
    origin: string, cloudId: string, token: string,
  ) {
    this.#token = token;
    this.#base = `${origin}/ex/jira/${cloudId}/rest/api/3`;
    this.connectionIdentity = "v1:" + createHmac("sha256", token)
      .update("praxis-jira-connection-v1\0").update(JSON.stringify([origin, cloudId, source.site, principal])).digest("hex");
  }

  async verifySite(): Promise<void> {
    const info = object(await this.#get("/serverInfo", {}, false));
    const address = typeof info.baseUrl === "string" ? URL.parse(info.baseUrl) : null;
    if (!address || address.origin !== `https://${this.source.site}` || address.pathname !== "/"
      || address.username || address.password || address.search || address.hash) {
      throw new JiraReadError(409, "The Jira Cloud ID does not identify the approved site.", "site_unverified");
    }
  }

  issueUrl(key: string): string {
    return `https://${this.source.site}/browse/${key}`;
  }

  async issue(scope: Scope, identityOnly = false) {
    const raw = await this.#get(`/issue/${scope.issueKey}`,
      identityOnly ? { fields: "project,issuetype,status" } : { expand: "names,schema", updateHistory: "false" });
    return { raw, identity: jiraIssueIdentity(raw, scope) };
  }

  async fields(projectId: string, issueTypeId: string): Promise<JiraMetadata> {
    const receipt = {
      projectId, issueTypeId, url: projectUrl(this.source.site, projectId, issueTypeId),
      observedAt: new Date().toISOString(), administrativeContext: "unknown" as const,
      pageComplete: false,
    };
    try {
      const value = object(await this.#get(`/issue/createmeta/${projectId}/issuetypes/${issueTypeId}`, { startAt: "0", maxResults: "60" }));
      // The paged Jira Cloud endpoint has returned both the 'fields' and 'values' envelope.
      const collection = Array.isArray(value.fields) ? value.fields : value.values;
      if (!Array.isArray(collection) || collection.length > 60) return { ...receipt, availability: "unavailable", fields: [] };
      const fields = collection.map((item) => metadataField(object(item).fieldId, item));
      if (fields.some((field) => !field)) return { ...receipt, availability: "unavailable", fields: [] };
      return {
        ...receipt, availability: "available", fields: fields.filter((field) => field !== undefined),
        pageComplete: typeof value.total === "number" && value.total === collection.length
          && (value.startAt === 0 || value.startAt === undefined),
      };
    } catch (error) {
      return { ...receipt, availability: absence(error), fields: [] };
    }
  }

  async transitions(id: string, scope: Scope, status: JiraTransitionSnapshot["status"]): Promise<JiraTransitionSnapshot> {
    const receipt = { ...scope, status, url: this.issueUrl(scope.issueKey), principal: this.principal, observedAt: new Date().toISOString() };
    try {
      const value = object(await this.#get(`/issue/${id}/transitions`, { expand: "transitions.fields" }));
      if (!Array.isArray(value.transitions)) return { ...receipt, availability: "unavailable", transitions: [] };
      const transitions = value.transitions.slice(0, 25).flatMap((item) => {
        const raw = object(item);
        const transition = namedId(raw);
        const to = namedId(raw.to);
        if (!transition || !to) return [];
        const fields = Object.entries(object(raw.fields)).slice(0, 30).flatMap(([id, field]) => {
          const result = metadataField(id, field);
          return result ? [result] : [];
        });
        return [{ ...transition, to, available: typeof raw.isAvailable === "boolean" ? raw.isAvailable : null, fields }];
      });
      return {
        ...receipt, availability: transitions.length || !value.transitions.length ? "available" : "unavailable", transitions,
      };
    } catch (error) {
      return { ...receipt, availability: absence(error), transitions: [] };
    }
  }

  async links(id: string, scope: Scope): Promise<JiraLinkSnapshot> {
    const receipt = { ...scope, url: this.issueUrl(scope.issueKey), observedAt: new Date().toISOString() };
    try {
      const value = await this.#get(`/issue/${id}/remotelink`);
      if (!Array.isArray(value)) return { ...receipt, availability: "unavailable", links: [] };
      const links = value.slice(0, 30).flatMap((item) => {
        const record = object(item);
        const id = jiraProjectIdSchema.safeParse(typeof record.id === "number" ? String(record.id) : record.id);
        const target = object(record.object).url;
        const address = typeof target === "string" && target.length <= 500 ? URL.parse(target) : null;
        if (!id.success || !address || address.protocol !== "https:" || address.port || address.username || address.password
          || !["github.com", "bitbucket.org", "gitlab.com"].includes(address.hostname)
          || !/^\/[\w.-]+\/[\w.-]+/u.test(address.pathname)) return [];
        return [{ id: id.data, relationship: label(record.relationship), url: address.origin + address.pathname }];
      });
      return { ...receipt, availability: "available", links };
    } catch (error) {
      return { ...receipt, availability: absence(error), links: [] };
    }
  }

  async #get(path: string, parameters: Record<string, string> = {}, authenticated = true): Promise<unknown> {
    const url = new URL(this.#base + path);
    url.search = new URLSearchParams(parameters).toString();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", ...(authenticated ? { Authorization: `Bearer ${this.#token}` } : {}) },
        signal: AbortSignal.timeout(4_000), redirect: "error",
      });
    } catch {
      throw new JiraReadError(503, "The scoped Jira connection is unavailable.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new JiraReadError([401, 403, 404].includes(response.status) ? response.status : 503, "Jira could not read the approved resource.");
    }
    try { return await boundedJson(response); }
    catch { throw new JiraReadError(503, "Jira did not return bounded JSON evidence."); }
  }
}

export type { JiraCloud };
export function jiraConnection() {
  const { PRAXIS_JIRA_SITE, PRAXIS_JIRA_CLOUD_ID: cloudId, PRAXIS_JIRA_TOKEN: token,
    PRAXIS_JIRA_PRINCIPAL_LABEL, PRAXIS_JIRA_API_ORIGIN } = process.env;
  const site = jiraSiteSchema.safeParse(PRAXIS_JIRA_SITE);
  const source: JiraSource | null = site.success ? { provider: "jira", site: site.data } : null;
  const principal = label(PRAXIS_JIRA_PRINCIPAL_LABEL) ?? "Configured Jira principal";
  const origin = URL.parse(PRAXIS_JIRA_API_ORIGIN ?? gateway);
  const trusted = origin && (origin.origin === gateway || (origin.protocol === "http:" && origin.hostname === "127.0.0.1" && origin.port))
    && origin.pathname === "/" && !origin.username && !origin.password && !origin.search && !origin.hash;
  const provider = source && trusted && cloudId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(cloudId)
    && token && /^[!-~]{1,4096}$/u.test(token)
    ? new JiraCloud(source, principal, origin.origin, cloudId.toLowerCase(), token)
    : undefined;
  return { source, principal, provider, sourceKey: provider?.connectionIdentity ?? "unconfigured" };
}
