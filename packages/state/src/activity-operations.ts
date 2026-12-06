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
  CREATE INDEX IF NOT EXISTS activity_by_operation ON activity_history(operation_id, sequence);`);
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
