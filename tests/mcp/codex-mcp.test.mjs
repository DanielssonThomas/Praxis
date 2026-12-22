import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRequire } from 'node:module';
import { createServer, operator, redact } from '../../scripts/desktop/codex-mcp.mjs';

async function connect(t, request) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(createRequire(import.meta.url), async () => request);
  const client = new Client({ name: 'praxis-test', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());
  return (name, args = {}) => client.callTool({ name, arguments: args });
}

test('Kanban request pages are bounded at the host and preserve the board total', async t => {
  const calls = [];
  const call = await connect(t, async path => {
    calls.push(path);
    return { selectedWorkspaceId: 'w', tasks: { total: 197, offset: 112, items: [{ nativeId: 'n' }], next: 120 } };
  });
  const reply = await call('read', { view: 'kanban', offset: 112, limit: 8 });
  assert.equal(JSON.parse(reply.content[0].text).tasks.total, 197);
  assert.deepEqual(calls, ['kanban?offset=112&limit=8']);
});

test('reservation guidance follows only the matching profile and changes with current readiness', async t => {
  const view = { workspaceId: 'w', availability: 'profile_required', requests: [], profile: { name: 'worker' },
    profileIssue: 'reporting_reserved', reporting: { requestId: 'event_r', reason: 'reporting_reserved', nextAction: 'private' } };
  const call = await connect(t, async path => {
    if (path === 'manager/delegation') return view;
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'activity/operations') return { workspaceId: 'w', operations: [] };
    if (path === 'activity') return [];
    if (path === 'desktop/system-health') return { checks: [] };
    return {};
  });
  const read = async () => JSON.parse((await call('state')).content[0].text);
  const busy = await read();
  assert.equal(busy.availability, 'profile_required');
  assert.equal(busy.delegation.reason, 'reporting_reserved');
  assert.match(busy.delegation.nextAction, /wait.*another/i);
  assert.doesNotMatch(JSON.stringify(busy), /private|event_r/);
  view.profileIssue = 'reporter_unavailable';
  delete view.reporting;
  const missing = await read();
  assert.equal(missing.delegation.reason, 'reporter_unavailable');
  assert.notEqual(missing.fingerprint, busy.fingerprint);
  view.profile = null;
  delete view.profileIssue;
  assert.equal((await read()).delegation.reason, 'profile_required');
  view.availability = 'ready';
  assert.equal((await read()).delegation, undefined);
  view.workspaceId = 'other';
  assert.ok((await call('state')).isError);
});

test('one board observation avoids positive worktree guidance on inconsistent or missing board evidence', async t => {
  let board = [{ id: 'board', state: 'unavailable', checkedAt: 123, detail: 'private' }];
  let state = 'unverified';
  const call = await connect(t, async path => {
    if (path === 'manager/delegation') return { workspaceId: 'w', availability: 'ready', requests: [] };
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'activity/operations') return { workspaceId: 'w', operations: [] };
    if (path === 'activity') return [];
    if (path === 'desktop/system-health') return { checks: [
      { id: 'worktrees', state, checkedAt: 123 }, ...board,
    ] };
    return {};
  });
  const read = async () => JSON.parse((await call('state')).content[0].text).checks;
  const [worktrees, unavailable] = await read();
  assert.doesNotMatch(JSON.stringify(worktrees), /are readable/);
  assert.match(worktrees.nextAction, /board/i);
  assert.match(unavailable.nextAction, /board.*refresh/i);
  assert.doesNotMatch(JSON.stringify(unavailable), /private/);
  state = 'unavailable';
  const [blocked] = await read();
  assert.match(blocked.nextAction, /workspace.*board.*refresh/i);
  assert.match(blocked.evidence, /could not confirm.*board/i);
  state = 'unverified';
  board = [];
  assert.doesNotMatch((await read())[0].evidence, /are readable/);
  board = [{ id: 'board', state: 'ready', checkedAt: 123 }];
  assert.match((await read())[0].evidence, /board are readable/);
  board.push({ id: 'board', state: 'unavailable' });
  assert.doesNotMatch((await read())[0].evidence, /are readable/);
});

test('operator health cannot infer missing configuration from a failed workspace check', async t => {
  let state = 'unavailable';
  const ids = ['workers', 'repositories', 'approvals', 'worktrees'];
  const call = await connect(t, async path => {
    if (path === 'manager/delegation') return { workspaceId: 'w', availability: 'ready', requests: [] };
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'activity/operations') return { workspaceId: 'w', operations: [] };
    if (path === 'activity') return [];
    if (path === 'desktop/system-health') return { checks: ids.map(id => ({
      id, state, checkedAt: 123, detail: 'private-diagnostic', nextAction: 'private-setup',
    })) };
    return {};
  });
  const read = async () => JSON.parse((await call('state')).content[0].text);
  const result = await read();
  assert.equal(result.checks.length, 4);
  for (const check of result.checks) {
    assert.equal(check.state, 'unavailable');
    assert.match(check.evidence, /could not confirm/i);
    assert.match(check.nextAction, /workspace.*refresh/i);
  }
  assert.doesNotMatch(JSON.stringify(result), /private|unconfigured/);
  for (state of ['unconfigured', 'ready']) {
    assert.deepEqual((await read()).checks, ids.map(id => ({ id, state, checkedAt: 123 })));
  }
});

test('Overview can request one view before paging without hiding work from existing clients', async t => {
  const paths = [];
  const call = await connect(t, async path => {
    paths.push(path);
    return { panes: [], counts: { active: 0, attention: 1, history: 2 } };
  });
  const read = await call('read', { view: 'overview', overviewView: 'attention', page: 2 });
  assert.ok(!read.isError, read.content[0].text);
  assert.equal(JSON.parse(read.content[0].text).counts.attention, 1);
  await call('read', { view: 'overview' });
  assert.equal((await call('read', { view: 'overview', overviewView: 'arbitrary' })).isError, true);
  assert.equal((await call('read', { view: 'settings', overviewView: 'attention' })).isError, true);
  assert.deepEqual(paths, ['overview?page=2&view=attention', 'overview?page=1']);
});

test('a live host observer can start at the latest page and resume without silently skipping a cursor', async t => {
  const reads = [];
  let olderHost = false;
  const call = await connect(t, async (path, body) => {
    assert.equal(path, 'activity/operations');
    reads.push(body);
    return { workspaceId: 'w', epoch: 'one', lost: 0, durability: 'available', more: false,
      ...(body.latest && !olderHost && { olderAvailable: true }),
      operations: body.latest ? [{ sequence: 19999 }, { sequence: 20000 }] : [{ sequence: body.after + 1 }] };
  });
  const args = { workspaceId: 'w', source: 'host', limit: 2 };
  const result = await call('events', { ...args, latest: true });
  assert.ok(!result.isError);
  const live = JSON.parse(result.content[0].text);
  assert.equal(live.olderAvailable, true);
  assert.equal(live.gap, false);
  assert.deepEqual(live.events.map(e => e.sequence), [19999, 20000]);
  const next = JSON.parse((await call('events', { ...args, cursor: live.cursor })).content[0].text);
  assert.equal(next.events[0].sequence, 20001);
  assert.equal(next.gap, false);
  assert.equal(reads[1].latest, undefined);
  assert.ok((await call('events', { ...args, latest: true, cursor: live.cursor })).isError);
  assert.ok((await call('events', { workspaceId: 'w', latest: true })).isError);
  assert.equal(reads.length, 2);
  olderHost = true;
  assert.ok((await call('events', { ...args, latest: true })).isError);
});

test('events never certifies zero loss while the independent journal is unavailable', async t => {
  const call = await connect(t, async () => ({ workspaceId: 'w', epoch: 'one', lost: 0,
    gap: false, more: false, operations: [], durability: 'unavailable' }));
  const result = await call('events', { workspaceId: 'w', source: 'host' });
  const view = JSON.parse(result.content[0].text);
  assert.equal(view.status, 'degraded');
  assert.match(view.warnings.join(' '), /storage unavailable/i);
});

test('events preserves durable gap evidence without rewinding the host cursor', async t => {
  const gap = { epoch: 'old', operationId: 'op', category: 'constraint', service: 'settings', method: 'GET',
    at: '2026-12-15T12:00:00Z', phase: 'end', outcome: 'failure', httpStatus: 500 };
  const call = await connect(t, async (_, body) => ({
    workspaceId: 'w', epoch: body.after ? 'next' : 'old', lost: 1, durability: 'available',
    gaps: [{ ...gap, detail: 'private' }], more: false, operations: [{ sequence: body.after + 1 }],
  }));
  const read = async cursor => JSON.parse((await call('events', { workspaceId: 'w', source: 'host', cursor })).content[0].text);
  const first = await read();
  const next = await read(first.cursor);
  assert.equal(next.status, 'degraded');
  assert.equal(next.events[0].sequence, 2);
  assert.equal(next.snapshot.durability, 'available');
  assert.deepEqual(next.snapshot.gaps, [gap]);
  assert.doesNotMatch(JSON.stringify(next), /private/);
});

test('events identifies host restarts, retained evidence and lost observations', async t => {
  let epoch = 'a';
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    assert.equal(body.source, 'host');
    return { workspaceId: 'w', epoch, lost: epoch === 'a' ? 0 : 1, more: false,
      operations: [{ sequence: body.after + 1, outcome: 'failure', service: 'settings' }] };
  });
  const args = { workspaceId: 'w', source: 'host' };
  const first = JSON.parse((await call('events', args)).content[0].text);
  assert.equal(first.status, 'observed');
  epoch = 'b';
  const next = JSON.parse((await call('events', { ...args, cursor: first.cursor })).content[0].text);
  assert.equal(next.events[0].sequence, 2);
  assert.equal(next.status, 'degraded');
  assert.match(next.warnings.join(' '), /restart/i);
  assert.equal(next.snapshot.lost, 1);
});

test('events resumes exact attempts, reports stale heartbeats and isolates cursors', async t => {
  let runId = '7', workspace = 'w', revoked = false;
  const request = async (path, body) => {
    if (revoked) throw Error('private');
    if (path === 'workspaces') return { selected: { id: workspace } };
    if (path === 'activity/operations') return { workspaceId: 'w', operations: body.after ? [] :
      [{ sequence: '5', kind: 'failure', attempt: 1, details: { reason: 'cancelled' } }], more: false };
    if (path === 'manager/delegation' && body.kind === 'telemetry') return {
      workspaceId: 'w', requestId: 'r', runId, status: 'observed', stage: 'running',
      heartbeatAt: '2020-01-01T00:00:00Z', more: false,
      transitions: [{ sequence: 4, verification: 'review_required', attempt: 1 }],
      events: body.after ? [] : [{ sequence: 10, tool: 'terminal', at: '2020-01-01T00:00:00Z', outcome: 'unknown', content: 'private' }],
    };
    throw Error('private');
  };
  const call = await connect(t, request);
  const args = { workspaceId: 'w', requestId: 'r' };
  const read = async (params, client = call) => {
    const result = await client('events', params);
    assert.ok(!result.isError, result.content[0].text);
    assert.doesNotMatch(result.content[0].text, /private/);
    return JSON.parse(result.content[0].text);
  };
  const first = await read(args);
  assert.equal(first.status, 'stale');
  assert.equal(first.snapshot.transitions[0].verification, 'review_required');
  assert.equal(first.events[0].tool, 'terminal');
  const next = { ...args, cursor: first.cursor };
  assert.deepEqual((await read(next)).events, []);
  const other = await connect(t, request);
  assert.equal((await read(next, other)).gap, true);
  runId = '8';
  const replacement = await read(next);
  assert.equal(replacement.gap, true);
  assert.equal(replacement.events.length, 1);
  const history = await read({ workspaceId: 'w' });
  assert.equal(history.events[0].details.reason, 'cancelled');
  assert.deepEqual((await read({ workspaceId: 'w', cursor: history.cursor })).events, []);
  revoked = true;
  assert.equal((await call('events', next)).isError, true);
  revoked = false;
  workspace = 'other';
  assert.equal((await call('events', next)).isError, true);
});

test('an unavailable source is not an idle workspace', async t => {
  const call = await connect(t, async path => {
    if (path === 'activity') throw Error('private crash output');
    if (path === 'manager/delegation') return { requests: [], workspaceId: 'w' };
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'desktop/system-health') return { checks: [] };
    if (path === 'activity/operations') return { operations: [], workspaceId: 'w' };
    return {};
  });
  const result = await call('state');
  assert.match(result.content[0].text, /degraded/);
  assert.match(result.content[0].text, /activity/);
  assert.doesNotMatch(result.content[0].text, /private crash/);
});

test('wrong workspace or unknown routes cannot submit a decision', async t => {
  const paths = [];
  const call = await connect(t, async path => {
    paths.push(path);
    return { selected: { id: 'w' } };
  });
  assert.equal((await call('operate', { operation: 'activity/decision', workspaceId: 'other', input: {} })).isError, true);
  assert.equal((await call('operate', { operation: '../outside', workspaceId: 'w', input: {} })).isError, true);
  assert.deepEqual(paths, ['workspaces']);
});

test('Jira mirror sends one boolean per explicit setting and leaves other operator inputs intact', async t => {
  const writes = [];
  const call = await connect(t, operator(1234, 'test-operator', async (url, { method, body }) => {
    const path = new URL(url).pathname;
    if (path === '/api/workspaces') return Response.json({ selected: { id: 'w' } });
    writes.push([path, method, JSON.parse(body)]);
    return Response.json({ saved: true });
  }));
  const operation = 'provider-investigation/jira/mirror';
  for (const enabled of [false, true]) {
    const result = await call('operate', { operation, workspaceId: 'w', input: { enabled } });
    assert.ok(!result.isError);
  }
  await call('operate', { operation: 'settings/theme', workspaceId: 'w', input: { theme: 'light' } });
  assert.deepEqual(writes, [
    ['/api/' + operation, 'POST', false], ['/api/' + operation, 'POST', true],
    ['/api/settings', 'PATCH', { theme: 'light' }],
  ]);
});

test('Jira mirror refuses ambiguous settings and stale workspace selection before sending a write', async t => {
  const writes = [];
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    writes.push(body);
    return {};
  });
  const send = (input, workspaceId = 'w') => call('operate', { operation: 'provider-investigation/jira/mirror', workspaceId, input });
  for (const input of [{}, { enabled: null }, { enabled: 'false' }, { enabled: 1 }, { enabled: false, extra: true }]) {
    const result = await send(input);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /enabled.*true.*false/i);
  }
  assert.equal((await send({ enabled: true }, 'other')).isError, true);
  assert.equal((await send({ enabled: true, workspaceId: 'other' })).isError, true);
  assert.deepEqual(writes, []);
});

test('ordinary Manager turn rejects redundant nested workspace with correction guidance', async t => {
  const turns = [];
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    assert.equal(path, 'manager/turn');
    turns.push(body);
    if (Object.hasOwn(body, 'workspaceId')) throw new Error('Invalid Manager turn input.');
    return { turnId: 'turn_one', status: 'accepted' };
  });
  const input = { prompt: 'Hello Manager', turnId: 'turn_one' };
  const rejected = await call('operate', {
    operation: 'manager/turn', workspaceId: 'w', input: { ...input, workspaceId: 'w' },
  });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /remove.*input\.workspaceId/i);
  assert.match(rejected.content[0].text, /keep.*(outer|top.level).*workspaceId/i);
  assert.doesNotMatch(rejected.content[0].text, /setup.*fail|initializ.*fail/i);
  assert.equal(turns.length, 0);
  const corrected = await call('operate', { operation: 'manager/turn', workspaceId: 'w', input });
  assert.ok(!corrected.isError, corrected.content[0].text);
  assert.equal(JSON.parse(corrected.content[0].text).turnId, 'turn_one');
  assert.deepEqual(turns, [input]);
});

test('Manager turns keep explicit initialization scoped and separate from ordinary prompts', async t => {
  const turns = [];
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    assert.equal(path, 'manager/turn');
    turns.push(body);
    return { status: 'accepted' };
  });
  const send = (input, workspaceId = 'w') => call('operate', { operation: 'manager/turn', workspaceId, input });
  const init = { prompt: '/init', turnId: 'turn_one', workspaceId: 'w', intent: 'initial' };
  for (const change of [{ workspaceId: 'other' }, { prompt: 'ordinary' }, { prompt: '/init again' },
    { prompt: 123 }, { intent: 'wrong' }, { intent: undefined }, { workspaceId: undefined },
    { returnAfterAcceptance: true }]) {
    const candidate = { ...init, ...change };
    for (const key of Object.keys(change)) if (change[key] === undefined) delete candidate[key];
    const rejected = await send(candidate);
    assert.equal(rejected.isError, true, JSON.stringify(change));
    assert.match(rejected.content[0].text, /workspace|\/init/i);
  }
  assert.equal((await send(init, 'other')).isError, true);
  assert.deepEqual(turns, []);
  const refresh = { ...init, intent: 'refresh' };
  const lookup = { kind: 'inspect_turn', turnId: 'turn_one' };
  for (const input of [init, refresh, lookup]) {
    const accepted = await send(input);
    assert.ok(!accepted.isError, accepted.content[0].text);
  }
  assert.deepEqual(turns, [init, refresh, lookup]);
});

test('a lost approval response identifies the read-only recovery step without a second write', async () => {
  let calls = 0;
  const request = operator(1234, 'private', async () => { calls++; throw Error('private'); });
  await assert.rejects(request('activity/decision', {
    requestId: 'event_123', approvalId: 'approval_456', decision: 'approve', returnAfterAcceptance: true,
  }), error => {
    assert.match(error.message, /activity\/inspect.*original requestId/i);
    assert.doesNotMatch(error.message, /private|approval_456/);
    return true;
  });
  assert.equal(calls, 1);
});

test('operator never follows a redirect or retries a write', async () => {
  let calls = 0;
  const request = operator(1234, 'private', async (url, options) => {
    calls++;
    assert.equal(url, 'http://127.0.0.1:1234/api/activity/decision');
    assert.equal(options.redirect, 'error');
    return Response.json({ error: 'failed' }, { status: 409 });
  });
  await assert.rejects(request('activity/decision', {}), /409/);
  assert.equal(calls, 1);
});

test('hide credentials while preserving usage counts', () => {
  const result = redact({ tokenDigest: 'secret', headers: { Authorization: 'secret' },
    output: 'Bearer sensitivevalue', inputTokens: 123 });
  assert.doesNotMatch(JSON.stringify(result), /secret|sensitivevalue/);
  assert.equal(result.inputTokens, 123);
});
test('state distinguishes the scope of health checks, connection loss and recovery', async t => {
  let state = 'ready', checkedAt = 1700000000, active = false;
  const call = await connect(t, async path => {
    if (path === 'desktop/system-health') return { checks: [
      { id: 'manager', state, checkedAt }, { id: 'workers', state: 'ready', checkedAt },
      ...['provider', 'worktrees', 'repositories'].map(id => ({ id, state: 'unverified', checkedAt })),
      { id: 'sync', state: 'stale', checkedAt, observedAt: 1600000000, raw: 'private' },
    ] };
    if (path === 'manager/delegation') return { workspaceId: 'w', availability: 'ready',
      requests: active ? [{ requestId: 'r', stage: 'running' }] : [] };
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'activity/operations') return { workspaceId: 'w', operations: [] };
    if (path === 'activity') return [];
    return {};
  });
  const read = async () => JSON.parse((await call('state')).content[0].text);
  const idle = await read();
  assert.equal(idle.status, 'degraded');
  assert.equal(idle.checks[2].checkedAt, checkedAt);
  assert.match(idle.checks[2].evidence, /Manager/);
  assert.match(idle.checks[3].evidence, /board/i);
  assert.match(idle.checks[4].evidence, /24/);
  for (const check of idle.checks.filter(row => row.state === 'unverified')) assert.ok(check.nextAction);
  assert.equal(idle.checks[5].observedAt, 1600000000);
  assert.doesNotMatch(JSON.stringify(idle), /private/);
  checkedAt++;
  assert.equal((await read()).fingerprint, idle.fingerprint, 'a newer check time alone is not a state change');
  active = true;
  state = 'unavailable';
  const outage = await read();
  assert.equal(outage.checks[0].state, 'unavailable');
  assert.match(outage.checks[0].nextAction, /Manager/);
  assert.equal(outage.checks[2].state, 'unverified');
  state = 'ready';
  const restored = await read();
  assert.equal(restored.checks[0].state, 'ready');
  assert.equal(restored.recentAttemptCounts.running, 1);
  assert.equal(restored.checks[2].state, 'unverified');
});

test('state exposes failed attempts, health warnings and operation outcomes', async t => {
  const call = await connect(t, async path => {
    if (path === 'desktop/system-health') return { checks: [{ id: 'provider', state: 'unverified' }] };
    if (path === 'manager/delegation') return { workspaceId: 'w', availability: 'ready',
      requests: [{ requestId: 'r', stage: 'invalidated', approvalReason: 'Worker unavailable' }] };
    if (path === 'activity/operations') return { workspaceId: 'w', operations: [{ sequence: '2', kind: 'failure', nextAction: 'Reconnect' }] };
    if (path === 'activity') return [];
    if (path === 'workspaces') return { selected: { id: 'w' } };
    return {};
  });
  const result = JSON.parse((await call('state')).content[0].text);
  assert.equal(result.status, 'degraded');
  assert.equal(result.latestAttempts[0].reason, 'Worker unavailable');
  assert.equal(result.recentOperations[0].nextAction, 'Reconnect');
});

test('each call observes a new host or revoked connection without replay', async t => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  let current = 1;
  const server = createServer(createRequire(import.meta.url), async () => {
    if (!current) throw Error('private');
    return async () => ({ version: current });
  });
  const client = new Client({ name: 'reconnect', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const read = () => client.callTool({ name: 'read', arguments: { view: 'desktop/status' } });
  assert.equal(JSON.parse((await read()).content[0].text).version, 1);
  current++;
  assert.equal(JSON.parse((await read()).content[0].text).version, 2);
  current = 0;
  assert.equal((await read()).isError, true);
});

test('standalone operator stop binds a review to the original worker and never approves or retries', async t => {
  const calls = [];
  const input = { workspaceId: 'w', requestId: 'event_original', runId: '41', submissionId: crypto.randomUUID() };
  const expected = { status: 'review_requested', workspaceId: 'w', requestId: 'event_stop_review',
    delegationId: 'event_original', runId: '41', nativeId: 't_00000042', nextAction: 'Inspect Activity.' };
  let reply = expected;
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    assert.equal(path, 'manager/delegation');
    calls.push(body);
    return reply;
  });
  const review = await call('request_stop', input);
  assert.ok(!review.isError, review.content[0].text);
  assert.deepEqual(JSON.parse(review.content[0].text), expected);
  for (const invalid of [{ decision: 'approve' }, { workspaceId: 'other' }, { runId: '041' },
    { runId: '9007199254740992' }, { submissionId: '' }]) {
    assert.ok((await call('request_stop', { ...input, ...invalid })).isError);
  }
  assert.deepEqual(calls, [{ kind: 'request_stop', ...input }]);
  for (const change of [{ runId: '42' }, { delegationId: 'event_elsewhere' }, { status: 'stopped' },
    { workspaceId: 'other' }, { requestId: input.requestId }, { nativeId: '' }]) {
    reply = { ...expected, ...change };
    const before = calls.length;
    const rejected = await call('request_stop', input);
    assert.ok(rejected.isError);
    assert.match(rejected.content[0].text, /Activity/);
    assert.equal(calls.length, before + 1);
  }
});

test('standalone operator stop withholds a receipt when the workspace changes during admission', async t => {
  let selected = 'w', sent = 0;
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: selected } };
    assert.equal(path, 'manager/delegation');
    sent++;
    selected = 'other';
    return { status: 'review_requested', workspaceId: 'w', requestId: 'event_stop_review',
      delegationId: body.requestId, runId: body.runId, nativeId: 't_00000042' };
  });
  const reply = await call('request_stop', { workspaceId: 'w', requestId: 'event_original',
    runId: '41', submissionId: crypto.randomUUID() });
  assert.equal(sent, 1);
  assert.ok(reply.isError);
  assert.match(reply.content[0].text, /Activity/);
  assert.doesNotMatch(reply.content[0].text, /event_stop_review|t_00000042/);
});

test('questions and request_answer bind each read or proposal to a live workspace and run', async t => {
  const calls = [];
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    assert.equal(path, 'manager/delegation');
    calls.push(body);
    return body.kind === 'questions'
      ? { workspaceId: 'w', requestId: 'r', runId: '119', questions: [], nextBefore: 'event_older' }
      : { status: 'review_requested', requestId: 'event_reply' };
  });
  const scope = { workspaceId: 'w', requestId: 'r', runId: '119' };
  const first = await call('questions', scope);
  assert.ok(!first.isError, first.content[0].text);
  const before = JSON.parse(first.content[0].text).nextBefore;
  assert.equal(before, 'event_older');
  await call('questions', { ...scope, before, limit: 3 });
  const reply = { ...scope, questionId: 'event_question', message: 'Continue within scope.',
    submissionId: '62ce498b-86a8-459e-a56e-297e85a6a7b3' };
  assert.ok((await call('request_answer', { ...reply, workspaceId: 'wrong' })).isError);
  assert.ok((await call('request_answer', { ...reply, decision: 'approve' })).isError);
  assert.deepEqual(JSON.parse((await call('request_answer', reply)).content[0].text),
    { status: 'review_requested', requestId: 'event_reply' });
  assert.deepEqual(calls, [{ kind: 'questions', ...scope, limit: 10 },
    { kind: 'questions', ...scope, before, limit: 3 }, { kind: 'request_answer', ...reply }]);
});

test('a lost Manager history response gives read-only recovery through the SDK', async t => {
  const calls = [];
  let refusal = false;
  const read = operator(1234, 'private-operator', async (url, options) => {
    calls.push([new URL(url).pathname, options.method]);
    if (refusal) return Response.json({ error: 'Manager history access was refused. Check System health.' }, { status: 503 });
    throw new Error('private history failure');
  });
  const call = await connect(t, read);
  const lost = await call('read', { view: 'manager/turn' });
  assert.equal(lost.isError, true);
  assert.match(lost.content[0].text, /history.*reconnect.*without resending/i);
  assert.doesNotMatch(lost.content[0].text, /private|token/);
  refusal = true;
  const refused = await call('read', { view: 'manager/turn' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /HTTP 503.*access.*System health/i);
  assert.deepEqual(calls, [['/api/manager/turn', 'GET'], ['/api/manager/turn', 'GET']]);
});

test('a dropped Manager stream explains exact status recovery without leaking the prompt', async () => {
  let posts = 0;
  const request = operator(1234, 'private-operator', async () => {
    posts++;
    throw new Error('transport failed');
  });
  await assert.rejects(request('manager/turn', { prompt: 'private prompt', turnId: 'original' }), error => {
    assert.match(error.message, /manager_turn_status.*original turn ID.*do not resubmit/i);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(posts, 1);
});

test('Manager status is scoped to the selected workspace and never repeats the prompt', async t => {
  const requests = [];
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    requests.push({ path, body });
    return { turnId: 'original', runId: 'run_one', status: 'running', nextAction: 'Inspect the same turn again.' };
  });
  const target = { workspaceId: 'w', turnId: 'original' };
  assert.ok((await call('manager_turn_status', { ...target, workspaceId: 'other' })).isError);
  assert.ok((await call('manager_turn_status', { ...target, prompt: 'new input' })).isError);
  const result = await call('manager_turn_status', target);
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(JSON.parse(result.content[0].text).runId, 'run_one');
  assert.deepEqual(requests, [{ path: 'manager/turn', body: { kind: 'inspect_turn', turnId: 'original' } }]);
  assert.ok((await call('manager_turn_status', { ...target, turnId: 'changed' })).isError);
});

test('delegate identifies the request rules for paths and Git refs before submission', async t => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(createRequire(import.meta.url), async () => assert.fail('help must be local'));
  const client = new Client({ name: 'praxis-help', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const tool = (await client.listTools()).tools.find(item => item.name === 'delegate');
  assert.match(tool.inputSchema.properties.ownedPaths.description, /trailing slash/i);
  assert.match(tool.inputSchema.properties.base.description, /refs\/heads/);
  const fields = tool.inputSchema.properties;
  for (const [field, length, count] of [['acceptance', 420, 12], ['ownedPaths', 250, 24],
    ['dependencies', 270, 8], ['uncertainties', 270, 8]]) {
    assert.equal(fields[field].items.maxLength, length);
    assert.equal(fields[field].maxItems, count);
  }
  assert.match(fields.acceptance.description, /single.line/i);
  assert.match(fields.acceptance.description, /420/);
});

test('delegate diagnoses each invalid item without disclosure or a workspace or Activity call', async t => {
  const paths = [];
  const call = await connect(t, async path => {
    paths.push(path);
    return path === 'workspaces' ? { selected: { id: 'w' } } : { created: { requestId: 'approved-later' } };
  });
  const base = { workspaceId: 'w', submissionId: crypto.randomUUID(), repositoryId: 'repo', checkoutId: 'checkout',
    base: 'refs/heads/main', objective: 'Check the view', ownedPaths: ['tests'], acceptance: ['a'.repeat(420)] };
  for (const [name, invalid, hint] of [
    ['acceptance', ['ok', 'private-canary'.padEnd(421, 'x')], /420/],
    ['acceptance', ['ok', 'private-canary'.padEnd(424, 'x')], /420/],
    ['acceptance', ['ok', 'private-canary\nsecond'], /single.line/i],
    ['ownedPaths', ['ok', 'private-canary/../folder'], /relative|segment/i],
    ['dependencies', ['ok', 'private-canary'.padEnd(271, 'x')], /270/],
    ['uncertainties', ['ok', 'private-canary'.padEnd(271, 'x')], /270/],
  ]) {
    const result = await call('delegate', { ...base, [name]: invalid });
    assert.equal(result.isError, true);
    const message = result.content[0].text;
    assert.ok(message.includes(name));
    assert.match(message, /\b1\b/); // SDK paths use zero-based indices.
    assert.match(message, hint);
    assert.doesNotMatch(message, /private-canary/);
  }
  assert.deepEqual(paths, []);
  assert.ok(!(await call('delegate', base)).isError);
  assert.deepEqual(paths, ['workspaces', 'manager/delegation']);
});

test('delegate preserves the exact submission and only requests approval', async t => {
  const writes = [];
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    writes.push({ path, body });
    return { created: { requestId: 'r' } };
  });
  const input = { workspaceId: 'w', submissionId: crypto.randomUUID(), repositoryId: 'repo', checkoutId: 'checkout',
    base: 'refs/heads/main', objective: 'Check the view', acceptance: ['Check empty state'], ownedPaths: ['tests'],
    dependencies: [], uncertainties: [] };
  assert.deepEqual(JSON.parse((await call('delegate', input)).content[0].text), { requestId: 'r' });
  assert.deepEqual(writes, [{ path: 'manager/delegation', body: { kind: 'create', ...input } }]);
  const gitTask = { ...input, submissionId: crypto.randomUUID(), requiresTerminalGit: true };
  const review = await call('delegate', gitTask);
  assert.ok(!review.isError, review.content[0].text);
  assert.deepEqual(writes[1], { path: 'manager/delegation', body: { kind: 'create', ...gitTask } });
  assert.ok((await call('delegate', { ...gitTask, requiresTerminalGit: 'yes' })).isError);
  assert.equal(writes.length, 2);
});

test('follow exposes Overview source failures with surviving panes and clears on healthy empty refresh', async t => {
  const sources = { codex: 'available', worktrees: 'unavailable', observedAt: '2026-12-15T10:00:00.000Z' };
  const view = { page: { number: 1, count: 1 }, sources, panes: [
    { task: { id: 't' }, runtime: { snapshot: { status: 'blocked' } } }
  ] };
  const call = await connect(t, async path => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'manager/delegation') return { workspaceId: 'w', requests: [] };
    if (path === 'kanban') return { selectedWorkspaceId: 'w', tasks: [] };
    if (path === 'overview?page=1') return view;
    throw Error('unexpected');
  });
  const read = async () => JSON.parse((await call('follow')).content[0].text);
  const partial = await read();
  assert.equal(partial.status, 'degraded');
  assert.match(partial.warnings.join(' '), /worktrees unavailable.*Refresh/);
  assert.equal(partial.workers.items[0].taskId, 't');
  assert.deepEqual(partial.sourceHealth, [{ page: 1, ...sources }]);
  sources.worktrees = 'unconfigured';
  view.panes = [];
  assert.equal((await read()).status, 'observed');
  sources.worktrees = 'private diagnostic';
  const invalid = await read();
  assert.equal(invalid.status, 'degraded');
  assert.doesNotMatch(JSON.stringify(invalid), /private diagnostic/);
});

test('the exact blocked attempt carries one diagnostic through state, follow and worker events', async t => {
  const attemptDetail = 'Worker run 95 blocked. Cause unknown. Review the evidence before requesting another attempt.';
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'kanban?counts=1') return { selectedWorkspaceId: 'w', counts: {} };
    if (path === 'overview?page=1&taskId=t') return { page: { number: 1, count: 1 }, panes: [] };
    if (path === 'activity/operations') return { workspaceId: 'w', operations: [] };
    if (path === 'manager/delegation') {
      const item = { requestId: 'r', taskId: 't', sessionId: 's', stage: 'blocked', attemptDetail };
      return body.kind === 'telemetry'
        ? { workspaceId: 'w', ...item, runId: '95', events: [], more: false, status: 'observed' }
        : { workspaceId: 'w', availability: 'ready', requests: [item] };
    }
    if (path === 'activity') return [];
    return {};
  });
  const read = async (tool, args) => JSON.parse((await call(tool, args)).content[0].text);
  assert.equal((await read('follow', { taskId: 't' })).workers.items[0].reason, attemptDetail);
  assert.equal((await read('state', {})).latestAttempts[0].reason, attemptDetail);
  assert.equal((await read('events', { workspaceId: 'w', requestId: 'r' })).snapshot.reason, attemptDetail);
});

test('follow reports blocked reasons beyond the first page and missing observations', async t => {
  const request = async path => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'kanban') return { selectedWorkspaceId: 'w', tasks: [{ nativeId: 'n', status: 'running' }] };
    if (path === 'overview?page=1') return { page: { number: 1, count: 2 }, panes: [] };
    if (path === 'overview?page=2') return { page: { number: 2, count: 2 }, panes: [
      { task: { id: 't' }, runtime: { snapshot: { status: 'blocked', output: { text: 'Missing file tool' } } } }
    ] };
    throw Error('unexpected');
  };
  const call = await connect(t, request);
  const view = JSON.parse((await call('follow')).content[0].text);
  assert.equal(view.workers.items[0].reason, 'Missing file tool');
  assert.equal(view.board.running, 1);
  assert.equal(view.status, 'degraded');
  assert.match(view.warnings.join(' '), /empty page/);
});

test('Manager terminal failures cannot disappear behind paged progress snapshots', async () => {
  const request = operator(1234, 'private', async () => new Response(
    '{"kind":"snapshot","snapshot":{"status":"running"}}\n{"kind":"error","message":"Output interrupted"}\n',
    { headers: { 'content-type': 'application/x-ndjson' } }));
  await assert.rejects(request('manager/turn', {}), /Output interrupted/);
});

test('a lost workspace or status GET rediscovers the same granted desktop once', async t => {
  const { connectDesktop } = await import('../../scripts/desktop/codex-mcp.mjs');
  for (const route of ['workspaces', 'desktop/status']) {
    let calls = 0, discovery = 0, grants = 0;
    const request = await connectDesktop(async () => { discovery++; return { stdout: '1234' }; },
      async () => { grants++; return 'a'.repeat(43); }, async (url, options) => {
        assert.equal(options.method, 'GET');
        assert.equal(url, 'http://127.0.0.1:1234/api/' + route);
        if (!calls++) return { async text() { throw new Error('private crash output'); } };
        return Response.json({ selected: { id: 'moved' } });
      });
    if (route === 'workspaces') {
      const call = await connect(t, request);
      const result = await call('events', { workspaceId: 'original', requestId: 'r' });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /workspace/i);
    } else assert.equal((await request(route)).selected.id, 'moved');
    assert.deepEqual([discovery, grants, calls], [2, 2, 2]);
  }
});

test('read recovery fails closed on rotation, prolonged loss, revoked access, and explicit refusal', async () => {
  const { connectDesktop } = await import('../../scripts/desktop/codex-mcp.mjs');
  for (const kind of ['host', 'grant', 'revoked', 'twice', 'refused', 'lost refusal']) {
    let discovery = 0, calls = 0;
    const request = await connectDesktop(async () => ({ stdout: ++discovery === 2 && kind === 'host' ? '1235' : '1234' }),
      async () => {
        if (discovery === 2 && kind === 'revoked') throw Error('private path');
        return (kind === 'grant' && discovery === 2 ? 'b' : 'a').repeat(43);
      }, async () => {
        calls++;
        if (kind === 'refused') return Response.json({ error: 'Access denied' }, { status: 403 });
        if (kind === 'lost refusal') return { ok: false, async text() { throw Error('private crash output'); } };
        throw Error('private crash output');
      });
    await assert.rejects(request('workspaces'), error =>
      (kind === 'refused' ? /403/ : /reconnect/i).test(error.message) &&
      !/unconfirmed|private/i.test(error.message));
    const refused = kind === 'refused' || kind === 'lost refusal';
    assert.deepEqual([discovery, calls], [refused ? 1 : 2, kind === 'twice' ? 2 : 1]);
  }
});

test('a lost decision is never resubmitted and unrelated reads never claim an uncertain write', async () => {
  let calls = 0;
  const request = operator(1234, 'private', async () => { calls++; throw Error('private detail'); });
  await assert.rejects(request('activity/decision', { approvalId: 'a' }), /outcome unconfirmed.*activity\/inspect/i);
  await assert.rejects(request('overview'), error => /read/i.test(error.message) && !/private|unconfirmed/i.test(error.message));
  assert.equal(calls, 2);
});

test('desktop discovery distinguishes missing app, host, listener and timeout without exposing diagnostics', async () => {
  const { connectDesktop } = await import('../../scripts/desktop/codex-mcp.mjs');
  for (const [failure, expected] of [
    [{ code: 21 }, /Praxis Desktop is not running/],
    [{ code: 22 }, /multiple installed Praxis Desktop processes/],
    [{ code: 23 }, /unique bundled host/],
    [{ code: 24 }, /unique loopback listener/],
    [{ killed: true }, /discovery timed out/],
    [{ code: 1 }, /discovery failed/],
  ]) {
    await assert.rejects(connectDesktop(async () => {
      throw Object.assign(new Error('private crash output'), failure);
    }), error => expected.test(error.message) && !error.message.includes('private crash'));
  }
});

test('targeted follow skips unrelated pages and reads the exact receipt after a failed board observation', async t => {
  const calls = [];
  let installed = false, switched = false;
  const call = await connect(t, async (path, body) => {
    calls.push([path, body?.kind]);
    if (path === 'workspaces') return { selected: { id: switched && calls.length > 1 ? 'other' : 'w' } };
    if (path.startsWith('kanban')) {
      installed = true;
      throw Error('private');
    }
    if (path === 'manager/delegation') return { workspaceId: 'w', requests: [
      { taskId: 'task_x', sessionId: 'session_one', requestId: 'event_1', stage: 'preparing',
        attemptDetail: installed ? 'Checking the browser.' : 'Installing dependencies.' }
    ] };
    if (path.startsWith('overview?')) return {
      page: { number: Number(new URLSearchParams(path.split('?')[1]).get('page')), count: path.includes('taskId=task_x') ? 1 : 7 },
      panes: [], sources: { codex: 'available', worktrees: 'unavailable', observedAt: new Date().toISOString() }
    };
    throw Error('unexpected write');
  });
  const result = await call('follow', { taskId: 'task_x' });
  assert.equal(result.isError, undefined);
  const view = JSON.parse(result.content[0].text);
  assert.deepEqual(calls.filter(([path]) => path.startsWith('overview')), [['overview?page=1&taskId=task_x', undefined]]);
  assert.ok(calls.some(([path]) => path === 'kanban?counts=1'));
  assert.deepEqual(calls.filter(([,kind]) => kind), [['manager/delegation', 'list']]);
  assert.equal(view.workers.items[0].reason, 'Checking the browser.');
  assert.equal(view.status, 'degraded');
  assert.match(view.warnings.join(' '), /board counts/i);
  assert.match(view.warnings.join(' '), /worktrees unavailable/i);
  assert.doesNotMatch(JSON.stringify(view), /private|Installing dependencies/);
  assert.ok(Date.parse(view.observedAt) <= Date.parse(view.completedAt));
  calls.length = 0;
  switched = true;
  assert.equal((await call('follow', { taskId: 'task_x' })).isError, true);
});

test('targeted follow bounds slow auxiliary reads and sends no actions when the board is unavailable', async t => {
  const observed = [];
  const original = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => {
    observed.push(ms);
    return original(ms);
  });
  const call = await connect(t, operator(1234, 'test-only', async (url, options) => {
    const path = new URL(url).pathname;
    const respond = data => Response.json(data);
    if (path.endsWith('/workspaces')) return respond({ selected: { id: 'w' } });
    if (path.endsWith('/kanban')) throw Error('offline');
    if (path.endsWith('/overview')) return respond({ page: { number: 1, count: 1 }, panes: [] });
    assert.equal(JSON.parse(options.body).kind, 'list');
    return respond({ workspaceId: 'w', requests: [] });
  }));
  const result = await call('follow', { taskId: 'task_missing' });
  assert.equal(result.isError, undefined);
  const view = JSON.parse(result.content[0].text);
  assert.equal(view.status, 'degraded');
  assert.match(view.warnings.join(' '), /Task absent/);
  assert.ok(observed.some(ms => ms <= 5000), 'limit the board observation');
  assert.ok(observed.every(ms => ms <= 20000), 'no write deadline for read-only inspection');
});

test('targeted follow withholds a partial observation after a scope change', async t => {
  for (const [source, status] of [['/overview', 409], ['/kanban', 403], ['/manager/delegation', 401]]) {
    let refused = 0;
    const call = await connect(t, operator(1234, 'test-only', async url => {
      const path = new URL(url).pathname;
      if (path.endsWith(source)) {
        refused++;
        return Response.json({ error: 'Changed scope' }, { status });
      }
      if (path.endsWith('/workspaces')) return Response.json({ selected: { id: 'w' } });
      if (path.endsWith('/kanban')) return Response.json({ selectedWorkspaceId: 'w', counts: { running: 1 } });
      if (path.endsWith('/overview')) return Response.json({ page: { number: 1, count: 1 }, panes: [] });
      return Response.json({ workspaceId: 'w', requests: [{ taskId: 'task_x', attemptDetail: 'old evidence' }] });
    }));
    const response = await call('follow', { taskId: 'task_x' });
    assert.equal(response.isError, true);
    assert.equal(refused, 1);
    assert.doesNotMatch(response.content[0].text, /old evidence/);
  }
});

test('targeted follow and workers retain an exact attempt beyond the latest thirty', async t => {
  const receipt = { requestId: 'earlier', taskId: 'task_old', sessionId: 'session_old', stage: 'uncertain',
    attemptDetail: 'No worker started. Verify startup and request a new approval.' };
  const call = await connect(t, async (path, body) => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'manager/delegation') {
      const match = body.kind === 'list' && body.taskId === receipt.taskId && body.workspaceId === 'w';
      return { workspaceId: 'w', requests: match ? [receipt] : [] };
    }
    if (path === 'kanban?counts=1') return { selectedWorkspaceId: 'w', counts: {} };
    if (path === 'overview?page=1&taskId=task_old') return { page: { number: 1, count: 1 }, panes: [{
      task: { id: receipt.taskId }, session: { id: receipt.sessionId }, runtime: { snapshot: { status: 'unknown' } },
      worktree: { projectReadiness: { status: 'interrupted', detail: 'Old generic detail.' } }
    }] };
    throw Error('unexpected');
  });
  const read = async (tool, args) => JSON.parse((await call(tool, args)).content[0].text);
  const target = { taskId: receipt.taskId };
  const [worker] = (await read('follow', target)).workers.items;
  assert.equal(worker.requestId, receipt.requestId);
  assert.equal(worker.sessionId, receipt.sessionId);
  assert.equal(worker.reason, receipt.attemptDetail);
  assert.deepEqual((await read('workers', target)).requests.items, [receipt]);
  assert.deepEqual((await read('workers', {})).requests.items, []);
});

test('follow retains preparation failure and verification after the pane disappears', async t => {
  let visible = true;
  const call = await connect(t, async path => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'kanban?counts=1') return { selectedWorkspaceId: 'w', counts: {} };
    if (path === 'manager/delegation') return { workspaceId: 'w', requests: [
      { requestId: 'r', taskId: 't', sessionId: 's', stage: visible ? 'uncertain' : 'done',
        ...(!visible && { result: { status: 'complete', attempt: 2, summary: 'Verified.' } }) }
    ] };
    if (path === 'overview?page=1&taskId=t') return { page: { number: 1, count: 1 }, panes: visible ? [{
      task: { id: 't' }, session: { id: 's' }, worktree: { projectReadiness: {
        status: 'failed', application: { status: 'failed', detail: 'Application startup timed out.' } } },
      runtime: { snapshot: { status: 'unknown', output: { reason: 'Unsubmitted' } } }
    }] : [] };
    throw Error('unexpected');
  });
  const read = async () => JSON.parse((await call('follow', { taskId: 't' })).content[0].text);
  const failed = (await read()).workers.items[0];
  assert.equal(failed.reason, 'Application startup timed out.');
  assert.equal(failed.stage, 'uncertain');
  visible = false;
  const done = (await read()).workers.items[0];
  assert.equal(done.source, 'manager');
  assert.equal(done.verification, 'complete');
  assert.equal(done.attempt, 2);
  assert.equal(done.summary, 'Verified.');
});

test('follow refuses a Manager snapshot from another workspace', async t => {
  const call = await connect(t, async path => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'manager/delegation') return { workspaceId: 'other', requests: [] };
    if (path === 'kanban?counts=1') return { selectedWorkspaceId: 'w', counts: {} };
    return { page: { number: 1, count: 1 }, panes: [] };
  });
  assert.equal((await call('follow', { taskId: 't' })).isError, true);
});

test('follow marks absent live output and never joins a different session', async t => {
  const call = await connect(t, async path => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'kanban?counts=1') return { selectedWorkspaceId: 'w', counts: { running: 1 } };
    if (path === 'manager/delegation') return { workspaceId: 'w', requests: [
      { taskId: 't', sessionId: 'old', requestId: 'r', stage: 'done', result: { summary: 'old' } }
    ] };
    return { page: { number: 1, count: 1 }, panes: [{
      task: { id: 't' }, session: { id: 'new' }, runtime: { snapshot: { status: 'running' } }
    }] };
  });
  const result = JSON.parse((await call('follow', { taskId: 't' })).content[0].text);
  assert.equal(result.status, 'degraded');
  assert.match(result.warnings.join(' '), /no live output/);
  assert.equal(result.workers.items[0].summary, undefined);
  assert.equal(result.workers.items[1].summary, 'old');
});

test('targeted follow isolates another running task while retaining workspace source health and totals', async t => {
  let unavailable = false;
  const call = await connect(t, async path => {
    if (path === 'workspaces') return { selected: { id: 'w' } };
    if (path === 'kanban?counts=1') return { selectedWorkspaceId: 'w', counts: { done: 1, running: 1 } };
    if (path === 'manager/delegation') return { workspaceId: 'w', requests: [
      { taskId: 'stopped', sessionId: 's1', requestId: 'r1', stage: 'done' },
      { taskId: 'other', sessionId: 's2', requestId: 'r2', stage: 'running', attemptDetail: 'private other evidence' },
    ] };
    return { page: { number: 1, count: 1 }, sources: { codex: unavailable ? 'unavailable' : 'available',
      worktrees: 'available', observedAt: '2026-12-15T10:00:00Z' }, panes: [
      { task: { id: 'stopped' }, session: { id: 's1' }, runtime: { snapshot: { status: 'done' } } },
      { task: { id: 'other' }, session: { id: 's2' }, runtime: { snapshot: { status: 'running' } } },
    ] };
  });
  const read = async taskId => JSON.parse((await call('follow', { taskId })).content[0].text);
  const stopped = await read('stopped');
  assert.equal(stopped.status, 'observed');
  assert.doesNotMatch(JSON.stringify(stopped), /no live output|private other evidence/);
  assert.deepEqual(stopped.board, { done: 1, running: 1 });
  assert.deepEqual(stopped.workers.items.map(w => w.taskId), ['stopped']);
  assert.match((await read('other')).warnings.join(' '), /no live output/);
  unavailable = true;
  const degraded = await read('stopped');
  assert.equal(degraded.status, 'degraded');
  assert.match(degraded.warnings.join(' '), /Codex workers unavailable/);
});

test('replay explicitly reports missing and failed observations after the pane disappears', async t => {
  let status = 'unavailable', stage = 'blocked', preparation;
  const call = await connect(t, async path => path === 'workspaces' ? { selected: { id: 'w' } } :
    { workspaceId: 'w', requestId: 'r', status, stage, preparation, events: [], more: false });
  const read = async () => JSON.parse((await call('events', { workspaceId: 'w', requestId: 'r' })).content[0].text);
  const missing = await read();
  assert.equal(missing.status, 'unavailable');
  assert.match(missing.warnings.join(' '), /unavailable/i);
  assert.match(missing.warnings.join(' '), /attention/i);
  status = 'unknown'; stage = 'done';
  assert.match((await read()).warnings.join(' '), /unknown.*not infer idle/i);
  status = 'observed'; preparation = 'failed';
  const failed = await read();
  assert.equal(failed.status, 'degraded');
  assert.match(failed.warnings.join(' '), /attention/i);
  assert.equal(failed.snapshot.preparation, 'failed');
});

test('Windows discovery ignores the bundled application verifier but rejects another desktop', {
  skip: process.platform !== 'win32',
}, async t => {
  const { discoveryScript } = await import('../../scripts/desktop/codex-mcp.mjs');
  const { execFileSync } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const { once } = await import('node:events');
  const listener = createServer().listen(0, '127.0.0.1');
  t.after(() => listener.close());
  await once(listener, 'listening');
  const run = flag => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    function Get-CimInstance($ClassName, $Filter) {
      if ($Filter -like 'Name=*') {
        $path = Join-Path $root 'Praxis\\praxis-desktop.exe'
        [pscustomobject]@{ ProcessId=123; ExecutablePath=$path; CommandLine='"desktop"' }
        [pscustomobject]@{ ProcessId=124; ExecutablePath=$path; CommandLine='"desktop" ${flag}' }
      } elseif ($Filter -eq 'ParentProcessId=123') {
        $name = 'node-' + ('a' * 64) + '.exe'
        [pscustomobject]@{ ProcessId=${process.pid}; ExecutablePath=(Join-Path $root ('app.praxis.desktop\\runtime\\' + $name)); Name=$name }
      }
    }
    ${discoveryScript}
  `], { encoding: 'utf8', windowsHide: true });
  assert.equal(Number(run('--praxis-worker-application')), listener.address().port);
  assert.throws(() => run('--another-mode'), { status: 22 });
});
