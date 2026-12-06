import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { managerOwnerBinding } from "@praxis/mcp";
import { defaultSettings } from "@praxis/settings";
import { fenceIdleManagedMcpOperations, OperationalStore } from "@praxis/state";
import { stampManagedMcpPackage } from "../apps/desktop/scripts/managed-mcp-build.mjs";
import { managedKanbanEnvironment, managerHome, managerOrigin, newConnection, restoreDesktopConnection, writeAuthority } from "../scripts/desktop-setup-runtime.mjs";
import { observeManagedMcp, withManagedMcpStartup } from "../scripts/desktop-setup-mcp.mjs";
import { stopProcess, until } from "./runtime/hermes-fixture.mjs";

async function listen(t, handler) {
  const server = createServer(handler);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test("desktop restoration refuses current Manager readiness from a legacy MCP listener", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-upgrade-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PRAXIS_")));
  for (const key of Object.keys(previous)) delete process.env[key];
  t.after(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith("PRAXIS_")) delete process.env[key];
    Object.assign(process.env, previous);
  });
  const settings = defaultSettings();
  settings.policy.axiomEnabled = false;
  const settingsFile = join(root, "settings.json");
  process.env.PRAXIS_CONFIG_FILE = settingsFile;
  await writeFile(settingsFile, JSON.stringify(settings));
  await mkdir(join(root, "hermes-manager"));
  await writeFile(join(root, "hermes-manager", "config.yaml"), "kanban:\n  auto_decompose: false\n");

  let state;
  const mcpPort = await listen(t, (request, response) => {
    if (request.headers.authorization !== "Bearer " + state.manager.mcp || request.url !== "/mcp") {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    request.resume();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "praxis", version: "1.0.0" } },
    }));
  });
  const managerPort = await listen(t, (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      platform: "hermes-agent", auth: { type: "bearer", required: true }, features: { run_submission: true },
    }));
  });
  state = { ...await newConnection(process.execPath, "praxis-manager", false), mcpPort, prepared: true, installWorker: false,
    managerModelReady: true };
  state.manager.port = managerPort;
  await writeFile(join(root, "connection.json"), JSON.stringify(state));
  await writeAuthority(root, state);
  const authorityPath = join(root, "authority.json");
  const authority = await readFile(authorityPath, "utf8");

  const restored = await restoreDesktopConnection(root);
  assert.ok(restored, "The fixture must reach the normal desktop restoration path.");
  assert.equal(await restored.ready(), false, "A legacy server name cannot attest the loaded managed package.");
  assert.equal(await readFile(authorityPath, "utf8"), authority);
});

async function packagedEntry(t, directory, firstBuild) {
  const host = join(directory, "host");
  const app = join(host, "app");
  const setup = join(host, "setup");
  const dependencies = join(host, "node_modules");
  await mkdir(app, { recursive: true });
  await cp(resolve("packages/shell/dist"), join(app, "dist"), { recursive: true });
  await cp(resolve("packages/shell/package.json"), join(app, "package.json"));
  await cp(resolve("scripts"), setup, { recursive: true });
  await symlink(resolve("node_modules"), dependencies, process.platform === "win32" ? "junction" : "dir");
  t.after(() => unlink(dependencies));

  const entry = join(app, "dist", "managed-mcp.js");
  const source = await readFile(entry, "utf8");
  const writeBuild = async build => {
    await writeFile(entry, source.replace("praxis-managed-mcp-development", build));
    await writeFile(join(app, "dist", "managed-mcp-build"), `${build}\n`);
  };
  await writeBuild(firstBuild);
  const { managedMcpPackage } = await import(pathToFileURL(join(setup, "desktop-setup-mcp.mjs")).href);
  const { inspectManagedMcpStartup } = await import(pathToFileURL(join(setup, "desktop-setup-runtime.mjs")).href);
  return { entry, writeBuild, readPackage: managedMcpPackage, inspect: inspectManagedMcpStartup };
}

async function fixtureHermesRuntime(home) {
  if (process.platform !== "win32") return { launcher: process.execPath, executable: process.execPath };
  const checkout = join(home, "hermes-agent");
  const bin = join(home, "bin");
  const launcher = join(bin, "hermes.exe");
  await Promise.all([checkout, bin].map(directory => mkdir(directory, { recursive: true })));
  const releaseRoot = await realpath(checkout);
  const key = createHash("sha256").update(releaseRoot).digest("hex").slice(0, 16);
  const install = join(home, "installs", key);
  const environment = join(install, "environments", "committed");
  const executable = join(environment, "Scripts", "hermes.exe");
  await mkdir(join(environment, "Scripts"), { recursive: true });
  await Promise.all([writeFile(launcher, "fixture"), writeFile(executable, "fixture"),
    writeFile(join(install, "facts.json"), JSON.stringify({ packages: { venv: { environment } } }))]);
  return { launcher, executable, releaseRoot };
}

async function exerciseWindowsOwner(home, child, state, root, key) {
  const helper = join(home, "hermes-managed-mcp-owner.py");
  await cp(resolve("scripts/hermes-managed-mcp-owner.py"), helper);
  await writeFile(join(home, "hermes-dispatcher-transfer.py"), `from contextlib import contextmanager
from pathlib import Path
def observe(request):
    owners = {"state": "ready", "idle": True}
    return {"board": "fixture", "dispatcher": "worker", "verifiedIdle": True, "claims": request["claims"],
            "manager": owners, "worker": owners}
def prepared_board_family(home):
    return "fixture", {}, [], [Path(home) / "fixture-board.sqlite"]
@contextmanager
def exact_tick_lock(path):
    yield
`);
  const board = { boardHome: home, claims: { active: 0, queued: 0, uncertain: 0 } };
  const environment = { PRAXIS_MANAGED_HOME: root, PRAXIS_MCP_CONFIG_FILE: join(root, "authority.json"),
    PRAXIS_HERMES_ORIGIN: managerOrigin(state), PRAXIS_MCP_PORT: String(state.mcpPort) };
  const call = (operation, fields = {}) => JSON.parse(execFileSync(process.env.PRAXIS_TEST_WINDOWS_MANAGED_MCP_PYTHON, ["-I", "-B", helper], {
    windowsHide: true, encoding: "utf8", timeout: 8000,
    input: JSON.stringify({ operation, board, environment, key, node: process.execPath, port: state.mcpPort, ...fields }),
  }));
  const owner = call("observe");
  assert.equal(owner?.pid, child.pid);
  assert.match(owner.birth, /^\d{1,20}$/);
  assert.equal(call("observe", { environment: { ...environment, PRAXIS_MANAGED_HOME: home } }), null);
  assert.equal(call("retire", { expected: { ...owner, birth: "1" } }), false);
  assert.equal(call("retire", { expected: owner, board: { ...board, claims: { ...board.claims, queued: 1 } } }), false);
  const active = createConnection({ port: state.mcpPort, host: "127.0.0.1" });
  await once(active, "connect");
  try { assert.equal(call("retire", { expected: owner }), false); }
  finally {
    const closed = once(active, "close");
    active.destroy();
    await closed;
  }
  assert.equal(child.exitCode, null, "Foreign, replaced and busy owners must not be retired.");
  assert.equal(call("retire", { expected: owner }), true);
  if (child.exitCode === null) await once(child, "exit");
  assert.equal(child.exitCode, 0);
}

test("Setup verifies the detached MCP build across same and different package paths", { timeout: 30_000 }, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-loaded-build-")));
  const root = join(home, "setup");
  await mkdir(managerHome(root), { recursive: true });
  const oldBuild = "a".repeat(64), newBuild = "b".repeat(64);
  const same = await packagedEntry(t, join(home, "original"), oldBuild);
  const separate = await packagedEntry(t, join(home, "replacement"), newBuild);
  let child;
  t.after(async () => {
    await stopProcess(child);
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const runtime = await fixtureHermesRuntime(join(home, "hermes"));
  const state = { ...await newConnection(runtime.launcher, "praxis-manager", false), prepared: true, installWorker: false,
    managerModelReady: true };
  await writeFile(join(root, "connection.json"), JSON.stringify(state));
  await writeAuthority(root, state);
  const authority = join(root, "authority.json");
  const originalAuthority = await readFile(authority, "utf8");
  const key = createHash("sha256").update(state.operatorToken).digest("hex");
  const kanban = managedKanbanEnvironment(root, state, runtime.executable, runtime.releaseRoot);
  const principal = "principal_praxis_manager";
  const binding = managerOwnerBinding(authority, join(root, "operations.sqlite"), kanban.PRAXIS_KANBAN_WORKTREE_IDENTITY, principal);
  const endpoint = `http://127.0.0.1:${state.mcpPort}/mcp`;
  const observe = (expected, proofKey = key) => observeManagedMcp({ endpoint, credential: state.manager.mcp, binding, key: proofKey, expected });
  const start = entry => spawn(process.execPath, [entry], { windowsHide: true, stdio: "ignore", env: { ...process.env, ...kanban,
    PRAXIS_MANAGED_HOME: root, PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_MCP_PORT: String(state.mcpPort),
    PRAXIS_MANAGED_REPORTING: "1", PRAXIS_MANAGED_MCP_KEY: key, PRAXIS_MANAGED_ACTIVATION_KEY: key,
    PRAXIS_HERMES_ORIGIN: managerOrigin(state), PRAXIS_HERMES_API_KEY: state.manager.gateway, PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: principal,
    PRAXIS_CONFIG_FILE: join(root, "settings.json"),
  } });
  child = start(same.entry);
  const before = await same.readPackage();
  const original = await until(async () => {
    const status = await observe(before);
    return status.state === "current" && status;
  }, "The authenticated old package did not become ready", 8000);
  assert.equal(original.evidence.pid, child.pid);
  assert.equal(await same.inspect(root, state), "current", "Setup must verify the same runtime binding as the desktop host.");

  await same.writeBuild(newBuild);
  const replaced = await same.readPackage();
  const moved = await separate.readPackage();
  assert.equal(replaced.build, newBuild);
  for (const candidate of [replaced, moved]) {
    const stale = await observe(candidate);
    assert.deepEqual(stale, { state: "stale", evidence: original.evidence });
  }
  assert.equal(await same.inspect(root, state), "stale");
  assert.equal(await separate.inspect(root, state), "stale");
  assert.equal(await same.inspect(root, { ...state, operatorToken: "z".repeat(43) }), "blocked");
  assert.deepEqual(await observe(before, "1".repeat(64)), { state: "blocked" });
  assert.equal(child.exitCode, null, "Readiness checks must preserve the older listener.");

  if (process.platform === "win32" && process.env.PRAXIS_TEST_WINDOWS_MANAGED_MCP_PYTHON) {
    await exerciseWindowsOwner(home, child, state, root, key);
  } else {
    await stopProcess(child);
  }
  child = start(separate.entry);
  const current = await until(async () => {
    const status = await observe(moved);
    return status.state === "current" && status;
  }, "The current package did not become ready", 8000);
  assert.equal(current.evidence.pid, child.pid);
  assert.notEqual(current.evidence.instance, original.evidence.instance);
  assert.deepEqual(await observe(moved), current, "Ordinary readiness reuses the compatible listener.");
  assert.equal(await separate.inspect(root, state), "current");
  assert.equal(await readFile(authority, "utf8"), originalAuthority);
});

test("simultaneous managed MCP startup cannot enter the same Setup writer fence", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-startup-fence-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const owner = withManagedMcpStartup(root, async () => {
    entered.resolve();
    await finish.promise;
    return "owner";
  });
  await Promise.race([owner, entered.promise]);
  try { assert.equal(await withManagedMcpStartup(root, () => "competing startup"), undefined); }
  finally { finish.resolve(); }
  assert.equal(await owner, "owner");
  assert.equal(await withManagedMcpStartup(root, () => "next startup"), "next startup");
});

test("the upgrade writer fence preserves durable queued controls", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-operation-fence-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(root, "operations.sqlite");
  const store = new OperationalStore(path);
  store.close();
  const release = fenceIdleManagedMcpOperations(path);
  assert.ok(release);
  const competing = new DatabaseSync(path, { timeout: 0 });
  try { assert.throws(() => competing.exec("BEGIN IMMEDIATE"), { errcode: 5 }); }
  finally { competing.close(); release(); }
  const writer = new OperationalStore(path);
  try {
    writer.recordTask({ schemaVersion: 1, id: "task_managed_upgrade", title: "Retain deployed queue" });
    writer.management.enqueue({ id: "event_managed_upgrade", kind: "direction", taskId: "task_managed_upgrade", instruction: "Keep queued" }, Date.now());
    const queued = writer.management.list();
    assert.equal(fenceIdleManagedMcpOperations(path), undefined);
    assert.deepEqual(writer.management.list(), queued);
  } finally { writer.close(); }
});

test("the native assembler embeds a deterministic managed build that follows the staged code", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-package-build-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const stamp = async (label, setupSource) => {
    const host = join(root, label);
    for (const folder of ["app/dist", "setup", "node_modules"]) await mkdir(join(host, folder), { recursive: true });
    const entry = join(host, "app", "dist", "managed-mcp.js");
    await writeFile(entry, 'const build = "praxis-managed-mcp-development";\n');
    await writeFile(join(host, "setup", "runtime.mjs"), setupSource);
    await stampManagedMcpPackage(host);
    const build = (await readFile(join(host, "app", "dist", "managed-mcp-build"), "utf8")).trim();
    assert.match(build, /^[a-f0-9]{64}$/);
    assert.equal(await readFile(entry, "utf8"), `const build = "${build}";\n`);
    return build;
  };
  const first = await stamp("first", "const owner = 1;\n");
  assert.equal(await stamp("copy", "const owner = 1;\n"), first);
  assert.notEqual(await stamp("other", "const owner = 2;\n"), first);
});
