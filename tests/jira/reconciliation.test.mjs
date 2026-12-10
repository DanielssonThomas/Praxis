import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as mirror from "../../scripts/desktop/jira-mirror.mjs";

const board = "default";
const cloudId = "fixture-cloud";
const site = "fixture.atlassian.net";
const issueId = "10025";
const cardId = "t_12345678";
const card = { id: cardId, status: "ready", idempotency_key: "jira:" + cloudId + ":" + issueId };
const scope = { cloudId, site, issueId, board, cardId };
const initial = "2025-01-01T19:00:00.000Z";
const later = "2025-01-01T20:00:00.000Z";
const status = (name = "To Do", id = "101", category = "new") => ({
  name, id, statusCategory: { key: category },
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "praxis-reconciliation-"));
  await writeFile(join(root, "jira-mirror.json"), JSON.stringify({
    enabled: false, site, cloudId, hermesBoard: board, boards: { PAX: 2 }, defaultProject: "PAX",
  }));
  const state = {
    issue: { id: issueId, key: "PAX-7", fields: { status: status(), updated: initial } },
    calls: [],
  };
  const nativePath = join(root, "kanban.db");
  const native = new DatabaseSync(nativePath);
  native.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY, title TEXT, status TEXT, idempotency_key TEXT);
    CREATE TABLE task_runs(id TEXT PRIMARY KEY, task_id TEXT, status TEXT);
    INSERT INTO task_runs VALUES ('4', 't_12345678', 'ended')`);
  native.close();
  let expectedCards;
  const setCards = (cards) => {
    const db = new DatabaseSync(nativePath);
    try {
      db.exec("DELETE FROM tasks");
      const insert = db.prepare("INSERT INTO tasks(id, title, status, idempotency_key) VALUES (?, ?, ?, ?)");
      for (const row of cards) insert.run(row.id, row.title ?? "", row.status, row.idempotency_key ?? null);
      expectedCards = db.prepare("SELECT * FROM tasks ORDER BY id").all();
    } finally { db.close(); }
  };
  setCards([card]);
  const adapters = {
    env: { PRAXIS_KANBAN_HERMES_HOME: root },
    jira: async () => ({
      close() {},
      async call(tool, args) {
        state.calls.push(["Jira", tool]);
        if (tool === "getAccessibleAtlassianResources") return { resources: [{ cloudId, url: "https://" + (state.site ?? site) }] };
        if (tool === "getJiraIssue") {
          assert.equal(args.cloudId, cloudId);
          assert.equal(args.issueIdOrKey, issueId);
          if (!state.issue) throw Error("Fixture outage");
          await state.beforeRead?.();
          return { issue: state.issue };
        }
        throw Error("Unexpected Jira mutation");
      },
    }),
  };
  t.after(async () => {
    assert.ok(state.calls.every(([, operation]) => ["getAccessibleAtlassianResources", "getJiraIssue"].includes(operation)));
    const db = new DatabaseSync(nativePath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare("SELECT * FROM tasks ORDER BY id").all(), expectedCards);
      assert.deepEqual({ ...db.prepare("SELECT * FROM task_runs").get() }, { id: "4", task_id: cardId, status: "ended" });
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  return { root, state, adapters, setCards };
}

for (const [reason, change] of [
  ["jira_done", (s) => { s.issue.fields.status = status("Verified", "102", "done"); }],
  ["jira_on_hold", (s) => { s.issue.fields.status = status("On Hold", "103", "indeterminate"); }],
  ["ambiguous_binding", (_s, setCards) => setCards([card, { ...card, id: "t_87654321", status: "archived" }])],
  ["missing_binding", (_s, setCards) => setCards([{ id: cardId, title: "[PAX-7] Looks linked", status: "ready" }])],
  ["wrong_issue_identity", (s) => { s.issue.id = "44202"; }],
  ["jira_unavailable", (s) => { s.issue = undefined; }],
  ["jira_unmapped", (s) => { s.issue.fields.status = status("Mystery", "105"); }],
  ["jira_unverified", (s) => { delete s.issue.fields.updated; }],
  ["jira_site_unverified", (s) => { s.site = "different.atlassian.net"; }],
  ["card_not_ready", (_s, setCards) => setCards([{ ...card, status: "running" }])],
]) test("refusal at the read-only decision boundary: " + reason, async (t) => {
  const { root, state, adapters, setCards } = await fixture(t);
  change(state, setCards);
  const decision = await mirror.readJiraAdmission(root, scope, undefined, adapters);
  assert.equal(decision.reason, reason);
  assert.ok(decision.message);
  assert.equal(decision.eligibleForApproval, false);
  if (["missing_binding", "ambiguous_binding"].includes(reason)) assert.deepEqual(state.calls, []);
});

test("preview deduplicates replay and retains ambiguous and missing cards", async (t) => {
  const { root, adapters, setCards } = await fixture(t);
  const missing = { id: "t_13572468", status: "ready" };
  setCards([card, missing]);
  await writeFile(join(root, "jira-prepared-status.json"), JSON.stringify({
    enabled: false, site, cloudId, links: [{ issueId, taskId: cardId }, { issueId, taskId: cardId }],
  }));
  const first = await mirror.previewJiraReconciliation(root, adapters);
  assert.deepEqual(first.map(({ cardId, reason }) => [cardId, reason]),
    [[cardId, "eligible_for_approval"], ["t_13572468", "missing_binding"]]);
  assert.deepEqual(await mirror.previewJiraReconciliation(root, adapters), first);
  setCards([card, missing, { ...card, id: "t_87654321", status: "archived" }]);
  const ambiguous = await mirror.previewJiraReconciliation(root, adapters);
  assert.deepEqual(ambiguous.map(({ cardId, reason }) => [cardId, reason]),
    [[cardId, "ambiguous_binding"], ["t_13572468", "missing_binding"], ["t_87654321", "ambiguous_binding"]]);

});

test("an outage refuses admission and a missed hold wins after restart", async (t) => {
  const { root, state, adapters } = await fixture(t);
  const [preview] = await mirror.previewJiraReconciliation(root, adapters);
  assert.equal(preview.eligibleForApproval, true);
  assert.deepEqual(preview.receipt.scope, scope);
  const approvedScope = (await mirror.readJiraAdmission(root, scope, preview.receipt, adapters)).receipt;
  assert.deepEqual(approvedScope, preview.receipt);
  const issue = state.issue;
  state.issue = undefined;
  assert.equal((await mirror.readJiraAdmission(root, scope, approvedScope, adapters)).reason, "jira_unavailable");
  state.issue = { ...issue, fields: { status: status("On Hold", "103", "indeterminate"), updated: later } };
  assert.equal((await mirror.readJiraAdmission(root, scope, approvedScope, adapters)).reason, "jira_on_hold");
  state.issue = issue;
  assert.equal((await mirror.readJiraAdmission(root, scope, approvedScope, adapters)).reason, "jira_stale");
});

test("a changed Jira version and a conflicting version require a new verified decision", async (t) => {
  const { root, state, adapters } = await fixture(t);
  const initialDecision = await mirror.readJiraAdmission(root, scope, undefined, adapters);
  const expected = initialDecision.receipt;
  state.issue.fields.updated = later;
  assert.equal((await mirror.readJiraAdmission(root, scope, expected, adapters)).reason, "jira_changed");
  state.issue.fields.status = status("Ready", "106");
  assert.equal((await mirror.readJiraAdmission(root, scope, undefined, adapters)).reason, "jira_changed");
  state.issue.fields.status = status();
  assert.equal((await mirror.readJiraAdmission(root, scope, undefined, adapters)).reason, "jira_changed");
});

test("transition proposal needs exact verified run and Jira evidence, an explicit mapping and a fresh precondition", async (t) => {
  const { root, state, adapters } = await fixture(t);
  const { receipt } = await mirror.readJiraAdmission(root, scope, undefined, adapters);
  const native = { board, boardIdentity: receipt.boardIdentity, cardId, runId: "4", status: "running", verified: true };
  const mapping = { fromStatusId: "101", nativeStatus: "running", transitionId: "15", toStatusId: "104" };
  const plan = (current, fact = native, mappings = [mapping], seen = []) =>
    mirror.planJiraTransition(receipt, current, fact, mappings, seen);
  const proposal = plan(receipt);
  assert.deepEqual({ ...proposal, id: undefined }, {
    id: undefined, scope, expected: { statusId: "101", updatedAt: initial },
    transitionId: "15", toStatusId: "104", runId: "4", nativeStatus: "running",
  });
  assert.equal(plan(receipt, { ...native, verified: false }), undefined);
  assert.equal(plan(receipt, { ...native, status: "done" }), undefined);
  assert.equal(plan(receipt, { ...native, cardId: "t_87654321" }), undefined);
  assert.equal(plan(receipt, { ...native, boardIdentity: "another-board" }), undefined);
  assert.equal(plan(receipt, native, []), undefined);
  assert.equal(plan(receipt, native, [mapping, { ...mapping, transitionId: "16" }]), undefined);
  assert.equal(plan(receipt, native, [mapping], [proposal.id]), undefined);
  state.issue.fields.updated = later;
  const { receipt: newer } = await mirror.readJiraAdmission(root, scope, undefined, adapters);
  assert.equal(plan(newer), undefined);
});

test("the CLI includes conflicting prepared and mirror receipts and retains both", async (t) => {
  const { root, adapters, setCards } = await fixture(t);
  const oldCard = "t_13572468";
  setCards([{ ...card, idempotency_key: null }, { id: oldCard, status: "archived" }]);
  await writeFile(join(root, "jira-prepared-status.json"), JSON.stringify({
    enabled: false, site, cloudId, links: [{ issueId, taskId: cardId }],
  }));
  const mirrorPath = join(root, "jira-mirror.sqlite");
  const db = new DatabaseSync(mirrorPath);
  db.exec("CREATE TABLE sync (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const partition = createHash("sha256").update(JSON.stringify([cloudId, root, board])).digest("hex");
  db.prepare("INSERT INTO sync VALUES (?, ?)").run(partition + ":linked:" + oldCard, JSON.stringify(issueId));
  db.close();
  const command = fileURLToPath(new URL("../../scripts/desktop/jira-mirror.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [command, "--preview", root], {
    encoding: "utf8", env: { ...process.env, ...adapters.env, PRAXIS_KANBAN_BOARD: board },
  });
  const result = JSON.parse(output);
  assert.deepEqual(result.map(({ cardId, reason, competingCards }) => [cardId, reason, competingCards]), [
    [cardId, "ambiguous_binding", [cardId, oldCard]], [oldCard, "ambiguous_binding", [cardId, oldCard]],
  ]);
  const reopened = new DatabaseSync(mirrorPath, { readOnly: true });
  try { assert.equal(reopened.prepare("SELECT count(*) AS count FROM sync").get().count, 1); }
  finally { reopened.close(); }
});

test("admission checks again for competing native bindings after reading Jira", async (t) => {
  const { root, state, adapters, setCards } = await fixture(t);
  state.beforeRead = () => setCards([card, { ...card, id: "t_87654321" }]);
  assert.equal((await mirror.readJiraAdmission(root, scope, undefined, adapters)).reason, "ambiguous_binding");
});

test("replayed prepared configuration cannot hide the accepted replacement card", async (t) => {
  const { root, state, adapters, setCards } = await fixture(t);
  const replacement = "t_13572468";
  setCards([{ ...card, idempotency_key: null }, { id: replacement, status: "running" }]);
  await writeFile(join(root, "jira-prepared-status.json"), JSON.stringify({
    enabled: false, site, cloudId, links: [{ issueId, taskId: cardId }],
  }));
  const db = new DatabaseSync(join(root, "jira-mirror.sqlite"));
  try {
    db.exec("CREATE TABLE sync (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const partition = createHash("sha256").update(JSON.stringify([cloudId, root, board])).digest("hex");
    const insert = db.prepare("INSERT INTO sync VALUES (?, ?)");
    insert.run(partition + ":prepared-native:" + cardId, JSON.stringify(issueId));
    insert.run(partition + ":prepared-native:" + replacement, JSON.stringify(issueId));
    insert.run(partition + ":prepared-status:" + issueId, JSON.stringify({ taskId: replacement, replacesTaskId: cardId }));
  } finally { db.close(); }
  const rejected = await mirror.readJiraAdmission(root, scope, undefined, adapters);
  assert.equal(rejected.reason, "ambiguous_binding");
  assert.deepEqual(rejected.competingCards, [cardId, replacement]);
  assert.deepEqual(state.calls, []);
  await writeFile(join(root, "jira-prepared-status.json"), JSON.stringify({
    enabled: false, site, cloudId, links: [{ issueId, taskId: replacement, replacesTaskId: cardId }],
  }));
  const result = await mirror.previewJiraReconciliation(root, adapters);
  assert.deepEqual(result.map(({ cardId, reason }) => [cardId, reason]),
    [[cardId, "historical_binding"], [replacement, "card_not_ready"]]);
});

test("confirmed Jira intake competes with the legacy mirror and works on its own", async (t) => {
  const { root, state, adapters, setCards } = await fixture(t);
  const intakeCard = "t_13572468";
  const intakeKey = "intake_12345678-4321-4321-4321-123456789abc";
  const intake = { id: intakeCard, status: "ready", idempotency_key: intakeKey };
  setCards([card, intake]);
  const db = new DatabaseSync(join(root, "operations.sqlite"));
  try {
    db.exec("CREATE TABLE ticket_intakes(id TEXT PRIMARY KEY, board TEXT, source TEXT, native_id TEXT, confirmed INTEGER)");
    const boardIdentity = createHash("sha256").update(JSON.stringify([root, board])).digest("hex");
    db.prepare("INSERT INTO ticket_intakes VALUES (?, ?, ?, ?, 1)").run(
      intakeKey, boardIdentity, JSON.stringify({ provider: "jira", site, issueId }), intakeCard,
    );
  } finally { db.close(); }
  const result = await mirror.previewJiraReconciliation(root, adapters);
  assert.deepEqual(result.map(({ cardId, reason }) => [cardId, reason]),
    [[cardId, "ambiguous_binding"], [intakeCard, "ambiguous_binding"]]);
  assert.deepEqual(state.calls, []);
  setCards([intake]);
  const verified = await mirror.readJiraAdmission(root, { ...scope, cardId: intakeCard }, undefined, adapters);
  assert.equal(verified.reason, "eligible_for_approval");
  assert.equal(verified.receipt.scope.issueId, issueId);
});

test("held Jira admission requires the exact confirmed scope and rechecks it before reuse", async (t) => {
  const { root, state, adapters, setCards } = await fixture(t);
  const heldCard = "t_13572468";
  const key = "intake_12345678-4321-4321-4321-123456789abc";
  const held = { id: heldCard, status: "blocked", idempotency_key: key };
  const boardIdentity = createHash("sha256").update(JSON.stringify([root, board])).digest("hex");
  const workspaceId = "workspace_held_fixture";
  const sourceRevision = "a".repeat(64);
  const binding = { boardIdentity, site, issueId, cardId: heldCard, intakeKey: key, sourceRevision, workspaceId };
  const original = { workspaceId, revision: sourceRevision, source: { provider: "jira", site, issueKey: "PAX-7" } };
  const db = new DatabaseSync(join(root, "operations.sqlite"));
  try {
    db.exec("CREATE TABLE ticket_intakes(id TEXT PRIMARY KEY, workspace TEXT, board TEXT, source TEXT, payload TEXT, native_id TEXT, confirmed INTEGER)");
    db.prepare("INSERT INTO ticket_intakes VALUES (?, ?, ?, ?, ?, ?, 1)").run(
      key, workspaceId, boardIdentity, JSON.stringify({ provider: "jira", site, issueId }),
      JSON.stringify(original), heldCard,
    );
  } finally { db.close(); }
  const native = new DatabaseSync(join(root, "kanban.db"));
  try {
    for (const column of ["assignee TEXT", "claim_lock TEXT", "claim_expires TEXT", "worker_pid INTEGER",
      "current_run_id INTEGER", "started_at TEXT"]) native.exec("ALTER TABLE tasks ADD COLUMN " + column);
  } finally { native.close(); }
  setCards([held]);
  const first = await mirror.readHeldJiraAdmission(root, binding, undefined, adapters);
  assert.equal(first.reason, "eligible_for_approval");
  assert.deepEqual(first.receipt.held, { intakeKey: key, sourceRevision, workspaceId });
  assert.equal((await mirror.readJiraAdmission(root, { ...scope, cardId: heldCard }, undefined, adapters)).reason, "card_not_ready");
  assert.equal((await mirror.readHeldJiraAdmission(root, { ...binding, sourceRevision: "b".repeat(64) },
    first.receipt, adapters)).eligibleForApproval, false);
  setCards([held, card]);
  assert.equal((await mirror.readHeldJiraAdmission(root, binding, first.receipt, adapters)).reason, "ambiguous_binding");
  setCards([held]);
  state.issue.fields.updated = later;
  assert.equal((await mirror.readHeldJiraAdmission(root, binding, first.receipt, adapters)).reason, "jira_changed");
  state.issue.fields.updated = initial;
  assert.equal((await mirror.readHeldJiraAdmission(root, binding, first.receipt, adapters)).reason, "jira_stale");
});

test("a newer Jira hold advances the cursor even if the native binding changes during that read", async (t) => {
  const { root, state, adapters, setCards } = await fixture(t);
  const prior = state.issue;
  const { receipt } = await mirror.readJiraAdmission(root, scope, undefined, adapters);
  state.issue = { ...prior, fields: { status: status("On Hold", "103", "indeterminate"), updated: later } };
  state.beforeRead = () => setCards([card, { ...card, id: "t_87654321" }]);
  assert.equal((await mirror.readJiraAdmission(root, scope, receipt, adapters)).reason, "ambiguous_binding");
  state.beforeRead = undefined;
  state.issue = prior;
  setCards([card]);
  assert.equal((await mirror.readJiraAdmission(root, scope, receipt, adapters)).reason, "jira_stale");
});

test("prepared configuration churn refuses admission without losing a verified newer hold", async (t) => {
  const { root, state, adapters } = await fixture(t);
  const linksPath = join(root, "jira-prepared-status.json");
  const links = JSON.stringify({ enabled: false, site, cloudId, links: [{ issueId, taskId: cardId }] });
  await writeFile(linksPath, links);
  const prior = state.issue;
  const { receipt } = await mirror.readJiraAdmission(root, scope, undefined, adapters);
  state.issue = { ...prior, fields: { status: status("On Hold", "103", "indeterminate"), updated: later } };
  state.beforeRead = () => writeFile(linksPath, links + "\n");
  assert.equal((await mirror.readJiraAdmission(root, scope, receipt, adapters)).reason, "reconciliation_unavailable");
  state.beforeRead = undefined;
  state.issue = prior;
  assert.equal((await mirror.readJiraAdmission(root, scope, receipt, adapters)).reason, "jira_stale");
});

test("managed preview refuses certainty when an explicit operational authority points elsewhere", async (t) => {
  const { root, state, adapters } = await fixture(t);
  adapters.env.PRAXIS_KANBAN_DATABASE = join(root, "other-operations.sqlite");
  assert.equal((await mirror.readJiraAdmission(root, scope, undefined, adapters)).reason, "reconciliation_unavailable");
  assert.deepEqual(state.calls, []);
});
