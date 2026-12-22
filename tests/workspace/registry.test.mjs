import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, realpath, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { defaultSettings } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";
import { ManagerConversation } from "../../packages/shell/dist/manager/conversation.js";

const token = "workspace-registry-fixture-operator";
const digest = createHash("sha256").update(token).digest("hex");
const relocationSupported = process.platform === "win32" || process.platform === "linux";

async function startHost(root, hosts, preload, desktop = true) {
  const host = spawn(process.execPath, [
    ...(preload ? ["--import", pathToFileURL(preload).href] : []), "packages/shell/dist/cli.js",
  ], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: root, USERPROFILE: root, PRAXIS_CONFIG_FILE: join(root, "settings.json"),
      PRAXIS_MCP_CONFIG_FILE: join(root, "authority.json"), PRAXIS_OPERATOR_TOKEN_DIGEST: digest,
      PRAXIS_DESKTOP_HOST: desktop ? "1" : "0", PRAXIS_PORT: "0",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(host, "exit");
  async function close() {
    if (desktop) {
      if (host.exitCode === null && !host.stdin.destroyed && !host.stdin.writableEnded) host.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    } else {
      host.kill();
      assert.deepEqual(await exited, [null, "SIGTERM"]);
    }
  }
  hosts.push(close);
  const ready = await Promise.race([
    once(host.stdout, "data").then(([chunk]) => chunk.toString()),
    exited.then(() => ""),
  ]);
  assert.match(ready, /^Praxis at http:\/\/127\.0\.0\.1:\d+\//);
  const base = new URL(ready.trim().slice("Praxis at ".length));
  return {
    close,
    status: () => fetch(new URL("/api/desktop/status", base), { signal: AbortSignal.timeout(3_000) }),
    health: () => fetch(new URL("/api/desktop/system-health", base), { signal: AbortSignal.timeout(10_000) }),
    manager(value) {
      return fetch(new URL("/api/manager/turn", base), {
        method: value === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer " + token, origin: base.origin, "content-type": "application/json" },
        body: JSON.stringify(value), signal: AbortSignal.timeout(3_000),
      });
    },
    request(operation = "", value, options = {}) {
      const headers = { origin: options.origin ?? base.origin };
      if (options.authorized !== false) headers.authorization = "Bearer " + token;
      if (value !== undefined) headers["content-type"] = "application/json";
      return fetch(new URL("/api/workspaces" + operation, base), {
        method: value === undefined ? "GET" : "POST",
        headers, body: value === undefined ? undefined : JSON.stringify(value),
        signal: AbortSignal.timeout(operation.startsWith("/relocation") ? 10_000 : 3_000),
      });
    },
  };
}

async function workspaceFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-workspace-registry-")));
  const hosts = [];
  t.after(async () => {
    try { await Promise.all(hosts.map((close) => close())); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const settings = JSON.stringify(defaultSettings());
  const database = join(root, "operations.sqlite");
  const authority = JSON.stringify({
    schemaVersion: 1, database,
    grants: [{ principalId: "principal_fixture", tokenDigest: "b".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
  });
  await Promise.all([
    writeFile(join(root, "settings.json"), settings),
    writeFile(join(root, "authority.json"), authority),
  ]);
  return { root, database, settings, authority, start: (preload, desktop) => startHost(root, hosts, preload, desktop) };
}

test("native desktop status admits an established existing checkout while first-run enrollment is pending", async (t) => {
  const { root, database, authority, start } = await workspaceFixture(t);
  const gateway = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    response.setHeader("content-type", "application/json");
    if (path === "/p/praxis-manager/v1/capabilities") {
      return response.end(JSON.stringify({ platform: "hermes-agent", auth: { type: "bearer", required: true },
        features: { run_submission: true, run_status: true, runs_idempotency: { supported: true, durable: true, retention_seconds: 86400 } } }));
    }
    const sessionId = /^\/p\/praxis-manager\/api\/sessions\/([^/]+)\/messages$/.exec(path)?.[1];
    if (sessionId) return response.end(JSON.stringify({ session_id: sessionId,
      pagination: { limit: 24, offset: 0, order: "latest", returned: 0 }, data: [] }));
    response.writeHead(404).end("{}");
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  const gatewayOrigin = "http://127.0.0.1:" + gateway.address().port + "/p/praxis-manager";
  const preload = join(root, "enrollment-connection.mjs");
  const slowCheck = join(root, "slow-checkout");
  await writeFile(preload, `
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import { existsSync } from "node:fs";
    import fs from "node:fs/promises";
    import { setTimeout as delay } from "node:timers/promises";
    const marker = ${JSON.stringify(join(root, "Existing", "project", ".git"))};
    const slowCheck = ${JSON.stringify(slowCheck)};
    const lstat = fs.lstat;
    let wait;
    fs.lstat = async (path, options) => {
      if (path === marker && existsSync(slowCheck)) {
        wait ??= delay(900).then(() => fs.writeFile(slowCheck, "observed"));
        await wait;
      }
      return lstat(path, options);
    };
    syncBuiltinESMExports();
    process.env.PRAXIS_MANAGED_HOME = process.env.HOME;
    process.env.PRAXIS_HERMES_ORIGIN = ${JSON.stringify(gatewayOrigin)};
    process.env.PRAXIS_HERMES_API_KEY = "fixture-hermes";
    registerHooks({
      resolve(specifier, context, next) {
        if (!specifier.endsWith("/setup/desktop/setup-runtime.mjs")) return next(specifier, context);
        const source = "export const restoreDesktopConnection = () => ({ enrollWorkspace: true, ready: async () => true, managerRecovery: () => undefined, renderManagerSkill: async () => null });";
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
      },
    });
  `);
  let host = await start(preload);
  const pending = async () => (await (await host.status()).json()).workspaceEnrollmentPending;
  assert.equal(await pending(), true, "First-run without a selected workspace stays in Setup");

  const create = async (name, mode) => {
    const response = await host.request("/create", { name, kind: "personal", mode, root: join(root, name) });
    assert.equal(response.status, 200);
    return (await response.json()).selected;
  };
  const first = await create("First", "new");
  assert.equal(await pending(), true);
  const existing = await create("Existing", "existing");
  assert.equal(await pending(), true, "An incomplete existing workspace stays in Setup");
  const checkout = join(existing.root, "project");
  execFileSync("git", ["init", "--quiet", "--template=", checkout]);
  const scanId = randomUUID();
  const scan = await host.request("/discovery/scan", { id: existing.id, scanId, roots: [checkout] });
  assert.equal(scan.status, 200);
  const { candidates } = await scan.json();
  assert.equal(candidates.length, 1);
  assert.equal((await host.request("/discovery/register", {
    id: existing.id, scanId, entries: [{ candidate: candidates[0].key, alias: "project" }],
  })).status, 200);
  assert.equal(await pending(), false, "A physical registered existing checkout can enter the desktop");

  await host.close();
  host = await start(preload);
  assert.equal(await pending(), false, "Desktop reconnect reads the same established workspace");
  assert.equal((await (await host.status()).json()).managerConnection, "connected");
  const entry = async () => {
    const response = await host.manager();
    assert.equal(response.status, 200);
    return (await response.json()).workspaceInit;
  };
  assert.deepEqual(await entry(), { workspaceId: existing.id, state: "waiting", canRefresh: true });
  assert.equal((await host.manager({ turnId: "fixture-auto", prompt: "/init", intent: "initial", workspaceId: existing.id })).status, 409);

  const initializer = new ManagerConversation(join(root, "settings.json.manager.sqlite"), "praxis-manager", existing.id);
  const gatewayDigest = createHash("sha256").update(gatewayOrigin).update("\0").update("fixture-hermes").digest("hex");
  assert.ok(initializer.beginWorkspaceInit("previous-init", "refresh", gatewayDigest));
  const recovery = await entry();
  assert.deepEqual(recovery, {
    workspaceId: existing.id, state: "preparing", canRefresh: false, turnId: "previous-init", intent: "refresh",
  });
  // A slow physical checkout can exceed Setup's quick probe while still fitting the health check.
  await writeFile(slowCheck, "armed");
  const health = await host.health();
  assert.equal(health.status, 200);
  const checks = (await health.json()).checks;
  assert.equal(await readFile(slowCheck, "utf8"), "observed");
  assert.equal(checks.find(({ id }) => id === "repositories").state, "ready");
  assert.equal(checks.find(({ id }) => id === "approvals").state, "ready");

  const select = async (id) => assert.equal((await host.request("/select", { id })).status, 200);
  await select(first.id);
  assert.equal(await pending(), true, "Prior access cannot cross into pending new-workspace enrollment");
  assert.equal(await entry(), null, "Pending initialization is scoped to the existing workspace");
  await select(existing.id);
  const original = join(existing.root, "moved-project");
  await rename(checkout, original);
  execFileSync("git", ["init", "--quiet", "--template=", checkout]);
  assert.equal(await pending(), true, "A replacement Git checkout cannot stand in for registered identity");
  const changed = await (await host.health()).json();
  assert.equal(changed.checks.find(({ id }) => id === "repositories").state, "unavailable");
  await rename(checkout, join(existing.root, "replacement-project"));
  await rename(original, checkout);
  assert.equal(await pending(), false);
  const authorityPath = join(root, "authority.json");
  await writeFile(authorityPath, JSON.stringify({ ...JSON.parse(authority), database: join(root, "unrelated.sqlite") }));
  assert.equal(await pending(), true, "Existing access cannot cross into another authority database");
  assert.equal(await entry(), null);
  await writeFile(authorityPath, authority);
  assert.equal(await pending(), false);
  await rename(join(existing.root, "praxis", "cache"), join(existing.root, "missing-cache"));
  assert.equal(await pending(), true, "A missing managed location invalidates existing workspace access");
  const store = new OperationalStore(database);
  try { assert.equal(store.workspaces.enrollmentPending(), true); }
  finally { store.close(); }
});

test("the native host keeps workspace roots, initial mode, deferred discovery and selection across restart", { timeout: 15_000 }, async (t) => {
  const { root, database, settings, authority, start } = await workspaceFixture(t);
  const firstStore = new OperationalStore(database);
  const oldTask = { schemaVersion: 1, id: "task_existing", title: "Existing task" };
  firstStore.recordTask(oldTask);
  firstStore.close();

  const first = await start();
  const initial = await first.request();
  assert.equal(initial.status, 200, "the production host must expose the workspace registry");
  assert.deepEqual(await initial.json(), {
    defaultRoot: join(root, "workspace"), workspaces: [], selected: null,
  });
  assert.equal((await first.request("", undefined, { authorized: false })).status, 401);
  const workRoot = join(root, "Company Workspace");
  const workRequest = { name: "Work", root: workRoot, kind: "work", mode: "existing" };
  const opened = await first.request("/create", workRequest);
  assert.equal(opened.status, 200);
  const { selected: work } = await opened.json();
  assert.equal(work.root, await realpath(workRoot));
  assert.equal(work.mode, "existing");
  assert.equal(work.rootStatus, "ready");
  const managed = join(work.root, "praxis");
  assert.deepEqual(work.locations, {
    checkouts: join(managed, "worktrees"), cache: join(managed, "cache"),
    knowledge: join(managed, "knowledge"), state: join(managed, "state"), artifacts: join(managed, "artifacts"),
  });
  assert.deepEqual(work.onboarding, { discovery: "waiting", managerInit: "waiting" });
  assert.equal((await (await first.request("/create", workRequest)).json()).selected.id, work.id);
  assert.equal((await first.request("/create", { ...workRequest, name: "Different" })).status, 409);
  assert.equal((await first.request("/onboarding", { id: work.id, decision: "defer" }, { origin: "http://example.invalid" })).status, 403);
  assert.equal((await (await first.request("/onboarding", { id: work.id, decision: "defer" })).json()).selected.onboarding.discovery, "skipped");

  const file = join(root, "settings.json");
  assert.equal((await first.request("/create", { ...workRequest, root: file })).status, 400);
  assert.equal((await first.request("/create", { ...workRequest, root: "relative" })).status, 400);
  const unsafeRoot = join(root, "redirected-workspace");
  await mkdir(unsafeRoot);
  await symlink(managed, join(unsafeRoot, "praxis"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await first.request("/create", { ...workRequest, root: unsafeRoot })).status, 400);
  const insideKnowledge = join(work.locations.knowledge, "unselected");
  assert.equal((await first.request("/create", { ...workRequest, root: insideKnowledge })).status, 409);
  await assert.rejects(access(insideKnowledge), { code: "ENOENT" });
  assert.equal((await (await first.request()).json()).selected.id, work.id);

  const personalRequest = { name: "Personal", root: join(root, "Personal"), kind: "personal", mode: "new" };
  const conflictingPath = join(personalRequest.root, "praxis", "knowledge");
  await mkdir(join(personalRequest.root, "praxis"), { recursive: true });
  await writeFile(conflictingPath, "existing fixture file");
  const blocked = await first.request("/create", personalRequest);
  assert.equal(blocked.status, 400);
  const partial = await blocked.json();
  assert.match(partial.error, /Empty folders created for this attempt were kept\./);
  assert.equal(partial.emptyFoldersKept, true);
  assert.equal(await readFile(conflictingPath, "utf8"), "existing fixture file");
  assert.equal((await (await first.request()).json()).selected.id, work.id);
  await rm(conflictingPath);
  const { selected: personal, workspaces } = await (await first.request("/create", personalRequest)).json();
  assert.equal(personal.mode, "new");
  assert.equal(personal.onboarding.discovery, "waiting");
  assert.notEqual(personal.locations.knowledge, work.locations.knowledge);
  assert.deepEqual(workspaces.map(({ name, kind }) => ({ name, kind })), [
    { name: "Work", kind: "work" }, { name: "Personal", kind: "personal" },
  ]);
  assert.ok(workspaces.every((workspace) => !("root" in workspace) && !("onboarding" in workspace)));
  const milestoneStore = new OperationalStore(database);
  try {
    assert.equal(milestoneStore.workspaces.recordMilestone(work.id, "managerInit", "waiting", "preparing"), true);
    assert.equal(milestoneStore.workspaces.recordMilestone(work.id, "managerInit", "waiting", "ready"), false);
    assert.equal(milestoneStore.workspaces.recordMilestone(work.id, "managerInit", "preparing", "ready"), true);
  } finally { milestoneStore.close(); }
  await first.close();

  const reopened = await start();
  assert.equal((await (await reopened.request()).json()).selected.id, personal.id);
  const { selected: restored } = await (await reopened.request("/select", { id: work.id })).json();
  assert.equal(restored.onboarding.discovery, "skipped");
  assert.equal(restored.onboarding.managerInit, "ready");
  assert.equal(restored.mode, "existing");
  assert.equal((await (await reopened.request("/onboarding", { id: work.id, decision: "resume" })).json()).selected.onboarding.discovery, "waiting");
  assert.equal((await reopened.request("/onboarding", { id: personal.id, decision: "defer" })).status, 409);
  await reopened.close();
  assert.equal(await readFile(join(root, "settings.json"), "utf8"), settings);
  assert.equal(await readFile(join(root, "authority.json"), "utf8"), authority);
  const secondStore = new OperationalStore(database);
  try { assert.deepEqual(secondStore.getTask(oldTask.id), oldTask); }
  finally { secondStore.close(); }
});

async function relocationFixture(t, { linked = false } = {}) {
  const { root, database, start } = await workspaceFixture(t);
  const scanRoot = join(root, "Original Git");
  const source = join(scanRoot, "Source Repository");
  const otherCheckout = join(scanRoot, "Linked checkout");
  await mkdir(source, { recursive: true });
  const git = async (path, ...args) => {
    const processHandle = spawn("git", ["-C", path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", ...args], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-git-config") },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exit = once(processHandle, "exit");
    const output = [];
    for await (const chunk of processHandle.stdout) output.push(chunk);
    assert.deepEqual(await exit, [0, null]);
    return Buffer.concat(output).toString().trim();
  };
  await git(source, "init", "--quiet", "--template=", "--initial-branch=trunk");
  await writeFile(join(source, "project.txt"), "preserve this tracked file\n");
  await git(source, "add", "--", "project.txt");
  await git(source, "commit", "--quiet", "-m", "Controlled project");
  if (linked) await git(source, "worktree", "add", "--quiet", "-b", "verification", otherCheckout);
  const revision = await git(source, "rev-parse", "HEAD");
  const host = await start();
  const { selected } = await (await host.request("/create", {
    name: "Move fixture", kind: "work", mode: "existing", root: join(root, "Workspace"),
  })).json();
  const scanId = randomUUID();
  const scan = await host.request("/discovery/scan", { id: selected.id, scanId, roots: [scanRoot] });
  assert.equal(scan.status, 200);
  const { candidates } = await scan.json();
  assert.equal(candidates.length, linked ? 2 : 1);
  const saved = await host.request("/discovery/register", {
    id: selected.id, scanId, entries: candidates.map(({ key }) => ({ candidate: key, alias: "Fixture" })),
  });
  assert.equal(saved.status, 200);
  const { repositories: [repository] } = await saved.json();
  const checkout = repository.checkouts.find(({ path }) => path === source);
  const request = { id: selected.id, repositoryId: repository.id, checkoutId: checkout.id };
  return { root, database, start, source, otherCheckout, revision, git, host, repository, checkout, request, selected };
}

test("the selected workspace gives relocation a scoped checkout identity receipt", { timeout: 15_000 }, async (t) => {
  const { database, host, request, root, source } = await relocationFixture(t);
  const store = new OperationalStore(database);
  try {
    const receipt = store.workspaces.registeredCheckout(request.id, request.repositoryId, request.checkoutId);
    assert.equal(receipt.path, source);
    assert.equal(receipt.alias, "Fixture");
    assert.match(receipt.checkoutRootAnchor, /^[a-f0-9]{64}$/);
    assert.equal(store.workspaces.registeredCheckout(request.id, request.repositoryId, "checkout_" + randomUUID()), undefined);
    const { selected } = await (await host.request("/create", {
      name: "Separate scope", kind: "personal", mode: "existing", root: join(root, "Other workspace"),
    })).json();
    assert.equal(store.workspaces.registeredCheckout(selected.id, request.repositoryId, request.checkoutId), undefined);
    assert.throws(() => store.workspaces.registeredCheckout(request.id, request.repositoryId, request.checkoutId), /Select this workspace/);
  } finally { store.close(); }
});

test("optional relocation previews and keeps a declined repository usable in place", { timeout: 15_000 }, async (t) => {
  const { host, source, selected, request, start, checkout } = await relocationFixture(t);
  const denied = await host.request("/relocation/plan", request, { authorized: false });
  assert.equal(denied.status, 401);
  const proposed = await host.request("/relocation/plan", request);
  assert.equal(proposed.status, 200, "the approved host presents a concrete relocation plan");
  const plan = await proposed.json();
  assert.equal(plan.source, source);
  assert.equal(plan.destination, join(selected.root, "repos", "work", "Fixture"));
  assert.equal(plan.status, "review");
  assert.deepEqual(await (await host.request("/relocation/plan", request)).json(), plan);
  const declined = await host.request("/relocation/decision", { id: request.id, planId: plan.planId, digest: plan.digest, choice: "leave_in_place" });
  assert.equal(declined.status, 200);
  assert.equal((await declined.json()).status, "skipped");
  assert.equal(await readFile(join(source, "project.txt"), "utf8"), "preserve this tracked file\n");
  await assert.rejects(access(plan.destination), { code: "ENOENT" });
  await host.close();
  const reopened = await start();
  const { plans } = await (await reopened.request("/relocation", { id: request.id })).json();
  assert.equal(plans[0].status, "skipped");
  const { repositories: [known] } = await (await reopened.request("/discovery", { id: request.id })).json();
  assert.deepEqual(known.checkouts, [checkout]);
});

test("approved relocation verifies the source and exact destination before updating its registered path", { timeout: 20_000, skip: !relocationSupported }, async (t) => {
  const { host, source, request, checkout, revision, git, start } = await relocationFixture(t);
  const preview = await host.request("/relocation/plan", request);
  assert.equal(preview.status, 200, "the approved host presents a concrete relocation plan");
  const plan = await preview.json();
  const decision = { id: request.id, planId: plan.planId, digest: plan.digest, choice: "move" };
  assert.equal((await host.request("/relocation/decision", { ...decision, digest: "0".repeat(64) })).status, 409);
  await mkdir(plan.destination, { recursive: true });
  await writeFile(join(plan.destination, "occupant.txt"), "unrelated fixture content");
  assert.equal((await host.request("/relocation/decision", decision)).status, 409);
  assert.equal(await readFile(join(plan.destination, "occupant.txt"), "utf8"), "unrelated fixture content");
  assert.equal(await git(source, "rev-parse", "HEAD"), revision);
  await rm(join(plan.destination, "occupant.txt"));
  await rmdir(plan.destination);
  const reviewed = await (await host.request("/relocation/plan", request)).json();
  const moved = await host.request("/relocation/decision", { ...decision, planId: reviewed.planId, digest: reviewed.digest });
  assert.equal(moved.status, 200);
  assert.equal((await moved.json()).status, "completed");
  await assert.rejects(access(source), { code: "ENOENT" });
  assert.equal(await git(plan.destination, "rev-parse", "HEAD"), revision);
  assert.equal(await readFile(join(plan.destination, "project.txt"), "utf8"), "preserve this tracked file\n");
  await host.close();
  const restored = await start();
  const { repositories: [known] } = await (await restored.request("/discovery", { id: request.id })).json();
  assert.deepEqual(known.checkouts, [{ id: checkout.id, path: plan.destination }]);
});

test("relocation refuses a replacement destination parent after review", { timeout: 15_000, skip: !relocationSupported }, async (t) => {
  const { host, source, selected, request, git, revision } = await relocationFixture(t);
  const parent = join(selected.root, "repos", "work");
  await mkdir(parent, { recursive: true });
  const plan = await (await host.request("/relocation/plan", request)).json();
  assert.equal(dirname(plan.destination), parent);
  const original = parent + " original fixture";
  await rename(parent, original);
  await mkdir(parent);
  const response = await host.request("/relocation/decision", {
    id: request.id, planId: plan.planId, digest: plan.digest, choice: "move",
  });
  assert.equal(response.status, 409);
  assert.equal(await git(source, "rev-parse", "HEAD"), revision);
  await assert.rejects(access(plan.destination), { code: "ENOENT" });
});

test("relocation never replaces a destination file that appears at move time", { timeout: 15_000, skip: !relocationSupported }, async (t) => {
  const { root, host, source, request, checkout, git, revision, start } = await relocationFixture(t);
  const plan = await (await host.request("/relocation/plan", request)).json();
  await host.close();
  const preload = join(root, "destination-collision.mjs");
  await writeFile(preload, [
    'import { writeFileSync } from "node:fs";',
    'import child from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const source = ' + JSON.stringify(source) + ';',
    'const destination = ' + JSON.stringify(plan.destination) + ';',
    'function createOccupant(from, to) {',
    '  if (from === source && to === destination) writeFileSync(to, "late occupant", { flag: "wx" });',
    '}',
    'const spawn = child.spawn;',
    'child.spawn = (file, args, options) => {',
    '  if (options?.env?.PRAXIS_RELOCATION_SOURCE) {',
    '    createOccupant(options.env.PRAXIS_RELOCATION_SOURCE, options.env.PRAXIS_RELOCATION_DESTINATION);',
    '  } else if (Array.isArray(args)) {',
    '    createOccupant(args.at(-2), args.at(-1));',
    '  }',
    '  return spawn(file, args, options);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const fault = await start(preload);
  const response = await fault.request("/relocation/decision", {
    id: request.id, planId: plan.planId, digest: plan.digest, choice: "move",
  });
  assert.equal(await readFile(plan.destination, "utf8"), "late occupant");
  assert.equal(response.status, 409);
  assert.equal(await git(source, "rev-parse", "HEAD"), revision);
  const { repositories: [known] } = await (await fault.request("/relocation", { id: request.id })).json();
  assert.deepEqual(known.checkouts, [checkout]);
});

for (const replaceSource of [true, false]) {
  test("relocation rechecks the " + (replaceSource ? "source checkout" : "destination parent") + " before permitting the helper",
    { timeout: 15_000, skip: !relocationSupported }, async (t) => {
      const { root, host, source, request, checkout, git, revision, start } = await relocationFixture(t);
      const plan = await (await host.request("/relocation/plan", request)).json();
      await host.close();
      const changed = replaceSource ? source : dirname(plan.destination);
      const backup = changed + " fixture backup";
      const preload = join(root, "changed-location.mjs");
      await writeFile(preload, [
        'import { mkdirSync, renameSync, writeFileSync } from "node:fs";',
        'import child from "node:child_process";',
        'import { syncBuiltinESMExports } from "node:module";',
        'const source = ' + JSON.stringify(source) + ';',
        'const location = ' + JSON.stringify(changed) + ';',
        'const spawn = child.spawn;',
        'child.spawn = (file, args, options) => {',
        '  if (options?.env?.PRAXIS_RELOCATION_SOURCE === source || args?.at(-2) === source) {',
        '    renameSync(location, ' + JSON.stringify(backup) + ');',
        '    mkdirSync(location);',
        '    writeFileSync(' + JSON.stringify(join(changed, "substitute.txt")) + ', "substitute fixture file");',
        '  }',
        '  return spawn(file, args, options);',
        '};',
        'syncBuiltinESMExports();',
      ].join("\n"));
      const fault = await start(preload);
      const response = await fault.request("/relocation/decision", {
        id: request.id, planId: plan.planId, digest: plan.digest, choice: "move",
      });
      assert.equal(await readFile(join(changed, "substitute.txt"), "utf8"), "substitute fixture file");
      assert.equal(response.status, 409);
      await assert.rejects(access(plan.destination), { code: "ENOENT" });
      assert.equal(await git(replaceSource ? backup : source, "rev-parse", "HEAD"), revision);
      const { repositories: [known] } = await (await fault.request("/relocation", { id: request.id })).json();
      assert.deepEqual(known.checkouts, [checkout]);
    });
}

for (const moveLinked of [false, true]) {
  test("relocation repairs Git references when moving the " + (moveLinked ? "linked checkout" : "primary checkout"), { timeout: 25_000, skip: !relocationSupported }, async (t) => {
    const { host, source, otherCheckout, repository, request, revision, git } = await relocationFixture(t, { linked: true });
    const movedPath = moveLinked ? otherCheckout : source;
    const retainedPath = moveLinked ? source : otherCheckout;
    const checkout = repository.checkouts.find(({ path }) => path === movedPath);
    const preview = await host.request("/relocation/plan", { ...request, checkoutId: checkout.id });
    assert.equal(preview.status, 200);
    const plan = await preview.json();
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.linked, moveLinked);
    assert.deepEqual(plan.worktrees.map(({ path }) => path).sort(), [source, otherCheckout].sort());
    const result = await host.request("/relocation/decision", { id: request.id, planId: plan.planId, digest: plan.digest, choice: "move" });
    assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
    await assert.rejects(access(movedPath), { code: "ENOENT" });
    for (const path of [plan.destination, retainedPath]) {
      assert.equal(await git(path, "rev-parse", "HEAD"), revision);
      assert.equal(await git(path, "status", "--short"), "");
    }
    const { repositories: [known] } = await (await host.request("/discovery", { id: request.id })).json();
    assert.deepEqual(known.checkouts.map(({ id }) => id).sort(), repository.checkouts.map(({ id }) => id).sort());
    assert.equal(known.checkouts.find(({ id }) => id === checkout.id).path, plan.destination);
  });
}

test("relocation shows related submodules and active Git work before a decision", { timeout: 15_000 }, async (t) => {
  const { host, source, request, revision, git } = await relocationFixture(t);
  await git(source, "update-index", "--add", "--cacheinfo", "160000," + revision + ",modules/dependency");
  await git(source, "commit", "--quiet", "-m", "Fixture Gitlink");
  await writeFile(join(source, ".git", "index.lock"), "controlled active Git lock");
  const plan = await (await host.request("/relocation/plan", request)).json();
  assert.deepEqual(plan.submodules, ["modules/dependency"]);
  assert.ok(plan.activeWork.some((line) => line.includes("index.lock")));
  assert.ok(plan.blockers.some((line) => /submodules/.test(line)));
  assert.ok(plan.blockers.some((line) => /active work/.test(line)));
  const decision = { id: request.id, planId: plan.planId, digest: plan.digest };
  assert.equal((await host.request("/relocation/decision", { ...decision, choice: "move" })).status, 409);
  assert.equal((await host.request("/relocation/decision", { ...decision, choice: "leave_in_place" })).status, 200);
  assert.equal(await readFile(join(source, ".git", "index.lock"), "utf8"), "controlled active Git lock");
  await assert.rejects(access(plan.destination), { code: "ENOENT" });
});

for (const interrupted of [true, false]) {
  test("relocation keeps a durable recovery path after " + (interrupted ? "an interrupted move" : "failed verification"), { timeout: 25_000, skip: !relocationSupported }, async (t) => {
    const { root, host, source, request, checkout, revision, git, start } = await relocationFixture(t);
    const plan = await (await host.request("/relocation/plan", request)).json();
    assert.deepEqual(plan.blockers, []);
    await host.close();
    const preload = join(root, "interrupted-relocation.mjs");
    await writeFile(preload, [
      'import { existsSync } from "node:fs";',
      'import fs from "node:fs/promises";',
      'import { syncBuiltinESMExports } from "node:module";',
      'const original = fs.lstat;',
      'const source = ' + JSON.stringify(source) + ';',
      'const destination = ' + JSON.stringify(plan.destination) + ';',
      'fs.lstat = async (path, options) => {',
      '  if (path === source && !existsSync(source) && existsSync(destination)) {',
      interrupted ? '    process.exit(0);' : '    throw new Error("Controlled failure after the real directory move.");',
      '  }',
      '  return original(path, options);',
      '};',
      'syncBuiltinESMExports();',
    ].join("\n"));
    const fault = await start(preload);
    const decision = { id: request.id, planId: plan.planId, digest: plan.digest };
    const move = fault.request("/relocation/decision", { ...decision, choice: "move" });
    if (interrupted) await assert.rejects(move, /fetch failed/);
    else assert.equal((await move).status, 409);
    await fault.close();
    assert.equal(await git(plan.destination, "rev-parse", "HEAD"), revision);
    await assert.rejects(access(source), { code: "ENOENT" });

    const reopened = await start();
    const { plans, repositories: [known] } = await (await reopened.request("/relocation", { id: request.id })).json();
    assert.equal(plans[0].status, "recovery");
    assert.equal(plans[0].source, source);
    assert.equal(plans[0].destination, plan.destination);
    assert.deepEqual(known.checkouts, [checkout]);

    const recovered = await reopened.request("/relocation/recover", { ...decision, choice: interrupted ? "verify" : "restore" });
    assert.equal(recovered.status, 200, JSON.stringify(await recovered.clone().json()));
    assert.equal((await recovered.json()).status, interrupted ? "completed" : "stale");
    const verified = interrupted ? plan.destination : source;
    assert.equal(await git(verified, "rev-parse", "HEAD"), revision);
    assert.equal(await readFile(join(verified, "project.txt"), "utf8"), "preserve this tracked file\n");
    await assert.rejects(access(interrupted ? source : plan.destination), { code: "ENOENT" });
    const { repositories: [record] } = await (await reopened.request("/discovery", { id: request.id })).json();
    assert.deepEqual(record.checkouts, [{ id: checkout.id, path: verified }]);
  });
}

test("relocation waits for its recorded helper before recovering after host closure", { timeout: 20_000, skip: !relocationSupported }, async (t) => {
  const { root, host, source, request, checkout, start } = await relocationFixture(t);
  const plan = await (await host.request("/relocation/plan", request)).json();
  await host.close();
  const helper = join(root, "held-move.mjs");
  const release = join(root, "release-held-move");
  await writeFile(helper, [
    'import { existsSync } from "node:fs";',
    'import { setTimeout as delay } from "node:timers/promises";',
    'for await (const chunk of process.stdin) { if (!String(chunk).trim()) process.exit(2); }',
    'console.log("ready");',
    'const deadline = Date.now() + 15_000;',
    'while (!existsSync(process.argv[2]) && Date.now() < deadline) await delay(25);',
  ].join("\n"));
  const preload = join(root, "close-during-helper.mjs");
  await writeFile(preload, [
    'import child from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const source = ' + JSON.stringify(source) + ';',
    'const spawn = child.spawn;',
    'child.spawn = (file, args, opts) => {',
    '  if (opts?.env?.PRAXIS_RELOCATION_SOURCE !== source && args?.at(-2) !== source) return spawn(file, args, opts);',
    '  const child = spawn(process.execPath, ' + JSON.stringify([helper, release]) + ', { detached: true, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });',
    '  child.stdout.once("data", () => process.exit(0));',
    '  return child;',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  try {
    const closing = await start(preload);
    const decision = { id: request.id, planId: plan.planId, digest: plan.digest };
    await assert.rejects(closing.request("/relocation/decision", { ...decision, choice: "move" }), /fetch failed/);
    await closing.close();
    const reopened = await start();
    const read = async () => (await reopened.request("/relocation", { id: request.id })).json();
    assert.equal((await read()).plans[0].status, "moving");
    assert.equal((await reopened.request("/relocation/recover", { ...decision, choice: "verify" })).status, 409);
    await writeFile(release, "");
    const deadline = Date.now() + 5_000;
    let state = await read();
    while (state.plans[0].status === "moving" && Date.now() < deadline) {
      await delay(25);
      state = await read();
    }
    assert.equal(state.plans[0].status, "recovery");
    const verified = await reopened.request("/relocation/recover", { ...decision, choice: "verify" });
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).status, "stale");
    assert.deepEqual((await read()).repositories[0].checkouts, [checkout]);
  } finally { await writeFile(release, ""); }
});

test("registry migrations are deferred until use and a registry read failure leaves the host available", { timeout: 10_000 }, async (t) => {
  const { database, start } = await workspaceFixture(t);
  const host = await start();
  const sqlite = new DatabaseSync(database);
  try {
    const table = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workspace_registry'");
    assert.equal(table.get(), undefined, "Starting the native host must not migrate the unused registry.");
    sqlite.exec("CREATE TABLE workspace_registry (unexpected TEXT) STRICT");
    assert.equal((await host.request()).status, 503);
    assert.equal((await host.status()).status, 200, "A registry-specific failure must leave the native host available.");
  } finally { sqlite.close(); }
});

test("overlapping creates from different hosts leave only the admitted workspace's folders", { timeout: 10_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  // Both roots exist at admission time. Only the winning request may create its first managed child.
  const outer = join(root, "outer");
  const inner = join(outer, "praxis", "knowledge", "inner");
  await mkdir(inner, { recursive: true });
  const reachedPreparation = join(root, "reached-preparation");
  const resumePreparation = join(root, "resume-preparation");
  const preload = join(root, "pause-outer-preparation.mjs");
  await writeFile(preload, `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { setTimeout as delay } from "node:timers/promises";
    const mkdir = fs.mkdir;
    fs.mkdir = async (path, options) => {
      if (path === ${JSON.stringify(outer)}) {
        await fs.writeFile(${JSON.stringify(reachedPreparation)}, "");
        while (!await fs.access(${JSON.stringify(resumePreparation)}).then(() => true, () => false)) await delay(10);
      }
      return mkdir(path, options);
    };
    syncBuiltinESMExports();
  `);
  const [first, second] = await Promise.all([start(preload), start()]);
  const create = (host, name, root) => host.request("/create", { name, root, kind: "work", mode: "existing" });
  const outerPending = create(first, "Outer", outer);
  let innerResult;
  try {
    const deadline = Date.now() + 2_000;
    while (!await access(reachedPreparation).then(() => true, () => false)) {
      assert.ok(Date.now() < deadline, "the first request must reach preparation before the competing request");
      await delay(10);
    }
    innerResult = await create(second, "Inner", inner);
  } finally {
    await writeFile(resumePreparation, "");
  }
  const outerResult = await outerPending;
  assert.deepEqual([outerResult.status, innerResult.status].sort(), [200, 409]);
  if (!innerResult.ok) assert.equal((await innerResult.json()).busy, true);
  const losingFolder = outerResult.ok ? join(inner, "praxis") : join(outer, "praxis", "worktrees");
  await assert.rejects(access(losingFolder), { code: "ENOENT" });
  const { workspaces } = await (await first.request()).json();
  assert.deepEqual(workspaces.map(({ name }) => name), [outerResult.ok ? "Outer" : "Inner"]);
});

test("an exited host's preparation reservation can be recovered on retry", { timeout: 10_000 }, async (t) => {
  const { root, database, start } = await workspaceFixture(t);
  const workspace = { root: join(root, "Interrupted workspace"), name: "Recovered", kind: "work", mode: "existing" };
  const interrupted = spawn(process.execPath, ["--input-type=module", "-e", `
    import { OperationalStore } from "@praxis/state";
    const store = new OperationalStore(${JSON.stringify(database)});
    store.workspaces.beginPreparation(${JSON.stringify(workspace)});
    store.close();
  `], { stdio: "inherit" });
  assert.deepEqual(await once(interrupted, "exit"), [0, null]);
  const host = await start();
  const result = await host.request("/create", workspace);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).selected.name, workspace.name);
});

test("repository discovery confines Git metadata, resolves aliases and keeps checkout identity after rename and restart", { timeout: 30_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  const scanRoot = join(root, "Selected Git folders");
  const primary = join(scanRoot, "Local Repository");
  const linked = join(scanRoot, "Linked Checkout");
  const external = join(root, "Outside selected roots");
  const dependencies = join(scanRoot, "node_modules", "Generated Repo");
  const ambiguous = join(scanRoot, "other", "Local Repository");
  for (const directory of [primary, external, dependencies, ambiguous]) await mkdir(directory, { recursive: true });
  const git = async (path, ...args) => {
    const command = spawn("git", ["-C", path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-git-config") },
      stdio: "ignore",
    });
    assert.deepEqual(await once(command, "exit"), [0, null]);
  };
  for (const directory of [primary, external, dependencies, ambiguous]) {
    await git(directory, "init", "--quiet");
    await git(directory, "commit", "--quiet", "--allow-empty", "-m", "Fixture");
  }
  await git(primary, "worktree", "add", "--quiet", "--detach", linked);
  await git(ambiguous, "remote", "add", "origin", "https://username:disposable-remote-secret@example.invalid/company/project.git?credential=disposable-second-secret");
  await mkdir(join(scanRoot, "Escaped Git metadata"));
  await writeFile(join(scanRoot, "Escaped Git metadata", ".git"), "gitdir: " + join(external, ".git") + "\n");
  await symlink(scanRoot, join(scanRoot, "Loop"), process.platform === "win32" ? "junction" : "dir");

  const host = await start();
  const { selected } = await (await host.request("/create", { name: "Discovery", kind: "personal", mode: "new", root: join(root, "Workspace") })).json();
  const scan = (current, scanId, roots = [scanRoot]) => current.request("/discovery/scan", { id: selected.id, scanId, roots });
  const scanId = "c44b4f93-e685-4862-aedc-e0de386bc6de";
  assert.equal((await host.request("/discovery/scan", { id: selected.id, scanId, roots: [scanRoot] }, { authorized: false })).status, 401,
    "a scan must go through the authenticated local operator boundary");
  const response = await scan(host, scanId);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /disposable-(?:remote|second)-secret|Outside selected roots/);
  const report = JSON.parse(body);
  assert.deepEqual(report.scannedRoots, [await realpath(scanRoot)]);
  assert.equal(report.partial, true);
  assert.ok(report.excluded.some(({ reason }) => reason === "redirected"));
  assert.ok(report.excluded.some(({ reason }) => reason === "generated"));
  assert.ok(report.failures.some(({ reason }) => reason === "outside_scope"));
  assert.equal(report.candidates.length, 3);
  const normal = report.candidates.find(({ path }) => path === primary);
  const worktree = report.candidates.find(({ path }) => path === linked);
  const collision = report.candidates.find(({ path }) => path === ambiguous);
  assert.equal(normal.group, worktree.group);
  assert.notEqual(normal.group, collision.group);
  const save = (current, scanId, entries) => current.request("/discovery/register", { id: selected.id, scanId, entries });
  assert.equal((await save(host, scanId, [{ candidate: normal.key, alias: "Local" }, { candidate: collision.key, alias: "local" }])).status, 409);
  const saved = await (await save(host, scanId, [{ candidate: normal.key, alias: "Local" }, { candidate: worktree.key, alias: "Local" },
    { candidate: collision.key, alias: "External alias" }])).json();
  assert.equal(saved.repositories.length, 2);
  const known = saved.repositories.find(({ alias }) => alias === "Local");
  assert.equal(known.name, "Local Repository", "the alias must be independent of the stable repository name");
  const checkout = known.checkouts.find(({ path }) => path === primary);
  await host.close();
  const reopened = await start();
  const read = await (await reopened.request("/discovery", { id: selected.id })).json();
  assert.deepEqual(read.repositories, saved.repositories);
  assert.equal((await (await reopened.request()).json()).selected.onboarding.discovery, "ready");
  // A different no-remote checkout preserves its physical directory anchor under a same-volume rename.
  const { rename } = await import("node:fs/promises");
  const renamed = join(scanRoot, "Renamed Local Repository");
  await git(primary, "worktree", "remove", "--force", linked);
  await rename(primary, renamed);
  const nextId = "c44b4f93-e685-4862-aedc-e0de386bc6df";
  const next = await (await scan(reopened, nextId)).json();
  const moved = next.candidates.find(({ path }) => path === renamed);
  assert.equal(moved.alias, "Local");
  const updated = await (await save(reopened, nextId, [{ candidate: moved.key, alias: "Revised alias" }])).json();
  const same = updated.repositories.find(({ alias }) => alias === "Revised alias");
  assert.equal(same.name, known.name);
  assert.equal(same.id, known.id);
  assert.equal(same.checkouts.find(({ path }) => path === renamed).id, checkout.id);
});

test("discovery counts later observations independently of retained details", async (t) => {
  const { root, start } = await workspaceFixture(t);
  const tree = join(root, "broken metadata");
  for (let n = 0; n < 100; n++) {
    const path = join(tree, String(n));
    await mkdir(path, { recursive: true });
    await writeFile(join(path, ".git"), "not a pointer");
  }
  const host = await start();
  const { selected } = await (await host.request("/create", { root: join(root, "workspace"), name: "Fixture", kind: "personal", mode: "new" })).json();

  // Requested-root qualification precedes traversal. Use a second tree visited after the first.
  const laterTree = join(root, "second longer tree");
  await mkdir(laterTree);
  const pointer = join(laterTree, ".git");
  const scan = async () => (await host.request("/discovery/scan", { id: selected.id, scanId: randomUUID(), roots: [tree, laterTree] })).json();
  await writeFile(pointer, "invalid");
  const first = await scan();
  await writeFile(pointer, "gitdir: " + join(laterTree, "missing") + "\n");
  const second = await scan();
  assert.equal(first.failures.length, 100);
  assert.deepEqual(first.failures, second.failures);
  assert.deepEqual([first.skippedCount, first.inaccessibleCount], [101, 0]);
  assert.deepEqual([second.skippedCount, second.inaccessibleCount], [100, 1]);
});

test("enrollment retries one unopened root and keeps completed checkout authority across registration and restart", async (t) => {
  const { root, start } = await workspaceFixture(t);
  const host = await start();
  const workspace = join(root, "workspace"), tree = join(root, "selected"), repair = join(root, "repair");
  const project = join(tree, "project"), known = join(tree, "known");
  const checkout = async path => {
    await mkdir(join(path, ".git", "objects"), { recursive: true });
    await writeFile(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
  };
  for (const path of [project, known, join(tree, "dist", "excluded"), join(root, "unselected")]) await checkout(path);
  await mkdir(join(tree, "broken"));
  await writeFile(join(tree, "broken", ".git"), "invalid");
  const { selected: { id } } = await (await host.request("/create", { root: workspace, name: "Fixture", kind: "personal", mode: "new" })).json();
  const scan = async (scanId, roots) => (await host.request("/discovery/scan", { id, scanId, roots })).json();
  const save = async (scanId, candidate) => (await host.request("/discovery/register", { id, scanId, entries: [{ candidate, alias: "Chosen" }] })).json();
  const seed = randomUUID(), draft = randomUUID();
  const first = await scan(seed, [known]);
  assert.equal(first.candidates[0].alreadyRegistered, false);
  await host.request("/discovery/register", { id, scanId: seed, entries: [{ candidate: first.candidates[0].key, alias: "Known" }] });
  const mixed = await scan(draft, [tree, repair]);
  assert.deepEqual(mixed.candidates.map(c => [c.path, c.alreadyRegistered]).sort(), [[known, true], [project, false]].sort());
  assert.deepEqual([mixed.skippedCount, mixed.excludedCount, mixed.inaccessibleCount], [1, 1, 1]);
  assert.deepEqual(mixed.retryableRoots, [repair]);
  const chosen = mixed.candidates.find(c => c.path === project);
  await checkout(join(tree, "added-after-scan")); // A wider retry would incorrectly discover this.
  await checkout(repair);
  assert.equal((await host.request("/discovery/scan", { id, scanId: draft, roots: [tree] })).status, 409);
  const repaired = await scan(draft, [repair]);
  assert.deepEqual(repaired.candidates.map(c => c.path).sort(), [known, project, repair].sort());
  assert.deepEqual(repaired.candidates.find(c => c.path === project), chosen);
  assert.deepEqual([repaired.skippedCount, repaired.excludedCount, repaired.inaccessibleCount], [1, 1, 0]);
  const saved = await save(draft, chosen.key);
  const repeat = randomUUID(), repeated = await scan(repeat, [project]);
  assert.equal(repeated.candidates[0].alreadyRegistered, true);
  assert.deepEqual(await save(repeat, repeated.candidates[0].key), saved);
  await host.close();
  const reopened = await start();
  const durable = await (await reopened.request("/discovery", { id })).json();
  assert.deepEqual(durable, saved);
  assert.deepEqual(durable.repositories.find(r => r.alias === "Chosen").checkouts.map(c => c.path), [project]);
  t.diagnostic(JSON.stringify({ agreed: [tree, repair], outcomes: [1, 1, 1, 1, 1], retried: [repair], original: project, durableSelectedCheckouts: 1 }));
});

test("selected scan roots never enter a registered workspace's physical Praxis-managed folder", { timeout: 15_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  const workspace = join(root, "Managed workspace");
  const managed = join(workspace, process.platform === "win32" ? "Praxis" : "praxis");
  await mkdir(join(managed, "Generated code", ".git", "objects"), { recursive: true });
  await writeFile(join(managed, "Generated code", ".git", "HEAD"), "ref: refs/heads/main\n");
  const desktop = await start();
  const { selected } = await (await desktop.request("/create", { root: workspace, name: "Managed", mode: "existing", kind: "work" })).json();
  const result = await desktop.request("/discovery/scan", { id: selected.id,
    scanId: "a44b4f93-e685-4862-aedc-e0de386bc6df", roots: [managed] });
  const report = await result.json();
  assert.deepEqual(report.scannedRoots, []);
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(report.excluded, [{ path: managed, reason: "managed" }]);
  const physical = join(root, "managed target");
  await rename(managed, physical);
  await symlink(physical, managed, process.platform === "win32" ? "junction" : "dir");
  const redirected = await (await desktop.request("/discovery/scan", { id: selected.id, scanId: randomUUID(), roots: [physical] })).json();
  assert.deepEqual(redirected.excluded, [{ path: physical, reason: "managed" }]);
  assert.deepEqual(redirected.candidates, []);
});


test("scans preserve independent checkout and submodule relationships on the host shell", { timeout: 30_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  const chosen = join(root, "Chosen roots");
  const primary = join(chosen, "First repo");
  const clone = join(chosen, "Second repo");
  const moduleSource = join(root, "Module source");
  const module = join(primary, "modules", "dependency");
  for (const folder of [primary, moduleSource]) await mkdir(folder, { recursive: true });
  const git = async (folder, ...args) => {
    const command = spawn("git", ["-C", folder, "-c", "protocol.file.allow=always", "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", ...args], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-git-config") },
      stdio: "ignore",
    });
    assert.deepEqual(await once(command, "exit"), [0, null]);
  };
  for (const folder of [primary, moduleSource]) {
    await git(folder, "init", "--quiet");
    await git(folder, "commit", "--quiet", "--allow-empty", "-m", "Fixture");
  }
  await git(primary, "clone", "--quiet", "--no-hardlinks", primary, clone);
  await git(primary, "submodule", "add", "--quiet", moduleSource, "modules/dependency");
  await git(primary, "remote", "add", "origin", "git@github.com:Fixture/Project.git");
  await git(clone, "remote", "set-url", "origin", "https://GitHub.com/fixture/project.git");
  const includeConfig = join(root, "excluded-config");
  await writeFile(includeConfig, "[remote \"origin\"]\n url = https://include.example.invalid/disposable/secret\n");
  await git(primary, "config", "--add", "include.path", includeConfig);
  const host = await start(undefined, false);
  assert.equal((await host.status()).status, 404, "the generic host is using its ordinary startup entry point");
  const { selected } = await (await host.request("/create", { name: "Existing", kind: "work", mode: "existing", root: join(root, "Workspace") })).json();
  const scanId = "c44b4f93-e685-4862-aedc-e0de386bc6d1";
  const result = await host.request("/discovery/scan", { id: selected.id, scanId, roots: [chosen] });
  assert.equal(result.status, 200);
  const wire = await result.text();
  assert.doesNotMatch(wire, /include\.example\.invalid|Module source|excluded-config/);
  const report = JSON.parse(wire);
  const normal = report.candidates.find(({ path }) => path === primary);
  const independent = report.candidates.find(({ path }) => path === clone);
  const embedded = report.candidates.find(({ path }) => path === module);
  assert.ok(normal && independent && embedded);
  assert.equal(normal.group, independent.group);
  assert.notEqual(embedded.group, normal.group);
  assert.equal(independent.linked, false);
  assert.equal(embedded.parent, normal.key);
  assert.deepEqual(report.scannedRoots, [chosen]);
  const saved = await (await host.request("/discovery/register", { id: selected.id, scanId, entries: [
    { candidate: normal.key, alias: "Forge" }, { candidate: independent.key, alias: "Forge" },
  ] })).json();
  assert.equal(saved.repositories.length, 1);
  assert.equal(saved.repositories[0].checkouts.length, 2);
  assert.ok(saved.repositories[0].checkouts.every(({ path }) => path === clone || path === primary));
});

test("cancelling a blocked walk settles immediately and cannot replace a retry's report", { timeout: 15_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  const blocked = join(root, "Blocked Git scope");
  const available = join(root, "Available Git scope");
  const reached = join(root, "blocked-reached");
  const release = join(root, "blocked-release");
  for (const folder of [blocked, available]) {
    await mkdir(join(folder, ".git", "objects"), { recursive: true });
    await writeFile(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
  }
  const preload = join(root, "pause-scan.mjs");
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    const original = fs.opendir;
    fs.opendir = async (path, ...args) => {
      if (path === ${JSON.stringify(blocked)}) {
        await fs.writeFile(${JSON.stringify(reached)}, "");
        while (!await fs.access(${JSON.stringify(release)}).then(() => true, () => false)) await delay(10);
      }
      return original(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const host = await start(preload);
  const { selected } = await (await host.request("/create", { name: "Cancellation", kind: "work", mode: "new", root: join(root, "Workspace") })).json();
  const id = selected.id;
  const scanId = "c44b4f93-e685-4862-aedc-e0de386bc6d2";
  const blockedScan = host.request("/discovery/scan", { id, scanId, roots: [blocked] });
  try {
    const deadline = Date.now() + 2_000;
    while (!await access(reached).then(() => true, () => false)) {
      assert.ok(Date.now() < deadline, "the controlled scan should reach the paused filesystem call");
      await delay(10);
    }
    const cancelled = await host.request("/discovery/cancel", { id, scanId });
    assert.equal(cancelled.status, 200);
    const discarded = await (await blockedScan).json();
    assert.deepEqual(discarded.candidates, []);
    assert.equal(discarded.cancelled, true);
    assert.equal((await (await host.request()).json()).selected.onboarding.discovery, "waiting");
    const retryId = "c44b4f93-e685-4862-aedc-e0de386bc6d3";
    const retried = await (await host.request("/discovery/scan", { id, scanId: retryId, roots: [available] })).json();
    assert.equal(retried.candidates.length, 1);
    assert.equal(retried.candidates[0].path, available);
    await writeFile(release, "");
    await delay(50);
    assert.equal((await host.request("/discovery/register", {
      id, scanId: retryId, entries: [{ candidate: retried.candidates[0].key, alias: "Recovered" }],
    })).status, 200);
    assert.deepEqual((await (await host.request("/discovery", { id })).json()).repositories.map(({ alias }) => alias), ["Recovered"]);
  } finally { await writeFile(release, ""); }
});

test("discovery accepts valid multibyte folder selections beyond the generic operator payload limit", { timeout: 15_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  const roots = [];
  for (let index = 1; index <= 4; index += 1) {
    const base = join(root, "Selection " + index);
    // Keep each physical path below macOS PATH_MAX while testing a request over 4 KiB.
    const width = Math.floor((1019 - Buffer.byteLength(base) - 5) / 15);
    const chosen = join(base, ...Array(5).fill("資".repeat(width)));
    await mkdir(chosen, { recursive: true });
    roots.push(chosen);
  }
  const host = await start();
  const { selected } = await (await host.request("/create", { name: "Unicode", kind: "work", mode: "existing", root: join(root, "Workspace") })).json();
  const payload = { id: selected.id, scanId: "c44b4f93-e685-4862-aedc-e0de386bc6d4", roots };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 4_096);
  const result = await host.request("/discovery/scan", payload);
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).scannedRoots, roots);
});


test("choosing a junction or its descendant cannot authorize its physical target", { timeout: 15_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  const approved = join(root, "Chosen root");
  const outside = join(root, "Unapproved target");
  const redirected = join(approved, "Typed redirect");
  await mkdir(approved);
  const repo = join(outside, "Hidden Checkout");
  await mkdir(join(repo, ".git", "objects"), { recursive: true });
  await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  await symlink(outside, redirected, process.platform === "win32" ? "junction" : "dir");
  const host = await start();
  const { selected } = await (await host.request("/create", { name: "Root guard", kind: "work", mode: "existing", root: join(root, "Workspace") })).json();
  const roots = [redirected, join(redirected, "Hidden Checkout")];
  if (process.platform === "win32") roots.push(join(root, "CHOSEN ROOT"));
  const res = await host.request("/discovery/scan", { id: selected.id,
    scanId: "c44b4f93-e685-4862-aedc-e0de386bc6d5", roots });
  assert.equal(res.status, 200);
  const report = await res.json();
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(report.scannedRoots, process.platform === "win32" ? [approved] : []);
  assert.deepEqual(report.failures.map(({ reason }) => reason), ["redirected", "redirected"]);
});

test("registration rejects a replacement checkout even when the original Git directory was retained", { timeout: 15_000 }, async (t) => {
  const { root, start } = await workspaceFixture(t);
  const chosen = join(root, "Chosen root");
  const repo = join(chosen, "Checked out");
  const previous = join(root, "Original directory");
  await mkdir(join(repo, ".git", "objects"), { recursive: true });
  await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  const host = await start();
  const { selected } = await (await host.request("/create", { name: "Checkout guard", kind: "work", mode: "existing", root: join(root, "Workspace") })).json();
  const scanId = "c44b4f93-e685-4862-aedc-e0de386bc6d6";
  const { candidates } = await (await host.request("/discovery/scan", { id: selected.id, scanId, roots: [chosen] })).json();
  assert.equal(candidates.length, 1);
  const { rename } = await import("node:fs/promises");
  await rename(repo, previous);
  await mkdir(repo);
  await rename(join(previous, ".git"), join(repo, ".git"));
  const result = await host.request("/discovery/register", { id: selected.id, scanId,
    entries: [{ candidate: candidates[0].key, alias: "Replaced" }] });
  assert.equal(result.status, 409);
  assert.deepEqual((await (await host.request("/discovery", { id: selected.id })).json()).repositories, []);
});


for (const batch of [true, false]) {
  test("discovery rejects conflicting gitfiles " + (batch ? "in one selection" : "across registrations"), { timeout: 15_000 }, async (t) => {
    const { root, start } = await workspaceFixture(t);
    const chosen = join(root, "Chosen root");
    const metadata = join(chosen, "Shared Git data");
    const first = join(chosen, "First checkout");
    const second = join(chosen, "Second checkout");
    await mkdir(join(metadata, "objects"), { recursive: true });
    await writeFile(join(metadata, "HEAD"), "ref: refs/heads/main\n");
    for (const folder of [first, second]) {
      await mkdir(folder);
      await writeFile(join(folder, ".git"), "gitdir: ../Shared Git data\n");
    }
    const host = await start();
    const { selected } = await (await host.request("/create", { name: "Gitfile conflict", kind: "work", mode: "existing", root: join(root, "Workspace") })).json();
    const scan = async (scanId) => {
      const result = await host.request("/discovery/scan", { id: selected.id, scanId, roots: [chosen] });
      assert.equal(result.status, 200);
      return (await result.json()).candidates;
    };
    const save = (scanId, candidates) => host.request("/discovery/register", { id: selected.id, scanId,
      entries: candidates.map(({ key }) => ({ candidate: key, alias: "Shared metadata" })) });
    const persisted = async () => (await (await host.request("/discovery", { id: selected.id })).json()).repositories;
    const firstId = "c44b4f93-e685-4862-aedc-e0de386bc6d7";
    const report = await scan(firstId);
    assert.equal(report.length, 2);
    if (batch) {
      const conflict = await save(firstId, report);
      assert.equal(conflict.status, 409, "registering both paths must not silently keep just one");
      assert.deepEqual(await persisted(), []);
      return;
    }
    const normal = report.find(({ path }) => path === first);
    assert.equal((await save(firstId, [normal])).status, 200, "the operator can explicitly choose one checkout");
    const previous = await persisted();
    const retryId = "c44b4f93-e685-4862-aedc-e0de386bc6d8";
    const other = (await scan(retryId)).find(({ path }) => path === second);
    assert.equal((await save(retryId, [other])).status, 409, "another checkout directory cannot claim its registered identity");
    assert.deepEqual(await persisted(), previous);
  });
}
