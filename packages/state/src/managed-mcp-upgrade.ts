import { lstatSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const pendingOperations = `
  SELECT 1 WHERE EXISTS (
    SELECT 1 FROM session_controls
    WHERE json_extract(payload, '$.mode') = 'automated_write' OR json_type(payload, '$.pending') IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM management_work WHERE state IN ('queued', 'active')
  ) OR EXISTS (
    SELECT 1 FROM operational_records decision
    WHERE decision.subject_id IS NOT NULL AND json_extract(decision.payload, '$.kind') = 'action.decision'
      AND json_extract(decision.payload, '$.details.transition.value.kind') IN ('approve', 'routine')
      AND NOT EXISTS (
        SELECT 1 FROM operational_records settlement
        WHERE settlement.subject_id = decision.subject_id
          AND json_extract(settlement.payload, '$.kind') = 'action.settlement'
          AND json_extract(settlement.payload, '$.details.transition.value.outcome') IN ('resolved', 'invalidated')
      )
  )`;

function hasPendingWork(database: DatabaseSync): boolean {
  if (database.prepare(pendingOperations).get()) return true;
  const workers = database.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_worktree' AND type='table'").get();
  return Boolean(workers && database.prepare(`SELECT 1 FROM worker_worktree WHERE
    json_extract(payload, '$.dispatch') IN ('submitting', 'queued', 'uncertain')
    OR json_extract(payload, '$.preparation') = 'preparing'
    OR json_extract(payload, '$.result.status') = 'verifying' LIMIT 1`).get());
}

// Only an existing idle store can be fenced. Keep its writes excluded through the listener handoff.
export function fenceIdleManagedMcpOperations(path: string): (() => void) | undefined {
  let database: DatabaseSync | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || !before.ino || realpathSync.native(path) !== path) return;
    database = new DatabaseSync(path, { timeout: 0 });
    database.exec("BEGIN IMMEDIATE");
    const after = lstatSync(path, { bigint: true });
    const version = database.prepare("PRAGMA user_version").get()?.user_version;
    if (after.dev !== before.dev || after.ino !== before.ino || version !== 1 || hasPendingWork(database)) return;
    const fenced = database;
    database = undefined;
    return () => fenced.close();
  } catch { /* Missing, unsupported or busy stores cannot prove idle authority. */ }
  finally { database?.close(); }
}
