import type { DatabaseSync } from "node:sqlite";
import { eventIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { EventId, WorkspaceId } from "@praxis/contracts";

export type OverviewPreference = { revision: number; dismissed: boolean; evidence?: string };

export function initializeOverviewPreferences(database: DatabaseSync): void {
  database.exec(`CREATE TABLE IF NOT EXISTS overview_preferences (
    workspace_id TEXT NOT NULL, request_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0 AND revision <= 9007199254740991),
    dismissed INTEGER NOT NULL CHECK (dismissed IN (0, 1)),
    evidence TEXT NOT NULL CHECK (length(evidence) = 64 AND evidence NOT GLOB '*[^0-9a-f]*'),
    PRIMARY KEY (workspace_id, request_id)
  ) STRICT`);
}

export class OverviewPreferences {
  constructor(private readonly database: DatabaseSync, private readonly transaction: <T>(write: () => T) => T,
    private readonly isSelected: (workspaceId: WorkspaceId) => boolean) {}

  read(workspaceId: WorkspaceId, requestId: EventId): OverviewPreference {
    if (!workspaceIdSchema.safeParse(workspaceId).success || !eventIdSchema.safeParse(requestId).success)
      return { revision: 0, dismissed: false };
    const row = this.database.prepare(`SELECT revision, dismissed, evidence FROM overview_preferences
      WHERE workspace_id = ? AND request_id = ?`).get(workspaceId, requestId) as
      { revision: number; dismissed: number; evidence: string } | undefined;
    return row ? { revision: row.revision, dismissed: row.dismissed === 1, evidence: row.evidence }
      : { revision: 0, dismissed: false };
  }

  change(workspaceId: WorkspaceId, requestId: EventId, revision: number, dismissed: boolean, evidence: string,
    confirm?: () => boolean): boolean {
    if (!workspaceIdSchema.safeParse(workspaceId).success || !eventIdSchema.safeParse(requestId).success
      || !Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER
      || typeof dismissed !== "boolean" || typeof evidence !== "string" || !/^[0-9a-f]{64}$/.test(evidence)) return false;
    return this.transaction(() => {
      if (!this.isSelected(workspaceId)) return false;
      if (!this.database.prepare("SELECT 1 FROM manager_delegation WHERE workspace_id = ? AND request_id = ?")
        .get(workspaceId, requestId)) return false;
      const current = this.read(workspaceId, requestId);
      if (current.revision !== revision || (current.dismissed === dismissed && (!dismissed || current.evidence === evidence))
          || (confirm && !confirm())) return false;
      const result = this.database.prepare(`INSERT INTO overview_preferences (workspace_id, request_id, revision, dismissed, evidence)
        VALUES (?, ?, 1, ?, ?) ON CONFLICT(workspace_id, request_id) DO UPDATE SET
        revision = overview_preferences.revision + 1, dismissed = excluded.dismissed, evidence = excluded.evidence
        WHERE overview_preferences.revision = ?`)
        .run(workspaceId, requestId, Number(dismissed), evidence, revision);
      return result.changes === 1;
    });
  }
}
