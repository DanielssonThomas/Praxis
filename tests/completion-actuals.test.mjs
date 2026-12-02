import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HermesKanban } from "@praxis/kanban";

test("headless reconciliation can recover both native attempt intervals after a retry", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-actuals-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const scope = { key: "allocation_fixture", taskId: "t_abcd1234", assignee: "worker", path: join(home, "checkout") };
  const db = new DatabaseSync(join(home, "kanban.db"));
  try {
    db.exec(`CREATE TABLE tasks (id TEXT,status TEXT,assignee TEXT,workspace_kind TEXT,workspace_path TEXT,
      idempotency_key TEXT,current_run_id INTEGER,claim_lock TEXT,claim_expires INTEGER,worker_pid INTEGER);
      CREATE TABLE task_runs (id INTEGER,task_id TEXT,status TEXT,outcome TEXT,started_at INTEGER,ended_at INTEGER,worker_pid INTEGER,claim_lock TEXT);
      CREATE TABLE task_events (kind TEXT,task_id TEXT,run_id INTEGER,payload TEXT);
      INSERT INTO task_runs VALUES (38,'t_abcd1234','blocked','blocked',100,110,NULL,'first'),
        (41,'t_abcd1234','done','completed',140,170,NULL,'retry');`);
    db.prepare("INSERT INTO tasks VALUES (?,'done',?,'dir',?,?,NULL,NULL,NULL,NULL)")
      .run(scope.taskId, scope.assignee, scope.path, scope.key);
  } finally { db.close(); }
  const observation = await new HermesKanban({ home, executable: "hermes" }).observePreparedWorktree(scope);
  assert.equal(observation?.runId, "41", "control: existing adapter found the exact card and latest run");
  assert.deepEqual(observation.attempts, [
    { runId: "38", startedAt: "1970-01-01T00:01:40.000Z", endedAt: "1970-01-01T00:01:50.000Z" },
    { runId: "41", startedAt: "1970-01-01T00:02:20.000Z", endedAt: "1970-01-01T00:02:50.000Z" },
  ], "restart must expose both native pairs, not just the latest status or the time of this read");
});
