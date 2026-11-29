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

async function startHost(root, hosts, preload) {
  const host = spawn(process.execPath, [
    ...(preload ? ["--import", pathToFileURL(preload).href] : []), "packages/shell/dist/cli.js",
  ], {
    env: {
      HOME: root, USERPROFILE: root, PRAXIS_CONFIG_FILE: join(root, "settings.json"),
      PRAXIS_MCP_CONFIG_FILE: join(root, "authority.json"), PRAXIS_OPERATOR_TOKEN_DIGEST: digest,
      PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(host, "exit");
  async function close() {
    if (!host.stdin.writableEnded) host.stdin.end();
    assert.deepEqual(await exited, [0, null]);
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
  return { root, database, settings, authority, start: (preload) => startHost(root, hosts, preload) };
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
