import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";
import { workerReplyAcknowledgementId } from "@praxis/mcp";
import { preparedView } from "../../packages/shell/dist/worker/overview.js";
import { OverviewService } from "../../packages/shell/dist/overview-server.js";

const workspaceId = "workspace_attempts";
const role = n => ({ planId: "collaboration_" + "a".repeat(64), roleId: "worker-1", number: n });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "praxis-overview-attempts-"));
  const file = join(dir, "test.db");
  let store = new OperationalStore(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const root = join(dir, "root"); mkdirSync(root);
  const input = { name: "test", root, kind: "personal", mode: "existing" };
  store.workspaces.register(store.workspaces.beginPreparation(input), { ...input, schemaVersion: 1, id: workspaceId,
    onboarding: { discovery: "waiting", managerInit: "waiting" } });
  store.workspaces.select(workspaceId);
  const rows = new Map(), activity = [];
  let activityAvailable = true, activityLoads = 0, journal;
  function add(id, collaboration, verified = false) {
    const taskId = "task_test_" + id, sessionId = "session_test_" + id, requestId = "event_test_" + id;
    const runId = String(id + 10);
    store.recordTask({ schemaVersion: 1, id: taskId, title: "PAX-123 identical title" });
    store.recordSession({ schemaVersion: 1, id: sessionId, taskId });
    store.managerDelegations.insert({ requestId, workspaceId, taskId, sessionId, collaboration });
    const native = { runId, taskId: "t_example" + id, status: verified ? "done" : "blocked", outcome: verified ? "completed" : "failed" };
    const source = { workspaceId, repositoryId: "repository_test", checkoutId: "checkout_test", revision: "a".repeat(40) };
    const result = verified ? { runId, status: "complete", sourceIdentity: "b".repeat(64),
      application: { status: "passed", cleanup: "closed", stage: "post_work", sourceIdentity: "b".repeat(64) } } : undefined;
    store.workerWorktrees.reserve({ id: "worker_" + id, requestId, taskId, sessionId, source, native, result, path: join(dir, String(id)),
      dispatch: "settled", retention: "review", preparation: "ready" });
    activity.push({ requestId, action: { target: { kind: "task", id: taskId } }, state: "resolved" });
    const row = { taskId, sessionId, managedWorkspace: workspaceId, retired: verified, worktree: {},
      attempt: { requestId, live: { ...native, workerSettled: true } },
      overview: { view: verified ? "history" : "attention", reason: verified ? "Verified" : "Failed" },
      snapshot: { schemaVersion: 1, taskId, sessionId, status: verified ? "completed" : "failed" } };
    rows.set(requestId, row);
    return row;
  }
  const service = () => new OverviewService({ store, runtime: {}, controls: {}, loadGrants: async () => [],
    loadActivity: async () => {
      if (!activityAvailable) throw new Error("Activity unavailable");
      activityLoads++;
      return structuredClone(activity);
    }, preferenceActivity: () => activityAvailable ? structuredClone(journal ?? activity) : undefined, loadWorktrees: async () => [...rows.values()],
    observeAttempt: async (_workspace, request) => rows.get(request)?.attempt });
  let view = service();
  return { add, activity, rows, get activityLoads() { return activityLoads; }, get view() { return view; }, get store() { return store; },
    recorded(value) { journal = value; },
    disconnectActivity() { activityAvailable = false; },
    reopen() { store.close(); store = new OperationalStore(file); view = service(); } };
}

function managerView(t, { configured = true, granted = true, loadActivity } = {}) {
  const f = fixture(t);
  const a = f.add(1), b = f.add(2);
  const principalId = "principal_overview";
  const grant = { principalId, tokenDigest: "c".repeat(64), taskIds: [], sessions: [], actionKinds: [] };
  let current = granted ? grant : undefined;
  const sessionReview = (row, state, actorId = principalId) => ({
    requestId: "event_review_" + row.sessionId, actorId, state,
    action: { target: { kind: "session", id: row.sessionId } },
  });
  const first = sessionReview(a, "attention"), second = sessionReview(b, "processing");
  const activity = [...f.activity, first, second];
  const service = new OverviewService({ store: f.store, managerPrincipal: configured ? principalId : undefined,
    loadGrants: async () => current ? [current] : [], loadWorktrees: async () => [...f.rows.values()],
    loadActivity: async () => loadActivity ? loadActivity(activity) : activity, preferenceActivity: () => activity });
  return { read: () => service.list(1, "attention"), first, second,
    replace() { current = { ...grant, tokenDigest: "d".repeat(64) }; } };
}

test("Overview retains managed reviews without a current Manager highlight", async t => {
  for (const options of [{ granted: false }, { configured: false }]) {
    const f = managerView(t, options);
    const result = await f.read();
    assert.equal(result.panes.length, 2);
    assert.equal(result.association.available, false);
    assert.equal(result.panes.some(pane => pane.highlighted), false);
    assert.match(result.association.reason, /highlight.*open Activity/i);
    assert.doesNotMatch(result.association.reason, /principal/i);
    assert.equal(result.panes[0].preference, undefined, "the unresolved session review still matters");
    f.first.state = "resolved";
    assert.ok((await f.read()).panes[0].preference);
  }
});

test("Overview withdraws a stale Manager highlight if the association changes during Activity", async t => {
  let replace = true;
  const f = managerView(t, { loadActivity(activity) {
    if (replace) f.replace();
    replace = false;
    return activity;
  } });
  const stale = await f.read();
  assert.equal(stale.association.available, false);
  assert.match(stale.association.reason, /highlight.*open Activity/i);
  assert.ok(stale.panes.every(pane => !pane.highlighted));
  assert.equal(stale.panes[0].preference, undefined);
  const current = await f.read();
  assert.equal(current.association.available, true);
  assert.deepEqual(current.panes.map(pane => pane.highlighted), [false, true]);
  f.second.state = "resolved";
  assert.deepEqual((await f.read()).panes.map(pane => pane.highlighted), [true, false]);
  f.first.actorId = "principal_another";
  assert.deepEqual((await f.read()).panes.map(pane => pane.highlighted), [false, false]);
});

test("Overview gives a next step when the Manager activity read fails", async t => {
  const f = managerView(t, { loadActivity() { throw Error("private diagnostic"); } });
  const result = await f.read();
  assert.equal(result.association.available, false);
  assert.match(result.association.reason, /unavailable.*System health/i);
  assert.doesNotMatch(result.association.reason, /private diagnostic/i);
  assert.equal(result.panes.length, 2);
  assert.ok(result.panes.every(pane => !pane.highlighted && !pane.preference));
});

test("preference controls never offer a dismissal that only reconciled Activity permits", async t => {
  const f = fixture(t);
  f.add(1);
  const attention = () => f.view.list(1, "attention");
  const approved = (await attention()).panes[0].preference;
  assert.ok(approved);
  f.recorded([{ ...f.activity[0], state: "uncertain" }]);
  assert.equal((await attention()).panes[0].preference, undefined);
  assert.equal(await f.view.changeAttempt({ ...approved, dismissed: true }), false);
  f.recorded([{ ...f.activity[0], native: { status: "stopping" } }]);
  assert.equal((await attention()).panes[0].preference, undefined);
  f.recorded([{ ...f.activity[0], state: "denied" }]);
  const current = (await attention()).panes[0].preference;
  assert.ok(current);
  assert.equal(await f.view.changeAttempt({ ...current, dismissed: true }), true);
  assert.equal((await f.view.list(1, "history")).panes[0].preference.dismissed, true);
  f.activity[0].state = "attention";
  assert.equal((await attention()).panes[0].preference, undefined);
});

test("recorded open work cannot be hidden by a reconciled replacement", async t => {
  const f = fixture(t);
  f.add(1, role(1));
  f.add(2, role(2), true);
  f.recorded([f.activity[0], { ...f.activity[1], state: "uncertain" }]);
  const attention = await f.view.list(1, "attention");
  assert.equal(attention.counts.attention, 2);
  assert.equal(attention.counts.history, 0);
});

test("preference writes skip Activity reconciliation including unrelated approvals", async t => {
  const f = fixture(t);
  f.add(1);
  const preference = (await f.view.list(1, "attention")).panes[0].preference;
  const before = f.activityLoads;
  assert.equal(await f.view.changeAttempt({ ...preference, dismissed: true }), true);
  assert.equal(f.activityLoads, before, "the interactive Activity reader can expire and reconcile approvals");
});

test("preference writes recheck new Activity under the write lock", async t => {
  const f = fixture(t), row = f.add(1);
  const preference = (await f.view.list(1, "attention")).panes[0].preference;
  let checks = 0;
  const changed = await f.view.changeAttempt({ ...preference, dismissed: true }, () => {
    if (++checks === 2) f.activity.push({ requestId: "event_late", state: "escalated",
      action: { target: { kind: "session", id: row.sessionId } } });
  });
  assert.equal(checks, 2);
  assert.equal(changed, false);
  assert.equal(f.store.overviewPreferences.read(workspaceId, preference.requestId).revision, 0);
});

test("obsolete attempts persist in History, restore, reject stale writes and repage without touching workers", async t => {
  const f = fixture(t);
  for (let n = 0; n < 11; n++) f.add(n);
  const before = f.store.workerWorktrees.list();
  const first = await f.view.list(2, "attention");
  const change = first.panes[0].preference;
  assert.equal(change?.dismissed, false, "an independently settled failure must offer Dismiss");
  assert.equal(change.revision, 0);
  assert.equal(await f.view.changeAttempt({ ...change, dismissed: true }), true);
  assert.equal(await f.view.changeAttempt({ ...change, dismissed: true }), false);
  assert.equal(await f.view.changeAttempt({ ...change, workspaceId: "workspace_other", dismissed: true }), false);
  f.reopen();
  const page = await f.view.list(2, "attention");
  assert.deepEqual(page.page, { number: 1, count: 1 });
  assert.deepEqual(page.counts, { attention: 10, active: 0, history: 1 });
  const [history] = (await f.view.list(1, "history")).panes;
  assert.match(history.reason, /dismissed/i);
  assert.equal(history.preference.revision, 1);
  assert.ok(history.preference.dismissed);
  assert.equal(await f.view.changeAttempt({ ...history.preference, dismissed: false }), true);
  assert.equal((await f.view.list(2, "attention")).panes[0].preference.revision, 2);
  assert.deepEqual(f.store.workerWorktrees.list(), before);
});

test("a confirmed interruption before dispatch is dismissible even when the approval receipt is uncertain", async t => {
  const f = fixture(t), row = f.add(1);
  const workers = f.store.workerWorktrees;
  const before = workers.findRequest(row.attempt.requestId);
  const state = workers.advance(before, { native: undefined, preparation: "interrupted", dispatch: "unsubmitted",
    retention: "unverified", projectReadiness: { status: "failed", application: { cleanup: "closed" } } });
  row.attempt.live = undefined;
  row.snapshot.status = "unknown";
  f.activity[0].state = "uncertain";
  const read = async () => (await f.view.list(1, "attention")).panes[0].preference;
  assert.equal((await read())?.dismissed, false);
  workers.advance(state, { projectReadiness: { status: "failed", application: { cleanup: "unverified" } } });
  assert.equal(await read(), undefined);
});

test("matching titles and unverified or unrelated role attempts never prove a replacement", async t => {
  const f = fixture(t);
  f.add(1, role(1));
  f.add(2, { ...role(2), roleId: "worker-2" }, true);
  f.add(3, { ...role(2), planId: "collaboration_" + "d".repeat(64) }, true);
  f.add(4, role(2));
  for (let i = 5; i < 13; i++) f.add(i, undefined, true);
  assert.equal((await f.view.list(1, "attention")).counts.attention, 2);
  const success = f.add(13, role(3), true);
  const history = await f.view.list(1, "history");
  assert.equal(history.counts.attention, 0, "a later verified same-role success should supersede the failures");
  assert.equal(history.counts.history, 13);
  assert.deepEqual(history.panes[0].replacement, { sessionId: success.sessionId, page: 2, runId: "23" });
  assert.match(history.panes[0].reason, /verified.*23/i);
  assert.equal(history.panes[0].preference, undefined);
  success.attempt.live.workerSettled = false;
  assert.equal((await f.view.list(1, "attention")).counts.attention, 2);
});

for (const scope of ["task", "session"]) {
  test("Activity outage keeps new " + scope + " actions visible without reviving the original request", async t => {
    const f = fixture(t);
    const success = f.add(1, role(1), true);
    const subject = { kind: scope, id: scope === "task" ? success.taskId : success.sessionId };
    const request = (id, target, kind) => f.store.appendEvent({ schemaVersion: 1, id, subject: target,
      kind: "action.requested", occurredAt: new Date().toISOString(), details: { type: "action_request",
        actorId: "principal_example", action: { schemaVersion: 1, id: "action_" + id, target, kind } } });
    request(success.attempt.requestId, { kind: "task", id: success.taskId }, "task.delegate");
    f.disconnectActivity();
    assert.equal((await f.view.list(1, "history")).counts.history, 1);
    request("event_pending", subject, scope === "task" ? "task.delegate" : "session.stop");
    const attention = await f.view.list(1, "attention");
    assert.equal(attention.counts.attention, 1);
    assert.match(attention.panes[0].reason, /Activity/i);
    assert.equal(attention.panes[0].preference, undefined);
  });
}

test("lost Activity reads leave native questions visible and prevent preference changes", async t => {
  const f = fixture(t);
  f.add(1, role(1));
  const success = f.add(2, role(2), true);
  success.attempt.live.blockedQuestion = true;
  f.disconnectActivity();
  const attention = await f.view.list(1, "attention");
  assert.equal(attention.counts.attention, 2);
  assert.match(attention.panes[1].reason, /question/i);
  assert.ok(attention.panes.every(item => !item.preference));
});

for (const flag of ["blockedQuestion", "triageQuestionUncertain"]) {
  test("a live " + flag + " overrides a completed worker and its replacement link", async t => {
    const f = fixture(t);
    f.add(1, role(1));
    const success = f.add(2, role(2), true);
    assert.equal((await f.view.list(1, "history")).counts.history, 2);
    success.attempt.live[flag] = true;
    const attention = await f.view.list(1, "attention");
    assert.equal(attention.counts.attention, 2);
    assert.match(attention.panes[1].reason, /question/i);
    assert.equal(attention.panes[1].preference, undefined);
    delete success.attempt.live[flag];
    assert.equal((await f.view.list(1, "history")).counts.history, 2);
  });
}

function askOnAttempt(f, row, id) {
  f.store.appendEvent({ schemaVersion: 1, id, kind: "worker.question",
    subject: { kind: "session", id: row.sessionId }, occurredAt: new Date().toISOString(),
    details: { type: "worker_report", actorId: "principal_example", message: "Private question about a stop" } });
}

test("Overview keeps the confirmed outcome beside earlier questions without offering a live reply", async t => {
  const f = fixture(t);
  const completed = f.add(1, undefined, true);
  const stopped = f.add(2);
  const ordinary = f.add(3);
  for (const [i, row] of [completed, stopped, ordinary].entries()) {
    const { record } = f.store.workerWorktrees.findRequest(row.attempt.requestId);
    row.overview = preparedView(record, row.attempt.live, {
      retired: row === completed, stopped: row === stopped, stopPending: false,
    });
    askOnAttempt(f, row, "event_past_question_" + i);
  }
  const attention = await f.view.list(1, "attention");
  assert.deepEqual(attention.counts, { active: 0, attention: 3, history: 0 });
  for (const [i, outcome] of [/completed.*verified/i, /stop.*confirmed/i].entries()) {
    const pane = attention.panes[i];
    assert.match(pane.reason, outcome);
    assert.match(pane.reason, /question.*Manager/i);
    assert.match(pane.reason, /cannot receive replies/i);
    assert.doesNotMatch(pane.reason, /Private/);
    assert.equal(pane.preference, undefined);
  }
  assert.equal(attention.panes[2].reason, ordinary.overview.reason, "a blocked task is not a confirmed stop");
  for (const change of [{ taskId: "t_other" }, { runId: "99" }, { activeRunId: "12" }, { workerSettled: false },
    { blockedQuestion: true }, { triageQuestionUncertain: true }]) {
    const original = stopped.attempt.live;
    stopped.attempt.live = { ...original, ...change };
    const pane = (await f.view.list(1, "attention")).panes[1];
    assert.match(pane.reason, /question/i);
    assert.doesNotMatch(pane.reason, /stop.*confirmed|cannot receive|verified/i);
    stopped.attempt.live = original;
  }
});

test("Overview keeps a released attempt beside an earlier question without a live checkout", async t => {
  const f = fixture(t), row = f.add(1, undefined, true);
  const lifecycle = f.store.workerWorktrees;
  const entry = lifecycle.findRequest(row.attempt.requestId);
  const archived = { ...entry.record.native, status: "archived" };
  const removed = lifecycle.advance(entry, { retention: "removed", native: archived });
  assert.equal(lifecycle.workload(removed.record), "history");
  row.attempt.live = undefined;
  row.overview = preparedView(removed.record, undefined, { retired: true, stopped: false, stopPending: false });
  askOnAttempt(f, row, "event_released_question");
  f.reopen();
  const read = async () => {
    const attention = await f.view.list(1, "attention");
    assert.deepEqual(attention.counts, { active: 0, attention: 1, history: 0 });
    assert.equal(attention.panes[0].preference, undefined);
    return attention.panes[0].reason;
  };
  assert.match(await read(), /archived.*released.*unanswered.*Manager.*cannot receive replies/i);
  // A contradictory live observation or a stale history row must never inherit the release.
  row.attempt.live = { ...archived, activeRunId: "12", workerSettled: false };
  assert.doesNotMatch(await read(), /released|cannot receive/i);
  row.attempt.live = undefined;
  const current = f.store.workerWorktrees.findRequest(row.attempt.requestId);
  const differentRun = f.store.workerWorktrees.advance(current, { native: { ...archived, runId: "12" } });
  assert.doesNotMatch(await read(), /released|cannot receive/i);
  assert.ok(f.store.workerWorktrees.advance(differentRun, { retention: "review", native: archived }));
  assert.doesNotMatch(await read(), /released|cannot receive/i);
});

test("Overview keeps a reply unconfirmed until the exact worker acknowledgement", async t => {
  const f = fixture(t), row = f.add(1, undefined, true);
  const questionId = "event_earlier_question", requestId = "event_proposed_answer";
  askOnAttempt(f, row, questionId);
  assert.ok(f.store.workerWorktrees.reserveMessage({
    requestId, workerId: "worker_1", workspaceId, questionId, card: "t_example1", run: 11,
    board: "fixture", boardIdentity: "c".repeat(64), scopeDigest: "d".repeat(64),
  }));
  function acknowledge(id, replyId) {
    f.store.appendEvent({ schemaVersion: 1, id, kind: "worker.progress",
      subject: { kind: "session", id: row.sessionId }, occurredAt: new Date().toISOString(),
      details: { type: "worker_report", actorId: "principal_example", message: "Read.", acknowledgesReply: replyId } });
  }
  acknowledge(workerReplyAcknowledgementId("event_other_reply"), "event_other_reply");
  const pending = (await f.view.list(1, "attention")).panes[0];
  assert.match(pending.reason, /verified.*reply.*unconfirmed/i);
  assert.doesNotMatch(pending.reason, /unanswered|Private/);
  assert.equal(pending.preference, undefined);
  acknowledge(workerReplyAcknowledgementId(requestId), requestId);
  assert.equal((await f.view.list(1, "history")).panes[0].reason, row.overview.reason);
});

test("a fresh question stays actionable even while a verified checkout has a cleanup claim", async t => {
  const f = fixture(t);
  const success = f.add(1, role(1), true);
  const entry = f.store.workerWorktrees.findRequest(success.attempt.requestId);
  assert.ok(f.store.workerWorktrees.advance(entry, { retention: "removing", ownerPid: process.pid }));
  f.store.appendEvent({ schemaVersion: 1, id: "event_late_question", kind: "worker.question",
    subject: { kind: "session", id: success.sessionId }, occurredAt: new Date().toISOString(),
    details: { type: "worker_report", actorId: "principal_example", message: "Which review should I use?" } });
  const attention = await f.view.list(1, "attention");
  assert.equal(attention.counts.attention, 1);
  assert.match(attention.panes[0].reason, /question/i);
  assert.equal(attention.panes[0].preference, undefined);
});

for (const kind of ["worker.question", "action.requested"]) {
  test("a verified replacement with new " + kind + " evidence cannot hide either session", async t => {
    const f = fixture(t);
    f.add(1, role(1));
    const success = f.add(2, role(2), true);
    assert.equal((await f.view.list(1, "attention")).counts.history, 2);
    const subject = { kind: "session", id: success.sessionId };
    const actorId = "principal_example";
    f.store.appendEvent({ schemaVersion: 1, id: "event_new_pending", kind, subject, occurredAt: new Date().toISOString(),
      details: kind === "worker.question" ? { type: "worker_report", actorId, message: "Which review should I use?" } :
        { type: "action_request", actorId, action: { schemaVersion: 1, id: "action_pending", target: subject, kind: "session.stop" } } });
    const page = await f.view.list(1, "attention");
    assert.equal(page.counts.attention, 2);
    assert.match(page.panes[1].reason, /question|review/i);
    assert.equal(page.panes[1].preference, undefined);
  });
}

test("new evidence, controls or pending reviews defeat dismissal and invalidate the displayed action", async t => {
  const f = fixture(t), row = f.add(1);
  const attention = () => f.view.list(1, "attention");
  const action = (await attention()).panes[0].preference;
  assert.ok(action, "eligible failure missing from controls");
  const dismiss = () => f.view.changeAttempt({ ...action, dismissed: true });
  for (const change of [{ activeRunId: "12" }, { workerSettled: false }, { status: "triage" }, { status: "review" },
    { runId: "21" }, { blockedQuestion: { reason: "Needs input" } }, { triageQuestionUncertain: true }]) {
    const live = row.attempt.live;
    row.attempt.live = { ...live, ...change };
    assert.equal(await dismiss(), false);
    assert.equal((await attention()).panes[0].preference, undefined);
    row.attempt.live = live;
  }
  f.activity[0].state = "processing";
  assert.equal(await dismiss(), false);
  f.activity[0].state = "resolved";
  assert.equal(await dismiss(), true);
  f.activity.push({ requestId: "event_new_request", action: { target: { kind: "session", id: row.sessionId } }, state: "attention" });
  assert.equal((await attention()).panes.length, 1);
  f.activity.pop();
  f.store.workerWorktrees.advance(f.store.workerWorktrees.findRequest(row.attempt.requestId), { retention: "modified" });
  assert.equal((await attention()).panes.length, 1);
  assert.equal(await dismiss(), false);
});
