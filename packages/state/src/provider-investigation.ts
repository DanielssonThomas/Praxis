import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  contractVersion, githubRepositorySchema, investigationConsentSchema, investigationEvidenceSchema, investigationMetadataSchema,
  investigationOperation, investigationResourceKey, investigationSource, jiraConsentSchema, jiraOperation, jiraProfileSchema, jiraResourceKey,
} from "@praxis/contracts";
import type {
  InvestigationConsent, InvestigationDecision, InvestigationEvidence, InvestigationMetadata, InvestigationRevoke,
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
  jira: jiraProfileSchema.optional(),
});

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

  admit(request: Run, sourceKey: string, source: Source = investigationSource): void {
    this.transaction(() => this.authorized(request, sourceKey, source, false));
  }

  publish(
    request: InvestigationRun, sourceKey: string,
    findings: { issues: InvestigationEvidence[] } | { metadata: InvestigationMetadata },
  ): void {
    this.transaction(() => {
      const state = this.authorized(request, sourceKey, investigationSource, true);
      let { issues, metadata, emptySamples } = state.profile;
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
      } else {
        const current = findings.metadata;
        metadata = [...metadata.filter(({ repository }) => repository !== current.repository), current];
      }
      const profile = profileSchema.parse({ issues, metadata, emptySamples });
      this.database.prepare("UPDATE workspace_provider_investigations SET profile = ? WHERE id = ?")
        .run(JSON.stringify(profile), state.consent.id);
    });
  }

  publishJira(request: JiraRun, sourceKey: string, source: JiraSource, finding: JiraFinding): void {
    this.transaction(() => {
      const state = this.authorized(request, sourceKey, source, true);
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
      ORDER BY sequence DESC LIMIT 1
    `).get(workspaceId, source.provider, source.site) as { payload: string; profile: string; source_key: string } | undefined;
    return row === undefined ? null : {
      consent: (source.provider === "jira" ? jiraConsentSchema : investigationConsentSchema).parse(JSON.parse(row.payload)),
      profile: profileSchema.parse(JSON.parse(row.profile)), sourceKey: row.source_key,
    };
  }
}
