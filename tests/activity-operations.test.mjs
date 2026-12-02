import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";

const legacyTask = { schemaVersion: 1, id: "task_build", title: "Background build" };
const worker = { schemaVersion: 1, id: "session_build", taskId: legacyTask.id };
const base = { schemaVersion: 1, operationId: "operation_build", workspaceId: "workspace_build",
  taskId: legacyTask.id, sessionId: worker.id, stage: "background_work", occurredAt: "2026-09-11T12:00:00Z" };
const states = [
  [1, "start", "queued", "wait"], [1, "progress", "running", "wait"], [1, "warning", "running", "inspect"],
  [1, "decision", "running", "wait"], [1, "failure", "blocked", "retry"],
  [2, "recovery", "queued", "wait"], [2, "success", "completed", "none"],
];
const impacts = { warning: "work_delayed", failure: "work_blocked", recovery: "work_resumed", success: "result_available" };
const entries = states.map(([attempt, kind, changedState, nextAction]) => ({ ...base, attempt, kind, changedState,
  nextAction, impact: impacts[kind] ?? "informational" }));

test("legacy records survive migration; replay preserves failed and recovered work across restart", t => {
  const dir = mkdtempSync(join(tmpdir(), "praxis-activity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE operational_records(sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL, parent_id TEXT REFERENCES operational_records(id), subject_id TEXT) STRICT; PRAGMA user_version=1`);
  db.prepare("INSERT INTO operational_records(id,payload) VALUES(?,?)").run(legacyTask.id, JSON.stringify(legacyTask));
  db.close();
  let store = new OperationalStore(path);
  try {
    assert.deepEqual(store.getTask(legacyTask.id), legacyTask);
    store.recordSession(worker);
    const request = { name: "Fixture", root: dir, kind: "work", mode: "existing" };
    store.workspaces.register(store.workspaces.beginPreparation(request), { ...request, schemaVersion: 1,
      id: base.workspaceId, onboarding: { discovery: "ready", managerInit: "ready" } });
    const append = entry => store.activityOperations.append(entry);
    assert.throws(() => append({ ...entries[0], workspaceId: "workspace_missing" }));
    assert.throws(() => append({ ...entries[0], taskId: "task_wrong" }));
    for (const entry of entries.slice(0, 4)) append(entry);
    for (const kind of [undefined, "ok"]) assert.throws(() => append({ ...entries[4], kind }));
    append({ ...entries[4], details: { reason: "unavailable", stderr: "PRIVATE-FIXTURE-ONLY" } });
    store.close(); store = new OperationalStore(path);
    assert.throws(() => append(entries[6])); // no recovery yet
    append(entries[5]);
    assert.throws(() => append({ ...entries[6], attempt: 1 })); // stale writer
    append(entries[6]);
    store.close(); store = new OperationalStore(path);
    const page = after => store.activityOperations.replay({ workspaceId: base.workspaceId, after, limit: 3 });
    const a = page(0), b = page(a.at(-1).sequence), c = page(b.at(-1).sequence);
    assert.deepEqual([a.length, b.length, c.length], [3, 3, 1]);
    const replay = [...a, ...b, ...c];
    assert.deepEqual(replay.map(({ sequence, ...record }) => record), entries.map((entry, i) =>
      i === 4 ? { ...entry, details: { reason: "unavailable" } } : entry));
    assert.deepEqual(store.getSession(worker.id), worker);
    assert.deepEqual(store.activityOperations.replay({ workspaceId: "workspace_other" }), []);
    assert.deepEqual(store.activityOperations.replay({ workspaceId: base.workspaceId, operationId: "operation_other" }), []);
    assert.throws(() => store.activityOperations.replay({ workspaceId: base.workspaceId, limit: 101 }));
    assert.equal(readFileSync(path).includes(Buffer.from("PRIVATE-FIXTURE-ONLY")), false);
    t.diagnostic(JSON.stringify(replay));
  } finally { store.close(); }
});
