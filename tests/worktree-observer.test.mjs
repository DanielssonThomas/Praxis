import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { inspectNativeWorktree } from "../packages/kanban/dist/worktree-observer.js";

test("Windows observer distinguishes a recycled live PID from its recorded owner", { skip: process.platform !== "win32" }, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "praxis-birth-")));
  const db = new DatabaseSync(join(home, "kanban.db"));
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE tasks (id TEXT,status TEXT,assignee TEXT,workspace_kind TEXT,workspace_path TEXT,idempotency_key TEXT,current_run_id INTEGER,claim_lock TEXT,claim_expires INTEGER,worker_pid INTEGER);
    CREATE TABLE task_runs (id INTEGER,task_id TEXT,status TEXT,outcome TEXT,ended_at INTEGER,worker_pid INTEGER,claim_lock TEXT);
    CREATE TABLE task_events (kind TEXT,task_id TEXT,run_id INTEGER,payload TEXT);
    INSERT INTO tasks VALUES ('t_abcd1234','done','fixture','dir','fixture-path','key',NULL,NULL,NULL,NULL);
    INSERT INTO task_runs VALUES (1,'t_abcd1234','done','completed',1,NULL,'claim');`);
  const scope = { key: "key", path: "fixture-path", assignee: "fixture" };
  const ps = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const stamp = execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", `[Math]::Round(((Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().Ticks - 621355968000000000) / 100000)`], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(stamp, /^\d+$/);
  const event = db.prepare("INSERT INTO task_events VALUES (?, 't_abcd1234', 1, ?)");
  const publish = (ownerPid, ownerStamp, launcher) => {
    db.exec("DELETE FROM task_events");
    event.run("worker_bound", JSON.stringify({ pid: ownerPid, started_at: ownerStamp, claim_lock: "claim" }));
    event.run("worker_result", JSON.stringify({ pid: ownerPid, exit_code: 0, claim_lock: "claim" }));
    if (launcher) {
      event.run("claimed", JSON.stringify({ lock: "claim", run_id: 1 }));
      event.run("spawned", JSON.stringify(launcher));
    }
  };
  db.exec(`UPDATE tasks SET status='running',current_run_id=1,claim_lock='claim';
    UPDATE task_runs SET status='running',ended_at=NULL,outcome=NULL`);
  const exact = { ...scope, taskId: 't_abcd1234' };
  assert.equal((await inspectNativeWorktree(home, 'default', exact)).activeRunId, '1');
  for (const mismatch of [{ taskId: 't_eeeeeeee' }, { key: 'other' }, { path: 'other' }, { assignee: 'other' }]) {
    assert.equal(await inspectNativeWorktree(home, 'default', { ...exact, ...mismatch }), undefined);
  }
  db.exec('UPDATE tasks SET current_run_id=2');
  assert.equal((await inspectNativeWorktree(home, 'default', exact)).activeRunId, undefined, 'historical run is not current');
  db.exec('DELETE FROM task_runs');
  assert.equal((await inspectNativeWorktree(home, 'default', exact)).activeRunId, undefined, 'missing run is not inferred');
  db.exec(`UPDATE tasks SET status='done',current_run_id=NULL,claim_lock=NULL;
    INSERT INTO task_runs VALUES (1,'t_abcd1234','done','completed',1,NULL,'claim')`);
  const settled = async () => (await inspectNativeWorktree(home, "default", scope)).workerSettled;
  publish(process.pid, "|" + stamp);
  assert.equal(await settled(), false, "same birth is still alive");
  publish(process.pid, "|" + (BigInt(stamp) - 10000n));
  assert.equal(await settled(), true, "different birth at the live PID proves the original exited");
  publish(process.pid, "|1.5");
  assert.equal(await settled(), false, "unknown stamp cannot prove exit");
  const systemRoot = process.env.SystemRoot;
  try {
    delete process.env.SystemRoot;
    publish(process.pid, "|" + (BigInt(stamp) - 10000n));
    assert.equal(await settled(), false, "unavailable identity probe cannot prove exit");
  } finally { process.env.SystemRoot = systemRoot; }
  publish(2147483647, "|1");
  assert.equal(await settled(), true, "missing process is departed");
  publish(2147483647, "|1", { pid: process.pid, started_at: "|" + stamp });
  assert.equal(await settled(), false, "matching distinct launcher remains live");
  publish(2147483647, "|1", { pid: process.pid, started_at: "|" + (BigInt(stamp) - 10000n) });
  assert.equal(await settled(), true, "recycled distinct launcher is departed");

  await t.test("denied Windows probes require a proven later creation time for the exact ID", async t => {
    const kill = process.kill.bind(process);
    let code = "EPERM";
    t.mock.method(process, "kill", (pid, signal) => {
      if (pid === process.pid && signal === 0) throw Object.assign(new Error("denied"), { code });
      return kill(pid, signal);
    });
    const earlier = "|" + (BigInt(stamp) - 10000n);
    publish(process.pid, earlier);
    assert.equal(await settled(), true, "local creation time proves a protected ID was reused");
    publish(2147483647, "|1", { pid: process.pid, started_at: earlier });
    assert.equal(await settled(), true, "the recorded launcher also exited");
    for (const previous of [BigInt(stamp), BigInt(stamp) - 1n, BigInt(stamp) + 10000n, "1.5", "0"]) {
      publish(process.pid, "|" + previous);
      assert.equal(await settled(), false, "same, adjacent, older or malformed observations cannot prove reuse");
    }
    publish(process.pid, earlier);
    code = "EIO";
    assert.equal(await settled(), false, "an unrelated observation failure is not permission denial");
    code = "EPERM";
    try {
      delete process.env.SystemRoot;
      assert.equal(await settled(), false, "a missing observation cannot prove a denied process exited");
    } finally { process.env.SystemRoot = systemRoot; }
  });
});
