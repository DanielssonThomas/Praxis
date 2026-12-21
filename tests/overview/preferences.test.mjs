import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";

const digest = "a".repeat(64);
const a = "workspace_pref_a", b = "workspace_pref_b", request = "event_pref_a";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "praxis-overview-preferences-"));
  const path = join(dir, "state.db");
  let store = new OperationalStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const [id, name] of [[a, "a"], [b, "b"]]) {
    const root = join(dir, name); mkdirSync(root);
    const input = { name, root, kind: "personal", mode: "existing" };
    store.workspaces.register(store.workspaces.beginPreparation(input), { ...input, schemaVersion: 1, id,
      onboarding: { discovery: "waiting", managerInit: "waiting" } });
  }
  store.managerDelegations.insert({ requestId: request, taskId: "task_pref_a", workspaceId: a });
  store.managerDelegations.insert({ requestId: "event_pref_b", taskId: "task_pref_b", workspaceId: b });
  store.workspaces.select(a);
  return { path, get store() { return store; }, reopen() { store.close(); store = new OperationalStore(path); } };
}

test("preferences default, dismiss, restore and retain revisions after restart", t => {
  const f = fixture(t);
  assert.deepEqual(f.store.overviewPreferences.read(a, "event_unknown"), { revision: 0, dismissed: false });
  assert.deepEqual(f.store.overviewPreferences.read(a, request), { revision: 0, dismissed: false });
  assert.equal(f.store.overviewPreferences.change(a, request, 0, true, digest), true);
  assert.deepEqual(f.store.overviewPreferences.read(a, request), { revision: 1, dismissed: true, evidence: digest });
  f.reopen();
  assert.deepEqual(f.store.overviewPreferences.read(a, request), { revision: 1, dismissed: true, evidence: digest });
  assert.equal(f.store.overviewPreferences.change(a, request, 1, false, digest), true);
  f.reopen();
  assert.deepEqual(f.store.overviewPreferences.read(a, request), { revision: 2, dismissed: false, evidence: digest });
});

test("concurrent connections reject stale, invalid, redundant and cross-workspace writes", t => {
  const f = fixture(t), other = new OperationalStore(f.path);
  try {
  assert.equal(other.overviewPreferences.read(a, request).revision, 0);
  assert.equal(f.store.overviewPreferences.change(a, request, 0, true, digest), true);
  assert.equal(other.overviewPreferences.change(a, request, 0, true, digest), false);
  assert.equal(other.overviewPreferences.change(a, request, 1, true, digest), false);
  for (const bad of ["A".repeat(64), "a".repeat(63), "private free-form content", undefined, null])
    assert.equal(other.overviewPreferences.change(a, request, 1, false, bad), false);
  for (const bad of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, "1"])
    assert.equal(other.overviewPreferences.change(a, request, bad, false, digest), false);
  assert.equal(other.overviewPreferences.change(a, request, 1, "false", digest), false);
  assert.equal(other.overviewPreferences.change(a, "event_unknown", 0, true, digest), false);
  assert.equal(other.overviewPreferences.change(b, "event_pref_b", 0, true, digest), false);
  assert.equal(other.overviewPreferences.change(a, "event_pref_b", 0, true, digest), false);
  f.store.workspaces.select(b);
  assert.equal(other.overviewPreferences.change(a, request, 1, false, digest), false);
  assert.equal(other.overviewPreferences.change(b, "event_pref_b", 0, true, digest), true);
  assert.deepEqual(other.overviewPreferences.read(b, request), { revision: 0, dismissed: false });
  assert.deepEqual(other.overviewPreferences.read(a, request), { revision: 1, dismissed: true, evidence: digest });
  } finally { other.close(); }
});
