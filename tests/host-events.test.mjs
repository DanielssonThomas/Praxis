import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { hostEvents } from '../packages/approvals/dist/host-events.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'praxis-gaps-'));
  const path = join(dir, 'main.sqlite');
  const db = new DatabaseSync(path, { timeout: 10 });
  db.exec('CREATE TABLE observations(operation, outcome)');
  const lock = new DatabaseSync(path);
  const workspace = 'workspace_fixture';
  const store = {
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

test('locked begin and end writes preserve scoped evidence after restart', t => {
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
  assert.deepEqual(health.gaps.map(g => [g.service, g.phase, g.outcome]), [
    ['settings', 'end', 'failure'], ['settings', 'begin', 'start'],
  ]);
  assert.equal(health.gaps[0].operationId, health.gaps[1].operationId);
  assert.equal(health.gaps[0].httpStatus, 503);
  assert.ok(health.gaps.every(g => g.epoch === before && Number.isFinite(Date.parse(g.at))));
  assert.doesNotMatch(JSON.stringify(health), /private|secret|locked|sqlite/i);
  assert.equal(f.journal.health('workspace_other').lost, 0);
  f.journal.background('routine')('success');
  assert.equal(f.db.prepare('SELECT count(*) n FROM observations').get().n, 2);
  f.restart();
  assert.deepEqual(f.journal.health(f.workspace).gaps, health.gaps);
});

test('terminal marker stays bound to the workspace at begin', t => {
  const f = fixture(t);
  const finish = f.journal.background('accounting');
  f.store.workspaces.snapshot = () => ({ selected: { id: 'workspace_other' } });
  f.lock.exec('BEGIN IMMEDIATE');
  finish('interrupted');
  f.lock.exec('ROLLBACK');
  f.restart();
  assert.equal(f.journal.health('workspace_other').lost, 0);
  const [gap] = f.journal.health(f.workspace).gaps;
  assert.equal(gap.operationId, f.db.prepare('SELECT operation FROM observations').get().operation);
  assert.equal(gap.outcome, 'interrupted');
});

test('scope failures survive restart as unattributed counts without exposing another workspace', t => {
  const f = fixture(t);
  f.store.workspaces.snapshot = () => { throw Error('private database path'); };
  assert.equal(f.journal.background('routine'), undefined);
  f.restart();
  const health = f.journal.health(f.workspace);
  assert.equal(health.unscoped, 1);
  assert.equal(health.lost, 1);
  assert.deepEqual(health.gaps, []);
  assert.doesNotMatch(JSON.stringify(health), /private|routine/);
});

test('unavailable gap storage degrades and retries without interrupting the job', t => {
  const f = fixture(t);
  const sidecar = f.path + '.host-gaps.sqlite';
  mkdirSync(sidecar);
  f.lock.exec('BEGIN IMMEDIATE');
  const finish = f.journal.background('routine');
  f.lock.exec('ROLLBACK');
  finish('success');
  assert.equal(f.journal.health(f.workspace).durability, 'unavailable');
  rmdirSync(sidecar);
  assert.equal(f.journal.health(f.workspace).durability, 'available');
  f.restart();
  assert.equal(f.journal.health(f.workspace).lost, 1);
});
