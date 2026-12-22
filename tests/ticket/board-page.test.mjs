import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HermesKanban } from "@praxis/kanban";
import { kanbanRoutesFromEnv } from "@praxis/kanban/http";
import { OperationalStore } from "@praxis/state";
import { readTicketEstimate } from "../../packages/shell/dist/ticket-forecast-queue.js";

async function boardFixture(t, size = 24, managed = false) {
  const home = mkdtempSync(join(tmpdir(), "praxis-board-read-"));
  const database = join(home, "state.db");
  const file = join(home, "test-authority.json");
  const store = new OperationalStore(database);
  const workspaceId = "workspace_selected";
  for (const id of ["workspace_other", workspaceId]) {
    const root = join(home, id);
    mkdirSync(root);
    const workspace = { name: id, root, kind: "personal", mode: "existing" };
    store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, id,
      schemaVersion: 1, onboarding: { discovery: "ready", managerInit: "skipped" } });
  }
  store.workspaces.registerRepositories(workspaceId, [{ path: home, label: "Example", alias: "Example",
    repositoryAnchor: null, checkoutAnchor: null, checkoutRootAnchor: "fixture", remoteKey: null }]);
  store.managerDelegations.selectProfile(workspaceId, { name: "worker", provider: "fixture", model: "fixture",
    identity: "a".repeat(64) });
  const reader = new HermesKanban({ home, executable: "unused" });
  const cards = Array.from({ length: size }, (_, i) => {
    const nativeId = "t_" + i.toString(16).padStart(8, "0");
    const task = { id: "task_" + i, schemaVersion: 1, title: "Test card " + i };
    if (managed) {
      const sessionId = "session_" + i, requestId = "event_" + i;
      const source = { workspaceId, repositoryId: "repository_fixture" };
      store.managerDelegations.insert({ requestId, ...source, taskId: task.id, sessionId, profile: { model: "fixture" } });
      assert.ok(store.workerWorktrees.reserve({ requestId, source, taskId: task.id, sessionId, path: join(home, nativeId),
        id: "worker_" + i, board: reader.worktreeBoard, native: { taskId: nativeId } }));
    } else {
      const intake = store.ticketIntake.reserve(reader.intakeBoard, { workspaceId,
        requestId: nativeId, title: task.title, requirements: "Example" });
      assert.ok(store.ticketIntake.bind(intake.id, nativeId, true));
    }
    return { task, status: "done", nativeId, assignee: null };
  });
  const token = "local-test-operator".repeat(3);
  const digest = createHash("sha256").update(token).digest("hex");
  const authorize = (tokenDigest = "d".repeat(64)) => writeFileSync(file, JSON.stringify({
    schemaVersion: 1, database, grants: [{ principalId: "principal_user", tokenDigest, taskIds: [], sessions: [], actionKinds: [] }],
  }));
  authorize();
  const stats = { actuals: 0, estimates: 0, executions: 0, generation: 1, worktreeLists: 0 };
  const registry = store.workerWorktrees.constructor.prototype;
  const list = registry.list;
  t.mock.method(registry, "list", function () { stats.worktreeLists++; return list.call(this); });
  t.mock.method(HermesKanban.prototype, "list", async () => {
    await stats.pause?.();
    return structuredClone(cards);
  });
  const actuals = store.completionActuals.constructor.prototype;
  const history = actuals.history;
  t.mock.method(actuals, "history", function (...args) { stats.actuals++; return history.apply(this, args); });
  const previous = process.env;
  let routes;
  try {
    process.env = { ...previous, PRAXIS_KANBAN_HERMES_HOME: home, PRAXIS_KANBAN_DATABASE: database,
      PRAXIS_KANBAN_BOARD: "default", PRAXIS_KANBAN_HERMES_BIN: "unused", PRAXIS_MCP_CONFIG_FILE: file, PRAXIS_OPERATOR_TOKEN_DIGEST: digest };
    routes = await kanbanRoutesFromEnv(async () => {
      const project = readTicketEstimate();
      return (...args) => { stats.estimates++; stats.beforeEstimate?.(); return project(...args); };
    }, async (selected, tasks, page) => {
      stats.page = page;
      assert.equal(selected, workspaceId);
      stats.executions++;
      await stats.beforeExecution?.(page);
      return { tasks, views: new Map(tasks.map(c => [c.nativeId, { generation: stats.generation }])) };
    });
  } finally { process.env = previous; }
  const server = createServer(async (req, res) => {
    if (!await routes.serve(req, res)) res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    routes.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const read = async (suffix = "") => {
    const res = await fetch(origin + "/api/kanban" + suffix, { headers: { origin, authorization: "Bearer " + token } });
    return { status: res.status, data: await res.json().catch(() => undefined) };
  };
  return { read, stats, cards, intakeBoard: reader.intakeBoard, worktreeBoard: reader.worktreeBoard, revoke: () => authorize(digest), store, workspaceId };
}

test("operator board counts use the selected board without calculating or exposing unrelated forecasts", async t => {
  const { read, stats, cards, workspaceId, revoke } = await boardFixture(t, 204);
  const summary = () => read("?counts=1");
  cards[203].status = "running";
  const first = await summary();
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { selectedWorkspaceId: workspaceId, counts: { done: 203, running: 1 } });
  cards[0].status = "blocked";
  assert.deepEqual((await summary()).data.counts, { done: 202, running: 1, blocked: 1 });
  assert.equal(stats.estimates, 0);
  assert.equal(stats.actuals, 0);
  assert.equal((await read("?counts=1&offset=0&limit=1")).status, 400);
  stats.pause = () => { throw Error("unavailable"); };
  assert.equal((await summary()).status, 503);
  stats.pause = revoke;
  assert.equal((await summary()).status, 403);
});

test("only the requested page is eligible for execution enrichment and late replies recheck the workspace", async t => {
  const { read, stats, store } = await boardFixture(t);
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  stats.beforeExecution = async page => {
    if (page?.offset === 7) { started.resolve(); await gate.promise; }
  };
  const page = await read("?offset=1&limit=2");
  assert.equal(page.status, 200);
  assert.deepEqual(stats.page, { offset: 1, limit: 2 });
  const slow = read("?offset=7&limit=2");
  await started.promise;
  try {
    assert.equal((await read("?offset=2&limit=2")).status, 200);
    store.workspaces.select("workspace_other");
  } finally { gate.resolve(); }
  assert.equal((await slow).status, 403);
});

test("Kanban limits concurrent page calculations and refreshes the next observation", async t => {
  const { read, stats, cards } = await boardFixture(t);
  const requests = [read("?offset=5&limit=3"), read("?offset=5&limit=3"), read("?offset=12&limit=3")];
  const pages = await Promise.all(requests);
  assert.deepEqual(pages.map(r => r.status), [200, 200, 200]);
  assert.ok(stats.estimates <= 9);
  assert.ok(stats.actuals <= 3 * (cards.length + 3));
  assert.deepEqual(pages[0].data.tasks.items.map(t => t.nativeId), cards.slice(5, 8).map(c => c.nativeId));
  assert.equal(pages[2].data.tasks.next, 15);
  assert.equal(pages[2].data.tasks.total, cards.length);
  pages[0].data.tasks.items[0].execution.generation = 99;
  assert.equal(pages[1].data.tasks.items[0].execution.generation, 1);
  stats.generation++;
  cards[5].task.title = "Updated after dispatch";
  const fresh = await read("?offset=5&limit=3");
  assert.equal(fresh.data.tasks.items[0].execution.generation, 2);
  assert.equal(fresh.data.tasks.items[0].task.title, cards[5].task.title);
  assert.equal((await read("?offset=100&limit=3")).data.tasks.next, null);
  assert.equal((await read("?offset=0&limit=51")).status, 400);
});

test("a failed Kanban page clears its pending read and never reuses a previous success", async t => {
  const { read, stats, cards } = await boardFixture(t, 3);
  const page = "?offset=0&limit=1";
  assert.equal((await read(page)).status, 200);
  stats.pause = () => { throw Error("synthetic private detail"); };
  const failed = await read(page);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(JSON.stringify(failed.data), /private detail|Test card/);
  stats.pause = undefined;
  cards[0].status = "blocked";
  const fresh = await read(page);
  assert.equal(fresh.data.tasks.items[0].status, "blocked");
  assert.equal(stats.executions, 2);
});

test("Kanban reads the managed worker registry once for a fresh board", async t => {
  const { read, stats, cards } = await boardFixture(t, 12, true);
  const response = await read();
  assert.equal(response.status, 200);
  assert.equal(response.data.tasks.length, cards.length);
  assert.ok(response.data.tasks.every(card => JSON.stringify(card.estimate).includes("Prepared Hermes delegation")));
  assert.ok(stats.worktreeLists <= 1, "worktree scans: " + stats.worktreeLists);
});

for (const index of [0, 2]) test("Kanban withholds a page after ownership changes for " +
    (index === 0 ? "a visible card" : "a comparison outside the page"), async t => {
  const { read, stats, cards, store, worktreeBoard } = await boardFixture(t, 3);
  stats.beforeEstimate = () => {
    stats.beforeEstimate = undefined;
    const nativeId = cards[index].nativeId;
    assert.ok(store.workerWorktrees.reserve({ requestId: "event_conflict", taskId: "task_new", sessionId: "session_new",
      id: "worker_new", path: "other", source: { workspaceId: "workspace_other" },
      board: worktreeBoard, native: { taskId: nativeId } }));
  };
  const page = await read("?offset=0&limit=1");
  assert.equal(page.status, 403);
  assert.ok(!page.data.tasks);
  const next = await read("?offset=0&limit=1");
  assert.equal(next.status, 200);
  assert.equal(Boolean(next.data.tasks.items[0].estimate), index !== 0);
});

test("Kanban ownership is limited to this selection, board and requested card IDs", async t => {
  const { cards, store, workspaceId, intakeBoard } = await boardFixture(t, 3);
  const keys = [cards[0].nativeId, cards[1].nativeId, "t_1122aabb"];
  const scopes = (board, workspace) => store.ticketIntake.forecastScopes(board, "worktrees", keys, workspace);
  assert.deepEqual([...scopes(intakeBoard, workspaceId).values()], ["selected", "selected", "unbound"]);
  assert.deepEqual([...scopes(intakeBoard, "workspace_other").values()], ["outside", "outside", "unbound"]);
  assert.deepEqual([...scopes("other", workspaceId).values()], ["unbound", "unbound", "unbound"]);
  assert.equal(scopes(intakeBoard, workspaceId).has(cards[2].nativeId), false);
});

test("full Kanban projections read each completed candidate at most once per board observation", async t => {
  const { read, stats, cards } = await boardFixture(t, 32);
  const page = await read();
  assert.equal(page.status, 200);
  assert.equal(page.data.tasks.length, cards.length);
  assert.equal(stats.estimates, cards.length);
  assert.ok(stats.actuals <= 2 * cards.length, "completion lookups: " + stats.actuals);
});

for (const grant of [false, true]) test("Kanban fences a change during execution lookup: " +
    (grant ? "operator authority" : "workspace switch and return"), async t => {
  const { read, stats, store, workspaceId, revoke } = await boardFixture(t, 2);
  stats.beforeExecution = () => {
    if (grant) return revoke();
    store.workspaces.select("workspace_other");
    store.workspaces.select(workspaceId);
  };
  const page = await read();
  assert.equal(page.status, 403);
  assert.ok(!page.data.tasks);
  assert.equal(stats.estimates, 0);
});
