import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ticketIntakeRequestSchema, type ImportTarget, type ImportPreview, type TicketIntakeRequest } from "@praxis/contracts";
import type { ProviderInvestigations } from "./provider-investigation.js";
import type { Row, FirstTicketRow, JiraImportProof } from "./models/ticket-intake.model.js";

export function initializeIntake(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_intakes (
    id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace_registry(id), board TEXT NOT NULL,
    source TEXT, payload TEXT NOT NULL, native_id TEXT, confirmed INTEGER NOT NULL DEFAULT 0, UNIQUE(workspace,source)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ticket_intake_requests (
    workspace TEXT NOT NULL, request TEXT NOT NULL, receipt TEXT NOT NULL REFERENCES ticket_intakes(id),
    PRIMARY KEY(workspace,request)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS first_ticket_intakes (
    workspace TEXT PRIMARY KEY REFERENCES workspace_registry(id), request TEXT NOT NULL,
    receipt TEXT NOT NULL UNIQUE REFERENCES ticket_intakes(id)
  ) STRICT`);
}
export class TicketIntakeLedger {
  constructor(private db: DatabaseSync, private transaction: <T>(fn: () => T) => T,
    private investigations: ProviderInvestigations, private selected: () => string | undefined) {}

  private observation({ workspaceId, source }: ImportTarget, inside = false, proof?: JiraImportProof, confirmedIssueId?: string) {
    if (this.selected() !== workspaceId) return;
    return this.investigations.withWorkflowSnapshots(workspaceId, [source], ([state]) => {
      if (state?.consent.status !== 'approved' || !state.consent.resources.some(resource => source.provider === 'github'
        ? resource.kind === 'issue' && resource.repository === source.repository && resource.issueNumber === source.issueNumber
        : resource.kind === 'jira_issue' && resource.projectId === source.projectId && resource.issueKey === source.issueKey)) return;
      let evidence: Omit<ImportPreview, 'revision'> | undefined;
      let aliases: string[] = [];
      if (source.provider === 'jira') {
        const issues = state.profile.jira?.issues ?? [];
        const issue = issues.find(i => i.key === source.issueKey && i.project.id === source.projectId);
        if (source.connection === "atlassian_mcp" && (!issue || (proof
          ? state.sourceKey !== proof.sourceKey || issue.id !== proof.issueId || !proof.verify()
          : issue.id !== confirmedIssueId))) return;
        if (issue) {
          const title = issue.fields.find(f => f.id === 'summary' && !f.truncated)?.value;
          const explicit = issue.requirements.filter(c => c.kind === 'explicit').map(c => c.text);
          evidence = { issueId: issue.id, url: `https://${source.site}/browse/${issue.key}`,
            title: typeof title === 'string' && title.trim() && title.length <= 300 ? title.trim() : issue.key,
            explicit, inferred: issue.requirements.filter(c => c.kind === 'inferred').map(c => c.text),
            missing: [...issue.questions.map(q => q.text), ...(!explicit.length ? ['No explicit requirements observed'] : []),
              ...(issue.fieldsOmitted || issue.requirementsOmitted || issue.fields.some(f => f.truncated) ? ['Evidence is incomplete'] : [])] };
          aliases = issues.filter(i => i.id === issue.id).map(i => JSON.stringify({ ...source, projectId: i.project.id, issueKey: i.key }));
        }
      } else {
        const same = (i: { repository: string; issueNumber: number }) => i.repository === source.repository && i.issueNumber === source.issueNumber;
        const identity = state.profile.githubIdentities?.find(same);
        const workflow = state.profile.githubWorkflow?.find(same);
        if (identity && workflow) {
          evidence = { issueId: identity.issueId, url: `https://github.com/${source.repository}/issues/${source.issueNumber}`,
            title: identity.title ?? `${source.repository}#${source.issueNumber}`,
            explicit: workflow.claims.filter(c => c.classification === 'explicit').map(c => c.text),
            inferred: workflow.claims.filter(c => c.classification === 'inferred').map(c => c.text), missing: workflow.concerns.map(c => c.kind) };
          aliases = state.profile.githubIdentities!.filter(i => i.issueId === identity.issueId)
            .map(i => JSON.stringify({ ...source, repository: i.repository, issueNumber: i.issueNumber }));
        }
      }
      const preview = evidence && { ...evidence, revision: createHash('sha256').update(JSON.stringify([workspaceId, source, state.consent.id, evidence])).digest('hex') };
      return { preview, aliases };
    }, inside);
  }

  preview(target: ImportTarget, inside = false, proof?: JiraImportProof) { return this.observation(target, inside, proof)?.preview; }

  /** Recheck saved consent and evidence for this confirmed card. Dispatch separately proves the live sign-in. */
  heldJiraPreview(board: string, nativeId: string, workspaceId: ImportTarget["workspaceId"], inside = false, proof?: JiraImportProof) {
    const confirmed = this.confirmedAdoption(board, nativeId, workspaceId);
    if (!confirmed?.jiraIssueId || confirmed.original.source?.provider !== "jira") return;
    const preview = this.observation({ workspaceId, source: confirmed.original.source }, inside, proof, confirmed.jiraIssueId)?.preview;
    if (preview && preview.issueId === confirmed.jiraIssueId && preview.revision === confirmed.original.revision) return preview;
  }

  private firstTicketRow(workspaceId: string) {
    return this.db.prepare(`SELECT t.*, f.request FROM first_ticket_intakes f JOIN ticket_intakes t
      ON t.id=f.receipt AND t.workspace=f.workspace WHERE f.workspace=?`).get(workspaceId) as FirstTicketRow | undefined;
  }

  firstTicket(board: string, workspaceId: string) {
    if (this.selected() !== workspaceId) return;
    const row = this.firstTicketRow(workspaceId);
    if (!row || row.board !== board) return;
    const original = ticketIntakeRequestSchema.parse(JSON.parse(row.payload));
    return { id: row.id, nativeId: row.native_id, confirmed: row.confirmed === 1, original };
  }

  recover(board: string, workspaceId: string, requestId: string, digest: string) {
    if (this.selected() !== workspaceId) return;
    const row = this.db.prepare(`SELECT t.* FROM ticket_intakes t JOIN ticket_intake_requests r
      ON t.id=r.receipt WHERE r.workspace=? AND r.request=? AND t.workspace=? AND t.board=?`)
      .get(workspaceId, requestId, workspaceId, board) as Row | undefined;
    if (!row) return;
    const original = ticketIntakeRequestSchema.parse(JSON.parse(row.payload));
    const fingerprint = createHash('sha256').update(JSON.stringify([original.workspaceId,original.requestId,original.title,original.requirements])).digest('hex');
    if (original.requestId !== requestId || fingerprint !== digest) return;
    return { id: row.id, nativeId: row.native_id, confirmed: row.confirmed === 1, original };
  }

  confirmedSource(board: string, nativeId: string, workspaceId: string) {
    if (this.selected() !== workspaceId) return;
    const rows = this.db.prepare('SELECT payload FROM ticket_intakes WHERE board=? AND native_id=? AND workspace=? AND confirmed=1')
      .all(board, nativeId, workspaceId);
    return rows.length === 1 ? ticketIntakeRequestSchema.parse(JSON.parse(String(rows[0].payload))) : undefined;
  }

  confirmedAdoption(board: string, nativeId: string, workspaceId: string) {
    if (this.selected() !== workspaceId) return;
    const rows = this.db.prepare(`SELECT id,workspace,source,confirmed,payload FROM ticket_intakes WHERE board=? AND native_id=?
      LIMIT 2`).all(board, nativeId);
    if (rows.length === 1 && rows[0].workspace === workspaceId && rows[0].confirmed === 1 && typeof rows[0].id === "string") {
      const original = ticketIntakeRequestSchema.parse(JSON.parse(String(rows[0].payload)));
      const source = rows[0].source ? JSON.parse(String(rows[0].source)) : undefined;
      const jiraIssueId = original.source?.provider === "jira" && source?.provider === "jira" &&
        original.source.site === source.site && typeof source.issueId === "string" && /^[0-9]{1,24}$/.test(source.issueId)
        ? source.issueId : undefined;
      return { intakeKey: rows[0].id, original, jiraIssueId };
    }
  }

  /** Resolve ownership only; do not read another workspace's intake payload. */
  forecastScope(intakeBoard: string, worktreeBoard: string, cardId: string, selected: string | undefined) {
    return this.forecastScopes(intakeBoard, worktreeBoard, [cardId], selected).get(cardId)!;
  }

  /** Match only the requested keys. Project ownership facts without materializing task payloads. */
  forecastScopes(intakeBoard: string, worktreeBoard: string, cardIds: string[], selected: string | undefined) {
    const scopes = new Map<string, "unbound" | "selected" | "outside">();
    for (const id of cardIds) scopes.set(id, "unbound");
    if (!scopes.size) return scopes;
    const keys = JSON.stringify([...scopes.keys()]);
    const observe = (id: string, owned: boolean) => {
      if (scopes.has(id) && scopes.get(id) !== "outside") scopes.set(id, owned ? "selected" : "outside");
    };
    for (const row of this.db.prepare(`SELECT native_id, workspace, confirmed FROM ticket_intakes
      WHERE board=? AND native_id IN (SELECT value FROM json_each(?))`).iterate(intakeBoard, keys)) {
      observe(String(row.native_id), row.confirmed === 1 && !!selected && row.workspace === selected);
    }
    // Older stores may not have initialized managed worktrees.
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_worktree'").get()) {
      for (const row of this.db.prepare(`SELECT json_extract(payload,'$.native.taskId') AS card,
          json_extract(payload,'$.source.workspaceId') AS workspace FROM worker_worktree
          WHERE json_extract(payload,'$.board')=?
          AND json_extract(payload,'$.native.taskId') IN (SELECT value FROM json_each(?))`).iterate(worktreeBoard, keys)) {
        observe(String(row.card), !!selected && row.workspace === selected);
      }
    }
    return scopes;
  }

  reserve(board: string, request: TicketIntakeRequest, proof?: JiraImportProof) {
    return this.transaction(() => {
      const { workspaceId, requestId, source, firstRun } = request;
      if (this.selected() !== workspaceId) return;
      if (firstRun && (source || request.revision)) return;
      const first = firstRun && this.firstTicketRow(workspaceId);
      if (first && (first.board !== board || first.request !== requestId)) return;
      const legacyKey = source ? JSON.stringify(source) : null;
      // A caller supplies only the approved locator; immutable identity comes from the
      // stored provider observation, never from a client-supplied issue identifier.
      const observation = source && this.observation({ workspaceId, source }, true, proof);
      if (source && !observation) return;
      const preview = observation?.preview;
      if (request.revision && (!preview || preview.revision !== request.revision || preview.title !== request.title
        || preview.explicit.join('\n') !== request.requirements)) return;
      const sourceKey = source && preview ? JSON.stringify({ provider: source.provider, site: source.site, issueId: preview.issueId }) : legacyKey;
      const click = this.db.prepare(`SELECT t.* FROM ticket_intakes t JOIN ticket_intake_requests r
        ON t.id=r.receipt WHERE r.workspace=? AND r.request=?`).get(workspaceId, requestId) as Row | undefined;
      const keys = [...new Set([sourceKey, legacyKey, ...(observation?.aliases ?? [])])];
      const matches = this.db.prepare(`SELECT * FROM ticket_intakes WHERE workspace=? AND source IN (${keys.map(() => '?').join(',')})`)
        .all(workspaceId, ...keys) as Row[];
      if (matches.length > 1 || (click && matches.length && click.id !== matches[0].id)) return;
      const imported = matches[0];
      const prior = click ?? imported;
      if (!prior && preview && !request.revision) return;
      if (prior && (prior.board !== board || (source && !keys.includes(prior.source)))) return;
      const original = prior ? ticketIntakeRequestSchema.parse(JSON.parse(prior.payload)) : request;
      if ((firstRun || original.firstRun) && (firstRun !== original.firstRun ||
          original.title !== request.title || original.requirements !== request.requirements || source || request.revision)) return;
      if (first && first.id !== prior?.id) return;
      const ref = original.source;
      if (!source && ref && !this.observation({ workspaceId, source: ref }, true)) return;
      if (prior && preview && sourceKey !== prior.source) this.db.prepare('UPDATE ticket_intakes SET source=? WHERE id=?').run(sourceKey, prior.id);
      const id = prior?.id ?? `intake_${randomUUID()}`;
      if (!prior) this.db.prepare('INSERT INTO ticket_intakes(id,workspace,board,source,payload) VALUES(?,?,?,?,?)')
        .run(id, workspaceId, board, sourceKey, JSON.stringify(request));
      if (!click) this.db.prepare('INSERT INTO ticket_intake_requests VALUES(?,?,?)').run(workspaceId, requestId, id);
      if (firstRun && !first) this.db.prepare('INSERT INTO first_ticket_intakes VALUES(?,?,?)').run(workspaceId, requestId, id);
      return { id, original, create: !prior, nativeId: prior?.native_id ?? null, confirmed: prior?.confirmed === 1 };
    });
  }

  bind(id: string, nativeId: string, confirmed: boolean) {
    return this.db.prepare(`UPDATE ticket_intakes SET native_id=?, confirmed=max(confirmed,?)
      WHERE id=? AND (native_id IS NULL OR native_id=?)`).run(nativeId, Number(confirmed), id, nativeId).changes === 1;
  }
}
