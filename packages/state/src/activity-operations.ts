import type { DatabaseSync } from "node:sqlite";
import {
  activityObservationSchema, activityReplaySchema, type ActivityObservation, type ActivityRecord, type ActivityReplay,
  type WorkspaceId,
} from "@praxis/contracts";
import { OperationalStoreError } from "./index.js";

export function initializeActivityOperations(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS activity_history (
    sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL,
    workspace_id TEXT GENERATED ALWAYS AS (json_extract(payload, '$.workspaceId')) REFERENCES workspace_registry(id),
    operation_id TEXT GENERATED ALWAYS AS (json_extract(payload, '$.operationId')),
    task_id TEXT GENERATED ALWAYS AS (json_extract(payload, '$.taskId')) REFERENCES operational_records(id),
    session_id TEXT GENERATED ALWAYS AS (json_extract(payload, '$.sessionId')) REFERENCES operational_records(id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS activity_by_workspace ON activity_history(workspace_id, sequence);
  CREATE INDEX IF NOT EXISTS activity_by_operation ON activity_history(operation_id, sequence);
  CREATE TABLE IF NOT EXISTS host_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, operation TEXT NOT NULL,
    epoch TEXT NOT NULL, at TEXT NOT NULL, service TEXT NOT NULL, method TEXT NOT NULL,
    outcome TEXT NOT NULL, http_status INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS host_by_workspace ON host_events(workspace, sequence);`);
}

function permits(previous: ActivityObservation | undefined, next: ActivityObservation): boolean {
  if (!previous) return next.kind === "start" && next.attempt === 1;
  if (previous.workspaceId !== next.workspaceId || previous.taskId !== next.taskId) return false;
  if (previous.kind === "failure") return next.kind === "recovery" && next.attempt === previous.attempt + 1;
  return previous.kind !== "success" && next.kind !== "start" && next.kind !== "recovery" && next.attempt === previous.attempt;
}

function decode(payload: unknown): ActivityObservation {
  return activityObservationSchema.parse(JSON.parse(String(payload)));
}

export class ActivityOperations {
  recordHostEvent(workspace: WorkspaceId, operation: string, epoch: string, service: string,
    method: string, outcome: "start" | "success" | "failure" | "interrupted" | "unknown", httpStatus?: number, at = new Date().toISOString()) {
    this.transaction(() => {
      const row = this.db.prepare(`INSERT INTO host_events(workspace,operation,epoch,at,service,method,outcome,http_status)
        VALUES(?,?,?,?,?,?,?,?)`).run(workspace, operation, epoch, at, service, method, outcome, httpStatus ?? null);
      const sequence = Number(row.lastInsertRowid);
      if (sequence % 100 === 0) this.db.prepare("DELETE FROM host_events WHERE sequence<=?").run(sequence - 20000);
    });
  }

  hostEvents(workspace: WorkspaceId, after: number, limit: number, latest = false) {
    if (latest) {
      if (after !== 0) throw new RangeError("Choose a cursor or the latest page.");
      const recent = this.db.prepare(`SELECT sequence,operation AS operationId,epoch,at,service,method,outcome,http_status AS httpStatus
        FROM host_events WHERE workspace=? ORDER BY sequence DESC LIMIT ?`).all(workspace, limit + 1);
      return { gap: false, operations: recent.slice(0, limit).reverse(), olderAvailable: recent.length > limit, more: false };
    }
    const gap = after > 0 && !this.db.prepare("SELECT 1 FROM host_events WHERE workspace=? AND sequence=?").get(workspace, after);
    const rows = this.db.prepare(`SELECT sequence,operation AS operationId,epoch,at,service,method,outcome,http_status AS httpStatus
      FROM host_events WHERE workspace=? AND sequence>? ORDER BY sequence LIMIT ?`).all(workspace, gap ? 0 : after, limit + 1);
    return { gap, operations: rows.slice(0, limit), more: rows.length > limit };
  }

  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(write: () => T) => T) {}

  append(value: unknown): ActivityRecord {
    return this.transaction(() => this.appendInTransaction(value));
  }

  appendInTransaction(value: unknown): ActivityRecord {
    if (!this.db.isTransaction) throw new OperationalStoreError("storage_failure", "Activity write requires the owning transaction");
    const parsed = activityObservationSchema.safeParse(value);
    if (!parsed.success) throw new OperationalStoreError("invalid_record", "Invalid Activity observation");
    const record = parsed.data;
    const prior = this.db.prepare("SELECT payload FROM activity_history WHERE operation_id=? ORDER BY sequence DESC LIMIT 1").get(record.operationId);
    if (!permits(prior ? decode(prior.payload) : undefined, record)) {
      throw new OperationalStoreError("identity_conflict", "Observation does not continue this operation attempt");
    }
    if (record.sessionId && record.taskId && !this.db.prepare("SELECT 1 FROM operational_records WHERE id=? AND parent_id=?").get(record.sessionId, record.taskId)) {
      throw new OperationalStoreError("missing_reference", "Worker session does not belong to the affected task");
    }
    const result = this.db.prepare("INSERT INTO activity_history(payload) VALUES(?)").run(JSON.stringify(record));
    return { sequence: Number(result.lastInsertRowid), ...record };
  }

  replay(query: ActivityReplay): ActivityRecord[] {
    const { workspaceId, operationId, after, limit } = activityReplaySchema.parse(query);
    const filter = operationId ? "AND operation_id=?" : "";
    return this.db.prepare(`SELECT sequence,payload FROM activity_history WHERE workspace_id=? ${filter}
      AND sequence>? ORDER BY sequence LIMIT ?`).all(workspaceId, ...(operationId ? [operationId] : []), after, limit)
      .map(row => ({ sequence: Number(row.sequence), ...decode(row.payload) }));
  }

  recent(workspaceId: WorkspaceId, operationId?: ActivityObservation["operationId"]): ActivityRecord[] {
    const rows = operationId
      ? this.db.prepare(`SELECT sequence,payload FROM activity_history WHERE workspace_id=? AND operation_id=?
          ORDER BY sequence DESC LIMIT 50`).all(workspaceId, operationId)
      : this.db.prepare(`SELECT sequence,payload FROM activity_history WHERE sequence IN
          (SELECT MAX(sequence) FROM activity_history WHERE workspace_id=? GROUP BY operation_id)
          ORDER BY sequence DESC LIMIT 50`).all(workspaceId);
    return rows.map(({ sequence, payload }) => ({ sequence: Number(sequence), ...decode(payload) }));
  }
}
