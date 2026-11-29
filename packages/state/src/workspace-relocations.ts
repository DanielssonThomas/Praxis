import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { relocationDetailsSchema, relocationPlanSchema } from "@praxis/contracts";
import type { RelocationDetails, RelocationPlan, RelocationStatus, WorkspaceId } from "@praxis/contracts";

export class WorkspaceRelocationConflict extends Error {}

export function initializeWorkspaceRelocations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workspace_relocation (
      sequence INTEGER PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspace_registry(id),
      id TEXT NOT NULL UNIQUE,
      digest TEXT NOT NULL,
      source_key TEXT NOT NULL,
      destination_key TEXT NOT NULL,
      details TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT,
      owner_pid INTEGER,
      owner_token TEXT,
      child_pid INTEGER,
      UNIQUE(workspace_id, digest)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workspace_relocation_workspace ON workspace_relocation(workspace_id, sequence DESC);
  `);
}

type PlanRow = {
  id: string;
  digest: string;
  details: string;
  status: RelocationStatus;
  message: string | null;
  owner_pid: number | null;
  owner_token: string | null;
  child_pid: number | null;
  source_key: string;
  destination_key: string;
};

function plan(row: PlanRow): RelocationPlan {
  return relocationPlanSchema.parse({
    ...JSON.parse(row.details), planId: row.id, digest: row.digest, status: row.status, message: row.message,
  });
}

const pathKey = (path: string): string => process.platform === "win32" ? path.toLowerCase() : path;

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function hasRunningProcess(row: PlanRow): boolean {
  return (row.owner_pid !== null && ownerAlive(row.owner_pid)) || (row.child_pid !== null && ownerAlive(row.child_pid));
}

export class WorkspaceRelocations {
  constructor(
    private readonly database: DatabaseSync,
    private readonly transaction: <T>(operation: () => T) => T,
    private readonly requireSelection: (id: WorkspaceId) => unknown,
  ) {}

  list(id: WorkspaceId): RelocationPlan[] {
    this.requireSelection(id);
    const rows = this.database.prepare(`
      SELECT * FROM workspace_relocation WHERE workspace_id = ? ORDER BY sequence DESC
    `).all(id) as PlanRow[];
    return rows.map((row) => {
      const current = plan(row);
      if (current.status !== "moving" || hasRunningProcess(row)) return current;
      return { ...current, status: "recovery", message: "Praxis closed while relocating this checkout. Verify both locations before finishing." };
    });
  }

  save(id: WorkspaceId, details: RelocationDetails, digest: string): RelocationPlan {
    const value = relocationDetailsSchema.parse(details);
    return this.transaction(() => {
      this.requireSelection(id);
      const prior = this.database.prepare(`
        SELECT * FROM workspace_relocation WHERE workspace_id = ? AND digest = ?
      `).get(id, digest) as PlanRow | undefined;
      if (prior && prior.status !== "stale") return plan(prior);
      if (prior) {
        // The operator has reviewed the same facts again after an intervening change.
        this.database.prepare(`
          UPDATE workspace_relocation SET id = ?, status = 'review', message = NULL WHERE id = ?
        `).run(randomUUID(), prior.id);
      } else {
        this.database.prepare(`
          INSERT INTO workspace_relocation (workspace_id, id, digest, source_key, destination_key, details, status)
          VALUES (?, ?, ?, ?, ?, ?, 'review')
        `).run(id, randomUUID(), digest, pathKey(value.source), pathKey(value.destination), JSON.stringify(value));
      }
      const row = this.database.prepare(`
        SELECT * FROM workspace_relocation WHERE workspace_id = ? AND digest = ?
      `).get(id, digest) as PlanRow;
      return plan(row);
    });
  }

  read(id: WorkspaceId, planId: string, digest: string): RelocationPlan {
    this.requireSelection(id);
    return plan(this.row(id, planId, digest));
  }

  skip(id: WorkspaceId, planId: string, digest: string): RelocationPlan {
    return this.transaction(() => {
      this.requireSelection(id);
      const current = this.row(id, planId, digest);
      if (current.status === "skipped") return plan(current);
      if (current.status !== "review") throw new WorkspaceRelocationConflict("Only a current reviewed plan can be skipped.");
      this.database.prepare("UPDATE workspace_relocation SET status = 'skipped' WHERE id = ?").run(planId);
      return { ...plan(current), status: "skipped" };
    });
  }

  claim(id: WorkspaceId, planId: string, digest: string, recover: boolean): { plan: RelocationPlan; token: string } {
    return this.transaction(() => {
      this.requireSelection(id);
      const row = this.row(id, planId, digest);
      if (recover ? row.status !== "recovery" && row.status !== "moving" : row.status !== "review") {
        throw new WorkspaceRelocationConflict("This relocation has changed. Reload the saved plan.");
      }
      if (hasRunningProcess(row)) {
        throw new WorkspaceRelocationConflict("Praxis is already processing this relocation.");
      }
      const competing = this.database.prepare(`
        SELECT id FROM workspace_relocation
        WHERE id != ? AND status IN ('moving', 'recovery')
          AND (source_key IN (?, ?) OR destination_key IN (?, ?))
      `).get(planId, row.source_key, row.destination_key, row.source_key, row.destination_key);
      if (competing) throw new WorkspaceRelocationConflict("Another relocation owns one of these folders.");
      const token = randomUUID();
      this.database.prepare(`
        UPDATE workspace_relocation SET status = 'moving', message = NULL, owner_pid = ?, owner_token = ?, child_pid = NULL WHERE id = ?
      `).run(process.pid, token, planId);
      return { plan: plan(row), token };
    });
  }

  trackChild(id: WorkspaceId, planId: string, digest: string, token: string, pid: number): void {
    this.transaction(() => {
      this.requireSelection(id);
      const changed = this.database.prepare(`
        UPDATE workspace_relocation SET child_pid = ?
        WHERE workspace_id = ? AND id = ? AND digest = ? AND status = 'moving' AND owner_token = ? AND owner_pid = ?
      `).run(pid, id, planId, digest, token, process.pid);
      if (changed.changes !== 1) throw new WorkspaceRelocationConflict("Praxis no longer owns this relocation.");
    });
  }

  settle(id: WorkspaceId, planId: string, digest: string, token: string,
    status: "completed" | "recovery" | "stale", message: string | null): RelocationPlan {
    return this.transaction(() => {
      const row = this.row(id, planId, digest);
      if (row.status !== "moving" || row.owner_token !== token || row.owner_pid !== process.pid) {
        throw new WorkspaceRelocationConflict("Praxis no longer owns this relocation.");
      }
      const current = plan(row);
      if (status === "completed") {
        this.requireSelection(id);
        const changed = this.database.prepare(`
          UPDATE workspace_checkout SET path = ?
          WHERE workspace_id = ? AND repository_id = ? AND id = ? AND path = ?
        `).run(current.destination, id, current.repositoryId, current.checkoutId, current.source);
        if (changed.changes !== 1) throw new WorkspaceRelocationConflict("The checkout registry changed during relocation.");
      }
      this.database.prepare(`
        UPDATE workspace_relocation SET status = ?, message = ?, owner_token = NULL, owner_pid = NULL, child_pid = NULL WHERE id = ?
      `).run(status, message, planId);
      return { ...current, status, message };
    });
  }

  private row(id: WorkspaceId, planId: string, digest: string): PlanRow {
    const row = this.database.prepare(`
      SELECT * FROM workspace_relocation WHERE workspace_id = ? AND id = ? AND digest = ?
    `).get(id, planId, digest) as PlanRow | undefined;
    if (!row) throw new WorkspaceRelocationConflict("Review the exact current relocation plan before continuing.");
    return row;
  }
}
