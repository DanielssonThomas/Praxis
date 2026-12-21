import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { OperationalStore } from '@praxis/state';
import { hostEvents } from '../packages/approvals/dist/host-events.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'praxis-gaps-'));
  const path = join(dir, 'main.sqlite');
  const db = new DatabaseSync(path, { timeout: 10 });
  db.exec('CREATE TABLE observations(operation, outcome)');
  const lock = new DatabaseSync(path);
  const workspace = 'workspace_fixture';
  const store = {
    withoutBusyWait: attempt => attempt(),
    workspaces: { snapshot: () => ({ selected: { id: workspace } }) },
    activityOperations: {
      recordHostEvent(_scope, operation, _epoch, _service, _method, outcome) {
        db.prepare('INSERT INTO observations VALUES (?,?)').run(operation, outcome);
      },
    },
  };
  const open = () => hostEvents(store, path);
  let journal = open();
  t.after(() => {
    journal.close?.();
    lock.close(); db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, lock, path, workspace, store, get journal() { return journal; },
    restart() { journal.close?.(); journal = open(); } };
}

test('locked begin and end writes preserve scoped evidence after restart', async t => {
  const f = fixture(t);
  const before = f.journal.health(f.workspace).epoch;
  f.lock.exec('BEGIN IMMEDIATE');
  const response = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 503, getHeader() {} });
  f.journal.observe({ url: '/api/settings?secret=private', method: 'GET' }, response);
  response.emit('close');
  f.lock.exec('ROLLBACK');
  f.restart();
  const health = f.journal.health(f.workspace);
  assert.notEqual(health.epoch, before);
  assert.equal(health.lost, 2);
  assert.deepEqual(health.gaps.map(g => g.category), ["busy", "busy"]);
  assert.deepEqual(health.gaps.map(g => [g.service, g.phase, g.outcome]), [
    ['settings', 'end', 'failure'], ['settings', 'begin', 'start'],
  ]);
  assert.equal(health.gaps[0].operationId, health.gaps[1].operationId);
  assert.equal(health.gaps[0].httpStatus, 503);
  assert.ok(health.gaps.every(g => g.epoch === before && Number.isFinite(Date.parse(g.at))));
  assert.doesNotMatch(JSON.stringify(health), /private|secret|locked|sqlite/i);
  assert.equal(f.journal.health('workspace_other').lost, 0);
  await (await f.journal.background('routine'))('success');
  assert.equal(f.db.prepare('SELECT count(*) n FROM observations').get().n, 2);
  f.restart();
  assert.deepEqual(f.journal.health(f.workspace).gaps, health.gaps);
});

test('terminal marker stays bound to the workspace at begin', async t => {
  const f = fixture(t);
  const finish = await f.journal.background('accounting');
  f.store.workspaces.snapshot = () => ({ selected: { id: 'workspace_other' } });
  f.lock.exec('BEGIN IMMEDIATE');
  await finish('interrupted');
  f.lock.exec('ROLLBACK');
  f.restart();
  assert.equal(f.journal.health('workspace_other').lost, 0);
  const [gap] = f.journal.health(f.workspace).gaps;
  assert.equal(gap.operationId, f.db.prepare('SELECT operation FROM observations').get().operation);
  assert.equal(gap.outcome, 'interrupted');
  assert.equal(gap.category, 'busy');
});

test('scope failures survive restart as unattributed counts without exposing another workspace', async t => {
  const f = fixture(t);
  f.store.workspaces.snapshot = () => { throw Error('private database path'); };
  assert.equal(await f.journal.background('routine'), undefined);
  f.restart();
  const health = f.journal.health(f.workspace);
  assert.equal(health.unscoped, 1);
  assert.equal(health.lost, 1);
  assert.deepEqual(health.gaps, []);
  assert.doesNotMatch(JSON.stringify(health), /private|routine/);
});

test('unavailable gap storage degrades and retries without interrupting the job', async t => {
  const f = fixture(t);
  const sidecar = f.path + '.host-gaps.sqlite';
  mkdirSync(sidecar);
  f.lock.exec('BEGIN IMMEDIATE');
  const finish = await f.journal.background('routine');
  f.lock.exec('ROLLBACK');
  await finish('success');
  assert.equal(f.journal.health(f.workspace).durability, 'unavailable');
  rmdirSync(sidecar);
  assert.equal(f.journal.health(f.workspace).durability, 'available');
  f.restart();
  assert.equal(f.journal.health(f.workspace).lost, 1);
});

test('startup writer releases between routine journal attempts without blocking the host or repeating work', async t => {
  const root = mkdtempSync(join(tmpdir(), 'praxis-routine-'));
  const path = join(root, 'state.sqlite');
  const store = new OperationalStore(path);
  const writer = new DatabaseSync(path);
  const journal = hostEvents(store, path);
  const id = 'workspace_startup';
  t.after(() => {
    journal.close(); writer.close(); store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const request = { name: 'Startup', root, kind: 'work', mode: 'existing' };
  store.workspaces.register(store.workspaces.beginPreparation(request), { ...request, schemaVersion: 1,
    id, onboarding: { discovery: 'ready', managerInit: 'ready' } });
  let ticks = 0;
  const contend = () => {
    writer.exec('BEGIN IMMEDIATE');
    const timer = setTimeout(() => { writer.exec('ROLLBACK'); ticks++; }, 35);
    t.after(() => clearTimeout(timer));
  };
  contend();
  let runs = 0;
  let observed;
  const running = journal.runBackground('routine', async () => {
    runs++;
    observed = ticks;
    contend();
  });
  await journal.runBackground('routine', async () => { runs++; });
  await running;
  assert.equal(observed, 1, 'startup journal blocked the timer that releases the writer');
  assert.equal(runs, 1);
  assert.equal(ticks, 2);
  const rows = store.activityOperations.hostEvents(id, 0, 10).operations;
  assert.deepEqual(rows.map(row => row.outcome), ['start', 'success']);
  assert.equal(rows[0].operationId, rows[1].operationId);
  assert.equal(journal.health(id).lost, 0);
});

test('HTTP and background observations preserve the original order while a startup writer releases', async t => {
  const root = mkdtempSync(join(tmpdir(), 'praxis-http-startup-'));
  const path = join(root, 'state.sqlite');
  const store = new OperationalStore(path);
  const writer = new DatabaseSync(path);
  const journal = hostEvents(store, path);
  const id = 'workspace_startup';
  const registration = { name: 'Startup', root, kind: 'work', mode: 'existing' };
  store.workspaces.register(store.workspaces.beginPreparation(registration), { ...registration, schemaVersion: 1,
    id, onboarding: { discovery: 'ready', managerInit: 'ready' } });
  writer.exec('BEGIN IMMEDIATE');
  const release = setTimeout(() => writer.exec('ROLLBACK'), 35);
  t.after(() => {
    clearTimeout(release);
    journal.close(); writer.close(); store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const began = performance.now();
  const response = code => Object.assign(new EventEmitter(), { writableFinished: true, statusCode: code, getHeader() {} });
  const first = response(503);
  journal.observe({ url: '/api/manager/turn?private', method: 'POST' }, first);
  const second = response(200);
  journal.observe({ url: '/api/overview', method: 'GET' }, second);
  second.emit('close');
  first.emit('close');
  const elapsed = performance.now() - began;
  let runs = 0;
  const job = journal.runBackground('routine', () => { runs++; });
  await Promise.all([job, journal.runBackground('routine', () => { runs++; })]);
  await journal.drain();
  const rows = store.activityOperations.hostEvents(id, 0, 20).operations;
  assert.equal(runs, 1);
  assert.ok(elapsed < 1_000, 'HTTP telemetry blocked startup for ' + Math.round(elapsed) + ' ms');
  assert.deepEqual(rows.map(row => [row.service, row.outcome, row.httpStatus ?? undefined]), [
    ['manager', 'start', undefined], ['overview', 'start', undefined], ['overview', 'success', 200],
    ['manager', 'failure', 503], ['routine', 'start', undefined], ['routine', 'success', undefined],
  ]);
  assert.equal(rows[0].operationId, rows[3].operationId);
  assert.equal(rows[1].operationId, rows[2].operationId);
  assert.equal(rows[4].operationId, rows[5].operationId);
  assert.equal(journal.health(id).lost, 0);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
});

test('queued HTTP observations keep the selected workspace and never repeat closed work', async t => {
  const f = fixture(t);
  const recorded = [];
  const original = f.store.activityOperations.recordHostEvent;
  f.store.activityOperations.recordHostEvent = (...args) => { original(...args); recorded.push(args); };
  f.lock.exec('BEGIN IMMEDIATE');
  const response = Object.assign(new EventEmitter(), { writableFinished: false });
  f.journal.observe({ url: '/api/kanban', method: 'GET' }, response);
  f.store.workspaces.snapshot = () => ({ selected: { id: 'workspace_other' } });
  response.emit('close');
  response.emit('close');
  const beforeRelease = new Date().toISOString();
  f.lock.exec('ROLLBACK');
  await f.journal.drain();
  assert.deepEqual(recorded.map(args => [args[0], args[5]]), [[f.workspace, 'start'], [f.workspace, 'interrupted']]);
  assert.ok(recorded.every(args => args[7] <= beforeRelease));
  f.restart();
  assert.equal(f.journal.health(f.workspace).lost, 0);
  assert.equal(f.journal.health('workspace_other').lost, 0);
});

test('HTTP retry backlog is bounded and retains redacted loss evidence after restart', async t => {
  const f = fixture(t);
  const write = f.store.activityOperations.recordHostEvent;
  let attempts = 0;
  f.store.activityOperations.recordHostEvent = () => {
    attempts++;
    throw Object.assign(new Error('private data'), { errcode: 262 });
  };
  for (let i = 0; i < 129; i++) {
    const response = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 404, getHeader() {} });
    f.journal.observe({ url: '/api/workspaces/private', method: 'GET' }, response);
    response.emit('close');
  }
  assert.equal(attempts, 1, 'subsequent observations wait behind the contended write');
  f.store.activityOperations.recordHostEvent = write;
  await f.journal.drain();
  assert.equal(f.db.prepare('SELECT count(*) n FROM observations').get().n, 256);
  f.restart();
  const state = f.journal.health(f.workspace);
  assert.equal(state.lost, 2);
  assert.deepEqual(state.gaps.map(gap => [gap.outcome, gap.category]), [['failure', 'locked'], ['start', 'locked']]);
  assert.doesNotMatch(JSON.stringify(state), /private/);
});

function holdBothJournals(t) {
  const f = fixture(t);
  f.journal.health(f.workspace);
  const writer = new DatabaseSync(f.path + '.host-gaps.sqlite');
  writer.exec('BEGIN IMMEDIATE');
  t.after(() => { if (writer.isOpen) writer.close(); });
  f.store.activityOperations.recordHostEvent = () => { throw Object.assign(new Error('private data'), { errcode: 5 }); };
  const submit = (count = 135) => {
    for (let i = 0; i < count; i++) {
      const response = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 400 + i, getHeader() {} });
      f.journal.observe({ url: '/api/manager/turn?private', method: 'POST' }, response);
      response.emit('close');
    }
  };
  return { f, writer, submit };
}

test('overflow preserves the newest redacted observations in exact order after sustained contention', async t => {
  const { f, writer, submit } = holdBothJournals(t);
  submit();
  writer.close();
  await f.journal.drain();
  f.restart();
  const state = f.journal.health(f.workspace);
  assert.equal(state.lost, 270);
  assert.deepEqual(state.gaps.filter(g => g.phase === 'end').map(g => g.httpStatus),
    Array.from({ length: 50 }, (_, i) => 534 - i));
  for (let i = 0; i < 100; i += 2) assert.equal(state.gaps[i].operationId, state.gaps[i + 1].operationId);
});

test('queued loss evidence retries after unlock without a health poll or a new operation', async t => {
  const { f, writer, submit } = holdBothJournals(t);
  submit();
  writer.exec('ROLLBACK');
  const count = writer.prepare('SELECT lost FROM host_gap_counts WHERE workspace=?');
  const deadline = performance.now() + 1200;
  while (!count.get(f.workspace)?.lost && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(count.get(f.workspace)?.lost, 14);
  writer.close();
});

test('fallback locked through shutdown retains exact scoped counts across two restarts', async t => {
  const { f, writer, submit } = holdBothJournals(t);
  submit();
  f.store.workspaces.snapshot = () => ({ selected: { id: 'workspace_other' } });
  submit(1);
  const start = performance.now();
  await f.journal.drain();
  f.restart();
  assert.ok(performance.now() - start < 1800);
  writer.close();
  for (let pass = 0; pass < 2; pass++) {
    if (pass) f.restart();
    const state = f.journal.health(f.workspace);
    assert.equal(state.durability, 'available');
    assert.equal(state.lost, 270);
    assert.equal(state.gaps[0].httpStatus, 534);
    assert.equal(state.gaps.length, 100);
    assert.equal(f.journal.health('workspace_other').lost, 2);
    assert.doesNotMatch(JSON.stringify(state), /private|workspace_other/);
  }
});

test('a busy fallback journal cannot stall HTTP overflow or shutdown behind the primary store', async t => {
  const f = fixture(t);
  f.journal.health(f.workspace);
  const writer = new DatabaseSync(f.path + '.host-gaps.sqlite');
  writer.exec('BEGIN IMMEDIATE');
  f.store.activityOperations.recordHostEvent = () => { throw Object.assign(new Error('private data'), { errcode: 5 }); };
  const started = performance.now();
  const release = setTimeout(() => writer.close(), 35);
  t.after(() => clearTimeout(release));
  for (let i = 0; i < 135; i++) {
    const response = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 503, getHeader() {} });
    f.journal.observe({ url: '/api/manager/turn?private', method: 'POST' }, response);
    response.emit('close');
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 800, 'overflow stalled HTTP callbacks for ' + Math.round(elapsed) + ' ms');
  await f.journal.drain();
  assert.ok(performance.now() - started < 1800, 'background contention consumed the shutdown allowance');
  f.restart();
  const state = f.journal.health(f.workspace);
  assert.equal(state.lost, 270);
  assert.equal(state.gaps.length, 100);
  assert.equal(state.truncated, true);
  assert.equal(state.durability, 'available');
  assert.equal(state.gaps[0].httpStatus, 503);
  assert.equal(f.journal.health('workspace_other').lost, 0);
  assert.doesNotMatch(JSON.stringify(state), /private/);
});

test('a rejected routine journal write retains the category and failed outcome across restart', async t => {
  const f = fixture(t);
  f.db.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON observations
    BEGIN SELECT RAISE(ABORT,'PRIVATE-DIAGNOSTIC'); END;`);
  let runs = 0;
  await f.journal.runBackground('routine', async () => { runs++; throw Error('private routine error'); });
  f.restart();
  const health = f.journal.health(f.workspace);
  assert.equal(runs, 1);
  assert.equal(health.lost, 2);
  assert.deepEqual(health.gaps.map(g => [g.service, g.phase, g.outcome, g.category]), [
    ['routine', 'end', 'failure', 'constraint'], ['routine', 'begin', 'start', 'constraint'],
  ]);
  assert.equal(health.gaps[0].operationId, health.gaps[1].operationId);
  assert.doesNotMatch(JSON.stringify(health), /private/i);
});

test('shutdown records interrupted and finished responses once before late close callbacks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'praxis-http-shutdown-'));
  const path = join(root, 'state.sqlite');
  const id = 'workspace_shutdown';
  let store = new OperationalStore(path);
  let journal = hostEvents(store, path);
  t.after(() => {
    journal.close(); store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const request = { name: 'Shutdown', root, kind: 'work', mode: 'existing' };
  store.workspaces.register(store.workspaces.beginPreparation(request), { ...request, schemaVersion: 1,
    id, onboarding: { discovery: 'ready', managerInit: 'ready' } });
  const observe = (url, method, writableFinished, statusCode, type) => {
    const response = Object.assign(new EventEmitter(), { writableFinished, statusCode, getHeader: () => type });
    journal.observe({ url, method }, response);
    return response;
  };
  const open = [
    observe('/api/desktop/status', 'POST', false),
    observe('/api/overview?private', 'GET', false),
    observe('/api/settings', 'GET', true, 503),
    observe('/api/manager/turn', 'POST', true, 200, 'application/x-ndjson'),
  ];
  const completed = observe('/api/kanban', 'GET', true, 200);
  completed.emit('close');
  await journal.drain();
  await journal.drain();
  journal.close();
  store.close();
  for (const response of open) response.emit('close');
  store = new OperationalStore(path);
  journal = hostEvents(store, path);
  const events = store.activityOperations.hostEvents(id, 0, 20).operations;
  const expected = { desktop: 'interrupted', overview: 'interrupted', settings: 'failure', manager: 'unknown', kanban: 'success' };
  for (const [service, outcome] of Object.entries(expected)) {
    const rows = events.filter(entry => entry.service === service);
    assert.deepEqual(rows.map(row => row.outcome), ['start', outcome], service);
    assert.equal(rows[1].operationId, rows[0].operationId);
  }
  assert.equal(events.length, 10);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.equal(journal.health(id).lost, 0);
});

test('shutdown settles a contended background completion before closing the ledger', async t => {
  const f = fixture(t);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const running = f.journal.runBackground('hermes_usage', () => {
    f.lock.exec('BEGIN IMMEDIATE');
    started();
  });
  await ready;
  await new Promise(resolve => setImmediate(resolve));
  await f.journal.drain();
  await running;
  f.lock.exec('ROLLBACK');
  f.restart();
  const health = f.journal.health(f.workspace);
  assert.equal(health.lost, 1);
  const [gap] = health.gaps;
  assert.deepEqual([gap.service, gap.phase, gap.outcome, gap.category], ['hermes_usage', 'end', 'success', 'busy']);
});
