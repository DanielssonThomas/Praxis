import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import filesystem from "node:fs/promises";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { OperationalStore } from "@praxis/state";
import { withDownloadStore } from "../packages/shell/dist/project-preparation/cache.js";
import { prepareProject } from "../packages/shell/dist/project-preparation/index.js";
import { planNpmCleanup } from "../packages/shell/dist/project-preparation/npm-cleanup.js";
import { captureNpmInventory } from "../packages/shell/dist/project-preparation/npm-inventory.js";
import { inspectProject } from "../packages/shell/dist/project-preparation/project.js";
import { findManager, npmArgumentParser, preparationEnvironment, runTool } from "../packages/shell/dist/project-preparation/tools.js";

const execute = promisify(execFile);
const dependency = "praxis-cache-fixture";
const version = "1.0.0";
const revision = "1".repeat(40);
const tarballPath = `/${dependency}/-/${dependency}-${version}.tgz`;
const pnpmConfig = "nodeLinker: isolated\npackageImportMethod: copy\nenableGlobalVirtualStore: false\n"
  + "sideEffectsCache: false\nallowBuilds:\n  praxis-cache-fixture: true\nmanagePackageManagerVersions: false\nupdateNotifier: false\n";

test("preparation accepts a headless-only Chromium declaration and rejects it without Chromium", async (t) => {
  const { base, workspace } = await disposable(t);
  const checkout = join(base, "checkout");
  await mkdir(checkout);
  await writeFile(join(checkout, "package-lock.json"), "{}");
  const manifest = join(checkout, "package.json");
  const writeBrowsers = (browsers) => writeFile(manifest, JSON.stringify({
    packageManager: "npm@11.19.1", praxisPreparation: { browsers, headlessChromium: true },
  }));
  await writeBrowsers(["chromium"]);
  assert.equal((await inspectProject(checkout, workspace)).parsed.praxisPreparation.headlessChromium, true);
  await writeBrowsers(["firefox"]);
  await assert.rejects(inspectProject(checkout, workspace), /invalid preparation/);
});

async function disposable(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "praxis-preparation-test-")));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = join(base, "Workspace");
  const cache = join(workspace, "praxis", "cache");
  await mkdir(cache, { recursive: true });
  return { base, workspace, cache };
}

test("preparation fixtures pack once but own their lock, registry and download count", { timeout: 35_000 }, async t => {
  const fixtures = await Promise.all([fixture(t, "npm"), fixture(t, "npm")]);
  const [first, second] = fixtures;
  assert.notEqual(first.workspace, second.workspace);
  assert.notEqual(first.cache, second.cache);
  const archives = await Promise.all(fixtures.map(async ({ base }) => {
    const file = join(base, "package", `${dependency}-${version}.tgz`);
    return lstat(file).then(item => item.isFile(), error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
  }));
  assert.ok(archives.filter(Boolean).length <= 1, "Only one fixture should have to pack the dependency");
  const urls = fixtures.map(({ lock, npmrc }) => {
    const { resolved, integrity } = JSON.parse(lock).packages["node_modules/" + dependency];
    assert.equal(resolved, new URL(tarballPath, npmrc.split("\n")[0].slice("registry=".length)).href);
    assert.equal(new URL(resolved).hostname, "127.0.0.1");
    return { resolved, integrity };
  });
  assert.notEqual(urls[0].resolved, urls[1].resolved);
  assert.deepEqual(fixtures.map(item => item.count()), [0, 0]);
  for (const [index, { resolved, integrity }] of urls.entries()) {
    const response = await fetch(resolved, { signal: t.signal });
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(integrity, "sha512-" + createHash("sha512").update(bytes).digest("base64"));
    assert.deepEqual(fixtures.map(item => item.count()), [1, index]);
  }
  assert.equal(urls[0].integrity, urls[1].integrity);
});

const manifest = { name: dependency, version, scripts: { install: "node lifecycle.cjs" } };
let packed;

async function packDependency(packageRoot, workspace, options) {
  await mkdir(packageRoot);
  await writeFile(join(packageRoot, "package.json"), JSON.stringify(manifest));
  await writeFile(join(packageRoot, "lifecycle.cjs"), 'require("node:fs").writeFileSync("ready.txt", "fixture lifecycle");\n');
  const npm = await findManager("npm", packageRoot, workspace);
  assert.ok(npm, "Use the pinned Node distribution with bundled npm");
  await execute(process.execPath, [npm, "pack", "--ignore-scripts"], options);
  return readFile(join(packageRoot, `${dependency}-${version}.tgz`));
}

async function fixture(t, tool) {
  const { base, workspace, cache } = await disposable(t);
  const packageRoot = join(base, "package");
  const profile = join(base, "profile");
  await mkdir(profile);
  const options = { cwd: packageRoot, env: preparationEnvironment(packageRoot, workspace, profile), windowsHide: true, timeout: 15_000 };
  // Only the identical tarball bytes outlive the first fixture. Keep each
  // registry, generated lockfile, download count and install independent.
  packed ??= packDependency(packageRoot, workspace, options).catch(error => {
    packed = undefined;
    throw error;
  });
  const artifact = await packed;
  let origin;
  let downloads = 0;
  const registry = createServer((request, response) => {
    const pathname = new URL(request.url, origin).pathname;
    if (request.method === "GET" && pathname === tarballPath) {
      downloads++;
      response.setHeader("content-type", "application/octet-stream");
      response.end(artifact);
    } else if (request.method === "GET" && pathname === "/" + dependency) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        name: dependency, "dist-tags": { latest: version }, time: { [version]: "2020-01-01T00:00:00Z" },
        versions: { [version]: { ...manifest, dist: { tarball: origin + tarballPath,
          integrity: "sha512-" + createHash("sha512").update(artifact).digest("base64") } } },
      }));
    } else { response.statusCode = 404; response.end(); }
  });
  await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${registry.address().port}`;
  t.after(() => new Promise((resolve) => registry.close(resolve)));
  const lockName = tool === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
  const projectManifest = {
    name: "praxis-cache-project", version, private: true, packageManager: tool === "npm" ? "npm@11.19.1" : "pnpm@11.25.0",
    dependencies: { [dependency]: version }, allowScripts: { [dependency]: true },
    scripts: { "verify:project": "node verify.cjs" }, praxisPreparation: { verify: "verify:project" },
  };
  const contents = JSON.stringify(projectManifest);
  const npmrc = `registry=${origin}/\naudit=false\nfund=false\n`;
  let lock;
  async function checkout(name, localConfig = npmrc, overrideManifest = contents) {
    const folder = join(workspace, name);
    await mkdir(folder);
    await writeFile(join(folder, "package.json"), overrideManifest);
    await writeFile(join(folder, ".npmrc"), localConfig);
    await writeFile(join(folder, "verify.cjs"), 'require("node:fs").writeFileSync("verified.txt", "app verified");\n');
    if (tool === "pnpm") await writeFile(join(folder, "pnpm-workspace.yaml"), pnpmConfig);
    if (lock) await writeFile(join(folder, lockName), lock);
    return folder;
  }
  const seed = await checkout("seed");
  const cli = await findManager(tool, seed, workspace);
  assert.ok(cli, "Use the exact qualified package manager for this fixture");
  const args = tool === "npm" ? ["install", "--package-lock-only", "--ignore-scripts"]
    : ["install", "--lockfile-only", "--store-dir", join(base, "seed-store")];
  await execute(process.execPath, [cli, ...args], { ...options, cwd: seed });
  lock = await readFile(join(seed, lockName));
  downloads = 0;
  return { base, workspace, cache, checkout, count: () => downloads, npmrc, lockName, lock, projectManifest };
}

test("Windows gives a fresh npm tree its own compression choice and preserves existing folders", {
  skip: process.platform !== "win32", timeout: 60_000,
}, async t => {
  const { workspace, checkout } = await fixture(t, "npm");
  const bin = join(process.env.SystemRoot, "System32");
  async function compressed(folder) {
    const { stdout } = await execute(join(bin, "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NonInteractive", "-NoProfile", "-Command",
      "(Get-Item -LiteralPath $env:PAX_TEST_FOLDER).Attributes.HasFlag([IO.FileAttributes]::Compressed)",
    ], { windowsHide: true, env: { ...process.env, PAX_TEST_FOLDER: folder } });
    return stdout.trim() === "True";
  }
  const fresh = await checkout("compressed");
  await execute(join(bin, "compact.exe"), ["/C", "/Q", fresh], { windowsHide: true });
  if (!await compressed(fresh)) return t.skip("No NTFS compression support in this temporary directory.");
  const prepare = path => prepareProject({ checkout: path, workspace, mode: "compatible_downloads", revision },
    async () => {}, () => {});
  assert.equal((await prepare(fresh)).status, "prepared");
  assert.equal(await compressed(fresh), true);
  assert.equal(await compressed(join(fresh, "node_modules")), false);
  assert.equal(await compressed(join(fresh, "node_modules", dependency)), false);
  const existing = await checkout("already-present");
  const root = join(existing, "node_modules");
  await mkdir(root);
  await execute(join(bin, "compact.exe"), ["/C", "/Q", root], { windowsHide: true });
  assert.equal((await prepare(existing)).status, "prepared");
  assert.equal(await compressed(root), true);
});

test("a new source revision reuses only locked npm archives and still runs its own frozen install", { timeout: 40_000 }, async t => {
  const { workspace, checkout, count, cache, lock, lockName, npmrc } = await fixture(t, "npm");
  const prep = async (path, rev, prior) => prepareProject({
    checkout: path, workspace, mode: "compatible_downloads", revision: rev,
    previousNpmRevisions: () => prior,
  }, async () => {}, () => {});
  const first = await checkout("first");
  const second = await checkout("second");
  assert.equal((await prep(first, revision, [])).status, "prepared");
  const root = join(cache, "project-preparation-v1");
  const original = (await readdir(root)).find(name => name.startsWith("complete-"));
  await writeFile(join(root, original, "downloads", "private-data"), "cannot cross revisions");
  const another = "2".repeat(40);
  const fresh = await prep(second, another, [revision]);
  assert.equal(fresh.status, "prepared", fresh.detail);
  assert.equal(count(), 1, "do not fetch an identical locked archive for another source commit");
  assert.match(fresh.phases.find(p => p.id === "downloads").detail, /1 .*archive/);
  const published = (await readdir(root)).filter(name => name.startsWith("complete-") && name !== original);
  assert.equal(published.length, 1, "a different source has an independent complete store");
  await assert.rejects(lstat(join(root, published[0], "downloads", "private-data")), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(second, lockName)), lock);
  const firstFile = join(first, "node_modules", dependency, "ready.txt");
  const nextFile = join(second, "node_modules", dependency, "ready.txt");
  assert.equal(await readFile(nextFile, "utf8"), "fixture lifecycle");
  assert.notEqual((await stat(firstFile, { bigint: true })).ino, (await stat(nextFile, { bigint: true })).ino);
  const otherLock = await checkout("changed-lock");
  await writeFile(join(otherLock, lockName), Buffer.concat([lock, Buffer.from("\n")]));
  assert.equal((await prep(otherLock, "3".repeat(40), [revision])).status, "prepared");
  assert.equal(count(), 2, "a changed lock has independent downloads");
  const config = await checkout("changed-settings", npmrc + "ignore-scripts=true\n");
  assert.equal((await prep(config, "4".repeat(40), [revision])).status, "prepared");
  assert.equal(count(), 3, "different npm settings cannot seed a cache");
  await assert.rejects(lstat(join(config, "node_modules", dependency, "ready.txt")), { code: "ENOENT" });
});

test("prior npm seeds require a prepared worker on the same approved checkout", async () => {
  const { priorNpmRevisions } = await import("../packages/shell/dist/project-preparation/npm-downloads.js");
  const source = { workspaceId: "workspace_1", repositoryId: "repository_1", checkoutId: "checkout_1",
    repositoryAnchor: "repo", checkoutAnchor: "checkout", checkoutRootAnchor: "root", revision };
  const entry = (change = {}, other = {}) => ({
    source: { ...source, revision: "a".repeat(40), ...change }, preparation: "ready",
    projectReadiness: { status: "prepared", manager: "npm" }, ...other,
  });
  const denied = ["workspaceId", "checkoutId", "repositoryId", "repositoryAnchor", "checkoutAnchor", "checkoutRootAnchor"]
    .map(field => entry({ [field]: "changed" }));
  denied.push(entry({ revision }), entry({}, { preparation: "interrupted" }), entry({}, { projectReadiness: { status: "failed" } }),
    entry({}, { projectReadiness: { manager: "pnpm", status: "prepared" } }));
  assert.deepEqual(priorNpmRevisions(source, denied), []);
  assert.deepEqual(priorNpmRevisions(source, [entry(), entry(), entry({ revision: "b".repeat(40) })]),
    ["b".repeat(40), "a".repeat(40)]);
});

test("corrupt or redirected npm content from another commit cannot seed the private install", async t => {
  const { seedNpmDownloads } = await import("../packages/shell/dist/project-preparation/npm-downloads.js");
  const { base, cache } = await disposable(t);
  const bytes = Buffer.from("locked contents");
  const hash = createHash("sha512").update(bytes).digest();
  const hex = hash.toString("hex");
  const key = "a".repeat(64);
  const lock = JSON.stringify({ packages: { "node_modules/example": {
    resolved: "https://registry.npmjs.org/example/-/example.tgz", integrity: "sha512-" + hash.toString("base64"),
  } } });
  const dir = join("_cacache", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4));
  const filename = hex.slice(4);
  await withDownloadStore(cache, key, async downloads => {
    await mkdir(join(downloads, dir), { recursive: true });
    await writeFile(join(downloads, dir, filename), "incorrect contents");
  });
  const target = join(base, "private");
  await mkdir(target);
  const seed = () => seedNpmDownloads(cache, target, lock, [key], 4000);
  assert.equal(await seed(), 0);
  const root = join(cache, "project-preparation-v1");
  const name = (await readdir(root)).find(entry => entry.startsWith("complete-"));
  const parent = join(root, name, "downloads", dir);
  await filesystem.rename(parent, join(base, "incorrect"));
  const elsewhere = join(base, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, filename), bytes);
  await symlink(elsewhere, parent, "junction");
  assert.equal(await seed(), 0);
  assert.deepEqual(await readdir(target), []);
  assert.deepEqual(await readFile(join(elsewhere, filename)), bytes);
});

test("npm archive reuse checks authorization again before installation", { timeout: 25_000 }, async t => {
  const { workspace, checkout, count } = await fixture(t, "npm");
  const first = await checkout("first");
  const second = await checkout("second");
  const mode = "compatible_downloads";
  const fresh = await prepareProject({ checkout: first, workspace, mode, revision }, async () => {}, () => {});
  assert.equal(fresh.status, "prepared");
  let checks = 0;
  await assert.rejects(prepareProject({
    checkout: second, workspace, mode, revision: "5".repeat(40), previousNpmRevisions: () => [revision],
  }, async () => {
    if (++checks > 1) throw Error("approval changed");
  }, () => {}), /approval changed/);
  assert.equal(checks, 2);
  assert.equal(count(), 1);
  await assert.rejects(lstat(join(second, "node_modules")), { code: "ENOENT" });
});

test("a slow install can use the remaining parent budget instead of stopping at 95 seconds", { timeout: 25_000 }, async t => {
  const { workspace, checkout } = await fixture(t, "npm");
  const path = await checkout("slow-worker");
  const deadline = AbortSignal.timeout.bind(AbortSignal);
  let installing = false;
  const limits = [];
  t.mock.method(AbortSignal, "timeout", ms => {
    if (installing) limits.push(ms);
    return deadline(ms);
  });
  const result = await prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads" },
    async () => {}, state => { installing = state.phases.some(p => p.id === "install" && p.status === "running"); });
  assert.equal(result.status, "prepared");
  assert.ok(limits.some(ms => ms > 95_000 && ms <= 220_000), "The installation uses the remaining preparation time.");
});

test("an expired installation never completes preparation or publishes its cache", { timeout: 25_000 }, async t => {
  const { workspace, checkout, cache } = await fixture(t, "npm");
  const path = await checkout("expired-worker");
  const now = performance.now.bind(performance);
  let expired = false;
  t.mock.method(performance, "now", () => now() + (expired ? 221_000 : 0));
  const result = await prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads" },
    async () => {}, state => { if (state.phases.some(p => p.id === "install" && p.status === "completed")) expired = true; });
  assert.equal(result.status, "failed");
  assert.equal(result.detail, "The project preparation reached its deadline.");
  const entries = await readdir(join(cache, "project-preparation-v1"), { recursive: true });
  assert.equal(entries.some(item => item.endsWith("receipt.json")), false);
});

test("tool budget expiration retains unverified scratch and identifies the interrupted phase", { timeout: 25_000 }, async t => {
  const { workspace, checkout, cache } = await fixture(t, "npm");
  const path = await checkout("stopped-worker");
  const deadline = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", () => deadline(1));
  const result = await prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads" },
    async () => {}, () => {});
  assert.equal(result.status, "interrupted");
  assert.match(result.detail, /timed out.*process family.*unverified/i);
  assert.ok(result.phases.some(p => p.id === "install" && p.status === "failed"));
  assert.ok((await readdir(cache)).some(name => name.startsWith("prepare-env-")));
  const entries = await readdir(join(cache, "project-preparation-v1"), { recursive: true });
  assert.ok(entries.some(item => item.endsWith("interrupted.json")));
  assert.equal(entries.some(item => item.endsWith("receipt.json")), false);
});

test("an exhausted preparation budget is typed, bounded and cleans preparation scratch", { timeout: 25_000 }, async t => {
  const { workspace, cache, checkout, projectManifest } = await fixture(t, "npm");
  const manifest = { ...projectManifest, scripts: { ...projectManifest.scripts, start: "node start.cjs" },
    praxisPreparation: { ...projectManifest.praxisPreparation, application: { start: "start" } } };
  const path = await checkout("deadline-worker", undefined, JSON.stringify(manifest));
  let exhausted = false;
  const actualNow = performance.now.bind(performance);
  t.mock.method(performance, "now", () => exhausted ? actualNow() + 221_000 : actualNow());
  let caught;
  const result = await prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads",
    runApplication: async (_check, budget) => {
      try { budget(60_000); } catch (error) { caught = error; throw error; }
    },
  }, async () => {}, state => {
    if (state.phases.some(phase => phase.id === "browser" && phase.status === "skipped")) exhausted = true;
  });
  assert.equal(caught?.constructor.name, "PreparationDeadlineExceeded");
  assert.equal(result.status, "failed");
  assert.equal(result.detail, "The project preparation reached its deadline.");
  assert.ok(!(await readdir(cache)).some(name => name.startsWith("prepare-env-")));
});

test("successful approved npm preparation can retain the private inventory of its new dependency root", { timeout: 25_000 }, async (t) => {
  const { workspace, checkout, lockName, lock } = await fixture(t, "npm");
  const path = await checkout("owned-npm-worker");
  const owned = [];
  const result = await prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads",
    recordNpmInstall: (manifest) => owned.push(manifest),
  }, async () => {}, () => {});
  assert.equal(result.status, "prepared");
  assert.equal(owned.length, 1, "the successful host-created install must have a private receipt");
  assert.equal(owned[0].version, 1);
  assert.ok(owned[0].logicalBytes > 0);
  assert.ok(owned[0].entries.some(({ path, kind }) => path === `${dependency}/ready.txt` && kind === "file"));
  assert.doesNotMatch(JSON.stringify(owned[0]), /fixture lifecycle|[A-Za-z]:\\\\/);
  assert.deepEqual(await readFile(join(path, lockName)), lock);
  assert.equal(result.npmInstall, undefined, "private filesystem identifiers must not enter the readiness response");
});

test("npm cleanup requires the exact recorded install and only resumes a known deletion intent", async (t) => {
  const { base } = await disposable(t);
  const checkout = join(base, "owned-worker");
  const install = join(checkout, "node_modules");
  const packageDir = join(install, "dependency");
  await mkdir(packageDir, { recursive: true });
  const first = join(packageDir, "first.js"), second = join(packageDir, "second.js");
  await writeFile(first, "a".repeat(32_768));
  await writeFile(second, "b".repeat(65_536));
  const protectedFile = join(checkout, "keep.txt");
  await writeFile(protectedFile, "Unrelated checkout content");
  const inventory = await captureNpmInventory(checkout, {}, 5_000);
  assert.equal(inventory.logicalBytes, 98_304);
  const unexpected = join(packageDir, "unverified.js");
  await writeFile(unexpected, "unknown");
  await assert.rejects(planNpmCleanup(checkout, {}, inventory, "ready"), /changed/);
  await assert.rejects(planNpmCleanup(checkout, {}, inventory, "deleting"), /changed/);
  await unlink(unexpected);

  const hardlink = join(checkout, "shared-hardlink");
  await link(second, hardlink);
  await assert.rejects(planNpmCleanup(checkout, {}, inventory, "deleting"), /shared/);
  assert.equal(await readFile(hardlink, "utf8"), "b".repeat(65_536));
  await unlink(hardlink);
  // Sharing changed the physical file metadata. Establish a new fixture for the separately verified retry behavior.
  const independent = await captureNpmInventory(checkout, {}, 5_000);
  const planned = await planNpmCleanup(checkout, {}, independent, "ready");
  await assert.rejects(planned.apply(async () => { throw new Error("Run is active"); }), /active/);
  assert.equal((await lstat(first)).size, 32_768);
  await unlink(first);
  await assert.rejects(planNpmCleanup(checkout, {}, independent, "ready"), /changed/);
  const interrupted = await planNpmCleanup(checkout, {}, independent, "deleting");
  const evidence = await interrupted.apply(async () => {});
  assert.equal(evidence.removedLogicalBytes, 65_536);
  assert.equal(await readFile(protectedFile, "utf8"), "Unrelated checkout content");
  const done = await planNpmCleanup(checkout, {}, independent, "deleting");
  assert.equal((await done.apply(async () => {})).removedLogicalBytes, 0);
});

test("worker npm cleanup intent survives store restart and stays fenced to the archived run and physical checkout", async (t) => {
  const { base } = await disposable(t);
  const path = join(base, "operation.sqlite");
  const record = { schemaVersion: 1, id: "owned-worker", requestId: "event_owned_npm", taskId: "task_owned_npm",
    sessionId: "session_owned_npm", path: join(base, "checkout"), preparation: "preparing", dispatch: "unsubmitted",
    staged: { rootAnchor: "own-root", gitAnchor: "own-git" }, retention: "active" };
  const inventory = { version: 1, rootIdentity: "private-install", logicalBytes: 16,
    entries: [{ path: "test.js", kind: "file", identity: "own-file", logicalBytes: 16 }] };
  const run = "run_own_worker";
  const store = new OperationalStore(path);
  try {
    const workers = store.workerWorktrees;
    assert.equal(workers.reserve(record), true);
    assert.equal(workers.npmInstalls.record(record.id, 0, inventory), false);
    const stored = workers.find(record.id);
    assert.equal(workers.npmInstalls.record(record.id, stored.revision, inventory), true);
    assert.equal(workers.npmInstalls.claim(record.id, stored.revision, run), false, "preparation is active");
    const change = { preparation: "ready", dispatch: "settled", retention: "removing",
      native: { taskId: "t_aabb1234", status: "archived", outcome: "completed", runId: run },
      result: { status: "complete", runId: run } };
    const settled = workers.advance(stored, change);
    assert.equal(workers.npmInstalls.claim(record.id, settled.revision, "other-run"), false);
    const replaced = workers.advance(settled, { staged: { rootAnchor: "changed-root", gitAnchor: "own-git" } });
    assert.equal(workers.npmInstalls.claim(record.id, replaced.revision, run), false);
    const restored = workers.advance(replaced, { staged: record.staged });
    assert.equal(workers.npmInstalls.claim(record.id, restored.revision, run), true);
  } finally { store.close(); }
  const restarted = new OperationalStore(path);
  try {
    const workers = restarted.workerWorktrees;
    const pending = workers.npmInstalls.read(record.id);
    assert.equal(pending.phase, "deleting");
    assert.equal(pending.runId, run);
    assert.deepEqual(pending.inventory, inventory);
    const stored = workers.find(record.id);
    const outcome = { removedLogicalBytes: 16, volume: "fixture" };
    assert.equal(workers.npmInstalls.finish(record.id, stored.revision, "other-run", outcome), false);
    assert.equal(workers.npmInstalls.finish(record.id, stored.revision, run, outcome), true);
    assert.equal(workers.npmInstalls.read(record.id), undefined);
    assert.equal(workers.npmInstalls.claim(record.id, stored.revision, run), false);
  } finally { restarted.close(); }
});

test("npm cleanup removes an exact approved workspace link without touching its target", async (t) => {
  const { base } = await disposable(t);
  const checkout = join(base, "linked-worker");
  const install = join(checkout, "node_modules");
  const linked = join(install, "local-package");
  const source = join(checkout, "packages", "local-package");
  const outside = join(base, "operator-data");
  await Promise.all([mkdir(install, { recursive: true }), mkdir(source, { recursive: true }), mkdir(outside)]);
  const sourceFile = join(source, "keep.txt"), outsideFile = join(outside, "keep.txt");
  await writeFile(sourceFile, "Tracked package");
  await writeFile(outsideFile, "Private operator data");
  await writeFile(join(install, "owned.txt"), "Exact dependency file");
  const type = process.platform === "win32" ? "junction" : "dir";
  const lock = { packages: { "node_modules/local-package": { link: true, resolved: "packages/local-package" } } };
  await symlink(outside, linked, type);
  await assert.rejects(captureNpmInventory(checkout, lock, 5_000), /unapproved link/);
  await unlink(linked);
  await symlink(source, linked, type);
  const inventory = await captureNpmInventory(checkout, lock, 5_000);
  assert.ok(inventory.entries.some(({ path, kind }) => path === "local-package" && kind === "link"));
  const plan = await planNpmCleanup(checkout, lock, inventory, "ready");
  await plan.apply(async () => {});
  assert.equal(await readFile(sourceFile, "utf8"), "Tracked package");
  assert.equal(await readFile(outsideFile, "utf8"), "Private operator data");
  await assert.rejects(lstat(install), { code: "ENOENT" });
});

for (const tool of ["npm", "pnpm"]) {
  test(tool + " reuses a verified download across independently writable frozen installs",
    { timeout: 35_000, skip: tool === "pnpm" && process.env.PRAXIS_PROJECT_PNPM_LIVE !== "1" }, async (t) => {
      const { workspace, checkout, count, npmrc, lockName, lock } = await fixture(t, tool);
      const [first, second] = await Promise.all([checkout("worker-a"), checkout("worker-b")]);
      const prepare = (path) => prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads" }, async () => {}, () => {});
      const results = await Promise.all([prepare(first), prepare(second)]);
      assert.deepEqual(results.map(({ status }) => status), ["prepared", "prepared"], JSON.stringify(results));
      assert.deepEqual(results.map(({ cache }) => cache).sort(), ["cold", "warm"]);
      assert.equal(count(), 1, "The second install reused the archive from the complete store");
      for (const result of results) {
        const verification = result.phases.find(({ id }) => id === "verification");
        assert.equal(verification.status, "waiting");
        assert.match(verification.detail, /verify:project.*application endpoint/);
      }
      const installed = [];
      for (const path of [first, second]) {
        await assert.rejects(readFile(join(path, "verified.txt")), { code: "ENOENT" });
        assert.deepEqual(await readFile(join(path, lockName)), lock);
        const own = await realpath(join(path, "node_modules", dependency));
        assert.ok(own.startsWith(join(path, "node_modules")), "Package derives from an independently writable worker tree");
        assert.equal(await readFile(join(own, "ready.txt"), "utf8"), "fixture lifecycle");
        installed.push(join(own, "lifecycle.cjs"));
      }
      assert.notEqual((await stat(installed[0], { bigint: true })).ino, (await stat(installed[1], { bigint: true })).ino);
      const untouched = await readFile(installed[1]);
      await writeFile(installed[0], "// one worker edit");
      assert.deepEqual(await readFile(installed[1]), untouched);
      if (tool === "npm") {
        const changed = await checkout("different-config", npmrc + "ignore-scripts=true\n");
        const result = await prepare(changed);
        assert.equal(result.cache, "cold");
        assert.equal(count(), 2);
        assert.deepEqual(await readFile(join(changed, lockName)), lock);
        await assert.rejects(readFile(join(changed, "node_modules", dependency, "ready.txt")), { code: "ENOENT" });
      }
    });
}

test("wrong runtime or operating system prevents all project tools from running", { timeout: 16_000 }, async (t) => {
  const { workspace, checkout, count, npmrc, projectManifest } = await fixture(t, "npm");
  const wrongRuntime = await checkout("wrong-runtime");
  await writeFile(join(wrongRuntime, ".node-version"), "99.0.0\n");
  const wrongOperatingSystem = await checkout("wrong-platform", npmrc, JSON.stringify({
    ...projectManifest, os: [process.platform === "win32" ? "linux" : "win32"],
  }));
  for (const path of [wrongRuntime, wrongOperatingSystem]) {
    const receipt = await prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads" },
      async () => assert.fail("incompatible prerequisites cannot authorize execution"), () => {});
    assert.equal(receipt.status, "unavailable");
    assert.match(receipt.detail, /different Node runtime, operating system or architecture/);
  }
  assert.equal(count(), 0);
});

test("an incompatible package manager engine or libc requirement stays on demand", { timeout: 16_000 }, async (t) => {
  const { workspace, checkout, count, npmrc, projectManifest } = await fixture(t, "npm");
  const wrongEngine = await checkout("wrong-engine", npmrc, JSON.stringify({
    ...projectManifest, engines: { npm: ">=99.0.0" },
  }));
  const wrongLibc = await checkout("wrong-libc", npmrc, JSON.stringify({ ...projectManifest, libc: ["musl"] }));
  for (const path of [wrongEngine, wrongLibc]) {
    const receipt = await prepareProject({ checkout: path, workspace, revision, mode: "compatible_downloads" },
      async () => assert.fail("incompatible prerequisites cannot authorize execution"), () => {});
    assert.equal(receipt.status, "unavailable");
  }
  assert.equal(count(), 0);
});

test("local lock entries require canonical paths inside each worker checkout", async (t) => {
  const { base, workspace } = await disposable(t);
  const { qualifiesLocalDependencies } = await import("../packages/shell/dist/project-preparation/local-dependencies.js");
  const checkout = join(workspace, "worker");
  const outside = join(base, "external");
  await Promise.all([mkdir(outside), mkdir(join(checkout, "packages", "own"), { recursive: true })]);
  const npm = npmArgumentParser(await findManager("npm", checkout, workspace));
  await writeFile(join(checkout, "packages", "signed.tgz"), "local fixture");
  const link = (resolved) => ({ lockfileVersion: 3, packages: { "": {}, "node_modules/pkg": { link: true, resolved } } });
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, link("packages/own"), npm), true);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, link("../../external"), npm), false);
  const redirect = join(checkout, "redirect");
  await symlink(outside, redirect, process.platform === "win32" ? "junction" : "dir");
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, link("redirect"), npm), false);
  const pnpmLock = (importer, specifier, version) => ({ importers: {
    [importer]: { dependencies: { fixture: { specifier, version } } },
  } });
  assert.equal(await qualifiesLocalDependencies(checkout, "pnpm", {}, pnpmLock(".", "file:packages/signed.tgz", "file:packages/signed.tgz")), true);
  assert.equal(await qualifiesLocalDependencies(checkout, "pnpm", {}, pnpmLock(".", "link:../../external", "link:../../external")), false);
});

test("legacy, malformed and escaping npm package lock locations cannot qualify", async (t) => {
  const { base, workspace } = await disposable(t);
  const checkout = join(workspace, "own");
  await mkdir(checkout);
  const npm = npmArgumentParser(await findManager("npm", checkout, workspace));
  const { qualifiesLocalDependencies } = await import("../packages/shell/dist/project-preparation/local-dependencies.js");
  const legacy = { lockfileVersion: 1, dependencies: { external: { version: "file:../../external" } } };
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, legacy, npm), false);
  for (const packages of [undefined, [], { "packages/example": {} }, { "": {}, "../../external": {} },
    { "": {}, [join(base, "outside")]: {} }, { "": {}, "packages/../external": {} }, { "": {}, "node_modules/pkg": "invalid" }]) {
    assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, { lockfileVersion: 3, packages }, npm), false);
  }
  const packages = { "": {}, "packages/example": {}, "node_modules/pkg/node_modules/nested": {} };
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, { lockfileVersion: 2, packages }, npm), true);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, { lockfileVersion: 3, packages }, npm), true);
});

test("npm bare directory and archive specifications are checked as local paths", async (t) => {
  const { base, workspace } = await disposable(t);
  const checkout = join(workspace, "owned");
  const outside = join(base, "redirected target");
  await Promise.all([mkdir(outside), mkdir(join(checkout, "packages", "nested", "owned"), { recursive: true })]);
  const npm = npmArgumentParser(await findManager("npm", checkout, workspace));
  const { qualifiesLocalDependencies } = await import("../packages/shell/dist/project-preparation/local-dependencies.js");
  await symlink(outside, join(checkout, "packages", "nested", "redirect"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(checkout, "local.tgz"), "fixture");
  const lock = { lockfileVersion: 3, packages: { "": {} } };
  const manifest = (source) => ({ dependencies: { fixture: source } });
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", manifest("packages/nested/redirect"), lock, npm), false);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", manifest("packages/nested/owned"), lock, npm), true);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", manifest("missing.tgz"), lock, npm), false);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", manifest("local.tgz"), lock, npm), true);
});

test("npm qualifications preserve literal lock links and the pinned parser's file fetch path", async (t) => {
  const { base, workspace } = await disposable(t);
  const checkout = join(workspace, "owned");
  const outside = join(base, "outside-local-target");
  const packages = join(checkout, "packages");
  await Promise.all([mkdir(outside), mkdir(packages, { recursive: true })]);
  const npm = npmArgumentParser(await findManager("npm", checkout, workspace));
  const { qualifiesLocalDependencies } = await import("../packages/shell/dist/project-preparation/local-dependencies.js");
  const link = (resolved) => ({ lockfileVersion: 3, packages: { "": {}, "node_modules/pkg": { link: true, resolved } } });
  const lock = { lockfileVersion: 3, packages: { "": {} } };
  const manifest = (fixture) => ({ dependencies: { fixture } });
  const junction = process.platform === "win32" ? "junction" : "dir";
  await mkdir(join(packages, "target folder"));
  await mkdir(join(packages, "owned%20"));
  await symlink(outside, join(packages, "target%20folder"), junction);
  await symlink(outside, join(packages, "url-target%23fragment.tgz"), junction);
  await writeFile(join(packages, "url-target#fragment.tgz"), "fixture tarball path");
  await writeFile(join(packages, "owned%23.tgz"), "fixture literal archive");
  const explicit = "file:packages/url-target%23fragment.tgz";
  assert.equal(await realpath(npm(explicit, checkout).fetchSpec), outside);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, link("packages/target%20folder"), npm), false);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", {}, link("packages/owned%20"), npm), true);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", manifest(explicit), lock, npm), false);
  assert.equal(await qualifiesLocalDependencies(checkout, "npm", manifest("file:packages/owned%23.tgz"), lock, npm), true);
  const pnpm = { importers: { ".": { dependencies: {
    fixture: { specifier: "file:packages/owned%23.tgz", version: "file:packages/owned%23.tgz" },
  } } } };
  assert.equal(await qualifiesLocalDependencies(checkout, "pnpm", {}, pnpm), false);
});

test("an interrupted or replaced cache entry never seeds a later install", { timeout: 16_000 }, async (t) => {
  const { cache } = await disposable(t);
  const key = "c".repeat(64);
  const modulePath = new URL("../packages/shell/dist/project-preparation/cache.js", import.meta.url).href;
  const script = `import { withDownloadStore } from ${JSON.stringify(modulePath)};
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    await withDownloadStore(process.argv[1], process.argv[2], async (downloads) => {
      await writeFile(join(downloads, "partial"), "unpublished");
      process.exit(42);
    });`;
  await assert.rejects(execute(process.execPath, ["--input-type=module", "-e", script, cache, key], { timeout: 7_000 }), { code: 42 });
  const create = (expected) => withDownloadStore(cache, key, async (downloads, _run, mode) => {
    assert.equal(mode, expected);
    await assert.rejects(readFile(join(downloads, "partial")), { code: "ENOENT" });
    await writeFile(join(downloads, "verified-data"), "complete");
  });
  await create("cold");
  const cachePath = join(cache, "project-preparation-v1");
  const database = new DatabaseSync(join(cachePath, "entries.sqlite"));
  const row = database.prepare("SELECT complete FROM download_entry WHERE key=?").get(key);
  database.close();
  await writeFile(join(cachePath, "complete-" + row.complete, "receipt.json"), "unsafe or partial");
  await create("cold");
  await withDownloadStore(cache, key, async (downloads, _run, mode) => {
    assert.equal(mode, "warm");
    assert.equal(await readFile(join(downloads, "verified-data"), "utf8"), "complete");
  });
});

test("a redirected package manager registration is preserved and refused", async (t) => {
  const { base, cache } = await disposable(t);
  const external = join(base, "outside the cache");
  await mkdir(external);
  await writeFile(join(external, "ownership"), "Keep this directory");
  const registration = join(cache, "projects");
  await symlink(external, registration, process.platform === "win32" ? "junction" : "dir");
  const { removeManagedRegistration } = await import("../packages/shell/dist/project-preparation/cache.js");
  await assert.rejects(removeManagedRegistration(cache, "projects"));
  assert.equal((await lstat(registration)).isSymbolicLink(), true);
  assert.equal(await readFile(join(external, "ownership"), "utf8"), "Keep this directory");
});

test("a timed-out cache tool retains its private staging and never publishes it", { timeout: 15_000 }, async (t) => {
  const { base, cache } = await disposable(t);
  const key = "d".repeat(64);
  await assert.rejects(withDownloadStore(cache, key, async (downloads) => {
    await writeFile(join(downloads, "partial"), "retain for ownership verification");
    return runTool("-e", ["setInterval(() => {}, 1000)"], base, {}, 150);
  }), error => error.constructor.name === "PreparationToolTimeout" && /process family/i.test(error.message));
  const ownership = join(cache, "project-preparation-v1");
  const staged = (await readdir(ownership)).find((name) => name.startsWith("private-"));
  assert.ok(staged);
  assert.equal(JSON.parse(await readFile(join(ownership, staged, "interrupted.json"), "utf8")).key, key);
  await assert.rejects(readFile(join(ownership, staged, "receipt.json")), { code: "ENOENT" });
  await withDownloadStore(cache, key, async (downloads, _run, mode) => {
    assert.equal(mode, "cold");
    await assert.rejects(readFile(join(downloads, "partial")), { code: "ENOENT" });
  });
});

test("preparation distinguishes a full disk from a generic tool failure", async (t) => {
  const { base, workspace } = await disposable(t);
  const environment = preparationEnvironment(base, workspace, base);
  const run = (message) => runTool("-e", [`console.error(${JSON.stringify(message)}); process.exitCode = 1;`],
    base, environment, 10_000);
  await assert.rejects(run("npm error code ENOSPC\nnpm error write failed"), { code: "ENOSPC" });
  await assert.rejects(run('pnpm: {"code":"ERR_PNPM_ENOSPC"}'), { code: "ENOSPC" });
  assert.deepEqual(await run("A generic installation failure"), { ok: false, stdout: "" });
});

test("preparation preserves the checkout and reports storage recovery when scratch allocation is full", async (t) => {
  const { workspace, cache, checkout } = await fixture(t, "npm");
  const worker = await checkout("disk-full-worker");
  const scratchPrefix = join(cache, "prepare-env-");
  const makeTemp = filesystem.mkdtemp;
  t.mock.method(filesystem, "mkdtemp", async (prefix, ...args) => {
    if (prefix === scratchPrefix) throw Object.assign(new Error("internal storage detail"), { code: "ENOSPC" });
    return makeTemp(prefix, ...args);
  });
  syncBuiltinESMExports();
  try {
    const receipt = await prepareProject({ checkout: worker, workspace, revision, mode: "compatible_downloads" },
      async () => assert.fail("disk exhaustion cannot reach package installation"), () => {});
    assert.equal(receipt.status, "failed");
    assert.match(receipt.detail, /Free space on the workspace volume before retrying/);
    assert.doesNotMatch(receipt.detail, /internal storage detail/);
    assert.ok((await stat(worker)).isDirectory());
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
