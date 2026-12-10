import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OperationalStore } from '@praxis/state';

const request = n => ({ requestId: `event_px${n}`, ticketId: `PX-${n}`, repo: 'repo-one', workerId: `lane-${n}`,
  scope: { paths: [`src/${n}`] }, budget: { period: 'fixture-day', currency: 'USD', micros: 5 } });
const allowance = 10; // Total allocated for the period, not the remaining balance.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-admission-'));
  const path = join(dir, 'state.sqlite');
  let store;
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, reopen: () => store = new OperationalStore(path) };
}
function connected(t, path, mode) {
  const child = fork(new URL(import.meta.url), [path, mode], { execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  return { child, ready: once(child, 'message'), exit: once(child, 'exit') };
}
if (process.send) {
  const [, , path, mode] = process.argv;
  const store = new OperationalStore(path), ledger = store.dailyPlanReservations;
  process.send('ready');
  process.once('message', ({ input, limit }) => {
    if (mode === 'crash') {
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === 'COMMIT') process.exit(71); // Real process death after write, before SQLite commit.
        return exec.call(this, sql);
      };
    }
    const result = ledger?.reserve(input, limit) ?? { status: 'no-durable-admission' };
    store.close(); process.send(result, () => process.disconnect());
  });
} else {
  for (const code of ['capacity', 'path', 'budget']) test(`two processes race for the last ${code}`, { timeout: 20000 }, async t => {
    const { path, reopen } = fixture(t), inputs = [request(129), request(130)];
    if (code === 'capacity') inputs[1].workerId = inputs[0].workerId;
    if (code === 'path') inputs[1].scope.paths = ['Src\\129/sub'];
    const limit = code === 'budget' ? 5 : allowance;
    const workers = inputs.map(() => connected(t, path, 'race'));
    await Promise.all(workers.map(w => w.ready));
    const replies = workers.map(w => once(w.child, 'message').then(([result]) => result));
    workers.forEach((w, i) => w.child.send({ input: inputs[i], limit }));
    const results = await Promise.all(replies);
    await Promise.all(workers.map(w => w.exit));
    assert.deepEqual(results.map(r => r.status).sort(), ['reserved', 'waiting']);
    const win = results.findIndex(r => r.status === 'reserved'), lose = 1 - win;
    const store = reopen();
    const ledger = store.dailyPlanReservations, snapshot = ledger.get(inputs[win].requestId);
    assert.deepEqual(snapshot, { request: inputs[win], phase: 'reserved' });
    assert.equal(ledger.get(inputs[lose].requestId), undefined);
    assert.equal(results[lose].reason.code, code);
    if (code !== 'budget') assert.equal(results[lose].reason.blocker, inputs[win].ticketId);
    assert.deepEqual(ledger.reserve(inputs[lose], limit), results[lose]);
    t.diagnostic(JSON.stringify({ pids: workers.map(w => w.child.pid), results, reopened: snapshot }));
  });

  test('independent claims, exact replay and durable uncertainty hold every dimension', t => {
    const { path, reopen } = fixture(t), a = request(129), b = request(130);
    const first = new OperationalStore(path);
    try {
      const ledger = first.dailyPlanReservations;
      assert.equal(ledger.reserve(a, allowance).status, 'reserved');
      assert.equal(ledger.reserve(b, allowance).status, 'reserved');
      assert.deepEqual(ledger.reserve(a, allowance), { status: 'reserved', reservation: ledger.get(a.requestId) });
      assert.equal(ledger.reserve({ ...a, repo: 'changed' }, allowance).reason.code, 'identity-conflict');
      ledger.markUncertain(a.requestId);
    } finally { first.close(); }
    const second = reopen();
    const ledger = second.dailyPlanReservations;
    const replay = ledger.reserve(a, allowance);
    assert.deepEqual(replay, { status: 'uncertain', reservation: { request: a, phase: 'uncertain' } });
    assert.deepEqual(ledger.get(a.requestId), replay.reservation);
    const c = request(131);
    for (const [change, code] of [[{workerId:a.workerId}, 'capacity'], [{scope:a.scope}, 'path'], [{}, 'budget']]) {
      assert.equal(ledger.reserve({ ...c, ...change }, allowance).reason.code, code);
    }
  });
  test('process death before commit leaves all three claims available', { timeout: 20000 }, async t => {
    const { path, reopen } = fixture(t), w = connected(t, path, 'crash'); await w.ready;
    w.child.send({ input: request(129), limit: 5 }); assert.equal((await w.exit)[0], 71);
    const store = reopen();
    assert.equal(store.dailyPlanReservations.get('event_px129'), undefined);
    assert.equal(store.dailyPlanReservations.reserve({ ...request(129), requestId:'event_retry', ticketId:'PX-130' }, 5).status, 'reserved');
  });
  test('SQLite write failure rolls back the complete reservation', t => {
    const { path, reopen } = fixture(t), ledger = reopen().dailyPlanReservations, input = request(129);
    const fault = new DatabaseSync(path);
    try {
      fault.exec("CREATE TRIGGER reject_claim AFTER INSERT ON daily_plan_reservation BEGIN SELECT RAISE(FAIL, 'fixture write failure'); END");
      assert.throws(() => ledger.reserve(input, 5), { code: 'storage_failure' });
      assert.equal(ledger.get(input.requestId), undefined);
      fault.exec('DROP TRIGGER reject_claim');
      assert.equal(ledger.reserve(input, 5).status, 'reserved');
    } finally { fault.close(); }
  });
  for (const disposition of ['no-start', 'completed']) test(`verified ${disposition} survives restart and frees only the right claims`, t => {
    const { path, reopen } = fixture(t), input = request(129);
    const proof = { disposition, evidenceId: 'event_verified129' };
    const first = new OperationalStore(path);
    try {
      const ledger = first.dailyPlanReservations;
      ledger.reserve(input, 5); ledger.markUncertain(input.requestId);
      assert.throws(() => ledger.reconcile(input.requestId, { disposition }));
      assert.equal(ledger.get(input.requestId).phase, 'uncertain');
      ledger.reconcile(input.requestId, proof);
    } finally { first.close(); }
    const ledger = reopen().dailyPlanReservations, terminal = { request: input, phase: 'reconciled', proof };
    assert.deepEqual(ledger.get(input.requestId), terminal);
    assert.deepEqual(ledger.reconcile(input.requestId, proof), terminal);
    assert.throws(() => ledger.reconcile(input.requestId, { ...proof, evidenceId: 'event_other' }));
    assert.throws(() => ledger.markUncertain(input.requestId));
    assert.deepEqual(ledger.reserve(input, 5), { status: 'reconciled', reservation: terminal });
    assert.equal(ledger.reserve({ ...input, repo: 'changed' }, 5).reason.code, 'identity-conflict');
    const next = { ...input, ticketId: 'PX-130', requestId: 'event_next' };
    if (disposition === 'completed') assert.equal(ledger.reserve(next, 5).reason.code, 'budget');
    assert.equal(ledger.reserve(next, disposition === 'completed' ? 10 : 5).status, 'reserved');
    t.diagnostic(JSON.stringify({ reopened: terminal, next: ledger.get(next.requestId) }));
  });
}
