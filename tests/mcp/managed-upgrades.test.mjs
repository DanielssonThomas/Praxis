import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { registerHooks } from "node:module";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { ApprovalService } from "@praxis/approvals";
import { managerOwnerBinding } from "@praxis/mcp";
import { defaultSettings } from "@praxis/settings";
import { fenceIdleManagedMcpOperations, OperationalStore } from "@praxis/state";
import { stampManagedMcpPackage } from "../../apps/desktop/scripts/managed-mcp-build.mjs";
import { managedKanbanEnvironment, managerHome, managerOrigin, newConnection, restoreDesktopConnection, writeAuthority } from "../../scripts/desktop/setup-runtime.mjs";
import { observeManagedMcp, withManagedMcpStartup } from "../../scripts/desktop/setup-mcp.mjs";
import { stopProcess, until } from "../runtime/hermes/fixture.mjs";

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
  assert.equal(restored.managerRecovery?.(), "unverified");
});

test("desktop recovery releases the operational writer before returning to the HTTP host", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-barrier-")));
  const previous = { ...process.env };
  const clean = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("PRAXIS_")) delete process.env[key];
  };
  clean();
  t.after(async () => {
    clean();
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const settings = defaultSettings();
  settings.policy.axiomEnabled = false;
  process.env.PRAXIS_CONFIG_FILE = join(root, "settings.json");
  await writeFile(process.env.PRAXIS_CONFIG_FILE, JSON.stringify(settings));
  await mkdir(managerHome(root));
  await writeFile(join(managerHome(root), "config.yaml"), "kanban:\n  auto_decompose: false\n");
  const state = { ...await newConnection(process.execPath, "praxis-manager", false),
    prepared: true, installWorker: false, managerModelReady: true };
  let gatewayProbes = 0;
  state.manager.port = await listen(t, (_request, response) => {
    gatewayProbes++;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      platform: "hermes-agent", auth: { type: "bearer", required: true }, features: { run_submission: true },
    }));
  });
  await writeFile(join(root, "connection.json"), JSON.stringify(state));
  await writeAuthority(root, state);
  const path = join(root, "operations.sqlite");
  new OperationalStore(path).close();
  const actual = pathToFileURL(resolve("scripts/desktop/setup-mcp.mjs")).href;
  const fixture = `
    import { DatabaseSync } from 'node:sqlite';
    import { join } from 'node:path';
    export * from ${JSON.stringify(actual)};
    export const managedMcpPackage = async () => ({ build: "a".repeat(64) });
    let attempts = 0;
    export const observeManagedMcp = async () => attempts > 1 ? { state: "current" } : { state: "stale", evidence: { pid: 123 } };
    export async function withManagedMcpStartup(home) {
      const writer = new DatabaseSync(join(home, "operations.sqlite"));
      try {
        writer.exec('BEGIN IMMEDIATE');
        await new Promise(resolve => setTimeout(resolve, 200));
        return ++attempts > 1;
      } finally { writer.close(); }
    }
  `;
  const source = pathToFileURL(resolve("scripts/desktop/setup-runtime.mjs")).href + "?writer-test";
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === source && specifier === "./setup-mcp.mjs") {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(fixture) };
    }
    return next(specifier, context);
  } });
  let restore;
  try { ({ restoreDesktopConnection: restore } = await import(source)); }
  finally { hook.deregister(); }
  let upgrades = 0;
  const restored = await restore(root, undefined, () => upgrades++);
  const writer = new DatabaseSync(path, { timeout: 0 });
  try {
    assert.doesNotThrow(() => writer.exec("BEGIN IMMEDIATE"), "The host observed a live service retirement fence.");
    assert.equal(upgrades, 1);
    assert.equal(await restored.ready(), false);
    assert.equal(restored.managerRecovery(), "previous");
    assert.equal(gatewayProbes, 0);
  } finally { writer.close(); }
  clean();
  process.env.PRAXIS_CONFIG_FILE = join(root, "settings.json");
  const recovered = await restore(root, undefined, () => upgrades++);
  assert.equal(upgrades, 2);
  assert.equal(await recovered.ready(), true);
  assert.equal(recovered.managerRecovery(), undefined);
  await until(() => gatewayProbes > 0, "Restoration skipped the Manager gateway after the verified replacement.", 2_000);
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
  const { managedMcpPackage } = await import(pathToFileURL(join(setup, "desktop", "setup-mcp.mjs")).href);
  const { inspectManagedMcpStartup } = await import(pathToFileURL(join(setup, "desktop", "setup-runtime.mjs")).href);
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
  const helper = join(home, "managed-mcp-owner.py");
  await cp(resolve("scripts/hermes/managed-mcp-owner.py"), helper);
  await writeFile(join(home, "dispatcher-transfer.py"), `from contextlib import contextmanager
from pathlib import Path
import os
class Board:
    def kanban_db_path(self, slug):
        return Path(os.environ["FIXTURE_BOARDS"]) / (slug + ".sqlite")
    def boards_root(self):
        return Path(os.environ["FIXTURE_BOARDS"])
    def _host_prefix(self):
        return "fixture:"
    def _has_sticky_block(self, database, card):
        return database.execute("SELECT 1 FROM task_events WHERE task_id=? AND kind='blocked'", (card,)).fetchone() is not None
    def _parents_satisfied(self, database, card):
        return database.execute("SELECT 1 FROM task_links JOIN tasks ON tasks.id=parent_id WHERE child_id=? "
                                "AND status NOT IN ('done','archived')", (card,)).fetchone() is None
kanban_db = Board()
def list_boards(include_archived):
    return [{"slug": "default"}, {"slug": "history", "archived": True}]
def file_identity(path):
    info = path.stat()
    return [str(path), info.st_dev, info.st_ino]
def _process_fingerprint(pid):
    return "fixture|1"
def observe(request):
    owners = {"state": "ready", "idle": True}
    return {"board": "fixture", "dispatcher": "worker", "verifiedIdle": True, "claims": request["claims"],
            "manager": owners, "worker": owners}
def prepared_board_family(home):
    return "fixture", {}, [], [Path(home) / "default.sqlite"]
@contextmanager
def exact_tick_lock(path):
    yield
`);
  for (const name of ["default", "history"]) {
    const database = new DatabaseSync(join(home, `${name}.sqlite`));
    database.exec(`CREATE TABLE tasks(id, idempotency_key, workspace_kind, workspace_path, assignee, branch_name,
      status, current_run_id, claim_lock, claim_expires, worker_pid, started_at, completed_at, worker_started_at,
      last_heartbeat_at, session_id, last_failure_error, result, consecutive_failures INTEGER NOT NULL DEFAULT 0,
      block_kind, block_recurrences INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE task_runs(id INTEGER,task_id,status,outcome,started_at,ended_at,claim_lock,worker_pid,worker_started_at);
      CREATE TABLE task_events(task_id,run_id INTEGER,kind,payload);
      CREATE TABLE task_links(parent_id,child_id);`);
    database.close();
  }
  const operationScope = n => {
    const digest = String(n).repeat(64), key = `worker_${digest}`;
    return { key, path: join(home, key), branch: `praxis/worker/${digest}`, assignee: "worker" };
  };
  const ended = { ...operationScope(1), kind: "ended-worker", card: "t_abcd0123", run: "9" };
  const unsubmitted = { ...operationScope(2), kind: "pre-submit", ownerPid: 2147483647 };
  const adoptionScope = operationScope(3);
  const adopted = { ...adoptionScope, kind: "ended-worker", card: "t_abcd4321", run: "11",
    adoption: { operation: adoptionScope.key, digest: "e".repeat(64), approval: "f".repeat(64),
      intakeKey: "intake_aabbccdd-1234-4321-8888-001122334455" } };
  const work = new DatabaseSync(join(home, "default.sqlite"));
  const taskFields = "id,idempotency_key,workspace_kind,workspace_path,assignee,branch_name,status,current_run_id,claim_lock,claim_expires,worker_pid";
  for (const candidate of [ended, adopted]) {
    work.prepare(`INSERT INTO tasks (${taskFields}) VALUES (?,?,'dir',?, ?,?,'blocked',NULL,NULL,NULL,NULL)`)
      .run(candidate.card, candidate.adoption?.intakeKey ?? candidate.key, candidate.path, candidate.assignee,
        candidate.adoption ? candidate.branch : null);
    work.prepare("INSERT INTO task_runs VALUES (?,?,'blocked','blocked',1,2,'fixture:claim',NULL,NULL)")
      .run(Number(candidate.run), candidate.card);
    for (const [kind, receipt] of Object.entries({ claimed: { lock: "fixture:claim", run_id: Number(candidate.run) },
      spawned: { pid: 2147483646, started_at: "fixture|1" }, worker_bound: { pid: 2147483645, started_at: "fixture|2", claim_lock: "fixture:claim" },
      worker_result: { pid: 2147483645, exit_code: 1, claim_lock: "fixture:claim" } })) {
      work.prepare("INSERT INTO task_events VALUES (?,?,?,?)").run(candidate.card, Number(candidate.run), kind, JSON.stringify(receipt));
    }
  }
  work.prepare("INSERT INTO task_events VALUES (?,NULL,'admitted_prepared_adoption',?)").run(adopted.card,
    JSON.stringify({ ...adopted.adoption, card: adopted.card, branch: adopted.branch, preparedKey: adopted.key, released: "todo" }));
  const board = { boardHome: home, claims: { active: 0, queued: 0, uncertain: 0 } };
  const environment = { PRAXIS_MANAGED_HOME: root, PRAXIS_MCP_CONFIG_FILE: join(root, "authority.json"),
    PRAXIS_HERMES_ORIGIN: managerOrigin(state), PRAXIS_MCP_PORT: String(state.mcpPort),
    PRAXIS_KANBAN_HERMES_HOME: home, PRAXIS_KANBAN_BOARD: "default" };
  const call = (operation, fields = {}) => JSON.parse(execFileSync(process.env.PRAXIS_TEST_WINDOWS_MANAGED_MCP_PYTHON, ["-I", "-B", helper], {
    windowsHide: true, encoding: "utf8", timeout: 8000, env: { ...process.env, FIXTURE_BOARDS: home },
    input: JSON.stringify({ operation, board, environment, key, node: process.execPath, port: state.mcpPort,
      operationCount: fields.operations?.length ?? 0, ...fields }),
  }));
  const owner = call("observe");
  assert.equal(owner?.pid, child.pid);
  assert.match(owner.birth, /^\d{1,20}$/);
  assert.equal(call("observe", { environment: { ...environment, PRAXIS_MANAGED_HOME: home } }), null);
  assert.equal(call("retire", { expected: { ...owner, birth: "1" } }), false);
  assert.equal(call("retire", { expected: owner, board: { ...board, claims: { ...board.claims, queued: 1 } } }), false);
  const maintenance = { expected: owner, operations: [ended, unsubmitted, adopted], independentlyOwnedCards: [ended.card, adopted.card] };
  try {
    work.exec("BEGIN IMMEDIATE");
    try { assert.equal(call("retire", maintenance), null, "The native writer cannot be displaced."); }
    finally { work.exec("ROLLBACK"); }
    assert.equal(call("retire", { ...maintenance, operations: [ended, { ...unsubmitted, ownerPid: process.pid }] }), false);
    assert.equal(call("retire", { ...maintenance, operations: [{ ...ended, run: "8" }, unsubmitted] }), false);
    assert.equal(call("retire", { ...maintenance, operations: [{ ...adopted, adoption: { ...adopted.adoption, approval: "d".repeat(64) } }] }), false);
    work.prepare("UPDATE tasks SET branch_name=? WHERE id=?").run("praxis/worker/wrong", adopted.card);
    assert.equal(call("retire", maintenance), false, "The adopted checkout must retain its exact native branch.");
    work.prepare("UPDATE tasks SET branch_name=? WHERE id=?").run(adopted.branch, adopted.card);
    work.exec("UPDATE task_runs SET claim_lock='fixture:changed'");
    assert.equal(call("retire", maintenance), false, "A changed claim cannot hand off the listener.");
    work.exec("UPDATE task_runs SET claim_lock='fixture:claim'");
    work.prepare("INSERT INTO task_events VALUES (?,9,'worker_registered',?)")
      .run(ended.card, JSON.stringify({ pid: process.pid, started_at: "fixture|1" }));
    assert.equal(call("retire", maintenance), false, "A registered Worker process is independently protected.");
    work.exec("DELETE FROM task_events WHERE kind='worker_registered'");
    const archive = new DatabaseSync(join(home, "history.sqlite"));
    try {
      archive.prepare("INSERT INTO tasks(id,idempotency_key) VALUES('t_conflict',?)").run(unsubmitted.key);
      assert.equal(call("retire", maintenance), false, "An archived native receipt keeps pre-submit uncertainty held.");
      archive.exec("DELETE FROM tasks WHERE id='t_conflict'");
    } finally { archive.close(); }
    const shared = "t_abcd9876";
    work.prepare("UPDATE tasks SET status='todo' WHERE id=?").run(ended.card);
    work.prepare(`INSERT INTO tasks (${taskFields}) VALUES (?,NULL,'dir',?, ?,NULL,'blocked',NULL,NULL,NULL,NULL)`)
      .run(shared, ended.path, ended.assignee);
    work.prepare("INSERT INTO task_runs VALUES (12,?,'blocked','blocked',1,2,'fixture:child',NULL,NULL)").run(shared);
    const event = work.prepare("INSERT INTO task_events VALUES (?,?,?,?)");
    for (const [kind, receipt] of Object.entries({ claimed: { lock: "fixture:child", run_id: 12 },
      spawned: { pid: 2147483644, started_at: "fixture|1" }, worker_bound: { pid: 2147483643, started_at: "fixture|2", claim_lock: "fixture:child" },
      worker_result: { pid: 2147483643, exit_code: 1, claim_lock: "fixture:child" }, blocked: {} })) {
      event.run(shared, 12, kind, JSON.stringify(receipt));
    }
    assert.equal(call("retire", maintenance), false, "An unrelated matching checkout remains held.");
    event.run(ended.card, null, "decomposed", JSON.stringify({ child_ids: [shared], root_assignee: ended.assignee }));
    event.run(shared, null, "created", JSON.stringify({ from_decompose_of: ended.card }));
    assert.equal(call("retire", maintenance), false, "The historical receipts do not substitute for the graph edge.");
    work.prepare("INSERT INTO task_links VALUES (?,?)").run(shared, ended.card);
    assert.equal(call("retire", { ...maintenance, independentlyOwnedCards: undefined }), false,
      "An unavailable reservation projection keeps the shared checkout held.");
    assert.equal(call("retire", { ...maintenance, independentlyOwnedCards: [...maintenance.independentlyOwnedCards, shared] }), false,
      "A separately owned card remains protected even when the native graph matches.");
    work.prepare("UPDATE task_events SET payload=? WHERE task_id=? AND kind='created'")
      .run(JSON.stringify({ from_decompose_of: adopted.card }), shared);
    assert.equal(call("retire", maintenance), false, "The child's creation receipt must name the exact ordinary prepared root.");
    work.prepare("UPDATE task_events SET payload=? WHERE task_id=? AND kind='created'")
      .run(JSON.stringify({ from_decompose_of: ended.card }), shared);
    work.prepare("UPDATE task_runs SET claim_lock='fixture:changed' WHERE task_id=?").run(shared);
    assert.equal(call("retire", maintenance), false, "The child's terminal claim requires its exact owner receipts.");
    work.prepare("UPDATE task_runs SET claim_lock='fixture:child' WHERE task_id=?").run(shared);
    const waiting = "t_abcd9877", dependency = "t_abcd9878";
    const addTask = work.prepare(`INSERT INTO tasks (${taskFields}) VALUES (?,NULL,'dir',?, ?,NULL,?,NULL,NULL,NULL,NULL)`);
    addTask.run(waiting, ended.path, ended.assignee, "todo");
    addTask.run(dependency, join(home, "separate-directory"), ended.assignee, "blocked");
    work.prepare("UPDATE task_events SET payload=? WHERE task_id=? AND kind='decomposed'")
      .run(JSON.stringify({ child_ids: [shared, waiting, dependency], root_assignee: ended.assignee }), ended.card);
    const link = work.prepare("INSERT INTO task_links VALUES (?,?)");
    for (const card of [waiting, dependency]) {
      link.run(card, ended.card);
      event.run(card, null, "created", JSON.stringify({ from_decompose_of: ended.card }));
    }
    link.run(dependency, waiting);
    event.run(waiting, null, "linked", JSON.stringify({ parent: dependency, child: waiting }));
    event.run(waiting, null, "commented", JSON.stringify({ author: "fixture", len: 8 }));
    work.prepare("UPDATE tasks SET started_at=1 WHERE id=?").run(waiting);
    assert.equal(call("retire", maintenance), false, "A zero-run row with a recorded start is not a never-started child.");
    work.prepare("UPDATE tasks SET started_at=NULL WHERE id=?").run(waiting);
    event.run(waiting, null, "worker_bound", JSON.stringify({ pid: 2147483642, started_at: "fixture|2" }));
    assert.equal(call("retire", maintenance), false, "An orphan native worker receipt cannot establish never-started ownership.");
    work.prepare("DELETE FROM task_events WHERE task_id=? AND kind='worker_bound'").run(waiting);
    work.prepare("UPDATE tasks SET status='done' WHERE id=?").run(dependency);
    assert.equal(call("retire", maintenance), false, "A dependency change can make the zero-run child eligible to dispatch.");
    work.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(dependency);
    for (let index = 0; index < 64; index++) {
      addTask.run(`t_e${index.toString(16).padStart(7, "0")}`, ended.path, ended.assignee, "blocked");
    }
    assert.equal(call("retire", maintenance), false, "Checkout alias enumeration rejects overflow.");
    work.exec("DELETE FROM tasks WHERE id LIKE 't_e%'");
  } finally { work.close(); }
  const active = createConnection({ port: state.mcpPort, host: "127.0.0.1" });
  await once(active, "connect");
  try { assert.equal(call("retire", { expected: owner }), false); }
  finally {
    const closed = once(active, "close");
    active.destroy();
    await closed;
  }
  assert.equal(child.exitCode, null, "Foreign, replaced and busy owners must not be retired.");
  const records = [...maintenance.operations];
  for (let index = 0; index < 62; index++) {
    const digest = createHash("sha256").update("prior-reservation-" + index).digest("hex");
    const key = "worker_" + digest;
    records.push({ ...unsubmitted, key, path: join(home, key), branch: "praxis/worker/" + digest });
  }
  assert.equal(records.length, 65);
  const large = { ...maintenance, operations: records };
  for (const tail of [unsubmitted, { ...records.at(-1), ownerPid: process.pid },
    { ...records.at(-1), branch: unsubmitted.branch }]) {
    assert.equal(call("retire", { ...large, operations: [...records.slice(0, -1), tail] }), false);
  }
  assert.equal(call("retire", { ...large, operations: records.slice(0, -1), operationCount: 65 }), false);
  assert.equal(call("retire", { ...large, operationCount: null }), false);
  assert.equal(call("retire", { ...large, excess: "x".repeat(4 * 1024 * 1024) }), null);
  assert.equal(call("retire", { ...large, operations: [...records.slice(1), { ...ended, run: "8" }] }), false);
  assert.equal(child.exitCode, null, "A partial or invalid proof must not retire the service.");
  assert.equal(call("retire", large), true, "The owner must corroborate the entire history, including record 65.");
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
    await exerciseWindowsOwner(managerHome(root), child, state, root, key);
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

test("an idle handoff tolerates a short writer but never retires through a held lock", { timeout: 10_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-short-writer-")));
  const path = join(root, "operations.sqlite");
  new OperationalStore(path).close();
  const competing = new DatabaseSync(path, { timeout: 0 });
  competing.exec("CREATE TABLE handoff_fixture (value INTEGER)");
  const writer = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    // Match OperationalStore so a transient reader cannot abort the fixture's commit.
    const db = new DatabaseSync(workerData, { timeout: 5_000 });
    db.exec("BEGIN IMMEDIATE; INSERT INTO handoff_fixture VALUES (1)");
    parentPort.once("message", () => setTimeout(() => { db.exec("COMMIT"); db.close(); }, 100));
    parentPort.postMessage("locked");
  `, { eval: true, workerData: path });
  t.after(async () => {
    await writer.terminate();
    competing.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let calls = 0;
  const handoff = {
    board: "b".repeat(64),
    onPendingWork: () => assert.fail("A writer alone does not prove a pending job"),
    proveAndRetire(candidates) {
      calls++;
      assert.deepEqual(candidates, []);
      assert.throws(() => competing.exec("BEGIN IMMEDIATE"), { errcode: 5 });
      return true;
    },
  };
  await once(writer, "message");
  assert.equal(fenceIdleManagedMcpOperations(path), undefined, "a probe must still yield immediately");
  const exited = once(writer, "exit");
  writer.postMessage("release");
  const retired = await fenceIdleManagedMcpOperations(path, handoff);
  assert.deepEqual(await exited, [0]);
  assert.equal(competing.prepare("SELECT value FROM handoff_fixture").get()?.value, 1);
  assert.equal(retired, true);
  competing.exec("BEGIN IMMEDIATE");
  try { assert.equal(await fenceIdleManagedMcpOperations(path, handoff), false); }
  finally { competing.exec("ROLLBACK"); }
  assert.equal(calls, 1, "no second or uncertain retirement");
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
    let pending = 0;
    assert.equal(await fenceIdleManagedMcpOperations(path, { board: "b".repeat(64), onPendingWork: () => pending++,
      proveAndRetire: () => assert.fail("Queued control must block retirement") }), false);
    assert.equal(pending, 1);
    assert.equal(fenceIdleManagedMcpOperations(path), undefined);
    assert.deepEqual(writer.management.list(), queued);
  } finally { writer.close(); }
});

test("the maintenance handoff fences ended Worker history for an exact native owner to prove", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-worker-fence-")));
  let other;
  t.after(async () => {
    other?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const path = join(root, "operations.sqlite");
  const store = new OperationalStore(path);
  const workspaceId = "workspace_mcp_maintenance";
  const workspace = { name: "Historical", root: join(root, "historical"), kind: "personal", mode: "existing" };
  await mkdir(workspace.root);
  store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, schemaVersion: 1,
    id: workspaceId, onboarding: { discovery: "ready", managerInit: "skipped" } });
  const source = { workspaceId, path: join(workspace.root, "source"), repositoryAnchor: "repo", checkoutAnchor: "checkout",
    checkoutRootAnchor: "checkout-root", workspaceRoot: workspace.root, worktreeRoot: join(workspace.root, "praxis", "worktrees"),
    worktreeRootAnchor: "worker-root", revision: "a".repeat(40), base: "refs/heads/trunk" };
  store.workspaces.registerRepositories(workspaceId, [{ ...source, label: "Fixture", alias: "Fixture", remoteKey: null }]);
  const [{ id: repositoryId, checkouts: [{ id: checkoutId }] }] = store.workspaces.repositoriesFor(workspaceId);
  const requestId = "event_mcp_maintenance", sessionId = "session_mcp_maintenance", taskId = "task_mcp_maintenance";
  const id = "worker_" + createHash("sha256").update(JSON.stringify([requestId, sessionId])).digest("hex");
  const board = "b".repeat(64), branch = "praxis/worker/" + id.slice(7);
  const worker = { schemaVersion: 1, id, requestId, sessionId, taskId, source: { ...source, repositoryId, checkoutId },
    board, path: join(source.worktreeRoot, id), branch, assignee: "praxis-worker", scopeDigest: "c".repeat(64),
    ownerPid: process.pid, preparation: "ready", dispatch: "queued", retention: "modified",
    staged: { rootAnchor: "worker-checkout", gitAnchor: "worker-git" },
    native: { taskId: "t_aabbccdd", status: "blocked", runId: "7", outcome: "failed" } };
  await mkdir(worker.path, { recursive: true });
  const marker = join(worker.path, "dirty-local-work.txt");
  await writeFile(marker, "Keep private local work\n");
  store.recordTask({ schemaVersion: 1, id: taskId, title: "Historical" });
  store.recordSession({ schemaVersion: 1, id: sessionId, taskId });
  store.managerDelegations.insert({ requestId, sessionId, taskId, workspaceId, repositoryId, checkoutId, base: source.base,
    revision: source.revision, profile: { name: worker.assignee } });
  assert.ok(store.workerWorktrees.reserve(worker));
  store.close();
  other = new DatabaseSync(path, { timeout: 0 });
  const saved = other.prepare("SELECT payload,revision FROM worker_worktree").get();
  assert.equal(fenceIdleManagedMcpOperations(path), undefined);
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, async proveAndRetire(candidates, independentlyOwnedCards) {
    assert.deepEqual(candidates, [{ kind: "ended-worker", key: id, path: worker.path, branch, assignee: worker.assignee,
      card: worker.native.taskId, run: worker.native.runId }]);
    assert.deepEqual(independentlyOwnedCards, [worker.native.taskId]);
    assert.throws(() => other.exec("BEGIN IMMEDIATE"), { errcode: 5 });
    return true;
  } }), true);
  assert.deepEqual(other.prepare("SELECT payload,revision FROM worker_worktree").get(), saved);
  assert.equal(await readFile(marker, "utf8"), "Keep private local work\n");
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, proveAndRetire: () => false }), false);
  other.exec("BEGIN IMMEDIATE; ROLLBACK");
  other.prepare(`INSERT INTO worker_application_lease (id,worker_id,owner_pid,source_identity,input_digest,status)
    VALUES ('lease',?,?,?,?, 'releasing')`).run(id, process.pid, "source", "input");
  let pending = 0;
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, onPendingWork: () => pending++,
    proveAndRetire: () => assert.fail("Live application lease") }), false);
  assert.equal(pending, 1);

  other.exec("DELETE FROM worker_application_lease");
  const interruptedStore = new OperationalStore(path);
  const secondId = "workspace_mcp_historical_other";
  const second = { ...workspace, name: "Another workspace", root: join(root, "another") };
  await mkdir(second.root);
  interruptedStore.workspaces.register(interruptedStore.workspaces.beginPreparation(second), { ...second, schemaVersion: 1,
    id: secondId, onboarding: { discovery: "ready", managerInit: "skipped" } });
  const secondSource = { ...source, workspaceId: secondId, path: join(second.root, "source"), workspaceRoot: second.root,
    worktreeRoot: join(second.root, "praxis", "worktrees") };
  interruptedStore.workspaces.registerRepositories(secondId, [{ ...secondSource, label: "Fixture", alias: "Fixture", remoteKey: null }]);
  const [{ id: otherRepository, checkouts: [{ id: otherCheckout }] }] = interruptedStore.workspaces.repositoriesFor(secondId);
  const uncertainIds = { requestId: "event_uncertain_mcp", sessionId: "session_uncertain_mcp", taskId: "task_uncertain_mcp" };
  const actionId = "action_uncertain_mcp", approvalId = "approval_uncertain_mcp";
  const stageId = stage => "event_" + createHash("sha256").update(JSON.stringify([actionId, stage])).digest("hex");
  const uncertainKey = "worker_" + createHash("sha256").update(JSON.stringify([uncertainIds.requestId, uncertainIds.sessionId])).digest("hex");
  const { native: previousRun, ...beforeSubmit } = worker;
  assert.ok(previousRun);
  const uncertainWorker = { ...beforeSubmit, ...uncertainIds, id: uncertainKey, path: join(secondSource.worktreeRoot, uncertainKey),
    source: { ...secondSource, repositoryId: otherRepository, checkoutId: otherCheckout },
    branch: "praxis/worker/" + uncertainKey.slice(7), ownerPid: 2147483647, preparation: "interrupted", dispatch: "unsubmitted",
    retention: "unverified" };
  const request = { schemaVersion: 1, id: uncertainIds.requestId, occurredAt: "2026-01-01T00:00:00Z", kind: "action.requested",
    subject: { kind: "task", id: uncertainIds.taskId }, details: { type: "action_request", actorId: "principal_mcp_maintenance",
      action: { schemaVersion: 1, id: actionId, kind: "task.delegate", target: { kind: "task", id: uncertainIds.taskId } } } };
  const stage = (stage, value) => ({ ...request, id: stageId(stage), kind: `action.${stage}`, subject: { kind: "action", id: actionId },
    details: { type: "action_lifecycle", requestId: request.id, actionId, transition: { stage, value } } });
  interruptedStore.recordTask({ schemaVersion: 1, id: uncertainIds.taskId, title: "Interrupted" });
  interruptedStore.recordSession({ schemaVersion: 1, id: uncertainIds.sessionId, taskId: uncertainIds.taskId });
  interruptedStore.appendEvent(request);
  interruptedStore.appendEvent(stage("evaluation", { mode: "approval", scopeDigest: worker.scopeDigest,
    approval: { schemaVersion: 1, id: approvalId, actionId }, sessionId: uncertainIds.sessionId, expiresAt: "2026-01-02T00:00:00Z" }));
  interruptedStore.appendEvent(stage("decision", { kind: "approve", scopeDigest: worker.scopeDigest, approvalId }));
  interruptedStore.appendEvent(stage("settlement", { outcome: "uncertain", reason: "Interrupted before native submission" }));
  interruptedStore.managerDelegations.insert({ ...uncertainIds, workspaceId: secondId, repositoryId: otherRepository, checkoutId: otherCheckout, base: source.base,
    revision: source.revision, profile: { name: worker.assignee } });
  assert.ok(interruptedStore.workerWorktrees.reserve(uncertainWorker));
  interruptedStore.close();
  const history = other.prepare("SELECT id,payload FROM operational_records ORDER BY sequence").all();
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, proveAndRetire(candidates) {
    assert.deepEqual(candidates[0], { kind: "pre-submit", key: uncertainKey, path: uncertainWorker.path,
      branch: uncertainWorker.branch, assignee: uncertainWorker.assignee, ownerPid: uncertainWorker.ownerPid });
    assert.equal(candidates.length, 2);
    return true;
  } }), true);
  assert.deepEqual(other.prepare("SELECT id,payload FROM operational_records ORDER BY sequence").all(), history);

  // A checkout failure may leave only the original reservation. Never infer that a
  // directory belongs to Praxis. The retired service still requires exact native absence.
  const replace = other.prepare("UPDATE worker_worktree SET payload=? WHERE id=?");
  const { staged, ...unstaged } = uncertainWorker;
  assert.ok(staged);
  const checkUnstaged = async (item, expected) => {
    replace.run(JSON.stringify(item), uncertainKey);
    let received = false;
    assert.equal(await fenceIdleManagedMcpOperations(path, { board, proveAndRetire(candidates) {
      received = true;
      assert.deepEqual(candidates[0], { kind: "pre-submit", key: uncertainKey, path: uncertainWorker.path,
        branch: uncertainWorker.branch, assignee: uncertainWorker.assignee, ownerPid: uncertainWorker.ownerPid });
      assert.equal(candidates.length, 2);
      return false;
    } }), false, "the native owner can always refuse");
    assert.equal(received, expected, "only an exact pre-staging interruption can reach native verification");
  };
  await checkUnstaged(unstaged, true);
  await checkUnstaged({ ...unstaged, admissionFailure: "checkout" }, true);
  for (const change of [{ staged: null }, { staged: { rootAnchor: "partial" } }, { native: previousRun },
    { projectReadiness: { status: "failed" } }, { admissionFailure: "reporting" }, { preparedBrief: "late" },
    { adoption: {} }, { result: {} }, { resumeReview: {} }, { mergedRelease: {} }, { dispatch: "submitting" },
    { preparation: "preparing" }, { retention: "active" }, { ownerPid: 0 }, { branch: "praxis/worker/other" },
    { path: secondSource.worktreeRoot }, { scopeDigest: "b".repeat(64) }]) {
    await checkUnstaged({ ...unstaged, ...change }, false);
  }
  replace.run(JSON.stringify(uncertainWorker), uncertainKey);
  const { staged: former, ...withoutStaging } = worker;
  assert.ok(former);
  replace.run(JSON.stringify(withoutStaging), id);
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, proveAndRetire: () => assert.fail("Unstaged native work") }), false);
  replace.run(JSON.stringify(worker), id);
  assert.deepEqual(other.prepare("SELECT id,payload FROM operational_records ORDER BY sequence").all(), history);

  const reopened = new OperationalStore(path);
  try {
    const approvals = new ApprovalService({ store: reopened, loadGrants: async () => [], runtime: {},
      taskDelegation: { execute() { assert.fail("A decided request was replayed"); } } });
    await assert.rejects(approvals.decide({ requestId: request.id, approvalId, decision: "approve" }), { code: "already_decided" });
  } finally { reopened.close(); }
  const adoptedStore = new OperationalStore(path);
  void adoptedStore.ticketIntake;
  adoptedStore.close();
  const intakeBoard = "d".repeat(64), intakeKey = "intake_aabbccdd-1234-4321-8888-001122334455";
  const checkoutIdentity = `${"a".repeat(16)}:${"b".repeat(32)}`;
  const adoption = { operation: id, digest: "e".repeat(64), approval: worker.scopeDigest, intakeKey };
  other.prepare("UPDATE worker_worktree SET payload=? WHERE id=?").run(JSON.stringify({ ...worker,
    staged: { ...worker.staged, ownerIdentity: checkoutIdentity },
    adoption: { ...adoption, card: worker.native.taskId, branch, checkoutIdentity } }), id);
  other.prepare("UPDATE manager_delegation SET payload=json_set(payload,'$.heldCard',json(?)) WHERE request_id=?")
    .run(JSON.stringify({ board: intakeBoard, card: worker.native.taskId, intakeKey }), requestId);
  other.prepare("INSERT INTO ticket_intakes (id,workspace,board,payload,native_id,confirmed) VALUES(?,?,?,?,?,1)")
    .run(intakeKey, workspaceId, intakeBoard, JSON.stringify({ workspaceId }), worker.native.taskId);
  const foreignHeld = "t_ef001122";
  other.prepare("INSERT INTO ticket_intakes (id,workspace,board,payload,native_id,confirmed) VALUES(?,?,?,?,?,0)")
    .run("intake_unconfirmed", secondId, intakeBoard, JSON.stringify({ workspaceId: secondId }), foreignHeld);
  const formerlyOwned = "t_ef334455";
  other.prepare("INSERT INTO worker_archive_request (request_id,worker_id,run_id,payload) VALUES(?,?,?,?)")
    .run("event_prior_archive_review", id, 11, JSON.stringify({ card: formerlyOwned }));
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, intakeBoard, proveAndRetire(candidates, independentlyOwnedCards) {
    assert.deepEqual(candidates.find(candidate => candidate.key === id).adoption, adoption);
    assert.deepEqual(new Set(independentlyOwnedCards), new Set([worker.native.taskId, foreignHeld, formerlyOwned]));
    return true;
  } }), true);
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, intakeBoard: "1".repeat(64),
    proveAndRetire: () => assert.fail("A different intake board cannot authorize the adopted task") }), false);
  const refuse = () => fenceIdleManagedMcpOperations(path, { board, intakeBoard, proveAndRetire: () => assert.fail("Ineligible durable work") });
  const alter = other.prepare("UPDATE operational_records SET payload=? WHERE id=?");
  alter.run(JSON.stringify(stage("decision", { kind: "approve", scopeDigest: "f".repeat(64), approvalId })), stageId("decision"));
  assert.equal(await refuse(), false);
  alter.run(history.find(row => row.id === stageId("decision")).payload, stageId("decision"));
  const orphan = stage("settlement", { outcome: "invalidated", reason: "Different request" });
  orphan.id = "event_unrelated_mcp_settlement";
  orphan.details.requestId = "event_unrelated_mcp";
  other.prepare("INSERT INTO operational_records (id,subject_id,payload) VALUES(?,?,?)").run(orphan.id, actionId, JSON.stringify(orphan));
  assert.equal(await refuse(), false);
  other.prepare("DELETE FROM operational_records WHERE id=?").run(orphan.id);
  other.prepare("UPDATE worker_worktree SET payload=json_set(payload,'$.dispatch','submitting') WHERE id=?").run(uncertainKey);
  assert.equal(await refuse(), false);
  other.prepare("UPDATE worker_worktree SET payload=? WHERE id=?").run(JSON.stringify(uncertainWorker), uncertainKey);
  // A long history must reach the native owner as one complete proof. No prefix
  // can authorize retirement while a conflicting record at the end is omitted.
  const large = new OperationalStore(path);
  const added = [];
  try {
    for (let i = 0; i < 63; i++) {
      const sessionId = "session_prior_" + i, taskId = "task_prior_" + i, requestId = "event_prior_" + i;
      const digest = createHash("sha256").update(JSON.stringify([requestId, sessionId])).digest("hex");
      const id = "worker_" + digest;
      const item = { ...worker, id, requestId, sessionId, taskId, branch: "praxis/worker/" + digest,
        path: join(source.worktreeRoot, id), native: { ...worker.native, taskId: "t_" + digest.slice(0, 8), runId: String(100 + i) } };
      large.recordTask({ schemaVersion: 1, id: taskId, title: "Older task" });
      large.recordSession({ schemaVersion: 1, id: sessionId, taskId });
      large.managerDelegations.insert({ requestId, sessionId, taskId, workspaceId, repositoryId, checkoutId, base: source.base,
        revision: source.revision, profile: { name: worker.assignee } });
      assert.ok(large.workerWorktrees.reserve(item));
      added.push(item);
    }
  } finally { large.close(); }
  const exact = new Set([uncertainKey, id, ...added.map(item => item.id)]);
  let received = false;
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, intakeBoard, proveAndRetire(candidates, cards) {
    received = true;
    assert.equal(candidates.length, 65);
    assert.deepEqual(new Set(candidates.map(entry => entry.key)), exact);
    assert.ok(added.every(item => cards.includes(item.native.taskId)));
    assert.throws(() => other.exec("BEGIN IMMEDIATE"), { errcode: 5 });
    return false;
  } }), false);
  assert.ok(received, "The complete 65-record proof must reach the owner.");
  const tail = added.at(-1);
  for (const change of [{ dispatch: "submitting" }, { preparation: "preparing" }, { board: "d".repeat(64) },
    { native: { ...tail.native, outcome: "running" } }, { result: { status: "verifying" } }]) {
    replace.run(JSON.stringify({ ...tail, ...change }), tail.id);
    assert.equal(await refuse(), false);
  }
  replace.run(JSON.stringify(tail), tail.id);
  assert.equal(await fenceIdleManagedMcpOperations(path, { board, intakeBoard, proveAndRetire: entries => entries.length === 65 }), true);
  const tooLarge = { ...tail, native: { ...tail.native, taskId: "t_" + "a".repeat(65) } };
  replace.run(JSON.stringify(tooLarge), tail.id);
  assert.equal(await refuse(), false);
  replace.run(JSON.stringify(tail), tail.id);
  other.prepare("UPDATE workspace_checkout SET checkout_root_anchor='changed' WHERE id=?").run(checkoutId);
  assert.equal(await refuse(), false);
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
