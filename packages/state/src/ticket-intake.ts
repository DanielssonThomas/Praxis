import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ticketIntakeRequestSchema, type TicketIntakeRequest } from "@praxis/contracts";
import type { ProviderInvestigations } from "./provider-investigation.js";

export function initializeIntake(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_intakes (
    id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace_registry(id), board TEXT NOT NULL,
    source TEXT, payload TEXT NOT NULL, native_id TEXT, confirmed INTEGER NOT NULL DEFAULT 0, UNIQUE(workspace,source)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ticket_intake_requests (
    workspace TEXT NOT NULL, request TEXT NOT NULL, receipt TEXT NOT NULL REFERENCES ticket_intakes(id),
    PRIMARY KEY(workspace,request)
  ) STRICT`);
}

type Row = { id: string; board: string; source: string | null; native_id: string | null; confirmed: number; payload: string };
export class TicketIntakeLedger {
  constructor(private db: DatabaseSync, private transaction: <T>(fn: () => T) => T,
    private investigations: ProviderInvestigations, private selected: () => string | undefined) {}

  reserve(board: string, request: TicketIntakeRequest) {
    return this.transaction(() => {
      const { workspaceId, requestId, source } = request;
      if (this.selected() !== workspaceId) return;
      const sourceKey = source ? JSON.stringify(source) : null;
      const click = this.db.prepare(`SELECT t.* FROM ticket_intakes t JOIN ticket_intake_requests r
        ON t.id=r.receipt WHERE r.workspace=? AND r.request=?`).get(workspaceId, requestId) as Row | undefined;
      const imported = this.db.prepare('SELECT * FROM ticket_intakes WHERE workspace=? AND source=?')
        .get(workspaceId, sourceKey) as Row | undefined;
      const prior = click ?? imported;
      if (prior && (prior.board !== board || (sourceKey !== null && sourceKey !== prior.source))) return;
      const original = prior ? ticketIntakeRequestSchema.parse(JSON.parse(prior.payload)) : request;
      const ref = original.source;
      if (ref && !this.investigations.withWorkflowSnapshots(workspaceId, [ref], states => states.some(({ consent }) =>
        consent.status === 'approved' && consent.resources.some(resource =>
          ref.provider === 'github' ? resource.kind === 'issue' && resource.repository === ref.repository && resource.issueNumber === ref.issueNumber
            : resource.kind === 'jira_issue' && resource.projectId === ref.projectId && resource.issueKey === ref.issueKey)), true)) return;
      const id = prior?.id ?? `intake_${randomUUID()}`;
      if (!prior) this.db.prepare('INSERT INTO ticket_intakes(id,workspace,board,source,payload) VALUES(?,?,?,?,?)')
        .run(id, workspaceId, board, sourceKey, JSON.stringify(request));
      if (!click) this.db.prepare('INSERT INTO ticket_intake_requests VALUES(?,?,?)').run(workspaceId, requestId, id);
      return { id, original, create: !prior, nativeId: prior?.native_id ?? null, confirmed: prior?.confirmed === 1 };
    });
  }

  bind(id: string, nativeId: string, confirmed: boolean) {
    return this.db.prepare(`UPDATE ticket_intakes SET native_id=?, confirmed=max(confirmed,?)
      WHERE id=? AND (native_id IS NULL OR native_id=?)`).run(nativeId, Number(confirmed), id, nativeId).changes === 1;
  }
}
