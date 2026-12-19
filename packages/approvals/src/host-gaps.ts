import { DatabaseSync } from "node:sqlite";

export type HostGap = {
  workspace: string; operationId: string; epoch: string; at: string; service: string; method: string;
  phase: "begin" | "end" | "scope"; outcome: "start" | "success" | "failure" | "interrupted" | "unknown";
  httpStatus?: number;
  category?: "busy" | "locked" | "constraint" | "readonly" | "full" | "io" | "unknown";
};

// Keep this allowlist aligned with host-events.ts; never persist request or error text.
const services = new Set(["manager", "activity", "kanban", "overview", "workspaces", "desktop", "reports",
  "settings", "provider-investigation", "project-knowledge", "other", "hermes_usage", "accounting", "codex", "worktrees", "routine"]);
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "other", "BACKGROUND"]);
const keys = new Set(["workspace", "operationId", "epoch", "at", "service", "method", "phase", "outcome", "httpStatus", "category"]);
const categories = new Set(["busy", "locked", "constraint", "readonly", "full", "io", "unknown"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const workspaceId = /^(?:|workspace_[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

function validate(gap: HostGap): void {
  if (!gap || typeof gap !== "object" || Reflect.ownKeys(gap).some(key => typeof key !== "string" || !keys.has(key)) ||
    typeof gap.workspace !== "string" || !workspaceId.test(gap.workspace) ||
    typeof gap.operationId !== "string" || !uuid.test(gap.operationId) || typeof gap.epoch !== "string" || !uuid.test(gap.epoch) ||
    typeof gap.at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(gap.at) ||
    !Number.isFinite(Date.parse(gap.at)) || new Date(gap.at).toISOString() !== gap.at ||
    !services.has(gap.service) || !methods.has(gap.method) ||
    !["begin", "end", "scope"].includes(gap.phase) || !["start", "success", "failure", "interrupted", "unknown"].includes(gap.outcome) ||
    (gap.httpStatus !== undefined && (!Number.isInteger(gap.httpStatus) || gap.httpStatus < 100 || gap.httpStatus > 599)) ||
    (gap.category !== undefined && (typeof gap.category !== "string" || !categories.has(gap.category)))) {
    throw new TypeError("Invalid host gap");
  }
}

export class HostGaps {
  private readonly db: DatabaseSync;

  constructor(database: string) {
    this.db = new DatabaseSync(database + ".host-gaps.sqlite", { timeout: 0 });
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS host_gap_counts (workspace TEXT PRIMARY KEY, lost INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS host_gaps (sequence INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS host_gaps_workspace_sequence ON host_gaps(workspace, sequence DESC);`);
    } catch (error) { this.db.close(); throw error; }
  }

  record(gap: HostGap): void {
    this.recordBatch([gap], 1);
  }

  recordBatch(gaps: readonly HostGap[], lost: number): void {
    if (!Number.isSafeInteger(lost) || lost < 1 || gaps.length !== Math.min(lost, 100)) throw new TypeError("Invalid host gaps");
    const workspace = gaps[0].workspace;
    for (const gap of gaps) {
      validate(gap);
      if (gap.workspace !== workspace) throw new TypeError("Invalid host gap scope");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO host_gap_counts (workspace, lost) VALUES (?, ?)
        ON CONFLICT(workspace) DO UPDATE SET lost = lost + excluded.lost`).run(workspace, lost);
      const append = this.db.prepare("INSERT INTO host_gaps (workspace, payload) VALUES (?, ?)");
      for (const gap of gaps) {
        append.run(workspace, JSON.stringify({ workspace, operationId: gap.operationId, epoch: gap.epoch, at: gap.at,
          service: gap.service, method: gap.method, phase: gap.phase, outcome: gap.outcome,
          ...(gap.httpStatus === undefined ? {} : { httpStatus: gap.httpStatus }),
          ...(gap.category === undefined ? {} : { category: gap.category }) }));
      }
      this.db.prepare(`DELETE FROM host_gaps WHERE workspace = ? AND sequence NOT IN
        (SELECT sequence FROM host_gaps WHERE workspace = ? ORDER BY sequence DESC LIMIT 100)`).run(workspace, workspace);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  read(workspace: string): { lost: number; gaps: HostGap[] } {
    if (typeof workspace !== "string" || !workspaceId.test(workspace)) throw new TypeError("Invalid workspace");
    // Keep the count and retained rows in one read snapshot across host processes.
    const rows = this.db.prepare(`SELECT c.lost, g.payload, g.sequence FROM (SELECT ? AS workspace) scope
      LEFT JOIN host_gap_counts c USING(workspace) LEFT JOIN host_gaps g USING(workspace)
      ORDER BY g.sequence DESC LIMIT 101`).all(workspace);
    const lost = Number(rows[0].lost ?? 0);
    const gaps = rows.filter(row => row.sequence !== null).map(row => {
      const gap: HostGap = JSON.parse(String(row.payload));
      validate(gap);
      if (gap.workspace !== workspace) throw new Error("Host gap scope mismatch");
      return gap;
    });
    if (!Number.isSafeInteger(lost) || gaps.length !== Math.min(lost, 100)) throw new Error("Incomplete host gap history");
    return { lost, gaps };
  }

  close(): void { this.db.close(); }
}
