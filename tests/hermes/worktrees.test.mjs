import assert from "node:assert/strict";
import { ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { OperationalStore } from "@praxis/state";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { hermesPackageReleaseRoot, hermesPython, resolveHermesExecutable } from "../../scripts/desktop/setup-hermes.mjs";
import { providerFixture, stopProcess, until } from "../runtime/hermes/fixture.mjs";

const exec = promisify(execFile);
const task = { schemaVersion: 1, id: "task_worktree", title: "Open a native worktree" };
const session = { schemaVersion: 1, id: "session_worktree", taskId: task.id };
const actorId = "principal_worktree";
const operator = "disposable-worktree-fixture-operator";
const operatorDigest = createHash("sha256").update(operator).digest("hex");
const request = {
  schemaVersion: 1, id: "event_worktree_request", kind: "action.requested",
  subject: { kind: "task", id: task.id }, occurredAt: "2026-11-28T00:00:00Z",
  details: { type: "action_request", actorId,
    action: { schemaVersion: 1, id: "action_worktree_request", kind: "task.delegate", target: { kind: "task", id: task.id } } },
};

async function prepare(t, { loseReceipt = false, holdVerification = false, launchNative, projectPreparation,
  applicationVerification = false, browserPreparation = false, changeTrackedSource = false, holdFinalAuthorization = false,
  holdFinalSource = false, npmRetention = false, bundledHost } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-approved-worktree-")));
  const hosts = [];
  let runtime, closed = false;
  t.after(async () => {
    closed = true;
    try {
      const results = await Promise.allSettled(hosts.map(close => close()));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }
    finally {
      await runtime?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const repository = join(root, "Fixture source");
  await mkdir(repository);
  const git = async (path, ...args) => (await exec("git", ["-C", path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-git-config") },
  })).stdout.trim();
  await git(repository, "init", "--initial-branch=trunk", "--quiet");
  await writeFile(join(repository, ".gitignore"), npmRetention ? "ignored-cache.txt\nnode_modules/\n" : "ignored-cache.txt\n");
  await writeFile(join(repository, "base.txt"), "trunk contents\n");
  if (projectPreparation) {
    const manifest = { name: "praxis-prepared-project", version: "1.0.0", private: true,
      packageManager: "npm@11.19.1", scripts: { install: "node materialize.cjs" } };
    if (applicationVerification) {
      Object.assign(manifest.scripts, { start: "node app.cjs", verify: "node verify.cjs" });
      manifest.praxisPreparation = { application: { start: "start", readyPath: "/health" }, verify: "verify" };
      await writeFile(join(repository, ".gitignore"), "ignored-cache.txt\nprepared.marker\n");
      await writeFile(join(repository, "app.cjs"), "throw new Error('This fixture does not supply an owned application runner.');\n");
      await writeFile(join(repository, "verify.cjs"), 'require("node:fs").writeFileSync("premature.marker", "unowned verification");\n');
    }
    if (browserPreparation) manifest.praxisPreparation = { browsers: ["chromium"], headlessChromium: true };
    if (changeTrackedSource) {
      manifest.scripts.postinstall = "node change-tracked.cjs";
      await writeFile(join(repository, "change-tracked.cjs"),
        'require("node:fs").writeFileSync("base.txt", "changed by controlled lifecycle");\n');
    }
    await writeFile(join(repository, "package.json"), JSON.stringify(manifest));
    await writeFile(join(repository, "package-lock.json"), JSON.stringify({
      name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true,
      packages: { "": { name: manifest.name, version: manifest.version, hasInstallScript: true } },
    }));
    await writeFile(join(repository, ".npmrc"), "audit=false\nfund=false\n");
    await writeFile(join(repository, "materialize.cjs"), npmRetention === "scale" ? `
      const fs = require("node:fs");
      for (let index = 0; index < 23779; index++) {
        const path = "node_modules/bundle-" + Math.floor(index / 16);
        if (index % 16 === 0) fs.mkdirSync(path, { recursive: true });
        fs.writeFileSync(path + "/output-" + index + ".bin", Buffer.alloc(11280, 5));
      }
    ` : npmRetention
      ? 'const fs = require("node:fs"); fs.mkdirSync("node_modules", { recursive: true }); fs.writeFileSync("node_modules/owned.bin", Buffer.alloc(1048576, 5)); fs.writeFileSync("node_modules/proof.txt", "Qualified npm fixture");\n'
      : 'require("node:fs").writeFileSync("prepared.marker", "native npm lifecycle");\n');
    await writeFile(join(root, "settings.json"), JSON.stringify({
      schemaVersion: 1, policy: { axiomEnabled: true, profiles: [] },
      manager: { runtime: "hermes", profile: "praxis-manager", model: null },
      worker: { runtime: "hermes", model: null }, budgets: { maxTaskTokens: null, maxTaskUsd: null },
      memory: { enabled: true }, display: { autoPresent: true }, projectPreparation,
    }));
  }
  await git(repository, "add", "--all");
  await git(repository, "commit", "-m", "Trunk base", "--quiet");
  const revision = await git(repository, "rev-parse", "HEAD");
  await git(repository, "switch", "-c", "other", "--quiet");
  await writeFile(join(repository, "base.txt"), "another branch\n");
  await git(repository, "commit", "-am", "Different current branch", "--quiet");
  await writeFile(join(repository, "untracked-local.txt"), "owner work\n");

  const database = join(root, "operations.sqlite");
  const authority = join(root, "authority.json");
  const enrollment = join(root, "workers.json");
  const native = join(root, "native.json");
  const verificationStarted = join(root, "verification-started");
  const verificationReleased = join(root, "verification-released");
  const board = join(root, "Hermes fixture");
  await mkdir(board);
  const boardDatabase = join(board, "kanban.db");
  if (launchNative) runtime = await launchNative(root, board);
  else {
    const ledger = new DatabaseSync(boardDatabase);
    ledger.exec(`
      CREATE TABLE tasks (id TEXT, status TEXT, assignee TEXT, workspace_kind TEXT, workspace_path TEXT,
        idempotency_key TEXT, current_run_id INTEGER, claim_lock TEXT, claim_expires INTEGER, worker_pid INTEGER);
      CREATE TABLE task_runs (id INTEGER, task_id TEXT, status TEXT, outcome TEXT, ended_at INTEGER, worker_pid INTEGER, claim_lock TEXT);
      CREATE TABLE task_events (kind TEXT, task_id TEXT, run_id INTEGER, payload TEXT);
    `);
    ledger.close();
  }
  await writeFile(authority, JSON.stringify({ schemaVersion: 1, database,
    grants: [{ principalId: actorId, tokenDigest: "b".repeat(64), taskIds: [task.id], sessions: [], actionKinds: ["task.delegate"] }] }));
  const store = new OperationalStore(database);
  store.recordTask(task);
  store.recordSession(session);
  store.appendEvent(request);
  store.close();

  const preload = join(root, "native-adapter.mjs");
  await writeFile(preload, `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import files from "node:fs/promises";
    import { EventEmitter } from "node:events";
    import { basename } from "node:path";
    import { DatabaseSync } from "node:sqlite";
    import { promisify } from "node:util";
    const readFile = files.readFile;
    function prepared() {
      const database = new DatabaseSync(${JSON.stringify(database)}, { readOnly: true });
      try {
        const exists = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'worker_worktree'").get();
        return exists && database.prepare("SELECT 1 FROM worker_worktree WHERE json_extract(payload, '$.preparation') = 'ready'").get();
      } finally { database.close(); }
    }
    function holdUntilReleased() {
      writeFileSync(${JSON.stringify(verificationStarted)}, "waiting");
      return new Promise((resolve) => {
        const waiting = setInterval(() => {
          if (!existsSync(${JSON.stringify(verificationReleased)})) return;
          clearInterval(waiting);
          resolve();
        }, 20);
        waiting.unref();
      });
    }
    let readyReads = 0;
    if (${holdFinalAuthorization}) files.readFile = async function (path, ...options) {
      const value = await readFile(path, ...options);
      if (path === ${JSON.stringify(authority)} && prepared() && ++readyReads === 2) await holdUntilReleased();
      return value;
    };
    const execFile = child.execFile;
    let verifications = 0;
    let heldFinalSource = false;
    child.execFile = function (executable, args, options, callback) {
      if (${holdFinalSource} && !heldFinalSource && args.includes("diff") && args.includes("--binary") &&
          basename(args[args.indexOf("-C") + 1] ?? "").startsWith("worker_") && prepared()) {
        heldFinalSource = true;
        return execFile(executable, args, options, async (...result) => {
          await holdUntilReleased();
          callback(...result);
        });
      }
      if (${holdVerification} && args.at(-1) === "HEAD" && args.at(-2) === "--verify" &&
          basename(args[args.indexOf("-C") + 1] ?? "").startsWith("worker_") && ++verifications === 2) {
        return execFile(executable, args, options, async (...result) => {
          await holdUntilReleased();
          callback(...result);
        });
      }
      const fixtureHermes = options?.env?.HERMES_HOME === ${JSON.stringify(board)};
      if (executable !== process.execPath || !fixtureHermes || (!args.includes("kanban") && args[0] !== "--version")) {
        return execFile(executable, args, options, callback);
      }
      const file = ${JSON.stringify(native)};
      const processHandle = new EventEmitter();
      processHandle.stdin = { on() {}, end() {} };
      let receipt = null;
      try { receipt = JSON.parse(readFileSync(file, "utf8")); } catch {}
      const workspace = args.find((arg) => arg.startsWith("dir:"))?.slice(4);
      let value;
      if (args.includes("--version")) {
        queueMicrotask(() => callback(null, "Hermes Agent 0.23.5", ""));
        return processHandle;
      }
      if (args.includes("create") && workspace) {
        if (receipt) throw new Error("duplicate native create");
        receipt = { id: "t_abcd1234", status: "ready", assignee: "fixture-worker", workspace_kind: "dir",
          workspace_path: workspace, title: "Open a native worktree" };
        writeFileSync(file, JSON.stringify(receipt));
        const board = new DatabaseSync(${JSON.stringify(boardDatabase)});
        board.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)")
          .run(receipt.id, receipt.status, receipt.assignee, receipt.workspace_kind, workspace, args[args.indexOf("--idempotency-key") + 1]);
        board.close();
        if (${loseReceipt}) {
          queueMicrotask(() => callback(new Error("Synthetic receipt lost after native commit")));
          return processHandle;
        }
        value = receipt;
      } else if (args.includes("show")) value = { task: receipt, runs: [] };
      else value = [];
      queueMicrotask(() => callback(null, JSON.stringify(value), ""));
      return processHandle;
    };
    child.execFile[promisify.custom] = (...args) => {
      let processHandle;
      const result = new Promise((resolve, reject) => {
        processHandle = child.execFile(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
      });
      result.child = processHandle;
      return result;
    };
    syncBuiltinESMExports();
  `);
  async function open(checkShutdown = false) {
    assert.ok(!closed && !t.signal?.aborted, "worktree fixture is closed");
    const packaged = bundledHost ?? (npmRetention ? process.env.PRAXIS_HERMES_NPM_RETENTION_BUNDLE : undefined) ??
      (runtime && process.env.PRAXIS_TEST_WINDOWS_HOST);
    const shell = packaged ? join(packaged, "app", "dist", "cli.js") : "packages/shell/dist/cli.js";
    const node = packaged ? join(packaged, "bin", "node.exe") : process.execPath;
    const child = spawn(node, [...(runtime ? [] : ["--import", pathToFileURL(preload).href]), shell], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
        LOCALAPPDATA: root, APPDATA: root, TEMP: root, TMP: root, HERMES_RUNTIME_DIR: runtime?.directory,
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-git-config"),
        PRAXIS_CONFIG_FILE: join(root, "settings.json"), PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_OPERATOR_TOKEN_DIGEST: operatorDigest,
        PRAXIS_HERMES_ORIGIN: runtime?.origin ?? "http://127.0.0.1:9", PRAXIS_HERMES_API_KEY: runtime?.apiKey ?? "fixture-local-gateway",
        PRAXIS_KANBAN_HERMES_HOME: board, PRAXIS_KANBAN_HERMES_BIN: runtime?.executable ?? process.execPath,
        PRAXIS_KANBAN_HERMES_RELEASE_ROOT: runtime?.releaseRoot,
        PRAXIS_HERMES_WORKTREES_FILE: enrollment, PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0",
      },
      stdio: ["pipe", "pipe", checkShutdown ? "pipe" : "inherit"],
      windowsHide: true,
    });
    let failedScan = false;
    child.stderr?.on("data", data => { if (data.toString().includes("background job unavailable: worktrees")) failedScan = true; });
    // A test deadline may run teardown during startup, including on a later reopen.
    // Own the process synchronously and share one close between the test and its hook.
    const exited = once(child, "exit");
    let closing;
    const close = () => closing ??= (async () => {
      if (!child.stdin.writableEnded) child.stdin.end();
      const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        assert.deepEqual(await exited, [0, null]);
        assert.equal(failedScan, false, "closing host must let the initial worktree scan finish");
      } finally { clearTimeout(deadline); }
    })();
    hosts.push(close);
    const output = await Promise.race([once(child.stdout, "data").then(([buffer]) => buffer.toString()), exited.then(() => "")]);
    assert.ok(!closed && !t.signal?.aborted, "worktree fixture is closed");
    assert.match(output, /^Praxis at http:\/\/127\.0\.0\.1:\d+\//);
    const base = new URL(output.slice("Praxis at ".length).trim());
    const host = {
      pid: child.pid,
      close,
      async request(path, body) {
        // Match the native route budgets while each test retains its own overall deadline.
        const timeout = path === "/api/activity/decision" ? 270_000 : path.startsWith("/api/activity/") ? 25_000
          : path === "/api/overview" ? 15_000 : 10_000;
        const response = await fetch(new URL(path, base), {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: "Bearer " + operator, origin: base.origin, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout),
        }).catch((cause) => { throw new Error(`The fixture host request to ${path} failed within its ${timeout} ms budget.`, { cause }); });
        return { status: response.status, body: await response.json() };
      },
    };
    return host;
  }

  const host = await open();
  const make = await host.request("/api/workspaces/create", { name: "Worker tests", root: join(root, "Workspace"), kind: "personal", mode: "existing" });
  assert.equal(make.status, 200);
  const { selected } = make.body;
  const scanId = "9a0193b8-007f-4608-a806-0b77b107f100";
  const scan = await host.request("/api/workspaces/discovery/scan", { id: selected.id, scanId, roots: [repository] });
  assert.equal(scan.status, 200);
  assert.equal(scan.body.candidates.length, 1);
  const save = await host.request("/api/workspaces/discovery/register", { id: selected.id, scanId,
    entries: [{ candidate: scan.body.candidates[0].key, alias: "Fixture" }] });
  assert.equal(save.status, 200);
  const entry = save.body.repositories[0];
  await writeFile(enrollment, JSON.stringify({ schemaVersion: 1, assignments: [
    { taskId: task.id, sessionId: session.id, workspaceId: selected.id, repositoryId: entry.id, checkoutId: entry.checkouts[0].id,
      base: "refs/heads/trunk", assignee: runtime ? "default" : "fixture-worker",
      brief: runtime ? "Write the supplied canary relative to the approved checkout, then complete the card." : "Read the approved base.",
      ownedPaths: runtime ? ["native-canary.txt"] : ["base.txt"] },
  ] }));
  return { root, host, open, git, revision, repository, native, selected, boardDatabase, database, board,
    authority, enrollment, verificationStarted, verificationReleased };
}

async function approval(host, requestId = request.id) {
  const inspected = await host.request("/api/activity/inspect", { requestId });
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.state, "attention");
  return { requestId, approvalId: inspected.body.approval.id, decision: "approve" };
}

async function pane(host) {
  const overview = await host.request("/api/overview");
  assert.equal(overview.status, 200);
  const worker = overview.body.panes.find(({ session: value }) => value.id === session.id);
  assert.ok(worker?.worktree);
  return worker;
}

async function assertRetired(host, database) {
  const overview = await host.request("/api/overview");
  assert.equal(overview.status, 200);
  assert.equal(overview.body.panes.some(pane => pane.session.id === session.id), false,
    "the released attempt leaves active Overview");
  const archived = await host.request("/api/overview?view=history");
  assert.equal(archived.status, 200);
  assert.ok(archived.body.panes.some(pane => pane.session.id === session.id && pane.worktree?.retention === "removed"),
    "a released archived attempt remains available in History after checkout cleanup");
  const history = new OperationalStore(database);
  try {
    assert.equal(history.workerWorktrees.list().find(({ record }) => record.sessionId === session.id)?.record.retention, "removed");
    assert.ok(history.getSession(session.id), "the session remains available to history");
  } finally { history.close(); }
}

function publishNativeAttempt(file, ownerPid, status = "archived", { rowPid = null, afterBlocked = false, launcherClaim, launcherPid = rowPid } = {}) {
  const database = new DatabaseSync(file);
  try {
    const task = database.prepare("SELECT id FROM tasks").get().id;
    database.exec("DELETE FROM task_runs; DELETE FROM task_events;");
    database.prepare("UPDATE tasks SET status=?").run(status);
    const run = database.prepare("INSERT INTO task_runs VALUES (?, ?, ?, ?, 1, ?, ?)");
    const event = database.prepare("INSERT INTO task_events VALUES (?, ?, ?, ?)");
    const fingerprint = process.platform === "win32" ? "|1.5" : "fixture-boot|1";
    for (const id of afterBlocked ? [1, 2] : [1]) {
      const blocked = afterBlocked && id === 1;
      const claim = "fixture-claim-" + id;
      run.run(id, task, blocked ? "blocked" : "done", blocked ? "blocked" : "completed", blocked ? null : rowPid, claim);
      if (!blocked && launcherClaim) {
        event.run("claimed", task, id, JSON.stringify({ lock: launcherClaim === "exact" ? claim : "other-claim", run_id: id }));
        event.run("spawned", task, id, JSON.stringify({ pid: launcherPid, started_at: fingerprint }));
      }
      event.run("worker_bound", task, id, JSON.stringify({ pid: ownerPid, started_at: fingerprint, claim_lock: claim }));
      event.run("worker_result", task, id, JSON.stringify({ pid: ownerPid, exit_code: 0, claim_lock: claim }));
    }
  } finally { database.close(); }
}

async function controlledFixture(t) {
  let teardown;
  const fixture = await prepare({ signal: t.signal, after(fn) {
    let result;
    teardown = () => result ??= fn();
    t.after(teardown);
  } });
  return { ...fixture, teardown };
}

test("teardown owns an opening worktree host before readiness", { timeout: 20_000 }, async t => {
  const { root, host, open, teardown } = await controlledFixture(t);
  await host.close();
  // Delay readiness until after teardown starts, as when a test times out during reopen.
  await writeFile(join(root, "native-adapter.mjs"), `
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
    await new Promise(resolve => setTimeout(resolve, 2000));
    process.stdout.write("Praxis at http://127.0.0.1:9/\\n");
    await new Promise(() => {});
  `);
  const spawn = ChildProcess.prototype.spawn;
  let opening;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    const status = spawn.call(this, options);
    if (options.args.includes("packages/shell/dist/cli.js")) opening = this;
    return status;
  });
  const result = open().then(() => "ready", () => "closed");
  try {
    assert.ok(opening?.pid);
    await teardown();
    assert.ok(opening.exitCode !== null || opening.signalCode !== null, "startup child escaped cleanup");
    assert.equal(await result, "closed");
  } finally {
    if (opening && opening.exitCode === null && opening.signalCode === null) {
      const exited = once(opening, "exit");
      opening.kill();
      await exited;
    }
    await result;
  }
});

test("teardown prevents late callbacks from reopening a worktree host", { timeout: 20_000 }, async t => {
  const { open, teardown } = await controlledFixture(t);
  await teardown();
  const spawn = t.mock.method(ChildProcess.prototype, "spawn", () => { throw new Error("late child launch"); });
  await assert.rejects(open(), /fixture is closed/);
  assert.equal(spawn.mock.callCount(), 0);
});

test("headless host settles attempts without Overview and replays after restart", { timeout: 40_000 }, async t => {
  const { host, open, boardDatabase, database } = await prepare(t);
  assert.equal((await host.request("/api/activity/decision", await approval(host))).body.state, "resolved");
  const store = new OperationalStore(database);
  const board = new DatabaseSync(boardDatabase);
  try {
    const ticket = { board: 'default', cardId: 't_abcd1234' };
    board.exec(`ALTER TABLE task_runs ADD COLUMN started_at INTEGER;
      ALTER TABLE task_runs ADD COLUMN last_heartbeat_at INTEGER;
      INSERT INTO task_events VALUES ('created','t_abcd1234',NULL,'{"provider_override":"fixture-a"}'),
        ('claimed','t_abcd1234',38,NULL);
      INSERT INTO task_runs VALUES (38,'t_abcd1234','running',NULL,NULL,NULL,'first',100,105)`);
    const history = () => store.completionActuals.history(ticket);
    await until(() => history().length === 1, 'background native start');
    assert.equal(history()[0].endedAt, undefined);
    board.exec(`UPDATE task_runs SET status='blocked', outcome='blocked',ended_at=110 WHERE id=38;
      INSERT INTO task_events VALUES ('model_override_set','t_abcd1234',NULL,'{"provider":"fixture-b"}'),
        ('claimed','t_abcd1234',41,NULL);
      INSERT INTO task_runs VALUES (41,'t_abcd1234','done','completed',170,NULL,'retry',140,155)`);
    await until(() => history().length === 2, 'background terminal pairs');
    const { projectCompletionActuals } = await import('../../packages/shell/dist/report-projection.js');
    const report = () => projectCompletionActuals(store, ticket);
    const before = report();
    assert.deepEqual(before.attempts.map(a => [a.attemptId,a.provider]), [['38','fixture-a'],['41','fixture-b']]);
    assert.equal(before.actual.activeMinutes.observed, 40/60);
    assert.equal(before.actual.elapsedMinutes.observed, 70/60);
    assert.deepEqual(before.actual.inputTokens, { observed:null, covered:0, attempts:2 });
    await host.close(); const reopened = await open(true);
    assert.deepEqual(report(), before);
    await reopened.close();
  } finally { board.close(); store.close(); }
});

test("worker settlement accepts a departed launcher only when it is tied to the exact interpreter claim", { timeout: 30_000 }, async (t) => {
  const { host, boardDatabase, native, database } = await prepare(t);
  assert.equal((await host.request("/api/activity/decision", await approval(host))).body.state, "resolved");
  const checkout = JSON.parse(await readFile(native, "utf8")).workspace_path;
  const [interpreter, launcher] = [1, 2].map(() => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }));
  await Promise.all([once(interpreter, "exit"), once(launcher, "exit")]);
  assert.notEqual(interpreter.pid, launcher.pid);
  publishNativeAttempt(boardDatabase, interpreter.pid, "archived", { rowPid: process.pid, launcherClaim: "exact" });
  assert.equal((await pane(host)).worktree.retention, "review", "a live launcher still holds the checkout");
  publishNativeAttempt(boardDatabase, interpreter.pid, "archived", { launcherPid: process.pid, launcherClaim: "exact" });
  assert.equal((await pane(host)).worktree.retention, "review", "a cleared run PID cannot hide a live recorded launcher");
  publishNativeAttempt(boardDatabase, interpreter.pid, "archived", { rowPid: launcher.pid, launcherClaim: "wrong" });
  assert.equal((await pane(host)).worktree.retention, "review", "a different claim does not prove the launcher belongs to this run");
  publishNativeAttempt(boardDatabase, interpreter.pid, "archived", { rowPid: launcher.pid, launcherClaim: "exact" });
  await assertRetired(host, database);
  await assert.rejects(access(checkout), { code: "ENOENT" });
});

test("Activity approval stages the exact registered non-default base and Overview recovers the queued Hermes worker", { timeout: 30_000 }, async (t) => {
  const { host, open, git, revision, repository, native, selected } = await prepare(t);
  const inspected = await host.request("/api/activity/inspect", { requestId: request.id });
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.state, "attention", "the configured Hermes worktree enrollment must use existing Activity approval");
  await assert.rejects(readFile(native), { code: "ENOENT" }, "preview cannot dispatch native work");
  const decision = await host.request("/api/activity/decision", {
    requestId: request.id, approvalId: inspected.body.approval.id, decision: "approve",
  });
  assert.equal(decision.status, 200);
  assert.equal(decision.body.state, "resolved");
  assert.equal(decision.body.native.status, "queued");
  const receipt = JSON.parse(await readFile(native, "utf8"));
  const checkout = receipt.workspace_path;
  assert.ok(checkout.startsWith(selected.locations.checkouts));
  assert.equal(await git(checkout, "rev-parse", "HEAD"), revision);
  assert.equal(await git(repository, "branch", "--show-current"), "other");
  assert.equal(await readFile(join(checkout, "base.txt"), "utf8"), "trunk contents\n");
  assert.equal(await readFile(join(repository, "untracked-local.txt"), "utf8"), "owner work\n");
  await host.close();
  const reopened = await open();
  const overview = await reopened.request("/api/overview");
  assert.equal(overview.status, 200);
  const pane = overview.body.panes.find(({ session: value }) => value.id === session.id);
  assert.equal(pane.worktree.preparation, "ready");
  assert.equal(pane.worktree.revision, revision);
});

for (const mode of ["compatible_downloads", "on_demand", "evaluate_migration"]) {
  test("approved native delegation honors the " + mode + " project preparation preference", { timeout: 30_000 }, async (t) => {
    const { host, native, repository } = await prepare(t, { projectPreparation: mode });
    const approvalResult = await host.request("/api/activity/decision", await approval(host));
    assert.equal(approvalResult.body.state, "resolved",
      approvalResult.body.state === "resolved" ? undefined : JSON.stringify((await pane(host)).worktree.projectReadiness));
    const { workspace_path: checkout } = JSON.parse(await readFile(native, "utf8"));
    const installed = join(checkout, "prepared.marker");
    if (mode === "compatible_downloads") assert.equal(await readFile(installed, "utf8"), "native npm lifecycle");
    else await assert.rejects(access(installed), { code: "ENOENT" });
    await assert.rejects(access(join(repository, "prepared.marker")), { code: "ENOENT" });
    const readiness = (await pane(host)).worktree.projectReadiness;
    assert.equal(readiness.mode, mode);
    assert.equal(readiness.status, mode === "compatible_downloads" ? "prepared" : "deferred");
    assert.equal(readiness.manager, "npm");
    if (mode === "compatible_downloads") {
      const install = readiness.phases.find(({ id }) => id === "install");
      assert.equal(install.status, "completed");
      assert.ok(install.durationMs >= 0);
    }
  });
}

test("an app declaration preserves isolated installs when the native app owner is unavailable", { timeout: 30_000 }, async (t) => {
  const { host, native } = await prepare(t, { projectPreparation: "compatible_downloads", applicationVerification: true });
  const decision = await host.request("/api/activity/decision", await approval(host));
  assert.equal(decision.body.state, "resolved");
  const { workspace_path: checkout } = JSON.parse(await readFile(native, "utf8"));
  const readiness = (await pane(host)).worktree.projectReadiness;
  assert.equal(readiness.status, "prepared", "a declared app should retain its completed dependent install");
  assert.equal(readiness.phases.find(({ id }) => id === "verification").status, "unavailable");
  assert.equal(await readFile(join(checkout, "prepared.marker"), "utf8"), "native npm lifecycle");
  await assert.rejects(access(join(checkout, "premature.marker")), { code: "ENOENT" });
});

test("a declared app never dispatches after postinstall modifies the approved tracked source", { timeout: 30_000 }, async (t) => {
  const { host, native, database, repository } = await prepare(t, {
    projectPreparation: "compatible_downloads", applicationVerification: true, changeTrackedSource: true,
  });
  const decision = await host.request("/api/activity/decision", await approval(host));
  assert.notEqual(decision.body.state, "resolved");
  await assert.rejects(access(native), { code: "ENOENT" });
  const store = new OperationalStore(database);
  try {
    const [{ record }] = store.workerWorktrees.list();
    assert.equal(record.dispatch, "unsubmitted");
    assert.equal(record.projectReadiness.status, "failed");
    assert.match(record.projectReadiness.application.detail, /approved Git source changed/);
    assert.equal(await readFile(join(record.path, "base.txt"), "utf8"), "changed by controlled lifecycle");
    assert.match(await readFile(join(repository, "base.txt"), "utf8"), /another branch/);
  } finally { store.close(); }
});

// The decision reaches this marker only after provisioning and verifying a real checkout.
// Fail immediately if admission settles without ever entering the controlled handoff.
async function waitForHandoff(t, marker, decision, phase) {
  const started = performance.now();
  let settled = false;
  const done = () => { settled = true; };
  decision.then(done, done);
  await until(async () => {
    try { await access(marker); return true; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    assert.ok(!settled, phase + " ended before reaching its controlled delay");
    return false;
  }, phase + " did not reach its controlled delay within 20 seconds", 20_000);
  t.diagnostic(phase + " reached in " + Math.ceil(performance.now() - started) + " ms");
}

test("the final application handoff refuses source changes during asynchronous reauthorization", { timeout: 30_000 }, async (t) => {
  const { host, native, database, verificationStarted, verificationReleased } = await prepare(t, {
    projectPreparation: "compatible_downloads", applicationVerification: true, holdFinalAuthorization: true,
  });
  const executing = host.request("/api/activity/decision", await approval(host));
  const store = new OperationalStore(database);
  try {
    try {
      await waitForHandoff(t, verificationStarted, executing, "Final authorization");
      const [{ record }] = store.workerWorktrees.list();
      await writeFile(join(record.path, "base.txt"), "changed during final authorization");
    } finally { await writeFile(verificationReleased, "release"); }
    const decision = await executing;
    assert.equal(decision.body.state, "invalidated");
    await assert.rejects(access(native), { code: "ENOENT" });
    const [{ record }] = store.workerWorktrees.list();
    assert.equal(record.dispatch, "unsubmitted");
    assert.equal(record.projectReadiness.application.status, "interrupted");
    assert.equal(await readFile(join(record.path, "base.txt"), "utf8"), "changed during final authorization");
  } finally { store.close(); }
});

for (const changed of ["assignment", "application capacity"]) {
  test("the native claim rejects changes to " + changed + " during the final source check", { timeout: 30_000 }, async (t) => {
    const { root, host, native, enrollment, verificationStarted, verificationReleased } = await prepare(t, {
      projectPreparation: "compatible_downloads", applicationVerification: true, holdFinalSource: true,
    });
    const executing = host.request("/api/activity/decision", await approval(host));
    try {
      await waitForHandoff(t, verificationStarted, executing, "Final source check for " + changed);
      if (changed === "assignment") {
        const current = JSON.parse(await readFile(enrollment, "utf8"));
        current.assignments[0].ownedPaths = ["replacement.txt"];
        await writeFile(enrollment, JSON.stringify(current));
      } else {
        const path = join(root, "settings.json");
        const current = JSON.parse(await readFile(path, "utf8"));
        await writeFile(path, JSON.stringify({ ...current, workerApplicationCapacity: 3 }));
      }
    } finally { await writeFile(verificationReleased, "release"); }
    assert.equal((await executing).body.state, "invalidated");
    await assert.rejects(access(native), { code: "ENOENT" });
  });
}


test("separate host processes cannot allocate the same worker session twice", { timeout: 30_000 }, async (t) => {
  const { host, open, database, repository, git } = await prepare(t);
  const alternate = { ...request, id: "event_worktree_alternate",
    details: { ...request.details, action: { ...request.details.action, id: "action_worktree_alternate" } } };
  const store = new OperationalStore(database);
  store.appendEvent(alternate);
  store.close();
  const competing = await open();
  const [first, second] = await Promise.all([approval(host), approval(competing, alternate.id)]);
  const receipts = await Promise.all([
    host.request("/api/activity/decision", first),
    competing.request("/api/activity/decision", second),
  ]);
  assert.deepEqual(receipts.map(({ body }) => body.state).sort(), ["invalidated", "resolved"]);
  assert.equal((await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm).length, 2);
});

test("reopen reconciles an accepted native task after the create receipt is lost without another submission", { timeout: 30_000 }, async (t) => {
  const { host, open, native, boardDatabase } = await prepare(t, { loseReceipt: true });
  const decision = await approval(host);
  const result = await host.request("/api/activity/decision", decision);
  assert.equal(result.body.state, "uncertain");
  const accepted = await readFile(native, "utf8");
  await host.close();
  const restarted = await open();
  assert.equal((await pane(restarted)).runtime.snapshot.status, "queued");
  assert.equal((await restarted.request("/api/activity/decision", decision)).status, 409);
  assert.equal(await readFile(native, "utf8"), accepted);
  const db = new DatabaseSync(boardDatabase);
  try { assert.equal(db.prepare("SELECT COUNT(*) AS total FROM tasks").get().total, 1); }
  finally { db.close(); }
});

for (const kind of ["ignored", "unpublished", "clean"]) {
  test("cleanup handles " + kind + " work only after the native owner and review settle", { timeout: 30_000 }, async (t) => {
    const { host, open, native, repository, git, selected, boardDatabase, database } = await prepare(t);
    const decision = await approval(host);
    assert.equal((await host.request("/api/activity/decision", decision)).body.state, "resolved");
    const checkout = JSON.parse(await readFile(native, "utf8")).workspace_path;
    const cache = join(selected.locations.cache, "owned-cache.txt");
    await writeFile(cache, "Keep across worktree cleanup");
    if (kind === "ignored") await writeFile(join(checkout, "ignored-cache.txt"), "Operator data");
    if (kind === "unpublished") {
      await writeFile(join(checkout, "work.txt"), "Unpublished worker result");
      await git(checkout, "add", "work.txt");
      await git(checkout, "commit", "--quiet", "-m", "Unpublished result");
      await git(checkout, "reset", "--hard", "HEAD~1");
    }
    // A settled-looking board receipt can coexist with a bound worker still alive.
    const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 200)"], { stdio: "ignore" });
    const exited = once(worker, "exit");
    try {
      publishNativeAttempt(boardDatabase, worker.pid, "archived", { rowPid: worker.pid });
      assert.equal((await pane(host)).worktree.retention, "review");
      await access(checkout);
    } finally { worker.kill(); await exited; }

    publishNativeAttempt(boardDatabase, worker.pid, "review");
    assert.equal((await pane(host)).worktree.retention, "review");
    await access(checkout);
    if (kind === "clean") {
      publishNativeAttempt(boardDatabase, worker.pid, "archived", { rowPid: process.pid, afterBlocked: true });
      assert.equal((await pane(host)).worktree.retention, "review", "an unexpected retained PID does not prove worker exit");
      publishNativeAttempt(boardDatabase, worker.pid, "archived", { rowPid: worker.pid, afterBlocked: true });
      const database = new DatabaseSync(boardDatabase);
      try { database.exec("DELETE FROM task_events WHERE kind='worker_result' AND run_id=2"); }
      finally { database.close(); }
      assert.equal((await pane(host)).worktree.retention, "review", "the completed retry still needs its worker-result receipt");
      await access(checkout);
    }
    publishNativeAttempt(boardDatabase, worker.pid, "archived", { rowPid: worker.pid, afterBlocked: kind === "clean" });
    await host.close();
    const policy = join(dirname(database), "workspace-storage-policy.json");
    if (kind === "clean") await writeFile(policy, JSON.stringify({ schemaVersion: 1, minimumSettledDays: 1 }));
    const restarted = await open();
    if (kind === "clean") {
      assert.equal((await pane(restarted)).worktree.retention, "review", "A configured delay requires a qualified completion time");
      await access(checkout);
      await rm(policy);
    }
    const expected = kind === "clean" ? "removed" : kind === "ignored" ? "modified" : "unpublished";
    if (kind === "clean") await assertRetired(restarted, database);
    else assert.equal((await pane(restarted)).worktree.retention, expected);
    if (kind === "clean") await assert.rejects(access(checkout), { code: "ENOENT" });
    else await access(checkout);
    if (kind === "ignored") assert.equal(await readFile(join(checkout, "ignored-cache.txt"), "utf8"), "Operator data");
    assert.equal(await readFile(cache, "utf8"), "Keep across worktree cleanup");
    assert.equal(await git(repository, "branch", "--show-current"), "other");
    assert.equal((await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm).length, kind === "clean" ? 1 : 2);
  });
}

function openRetentionEvidence(database) {
  // The host can still commit background observations after a worktree is removed.
  return new DatabaseSync(database, { readOnly: true, timeout: 1_000 });
}

test("retention evidence waits for a short host transaction, stays read-only and refuses a sustained lock", {
  timeout: 10_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "praxis-retention-evidence-"));
  const file = join(root, "fixture.sqlite");
  const owner = new DatabaseSync(file);
  owner.exec("CREATE TABLE worker_npm_install (phase TEXT); INSERT INTO worker_npm_install VALUES ('deleting')");
  const history = openRetentionEvidence(file);
  // A distinct thread must commit while this thread is blocked in synchronous SQLite.
  const writer = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData);
    db.exec("BEGIN EXCLUSIVE; UPDATE worker_npm_install SET phase='removed'");
    parentPort.once("message", () => setTimeout(() => { db.exec("COMMIT"); db.close(); }, 100));
    parentPort.postMessage("locked");
  `, { eval: true, workerData: file });
  t.after(async () => {
    await writer.terminate();
    history.close();
    owner.close();
    await rm(root, { recursive: true, force: true });
  });
  const read = () => history.prepare("SELECT phase FROM worker_npm_install").get().phase;
  await once(writer, "message");
  writer.postMessage("release");
  assert.equal(read(), "removed");
  assert.equal(history.prepare("PRAGMA busy_timeout").get().timeout, 1_000);
  assert.throws(() => history.exec("UPDATE worker_npm_install SET phase='deleting'"), { errcode: 8 });
  owner.exec("BEGIN EXCLUSIVE");
  try { assert.throws(read, { errcode: 5 }); }
  finally { owner.exec("ROLLBACK"); }
  assert.equal(read(), "removed");
});

for (const kind of ["released", "dirty", "added-file", "interrupted"]) {
  test(`archived worker reclaims only its exact host npm install: ${kind}`, { timeout: 45_000 }, async (t) => {
    const { host, open, native, repository, git, selected, boardDatabase, database } = await prepare(t, {
      projectPreparation: "compatible_downloads", npmRetention: true,
    });
    assert.equal((await host.request("/api/activity/decision", await approval(host))).body.state, "resolved");
    const checkout = JSON.parse(await readFile(native, "utf8")).workspace_path;
    const installed = join(checkout, "node_modules", "owned.bin");
    const preparation = new OperationalStore(database);
    try { assert.equal(preparation.workerWorktrees.list()[0].record.projectReadiness.status, "prepared",
      JSON.stringify(preparation.workerWorktrees.list()[0].record.projectReadiness)); }
    finally { preparation.close(); }
    const unrelated = join(selected.locations.cache, "shared-receipt.txt");
    await writeFile(unrelated, "Keep shared workspace data");
    assert.equal((await stat(installed)).size, 1_048_576);
    const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 200)"], { stdio: "ignore", windowsHide: true });
    const exited = once(worker, "exit");
    try {
      publishNativeAttempt(boardDatabase, worker.pid, "archived", { rowPid: worker.pid });
      await pane(host);
      assert.equal((await stat(installed)).size, 1_048_576, "a running native claim retains its install");
    } finally { worker.kill(); await exited; }
    publishNativeAttempt(boardDatabase, worker.pid, "done");
    await pane(host);
    assert.equal((await stat(installed)).size, 1_048_576, "native review still holds the install");
    await host.close();
    const state = new OperationalStore(database);
    try {
      const current = state.workerWorktrees.list()[0];
      const runId = current.record.native.runId;
      assert.ok(state.workerWorktrees.npmInstalls.read(current.record.id));
      const complete = { status: "complete", runId, ownerPid: worker.pid, detail: "Fixture retained verification" };
      if (kind === "interrupted") {
        const claimed = state.workerWorktrees.advance(current, { retention: "removing", ownerPid: worker.pid, result: complete,
          native: { ...current.record.native, status: "archived" } });
        assert.ok(state.workerWorktrees.npmInstalls.claim(current.record.id, claimed.revision, runId));
        await rm(installed);
      } else assert.ok(state.workerWorktrees.advance(current, { result: complete }));
    } finally { state.close(); }
    if (kind === "dirty") await writeFile(join(checkout, "base.txt"), "Keep dirty source");
    if (kind === "added-file") await writeFile(join(checkout, "node_modules", "keep.txt"), "Keep unverified data");
    publishNativeAttempt(boardDatabase, worker.pid);
    const reopened = await open();
    if (kind === "released" || kind === "interrupted") {
      if (kind === "interrupted") {
        // A read can share the startup pass that observes the dead claim. Later reads drive its replay.
        const recovery = openRetentionEvidence(database);
        const observed = new Set();
        try {
          const retention = recovery.prepare(`SELECT json_extract(payload, '$.retention') AS state
            FROM worker_worktree WHERE json_extract(payload, '$.sessionId')=?`);
          await until(async () => {
            assert.equal((await reopened.request("/api/overview")).status, 200);
            const state = retention.get(session.id)?.state;
            if (state) observed.add(state);
            return state === "removed";
          }, "The interrupted receipt did not reach durable removal after host restart.", 12_000);
        } finally {
          recovery.close();
          t.diagnostic(`Interrupted npm retention after restart: ${[...observed].join(", ")}.`);
        }
      }
      await assertRetired(reopened, database);
      await assert.rejects(access(checkout), { code: "ENOENT" });
      assert.equal((await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm).length, 1);
      const history = openRetentionEvidence(database);
      try {
        const row = history.prepare("SELECT phase, outcome FROM worker_npm_install").get();
        assert.equal(row.phase, "removed");
        const measured = JSON.parse(row.outcome);
        assert.ok(measured.volume);
        assert.ok(Number.isSafeInteger(measured.removedLogicalBytes));
        if (kind === "released") assert.ok(measured.removedLogicalBytes >= 1_048_576);
        assert.ok(Number.isSafeInteger(measured.beforeFreeBytes));
        assert.ok(Number.isSafeInteger(measured.afterFreeBytes));
        t.diagnostic(`npm removal on ${measured.volume}: ${measured.removedLogicalBytes} logical bytes. Free space observed before ${measured.beforeFreeBytes}, after ${measured.afterFreeBytes}.`);
      } finally { history.close(); }
    } else {
      assert.equal((await reopened.request("/api/overview")).status, 200);
      assert.equal((await stat(installed)).size, 1_048_576);
      if (kind === "dirty") assert.equal(await readFile(join(checkout, "base.txt"), "utf8"), "Keep dirty source");
      if (kind === "added-file") assert.equal(await readFile(join(checkout, "node_modules", "keep.txt"), "utf8"), "Keep unverified data");
    }
    assert.equal(await readFile(unrelated, "utf8"), "Keep shared workspace data");
  });
}

test("Overview returns within budget while two hosts observe an archived npm install of ordinary size", {
  skip: process.env.PRAXIS_HERMES_NPM_RETENTION_SCALE !== "1", timeout: 125_000,
}, async (t) => {
  const { host, open, native, repository, git, selected, boardDatabase, database } = await prepare(t, {
    projectPreparation: "compatible_downloads", npmRetention: "scale",
  });
  assert.equal((await host.request("/api/activity/decision", await approval(host))).body.state, "resolved");
  const checkout = JSON.parse(await readFile(native, "utf8")).workspace_path;
  const worker = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  await once(worker, "exit");
  publishNativeAttempt(boardDatabase, worker.pid, "done");
  await pane(host);
  await host.close();
  const state = new OperationalStore(database);
  try {
    const current = state.workerWorktrees.list()[0];
    const inventory = state.workerWorktrees.npmInstalls.read(current.record.id)?.inventory;
    assert.ok(inventory && inventory.entries.length >= 23_779);
    assert.ok(inventory.logicalBytes >= 268_227_120);
    const runId = current.record.native.runId;
    assert.ok(state.workerWorktrees.advance(current, { result: { status: "complete", runId, ownerPid: worker.pid,
      detail: "Fixture retained verification" } }));
  } finally { state.close(); }
  const shared = join(selected.locations.cache, "observer-evidence.txt");
  await writeFile(shared, "Keep shared workspace evidence");
  publishNativeAttempt(boardDatabase, worker.pid);
  const [first, second] = await Promise.all([open(), open()]);
  const began = performance.now();
  const reads = await Promise.all([first.request("/api/overview"), second.request("/api/overview"), first.request("/api/overview")]);
  const projectionMs = Math.round(performance.now() - began);
  assert.ok(reads.every(({ status }) => status === 200));
  assert.ok(projectionMs < 15_000, `The real desktop route returned in ${projectionMs} ms`);
  const active = openRetentionEvidence(database);
  let duringDeletionMs;
  try {
    const readOwner = active.prepare(`SELECT w.revision, json_extract(w.payload, '$.ownerPid') AS pid
      FROM worker_worktree w JOIN worker_npm_install npm ON npm.worker_id=w.id
      WHERE json_extract(w.payload, '$.retention')='removing' AND npm.phase='deleting'`);
    const owner = await until(() => readOwner.get(), "No live retention owner reached the durable deleting phase.");
    assert.ok([first.pid, second.pid].includes(owner.pid));
    const observer = first.pid === owner.pid ? second : first;
    const observed = performance.now();
    assert.equal((await observer.request("/api/overview")).status, 200);
    duringDeletionMs = Math.round(performance.now() - observed);
    assert.deepEqual(readOwner.get(), owner, "An independent read retained the same live owner and revision.");
  } finally { active.close(); }
  await until(() => access(checkout).then(() => false, (error) => {
    assert.equal(error.code, "ENOENT");
    return true;
  }), "The one claimed retention owner did not remove the independently owned checkout.", 45_000);
  await first.close();
  await second.close();
  await assertRetired(await open(), database);
  assert.equal((await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm).length, 1);
  assert.equal(await readFile(shared, "utf8"), "Keep shared workspace evidence");
  const outcomes = openRetentionEvidence(database);
  try {
    const rows = outcomes.prepare("SELECT phase, outcome FROM worker_npm_install").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].phase, "removed");
    const outcome = JSON.parse(rows[0].outcome);
    assert.ok(outcome.removedLogicalBytes >= 268_227_120);
    t.diagnostic(JSON.stringify({ projectionMs, duringDeletionMs, owners: rows.length, ...outcome }));
  } finally { outcomes.close(); }
});

for (const kind of ["duplicate", "leased", "interrupted", "changed", "extra", "redirected", "tracked", "unqualified",
  "lost claim", "lost claim with edits", "lost claim without release"]) {
  test("archive reclaims only qualified browser downloads: " + kind, { timeout: 30_000 }, async (t) => {
    const { root, host, open, native, git, selected, boardDatabase, database } = await prepare(t, {
      projectPreparation: "on_demand", browserPreparation: true,
    });
    const { cacheKey, withDownloadStore } = await import("../../packages/shell/dist/project-preparation/cache.js");
    const { runtimeLibc } = await import("../../packages/shell/dist/project-preparation/tools.js");
    assert.equal((await host.request("/api/activity/decision", await approval(host))).body.state, "resolved");
    const checkout = JSON.parse(await readFile(native, "utf8")).workspace_path;
    const manifest = JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision: "1000" }] });
    const version = "1.65.1";
    const key = cacheKey(["playwright", 1, version, manifest, process.platform, process.arch, runtimeLibc ?? null,
      ["chromium"], "headless-chromium"]);
    const binary = "fixture-browser.exe";
    const original = Buffer.alloc(1024 * 1024, 17);
    await withDownloadStore(selected.locations.cache, key, async (downloads) => {
      await writeFile(join(downloads, binary), original);
      if (kind === "interrupted") await writeFile(join(downloads, "already-reclaimed.txt"), "A previously reclaimed download");
    });
    const readShared = () => withDownloadStore(selected.locations.cache, key, async (downloads, _staging, mode) => {
      assert.equal(mode, "warm");
      return readFile(join(downloads, binary));
    });
    const browsers = join(checkout, ".praxis-playwright");
    const browserFile = join(browsers, binary);
    const dependencies = join(checkout, "node_modules");
    await mkdir(browsers);
    const playwright = join(dependencies, "playwright-core");
    await mkdir(playwright, { recursive: true });
    await writeFile(join(playwright, "package.json"), JSON.stringify({ name: "playwright-core", version }));
    await writeFile(join(playwright, "cli.js"), "// This fixture does not launch a browser.");
    await writeFile(join(playwright, "browsers.json"), manifest);
    await writeFile(join(dependencies, "local.txt"), "Keep installed dependencies");
    const marker = join(browsers, "praxis-browser-compatibility.json");
    await writeFile(marker, key);
    await writeFile(browserFile, kind === "changed" ? Buffer.alloc(original.length, 23) : original);
    if (kind === "extra") await writeFile(join(browsers, "worker-data.txt"), "Keep unexplained worker data");
    if (kind === "redirected") {
      const neighbor = join(root, "neighbor");
      await mkdir(neighbor);
      await writeFile(join(neighbor, "owned.txt"), "Keep redirected data");
      await symlink(neighbor, join(browsers, "linked"), process.platform === "win32" ? "junction" : "dir");
    }
    if (kind === "tracked") await git(checkout, "add", "--", ".praxis-playwright/" + binary);
    // A worker's unpublished result remains available after browser cleanup.
    await writeFile(join(checkout, "base.txt"), "Unpublished worker source");
    await git(checkout, "commit", "-am", "Keep worker result", "--quiet");
    const commit = await git(checkout, "rev-parse", "HEAD");
    await writeFile(join(checkout, "base.txt"), "Keep dirty source over the commit");
    const baselineBytes = (await stat(browserFile)).size;
    const markerBytes = (await stat(marker)).size;
    const store = new OperationalStore(database);
    try {
      const current = store.workerWorktrees.list()[0];
      assert.ok(store.workerWorktrees.advance(current, { projectReadiness: {
        mode: "compatible_downloads", status: "prepared", detail: "Fixture preparation receipt",
        phases: [{ id: "browser", status: kind === "unqualified" ? "failed" : "completed", detail: "Fixture browser phase" }],
      } }));
    } finally { store.close(); }
    const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 200)"], { stdio: "ignore" });
    const exited = once(worker, "exit");
    try {
      publishNativeAttempt(boardDatabase, worker.pid, "archived", { rowPid: worker.pid });
      await pane(host);
      assert.equal((await stat(browserFile)).size, baselineBytes, "a live native worker retains its browsers");
    } finally { worker.kill(); await exited; }

    // The restarted host or another concurrent Git process can reuse the exited child's PID.
    // Keep the live-child check above, then publish an unambiguously absent fixture identity.
    const absentPid = 2_147_483_647;
    assert.throws(() => process.kill(absentPid, 0), { code: "ESRCH" });
    publishNativeAttempt(boardDatabase, absentPid, "done");
    await pane(host);
    assert.equal((await stat(browserFile)).size, baselineBytes, "finished work awaiting archive keeps its browsers");
    publishNativeAttempt(boardDatabase, absentPid);
    await host.close();
    if (kind === "interrupted") {
      const abandoned = new OperationalStore(database);
      try {
        const current = abandoned.workerWorktrees.list()[0];
        assert.ok(abandoned.workerWorktrees.advance(current, { retention: "removing", ownerPid: process.pid }));
      } finally { abandoned.close(); }
    }
    if (kind.startsWith("lost claim")) {
      const { SettledWorktreeRetention } = await import("../../packages/shell/dist/worktree-retention.js");
      const owner = new OperationalStore(database);
      const competing = new OperationalStore(database);
      try {
        const [stale] = owner.workerWorktrees.list();
        const current = competing.workerWorktrees.advance(stale, { retention: "review" });
        assert.ok(current);
        const observed = { ...current.record.native, status: "archived", outcome: "completed", runId: "1",
          release: true, workerSettled: true };
        let released = true, releaseChecks = 0;
        const retention = new SettledWorktreeRetention(owner, database, {
          observePreparedWorktree: async () => {
            releaseChecks++;
            return { ...observed, release: released };
          },
        });
        const reconcile = entry => retention.apply(entry, observed, { managed: false });
        const lost = await reconcile(stale);
        assert.equal(lost.revision, current.revision, "the older observer must lose its removal claim");
        assert.equal(releaseChecks, 0, "the losing observer must not start cleanup");
        assert.deepEqual(await readFile(browserFile), original);
        const edited = Buffer.from("Local changes");
        if (kind === "lost claim with edits") await writeFile(browserFile, edited);
        if (kind === "lost claim without release") released = false;
        await reconcile(lost);
        if (!released) assert.ok(releaseChecks > 0, "the fresh observer must recheck the native release");
        if (kind === "lost claim") await assert.rejects(access(browsers), { code: "ENOENT" });
        else assert.deepEqual(await readFile(browserFile), released ? edited : original);
        assert.deepEqual(await readShared(), original);
        assert.equal(await git(checkout, "rev-parse", "HEAD"), commit);
        assert.equal(await readFile(join(checkout, "base.txt"), "utf8"), "Keep dirty source over the commit");
        assert.equal(await readFile(join(dependencies, "local.txt"), "utf8"), "Keep installed dependencies");
        await retention.close();
      } finally { owner.close(); competing.close(); }
      return;
    }
    const leaseId = "fixture-browser-lease";
    if (kind === "leased") {
      const current = new OperationalStore(database);
      try {
        const { record, revision } = current.workerWorktrees.list()[0];
        assert.ok(current.workerWorktrees.applications.reserve({
          id: leaseId, workerId: record.id, revision, sourceIdentity: "fixture-source", inputDigest: "fixture-input",
        }, 1));
      } finally { current.close(); }
    }
    let restarted = await open();
    const first = await pane(restarted);
    if (kind === "interrupted") {
      assert.equal(first.worktree.retention, "removing", "a reachable owner must retain the claim");
      assert.equal((await stat(browserFile)).size, baselineBytes);
      await restarted.close();
      const abandoned = new OperationalStore(database);
      try {
        const current = abandoned.workerWorktrees.list()[0];
        assert.ok(abandoned.workerWorktrees.advance(current, { ownerPid: absentPid }));
      } finally { abandoned.close(); }
      restarted = await open();
      const recovery = await pane(restarted);
      assert.equal(recovery.worktree.retention, "unverified", "recover the abandoned claim before cleanup");
      assert.equal((await stat(browserFile)).size, baselineBytes);
      await pane(restarted);
    }
    if (kind === "leased") {
      assert.equal((await stat(browserFile)).size, baselineBytes, "the archived worker still holds an application lease");
      const current = new OperationalStore(database);
      try { assert.ok(current.workerWorktrees.applications.settle(leaseId, true)); }
      finally { current.close(); }
      await pane(restarted);
    }
    if (["duplicate", "leased", "interrupted"].includes(kind)) {
      const afterBytes = await stat(browserFile).then(({ size }) => size, (error) => {
        assert.equal(error.code, "ENOENT");
        return 0;
      });
      t.diagnostic("Browser copy and receipt before " + (baselineBytes + markerBytes) + " bytes, after " + afterBytes + " bytes.");
      assert.equal(afterBytes, 0, "restart reclaims the qualified browser copy");
      await assert.rejects(access(browsers), { code: "ENOENT" });
      await pane(restarted);
    } else {
      assert.equal((await stat(browserFile)).size, baselineBytes, "an altered or unqualified copy is retained");
      assert.deepEqual(await readFile(browserFile), kind === "changed" ? Buffer.alloc(original.length, 23) : original);
    }
    assert.equal(await git(checkout, "rev-parse", "HEAD"), commit);
    assert.equal(await readFile(join(checkout, "base.txt"), "utf8"), "Keep dirty source over the commit");
    assert.equal(await readFile(join(dependencies, "local.txt"), "utf8"), "Keep installed dependencies");
    assert.deepEqual(await readShared(), original);
    if (kind === "extra") assert.equal(await readFile(join(browsers, "worker-data.txt"), "utf8"), "Keep unexplained worker data");
    if (kind === "redirected") assert.equal(await readFile(join(root, "neighbor", "owned.txt"), "utf8"), "Keep redirected data");
  });
}
for (const lost of ["grant", "selected workspace"]) {
  test("the native handoff refuses a changed " + lost + " during final checkout verification", { timeout: 30_000 }, async (t) => {
    const { root, host, authority, verificationStarted, verificationReleased, native, database } =
      await prepare(t, { holdVerification: true });
    const decision = await approval(host);
    const executing = host.request("/api/activity/decision", decision);
    try {
      await until(async () => {
        try { await access(verificationStarted); return true; } catch { return false; }
      }, "The staging verification did not reach the controlled delay.", 5_000);
      if (lost === "grant") {
        const config = JSON.parse(await readFile(authority, "utf8"));
        await writeFile(authority, JSON.stringify({ ...config, grants: config.grants.map((grant) => ({ ...grant, taskIds: [] })) }));
      } else {
        const alternate = await host.request("/api/workspaces/create", {
          name: "Another workspace", root: join(root, "Other workspace"), kind: "work", mode: "existing",
        });
        assert.equal(alternate.status, 200);
      }
    } finally {
      await writeFile(verificationReleased, "release");
    }
    const result = await executing;
    await assert.rejects(access(native), { code: "ENOENT" });
    assert.equal(result.body.state, "invalidated", "the approval must fail before the native handoff");
    const store = new OperationalStore(database);
    try {
      const { record } = store.workerWorktrees.list()[0];
      assert.equal(record.dispatch, "unsubmitted");
      assert.equal(record.retention, "unverified");
      assert.equal(await readFile(join(record.path, "base.txt"), "utf8"), "trunk contents\n");
    } finally { store.close(); }
  });
}

for (const metadata of ["object alternates", "redirected refs"]) {
  test("prepared Git worktree planning refuses " + metadata, { timeout: 20_000 }, async (t) => {
    const { root, host, repository } = await prepare(t);
    if (metadata === "object alternates") {
      const external = join(root, "alternate objects");
      await mkdir(external);
      await writeFile(join(repository, ".git", "objects", "info", "alternates"), external + "\n");
    } else {
      const refs = join(repository, ".git", "refs", "heads");
      const external = join(root, "external refs");
      await rename(refs, external);
      await symlink(external, refs, process.platform === "win32" ? "junction" : "dir");
    }
    const preview = await host.request("/api/activity/inspect", { requestId: request.id });
    assert.notEqual(preview.body.state, "attention", "approval must not admit an unqualified Git source");
  });
}

test("an existing Hermes Runs assignment excludes prepared ownership of its task and session", { timeout: 20_000 }, async (t) => {
  const { authority, host, native } = await prepare(t);
  const config = JSON.parse(await readFile(authority, "utf8"));
  config.grants[0].sessions = [{
    sessionId: session.id, canReport: true,
    assignment: { schemaVersion: 1, taskId: task.id, sessionId: session.id, runId: "run_already_bound" },
  }];
  await writeFile(authority, JSON.stringify(config));
  const preview = await host.request("/api/activity/inspect", { requestId: request.id });
  assert.equal(preview.body.state, "refused", "ordinary Hermes ownership must rule out a second native assignment");
  await assert.rejects(access(native), { code: "ENOENT" });
});

test("the approved commit materializes its own tree despite a local Git replacement object", { timeout: 20_000 }, async (t) => {
  const { host, native, repository, revision, git } = await prepare(t);
  const unrelated = await git(repository, "rev-parse", "HEAD");
  await git(repository, "replace", revision, unrelated);
  const approved = await host.request("/api/activity/decision", await approval(host));
  assert.equal(approved.body.state, "resolved");
  const { workspace_path: worktree } = JSON.parse(await readFile(native, "utf8"));
  assert.equal(await readFile(join(worktree, "base.txt"), "utf8"), "trunk contents\n");
});


const canary = "Native Hermes owner wrote inside the approved worktree.";
const stopFixtureGateway = `
$ErrorActionPreference = 'Stop'
$fixtureRoot = $env:PRAXIS_FIXTURE_HERMES_HOME
$file = Join-Path $fixtureRoot 'gateway.lock'
if (!(Test-Path -LiteralPath $file)) { exit 0 }
$receipt = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
$owner = [int]$receipt.pid
if ($receipt.hermes_home -ne $fixtureRoot -or $receipt.argv -notcontains 'gateway' -or $owner -le 0) { throw 'Unexpected gateway receipt' }
$observed = Get-CimInstance Win32_Process -Filter "ProcessId = $owner"
if (!$observed) { exit 0 }
$start = [Math]::Round(([DateTimeOffset]$observed.CreationDate).ToUnixTimeMilliseconds() / 10)
if ($receipt.start_time -ne $start -or $observed.Name -ne 'python.exe' -or $observed.CommandLine -notmatch 'gateway') {
  throw 'The recorded fixture process identity changed'
}
Stop-Process -Id $owner
`;
async function launchNativeFixture(root, home, { readNpm = false } = {}) {
  const launcher = process.env.PRAXIS_HERMES_BIN;
  assert.ok(launcher, "Set PRAXIS_HERMES_BIN to the pinned native Hermes executable.");
  const executable = await resolveHermesExecutable(launcher);
  const releaseRoot = await hermesPackageReleaseRoot(launcher, executable);
  const python = await hermesPython(home, [launcher, executable]);
  assert.ok(python, "The qualified gateway interpreter is required for process-owned fixture teardown.");
  const directory = join(root, "runtime");
  await mkdir(directory);
  let writes = 0;
  let npmReads = 0;
  let npmObserved = false;
  let completions = 0;
  const provider = await providerFixture(({ tools = [], messages = [] }) => {
    const offered = new Set(tools.map((tool) => tool.function?.name));
    const prior = messages.flatMap((message) => message.tool_calls ?? []).map((call) => call.function?.name);
    const fileTool = readNpm ? "read_file" : "write_file";
    if (readNpm && messages.some(({ role, content }) => role === "tool" && JSON.stringify(content).includes("Qualified npm fixture"))) {
      npmObserved = true;
    }
    const name = !prior.includes(fileTool) && offered.has(fileTool) ? fileTool
      : !prior.includes("kanban_complete") && offered.has("kanban_complete") ? "kanban_complete" : undefined;
    if (!name) return { message: { role: "assistant", content: "Fixture canary check finished." } };
    if (name === "write_file") writes += 1;
    else if (name === "read_file") npmReads += 1;
    else completions += 1;
    const args = name === "write_file" ? { path: "native-canary.txt", content: canary }
      : name === "read_file" ? { path: "node_modules/proof.txt" } : { summary: "Relative canary verified." };
    return { finishReason: "tool_calls", message: { role: "assistant", content: null,
      tool_calls: [{ id: "call_" + name, type: "function", function: { name, arguments: JSON.stringify(args) } }] } };
  });
  let gateway;
  let runtime;
  let env;
  let loopbackOrigin;
  const close = async () => {
    try {
      if (gateway && env) {
        const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", stopFixtureGateway], {
          env: { ...env, PRAXIS_FIXTURE_HERMES_HOME: home }, timeout: 10_000, windowsHide: true,
        });
        await until(async () => {
          try { await fetch(loopbackOrigin, { signal: AbortSignal.timeout(300) }); return false; }
          catch (error) { return error.cause?.code === "ECONNREFUSED"; }
        }, "The isolated Hermes gateway is still serving the fixture.", 8_000);
      }
    } finally {
      await stopProcess(gateway);
      await provider.close();
    }
  };
  try {
    const reservation = createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
    const apiKey = randomUUID();
    const origin = "http://127.0.0.1:" + port;
    loopbackOrigin = origin;
    env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, LOCALAPPDATA: root,
      APPDATA: root, TEMP: root, TMP: root, HERMES_HOME: home, HERMES_RUNTIME_DIR: directory,
      HERMES_INSTALL_ROOT: releaseRoot,
      HERMES_NO_SYSTEMD: "1", HERMES_DISABLE_LAZY_INSTALLS: "1", TERM: "dumb", PYTHONUTF8: "1",
      API_SERVER_ENABLED: "true", API_SERVER_HOST: "127.0.0.1", API_SERVER_PORT: String(port), API_SERVER_KEY: apiKey,
    };
    await writeFile(join(home, "config.yaml"), [
      "model:", "  provider: custom", "  base_url: " + provider.origin, "  default: fake-model",
      "  api_key: fixture-only", "  context_length: 128000",
      "platform_toolsets:", "  cli: [file]", "  api_server: [file]",
      "updates:", "  check: false", "tools:", "  connectors:", "    enabled: false",
      "kanban:", "  dispatch_in_gateway: true", "",
    ].join("\n"));
    const { stdout: version } = await exec(executable, ["--version"], { env, windowsHide: true, timeout: 15_000 });
    assert.match(version, /Hermes Agent v?0\.23\.5\b/);
    const source = process.env.PRAXIS_HERMES_WORKTREE_SOURCE ?? releaseRoot;
    assert.ok(source, "Set PRAXIS_HERMES_WORKTREE_SOURCE to the pinned checkout when the launcher has no release root.");
    const { stdout: revision } = await exec("git", ["-C", source, "rev-parse", "HEAD"], {
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" }, windowsHide: true, timeout: 10_000,
    });
    assert.equal(revision.trim(), "a428f5344f777ccafe389c79d5b09384abef1437");
    gateway = spawn(python, ["-I", "-c", "from hermes_cli.main import main; main()", "gateway", "run"], {
      env, cwd: root, stdio: "ignore", windowsHide: true,
    });
    runtime = new HermesRuntime({ origin, apiKey });
    await until(async () => {
      assert.equal(gateway.exitCode, null, "The isolated Hermes gateway exited while starting.");
      try { return (await runtime.capabilities()).submission.available; } catch { return false; }
    }, "The isolated Hermes gateway did not open its loopback route.", 45_000);
    const gatewayReceipt = JSON.parse(await readFile(join(home, "gateway.lock"), "utf8"));
    assert.equal(await realpath(gatewayReceipt.hermes_home), home);
    return { origin, apiKey, executable, releaseRoot, directory, gatewayPid: gatewayReceipt.pid, close,
      async archive(taskId) {
        assert.match(taskId, /^t_[a-f0-9]{8,64}$/);
        await exec(executable, ["kanban", "--board", "default", "archive", taskId], { env, timeout: 15_000, windowsHide: true });
      },
      metrics: () => readNpm ? { writes, npmReads, npmObserved, completions } : { writes, completions } };
  } catch (error) {
    await close();
    throw error;
  }
}

function readNativeBoard(path, observe) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1_000 });
  try { return observe(db); }
  catch (error) {
    if (error.errcode !== 5 && error.errcode !== 6) throw error;
  } finally { db.close(); }
}

test("pinned Windows Hermes owner writes a relative canary in the actual approved worktree", {
  timeout: 500_000, skip: process.platform !== "win32" || process.env.PRAXIS_HERMES_WORKTREE_LIVE !== "1",
}, async (t) => {
  let runtime;
  const fixture = await prepare(t, { launchNative: async (root, home) => runtime = await launchNativeFixture(root, home) });
  const { host, open, boardDatabase, repository, git, selected, revision } = fixture;
  const approved = await host.request("/api/activity/decision", await approval(host));
  assert.equal(approved.body.state, "resolved", "The scoped Activity approval reached real Hermes native creation.");
  let card;
  await until(() => readNativeBoard(boardDatabase, (database) => {
    card = database.prepare("SELECT id, workspace_kind, workspace_path, assignee, status FROM tasks").get();
    return card?.status === "done";
  }), "Hermes did not settle the actual owner turn.", 70_000);
  assert.equal(card.assignee, "default");
  assert.equal(card.workspace_kind, "dir");
  assert.ok(card.workspace_path.startsWith(selected.locations.checkouts));
  assert.equal(await git(card.workspace_path, "rev-parse", "HEAD"), revision);
  assert.equal(await readFile(join(card.workspace_path, "native-canary.txt"), "utf8"), canary);
  await assert.rejects(access(join(repository, "native-canary.txt")), { code: "ENOENT" });
  assert.deepEqual(runtime.metrics(), { writes: 1, completions: 1 });
  const proof = await until(() => readNativeBoard(boardDatabase, (database) => {
    const rows = database.prepare("SELECT kind, run_id, payload FROM task_events WHERE task_id=? AND kind IN ('worker_bound','worker_result')").all(card.id);
    return rows.length === 2 ? rows : undefined;
  }), "Hermes did not publish its exact bound worker and result.", 15_000);
  const bound = JSON.parse(proof.find(({ kind }) => kind === "worker_bound").payload);
  assert.notEqual(bound.pid, runtime.gatewayPid);
  assert.match(bound.started_at, /^[^|]{0,256}\|[0-9]+(?:\.[0-9]+)?$/);
  assert.equal(new Set(proof.map(({ run_id }) => run_id)).size, 1);
  await host.close();
  const reopened = await open();
  const observed = await until(async () => {
    const current = await pane(reopened);
    return current.runtime.snapshot.status === "completed" && current;
  }, "The native worker has not settled on Overview.", 200_000);
  assert.equal(observed.runtime.snapshot.status, "completed");
  assert.equal(observed.worktree.retention, "review");
  assert.equal(await readFile(join(card.workspace_path, "native-canary.txt"), "utf8"), canary);
  await runtime.archive(card.id);
  // Hermes holds terminal worker PIDs for two minutes and reaps on the next native tick.
  await until(async () => (await pane(reopened)).worktree.retention === "modified",
    "The archived native attempt did not yield an exact settled retention observation.", 200_000);
  assert.equal(await readFile(join(card.workspace_path, "native-canary.txt"), "utf8"), canary);
  const reviewedOutput = join(dirname(boardDatabase), "reviewed-canary.txt");
  await rename(join(card.workspace_path, "native-canary.txt"), reviewedOutput);
  await reopened.close();

  const cleaned = await open();
  await assertRetired(cleaned, fixture.database);
  await assert.rejects(access(card.workspace_path), { code: "ENOENT" });
  await cleaned.close();
  await assertRetired(await open(), fixture.database);
  assert.equal(await readFile(reviewedOutput, "utf8"), canary);
  assert.equal(await readFile(join(repository, "untracked-local.txt"), "utf8"), "owner work\n");
  assert.equal((await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm).length, 1);
  t.diagnostic("Windows Hermes and the reopened host retained the unpublished result, released the clean checkout and preserved history on retry.");
});

test("pinned Windows Hermes archive releases the exact host-produced npm install", {
  timeout: 315_000, skip: process.platform !== "win32" || process.env.PRAXIS_HERMES_NPM_RETENTION_LIVE !== "1",
}, async (t) => {
  let runtime;
  const bundledHost = process.env.PRAXIS_HERMES_NPM_RETENTION_BUNDLE;
  if (bundledHost) {
    const node = join(bundledHost, "bin", "node.exe");
    const { stdout } = await exec(node, ["--version"], { windowsHide: true });
    assert.equal(stdout.trim(), "v24.22.3");
  }
  const fixture = await prepare(t, { projectPreparation: "compatible_downloads", npmRetention: true, bundledHost,
    launchNative: async (root, home) => runtime = await launchNativeFixture(root, home, { readNpm: true }),
  });
  const { host, open, boardDatabase, selected, database } = fixture;
  assert.equal((await host.request("/api/activity/decision", await approval(host))).body.state, "resolved");
  const prepared = new OperationalStore(database);
  try {
    const { record } = prepared.workerWorktrees.list()[0];
    assert.ok(prepared.workerWorktrees.npmInstalls.read(record.id), JSON.stringify(record.projectReadiness));
    assert.equal(await readFile(join(record.path, "node_modules", "proof.txt"), "utf8"), "Qualified npm fixture");
  } finally { prepared.close(); }
  const card = await until(() => readNativeBoard(boardDatabase, (board) => {
    const current = board.prepare("SELECT id, workspace_path, status FROM tasks").get();
    return current?.status === "done" ? current : undefined;
  }), "Hermes did not complete the exact prepared npm assignment.", 95_000).catch((cause) => {
    const observation = readNativeBoard(boardDatabase, (board) => ({
      tasks: board.prepare("SELECT status FROM tasks").all(),
      events: board.prepare("SELECT kind, COUNT(*) AS count FROM task_events GROUP BY kind").all(),
    }));
    throw new Error(JSON.stringify({ observation, provider: runtime.metrics() }), { cause });
  });
  assert.deepEqual(runtime.metrics(), { writes: 0, npmReads: 1, npmObserved: true, completions: 1 });
  const install = join(card.workspace_path, "node_modules");
  assert.ok(card.workspace_path.startsWith(selected.locations.checkouts));
  assert.equal((await stat(join(install, "owned.bin"))).size, 1_048_576);
  const shared = join(selected.locations.cache, "observer-evidence.txt");
  await writeFile(shared, "Keep shared workspace evidence");
  await until(() => readNativeBoard(boardDatabase, (board) => {
    const records = board.prepare("SELECT kind, run_id FROM task_events WHERE task_id=? AND kind IN ('worker_bound','worker_result')").all(card.id);
    return records.length === 2 && new Set(records.map(({ run_id }) => run_id)).size === 1;
  }), "Hermes did not record the same-run native worker and result.", 45_000);
  await until(async () => (await pane(host)).runtime.snapshot.status === "completed", "The host did not verify native settlement.", 55_000);
  assert.equal(await readFile(join(install, "proof.txt"), "utf8"), "Qualified npm fixture");
  await host.close();

  const ledger = new OperationalStore(database);
  try {
    const current = ledger.workerWorktrees.list()[0];
    assert.ok(ledger.workerWorktrees.npmInstalls.read(current.record.id));
    // The test supplies the independent post-work receipt for the exact run observed from the actual board.
    const runId = current.record.native.runId;
    assert.ok(runId);
    assert.ok(ledger.workerWorktrees.advance(current, { result: {
      status: "complete", runId, ownerPid: process.pid, detail: "The fixture verified the retained npm canary.",
    } }));
  } finally { ledger.close(); }
  await runtime.archive(card.id);
  const reopened = await open();
  await until(async () => {
    const overview = await reopened.request("/api/overview");
    assert.equal(overview.status, 200);
    return access(card.workspace_path).then(() => false, (error) => {
      assert.equal(error.code, "ENOENT");
      return true;
    });
  }, "The exact archived Hermes run retained its host-created npm install.", 205_000);
  await assertRetired(reopened, database);
  assert.equal(await readFile(shared, "utf8"), "Keep shared workspace evidence");
  const history = openRetentionEvidence(database);
  try {
    const row = history.prepare("SELECT phase, outcome FROM worker_npm_install").get();
    assert.equal(row.phase, "removed");
    const receipt = JSON.parse(row.outcome);
    assert.equal(receipt.removedLogicalBytes, 1_048_597);
    t.diagnostic(JSON.stringify({ bundledShell: Boolean(bundledHost), nativeArchive: true, ...receipt }));
  } finally { history.close(); }
});


test("a moved Git base invalidates the prior approval before any allocation", { timeout: 30_000 }, async (t) => {
  const { host, native, repository, git, database } = await prepare(t);
  const decision = await approval(host);
  const other = await git(repository, "rev-parse", "HEAD");
  await git(repository, "update-ref", "refs/heads/trunk", other);
  const attempted = await host.request("/api/activity/decision", decision);
  assert.equal(attempted.status, 409);
  await assert.rejects(readFile(native), { code: "ENOENT" });
  const store = new OperationalStore(database);
  try { assert.equal(store.workerWorktrees.list().length, 0); }
  finally { store.close(); }
  assert.equal((await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm).length, 1);
});
