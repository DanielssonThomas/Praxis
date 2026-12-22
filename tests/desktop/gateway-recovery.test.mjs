import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { defaultSettings } from "@praxis/settings";

test("two checks share one bounded gateway recovery, only after native and desktop proof", async () => {
  const { gatewayRecovery } = await import("../../scripts/desktop/setup-gateway-recovery.mjs");
  const calls = [];
  let status = "absent", unblock;
  const startup = new Promise(resolve => { unblock = resolve; });
  const control = gatewayRecovery({
    probe: async () => status,
    exclusive: work => work(),
    authorize: async () => { calls.push("authorize"); return true; },
    start: async () => { calls.push("launch"); await startup; status = "ready"; },
    wait: async () => status === "ready",
  });
  const first = control.check();
  const second = control.check();
  unblock();
  assert.ok(await first);
  assert.ok(await second);
  assert.equal(control.recovery(), undefined);
  assert.deepEqual(calls, ["authorize", "launch"]);
  assert.ok(await control.check());
  assert.equal(calls.length, 2);
});

test("a failed gateway launch or readiness timeout does not retry in a loop", async () => {
  const { gatewayRecovery } = await import("../../scripts/desktop/setup-gateway-recovery.mjs");
  for (const cause of ["launch", "wait"]) {
    let calls = 0, status = "absent";
    const control = gatewayRecovery({
      probe: async () => status,
      exclusive: work => work(),
      authorize: async () => true,
      start: async () => { calls++; if (cause === "launch") throw Error("private diagnostic"); },
      wait: async () => false,
    });
    assert.equal(await control.check(), false);
    assert.equal(await control.check(), false);
    assert.equal(calls, 1);
    assert.equal(control.recovery(), "reopen");
    status = "ready";
    assert.ok(await control.check());
    assert.equal(control.recovery(), undefined);
  }
});

test("an uncertain gateway owner, changed placement or competing startup cannot launch", async () => {
  const { gatewayRecovery } = await import("../../scripts/desktop/setup-gateway-recovery.mjs");
  for (const cause of ["unavailable", "occupied", "authority", "concurrent", "changed", "error"]) {
    let calls = 0, checked = 0;
    const control = gatewayRecovery({
      probe: async () => {
        checked++;
        if (cause === "unavailable") throw Error("private diagnostic");
        return cause === "occupied" || (cause === "changed" && checked > 1) ? "blocked" : "absent";
      },
      exclusive: work => cause === "concurrent" ? undefined : work(),
      authorize: async () => { if (cause === "error") throw Error("private diagnostic"); return cause !== "authority"; },
      start: async () => { calls++; },
      wait: async () => true,
    });
    assert.equal(await control.check(), false);
    assert.equal(calls, 0, cause);
  }
});

test("recovery respects the reviewed dispatcher order and never runs gateways together", async () => {
  const { checkGateways } = await import("../../scripts/desktop/setup-gateway-recovery.mjs");
  const calls = [];
  let workerReady = false;
  const manager = { async check() { calls.push("manager"); return true; } };
  const worker = { async check() { calls.push("worker"); return workerReady; } };
  assert.equal(await checkGateways(manager, worker, true), false);
  assert.deepEqual(calls.splice(0), ["worker"]);
  workerReady = true;
  assert.equal(await checkGateways(manager, worker, true), true);
  assert.deepEqual(calls.splice(0), ["worker", "manager"]);
  assert.equal(await checkGateways(manager, worker, false), true);
  assert.deepEqual(calls.splice(0), ["manager", "worker"]);
  assert.equal(await checkGateways(manager, undefined, true), false);
  assert.deepEqual(calls.splice(0), []);
  assert.equal(await checkGateways(manager, undefined, false), true);
  assert.deepEqual(calls.splice(0), ["manager"]);
});

test("recovery does not retry if the new gateway exits before the next health check", async () => {
  const { gatewayRecovery } = await import("../../scripts/desktop/setup-gateway-recovery.mjs");
  let calls = 0;
  const control = gatewayRecovery({
    probe: async () => "absent", exclusive: work => work(), authorize: async () => true,
    start: async () => { calls++; }, wait: async () => true,
  });
  assert.equal(await control.check(), true);
  assert.equal(await control.check(), false);
  assert.equal(control.recovery(), "reopen");
  assert.equal(calls, 1);
});

test("the strict native gateway check distinguishes unused and parked homes", {
  skip: !process.env.PRAXIS_TEST_WINDOWS_MANAGED_MCP_PYTHON && "Requires the qualified Hermes interpreter.",
}, async t => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { hermesEnvironment } = await import("@praxis/hermes-runtime");
  const home = await realpath(await mkdtemp(join(tmpdir(), "praxis-unused-")));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const probe = () => JSON.parse(execFileSync(process.env.PRAXIS_TEST_WINDOWS_MANAGED_MCP_PYTHON,
    ["-I", "-B", fileURLToPath(new URL("../../scripts/hermes/gateway-absence.py", import.meta.url))], {
      env: hermesEnvironment(home), input: JSON.stringify({ home }), encoding: "utf8", windowsHide: true, timeout: 12_000,
    }));
  assert.equal(probe(), true);
  await writeFile(join(home, "ESTOP"), "parked");
  assert.equal(probe(), false);
});

test("restoring a desktop never launches over a gateway which refused authentication", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-gateway-")));
  const env = () => Object.keys(process.env).filter(key => key.startsWith("PRAXIS_"));
  const previous = Object.fromEntries(env().map(key => [key, process.env[key]]));
  for (const key of env()) delete process.env[key];
  const probes = [];
  const server = createServer((request, response) => {
    probes.push(request.url);
    response.writeHead(401).end();
  });
  const launched = [];
  t.after(async () => {
    for (const key of env()) delete process.env[key];
    Object.assign(process.env, previous);
    delete globalThis.praxisGatewayTestSpawn;
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  globalThis.praxisGatewayTestSpawn = (_exe, args) => {
    launched.push(args.includes("gateway"));
    throw new Error("fixture never starts a real gateway");
  };
  await once(server.listen(0, "127.0.0.1"), "listening");
  const source = new URL("../../scripts/desktop/setup-runtime.mjs?gateway-refusal", import.meta.url).href;
  const mcp = new URL("../../scripts/desktop/setup-mcp.mjs", import.meta.url).href;
  const hooks = registerHooks({ resolve(name, context, next) {
    if (context.parentURL !== source) return next(name, context);
    const fixture = name === "node:child_process" ? "export const spawn = globalThis.praxisGatewayTestSpawn;"
      : name === "./setup-mcp.mjs" ? `export * from ${JSON.stringify(mcp)};
          export const managedMcpPackage = async () => ({ build: "a".repeat(64) });
          export const observeManagedMcp = async () => ({ state: "current" });` : undefined;
    if (!fixture) return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(fixture) };
  } });
  let setup;
  try { setup = await import(source); } finally { hooks.deregister(); }
  const settings = defaultSettings();
  settings.policy.axiomEnabled = false;
  process.env.PRAXIS_CONFIG_FILE = join(root, "settings.json");
  await writeFile(process.env.PRAXIS_CONFIG_FILE, JSON.stringify(settings));
  await mkdir(setup.managerHome(root));
  await writeFile(join(setup.managerHome(root), "config.yaml"), "kanban:\n  auto_decompose: false\n");
  const state = { ...await setup.newConnection(process.execPath, "praxis-manager", false),
    prepared: true, installWorker: false, managerModelReady: true };
  state.manager.port = server.address().port;
  await writeFile(join(root, "connection.json"), JSON.stringify(state));
  await setup.writeAuthority(root, state);
  const connection = await setup.restoreDesktopConnection(root);
  assert.ok(await connection.ready());
  for (let n = 0; !probes.length && n < 100; n++) await delay(20);
  assert.ok(probes.length);
  await delay(100);
  assert.deepEqual(launched, [], "a live listener denied the probe, so another launch is unsafe");
  assert.equal(connection.managerRecovery(), "unverified");
});

test("a running shared desktop restores a missing listener once, with its original profile and no turn", {
  skip: !process.env.PRAXIS_TEST_WINDOWS_MANAGED_MCP_PYTHON && "Requires the qualified Hermes interpreter.",
  timeout: 30_000,
}, async t => {
  const { EventEmitter } = await import("node:events");
  const { markSharedCodexProfile, sharedCodexProfileDirectory } = await import("../../scripts/desktop/setup-shared-codex.mjs");
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-recover-")));
  const env = () => Object.keys(process.env).filter(key => key.startsWith("PRAXIS_"));
  const previous = Object.fromEntries(env().map(key => [key, process.env[key]]));
  for (const key of env()) delete process.env[key];
  const probes = [], launches = [], ticks = [];
  let refuse = false;
  const server = createServer((request, response) => {
    probes.push([request.method, request.url]);
    if (refuse) return response.writeHead(401).end();
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      platform: "hermes-agent", auth: { type: "bearer", required: true },
      features: { run_submission: true, run_status: true },
    }));
  });
  const close = async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
  t.after(async () => {
    for (const key of env()) delete process.env[key];
    Object.assign(process.env, previous);
    delete globalThis.praxisGatewayFixture;
    await close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  globalThis.praxisGatewayFixture = {
    python: previous.PRAXIS_TEST_WINDOWS_MANAGED_MCP_PYTHON,
    source: root,
    schedule(check, ms) { ticks.push({ check, ms }); return { unref() {} }; },
    spawn(exe, args, options) {
      launches.push([exe === process.execPath, args, options.windowsHide]);
      const child = Object.assign(new EventEmitter(), { unref() {} });
      server.listen(Number(options.env.API_SERVER_PORT), "127.0.0.1", () => child.emit("spawn"));
      return child;
    },
  };
  const entry = new URL("../../scripts/desktop/setup-runtime.mjs?gateway-watch", import.meta.url).href;
  const mcp = new URL("../../scripts/desktop/setup-mcp.mjs", import.meta.url).href;
  const stubs = {
    "node:child_process": "export const {spawn} = globalThis.praxisGatewayFixture;",
    "node:timers": "export const setTimeout = globalThis.praxisGatewayFixture.schedule;",
    "./setup-hermes.mjs": `export const resolveHermesExecutable = async value => value;
      export const hermesPackageReleaseRoot = async () => globalThis.praxisGatewayFixture.source;
      export const hermesPython = async () => globalThis.praxisGatewayFixture.python;`,
    "./setup-mcp.mjs": `export * from ${JSON.stringify(mcp)};
      export const managedMcpPackage = async () => ({ build: "b".repeat(64) });
      export const observeManagedMcp = async () => ({ state: "current" });`,
  };
  const hooks = registerHooks({ resolve(name, context, next) {
    if (context.parentURL !== entry || !Object.hasOwn(stubs, name)) return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stubs[name]) };
  } });
  let setup;
  try { setup = await import(entry); } finally { hooks.deregister(); }
  const settings = defaultSettings();
  settings.policy.axiomEnabled = false;
  process.env.PRAXIS_CONFIG_FILE = join(root, "settings.json");
  await writeFile(process.env.PRAXIS_CONFIG_FILE, JSON.stringify(settings));
  await mkdir(setup.managerHome(root));
  const state = { ...await setup.newConnection(process.execPath, "praxis-manager", false),
    sharedCodexHome: join(root, "home"), prepared: true, installWorker: false, managerModelReady: true };
  for (const profile of [state.managerProfile, "praxis-worker"]) {
    const dir = sharedCodexProfileDirectory(state, profile);
    await mkdir(dir, { recursive: true });
    await markSharedCodexProfile(state, dir);
    await writeFile(join(dir, "config.yaml"), "gateway:\n  standalone: true\nkanban:\n  auto_decompose: false\n");
  }
  await once(server.listen(state.manager.port, "127.0.0.1"), "listening");
  await writeFile(join(root, "connection.json"), JSON.stringify(state));
  await setup.writeAuthority(root, state);
  const connection = await setup.restoreDesktopConnection(root);
  assert.ok(await connection.ready());
  for (let n = 0; !ticks.length && n < 150; n++) await delay(20);
  assert.deepEqual(ticks.map(tick => tick.ms), [30_000]);
  refuse = true;
  await ticks.shift().check();
  assert.equal(connection.managerRecovery(), "unverified");
  refuse = false;
  assert.ok(await connection.ready());
  assert.equal(connection.managerRecovery(), undefined, "a successful health refresh clears the old warning");
  assert.deepEqual(launches, []);
  await close();
  await writeFile(join(root, "connection.json"), JSON.stringify({ ...state, enrollWorkspace: true }));
  await ticks.shift().check();
  assert.equal(connection.managerRecovery(), "unverified");
  assert.deepEqual(launches, []);
  await writeFile(join(root, "connection.json"), JSON.stringify(state));
  await ticks.shift().check();
  assert.deepEqual(launches, [[true, ["-p", state.managerProfile, "gateway", "run"], true]]);
  assert.equal(connection.managerRecovery(), undefined);
  await ticks.shift().check();
  assert.equal(launches.length, 1);
  assert.ok(probes.length >= 3);
  assert.ok(probes.every(([method, path]) => method === "GET" && path === "/p/praxis-manager/v1/capabilities"));
});
