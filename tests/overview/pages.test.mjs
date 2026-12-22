import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";
import { OverviewService } from "../../packages/shell/dist/overview-server.js";
import { preparedView } from "../../packages/shell/dist/worker/overview.js";
import { startShell, stopProcess } from "../runtime/hermes/fixture.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");

test("prepared workers need exact dispatch or settlement evidence to leave Needs attention", () => {
  const record = { dispatch: "queued", preparation: "ready", retention: "active", native: { taskId: "card" } };
  const classify = (live, change = {}, control = {}) => preparedView({ ...record, ...change },
    live && { taskId: "card", ...live }, { retired: false, stopped: false, stopPending: false, ...control });
  const running = { status: "running", activeRunId: "11" };
  assert.equal(classify(running).view, "active");
  assert.equal(classify({ status: "ready" }).view, "active");
  const attention = [
    classify(null), classify({ ...running, taskId: "other" }), classify({ status: "running" }),
    classify(running, { dispatch: "uncertain" }), classify(running, { retention: "unverified" }),
    classify(running, { preparation: "interrupted" }), classify(running, {}, { stopPending: true }),
    classify({ status: "ready", activeRunId: "11" }), classify({ status: "todo" }),
    classify({ status: "triage" }), classify({ status: "blocked", summary: "PRIVATE" }),
    classify({ status: "done", outcome: "failed" }), classify({ status: "review" }),
    classify({ status: "done", outcome: "completed", workerSettled: false }),
    classify({ status: "done", workerSettled: true }, { result: { status: "review_required" } }),
  ];
  for (const { view, reason } of attention) {
    assert.equal(view, "attention");
    assert.ok(reason && !reason.includes("PRIVATE"));
  }
  for (const status of ["done", "archived"]) {
    const card = { status, outcome: "completed", workerSettled: false };
    const pending = classify(card, { result: { status: "complete" } });
    assert.equal(pending.view, "attention");
    assert.match(pending.reason, /closed the card.*worker may still be running/i);
    assert.match(classify({ ...card, workerSettled: true }).reason, /awaiting verification/i);
    assert.match(classify(card, { retention: "unverified" }).reason, /unverified/i);
  }
  assert.equal(classify({ status: "blocked" }, {}, { stopped: true }).view, "history");
  assert.equal(classify(null, { retention: "removed" }, { retired: true }).view, "history");
  assert.equal(classify({ status: "done" }, {}, { retired: true }).view, "history");
});

function grant(assignments = []) {
  return {
    principalId: "principal_paging_fixture",
    tokenDigest: digest("paging-fixture-principal"),
    taskIds: assignments.map(({ taskId }) => taskId),
    sessions: assignments.map((assignment) => ({ sessionId: assignment.sessionId, assignment, canReport: false })),
    actionKinds: [],
  };
}

function prepare(t, beforeInspect, loadCodex, controlMode = () => "read_only", loadWorktrees) {
  const store = new OperationalStore(":memory:");
  t.after(() => store.close());
  const assignments = Array.from({ length: 11 }, (_, index) => {
    const id = String(index + 1);
    const task = { schemaVersion: 1, id: "task_page_" + id, title: "Paging fixture " + id };
    const session = { schemaVersion: 1, id: "session_page_" + id, taskId: task.id };
    store.recordTask(task);
    store.recordSession(session);
    return { schemaVersion: 1, sessionId: session.id, taskId: task.id, runId: "run_page_" + id };
  });
  let registered = assignments;
  const calls = [];
  const overview = new OverviewService({
    store,
    loadCodex, loadWorktrees,
    loadGrants: async () => [grant(registered)],
    controls: { view: (binding) => ({ mode: controlMode(binding) }) },
    runtime: {
      async inspectLiveAssignment(assignment, previous) {
        const { taskId, sessionId, runId } = assignment;
        calls.push({ runId, previous });
        const status = (await beforeInspect?.(runId)) ?? "running";
        const seq = (previous?.seq ?? -1) + 1;
        const output = { availability: "available", text: runId + ":" + seq, truncated: false };
        return {
          snapshot: { taskId, sessionId, status, output },
          usage: { id: "usage_" + runId, sessionId, metering: "unknown", reason: "Fixture usage unavailable." },
          cursor: { runId, seq, output, truncated: false },
        };
      },
    },
  });
  return { overview, assignments, calls, store, register: (next) => { registered = next; } };
}

const sessionIds = (projection) => projection.panes.map(({ session }) => session.id);

test("an exact lookup returns a retired worktree receipt without restoring it to the workload", async t => {
  const rows = [];
  const { overview, assignments, register, calls } = prepare(t, undefined, undefined, undefined, async () => rows);
  register([]);
  for (const [i, { taskId, sessionId }] of assignments.entries()) {
    const retired = i !== 0;
    rows.push({ taskId, sessionId, retired,
      snapshot: { schemaVersion: 1, taskId, sessionId, status: retired ? "completed" : "queued",
        output: { availability: "unavailable", reason: "fixture" } },
      overview: { view: retired ? "history" : "active", reason: "fixture" },
      worktree: retired ? { verification: { runId: String(i), status: "complete" },
        projectReadiness: { application: { status: "passed", cleanup: "closed" } } } : {} });
  }
  const exact = taskId => overview.list(1, undefined, taskId);
  assert.deepEqual(sessionIds(await overview.list()), [rows[0].sessionId]);
  assert.deepEqual(sessionIds(await exact(rows[0].taskId)), [rows[0].sessionId]);
  const last = rows.at(-1);
  const completed = await exact(last.taskId);
  assert.deepEqual(sessionIds(completed), [last.sessionId]);
  assert.deepEqual(completed.page, { number: 1, count: 1 });
  assert.equal(completed.sources.worktrees, "available");
  assert.deepEqual(completed.panes[0].worktree, last.worktree);
  const snapshot = last.snapshot;
  for (const mismatch of [{ taskId: rows[0].taskId }, { sessionId: rows[0].sessionId }]) {
    last.snapshot = { ...snapshot, ...mismatch };
    assert.deepEqual(sessionIds(await exact(last.taskId)), [], "reject evidence for another task or session");
  }
  last.snapshot = snapshot;
  assert.deepEqual(sessionIds(await exact("task_missing")), []);
  assert.deepEqual(sessionIds(await overview.list()), [rows[0].sessionId]);
  assert.deepEqual(calls, [], "the lookup does not inspect unrelated sessions");
});

test("Overview selects a task before paging and keeps unrelated runtime cursors", async t => {
  const { overview, calls, assignments, register } = prepare(t);
  const target = id => overview.list(1, undefined, "task_page_" + id);
  const [last, first] = await Promise.all([target(11), target(1)]);
  assert.deepEqual(sessionIds(last), ["session_page_11"]);
  assert.deepEqual(sessionIds(first), ["session_page_1"]);
  assert.deepEqual(last.page, { number: 1, count: 1 });
  assert.deepEqual(calls.splice(0).map(c => c.runId).sort(), ["run_page_1", "run_page_11"]);
  assert.deepEqual(sessionIds(await target(99)), []);
  assert.equal((await target(11)).sources.worktrees, "unconfigured");
  assert.equal(calls.splice(0)[0].previous.seq, 0);
  register(assignments.slice(0, 10));
  assert.deepEqual(sessionIds(await target(11)), []);
  register(assignments);
  await target(11);
  assert.deepEqual(calls, [{ runId: "run_page_11", previous: undefined }]);
});

test("manual controls expose the exact Needs attention page without another session output", async t => {
  const { overview, assignments, register } = prepare(t, () => "running", undefined, () => "manual");
  const view = await overview.list(1, "active");
  assert.deepEqual(view.panes, []);
  assert.equal(view.counts.attention, 11);
  assert.deepEqual(view.manual, assignments.map(({ sessionId }, index) => ({ sessionId, page: index < 10 ? 1 : 2 })));
  assert.deepEqual(sessionIds(await overview.list(2, "attention")), [assignments[10].sessionId]);
  register(assignments.slice(1));
  assert.equal((await overview.list(1, "history")).manual.at(-1).page, 1);
});

test("Overview view filters before paging and reports all view counts", async (t) => {
  const { overview, assignments } = prepare(t, runId =>
    runId === "run_page_1" ? "failed" : "running");
  const active = await overview.list(2, "active");
  assert.deepEqual(active.page, { number: 1, count: 1 });
  assert.deepEqual(sessionIds(active), assignments.slice(1).map(({ sessionId }) => sessionId));
  assert.deepEqual(active.counts, { active: 10, attention: 1, history: 0 });
  const attention = await overview.list(1, "attention");
  assert.deepEqual(sessionIds(attention), [assignments[0].sessionId]);
  assert.ok(attention.panes[0].reason);
});

test("view counts and history include source observations without changing the default", async (t) => {
  const task = { schemaVersion: 1, id: "task_view_codex", title: "Codex" };
  const session = { schemaVersion: 1, id: "session_view_codex", taskId: task.id };
  const assignment = { schemaVersion: 1, taskId: task.id, sessionId: session.id, runtime: "codex", runId: "worker_view_codex" };
  const snapshot = { schemaVersion: 1, taskId: task.id, sessionId: session.id, status: "completed",
    output: { availability: "available", text: "done", truncated: false } };
  const usage = { schemaVersion: 1, id: "usage_worker_view_codex", sessionId: session.id, metering: "unknown", reason: "fixture" };
  const { overview, register, store } = prepare(t, undefined, async () => [{ assignment, observation: { snapshot, usage } }]);
  register([]); store.recordTask(task); store.recordSession(session);
  const history = await overview.list(50, "history");
  assert.deepEqual(history.counts, { active: 0, attention: 0, history: 1 });
  assert.deepEqual(history.page, { number: 1, count: 1 });
  assert.deepEqual(sessionIds(history), [session.id]);
  assert.deepEqual((await overview.list(1, "active")).panes, []);
  const original = await overview.list();
  assert.equal(original.counts, undefined);
  assert.deepEqual(original.panes, []);
});

test("view pagination spans multiple pages and idle views clamp", async (t) => {
  const { overview, assignments, register } = prepare(t);
  const second = await overview.list(2, "active");
  assert.deepEqual(second.page, { number: 2, count: 2 });
  assert.deepEqual(sessionIds(second), [assignments[10].sessionId]);
  assert.deepEqual(second.counts, { active: 11, attention: 0, history: 0 });
  register([]);
  const idle = await overview.list(9, "attention");
  assert.deepEqual(idle.page, { number: 1, count: 1 });
  assert.deepEqual(idle.counts, { active: 0, attention: 0, history: 0 });
  assert.deepEqual(idle.panes, []);
});

test("view classification keeps unavailable and unresolved control in attention", async (t) => {
  const { overview, assignments, register } = prepare(t, runId => {
    if (runId === "run_page_1") throw new Error("offline");
    return "running";
  }, undefined, binding => binding.assignment.runId === "run_page_2" ? "automated_write" : "read_only");
  register(assignments.slice(0, 3));
  const attention = await overview.list(1, "attention");
  assert.deepEqual(sessionIds(attention), assignments.slice(0, 2).map(({ sessionId }) => sessionId));
  assert.deepEqual(attention.counts, { active: 1, attention: 2, history: 0 });
  assert.ok(attention.panes.every(pane => pane.reason));
});

test("view counts include worktree projections and honor workspace selection before pagination", async (t) => {
  const rows = [];
  let switchDuringRead = false;
  const { overview, assignments, register, store } = prepare(t, () => {
    if (switchDuringRead) store.workspaces.select("workspace_view_b");
  }, undefined, undefined, async () => rows);
  register([assignments[0]]);
  const root = await mkdtemp(join(tmpdir(), "praxis-view-workspaces-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [id, name] of [["workspace_view_a", "a"], ["workspace_view_b", "b"]]) {
    const folder = join(root, name); await mkdir(folder);
    const input = { name, root: folder, kind: "personal", mode: "existing" };
    store.workspaces.register(store.workspaces.beginPreparation(input), { ...input, schemaVersion: 1, id,
      onboarding: { discovery: "waiting", managerInit: "waiting" } });
  }
  store.workspaces.select("workspace_view_a");
  for (const [i, view, workspace] of [[1, "attention", "workspace_view_a"], [2, "history", "workspace_view_a"], [3, "active", "workspace_view_b"]]) {
    const task = { schemaVersion: 1, id: `task_view_tree_${i}`, title: `Tree ${i}` };
    const session = { schemaVersion: 1, id: `session_view_tree_${i}`, taskId: task.id };
    store.recordTask(task); store.recordSession(session);
    rows.push({ taskId: task.id, sessionId: session.id, retired: view === "history", managedWorkspace: workspace,
      overview: { view, reason: `reason ${i}` }, worktree: {}, snapshot: { schemaVersion: 1, taskId: task.id,
        sessionId: session.id, status: "unknown", output: { availability: "unavailable", reason: "fixture" } } });
  }
  const history = await overview.list(1, "history");
  assert.deepEqual(history.counts, { active: 1, attention: 1, history: 1 });
  assert.deepEqual(sessionIds(history), ["session_view_tree_2"]);
  assert.equal(history.panes[0].reason, "reason 2");
  const receipt = () => overview.list(1, undefined, rows[1].taskId);
  assert.deepEqual(sessionIds(await receipt()), ["session_view_tree_2"]);
  assert.deepEqual(sessionIds(await overview.list(1, undefined, rows[2].taskId)), [],
    "an exact lookup cannot expose work in a different workspace");
  const attention = await overview.list(1, "attention");
  assert.deepEqual(sessionIds(attention), ["session_view_tree_1"]);
  switchDuringRead = true;
  const changed = await overview.list(1, "attention");
  assert.deepEqual(changed.panes, [], "a late response cannot expose a previous workspace attempt");
  assert.equal(changed.counts.attention, 0);
  assert.equal(changed.sources.worktrees, "unavailable");
  assert.deepEqual(sessionIds(await receipt()), [], "a workspace switch hides the original receipt");
  switchDuringRead = false;
  assert.deepEqual((await overview.list(1, "active")).counts, { active: 2, attention: 0, history: 0 });
});

test("Overview source health tracks independent failures, recovery and workspace changes", async (t) => {
  let codexFails = false, worktreesFail = false;
  const task = { schemaVersion: 1, id: "task_health_codex", title: "Codex health" };
  const session = { schemaVersion: 1, id: "session_health_codex", taskId: task.id };
  const assignment = { schemaVersion: 1, taskId: task.id, sessionId: session.id, runtime: "codex", runId: "worker_health" };
  const snapshot = { schemaVersion: 1, taskId: task.id, sessionId: session.id, status: "running",
    output: { availability: "available", text: "codex", truncated: false } };
  const usage = { schemaVersion: 1, id: "usage_worker_health", sessionId: session.id, metering: "unknown", reason: "fixture" };
  const workTask = { schemaVersion: 1, id: "task_health_tree", title: "Worktree health" };
  const workSession = { schemaVersion: 1, id: "session_health_tree", taskId: workTask.id };
  const worktree = { taskId: workTask.id, sessionId: workSession.id, managedWorkspace: "workspace_health_a", retired: false,
    snapshot: { ...snapshot, taskId: workTask.id, sessionId: workSession.id }, worktree: {} };
  const fail = () => { throw new Error("secret-source-error"); };
  const { overview, assignments, register, store } = prepare(t, undefined,
    async () => codexFails ? fail() : [{ assignment, observation: { snapshot, usage } }], undefined,
    async () => worktreesFail ? fail() : [worktree]);
  register([assignments[0]]);
  for (const [a, b] of [[task, session], [workTask, workSession]]) { store.recordTask(a); store.recordSession(b); }
  const root = await mkdtemp(join(tmpdir(), "praxis-health-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [id, name] of [["workspace_health_a", "a"], ["workspace_health_b", "b"]]) {
    const folder = join(root, name); await mkdir(folder);
    const input = { name, root: folder, kind: "personal", mode: "existing" };
    store.workspaces.register(store.workspaces.beginPreparation(input), { ...input, schemaVersion: 1, id,
      onboarding: { discovery: "waiting", managerInit: "waiting" } });
  }
  store.workspaces.select("workspace_health_a");
  async function check(codex, worktrees, ids) {
    const before = Date.now();
    const result = await overview.list();
    const after = Date.now();
    assert.deepEqual(Object.keys(result.sources).sort(), ["codex", "observedAt", "worktrees"]);
    assert.equal(result.sources.codex, codex);
    assert.equal(result.sources.worktrees, worktrees);
    const stamp = Date.parse(result.sources.observedAt);
    assert.equal(new Date(stamp).toISOString(), result.sources.observedAt);
    assert.ok(stamp >= before && stamp <= after);
    assert.deepEqual(sessionIds(result), ids);
    assert.deepEqual(result.page, { number: 1, count: 1 });
    assert.ok(!JSON.stringify(result).includes("secret-source-error"));
    return result;
  }
  const hermes = assignments[0].sessionId;
  await check("available", "available", [hermes, session.id, workSession.id]);
  codexFails = true;
  await check("unavailable", "available", [hermes, workSession.id]);
  codexFails = false; worktreesFail = true;
  await check("available", "unavailable", [hermes, session.id]);
  codexFails = true;
  await check("unavailable", "unavailable", [hermes]);
  codexFails = false; worktreesFail = false;
  store.workspaces.select("workspace_health_b");
  await check("available", "available", [hermes, session.id]);
  store.workspaces.select("workspace_health_a");
  await check("available", "available", [hermes, session.id, workSession.id]);
});

test("Overview marks absent loaders unconfigured and still requires grants", async (t) => {
  const { overview, store } = prepare(t);
  const result = await overview.list();
  assert.equal(result.sources.codex, "unconfigured");
  assert.equal(result.sources.worktrees, "unconfigured");
  const denied = new OverviewService({ store, loadGrants: async () => { throw new Error("authority unavailable"); },
    controls: {}, runtime: {} });
  await assert.rejects(denied.list(), /authority unavailable/);
});

test("Overview retires only an observed completed Hermes assignment and repages a replacement run", async (t) => {
  const { overview, assignments, register, calls } = prepare(t, runId => {
    if (runId === "run_page_1") return "completed";
    if (runId === "run_page_2") throw new Error("Native owner disconnected");
    if (runId === "run_page_3") return "waiting_for_approval";
    if (runId === "run_page_4") return "failed";
  });
  await overview.list();
  const page = await overview.list();
  assert.deepEqual(sessionIds(page), assignments.slice(1).map(a => a.sessionId));
  assert.deepEqual(page.page, { number: 1, count: 1 });
  assert.equal(page.panes[0].runtime.availability, "unavailable");
  assert.equal(page.panes[1].runtime.snapshot.status, "waiting_for_approval");
  assert.equal(page.panes[2].runtime.snapshot.status, "failed");
  assert.equal(calls.filter(c => c.runId === "run_page_1").length, 1);
  register([{ ...assignments[0], runId: "run_replacement" }]);
  assert.deepEqual(sessionIds(await overview.list()), [assignments[0].sessionId]);
});

test("completed Hermes sessions remain accessible while manual control or a write fence is held", async (t) => {
  let mode = "manual";
  const { overview, assignments, register } = prepare(t, () => "completed", undefined, () => mode);
  register([assignments[0]]);
  await overview.list();
  assert.deepEqual(sessionIds(await overview.list()), [assignments[0].sessionId]);
  mode = "automated_write";
  assert.deepEqual(sessionIds(await overview.list()), [assignments[0].sessionId]);
  mode = "read_only";
  assert.deepEqual(sessionIds(await overview.list()), []);
});

test("Overview prefers a saved session name and falls back to the linked ticket for opaque legacy labels", async (t) => {
  const { overview, register, store } = prepare(t);
  const named = { schemaVersion: 1, id: "session_named", taskId: "task_named", name: "Review keyboard access" };
  const opaque = { schemaVersion: 1, id: "session_opaque", taskId: "task_opaque", name: "run_opaque" };
  store.recordTask({ schemaVersion: 1, id: named.taskId, title: "Check accessibility" });
  store.recordTask({ schemaVersion: 1, id: opaque.taskId, title: opaque.taskId });
  store.recordSession(named);
  store.recordSession(opaque);
  store.appendEvent({
    schemaVersion: 1, id: "event_opaque_ticket", occurredAt: "2026-12-03T10:00:00Z",
    kind: "task.issue_linked", subject: { kind: "task", id: opaque.taskId },
    details: { type: "issue_link", issue: { provider: "github", repository: "fixture/praxis", number: 42 } },
  });
  register([named, opaque].map(({ id: sessionId, taskId }) =>
    ({ schemaVersion: 1, sessionId, taskId, runId: "run_" + sessionId })));
  const projection = await overview.list();
  assert.deepEqual(projection.panes.map(({ sessionName }) => sessionName), ["Review keyboard access", "fixture/praxis#42"]);
  assert.deepEqual(sessionIds(projection), [named.id, opaque.id]);
  assert.deepEqual(store.getSession(opaque.id), opaque, "readback preserves the old record");
});

test("Overview serves the next ten-bounded page and clamps empty or shrinking registrations", async (t) => {
  const { overview, assignments, calls, register } = prepare(t);
  const first = await overview.list();
  assert.equal(first.panes[0].sessionName, "Paging fixture 1", "legacy sessions use their task title");
  assert.deepEqual(sessionIds(first), assignments.slice(0, 10).map(({ sessionId }) => sessionId));
  assert.deepEqual(calls.splice(0).map(({ runId }) => runId), assignments.slice(0, 10).map(({ runId }) => runId));
  const second = await overview.list(2);
  assert.deepEqual(sessionIds(second), ["session_page_11"], "an explicit page reaches the eleventh eligible worker");
  assert.deepEqual(first.page, { number: 1, count: 2 });
  assert.deepEqual(second.page, { number: 2, count: 2 });
  assert.deepEqual(calls.splice(0), [{ runId: "run_page_11", previous: undefined }]);

  await overview.list(1);
  assert.equal(calls[0].previous.seq, 0, "returning to a page resumes its own replay cursor");
  assert.equal(calls[0].previous.runId, "run_page_1");
  calls.length = 0;
  register(assignments.slice(0, 3));
  const shrunk = await overview.list(2);
  assert.deepEqual(shrunk.page, { number: 1, count: 1 });
  assert.deepEqual(sessionIds(shrunk), assignments.slice(0, 3).map(({ sessionId }) => sessionId));
  register([]);
  const empty = await overview.list(4);
  assert.deepEqual(empty.page, { number: 1, count: 1 });
  assert.deepEqual(sessionIds(empty), []);
  register(assignments.slice(10));
  calls.length = 0;
  await overview.list(1);
  assert.deepEqual(calls, [{ runId: "run_page_11", previous: undefined }], "a revoked assignment loses its cursor");
});

test("overlapping Overview reads keep different pages and coalesce a clamped alias", { timeout: 3_000 }, async (t) => {
  const firstStarted = Promise.withResolvers();
  const firstHold = Promise.withResolvers();
  const lastHold = Promise.withResolvers();
  t.after(firstHold.resolve);
  t.after(lastHold.resolve);
  const { overview, calls } = prepare(t, (runId) => {
    if (runId === "run_page_1") {
      firstStarted.resolve();
      return firstHold.promise;
    }
    if (runId === "run_page_11") return lastHold.promise;
  });

  const first = overview.list(1);
  await firstStarted.promise;
  const second = overview.list(2);
  const clamped = overview.list(9);
  await new Promise((resolve) => setImmediate(resolve));
  lastHold.resolve();
  for (const result of await Promise.all([second, clamped])) {
    assert.deepEqual(sessionIds(result), ["session_page_11"]);
    assert.equal(result.panes[0].runtime.snapshot.output.text, "run_page_11:0");
  }
  assert.equal(calls.filter(({ runId }) => runId === "run_page_11").length, 1);
  firstHold.resolve();
  assert.equal((await first).panes.length, 10);
});

test("Overview pages a persisted Codex run beside Hermes and exposes its exact read-only observation", async (t) => {
  const task = { schemaVersion: 1, id: "task_page_codex", title: "Codex paging fixture" };
  const session = { schemaVersion: 1, id: "session_page_codex", taskId: task.id };
  const assignment = { schemaVersion: 1, taskId: task.id, sessionId: session.id, runtime: "codex", runId: "worker_page_codex" };
  const output = { availability: "available", text: "Exact retained worker output", truncated: false };
  const snapshot = { schemaVersion: 1, taskId: task.id, sessionId: session.id, status: "unknown", output };
  const usage = { schemaVersion: 1, sessionId: session.id, id: "usage_worker_page_codex", metering: "reported", inputTokens: 9 };
  const foreign = { ...snapshot, taskId: "task_unrelated" };
  let registration = { assignment, observation: { snapshot: foreign, usage } };
  const { overview, calls, store } = prepare(t, undefined, async () => [registration]);
  store.recordTask(task);
  store.recordSession(session);
  assert.deepEqual(sessionIds(await overview.list(2)), ["session_page_11"]);

  registration = { assignment, observation: { snapshot, usage } };
  const page = await overview.list(2);
  assert.deepEqual(sessionIds(page), ["session_page_11", session.id]);
  const pane = page.panes[1];
  assert.deepEqual(pane.worker, { runtime: "codex", runId: assignment.runId });
  assert.deepEqual(pane.runtime, { availability: "available", snapshot, usage });
  assert.equal(pane.control.mode, "read_only");
  assert.equal(pane.control.canTakeover, false);
  assert.match(pane.control.unavailableReason, /unavailable for this Codex worker/);
  assert.equal(store.getUsage(usage.id), undefined);
  for (const status of ["waiting_for_approval", "failed", "interrupted"]) {
    registration = { assignment, observation: { snapshot: { ...snapshot, status }, usage } };
    assert.ok(sessionIds(await overview.list(2)).includes(session.id));
  }
  registration = { assignment, observation: { snapshot: { ...snapshot, status: "completed" }, usage } };
  assert.deepEqual(sessionIds(await overview.list(2)), ["session_page_11"]);
  assert.deepEqual(store.getUsage(usage.id), usage);
  assert.deepEqual(store.getSession(session.id), session);
  assert.equal(store.eventsFor(usage.id).filter(event => event.kind === "usage.observed").length, 1);
  registration = { assignment, observation: { snapshot: { ...snapshot, status: "completed" }, usage: { ...usage, inputTokens: 10 } } };
  const conflict = (await overview.list(2)).panes.find(candidate => candidate.session.id === session.id);
  assert.match(conflict.usageNotice, /conflicts with this Reports measurement/);
  assert.deepEqual(store.getUsage(usage.id), usage);
  assert.ok(calls.every(({ runId }) => runId === "run_page_11"));
});

test("Overview paging authenticates before exposing page metadata or validation errors", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-overview-pages-"));
  let shell;
  t.after(async () => {
    await stopProcess(shell?.processHandle);
    await rm(directory, { recursive: true, force: true });
  });
  const authority = join(directory, "authority.json");
  const operator = randomBytes(32).toString("base64url");
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1,
    database: join(directory, "state.sqlite"),
    grants: [grant()],
  }), { mode: 0o600 });
  shell = await startShell(directory, {
    PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_OPERATOR_TOKEN_DIGEST: digest(operator),
    PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:1",
    PRAXIS_HERMES_API_KEY: randomBytes(32).toString("base64url"),
  });
  const get = (suffix = "", credential = operator) => fetch(new URL("/api/overview" + suffix, shell.origin), {
    headers: { Authorization: "Bearer " + credential },
  });

  const locked = await get("?page=invalid", randomBytes(32).toString("base64url"));
  assert.equal(locked.status, 401);
  assert.equal((await locked.json()).page, undefined);

  const explicit = await get("?page=1");
  assert.equal((await get('/daily-plan', 'incorrect')).status, 401);
  const daily = await get('/daily-plan');
  assert.equal(daily.status, 200);
  assert.deepEqual((await daily.json()).tickets, []);
  const deniedWrite = await fetch(new URL('/api/overview/daily-plan', shell.origin), {
    method: 'POST', headers: { Authorization: 'Bearer ' + operator, Origin: new URL(shell.origin).origin },
  });
  assert.equal(deniedWrite.status, 405);
  const disabledDispatch = await fetch(new URL('/api/overview/daily-plan/dispatch', shell.origin), {
    method: 'POST', headers: { Authorization: 'Bearer ' + operator, Origin: new URL(shell.origin).origin,
      'Content-Type': 'application/json' },
    body: JSON.stringify({ ticketId: 'default:t_12345678', previewId: 'a'.repeat(64), submissionId: 'c9232461-d446-4f4f-91ec-ce44c34684cc' }),
  });
  assert.equal(disabledDispatch.status, 403);
  assert.match((await disabledDispatch.json()).error, /daily plan dispatch is disabled/i);
  assert.equal(explicit.status, 200);
  assert.deepEqual((await explicit.json()).page, { number: 1, count: 1 });
  assert.deepEqual((await (await get()).json()).page, { number: 1, count: 1 });
  const targeted = await get("?page=1&taskId=task_absent");
  assert.equal(targeted.status, 200);
  assert.deepEqual((await targeted.json()).panes, []);
  for (const suffix of ["?taskId=", "?taskId=task_x&taskId=task_y", "?view=active&taskId=task_x", "?taskId=bad%2Fvalue"]) {
    assert.equal((await get(suffix)).status, 400, suffix);
  }
  for (const name of ["active", "attention", "history"]) {
    const response = await get(`?view=${name}&page=1`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).counts, { active: 0, attention: 0, history: 0 });
  }
  for (const suffix of ["?view=other", "?view=active&view=history", "?page=1&view="]) {
    assert.equal((await get(suffix)).status, 400);
  }

  for (const suffix of ["?page=", "?page=0", "?page=-1", "?page=1.5", "?page=1e1", "?page=4294967296", "?page=1&page=2"]) {
    const invalid = await get(suffix);
    assert.equal(invalid.status, 400, suffix);
    const error = await invalid.json();
    assert.equal(error.code, "invalid_input");
    assert.equal(error.page, undefined);
  }
});
