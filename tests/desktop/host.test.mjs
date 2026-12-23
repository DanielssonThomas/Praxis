import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { defaultSettings } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";

async function startOwnedHost(t, environment = {}, initialProfile, reuse) {
  const home = reuse ?? await mkdtemp(join(tmpdir(), "praxis-desktop-host-"));
  const settings = join(home, "settings.json");
  const authority = join(home, "authority.json");
  if (initialProfile) {
    const config = defaultSettings();
    config.manager.profile = initialProfile;
    await writeFile(settings, JSON.stringify(config));
    await writeFile(authority, JSON.stringify({
      schemaVersion: 1, database: join(home, "state.sqlite"),
      grants: [{ principalId: "principal_desktop_fixture", tokenDigest: "b".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
    }));
  }
  const host = spawn(process.execPath, ["packages/shell/dist/cli.js"], {
    env: {
      HOME: home, PRAXIS_CONFIG_FILE: settings, PRAXIS_MCP_CONFIG_FILE: authority,
      PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0", ...environment,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exit = once(host, "exit");
  t.after(async () => {
    host.kill();
    await exit;
    if (!reuse) await rm(home, { recursive: true, force: true });
  });

  const ready = await Promise.race([
    once(host.stdout, "data").then(([chunk]) => chunk.toString()),
    exit.then(() => ""),
  ]);
  assert.match(ready, /^Praxis at http:\/\/127\.0\.0\.1:\d+\//);
  const origin = ready.trim().slice("Praxis at ".length);
  const probe = () => fetch(new URL("/api/desktop/status", origin), { signal: AbortSignal.timeout(2_000) });
  return { host, exit, probe, settings, origin, home, authority };
}

function managedFixture(desktop) {
  const preload = `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.endsWith("/setup/desktop/setup-runtime.mjs")) {
        return { shortCircuit: true, url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(desktop))} };
      }
      return next(specifier, context);
    } });
  `;
  return "--import=data:text/javascript," + encodeURIComponent(preload);
}

async function probeFixture(t, respond, desktop) {
  let calls = 0;
  const gateway = createServer(async (request, response) => {
    assert.equal(request.url, "/p/praxis-manager/v1/capabilities");
    assert.equal(request.method, "GET");
    const result = await respond(++calls);
    if (result === "drop") return response.destroy();
    if (result === "stall") return;
    if (result === "partial") {
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": "256" });
      response.write('{"platform":');
      await delay(50);
      return response.destroy();
    }
    if (result === "malformed") return response.writeHead(200).end('{"platform":');
    response.setHeader("Connection", "close");
    response.writeHead(result, { "Content-Type": "application/json" }).end(JSON.stringify({
      platform: "hermes-agent", auth: { type: "bearer", required: true },
      features: { run_submission: true, run_status: true },
    }));
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const { probe, settings } = await startOwnedHost(t, {
    ...(desktop && { NODE_OPTIONS: managedFixture(desktop), PRAXIS_MANAGED_HOME: "isolated-test" }),
    PRAXIS_HERMES_ORIGIN: `http://127.0.0.1:${gateway.address().port}/p/praxis-manager`,
    PRAXIS_HERMES_API_KEY: "synthetic-desktop-connection",
    PRAXIS_OPERATOR_TOKEN_DIGEST: "a".repeat(64),
  }, "praxis-manager");
  const read = async () => {
    const response = await probe();
    assert.equal(response.status, 200);
    const status = await response.text();
    assert.ok(Buffer.byteLength(status) <= 256);
    assert.doesNotMatch(status, /synthetic-desktop|isolated-test|Bearer|127\.0\.0\.1/);
    const { managerConnection, managerRecovery } = JSON.parse(status);
    return [managerConnection, managerRecovery];
  };
  return { read, settings, calls: () => calls };
}

test("Manager status recovers a dropped capability read once and never caches health", async t => {
  const actions = ["drop", 200, "drop", "drop", 401, 200];
  const f = await probeFixture(t, () => actions.shift());
  assert.deepEqual(await f.read(), ["connected", undefined]);
  assert.equal(f.calls(), 2);
  assert.deepEqual(await f.read(), ["unavailable", "probe"]);
  assert.equal(f.calls(), 4);
  assert.deepEqual(await f.read(), ["unavailable", "capabilities"]);
  assert.equal(f.calls(), 5);
  assert.deepEqual(await f.read(), ["connected", undefined]);
});

test("Manager status retries an interrupted JSON body but never a complete malformed response", async t => {
  const values = ["partial", 200, "malformed", 200];
  const f = await probeFixture(t, () => values.shift());
  assert.deepEqual(await f.read(), ["connected", undefined]);
  assert.equal(f.calls(), 2);
  assert.deepEqual(await f.read(), ["unavailable", "capabilities"]);
  assert.equal(f.calls(), 3);
});

test("Manager status does not report connected over a newer service ownership warning", async t => {
  const desktop = `
    export async function restoreDesktopConnection() {
      return { async ready() { return true; }, managerRecovery() { return "previous"; } };
    }
  `;
  const f = await probeFixture(t, () => 200, desktop);
  assert.deepEqual(await f.read(), ["unavailable", "previous"]);
  assert.equal(f.calls(), 1);
});

test("Manager status bounds a slow probe inside the native timeout and keeps concurrent reads independent", async t => {
  const f = await probeFixture(t, n => n === 1 ? "stall" : 200);
  const responses = await Promise.all([f.read(), f.read()]);
  assert.deepEqual(responses, [["connected", undefined], ["connected", undefined]]);
  assert.equal(f.calls(), 3);
});

test("Manager status refuses an owner replaced while the gateway responds", async t => {
  const desktop = `
    import { existsSync } from "node:fs";
    export async function restoreDesktopConnection() {
      const current = () => !existsSync(process.env.PRAXIS_CONFIG_FILE + ".replaced");
      return { async ready() { return current(); }, managerRecovery() { return current() ? undefined : "previous"; } };
    }
  `;
  const f = await probeFixture(t, async () => {
    await writeFile(f.settings + ".replaced", "replaced");
    return 200;
  }, desktop);
  assert.deepEqual(await f.read(), ["unavailable", "previous"]);
  assert.equal(f.calls(), 1);
});

test("Manager status discards a replaced credential before retry or a connected response", async t => {
  const desktop = `
    import { existsSync } from "node:fs";
    export async function restoreDesktopConnection() {
      const current = () => !existsSync(process.env.PRAXIS_CONFIG_FILE + ".replaced");
      return {
        activation: { binding: "fixture", apiKey: () => current() ? "first" : "second" },
        async ready() { return true; }, managerRecovery() {}
      };
    }
  `;
  for (const result of [200, "drop"]) {
    const f = await probeFixture(t, async () => {
      await writeFile(f.settings + ".replaced", "replaced");
      return result;
    }, desktop);
    assert.deepEqual(await f.read(), ["unavailable", "unverified"]);
    assert.equal(f.calls(), 1);
  }
});

test("Manager status refuses a newly selected profile during the readiness check", async t => {
  const f = await probeFixture(t, async () => {
    const other = defaultSettings();
    other.manager.profile = "other-manager";
    await writeFile(f.settings, JSON.stringify(other));
    return 200;
  });
  assert.deepEqual(await f.read(), ["unconfigured", undefined]);
  assert.equal(f.calls(), 1);
});

test("an offline Manager still refreshes recovery after the service listener changes", async t => {
  const desktop = `
    export async function restoreDesktopConnection() {
      const observed = ["upgradeWork", "unverified", undefined];
      let hint = "previous";
      return {
        async ready() { hint = observed.shift(); return !hint; },
        managerRecovery() { return hint; }
      };
    }
  `;
  const gateway = createServer((_request, response) => response.writeHead(503).end()).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const { probe } = await startOwnedHost(t, {
    NODE_OPTIONS: managedFixture(desktop),
    PRAXIS_MANAGED_HOME: "isolated-test",
    PRAXIS_HERMES_ORIGIN: `http://127.0.0.1:${gateway.address().port}/p/praxis-manager`,
    PRAXIS_HERMES_API_KEY: "synthetic-desktop-connection",
    PRAXIS_OPERATOR_TOKEN_DIGEST: "a".repeat(64),
  }, "praxis-manager");
  for (const recovery of ["upgradeWork", "unverified", "probe"]) {
    const status = await (await probe()).json();
    assert.equal(status.managerConnection, "unavailable");
    assert.equal(status.managerRecovery, recovery);
  }
});

test("PAX-159 the owned host records an interrupted read before its operator connection closes", { timeout: 20_000 }, async t => {
  const token = 'isolated-pax159-test-operator-only';
  const env = {
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash('sha256').update(token).digest('hex'),
    PRAXIS_HERMES_ORIGIN: 'http://127.0.0.1:8889/p/praxis-manager', PRAXIS_HERMES_API_KEY: 'test-only',
  };
  let instance = await startOwnedHost(t, env, 'praxis-manager');
  const { home } = instance;
  const workspaceId = 'workspace_closing';
  const store = new OperationalStore(join(home, 'state.sqlite'));
  const workspace = { name: 'Shutdown test', root: home, kind: 'work', mode: 'existing' };
  try {
    store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, schemaVersion: 1,
      id: workspaceId, onboarding: { discovery: 'ready', managerInit: 'ready' } });
  } finally { store.close(); }
  const headers = () => ({ authorization: 'Bearer ' + token, origin: new URL(instance.origin).origin,
    'content-type': 'application/json' });
  const replay = async () => {
    const res = await fetch(new URL('/api/activity/operations', instance.origin), { method: 'POST', headers: headers(),
      body: JSON.stringify({ workspaceId, source: 'host', after: 0, limit: 50 }) });
    assert.equal(res.status, 200);
    return res.json();
  };
  // Keep the body open until the desktop releases its private parent pipe.
  const pending = httpRequest(new URL('/api/activity/inspect', instance.origin), { method: 'POST', headers: headers() });
  pending.on('error', () => {});
  t.after(() => pending.destroy());
  pending.write('{');
  let start;
  for (let i = 0; i < 50 && !start; i++) {
    start = (await replay()).operations.find(row => row.service === 'activity' && row.outcome === 'start');
    if (!start) await delay(20);
  }
  assert.ok(start);
  instance.host.stdin.end();
  await instance.exit;
  instance = await startOwnedHost(t, env, undefined, home);
  try {
    const after = await replay();
    assert.deepEqual(after.operations.filter(row => row.operationId === start.operationId).map(row => row.outcome),
      ['start', 'interrupted']);
    assert.equal(after.lost, 0);
  } finally {
    instance.host.stdin.end();
    await instance.exit;
  }
});

test("PAX-136 failed journal writes remain visible after a real host restart", async t => {
  const token = 'isolated-pax136-test-operator-only';
  const env = {
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash('sha256').update(token).digest('hex'),
    PRAXIS_HERMES_ORIGIN: 'http://127.0.0.1:8889/p/praxis-manager', PRAXIS_HERMES_API_KEY: 'test-only',
  };
  let instance = await startOwnedHost(t, env, 'praxis-manager');
  const { home, settings } = instance;
  const workspaceId = 'workspace_gap';
  const database = join(home, 'state.sqlite');
  const store = new OperationalStore(database);
  const request = { name: 'Gap test', root: home, kind: 'work', mode: 'existing' };
  try {
    store.workspaces.register(store.workspaces.beginPreparation(request), { ...request, schemaVersion: 1,
      id: workspaceId, onboarding: { discovery: 'ready', managerInit: 'ready' } });
    store.activityOperations.hostEvents(workspaceId, 0, 10);
  } finally { store.close(); }
  const headers = () => ({ authorization: 'Bearer ' + token, origin: new URL(instance.origin).origin,
    'content-type': 'application/json' });
  const replay = async after => {
    const res = await fetch(new URL('/api/activity/operations', instance.origin), { method: 'POST', headers: headers(),
      body: JSON.stringify({ workspaceId, source: 'host', after, limit: 50 }) });
    assert.equal(res.status, 200);
    return res.json();
  };
  const get = () => fetch(new URL('/api/settings', instance.origin), { headers: headers() });
  assert.ok((await get()).ok);
  const first = await replay(0);
  const after = first.operations.at(-1).sequence;
  const db = new DatabaseSync(database, { timeout: 1000 });
  try {
    db.exec(`CREATE TRIGGER reject_fixture BEFORE INSERT ON host_events WHEN NEW.service='settings'
      BEGIN SELECT RAISE(ABORT,'PRIVATE-DIAGNOSTIC'); END;`);
    await writeFile(settings, 'INVALID-FIXTURE');
    const failed = await get();
    assert.ok(!failed.ok);
    instance.host.stdin.end(); await instance.exit;
    db.exec('DROP TRIGGER reject_fixture');
    await writeFile(settings, JSON.stringify(defaultSettings()));
    instance = await startOwnedHost(t, env, undefined, home);
    assert.ok((await get()).ok);
    const next = await replay(after);
    assert.notEqual(next.epoch, first.epoch);
    assert.equal(next.lost, 2);
    assert.equal(next.durability, 'available');
    assert.deepEqual(next.gaps.map(g => [g.service, g.phase, g.outcome]), [
      ['settings', 'end', 'failure'], ['settings', 'begin', 'start'],
    ]);
    assert.deepEqual(next.gaps.map(g => g.category), ['constraint', 'constraint']);
    assert.equal(next.gaps[0].httpStatus, failed.status);
    assert.ok(next.gaps.every(g => g.epoch === first.epoch));
    assert.doesNotMatch(JSON.stringify(next), /PRIVATE-DIAGNOSTIC|INVALID-FIXTURE|test-only/);
    assert.ok(next.operations.every(e => e.sequence > after));
    const expected = db.prepare("SELECT sequence FROM host_events WHERE service='settings' AND sequence>? ORDER BY sequence").all(after);
    assert.deepEqual(next.operations.filter(e => e.service === 'settings').map(e => e.sequence), expected.map(e => e.sequence));
    assert.equal(expected.length, 2);
  } finally {
    db.close();
    if (!instance.host.stdin.writableEnded) instance.host.stdin.end();
    await instance.exit;
  }
});

test("PAX-20 real host reads retain redacted failure and recovery in reopened Activity", async t => {
  let skills = null;
  const gateway = createServer((req, res) => {
    const data = req.url.endsWith('/toolsets') ? [{name:'skills',enabled:true,configured:true}] : skills;
    res.writeHead(data ? 200 : 503, {'content-type':'application/json'}).end(JSON.stringify({data}));
  }).listen(0,'127.0.0.1');
  await once(gateway,'listening');
  t.after(() => gateway.close());
  const token = 'isolated-pax20-operator-fixture-only';
  const digest = createHash('sha256').update(token).digest('hex');
  const {host, exit, origin, settings, home, authority} = await startOwnedHost(t, {
    PRAXIS_OPERATOR_TOKEN_DIGEST:digest, PRAXIS_HERMES_ORIGIN:`http://127.0.0.1:${gateway.address().port}/p/praxis-manager`,
    PRAXIS_HERMES_API_KEY:'synthetic-fixture-key',
  }, 'praxis-manager');
  const headers = {authorization:`Bearer ${token}`,origin:new URL(origin).origin,'content-type':'application/json'};
  const observe = data => fetch(new URL('/api/activity/observe-read',origin),{method:'POST',headers,body:JSON.stringify(data)});
  const operations = (operationId, authorization = headers.authorization) => fetch(new URL('/api/activity/operations', origin), {
    method: 'POST', headers: { ...headers, authorization }, body: JSON.stringify({ operationId }),
  });
  const get = path => fetch(new URL(path,origin),{headers});
  const workspaceId = 'workspace_read';
  const db = join(home,'state.sqlite');
  const request = {name:'Test',root:home,kind:'work',mode:'existing'};
  const input = feature => ({feature,operationId:`operation_${feature}_test`,phase:'begin',attempt:1,workspaceId:null});
  assert.equal(await (await observe(input('manager_skills'))).json(),null);
  let store = new OperationalStore(db);
  store.workspaces.register(store.workspaces.beginPreparation(request),{...request,schemaVersion:1,id:workspaceId,onboarding:{discovery:'ready',managerInit:'ready'}});
  store.close();
  const authorityConfig = JSON.parse(await readFile(authority,'utf8'));
  await writeFile(authority,JSON.stringify({...authorityConfig,database:join(home,'changed.sqlite')}));
  assert.equal((await observe(input('manager_skills'))).status,503);
  await writeFile(authority,JSON.stringify(authorityConfig));
  for (const feature of ['manager_skills','preparation_preference']) {
    const start = input(feature);
    assert.equal(await (await observe(start)).json(),workspaceId);
    const catalog = feature === 'manager_skills';
    const path = catalog ? '/api/manager/catalog/skills' : '/api/settings';
    if (!catalog) await writeFile(settings,'INVALID-SETTINGS');
    const failed = await get(path);
    assert.equal(failed.ok,false);
    assert.equal(await (await observe({...start,workspaceId,phase:'unavailable'})).json(),workspaceId);
    const history = await operations(start.operationId);
    assert.equal(history.status, 200);
    const scoped = await history.json();
    assert.equal(scoped.workspaceId, workspaceId);
    assert.equal(scoped.operations[0]?.operationId, start.operationId);
    assert.equal(scoped.operations[0]?.kind, 'failure');
    assert.doesNotMatch(JSON.stringify(scoped), /INVALID-SETTINGS|fixture-key/);
    assert.equal((await operations(start.operationId, 'Bearer absent')).status, 401);
    const retry = {...start,workspaceId,attempt:2};
    assert.equal((await observe({...retry,workspaceId:'workspace_other'})).status,409);
    assert.equal(await (await observe(retry)).json(),workspaceId);
    if (catalog) skills = [{name:'restored'}];
    else await writeFile(settings,JSON.stringify({...defaultSettings(),projectPreparation:'on_demand',workerApplicationCapacity:3}));
    if (!catalog) {
      // Other authenticated requests can move a recovered read beyond the first 50 host events.
      for (let i = 0; i < 26; i++) {
        const unrelated = await get('/api/manager/catalog/skills');
        assert.equal(unrelated.status, 200);
        await unrelated.arrayBuffer();
      }
    }
    const recovered = await get(path);
    assert.equal(recovered.status,200);
    const data = await recovered.json();
    if (catalog) assert.deepEqual(data,[{name:'restored',description:'',available:true}]);
    else assert.deepEqual([data.projectPreparation,data.workerApplicationCapacity],['on_demand',3]);
    assert.equal(await (await observe({...retry,phase:'success'})).json(),workspaceId);
    const current = await (await operations(start.operationId)).json();
    const replay = (after, scope = workspaceId) => fetch(new URL('/api/activity/operations', origin), {
      method:'POST', headers, body: JSON.stringify({workspaceId:scope, operationId:start.operationId, after, limit:2}),
    });
    const first = await (await replay(0)).json();
    assert.deepEqual(first.operations.map(entry => entry.kind), ['start', 'failure']);
    assert.equal(first.more, true);
    const second = await (await replay(Number(first.operations.at(-1).sequence))).json();
    assert.deepEqual(second.operations.map(entry => entry.kind), ['recovery', 'success']);
    assert.equal(second.more, false);
    assert.equal((await replay(0, 'workspace_other')).status, 409);
    assert.equal((await (await replay(9999999)).json()).gap, true);
    assert.deepEqual(current.operations.map(({ attempt, kind }) => [attempt, kind]),
      [[2, 'success'], [2, 'recovery'], [1, 'failure'], [1, 'start']]);
  }
  const trace = async (after = 0, authorization = headers.authorization) => fetch(new URL('/api/activity/operations', origin), {
    method:'POST', headers:{...headers, authorization}, body:JSON.stringify({ workspaceId, source:'host', after, limit:50 }),
  });
  assert.equal((await trace(0, 'Bearer absent')).status, 401);
  const collect = async read => {
    const events = [];
    for (let after = 0; ; ) {
      const { gap, operations, more } = await read(after);
      assert.equal(gap, false);
      assert.ok(!more || operations.length > 0, "a nonterminal page must advance");
      for (const event of operations) {
        assert.ok(event.sequence > after, "replay repeated or reordered an event");
        after = event.sequence;
        events.push(event);
      }
      if (!more) return events;
    }
  };
  const timeline = await collect(async after => {
    const response = await trace(after);
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.equal(page.workspaceId, workspaceId);
    assert.doesNotMatch(JSON.stringify(page), /INVALID-SETTINGS|fixture-key|Bearer/);
    if (!after) assert.equal(page.more, true);
    return page;
  });
  const failure = timeline.find(e => e.service === 'settings' && e.outcome === 'failure');
  assert.ok(failure.httpStatus >= 400);
  assert.ok(timeline.some(e => e.operationId === failure.operationId && e.outcome === 'start'));
  const recovered = timeline.find(e => e.service === 'settings' && e.outcome === 'success' && e.sequence > failure.sequence);
  assert.ok(recovered && timeline.indexOf(recovered) >= 50, "Settings recovered beyond the first replay page");
  assert.ok(timeline.some(e => e.operationId === recovered.operationId && e.outcome === 'start'));
  const last = timeline.at(-1).sequence;
  assert.ok((await (await trace(last)).json()).operations.every(event => event.sequence > last));
  const latest = (extra = {}) => fetch(new URL('/api/activity/operations', origin), {
    method: 'POST', headers, body: JSON.stringify({ workspaceId, source: 'host', latest: true, after: 0, limit: 4, ...extra }),
  });
  const current = await latest();
  assert.equal(current.status, 200);
  const recent = await current.json();
  assert.equal(recent.olderAvailable, true);
  assert.equal(recent.more, false);
  assert.equal(recent.gap, false);
  assert.equal(recent.operations.length, 4);
  assert.ok(recent.operations.at(-1).sequence >= last);
  assert.ok(recent.operations.every((event, i, rows) => !i || event.sequence > rows[i - 1].sequence));
  assert.equal((await latest({ after: last })).status, 400);
  assert.equal((await latest({ source: undefined })).status, 400);
  assert.equal((await latest({ workspaceId: 'workspace_other' })).status, 409);
  host.stdin.end(); await exit;
  store = new OperationalStore(db);
  try {
    const persisted = await collect(after => store.activityOperations.hostEvents(workspaceId, after, 7));
    // SQLite returns rows without prototypes. Compare every field against the HTTP representation.
    assert.deepEqual(persisted.slice(0, timeline.length).map(row => ({ ...row })), timeline);
    assert.ok(persisted.some(event => event.sequence === last));
    for (const feature of ['manager_skills','preparation_preference']) {
      const records = store.activityOperations.replay({workspaceId,operationId:input(feature).operationId});
      assert.deepEqual(records.map(r => [r.attempt,r.kind,r.details]),[[1,'start',undefined],[1,'failure',{reason:'unavailable'}],[2,'recovery',undefined],[2,'success',undefined]]);
      assert.doesNotMatch(JSON.stringify(records),/INVALID-SETTINGS|on_demand|restored|fixture-key/);
    }
  } finally { store.close(); }
});

test("Manager delegation has a local operator entry and reports missing workspace prerequisites", { timeout: 10_000 }, async (t) => {
  const operator = "synthetic-manager-delegation-operator";
  const { probe } = await startOwnedHost(t, {
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
    PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:9/p/praxis-manager",
    PRAXIS_HERMES_API_KEY: "synthetic-manager-delegation",
  }, "praxis-manager");
  const status = await probe();
  const endpoint = new URL("/api/manager/delegation", status.url);
  const request = (authorization) => fetch(endpoint, {
    method: "POST", body: JSON.stringify({ kind: "list" }),
    headers: { "content-type": "application/json", origin: endpoint.origin, ...(authorization && { authorization }) },
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal((await request()).status, 401);
  const view = await request(`Bearer ${operator}`);
  assert.equal(view.status, 200);
  assert.deepEqual(await view.json(), {
    workspaceId: null, checkouts: [], profile: null, requests: [], availability: "workspace_required",
  });
});

test("the desktop-owned host closes when its private launch pipe ends", { timeout: 10_000 }, async (t) => {
  const { host, exit, probe } = await startOwnedHost(t);
  const status = await probe();
  assert.equal(status.status, 200);
  assert.equal(status.headers.get("cache-control"), "no-store");
  assert.deepEqual(await status.json(), {
    protocolVersion: 1, nodeVersion: process.versions.node, managerConnection: "unconfigured",
  });
  host.stdin.end();
  const result = await Promise.race([exit, delay(2_000, null, { ref: false })]);
  assert.deepEqual(result, [0, null], "the desktop-owned host must exit normally after its owner disconnects");
});

test("desktop readiness requires authenticated run capabilities for the selected Manager", { timeout: 10_000 }, async (t) => {
  let result = 401;
  let run_status = false;
  let requests = 0;
  const gateway = createServer((request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/p/praxis-manager/v1/capabilities");
    assert.equal(request.headers.authorization, "Bearer synthetic-desktop-connection");
    ++requests;
    response.writeHead(result, { "Content-Type": "application/json" }).end(JSON.stringify({
      platform: "hermes-agent", auth: { type: "bearer", required: true },
      features: { run_submission: true, run_status },
    }));
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(async () => {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
  });
  const { probe, settings } = await startOwnedHost(t, {
    PRAXIS_HERMES_ORIGIN: `http://127.0.0.1:${gateway.address().port}/p/praxis-manager`,
    PRAXIS_HERMES_API_KEY: "synthetic-desktop-connection",
    PRAXIS_OPERATOR_TOKEN_DIGEST: "a".repeat(64),
  }, "another-manager");
  async function connection() {
    const response = await probe();
    assert.equal(response.status, 200);
    return (await response.json()).managerConnection;
  }

  assert.equal(await connection(), "unconfigured");
  const config = defaultSettings();
  await writeFile(settings, JSON.stringify(config));
  assert.equal(await connection(), "unavailable");
  result = 200;
  assert.equal(await connection(), "unavailable");
  run_status = true;
  assert.equal(await connection(), "connected");
  result = 503;
  assert.equal(await connection(), "unavailable");
  config.manager.profile = "another-manager";
  await writeFile(settings, JSON.stringify(config));
  assert.equal(await connection(), "unconfigured");
  assert.equal(requests, 4);
});

test("System health remains a redacted diagnostic when no Manager or workspace is enrolled", { timeout: 10_000 }, async (t) => {
  const { origin } = await startOwnedHost(t, {
    PRAXIS_HERMES_API_KEY: "health-export-secret-canary",
  });
  const endpoint = new URL("/api/desktop/system-health", origin);
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(2_000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const source = await response.text();
  assert.doesNotMatch(source, /health-export-secret-canary|praxis-desktop-host-|session_/);
  const { checks } = JSON.parse(source);
  assert.deepEqual(checks.map(check => check.id), [
    "manager", "workers", "provider", "board", "repositories", "worktrees", "approvals", "metering", "sync",
  ]);
  assert.equal(checks.find(check => check.id === "manager")?.state, "unconfigured");
  assert.equal(checks.find(check => check.id === "repositories")?.state, "unconfigured");
  assert.ok(checks.every(check => Number.isInteger(check.checkedAt) && check.checkedAt > 0));
  assert.equal((await fetch(endpoint, { method: "POST" })).status, 405);
});

async function selectedHealthHost(t) {
  const managed = await mkdtemp(join(tmpdir(), "praxis-health-managed-"));
  t.after(() => rm(managed, { recursive: true, force: true }));
  await writeFile(join(managed, "jira-mirror.json"), "{}");
  const stale = Math.floor(Date.now() / 1000) - 181;
  const syncReceipt = join(managed, "jira-mirror-status.json");
  await writeFile(syncReceipt, JSON.stringify({ checkedAt: new Date(stale * 1_000), notices: ["canary-session-data"] }));
  let probes = 0;
  const gateway = createServer((_request, response) => {
    probes++;
    response.writeHead(503).end();
  });
  gateway.listen(0, "127.0.0.1");
  t.after(async () => {
    gateway.closeAllConnections();
    await new Promise(resolve => gateway.close(resolve));
  });
  await once(gateway, "listening");
  const operator = "system-health-operator-secret-canary";
  const { origin, home, settings } = await startOwnedHost(t, {
    PRAXIS_MANAGED_HOME: managed,
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
    PRAXIS_HERMES_ORIGIN: `http://127.0.0.1:${gateway.address().port}/p/praxis-manager`,
    PRAXIS_HERMES_API_KEY: "system-health-provider-secret-canary",
  }, "praxis-manager");
  const workspaceRoot = await realpath(home);
  await Promise.all(["worktrees", "cache", "knowledge", "state", "artifacts"].map(name =>
    mkdir(join(workspaceRoot, "praxis", name), { recursive: true })));
  const store = new OperationalStore(join(home, "state.sqlite"));
  try {
    const request = { name: "canary-workspace-name", root: workspaceRoot, kind: "work", mode: "new" };
    store.workspaces.register(store.workspaces.beginPreparation(request), {
      ...request, schemaVersion: 1, id: "workspace_health", onboarding: { discovery: "ready", managerInit: "ready" },
    });
    store.workspaces.registerRepositories("workspace_health", [{
      path: join(home, "missing-canary-repository"), label: "canary-repository", alias: "canary-repository",
      remoteKey: null, repositoryAnchor: "ignored-repository", checkoutAnchor: "ignored-checkout", checkoutRootAnchor: "ignored-root",
    }]);
  } finally { store.close(); }
  const endpoint = new URL("/api/desktop/system-health", origin);
  return { endpoint, settings, syncReceipt, stale, probes: () => probes };
}

// Keep the same host across the settings change, but give each bounded observation
// its own deadline. A slow first read must not consume the second read's budget.
describe("System health on a selected workspace", { concurrency: false }, () => {
  const cleanup = new AsyncDisposableStack();
  let fixture;
  before(async () => {
    fixture = await selectedHealthHost({ after: callback => cleanup.defer(callback) });
  }, { timeout: 10_000 });
  after(() => cleanup.disposeAsync(), { timeout: 5_000 });

  async function checks(phase) {
    const response = await fetch(fixture.endpoint, { signal: AbortSignal.timeout(10_000) })
      .catch(() => assert.fail(`System health request failed during ${phase}`));
    assert.equal(response.status, 200);
    const body = await response.text().catch(() => assert.fail(`System health response interrupted during ${phase}`));
    assert.ok(!/canary|praxis-health-managed|praxis-desktop-host|workspace_health/.test(body),
      "System health must redact private workspace data");
    return Object.fromEntries(JSON.parse(body).checks.map(check => [check.id, check]));
  }

  test("System health checks the selected repository, Activity history, metering and sync independently", { timeout: 15_000 }, async () => {
    const first = await checks("initial status");
    assert.ok(fixture.probes() > 0, "the selected Manager must be checked");
    assert.deepEqual(Object.fromEntries(Object.entries(first).map(([id, check]) => [id, check.state])), {
      manager: "unavailable", workers: "unconfigured", provider: "unverified", board: "unconfigured",
      repositories: "unavailable", worktrees: "unconfigured", approvals: "ready", metering: "ready", sync: "stale",
    });
    assert.equal(first.sync.observedAt, fixture.stale);
  });

  test("System health keeps Activity available after settings and sync become invalid", { timeout: 15_000 }, async () => {
    await writeFile(fixture.settings, "invalid-settings-secret-canary");
    await writeFile(fixture.syncReceipt, JSON.stringify({ checkedAt: new Date(Date.now() + 60_000) }));
    const changed = await checks("changed settings");
    assert.equal(changed.metering.state, "unavailable");
    assert.equal(changed.approvals.state, "ready");
    assert.equal(changed.sync.state, "unavailable");
    assert.equal(changed.sync.observedAt, undefined);
  });

  test("System health denies a foreign origin", { timeout: 5_000 }, async () => {
    const response = await fetch(fixture.endpoint, {
      signal: AbortSignal.timeout(2_000), headers: { origin: "https://example.invalid" },
    });
    assert.equal(response.status, 403);
  });
});

test("System health never creates a board or invokes Hermes when the existing board is missing or locked", { timeout: 10_000 }, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "praxis-health-board-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const token = "fixture-board-operator";
  const { origin } = await startOwnedHost(t, {
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(token).digest("hex"),
    PRAXIS_KANBAN_HERMES_HOME: profile,
    PRAXIS_KANBAN_HERMES_BIN: join(profile, "missing-hermes"),
  }, "praxis-manager");
  async function board() {
    const response = await fetch(new URL("/api/desktop/system-health", origin), { signal: AbortSignal.timeout(2_000) });
    const { checks } = await response.json();
    return checks.find(check => check.id === "board")?.state;
  }
  assert.equal(await board(), "unavailable");
  assert.deepEqual(await readdir(profile), []);
  const database = new DatabaseSync(join(profile, "kanban.db"));
  try {
    database.exec("CREATE TABLE tasks (id TEXT, title TEXT, status TEXT, assignee TEXT)");
    const before = await readFile(join(profile, "kanban.db"));
    assert.equal(await board(), "ready");
    assert.deepEqual(await readFile(join(profile, "kanban.db")), before);
    database.exec("BEGIN EXCLUSIVE");
    try { assert.equal(await board(), "unavailable"); }
    finally { database.exec("ROLLBACK"); }
  } finally { database.close(); }
  assert.deepEqual(await readdir(profile), ["kanban.db"]);
});
