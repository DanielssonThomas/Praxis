import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OperationalStore } from '@praxis/state';

const digest = 'a'.repeat(64), other = 'b'.repeat(64), workspace = 'workspace_one';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-client-')), path = join(dir, 'state.sqlite');
  let store = new OperationalStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const request = { name: 'One', root: dir, kind: 'work', mode: 'existing' };
  store.workspaces.register(store.workspaces.beginPreparation(request), { ...request, schemaVersion: 1,
    id: workspace, onboarding: { discovery: 'ready', managerInit: 'ready' } });
  return { get store() { return store; }, reopen() { store.close(); store = new OperationalStore(path); } };
}
const grant = (permissions = ['execute']) => ({ permissions, expiresAt: Date.now() + 60000, maxRequests: 2 });
function inside(store, fn) { return store.appendEventIf({ schemaVersion: 1, id: 'event_unused', kind: 'test.observed',
  occurredAt: '2026-01-01T00:00:00Z', subject: { kind: 'task', id: 'task_unused' } }, () => { fn(); return false; }); }

test('pairing, grants and sanitized audit are durable and versioned', t => {
  const f = fixture(t), ledger = f.store.mcpClients;
  const a = ledger.pair(workspace, digest, 'Example', ['execute', 'read']);
  assert.match(a.id, /^[a-f0-9-]{36}$/); assert.match(a.code, /^[a-f0-9]{8}$/);
  assert.equal(a.version, 1); assert.equal(a.status, 'pending'); assert.deepEqual(a.permissions, []);
  assert.deepEqual(ledger.pair(workspace, digest, 'Example', ['read', 'execute']), a);
  assert.throws(() => ledger.pair(workspace, digest, 'Changed', ['read']));
  assert.throws(() => ledger.pair('workspace_other', digest, 'Example', ['read']));
  for (const [d, n, p] of [['A'.repeat(64), 'x', []], [other, '\n', []], [other, 'x', ['read','read']], [other, 'x', ['bogus']]])
    assert.throws(() => ledger.pair(workspace, d, n, p));
  let b = ledger.update(workspace, a.id, a.version, grant(['admin']));
  assert.equal(b.status, 'granted'); assert.deepEqual(b.permissions, ['admin']);
  assert.throws(() => ledger.update(workspace, a.id, a.version, null));
  assert.throws(() => ledger.update(workspace, a.id, b.version, { ...grant(), expiresAt: Date.now() - 1 }));
  assert.throws(() => ledger.update(workspace, a.id, b.version, { ...grant(), expiresAt: Date.now() + 31 * 86400000 }));
  assert.throws(() => ledger.update(workspace, a.id, b.version, { ...grant(), maxRequests: 1001 }));
  b = ledger.pair(workspace, digest, 'Example', ['approve']);
  assert.equal(b.status, 'pending'); assert.equal(b.version, 3); assert.deepEqual(b.permissions, []);
  assert.equal(JSON.stringify([b, ledger.list(workspace), ledger.audit(workspace)]).includes(digest), false);
  assert.throws(() => ledger.note(workspace, a.id, 'private input'));
  ledger.note(workspace, a.id, 'inspected', 'event_inspected');
  for (let i=0; i<105; i++) ledger.note(workspace, a.id, 'refused');
  assert.equal(ledger.audit(workspace).length, 100);
  assert.ok(ledger.audit(workspace).every(row => Object.keys(row).every(k => ['time','clientId','version','event','requestId'].includes(k))));
  f.reopen(); assert.deepEqual(f.store.mcpClients.find(digest), b);
  const revoked = f.store.mcpClients.update(workspace, a.id, b.version, null);
  assert.equal(revoked.status, 'revoked'); assert.throws(() => f.store.mcpClients.pair(workspace, digest, 'Example', ['approve']));
  assert.throws(() => f.store.mcpClients.update(workspace, a.id, revoked.version, grant()));
});

test('bind requires transaction, enforces quota and version, and rolls back with its owner', t => {
  const f = fixture(t), store = f.store, ledger = store.mcpClients;
  const pending = ledger.pair(workspace, digest, 'Example', ['execute']);
  const client = ledger.update(workspace, pending.id, pending.version, grant());
  assert.throws(() => ledger.bind(workspace, 'event_outside', client.id, client.version));
  assert.throws(() => inside(store, () => ledger.bind(workspace, 'event_stale', client.id, pending.version)));
  assert.throws(() => inside(store, () => { ledger.bind(workspace, 'event_rollback', client.id, client.version); throw Error('rollback'); }));
  assert.equal(ledger.origin(workspace, 'event_rollback'), undefined); assert.equal(ledger.find(digest).used, 0);
  inside(store, () => ledger.bind(workspace, 'event_one', client.id, client.version));
  assert.throws(() => inside(store, () => ledger.bind(workspace, 'event_one', client.id, client.version)));
  inside(store, () => ledger.bind(workspace, 'event_two', client.id, client.version));
  assert.throws(() => inside(store, () => ledger.bind(workspace, 'event_three', client.id, client.version)));
  assert.equal(ledger.find(digest).used, 2);
  assert.equal(ledger.audit(workspace).filter(row => row.event === 'bind').length, 2);
  ledger.update(workspace, client.id, client.version, null);
  f.reopen(); assert.equal(f.store.mcpClients.origin(workspace, 'event_one'), client.id);
});

test('selected workspaces remain isolated and expired or non-execute grants cannot bind', t => {
  const f = fixture(t), store = f.store, ledger = store.mcpClients;
  const one = ledger.pair(workspace, digest, 'One client', ['execute']);
  const noExecute = ledger.update(workspace, one.id, one.version, grant(['read']));
  assert.throws(() => inside(store, () => ledger.bind(workspace, 'event_read', one.id, noExecute.version)));
  const executing = ledger.update(workspace, one.id, noExecute.version, grant());
  const now = Date.now;
  try {
    Date.now = () => executing.expiresAt;
    assert.throws(() => inside(store, () => ledger.bind(workspace, 'event_expired', one.id, executing.version)));
  } finally { Date.now = now; }
  const request = { name: 'Two', root: join(tmpdir(), 'praxis-second-fixture'), kind: 'work', mode: 'existing' };
  store.workspaces.register(store.workspaces.beginPreparation(request), { ...request, schemaVersion: 1,
    id: 'workspace_two', onboarding: { discovery: 'ready', managerInit: 'ready' } });
  assert.throws(() => ledger.pair('workspace_two', digest, 'One client', ['execute']));
  assert.throws(() => ledger.list(workspace));
  assert.throws(() => ledger.update('workspace_two', one.id, executing.version, null));
  assert.throws(() => inside(store, () => ledger.bind('workspace_two', 'event_other', one.id, executing.version)));
  assert.equal(ledger.origin('workspace_two', 'event_other'), undefined);
  assert.deepEqual(ledger.audit('workspace_two'), []);
  const two = ledger.pair('workspace_two', other, 'Two client', []);
  assert.deepEqual(ledger.list('workspace_two').map(c => c.id), [two.id]);
  store.workspaces.select(workspace);
  assert.deepEqual(ledger.list(workspace).map(c => c.id), [one.id]);
});

test('MCP clients have a lazy durable pairing ledger', () => {
  const store = new OperationalStore(':memory:');
  try { assert.ok(store.mcpClients, 'missing MCP client ledger'); }
  finally { store.close(); }
});
