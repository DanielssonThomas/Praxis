import test from 'node:test';
import assert from 'node:assert/strict';
import { planDay } from '../../packages/shell/dist/daily-plan/index.js';
import { readDailyPlan } from '../../packages/shell/dist/daily-plan/view.js';

test('durable preview uses only selected-workspace observations; missing approvals and deadlines stay missing', () => {
  const reads = [];
  // Deliberately no dispatch, reservation, approval, branch or runtime adapter on this boundary.
  const store = {
    workspaces: { snapshot: () => ({selected:{id:'workspace_fixture',name:'Fixture'}}) },
    managerDelegations: { forWorkspace: id => { reads.push(id); return [{taskId:'task_fixture',requestId:'event_fixture',sessionId:'session_fixture',title:'PAX-33',profile:{name:'lane-a'}}]; } },
    workerWorktrees: { findRequest: () => undefined }, completionActuals:{history: () => []},
  };
  const one = readDailyPlan(store, 0), two = readDailyPlan(store, 0);
  assert.deepEqual(one,two); assert.deepEqual(reads,['workspace_fixture','workspace_fixture']);
  assert.equal(one.budget,'Not supplied'); assert.equal(one.tickets[0].title,'PAX-33');
  assert.equal(one.tickets[0].finish,null); assert.equal(one.tickets[0].baseline,'Not supplied');
  assert.match(one.tickets[0].reason,/approval not established.*dependencies/);
});

test('Daily plan is a workspace destination from Manager and Overview', async () => {
  const { resolveCommand } = await import('../../apps/desktop/src/libs/shell/shell-navigation.ts');
  for (const origin of ['manager', 'overview']) {
    const result = resolveCommand('/today', origin);
    assert.equal(result.kind, 'navigate');
    assert.equal(result.view.label, 'Daily plan');
  }
});

// Minute offsets from the caller's local working-day origin (09:00 here).
const ticket = (n, duration, extra = {}) => ({
  id: `default:t_0000000${n}`, repo: 'repo-one', priority: 10 - n,
  scope: { paths: [`src/${n}`] }, approved: true, requires: [], dependencies: [],
  forecast: { ranges: { elapsedMinutes: { low: duration, high: duration } }, cost: { kind: 'local' } }, ...extra,
});
const day = { now: -5, open: 0, close: 480, budget: { currency: 'USD', remaining: 5 }, verified: [],
  workers: ['w1', 'w2'].map(id => ({ id, capabilities: [], available: 0 })) };
const shared = { contracts: ['forecast-v1'] };
test('read-only daily preview: independent starts, verified-contract wait, first free lane', t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected external call'); });
  const tickets = [ticket(1, 60, { scope: { paths: ['src/api'], ...shared } }), ticket(2, 20),
    ticket(3, 10, { scope: { paths: ['src/ui'], ...shared } }), ticket(4, 15)];
  const input = { ...day, tickets }, snapshot = structuredClone(input);
  const rows = planDay(input);
  assert.deepEqual(rows.map(r => [r.ticketId, r.workerId, r.earliestStart, r.finish, r.reason.code]), [
    [tickets[0].id, 'w1', 0, 60, 'working-hours'], [tickets[1].id, 'w2', 0, 20, 'working-hours'],
    [tickets[3].id, 'w2', 20, 35, 'capacity'], [tickets[2].id, null, null, null, 'contract-verification'],
  ]);
  assert.deepEqual(rows[3].reason, { code: 'contract-verification', resource: 'forecast-v1', blocker: tickets[0].id });
  assert.equal(rows[0].finishBasis, 'elapsedMinutes.high');
  assert.deepEqual(planDay({ ...input, tickets: tickets.toReversed(), workers: day.workers.toReversed() }), rows);
  assert.deepEqual(input, snapshot);
  assert.equal(fetch.mock.callCount(), 0);
  t.diagnostic(JSON.stringify({ kind: 'fixture-preview', rows, fetchCalls: fetch.mock.callCount() }));
});

const preview = (tickets, extra = {}) => planDay({ ...day, now: 0, tickets, ...extra });
test('canonical repo scopes and named global resources serialize only conflicts', () => {
  const path = paths => ({ paths });
  for (const [left, right, repo, reason] of [
    [path(['Src\\api']), path(['src/lib/../api/./model']), 'repo-one', 'path'],
    [path(['src/api']), path(['src/apiary']), 'repo-one', 'ready'],
    [path(['src']), path(['src/model']), 'repo-two', 'ready'],
    [path(['package-lock.json']), { paths: ['other'], lockfiles: ['package-lock.json'] }, 'repo-one', 'lockfile'],
    [{ paths: ['a'], migrations: ['db/public'] }, { paths: ['b'], migrations: ['db/public'] }, 'repo-two', 'migration'],
    [{ paths: ['a'], exclusiveTests: ['device-A'] }, { paths: ['b'], exclusiveTests: ['device-A'] }, 'repo-two', 'exclusive-test'],
  ]) {
    const [a,b] = [ticket(1, 15, { scope: left }), ticket(2, 10, { scope: right, repo })];
    const row = preview([a,b])[1];
    assert.equal(row.reason.code, reason); assert.equal(row.earliestStart, reason === 'ready' ? 0 : 15);
  }
});

test('ordinary dependencies wait for projected finish; integration requires evidence', () => {
  const a = ticket(1, 10), b = ticket(2, 12, { dependencies: [a.id] });
  const c = ticket(3, 5, { integrationGates: [a.id] });
  assert.deepEqual(preview([a,b,c]).map(r => [r.earliestStart, r.reason.code]), [[0,'ready'],[10,'dependency'],[null,'integration']]);
  assert.equal(preview([c], { verified: [a.id] })[0].earliestStart, 0);
  const cyclic = preview([{ ...a, dependencies: [b.id] },b,ticket(4,4,{ dependencies:[a.id] })]);
  assert.deepEqual(cyclic.map(r => r.reason.code), ['cycle','cycle','dependency']);
});

test('distinct holds do not consume lanes or money', () => {
  const priced = high => ({ ranges: { activeMinutes: { low: 2, high: 6 } }, cost: { kind: 'priced', currency: 'USD', range: { low: 0, high }, tariff: { executor: 'remote', model: 'test', currency: 'USD', inputPerMillion: 1, outputPerMillion: 1 } } });
  const options = [{ scope: { paths: ['../escape'] } }, { approved: false }, { requires: ['gpu'] },
    { forecast: { ranges: {}, cost: { kind: 'subscription' } } }, { forecast: priced(6) }, { forecast: priced(4) },
    { forecast: priced(2) }, { forecast: { ranges: {}, cost: { kind: 'local' } } }];
  const rows = preview(options.map((v,i) => ticket(i+1, 3, v)));
  assert.equal(rows[0].finish, 6); assert.equal(rows[0].finishBasis, 'activeMinutes.high');
  assert.deepEqual(rows.slice(1).map(r => r.reason.code), ['missing-scope','approval','capability','unpriced','budget','budget','missing-duration']);
});

test('tie breaks on deadline and ID; preserve specialized lanes and honor availability and closing time', () => {
  const a = ticket(1, 15, { priority: 1, deadline: 20 }), b = ticket(2, 10, { priority: 1, deadline: 21, requires: ['gpu'] });
  const workers = [{ id: 'a', available: 2, capabilities: ['gpu'] }, { id: 'b', available: 2, capabilities: [] }];
  const rows = preview([b,a], { workers, close: 17 });
  assert.deepEqual(rows.map(r => [r.ticketId,r.earliestStart,r.workerId]), [[a.id,2,'b'],[b.id,2,'a']]);
  assert.equal(preview([a], { close: 14 })[0].reason.code, 'working-hours');
  assert.deepEqual(preview([{...b,deadline:20,requires:[]},a]).map(r => r.ticketId), [a.id,b.id]);
});
