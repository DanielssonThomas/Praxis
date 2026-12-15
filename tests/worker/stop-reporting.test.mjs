import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digestReviewedStop } from "@praxis/hermes-runtime";
import { createPraxisMcpServer, workerReviewGrantDigest } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { HermesWorktreeService } from "../../packages/shell/dist/hermes-worktrees.js";
import { WorkerStopReview } from "../../packages/shell/dist/worker/stop-review.js";
import { managerReviewFence } from "../../packages/shell/dist/worker/review-scope.js";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const actorId = "principal_worktree_fixture";
const token = "fixture-reporting-credential-for-worker-stop";
const tokenDigest = createHash("sha256").update(token).digest("hex");
const board = "fixture-worktree-board";
const intakeBoard = "fixture-intake-board";
const workspaceId = "workspace_fixture";
const card = "t_12345678";
const run = 12;
const stamp = "2026-12-05T00:00:00.000Z";

async function prepare(t, managerOrigin = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-stop-reporting-")));
  const database = join(root, "operations.sqlite");
  const authority = join(root, "authority.json");
  const boardPath = join(root, "kanban.db");
  await writeFile(boardPath, "native board identity fixture");
  const stat = await lstat(boardPath, { bigint: true });
  const boardIdentity = digest([stat.dev, stat.ino, stat.birthtimeNs].map(String));
  const store = new OperationalStore(database);
  let owner;
  const grants = [{ principalId: actorId, tokenDigest: "b".repeat(64), taskIds: ["task_stopped"], sessions: [], actionKinds: ["task.delegate"] }];
  const operatorToken = "o".repeat(43);
  const hashToken = value => createHash("sha256").update(value).digest("hex");
  const operatorDigest = hashToken(operatorToken);
  const principalId = "principal_manager_fixture";
  const managerToken = "m".repeat(43);
  const managerGrant = mcp => ({ principalId, tokenDigest: hashToken(mcp), taskIds: [], sessions: [], actionKinds: [],
    workerControl: [{ workspaceId, actions: ["stop"] }] });
  const manager = managerOrigin ? { principalId, grantDigest: workerReviewGrantDigest(managerGrant(managerToken)) } : undefined;
  let currentManagerToken = managerToken;
  const proveShared = managerOrigin ? async expected => {
    if (expected === hashToken(currentManagerToken)) return () => expected === hashToken(currentManagerToken);
  } : undefined;
  const publish = async mcp => {
    currentManagerToken = mcp;
    await writeFile(authority, JSON.stringify({ schemaVersion: 1, database, grants: [...grants, ...(manager ? [managerGrant(mcp)] : [])] }));
    if (manager) await writeFile(join(root, "connection.json"), JSON.stringify({ schemaVersion: 1,
      prepared: true, managerModelReady: true, operatorToken, sharedCodexHome: join(root, "shared-codex"),
      managerProfile: "fixture-manager", manager: { port: 31297, mcp } }));
  };
  if (manager) {
    await writeFile(join(root, "manager-activation.json"), JSON.stringify({ schemaVersion: 1, phase: "complete" }));
    const managedEnvironment = { PRAXIS_MANAGED_HOME: root, PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: principalId,
      PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:31297/p/fixture-manager" };
    for (const [key, value] of Object.entries(managedEnvironment)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
  }
  await publish(managerToken);
  t.after(async () => {
    owner?.close();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspace = { name: "Stop reporting", root, kind: "work", mode: "existing" };
  store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace,
    schemaVersion: 1, id: workspaceId, onboarding: { discovery: "ready", managerInit: "skipped" } });
  const create = (name) => {
    const task = { schemaVersion: 1, id: `task_${name}`, title: name };
    const sessionId = `session_${name}`;
    const requestId = `event_${name}`;
    store.recordTask(task);
    store.recordSession({ schemaVersion: 1, id: sessionId, taskId: task.id });
    store.appendEvent({ schemaVersion: 1, id: requestId, kind: "action.requested",
      subject: { kind: "task", id: task.id }, occurredAt: stamp,
      details: { type: "action_request", actorId, action: { schemaVersion: 1, id: `action_${name}`,
        kind: "task.delegate", target: { kind: "task", id: task.id } } } });
    const record = { schemaVersion: 1, id: `worker_${name}`, requestId, taskId: task.id, sessionId,
      path: join(root, name), branch: `fixture/${name}`, scopeDigest: "b".repeat(64), ownerPid: process.pid,
      source: { workspaceId, repositoryId: "repository_fixture", checkoutId: "checkout_fixture", path: root,
        workspaceRoot: root, worktreeRoot: root, base: "refs/heads/main", revision: "a".repeat(40) },
      board, assignee: "fixture-worker", preparation: "ready", dispatch: "unsubmitted", retention: "active" };
    assert.equal(store.workerWorktrees.reserve(record), true);
    return record;
  };
  const first = create("stopped");
  const successor = create("successor");
  await writeFile(first.path, "stopped checkout artifact");
  const held = store.ticketIntake.reserve(intakeBoard, { workspaceId, requestId: "held-fixture", title: "A held fixture", requirements: "Inspect the fixture" });
  assert(store.ticketIntake.bind(held.id, card, true));
  const adoption = { card, intakeKey: held.id, operation: "adopt", digest: "b".repeat(64), approval: "c".repeat(64),
    branch: first.branch, checkoutIdentity: "d".repeat(64) };
  assert(store.workerWorktrees.reserveReporting(first.requestId, "fixture", tokenDigest));
  store.workerWorktrees.advance(store.workerWorktrees.find(first.id), { adoption, dispatch: "queued",
    native: { taskId: card, runId: String(run), status: "running", outcome: "unknown" } });
  const facts = { board: boardPath, card, run, claim: "e".repeat(64), epoch: 1, generation: 1, identity: "f".repeat(64) };
  const scopeDigest = digest([first.id, workspaceId, first.scopeDigest, adoption, boardIdentity, facts,
    ...(manager ? [first.sessionId, manager] : [])]);
  const scope = { ...facts, approval: scopeDigest };
  const stop = { requestId: "event_stop_fixture", workerId: first.id, workspaceId, board: intakeBoard, boardIdentity,
    card, run, scopeDigest, ...(manager && { manager }), admission: { operation: "fixture-stop", digest: digestReviewedStop(scope), scope } };
  store.appendEvent({ schemaVersion: 1, id: stop.requestId, kind: "action.requested", subject: { kind: "task", id: first.taskId },
    occurredAt: stamp, details: { type: "action_request", actorId: manager?.principalId ?? "principal_local_worker_stop", action: {
      schemaVersion: 1, id: "action_stop_fixture", kind: "task.stop", target: { kind: "task", id: first.taskId },
    } } });
  assert(store.workerWorktrees.reserveStop(stop));
  let native = { taskId: card, runId: String(run), status: "blocked", outcome: "failed", workerSettled: true, release: false };
  const nativeOwner = { intakeBoard, worktreeBoard: board, observePreparedWorktree: async () => ({ ...native }),
    triageOwner: { stopScope: async () => facts } };
  const reopen = () => {
    owner?.close();
    owner = new HermesWorktreeService(undefined, authority, database, operatorDigest, nativeOwner, undefined, undefined, undefined, proveShared);
    return owner;
  };
  return { store, database, first, successor, stop, reopen, boardPath, setNative: fields => { native = { ...native, ...fields }; },
    stopReview: new WorkerStopReview(store, nativeOwner, () => {}, managerReviewFence(authority, database, operatorDigest, proveShared)),
    rotate: () => publish("s".repeat(43)) };
}

test("reopened Overview releases only the exact settled reviewed stop reporting reservation", async (t) => {
  const { store, first, successor, stop, reopen, setNative } = await prepare(t);
  const server = createPraxisMcpServer({ store, managedReporting: true, grants: [
    { principalId: "principal_observer_fixture", tokenDigest: "c".repeat(64), taskIds: [], sessions: [], actionKinds: [] },
  ] });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
  const authorization = `Bearer ${token}`;
  const reportingStatus = async () => (await fetch(endpoint, { method: "HEAD", headers: { authorization } })).status;
  let owner = reopen();
  await owner.list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest)?.requestId, first.requestId, "an unconfirmed stop preserves authority");
  store.workerWorktrees.settleStop(stop, "confirmed");
  setNative({ workerSettled: false });
  await owner.list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest)?.requestId, first.requestId, "an unproved worker exit preserves authority");
  setNative({ workerSettled: true, runId: String(run + 1) });
  await owner.list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest)?.requestId, first.requestId, "a stop for an earlier run preserves authority");
  setNative({ runId: String(run) });
  owner = reopen();
  assert.equal(await reportingStatus(), 204);
  const [retained] = await owner.list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest), undefined, "a proved reviewed stop releases its reporting reservation");
  assert.equal(await reportingStatus(), 401, "the stopped scope is no longer admitted");
  assert.equal(retained.retired, false, "the interrupted attempt stays visible");
  assert.equal(store.workerWorktrees.find(first.id).record.retention, "active");
  assert.equal(store.workerWorktrees.stopRequest(stop.requestId).outcome, "confirmed");
  assert.equal(await readFile(first.path, "utf8"), "stopped checkout artifact");
  assert(store.getSession(first.sessionId));
  assert(store.workerWorktrees.reserveReporting(successor.requestId, "fixture", tokenDigest));
  store.workerWorktrees.advance(store.workerWorktrees.find(successor.id), { dispatch: "queued" });
  await Promise.all([owner.list(), owner.list()]);
  await reopen().list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest)?.requestId, successor.requestId, "a repeated stop observation preserves the successor reservation");
  const late = await fetch(endpoint, { method: "POST", headers: { authorization, "content-type": "application/json",
    accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "report_worker", arguments: { sessionId: first.sessionId, submissionId: "event_late_stopped_fixture",
      occurredAt: stamp, phase: "progress", message: "Old fixture reports must be refused." } } }) });
  assert.equal(late.status, 200);
  assert.equal((await late.json()).result.structuredContent.code, "forbidden");
  assert.deepEqual(store.eventsFor(first.sessionId), []);
});

test("a superseded stop cannot release reporting", async (t) => {
  const { store, first, stop, reopen } = await prepare(t);
  store.workerWorktrees.settleStop(stop, "superseded");
  await reopen().list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest)?.requestId, first.requestId);
});

test("stop reconciliation preserves authority when the physical board was replaced", async (t) => {
  const { store, first, stop, reopen, boardPath } = await prepare(t);
  store.workerWorktrees.settleStop(stop, "confirmed");
  await rename(boardPath, boardPath + ".original");
  await writeFile(boardPath, "different physical board");
  await reopen().list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest)?.requestId, first.requestId);
});

test("a changed worktree revision fences stop reporting release", async (t) => {
  const { store, first, stop } = await prepare(t);
  store.workerWorktrees.settleStop(stop, "confirmed");
  const observed = store.workerWorktrees.advance(store.workerWorktrees.find(first.id), { native: {
    taskId: card, runId: String(run), status: "blocked", outcome: "failed",
  } });
  store.workerWorktrees.advance(observed, { native: { taskId: card, runId: String(run + 1), status: "running", outcome: "unknown" } });
  store.workerWorktrees.releaseStoppedReporting(observed, stop);
  assert.equal(store.workerWorktrees.reporting(tokenDigest)?.requestId, first.requestId);
});

test("reviewed reporting release fences the exact blocked attempt and persists its receipt", async (t) => {
  const { store, database, first, successor, stop } = await prepare(t);
  const trees = store.workerWorktrees;
  trees.settleStop(stop, "superseded");
  const observed = trees.advance(trees.find(first.id), { native: {
    taskId: card, runId: String(run), status: "blocked", outcome: "failed",
  } });
  const review = "a".repeat(64);
  assert.equal(trees.releaseReviewedReporting(observed, "wrong", String(run), review), false);
  assert.equal(trees.releaseReviewedReporting(observed, "fixture", String(run + 1), review), false);
  assert.equal(trees.releaseReviewedReporting(observed, "fixture", String(run), ""), false);
  assert.equal(trees.releaseReviewedReporting({ ...observed, record: { ...observed.record,
    native: { ...observed.record.native, taskId: "t_different" } } }, "fixture", String(run), review), false);
  assert.equal(trees.releaseReviewedReporting({ ...observed, record: { ...observed.record,
    source: { ...observed.record.source, workspaceId: "workspace_other" } } }, "fixture", String(run), review), false);
  assert.equal(trees.releaseReviewedReporting({ ...observed, record: { ...observed.record,
    requestId: successor.requestId } }, "fixture", String(run), review), false);
  const current = trees.advance(observed, { retention: "review" });
  assert.equal(trees.releaseReviewedReporting(observed, "fixture", String(run), review), false);
  assert.equal(trees.reviewedReporting(first.requestId), undefined);
  assert.equal(trees.releaseReviewedReporting(current, "fixture", String(run), review), true);
  const second = new OperationalStore(database);
  assert.deepEqual(second.workerWorktrees.reviewedReporting(first.requestId), { runId: String(run), reviewDigest: review });
  assert.equal(second.workerWorktrees.releaseReviewedReporting(current, "fixture", String(run), "b".repeat(64)), false);
  second.close();
  assert.equal(trees.stopRequest(stop.requestId).outcome, "superseded");
  assert.equal(await readFile(first.path, "utf8"), "stopped checkout artifact");
  assert(trees.reserveReporting(successor.requestId, "fixture", tokenDigest));
  assert.equal(trees.releaseReviewedReporting(current, "fixture", String(run), review), false);
  assert.equal(trees.reporting(tokenDigest)?.requestId, successor.requestId);
});

test("shared Manager replacement releases reporting from a confirmed stop and denies new stops from the predecessor", async (t) => {
  const { store, first, stop, reopen, stopReview, rotate } = await prepare(t, true);
  const { actorId: managerActor, action } = store.getEvent(stop.requestId).details;
  const exactRequest = { requestId: stop.requestId, action, actorId: managerActor };
  assert.equal((await stopReview.preview(exactRequest)).scopeDigest, stop.scopeDigest);
  store.workerWorktrees.settleStop(stop, "confirmed");
  await rotate();
  await assert.rejects(stopReview.preview(exactRequest), { code: "invalidated" });
  await assert.rejects(stopReview.request(store.workerWorktrees.find(first.id).record, "event_predecessor_new_stop", String(run + 1),
    () => assert.fail("the stale Manager must be refused before loading a new run"), { manager: stop.manager, authorize() {} }),
  { code: "invalidated" });
  await reopen().list();
  assert.equal(store.workerWorktrees.reporting(tokenDigest), undefined, "a confirmed stop remains readable after Manager replacement");
  assert.equal(store.workerWorktrees.stopRequest(stop.requestId).outcome, "confirmed");
  assert.equal(await readFile(first.path, "utf8"), "stopped checkout artifact");
});
