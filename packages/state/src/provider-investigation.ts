import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  contractVersion, githubRepositorySchema, githubWorkflowObservationSchema, investigationConsentSchema, investigationEvidenceSchema, investigationMetadataSchema,
  investigationOperation, investigationResourceKey, investigationSource, jiraConsentSchema, jiraOperation, jiraProfileSchema, jiraResourceKey,
} from "@praxis/contracts";
import type {
  GitHubWorkflowObservation, InvestigationConsent, InvestigationDecision, InvestigationEvidence, InvestigationMetadata, InvestigationRevoke,
  InvestigationRun, JiraConsent, JiraDecision, JiraRun, JiraSource, WorkspaceRecord,
} from "@praxis/contracts";
import { z } from "zod";
import { updateJiraProfile } from "./jira-investigation.js";
import type { JiraFinding } from "./jira-investigation.js";

type Source = typeof investigationSource | JiraSource;
type Decision = InvestigationDecision | JiraDecision;
type Run = InvestigationRun | JiraRun;
type Consent = InvestigationConsent | JiraConsent;

function operationFor(resource: Run["resource"]): Run["operation"] {
  return "projectId" in resource ? jiraOperation(resource) : investigationOperation(resource);
}

function resourceKey(resource: Run["resource"]): string {
  return "projectId" in resource ? jiraResourceKey(resource) : investigationResourceKey(resource);
}

export class InvestigationStoreError extends Error {
  constructor(readonly code: "selection_changed" | "denied" | "invalidated" | "evidence_limit", message: string) {
    super(message);
    this.name = "InvestigationStoreError";
  }
}

export function initializeProviderInvestigations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workspace_provider_investigations (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL REFERENCES workspace_registry(id),
      source_key TEXT NOT NULL,
      payload TEXT NOT NULL,
      profile TEXT NOT NULL DEFAULT '{"issues":[],"metadata":[],"emptySamples":[]}'
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workspace_provider_investigations_by_workspace
      ON workspace_provider_investigations(workspace_id, sequence DESC);
    CREATE INDEX IF NOT EXISTS workspace_provider_investigations_by_source
      ON workspace_provider_investigations(workspace_id, json_extract(payload, '$.provider'), json_extract(payload, '$.site'), sequence DESC)
  `);
}

type State = { consent: Consent; sourceKey: string; profile: z.infer<typeof profileSchema> };
const profileSchema = z.strictObject({
  issues: z.array(investigationEvidenceSchema).max(40),
  metadata: z.array(investigationMetadataSchema).max(8),
  emptySamples: z.array(githubRepositorySchema).max(8),
  githubWorkflow: z.array(githubWorkflowObservationSchema).max(8).optional(),
  githubIdentities: z.array(z.strictObject({ repository: githubRepositorySchema, issueNumber: z.int().positive(),
    issueId: z.string().regex(/^[1-9]\d{0,18}$/), title: z.string().min(1).max(300).optional() })).max(8).optional(),
  jira: jiraProfileSchema.optional(),
});

function observationRevision(profile: State["profile"], resource: Run["resource"]): string | undefined {
  let content: unknown;
  if (resource.kind === "issue") {
    content = profile.githubWorkflow?.find(({ repository, issueNumber }) =>
      repository === resource.repository && issueNumber === resource.issueNumber);
  } else if (resource.kind === "jira_issue") {
    const issue = profile.jira?.issues.find(({ key, project }) => key === resource.issueKey && project.id === resource.projectId);
    const known = profile.jira?.knownSchemas.filter(({ projectId, issueTypeId, source }) => projectId === resource.projectId
      && source === "issue" && (!issue || issue.issueType.id === issueTypeId));
    content = [issue, known?.map(({ issueTypeId, fieldId, schema }) => [issueTypeId, fieldId, schema]).sort()];
  } else if (resource.kind === "jira_fields") {
    content = profile.jira?.metadata.find(({ projectId, issueTypeId }) => projectId === resource.projectId && issueTypeId === resource.issueTypeId);
  } else return undefined;
  return createHash("sha256").update(JSON.stringify(content ?? null)).digest("hex");
}

function requireCurrentObservation(state: State, request: Run, expected?: string): void {
  if (expected !== undefined && observationRevision(state.profile, request.resource) !== expected) {
    throw new InvestigationStoreError("invalidated", "A newer workflow observation arrived. Retry the exact provider read.");
  }
}

export class ProviderInvestigations {
  constructor(
    private readonly database: DatabaseSync,
    private readonly transaction: <T>(write: () => T) => T,
    private readonly selectedWorkspace: () => WorkspaceRecord | null,
  ) {}

  snapshot(source: Source | null = investigationSource): { workspace: WorkspaceRecord | null; state: State | null } {
    return this.transaction(() => {
      const workspace = this.selectedWorkspace();
      return { workspace, state: workspace && source ? this.current(workspace.id, source) : null };
    });
  }

  withWorkflowSnapshots<T>(workspaceId: string, sources: readonly Source[], consume: (states: readonly State[]) => T, insideClaim = false): T {
    const snapshots = () => {
      this.requireSelected(workspaceId);
      return sources.flatMap((source) => this.current(workspaceId, source) ?? []);
    };
    if (insideClaim) {
      if (!this.database.isTransaction) throw new Error("A workflow adoption claim requires the operational write transaction.");
      return consume(snapshots());
    }
    let callbackFailure: { error: unknown } | undefined;
    try {
      return this.transaction(() => {
        const states = snapshots();
        try { return consume(states); }
        catch (error) { callbackFailure = { error }; throw error; }
      });
    } catch (error) {
      // The operational transaction rolls back before returning the caller's domain error.
      if (callbackFailure && error instanceof Error && error.cause === callbackFailure.error) throw callbackFailure.error;
      throw error;
    }
  }

  decide(
    decision: Decision,
    context: InvestigationConsent["context"],
    sourceKey: string,
  ): void {
    this.transaction(() => {
      const prior = this.current(this.requireSelected(decision.workspaceId), decision);
      const schema = decision.provider === "jira" ? jiraConsentSchema : investigationConsentSchema;
      const consent = schema.parse({
        schemaVersion: contractVersion, id: `investigation_${randomUUID()}`, workspaceId: decision.workspaceId,
        provider: decision.provider, site: decision.site, context, resources: decision.resources,
        ...(decision.provider === "jira" && decision.connection && { connection: decision.connection }),
        operations: [...new Set(decision.resources.map(operationFor))],
        status: decision.decision === "approve" ? "approved" : "declined", decidedAt: new Date().toISOString(),
        revokedAt: null,
      });
      if (prior) this.clearProfile(prior.consent.id);
      this.database.prepare(`
        INSERT INTO workspace_provider_investigations (id, workspace_id, source_key, payload) VALUES (?, ?, ?, ?)
      `).run(consent.id, consent.workspaceId, sourceKey, JSON.stringify(consent));
    });
  }

  revoke(request: InvestigationRevoke, source: Source = investigationSource): void {
    this.transaction(() => {
      const state = this.current(this.requireSelected(request.workspaceId), source);
      if (!state || state.consent.id !== request.consentId || state.consent.status === "declined") {
        throw new InvestigationStoreError("invalidated", "The current investigation decision changed. Reload to review it.");
      }
      if (state.consent.status === "revoked") return;
      const revoked = { ...state.consent, status: "revoked", revokedAt: new Date().toISOString() };
      this.database.prepare(`
        UPDATE workspace_provider_investigations SET payload = ?, profile = '{"issues":[],"metadata":[],"emptySamples":[]}' WHERE id = ?
      `).run(JSON.stringify(revoked), state.consent.id);
    });
  }

  admit(request: Run, sourceKey: string, source: Source = investigationSource): string | undefined {
    return this.transaction(() => observationRevision(this.authorized(request, sourceKey, source, false).profile, request.resource));
  }

  publish(
    request: InvestigationRun, sourceKey: string,
    findings: { issues: InvestigationEvidence[]; workflow?: GitHubWorkflowObservation; identity?: { issueId: string; title?: string } } | { metadata: InvestigationMetadata }, expected?: string,
  ): void {
    this.transaction(() => {
      const state = this.authorized(request, sourceKey, investigationSource, true);
      requireCurrentObservation(state, request, expected);
      let { issues, metadata, emptySamples } = state.profile;
      let { githubWorkflow, githubIdentities } = state.profile;
      if ("issues" in findings) {
        const observations = new Map(issues.map((item) => [`${item.repository}#${item.issueNumber}`, item]));
        for (const item of findings.issues) {
          const key = `${item.repository}#${item.issueNumber}`;
          observations.delete(key);
          observations.set(key, item);
        }
        // Keep the most recently observed issue examples across repeated samples.
        issues = [...observations.values()].slice(-40);
        if (request.resource.kind === "repository") {
          const repository = request.resource.repository;
          emptySamples = emptySamples.filter((item) => item !== repository);
          if (!findings.issues.length) emptySamples.push(repository);
        }
        const { workflow } = findings;
        if (workflow) {
          const { resource } = request;
          if (resource.kind !== "issue" || resource.repository !== workflow.repository || resource.issueNumber !== workflow.issueNumber) {
            throw new InvestigationStoreError("invalidated", "The workflow observation did not identify the approved issue.");
          }
          githubWorkflow = [...(githubWorkflow ?? []).filter(({ repository, issueNumber }) =>
            repository !== workflow.repository || issueNumber !== workflow.issueNumber), workflow].slice(-8);
          githubIdentities = (githubIdentities ?? []).filter(({ repository, issueNumber }) =>
            repository !== workflow.repository || issueNumber !== workflow.issueNumber);
          if (findings.identity) githubIdentities.push({ repository: workflow.repository, issueNumber: workflow.issueNumber, ...findings.identity });
          githubIdentities = githubIdentities.slice(-8);
        }
      } else {
        const current = findings.metadata;
        metadata = [...metadata.filter(({ repository }) => repository !== current.repository), current];
      }
      const profile = profileSchema.parse({ issues, metadata, emptySamples, githubWorkflow, githubIdentities });
      this.database.prepare("UPDATE workspace_provider_investigations SET profile = ? WHERE id = ?")
        .run(JSON.stringify(profile), state.consent.id);
    });
  }

  publishJira(request: JiraRun, sourceKey: string, source: JiraSource, finding: JiraFinding, expected?: string): void {
    this.transaction(() => {
      const state = this.authorized(request, sourceKey, source, true);
      requireCurrentObservation(state, request, expected);
      const profile = JSON.stringify({ ...state.profile, jira: updateJiraProfile(state.profile.jira, finding) });
      // Leave room for the consent and selected workspace in the desktop response.
      if (Buffer.byteLength(profile) > 1792 * 1024) {
        throw new InvestigationStoreError("evidence_limit", "The Jira profile reached the local evidence limit.");
      }
      this.database.prepare("UPDATE workspace_provider_investigations SET profile = ? WHERE id = ?")
        .run(profile, state.consent.id);
    });
  }

  private authorized(request: Run, sourceKey: string, source: Source, publishing: boolean): State {
    const state = this.current(this.requireSelected(request.workspaceId), source);
    const denied = (message: string) => new InvestigationStoreError(publishing ? "invalidated" : "denied", message);
    if (!state || state.consent.id !== request.consentId || state.consent.status !== "approved") {
      throw denied("There is no current approval for this workspace investigation.");
    }
    const { consent } = state;
    if (state.sourceKey !== sourceKey || consent.context.id !== request.contextId) {
      throw new InvestigationStoreError("invalidated", "The approved provider or processing context changed. Review a new approval.");
    }
    const key = resourceKey(request.resource);
    if (request.operation !== operationFor(request.resource) || !consent.operations.some((operation) => operation === request.operation)
      || !consent.resources.some((approved) => resourceKey(approved) === key)) {
      throw denied("This provider resource and operation are outside the approved scope.");
    }
    return state;
  }

  private requireSelected(id: string): string {
    if (this.selectedWorkspace()?.id !== id) {
      throw new InvestigationStoreError("selection_changed", "The selected workspace changed. Reload before continuing.");
    }
    return id;
  }

  private clearProfile(id: string): void {
    this.database.prepare("UPDATE workspace_provider_investigations SET profile = ? WHERE id = ?").run(JSON.stringify({ issues: [], metadata: [], emptySamples: [] }), id);
  }

  private current(workspaceId: string, source: Source): State | null {
    const row = this.database.prepare(`
      SELECT payload, profile, source_key FROM workspace_provider_investigations
      WHERE workspace_id = ? AND json_extract(payload, '$.provider') = ? AND json_extract(payload, '$.site') = ?
        AND json_extract(payload, '$.connection') IS ?
      ORDER BY sequence DESC LIMIT 1
    `).get(workspaceId, source.provider, source.site, source.provider === "jira" ? source.connection ?? null : null) as
      { payload: string; profile: string; source_key: string } | undefined;
    return row === undefined ? null : {
      consent: (source.provider === "jira" ? jiraConsentSchema : investigationConsentSchema).parse(JSON.parse(row.payload)),
      profile: profileSchema.parse(JSON.parse(row.profile)), sourceKey: row.source_key,
    };
  }
}
