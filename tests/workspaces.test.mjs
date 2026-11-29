import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { defaultSettings } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";

const token = "workspace-registry-fixture-operator";
const digest = createHash("sha256").update(token).digest("hex");

async function startHost(root, hosts, preload, desktop = true) {
  const host = spawn(process.execPath, [
    ...(preload ? ["--import", pathToFileURL(preload).href] : []), "packages/shell/dist/cli.js",
  ], {
    env: {
      HOME: root, USERPROFILE: root, PRAXIS_CONFIG_FILE: join(root, "settings.json"),
      PRAXIS_MCP_CONFIG_FILE: join(root, "authority.json"), PRAXIS_OPERATOR_TOKEN_DIGEST: digest,
      PRAXIS_DESKTOP_HOST: desktop ? "1" : "0", PRAXIS_PORT: "0",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(host, "exit");
  async function close() {
    if (desktop) {
      if (!host.stdin.writableEnded) host.stdin.end();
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
    request(operation = "", value, options = {}) {
      const headers = { origin: options.origin ?? base.origin };
      if (options.authorized !== false) headers.authorization = "Bearer " + token;
      if (value !== undefined) headers["content-type"] = "application/json";
      return fetch(new URL("/api/workspaces" + operation, base), {
        method: value === undefined ? "GET" : "POST",
        headers, body: value === undefined ? undefined : JSON.stringify(value),
        signal: AbortSignal.timeout(3_000),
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
    const chosen = join(root, "Selection " + index, ...Array(6).fill("資".repeat(75)));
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
