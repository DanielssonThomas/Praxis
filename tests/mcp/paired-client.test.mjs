import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../scripts/desktop/codex-mcp.mjs';

const require = createRequire(import.meta.url);
const paired = () => import('../../scripts/desktop/praxis-client.mjs');
const workspaceId = 'workspace_client';
async function connect(t, server) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'independent-review-client', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());
  return client;
}

test('the owner can review paired permission requests over the installed MCP interface', async t => {
  const calls = [];
  const owner = await connect(t, createServer(require, async () => async (operation, input) => {
    calls.push(operation);
    if (operation === 'workspaces') return { selected: { id: workspaceId } };
    assert.deepEqual(input, { kind: 'list', workspaceId });
    return { clients: [], audit: [] };
  }));
  const r = await owner.callTool({ name: 'operate', arguments: { operation: 'mcp/clients', input: { kind: 'list', workspaceId }, workspaceId } });
  assert.ok(!r.isError, 'owner permission review must reach the host');
  assert.deepEqual(calls, ['workspaces', 'mcp/clients']);
});

test('each paired profile has a distinct durable identity without any operator credential', async t => {
  const { createProfile, loadProfile, clientServer } = await paired();
  const root = await mkdtemp(join(tmpdir(), 'praxis-identities-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const a = await createProfile(root, 'Research assistant', ['read', 'execute']);
  const b = await createProfile(root, 'Research assistant', ['read', 'execute']);
  const x = await loadProfile(root, a);
  const y = await loadProfile(root, b);
  assert.notEqual(x.credential, y.credential);
  assert.deepEqual(await loadProfile(root, a), x);
  await assert.rejects(loadProfile(root, '../operator'));
  const calls = [];
  const server = clientServer(require, x, async input => {
    calls.push(input);
    return { client: { status: 'pending', code: '15bc99de' } };
  });
  const client = await connect(t, server);
  const names = (await client.listTools()).tools.map(item => item.name);
  for (const name of ['connect', 'discover', 'delegate', 'inspect', 'decide', 'follow', 'audit']) assert.ok(names.includes(name));
  assert.ok(!names.includes('operate'));
  const status = await client.callTool({ name: 'connect', arguments: {} });
  assert.ok(!status.isError);
  assert.ok(!JSON.stringify(status).includes(x.credential));
  assert.deepEqual(calls[0], { kind: 'pair', name: x.name, requested: x.requested });
  assert.ok((await client.callTool({ name: 'discover', arguments: { workspaceId, address: 'test' } })).isError);
  assert.equal(calls.length, 1);
});

test('paired desktop review exposes bounded handoffs, never native claims or local settings', async t => {
  const { clientServer } = await paired();
  const calls = [];
  const client = await connect(t, clientServer(require, { credential: randomUUID() }, async input => {
    calls.push(input);
    return { receipt: { status: 'pending' } };
  }));
  const owner = await connect(t, createServer(require, async () => { throw Error('offline'); }));
  const actions = async session => (await session.listTools()).tools.find(tool =>
    tool.name === 'desktop_request').inputSchema.properties.action.enum.sort();
  assert.deepEqual(await actions(client), await actions(owner));
  const submit = { workspaceId, kind: 'request', submissionId: randomUUID(), action: 'pick_workspace_root' };
  const call = args => client.callTool({ name: 'desktop_request', arguments: args });
  for (const mutation of [{ kind: 'begin' }, { credential: 'private' }, { path: 'private' }, { action: 'unknown' }])
    assert.equal((await call({ ...submit, ...mutation })).isError, true);
  assert.equal(calls.length, 0);
  assert.ok(!(await call(submit)).isError);
  assert.deepEqual(calls, [{ ...submit, kind: 'desktop_request', operation: 'request' }]);
});

test('paired delegation can discover and correct invalid scope before contacting the desktop', async t => {
  const { clientServer } = await paired();
  const calls = [];
  const client = await connect(t, clientServer(require, { credential: 'example-private-value' }, async input => {
    calls.push(input);
    return { requestId: 'event_recorded' };
  }));
  const properties = (await client.listTools()).tools.find(item => item.name === 'delegate').inputSchema.properties;
  assert.equal(properties.acceptance.items.maxLength, 420);
  const args = { workspaceId, submissionId: randomUUID(), repositoryId: 'repository_x', checkoutId: 'checkout_x',
    base: 'refs/heads/main', objective: 'Check the view', ownedPaths: ['src'], acceptance: ['a'.repeat(420)] };
  for (const invalid of [{ acceptance: ['private-canary'.padEnd(421, 'x')] }, { ownedPaths: ['private-canary/../folder'] },
    { dependencies: ['private-canary\nadditional'] }]) {
    const result = await client.callTool({ name: 'delegate', arguments: { ...args, ...invalid } });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private-canary/);
  }
  assert.equal(calls.length, 0);
  assert.ok(!(await client.callTool({ name: 'delegate', arguments: args })).isError);
  assert.equal(calls.length, 1);
});

test('paired live question tools bind pagination and answer to one worker run', async t => {
  const { clientServer } = await paired();
  const calls = [];
  const client = await connect(t, clientServer(require, { credential: randomUUID() }, async input => {
    calls.push(input);
    return { questions: [] };
  }));
  const names = (await client.listTools()).tools.map(x => x.name);
  assert.ok(names.includes('questions') && names.includes('request_answer'));
  const target = { workspaceId, requestId: 'event_123', runId: '41' };
  const page = { ...target, limit: 3, before: 'event_before' };
  const answer = { ...target, submissionId: randomUUID(), questionId: 'event_456', message: 'Continue.' };
  const call = (name, args) => client.callTool({ name, arguments: args });
  for (const change of [{ runId: '0' }, { limit: 21 }, { before: 'wrong' }]) {
    assert.ok((await call('questions', { ...page, ...change })).isError);
  }
  for (const change of [{ questionId: 'wrong' }, { runId: 'wrong' }, { message: ' ' }, { message: ' Changed' }, { actor: 'operator' }]) {
    assert.ok((await call('request_answer', { ...answer, ...change })).isError);
  }
  assert.equal(calls.length, 0);
  assert.ok(!(await call('questions', page)).isError);
  assert.ok(!(await call('request_answer', answer)).isError);
  assert.deepEqual(calls, [{ kind: 'questions', ...page }, { kind: 'request_answer', ...answer }]);
});

test('paired held ticket discovery validates pagination and forwards only the selected workspace and page', async t => {
  const { clientServer } = await paired();
  const calls = [];
  const pages = [
    { workspaceId, items: [{ board: 'board_a', nativeId: 'ticket_a', title: 'Untrusted title', issueKey: 'PAX-1', readiness: 'held' }], nextOffset: 10, nextAction: 'Continue' },
    { workspaceId, items: [{ board: 'board_b', nativeId: 'ticket_b', title: 'Another title', readiness: 'held' }], nextOffset: null, nextAction: 'Choose' }
  ];
  const client = await connect(t, clientServer(require, { credential: 'example-private-value' }, async input => {
    calls.push(input);
    return pages[calls.length - 1];
  }));
  const tool = (await client.listTools()).tools.find(item => item.name === 'held_tickets');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  for (const args of [{}, { workspaceId, extra: true }, { workspaceId: 1 },
    { workspaceId, offset: '0' }, { workspaceId, offset: 0.5 }, { workspaceId, offset: -1 }, { workspaceId, offset: 1000001 },
    { workspaceId, limit: '1' }, { workspaceId, limit: 1.5 }, { workspaceId, limit: 0 }, { workspaceId, limit: 26 }]) {
    assert.ok((await client.callTool({ name: 'held_tickets', arguments: args })).isError);
  }
  assert.equal(calls.length, 0);
  for (const [args, expected, page] of [
    [{ workspaceId }, { kind: 'held_tickets', workspaceId, offset: 0, limit: 10 }, pages[0]],
    [{ workspaceId, offset: 1000000, limit: 25 }, { kind: 'held_tickets', workspaceId, offset: 1000000, limit: 25 }, pages[1]]
  ]) {
    const result = await client.callTool({ name: 'held_tickets', arguments: args });
    assert.ok(!result.isError);
    assert.deepEqual(calls.at(-1), expected);
    assert.deepEqual(JSON.parse(result.content[0].text), page);
  }
});

test('paired stop sends one exact run through the reviewed control and refuses unsafe input locally', async t => {
  const { clientServer } = await paired();
  const calls = [];
  const client = await connect(t, clientServer(require, { credential: 'example-private-value' }, async input => {
    calls.push(input);
    return { state: 'review_requested', requestId: 'event_stop_review' };
  }));
  const tool = (await client.listTools()).tools.find(item => item.name === 'request_stop');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, false);
  const args = { workspaceId, requestId: 'event_delegate_one', runId: '41', submissionId: randomUUID() };
  for (const invalid of [{ runId: 41 }, { runId: '0' }, { runId: '01' }, { runId: '9007199254740992' },
    { submissionId: 'x' }, { command: 'cancel' }, { workspaceId: null }]) {
    assert.ok((await client.callTool({ name: 'request_stop', arguments: { ...args, ...invalid } })).isError);
  }
  assert.equal(calls.length, 0);
  const result = await client.callTool({ name: 'request_stop', arguments: args });
  assert.equal(JSON.parse(result.content[0].text).requestId, 'event_stop_review');
  assert.deepEqual(calls, [{ kind: 'request_stop', ...args }]);
});

test('an independent request rediscovers the host, refuses a redirect and never replays a decision after a lost response', async t => {
  const { clientServer, clientTransport } = await paired();
  let requests = 0, port = 8000;
  const profile = { credential: 'praxis_client_' + 'a'.repeat(43), name: 'Review', requested: ['read', 'approve'] };
  const send = clientTransport(profile, async () => ++port, async (url, init) => {
    requests++;
    assert.equal(url, 'http://127.0.0.1:' + port + '/api/mcp/client');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer ' + profile.credential);
    if (requests === 1) throw new Error('Bearer ' + profile.credential);
    return Response.json({ state: 'resolved' });
  });
  const client = await connect(t, clientServer(require, profile, send));
  const requestId = 'event_' + 'b'.repeat(64), approvalId = 'approval_' + 'c'.repeat(64);
  const decision = await client.callTool({ name: 'decide', arguments: { workspaceId, requestId, approvalId, decision: 'approve' } });
  assert.ok(decision.isError);
  assert.doesNotMatch(JSON.stringify(decision), /praxis_client_/);
  assert.match(decision.content[0].text, /inspect/i);
  assert.equal(requests, 1);
  const check = await client.callTool({ name: 'inspect', arguments: { workspaceId, requestId } });
  assert.equal(JSON.parse(check.content[0].text).state, 'resolved');
  assert.equal(port, 8002);
  assert.equal(requests, 2);
  const invalid = await client.callTool({ name: 'delegate', arguments: { workspaceId, submissionId: randomUUID(), command: 'unauthorized' } });
  assert.ok(invalid.isError);
  assert.equal(requests, 2);
});
