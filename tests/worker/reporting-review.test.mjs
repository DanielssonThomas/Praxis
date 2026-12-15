import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HermesKanban } from '@praxis/kanban';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'reporting-review-'));
  const writer = new DatabaseSync(join(home, 'kanban.db'));
  writer.exec('CREATE TABLE fixture(id INTEGER)');
  t.after(() => { writer.close(); rmSync(home, { recursive: true, force: true }); });
  const board = new HermesKanban({ home, executable: 'fixture' });
  const scope = { key: 'worker_fixture', path: home, assignee: 'fixture', taskId: 't_aaaaaaaa' };
  const native = { taskId: scope.taskId, status: 'blocked', runId: '3', outcome: 'failed',
    workerSettled: true, attempts: [{ runId: '3', endedAt: '2026-01-01T00:00:00Z' }] };
  board.observePreparedWorktrees = () => new Map([[scope.key, native]]);
  return { board, scope, native, writer };
}

test('reporting review fences the native writer during exact-run settlement', t => {
  const { board, scope, writer } = fixture(t);
  const result = board.withBlockedRun(scope, '3', () => {
    assert.throws(() => writer.exec('BEGIN IMMEDIATE'), e => e.errcode === 5);
    return true;
  });
  assert.equal(result, true);
  writer.exec('BEGIN IMMEDIATE');
  assert.throws(() => board.withBlockedRun(scope, '3', () => true));
  writer.exec('ROLLBACK');
});

test('missing proof or a changed, running or superseded worker cannot be released', t => {
  const { board, scope, native } = fixture(t);
  const base = { ...native };
  let released = 0;
  for (const change of [{ workerSettled: false }, { runId: '4' }, { taskId: 't_bbbbbbbb' },
    { activeRunId: '3' }, { status: 'running' }, { outcome: 'unknown' }, { attempts: [] },
    { attempts: [{ runId: '3' }] }]) {
    board.observePreparedWorktrees = () => new Map([[scope.key, { ...base, ...change }]]);
    assert.equal(board.withBlockedRun(scope, '3', () => ++released), undefined);
  }
  assert.equal(released, 0);
});

test('only an exact reviewed standalone reservation can be settled, preserving the failed run', async t => {
  const { reviewReporting } = await import('../../packages/shell/dist/worker/reporting-review.js');
  const { board, scope } = fixture(t);
  const profile = { identity: 'a'.repeat(64), name: scope.assignee };
  const ids = { requestId: 'event_held', sessionId: 'session_worker', taskId: 'task_worker' };
  const managed = { ...ids, profile, workspaceId: 'workspace_fixture' };
  const native = { runId: '3', status: 'blocked', outcome: 'failed', taskId: scope.taskId };
  const current = { revision: 1, record: { ...ids, id: scope.key, native, staged: {}, preparedBrief: 'prepared',
    path: scope.path, assignee: profile.name, dispatch: 'queued', preparation: 'ready', retention: 'active',
    board: board.worktreeBoard, source: { workspaceId: managed.workspaceId } } };
  let owner = { ...ids, identity: profile.identity, dispatch: 'queued' };
  let released = 0;
  let resume;
  const store = { commitReportingReview: (_, review) => review(), workspaces: { requireSelected: () => true },
    managerDelegations: { profile: () => profile }, managerResumes: { latest: () => resume },
    workerWorktrees: { findRequest: () => current, reporting: () => owner, applications: { preventsCleanup: () => false },
      releaseReviewedReporting: () => { released++; return true; } } };
  const workers = { matches: () => true, reporting: () => ({ token: 't'.repeat(43), endpoint: 'http://127.0.0.1:3210/mcp' }) };
  const review = approval => reviewReporting(store, board, workers, managed, () => {}, approval);
  const { reviewDigest, runId } = review();
  assert.match(reviewDigest, /^[a-f0-9]{64}$/);
  assert.equal(released, 0);
  const approval = { reviewDigest, runId };
  assert.equal(review({ ...approval, runId: '4' }), undefined);
  current.revision++;
  assert.equal(review(approval), undefined);
  current.revision--;
  resume = { phase: 'admitted' };
  assert.equal(review(approval), undefined);
  resume = undefined;
  managed.collaboration = {};
  assert.equal(review(approval), undefined);
  delete managed.collaboration;
  owner.requestId = 'event_successor';
  assert.equal(review(approval), undefined);
  owner.requestId = ids.requestId;
  assert.equal(released, 0);
  assert.equal(review(approval).released, true);
  assert.equal(released, 1);
  assert.equal(current.record.native.outcome, 'failed');
});

test('operator sees the reservation, must review it and can read back settlement after restart', async t => {
  const { OperationalStore } = await import('@praxis/state');
  const { managerDelegationRoutesFromEnv } = await import('../../packages/shell/dist/manager/delegation.js');
  const { createHash } = await import('node:crypto');
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { writeFileSync } = await import('node:fs');
  const { board, scope, native } = fixture(t);
  const root = scope.path;
  const database = join(root, 'state.sqlite');
  const authority = join(root, 'authority.json');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const operator = 'p'.repeat(43), token = 'w'.repeat(43);
  const workspaceId = 'workspace_review', requestId = 'event_review';
  const profile = { name: scope.assignee, identity: 'a'.repeat(64), model: 'test', provider: 'fixture' };
  const ids = { requestId, sessionId: 'session_worker', taskId: 'task_worker' };
  const store = new OperationalStore(database);
  const workspace = { name: 'Settlement', root, kind: 'work', mode: 'existing' };
  store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, schemaVersion: 1,
    id: workspaceId, onboarding: { discovery: 'ready', managerInit: 'skipped' } });
  store.selectPreparedWorker(workspaceId, profile);
  const workers = { matches: () => true, reporting: () => ({ token, endpoint: 'http://127.0.0.1:3210/mcp' }) };
  const lifecycle = store.workerWorktrees;
  lifecycle.reserve({ ...ids, id: scope.key, path: root, staged: {}, preparedBrief: 'prepared', board: board.worktreeBoard,
    source: { workspaceId }, assignee: profile.name, preparation: 'ready', dispatch: 'unsubmitted', retention: 'active' });
  assert.equal(lifecycle.reserveReporting(requestId, profile.identity, hash(token)), true);
  lifecycle.advance(lifecycle.findRequest(requestId), { dispatch: 'queued', native });
  const seed = new DatabaseSync(database);
  seed.prepare('INSERT INTO manager_delegation VALUES(?,?,?,?)').run(requestId, ids.taskId, workspaceId,
    JSON.stringify({ ...ids, workspaceId, title: 'fixture', profile }));
  seed.close();
  writeFileSync(authority, JSON.stringify({schemaVersion: 1, database, grants: [
    { principalId:'principal_fixture', tokenDigest:hash('fixture'), taskIds:[], sessions:[], actionKinds:[] },
  ]}));
  const env = { PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_OPERATOR_TOKEN_DIGEST: hash(operator) };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, env);
  const start = () => managerDelegationRoutesFromEnv({ workers, reportingBoard: board });
  let routes = start();
  const server = createServer((req, res) => routes.serve(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const call = async (input, auth = operator) => {
      const result = await fetch(origin + '/api/manager/delegation', { method: 'POST',
        headers: { origin, authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, ...input }) });
      return { status: result.status, ...await result.json() };
    };
    const prior = await call({ kind: 'list' });
    assert.equal(prior.reporting?.requestId, requestId);
    assert.equal(prior.reporting.reason, 'reporting_reserved');
    const review = await call({ kind: 'review_reporting', requestId });
    assert.equal(review.released, false);
    assert.equal(review.card, scope.taskId);
    assert.ok(lifecycle.reporting(hash(token)));
    const approval = { kind: 'settle_reporting', requestId, runId: review.runId, reviewDigest: review.reviewDigest };
    assert.equal((await call(approval)).status, 400);
    approval.decision = 'release_reporting_only';
    assert.equal((await call(approval, 'x'.repeat(43))).status, 401);
    assert.equal((await call({ ...approval, reviewDigest: 'a'.repeat(64) })).status, 409);
    assert.ok(lifecycle.reporting(hash(token)));
    const race = new DatabaseSync(database);
    race.exec("BEGIN IMMEDIATE");
    try {
      assert.equal((await call(approval)).status, 503);
      assert.ok(lifecycle.reporting(hash(token)));
    } finally { race.exec("ROLLBACK"); race.close(); }
    assert.equal((await call(approval)).released, true);
    routes.close();
    routes = start();
    assert.equal((await call(approval)).status, 409);
    const after = await call({ kind: 'list' });
    assert.equal(after.reporting, undefined);
    assert.equal(after.requests[0].reportingReleased, true);
    assert.equal(after.requests[0].stage, 'blocked');
    assert.equal(lifecycle.reporting(hash(token)), undefined);
    assert.equal(JSON.stringify([prior,review,after]).includes(token), false);
  } finally {
    server.closeAllConnections();
    server.close();
    routes.close();
    store.close();
    for (const [key, old] of previous) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  }
});
