import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPraxisMcpServer } from "@praxis/mcp";
import { defaultSettings, readSettings } from "@praxis/settings";
import { createSettingsServer } from "@praxis/settings/http";
import { OperationalStore } from "@praxis/state";

const editorToken = "fixture-permitted-settings-manager-token";
const observerToken = "fixture-read-only-settings-manager-token";
const workerToken = "fixture-ungranted-settings-worker-token";
const cards = "display.autoPresent";
const metrics = "reports.visibleMetrics";
const theme = "display.theme";

function grant(principalId, token, settings) {
  return {
    principalId, tokenDigest: createHash("sha256").update(token).digest("hex"),
    taskIds: [], sessions: [], actionKinds: [], ...(settings && { settings }),
  };
}

async function setup(t, grantThemeWrite = false) {
  const root = await mkdtemp(join(tmpdir(), "praxis-mcp-settings-"));
  const settings = join(root, "settings.json");
  const authority = join(root, "authority.json");
  const initial = { ...defaultSettings(), policy: { axiomEnabled: false, profiles: ["fixture"] } };
  await writeFile(settings, JSON.stringify(initial));
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1, database: join(root, "operational.sqlite"),
    grants: [
      grant("principal_replacement", editorToken, { read: [cards, metrics, theme],
        write: grantThemeWrite ? [cards, metrics, theme] : [cards, metrics] }),
      grant("principal_observer", observerToken, { read: [cards, theme], write: [] }),
      grant("principal_worker", workerToken),
    ],
  }));
  const http = createSettingsServer(settings).listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${http.address().port}`;
  const clients = new Set();
  let running;
  async function stop() {
    await Promise.all([...clients].map(client => client.close()));
    clients.clear();
    if (running?.exitCode === null && running.signalCode === null) {
      const exited = once(running, "exit");
      running.kill();
      await exited;
    }
    running = undefined;
  }
  t.after(async () => {
    await stop();
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return {
    root, initial, stop, persisted: () => readFile(settings, "utf8"),
    async start() {
      running = spawn(process.execPath, ["packages/mcp/dist/cli.js"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env, PRAXIS_CONFIG_FILE: settings, PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_MCP_PORT: "0",
          PRAXIS_HERMES_ORIGIN: "", PRAXIS_HERMES_API_KEY: "", PRAXIS_MANAGED_HOME: "",
        },
      });
      let diagnostics = "";
      running.stderr.on("data", chunk => { diagnostics += chunk; });
      const url = await Promise.race([
        once(running.stdout, "data").then(([chunk]) => /http:\/\/127\.0\.0\.1:\d+\/mcp/.exec(String(chunk))?.[0]),
        once(running, "close").then(() => assert.fail("MCP exited before listening\n" + diagnostics)),
      ]);
      assert.ok(url);
      return async token => {
        const client = new Client({ name: "independent-settings-manager", version: "1.0" });
        clients.add(client);
        await client.connect(new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: "Bearer " + token } },
        }));
        return client;
      };
    },
    get: async () => (await fetch(origin + "/api/settings")).json(),
    put: async value => fetch(origin + "/api/settings", {
      method: "PUT", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(value),
    }),
    scheme: async value => fetch(origin + "/api/settings", {
      method: "PATCH", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ theme: value }),
    }),
  };
}

const call = (client, name, args) => client.callTool({ name, arguments: args });
const get = (client, field) => call(client, "read_setting", { field });
const set = (client, field, value) => call(client, "update_setting", { field, value });

test("a delayed Manager settings write requires authority after the cross-process lock", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "praxis-mcp-settings-fence-"));
  const path = join(root, "settings.json");
  const initial = defaultSettings();
  await writeFile(path, JSON.stringify(initial));
  const store = new OperationalStore(join(root, "operations.sqlite"));
  const old = grant("principal_previous", editorToken, { read: [cards], write: [cards] });
  const current = grant("principal_replacement", observerToken, { read: [cards], write: [cards] });
  let grants = [old];
  const admitted = Promise.withResolvers();
  let checks = 0;
  let stagedAtLastCheck = false;
  const server = createPraxisMcpServer({ store, settingsPath: path, grants, loadGrants: () => {
    if (++checks === 2) admitted.resolve();
    if (checks === 3) stagedAtLastCheck = readdirSync(root).some(name => name.endsWith(".tmp"));
    return grants;
  } }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server, "listening");
  const locker = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { DatabaseSync } from 'node:sqlite';
    const lock = new DatabaseSync(process.argv[1]);
    lock.exec('BEGIN IMMEDIATE');
    process.send('locked');
    process.once('message', () => { lock.close(); process.disconnect(); });
    `, join(root, ".settings.json.writer-lock")], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(locker, "exit");
  try {
    await Promise.race([once(locker, "message"), exited.then(() => assert.fail("Settings lock owner exited early."))]);
    const update = token => fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "update_setting", arguments: { field: cards, value: false } } }),
    }).then(response => response.json());
    const pending = update(editorToken);
    await Promise.race([admitted.promise, pending.then(() => assert.fail("The pending write settled before authority verification."))]);
    assert.deepEqual(await readSettings(path), initial);
    grants = [current];
    locker.send("release");
    assert.deepEqual(await exited, [0, null]);
    const { result } = await pending;
    assert.equal(result.structuredContent?.code, "forbidden");
    assert.equal(stagedAtLastCheck, true, "Write authority is rechecked after staging the replacement.");
    assert.deepEqual(await readSettings(path), initial);
    assert.deepEqual((await update(observerToken)).result.structuredContent, { field: cards, value: false, writable: true });
    assert.deepEqual(await readSettings(path), { ...initial, display: { autoPresent: false } });
    assert.equal((await readdir(root)).some(name => name.endsWith(".tmp")), false);
  } finally {
    if (locker.exitCode === null && locker.signalCode === null) locker.kill();
    await exited;
  }
});

test("a delayed Manager theme write requires authority after the cross-process lock", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "praxis-mcp-settings-fence-"));
  const path = join(root, "settings.json");
  const initial = defaultSettings();
  await writeFile(path, JSON.stringify(initial));
  const store = new OperationalStore(join(root, "operations.sqlite"));
  const old = grant("principal_previous", editorToken, { read: [theme], write: [theme] });
  const current = grant("principal_replacement", observerToken, { read: [theme], write: [theme] });
  let grants = [old];
  const admitted = Promise.withResolvers();
  let checks = 0;
  let stagedAtLastCheck = false;
  const server = createPraxisMcpServer({ store, settingsPath: path, grants, loadGrants: () => {
    if (++checks === 2) admitted.resolve();
    if (checks === 3) stagedAtLastCheck = readdirSync(root).some(name => name.endsWith(".tmp"));
    return grants;
  } }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server, "listening");
  const locker = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { DatabaseSync } from 'node:sqlite';
    const lock = new DatabaseSync(process.argv[1]);
    lock.exec('BEGIN IMMEDIATE');
    process.send('locked');
    process.once('message', () => { lock.close(); process.disconnect(); });
    `, join(root, ".settings.json.writer-lock")], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(locker, "exit");
  try {
    await Promise.race([once(locker, "message"), exited.then(() => assert.fail("Settings lock owner exited early."))]);
    const update = token => fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "update_setting", arguments: { field: theme, value: "light" } } }),
    }).then(response => response.json());
    const pending = update(editorToken);
    await Promise.race([admitted.promise, pending.then(() => assert.fail("The pending write settled before authority verification."))]);
    assert.deepEqual(await readSettings(path), initial);
    grants = [current];
    locker.send("release");
    assert.deepEqual(await exited, [0, null]);
    const { result } = await pending;
    assert.equal(result.structuredContent?.code, "forbidden");
    assert.equal(stagedAtLastCheck, true, "Write authority is rechecked after staging the replacement.");
    assert.deepEqual(await readSettings(path), initial);
    assert.deepEqual((await update(observerToken)).result.structuredContent, { field: theme, value: "light", writable: true });
    assert.deepEqual(await readSettings(path), { ...initial, display: { ...initial.display, theme: "light" } });
    assert.equal((await readdir(root)).some(name => name.endsWith(".tmp")), false);
  } finally {
    if (locker.exitCode === null && locker.signalCode === null) locker.kill();
    await exited;
  }
});

test("the built MCP gives a replacement manager only operator-granted settings operations", { timeout: 20_000 }, async t => {
  const fixture = await setup(t);
  let connect = await fixture.start();
  let editor = await connect(editorToken);
  const observer = await connect(observerToken);
  const worker = await connect(workerToken);
  const tools = async client => (await client.listTools()).tools.map(({ name }) => name).filter(name => name.endsWith("_setting")).sort();
  assert.deepEqual(await tools(editor), ["read_setting", "update_setting"]);
  assert.deepEqual(await tools(observer), ["read_setting"]);
  assert.deepEqual(await tools(worker), []);

  assert.deepEqual((await get(editor, theme)).structuredContent, { field: theme, value: "dark", writable: false });
  assert.deepEqual((await get(observer, cards)).structuredContent, { field: cards, value: true, writable: false });
  assert.equal((await get(observer, metrics)).structuredContent?.code, "forbidden");
  assert.equal((await get(worker, cards)).isError, true);
  assert.equal((await set(observer, cards, false)).isError, true);
  assert.equal((await set(editor, theme, "light")).isError, true);
  assert.equal((await set(editor, "policy.axiomEnabled", true)).isError, true);
  assert.equal((await set(editor, "__proto__", { settings: { write: [theme] } })).isError, true);
  assert.equal((await set(editor, metrics, ["taskMinutes", "taskMinutes"])).isError, true);
  assert.deepEqual(await fixture.get(), fixture.initial);
  assert.equal((await readdir(fixture.root)).some(name => name.includes("writer-lock")), false);

  assert.deepEqual((await set(editor, cards, false)).structuredContent, { field: cards, value: false, writable: true });
  assert.deepEqual((await set(editor, metrics, ["taskMinutes"])).structuredContent, {
    field: metrics, value: ["taskMinutes"], writable: true,
  });
  assert.equal((await set(editor, cards, false)).isError, false);
  let current = await fixture.get();
  assert.deepEqual(current.display, { autoPresent: false });
  assert.deepEqual(current.reports.visibleMetrics, ["taskMinutes"]);
  assert.deepEqual(current.policy, fixture.initial.policy);

  const saved = await fixture.put({ ...current, worker: { runtime: "hermes", model: null } });
  assert.equal(saved.status, 200);
  await fixture.stop();
  connect = await fixture.start();
  editor = await connect(editorToken);
  assert.equal((await get(editor, cards)).structuredContent?.value, false);
  assert.deepEqual((await get(editor, metrics)).structuredContent?.value, ["taskMinutes"]);
  current = await fixture.get();
  assert.deepEqual(current.worker, { runtime: "hermes", model: null });
});

test("theme persists via independent desktop and replacement MCP writes with an exact grant", { timeout: 20_000 }, async t => {
  const fixture = await setup(t, true);
  const legacy = await fixture.persisted();
  assert.equal(JSON.parse(legacy).display.theme, undefined);
  let connect = await fixture.start();
  const editor = await connect(editorToken);
  const observer = await connect(observerToken);
  assert.deepEqual((await get(observer, theme)).structuredContent, { field: theme, value: "dark", writable: false });
  assert.deepEqual((await get(editor, theme)).structuredContent, { field: theme, value: "dark", writable: true });
  assert.equal(await fixture.persisted(), legacy);
  assert.equal((await set(observer, theme, "light")).isError, true);
  assert.equal((await set(editor, theme, "unsupported")).isError, true);
  assert.equal((await fixture.scheme("unsupported")).status, 400);
  assert.equal(await fixture.persisted(), legacy);
  assert.deepEqual((await set(editor, theme, "light")).structuredContent, { field: theme, value: "light", writable: true });
  assert.equal((await fixture.get()).display.theme, "light");
  assert.equal((await fixture.put(fixture.initial)).status, 200);
  assert.equal((await fixture.get()).display.theme, "light");
  const savedTheme = await fixture.scheme("dark");
  assert.equal(savedTheme.status, 200);
  assert.equal(await savedTheme.json(), "dark");
  await fixture.stop();
  connect = await fixture.start();
  assert.equal((await get(await connect(editorToken), theme)).structuredContent?.value, "dark");
  assert.equal(JSON.parse(await fixture.persisted()).display.theme, "dark");
});
