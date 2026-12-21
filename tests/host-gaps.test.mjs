import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HostGaps } from '../packages/approvals/dist/host-gaps.js';

const sample = (workspace = 'workspace_alpha') => ({ workspace, operationId: randomUUID(), epoch: randomUUID(),
  at: new Date().toISOString(), service: 'manager', method: 'GET', phase: 'begin', outcome: 'start' });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'praxis-gaps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'main.sqlite');
}

test('orphaned pending markers block the entire transfer, including when no counts remain', t => {
  const path = fixture(t), a = sample(), b = sample("workspace_beta");
  const pending = new HostGaps(path + '.pending');
  pending.record(a);
  pending.record(b);
  pending.close();
  const db = new DatabaseSync(path + '.pending.host-gaps.sqlite');
  try {
    for (const workspace of [b.workspace, a.workspace]) {
      db.prepare('DELETE FROM host_gap_counts WHERE workspace=?').run(workspace);
      assert.throws(() => new HostGaps(path).close(), /Incomplete host gap/);
      assert.equal(db.prepare('SELECT count(*) n FROM host_gaps').get().n, 2);
    }
    const normal = new DatabaseSync(path + '.host-gaps.sqlite');
    try { assert.equal(normal.prepare('SELECT count(*) n FROM host_gaps').get().n, 0); }
    finally { normal.close(); }
    db.exec('INSERT INTO host_gap_counts SELECT workspace, count(*) FROM host_gaps GROUP BY workspace');
    const recovered = new HostGaps(path);
    assert.deepEqual(recovered.read(a.workspace), { lost: 1, gaps: [a] });
    assert.deepEqual(recovered.read(b.workspace), { lost: 1, gaps: [b] });
    recovered.close();
  } finally { db.close(); }
});

test('pending shutdown batches merge in order once and invalid evidence is retained for recovery', t => {
  const path = fixture(t), existing = new HostGaps(path);
  const old = sample(), next = sample(), other = sample('workspace_second');
  existing.record(old);
  existing.close();
  const fallback = new HostGaps(path + '.pending');
  fallback.record(next);
  fallback.record(other);
  fallback.close();
  const db = new DatabaseSync(path + '.pending.host-gaps.sqlite');
  t.after(() => { if (db.isOpen) db.close(); });
  const update = db.prepare('UPDATE host_gaps SET payload = ? WHERE workspace = ?');
  update.run(JSON.stringify({ ...other, private: 'forbidden' }), other.workspace);
  assert.throws(() => new HostGaps(path).close(), /Invalid host gap/);
  assert.equal(db.prepare('SELECT count(*) n FROM host_gap_counts').get().n, 2);
  update.run(JSON.stringify(other), other.workspace);
  for (let pass = 0; pass < 2; pass++) {
    const recovered = new HostGaps(path);
    assert.deepEqual(recovered.read(old.workspace), { lost: 2, gaps: [next, old] });
    assert.deepEqual(recovered.read(other.workspace), { lost: 1, gaps: [other] });
    assert.equal(db.prepare('SELECT count(*) n FROM host_gap_counts').get().n, 0);
    recovered.close();
  }
  db.close();
});

test('survives main database lock and reopen with strict workspace isolation', t => {
  const path = fixture(t), main = new DatabaseSync(path);
  main.exec('CREATE TABLE data (value TEXT); BEGIN EXCLUSIVE');
  const a = sample(), b = sample('workspace_beta'), global = sample('');
  const gaps = new HostGaps(path);
  gaps.record(a); gaps.record(b); gaps.record(global); gaps.close();
  const reopened = new HostGaps(path);
  assert.deepEqual(reopened.read(a.workspace), { lost: 1, gaps: [a] });
  assert.deepEqual(reopened.read(b.workspace), { lost: 1, gaps: [b] });
  assert.deepEqual(reopened.read(''), { lost: 1, gaps: [global] });
  assert.deepEqual(reopened.read('workspace_other'), { lost: 0, gaps: [] });
  reopened.close(); main.exec('ROLLBACK'); main.close();
});

test('persists only allowlisted categories across reopen and supports old rows', t => {
  const path = fixture(t), store = new HostGaps(path), old = sample();
  const categories = ['busy', 'locked', 'constraint', 'readonly', 'full', 'io', 'unknown'];
  const entries = categories.map(category => ({ ...sample(), category }));
  store.record(old);
  for (const gap of entries) store.record(gap);
  store.close();
  const reopened = new HostGaps(path);
  try { assert.deepEqual(reopened.read(old.workspace), { lost: 8, gaps: [...entries].reverse().concat(old) }); }
  finally { reopened.close(); }
});

test('rejects category secrets on write and corrupted category values on read', t => {
  const path = fixture(t), store = new HostGaps(path), good = sample();
  const secret = 'private database path or error message';
  for (const category of [secret, '', 'BUSY', null, 1, {}, ['busy']]) {
    assert.throws(() => store.record({ ...good, category }), { message: 'Invalid host gap' });
  }
  assert.deepEqual(store.read(good.workspace), { lost: 0, gaps: [] });
  store.record(good);
  const db = new DatabaseSync(path + '.host-gaps.sqlite');
  try {
    const change = db.prepare('UPDATE host_gaps SET payload=?');
    for (const category of [secret, null, 1, {}, ['busy']]) {
      change.run(JSON.stringify({ ...good, category }));
      assert.throws(() => store.read(good.workspace), { message: 'Invalid host gap' });
    }
  } finally { db.close(); store.close(); }
});

test('rejects sensitive fields and malformed values without persisting them', t => {
  const store = new HostGaps(fixture(t)), good = sample();
  for (const bad of [ {...good, url: 'secret'}, {...good, service: 'secret'}, {...good, method: 'secret'},
    {...good, operationId: 'secret'}, {...good, epoch: 'secret'}, {...good, at: 'secret'},
    {...good, workspace: 'workspace_secret/path'}, {...good, phase: 'secret'}, {...good, outcome: 'secret'},
    {...good, httpStatus: 9999} ]) assert.throws(() => store.record(bad));
  assert.deepEqual(store.read(good.workspace), {lost: 0, gaps: []});
  store.record({...good, service:'hermes_usage', method:'BACKGROUND', httpStatus: 503});
  assert.equal(store.read(good.workspace).lost, 1);
  store.close();
});

test('rejects misfiled markers, invalid stored fields and missing retained evidence', t => {
  const path = fixture(t), gaps = new HostGaps(path), a = sample();
  gaps.record(a);
  const db = new DatabaseSync(path + '.host-gaps.sqlite');
  try {
    const change = db.prepare('UPDATE host_gaps SET payload=?');
    for (const bad of [{ ...a, workspace: 'workspace_other' }, { ...a, service: 'private' }]) {
      change.run(JSON.stringify(bad));
      assert.throws(() => gaps.read(a.workspace));
    }
    db.exec('DELETE FROM host_gaps');
    assert.throws(() => gaps.read(a.workspace));
  } finally { db.close(); gaps.close(); }
});

test('keeps latest 100 per workspace and lifetime counts in insertion order', t => {
  const path = fixture(t), store = new HostGaps(path), all = [];
  for (let i = 0; i < 105; i++) { const gap = sample(); all.push(gap); store.record(gap); }
  const other = sample('workspace_beta'); store.record(other);
  store.close(); const reopened = new HostGaps(path);
  assert.deepEqual(reopened.read('workspace_alpha'), { lost: 105, gaps: all.slice(-100).reverse() });
  assert.deepEqual(reopened.read('workspace_beta'), {lost: 1, gaps: [other]});
  reopened.close();
});
