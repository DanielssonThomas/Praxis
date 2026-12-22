import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OperationalStore } from '@praxis/state';
import { createServer as operatorServer, operator } from '../../scripts/desktop/codex-mcp.mjs';

const workspaceId = 'workspace_native_review';
const accessActions = {
  unlock_manager: 'unlocked',
  lock_manager: 'locked',
  unlock_overview: 'unlocked',
  lock_overview: 'locked',
  unlock_activity: 'unlocked',
  lock_activity: 'locked',
  kanban_unlock: 'unlocked',
  kanban_lock: 'locked',
  unlock_reports: 'unlocked',
  lock_reports: 'locked',
  unlock_workspace_registry: 'unlocked',
  unlock_provider_investigation: 'unlocked',
  unlock_jira_investigation: 'unlocked',
  kanban_open_issue: 'opened',
  pick_workspace_root: 'selected',
  exchange_desktop_presentation: 'checked',
  observe_read: 'recorded',
};
const actions = [...Object.keys(accessActions),"host_diagnostics","export_system_health","check_desktop_update","update_desktop","export_report","retry_host","setup_environment","inspect_setup","pick_hermes_worker_destination","hermes_recovery","apply_setup","setup_model_catalog","test_setup_connection","setup_codex_sign_in","open_setup_provider_page"];
const selected = { workspaceId, action: 'inspect_setup', submissionId: randomUUID() };

async function fixture(t) {
  const { desktopRequestRoutes } = await import('../../packages/shell/dist/desktop-requests.js');
  const root = mkdtempSync(join(tmpdir(), 'praxis-review-'));
  const file = join(root, 'test.db');
  let store = new OperationalStore(file);
  const token = randomUUID();
  const digest = createHash('sha256').update(token).digest('hex');
  let selection = workspaceId, revoked = false;
  const route = desktopRequestRoutes({ async nativeScope() {
    return { store, workspaceId: selection, verify() { if (revoked) throw Error('private data'); } };
  } }, digest);
  const server = createServer(async (req, res) => {
    if (req.url === '/api/workspaces') return res.end(JSON.stringify({ selected: selection ? { id: selection } : null }));
    if (!await route(req, res)) { res.writeHead(404); res.end(); }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); store.close(); rmSync(root, { force: true, recursive: true }); });
  const port = server.address().port;
  const request = operator(port, token);
  const send = input => request('desktop/requests', input);
  const owner = input => request('desktop/requests/native', input);
  return { send, owner, request, port, file,
    select(value) { selection = value; }, revoke() { revoked = true; },
    restart() { store.close(); store = new OperationalStore(file); } };
}

async function pair(t, open) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = operatorServer(createRequire(import.meta.url), open);
  const client = new Client({ name: 'desktop-test', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());
  return client;
}

test('operator discovers every reviewed setup action even while the desktop host is offline', async t => {
  const client = await pair(t, async () => { throw Error('private data'); });
  const tool = (await client.listTools()).tools.find(x => x.name === 'desktop_request');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.properties.action.enum.sort(), [...actions].sort());
  const result = await client.callTool({ name: tool.name, arguments: { kind: 'request', ...selected } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /System health|Setup/);
  assert.doesNotMatch(result.content[0].text, /private data/);
});

test('a lost review claim response leaves the operator lock in effect and the requested unlock stopped', async t => {
  for (const action of ['lock_manager', 'unlock_manager']) {
    const { f, review, status, ops } = await localReview(t, action);
    const owner = f.owner;
    f.owner = async input => {
      const result = await owner(input);
      if (input.kind === 'begin') throw Error('claim response lost');
      return result;
    };
    const start = ops.length;
    const execute = async () => { ops.push('execute'); };
    if (action === 'lock_manager') {
      await review.localLock(action, execute);
      assert.deepEqual(ops.slice(start), ['execute', 'begin']);
    } else {
      await assert.rejects(review.run(action, execute, () => 'unlocked'), /interrupted/);
      assert.deepEqual(ops.slice(start), ['begin']);
    }
    assert.equal((await status()).status, 'running');
    assert.match(review.message(), /refresh/i);
    await review.refresh(true);
    assert.equal(ops.filter(op => op === 'execute').length, action === 'lock_manager' ? 1 : 0);
    assert.ok(!ops.includes('finish'));
  }
});

test('a late cancellation or queue failure can never suppress or repeat a local lock', async t => {
  const { f, review, status } = await localReview(t, 'lock_overview');
  await f.send({ ...selected, kind: 'cancel', action: 'lock_overview' });
  let calls = 0;
  await review.localLock('lock_overview', async () => { calls++; });
  assert.equal(calls, 1);
  assert.equal((await status()).status, 'cancelled');
  assert.match(review.message(), /refresh/i);
  const started = await localReview(t, 'lock_activity');
  await started.review.localLock('lock_activity', async () => { calls++; });
  assert.equal(calls, 2);
  assert.equal((await started.status()).outcome, 'locked');
  const failed = await localReview(t, 'lock_reports');
  await assert.rejects(failed.review.localLock('lock_reports', async () => { calls++; throw Error('local failure'); }));
  assert.equal(calls, 3);
  assert.equal((await failed.status()).status, 'failed');
});

test('desktop handoffs bind one scope, never exchange private arguments and record only the named outcome', async t => {
  const f = await fixture(t);
  for (const [action, outcome] of Object.entries(accessActions)) {
    const key = { workspaceId, action, submissionId: randomUUID() };
    const input = { ...key, kind: 'request' };
    for (const extra of [{ credential: 'private' }, { directory: '/private' }, { url: 'https://example.test' }]) {
      await assert.rejects(f.send({ ...input, ...extra }), /400/);
    }
    const pending = await f.send(input);
    assert.equal(pending.status, 'pending');
    f.restart();
    assert.deepEqual(await f.send(input), pending);
    const claim = { ...key, claimId: randomUUID() };
    assert.equal((await f.owner({ ...claim, kind: 'begin' })).status, 'running');
    await assert.rejects(f.owner({ ...claim, kind: 'finish', outcome: '/private' }), /400/);
    const receipt = await f.owner({ ...claim, kind: 'finish', outcome });
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.outcome, outcome);
    assert.doesNotMatch(JSON.stringify(receipt), /private|claimId|directory|credential/);
    assert.deepEqual(await f.send({ ...key, kind: 'status' }), receipt);
    const next = { ...key, submissionId: randomUUID() };
    await f.send({ ...next, kind: 'request' });
    assert.equal((await f.send({ ...next, kind: 'cancel' })).status, 'cancelled');
    await assert.rejects(f.owner({ ...next, kind: 'begin', claimId: randomUUID() }), /409/);
  }
  f.select(null);
  await assert.rejects(f.send({ ...selected, kind: 'request', workspaceId: null, action: 'lock_manager' }), /409/);
});

test('native review survives disconnect and a restarted store without running a request twice', async t => {
  const f = await fixture(t);
  const client = await pair(t, async () => f.request);
  const call = async args => {
    const reply = await client.callTool({ name: 'desktop_request', arguments: args });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const submit = { ...selected, kind: 'request' };
  const receipt = await call(submit);
  assert.equal(receipt.status, 'pending');
  assert.match(receipt.nextAction, /review/i);
  assert.deepEqual(await call(submit), receipt);
  await assert.rejects(f.send({ ...submit, action: 'apply_setup' }), /409/);
  await assert.rejects(f.send({ ...submit, kind: 'begin' }), /400/);
  assert.equal((await f.owner({ kind: 'list' })).items.length, 1);
  const claim = { kind: 'begin', ...selected, claimId: randomUUID() };
  assert.equal((await f.owner(claim)).status, 'running');
  await assert.rejects(f.owner({ ...claim, claimId: randomUUID() }), /409/);
  await assert.rejects(f.send({ ...selected, kind: 'cancel' }), /409/);
  f.restart();
  const status = await call({ ...selected, kind: 'status' });
  assert.equal(status.status, 'running');
  assert.ok(!JSON.stringify(status).includes(claim.claimId));
  const result = { ...claim, kind: 'finish', outcome: 'ready' };
  await assert.rejects(f.owner({ ...result, claimId: randomUUID() }), /409/);
  await assert.rejects(f.owner({ ...result, outcome: 'saved' }), /400/);
  await assert.rejects(f.owner({ ...result, path: 'private' }), /400/);
  const finished = await f.owner(result);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.outcome, 'ready');
  assert.deepEqual(await f.owner(result), finished);
  assert.deepEqual(await call(submit), finished);
  await assert.rejects(f.owner(claim), /409/);
  assert.deepEqual((await f.owner({ kind: 'list' })).items, []);
});

const preview = { installedVersion: "0.1.1-preview.8.1", executableSha256: "1".repeat(64), state: "available",
  target: { version: "0.1.1-preview.9.1", revision: "a".repeat(40), installerSha256: "2".repeat(64) } };

test('only the desktop can pin an exact update for consent, with fresh checks required across disconnects', async t => {
  const f = await fixture(t);
  const target = { ...selected, action: 'update_desktop' };
  const submit = { ...target, kind: 'request' };
  const status = () => f.send({ ...target, kind: 'status' });
  await assert.rejects(f.send({ ...submit, update: preview }), /400/);
  assert.match((await f.send(submit)).nextAction, /install.*desktop/i);
  const claim = { kind: 'begin', ...target, claimId: randomUUID() };
  for (const update of [undefined, { ...preview, url: 'private' }, { ...preview, state: 'current' },
    { ...preview, target: { ...preview.target, revision: 'private' } },
    { ...preview, target: { ...preview.target, installerSha256: 'xyz' } }]) {
    await assert.rejects(f.owner({ ...claim, update }), /400/);
  }
  assert.deepEqual((await f.owner({ ...claim, update: preview })).update, preview);
  f.restart();
  const running = await status();
  assert.equal(running.status, 'running');
  assert.match(running.nextAction, /check_desktop_update/);
  assert.deepEqual(running.update, preview);
  await assert.rejects(f.owner({ ...claim, update: preview }), /409/);
  for (const outcome of ['installed', 'current', 'saved']) {
    await assert.rejects(f.owner({ ...claim, kind: 'finish', outcome }), /400/);
  }
  const attempt = { ...claim, kind: 'finish', outcome: 'installer_started' };
  const started = await f.owner(attempt);
  assert.equal(started.outcome, 'installer_started');
  assert.match(started.nextAction, /check_desktop_update/);
  assert.deepEqual(await f.owner(attempt), started);
  f.restart();
  assert.deepEqual(await f.send(submit), started);
  const check = { ...target, submissionId: randomUUID(), action: 'check_desktop_update' };
  const fresh = { installedVersion: preview.target.version, executableSha256: '9'.repeat(64), state: 'current', target: null };
  await f.send({ ...check, kind: 'request' });
  const read = { ...check, claimId: randomUUID() };
  await f.owner({ ...read, kind: 'begin', update: fresh });
  await assert.rejects(f.owner({ ...read, kind: 'finish', outcome: 'available' }), /400/);
  const observed = await f.owner({ ...read, kind: 'finish', outcome: 'current' });
  assert.deepEqual(observed.update, fresh);
  assert.notDeepEqual(observed.update, (await status()).update);
});

test('a verification refusal, an expired update and a report download cannot claim completion of an install or save', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t);
  for (const mode of ['verification_failed', 'expired', 'download_requested']) {
    const report = mode === 'download_requested';
    const target = { ...selected, submissionId: randomUUID(), action: report ? 'export_report' : 'update_desktop' };
    const claim = { ...target, claimId: randomUUID() };
    await f.send({ ...target, kind: 'request' });
    await f.owner({ ...claim, kind: 'begin', ...(!report && { update: preview }) });
    if (mode === 'expired') now += 31 * 60_000;
    if (report) await assert.rejects(f.owner({ ...claim, kind: 'finish', outcome: 'saved' }), /400/);
    const result = await f.owner({ ...claim, kind: 'finish', outcome: mode === 'expired' ? 'installer_started' : mode });
    assert.equal(result.status, report ? 'completed' : mode === 'expired' ? 'interrupted' : 'failed');
    assert.match(result.nextAction, report ? /download/i : /check_desktop_update|verification/i);
    assert.doesNotMatch(JSON.stringify(result), /private|installed successfully/);
  }
});

async function localReview(t, action, recover) {
  const { DesktopReview } = await import('../../apps/desktop/src/app/native/desktop-review.ts');
  const f = await fixture(t);
  const target = { ...selected, action };
  const ops = [];
  const review = new DesktopReview(async input => {
    ops.push(input.kind);
    return { status: 'ok', data: await f.owner(input) };
  }, recover);
  await f.send({ ...target, kind: 'request' });
  await review.refresh();
  assert.ok(review.arm(review.pending()[0]));
  const status = () => f.send({ ...target, kind: 'status' });
  return { f, review, status, ops };
}

const codexResult = (stage, attempt = 7) => ({ status: 'ok', data: { stage, attempt } });
for (const [mode, attempt, outcome] of [
  ['setup', 7, 'signed_in'], ['changed', 8, 'interrupted'], ['idle', null, 'interrupted'], ['visible', 7, 'signed_in'],
]) {
  test('desktop review recovers only its own Codex attempt on ' + mode, async t => {
    const recover = async () => codexResult(mode === 'idle' ? 'idle' : 'complete', attempt);
    const { review, status, ops } = await localReview(t, 'setup_codex_sign_in', recover);
    await review.codex({ action: 'start' }, async () => codexResult('pending'));
    assert.equal((await status()).status, 'running');
    if (mode === 'visible') await review.refresh();
    else await review.codex({ action: 'recover' }, recover);
    assert.equal(review.busy(), false);
    assert.equal((await status()).outcome, outcome);
    assert.equal(ops.filter(op => op === 'finish').length, 1);
    await review.codex({ action: 'recover' }, recover);
    assert.equal(ops.filter(op => op === 'finish').length, 1);
  });
}

test('a typed sign-in recovery error gives a safe path back to the original attempt', async t => {
  let recovery = async () => ({ status: 'error', error: { code: 'unavailable', message: 'private diagnosis' } });
  const { review, status, ops } = await localReview(t, 'setup_codex_sign_in', () => recovery());
  await review.codex({ action: 'start' }, async () => codexResult('pending'));
  await review.refresh();
  assert.match(review.message(), /unavailable.*Setup.*Refresh/i);
  assert.doesNotMatch(review.message(), /private|failed/);
  assert.equal((await status()).status, 'running');
  assert.equal(review.busy(), true);
  recovery = async () => codexResult('pending');
  await review.refresh(true);
  assert.doesNotMatch(review.message(), /unavailable/i);
  recovery = async () => codexResult('complete');
  await review.refresh(true);
  assert.equal(review.busy(), false);
  assert.equal((await status()).outcome, 'signed_in');
  assert.equal(ops.filter(op => op === 'finish').length, 1);
});

test('a persistent sign-in failure releases the review after its deadline', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { review, status, ops } = await localReview(t, 'setup_codex_sign_in', async () => ({ status: 'error' }));
  await review.codex({ action: 'start' }, async () => codexResult('pending'));
  now += 31 * 60_000;
  await review.refresh();
  assert.equal(review.busy(), false);
  assert.match(review.message(), /expired/i);
  assert.equal((await status()).status, 'interrupted');
  assert.equal(ops.filter(op => op === 'begin').length, 1);
});

test('a late sign-in error cannot overwrite a confirmed result', async t => {
  const deferred = Promise.withResolvers();
  const { review, status } = await localReview(t, 'setup_codex_sign_in', () => deferred.promise);
  await review.codex({ action: 'start' }, async () => codexResult('pending'));
  const check = review.refresh();
  await review.codex({ action: 'status', attempt: 7 }, async () => codexResult('complete'));
  deferred.reject(new Error('private'));
  await check;
  assert.equal((await status()).outcome, 'signed_in');
  assert.match(review.message(), /recorded/i);
});

test('a locked desktop review is quiet before unlock and explains lost access without showing stale requests', async () => {
  const { DesktopReview } = await import('../../apps/desktop/src/app/native/desktop-review.ts');
  const lock = { status: 'error', error: { code: 'locked', message: 'private details' } };
  const open = { status: 'ok', data: { items: [{ ...selected, status: 'pending' }] } };
  let reply = lock;
  const review = new DesktopReview(async () => reply);
  await review.refresh();
  assert.equal(review.message(), '');
  await review.refresh(true);
  assert.match(review.message(), /Settings.*Manage workspaces/i);
  assert.doesNotMatch(review.message(), /System health|private/);
  reply = open;
  await review.refresh();
  assert.equal(review.message(), '');
  assert.equal(review.arm(review.pending()[0]), true);
  reply = lock;
  await review.refresh();
  assert.equal(review.pending().length, 0);
  assert.equal(review.selection(), null);
  assert.match(review.message(), /Settings.*Manage workspaces/i);
  review.dismiss();
  await review.refresh();
  assert.equal(review.message(), '');
  reply = { status: 'error', error: { code: 'denied', message: 'private details' } };
  await review.refresh();
  assert.match(review.message(), /access|permission/i);
  assert.doesNotMatch(review.message(), /private|System health/i);
  reply = open;
  await review.refresh();
  assert.equal(review.message(), '');
  assert.equal(review.pending().length, 1);
});

test('a failed first desktop list is visible and the guidance clears on recovery', async () => {
  const { DesktopReview } = await import('../../apps/desktop/src/app/native/desktop-review.ts');
  let reply = { status: 'error', error: { code: 'unavailable', message: 'private details' } };
  const review = new DesktopReview(async () => reply);
  await review.refresh();
  assert.match(review.message(), /pending request list unavailable.*retry.*without running any requests/i);
  assert.doesNotMatch(review.message(), /private/);
  review.dismiss();
  await review.refresh();
  assert.equal(review.message(), '');
  await review.refresh(true);
  assert.match(review.message(), /unavailable/i);
  reply = { status: 'ok', data: { items: [] } };
  await review.refresh(true);
  assert.equal(review.message(), '');
});

test('desktop review stops offering receipt replay after the actual claim expires', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { review, status, ops } = await localReview(t, 'export_system_health');
  let executions = 0;
  await review.run('export_system_health', async () => { executions++; now += 31 * 60_000; }, () => 'saved');
  const expired = await status();
  assert.equal(expired.status, 'interrupted');
  assert.equal(expired.outcome, undefined);
  assert.match(review.message(), /expired/i);
  assert.doesNotMatch(review.message(), /recorded|refresh to send/i);
  await review.refresh(true);
  assert.equal(ops.filter(op => op === 'finish').length, 1);
  assert.equal(executions, 1);
});

test('malformed or mismatched stored receipts cannot expose private outcomes or a different request', async t => {
  const f = await fixture(t);
  await f.send({ ...selected, kind: 'request' });
  const db = new DatabaseSync(f.file);
  try {
    const row = JSON.parse(db.prepare('SELECT payload FROM desktop_request WHERE id=?').get(selected.submissionId).payload);
    for (const change of [{ submissionId: randomUUID() }, { actor: 'private' }, { workspaceId: 'workspace_other' },
      { status: 'private' }, { outcome: 'private' }, { status: 'completed', outcome: 'saved' },
      { status: 'running' }, { status: 'pending', claimId: randomUUID() }]) {
      db.prepare('UPDATE desktop_request SET payload=? WHERE id=?').run(JSON.stringify({ ...row, ...change }), selected.submissionId);
      const safe = error => /503/.test(error.message) && !/private/.test(error.message);
      await assert.rejects(f.send({ ...selected, kind: 'status' }), safe);
      if (['pending', 'running'].includes(change.status ?? row.status))
        await assert.rejects(f.owner({ kind: 'list' }), safe);
    }
  } finally { db.close(); }
});

test('scope, cancellation and expiry remain conservative when an operator or native response is lost', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const submit = { ...selected, kind: 'request' };
  await assert.rejects(operator(f.port, randomUUID())('desktop/requests', submit), /401/);
  await assert.rejects(f.send({ ...submit, credential: 'private' }), /400/);
  await assert.rejects(f.send({ ...submit, workspaceId: 'workspace_other' }), /409/);
  for (const action of actions) {
    const request = { ...submit, action, submissionId: randomUUID() };
    assert.equal((await f.send(request)).status, 'pending');
    assert.equal((await f.send({ ...request, kind: 'cancel' })).status, 'cancelled');
    const review = action.endsWith('desktop_update') || action === 'update_desktop' ? { update: preview } : {};
    await assert.rejects(f.owner({ ...request, kind: 'begin', claimId: randomUUID(), ...review }), /409/);
  }
  await f.send(submit);
  f.select('workspace_other');
  assert.deepEqual((await f.owner({ kind: 'list' })).items, []);
  await assert.rejects(f.owner({ ...selected, kind: 'decline' }), /409/);
  f.select(workspaceId);
  assert.equal((await f.owner({ ...selected, kind: 'decline' })).status, 'declined');
  const a = { ...submit, submissionId: randomUUID() }, b = { ...submit, submissionId: randomUUID() };
  await f.send(a);
  await f.send(b);
  await f.owner({ ...a, kind: 'begin', claimId: randomUUID() });
  now += 3_600_000;
  assert.equal((await f.send({ ...a, kind: 'status' })).status, 'interrupted');
  assert.equal((await f.send({ ...b, kind: 'status' })).status, 'expired');
  f.select(null);
  assert.equal((await f.send({ ...submit, submissionId: randomUUID(), workspaceId: null })).status, 'pending');
  f.revoke();
  await assert.rejects(f.send({ ...submit, workspaceId: null }), error => /503/.test(error.message) && !/private/.test(error.message));
});
