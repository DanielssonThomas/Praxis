import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { OperationalStore } from "@praxis/state";
import { chromium } from "playwright";
import { gitDirectoryAnchor, readGitLayout } from "../../packages/shell/dist/git-layout.js";
import { verifyWorkerApplication } from "../../packages/shell/dist/worker-application/index.js";
import { ApplicationOwner, installedOwner } from "../../packages/shell/dist/worker-application/helper.js";
import { prepareWorkerWorktree, workerApplicationSource, workerRootFor } from "../../packages/shell/dist/worker/worktree-git.js";

const execute = promisify(execFile);
const playwright = createRequire(import.meta.url).resolve("playwright");
const skip = process.platform !== "win32" || process.arch !== "x64" || process.env.PRAXIS_WORKER_APPLICATION_LIVE !== "1";
const positiveBudget = (cap) => cap;
const sleep = (ms) => delay(ms);

async function until(qualifies, description, timeout = 25_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await qualifies();
    if (value) return value;
    await sleep(100);
  } while (performance.now() < deadline);
  throw new Error(description);
}

function stillAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-owned-app-test-")));
  const workspace = join(root, "workspace");
  const repository = join(root, "repository");
  const browser = await realpath(process.env.PRAXIS_WORKER_APPLICATION_TEST_BROWSER ?? chromium.executablePath());
  await Promise.all([
    mkdir(repository),
    ...["worktrees", "state", "artifacts"].map((folder) => mkdir(join(workspace, "praxis", folder), { recursive: true })),
  ]);
  const store = new OperationalStore(join(root, "operations.sqlite"));
  const neighbour = createServer((_request, response) => response.end("unrelated"));
  await new Promise((resolve) => neighbour.listen(0, "127.0.0.1", resolve));
  const neighbourPort = neighbour.address().port;
  const neighbourUrl = "http://127.0.0.1:" + neighbourPort;
  t.after(async () => {
    await new Promise((resolve) => neighbour.close(resolve));
    store.close();
    if (process.env.PRAXIS_WORKER_APPLICATION_KEEP_EVIDENCE === "1") t.diagnostic(`Fixture evidence: ${root}`);
    else await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const git = async (...args) => (await execute("git", ["-C", repository, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", ...args], { windowsHide: true, timeout: 8_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-git-config") } })).stdout.trim();
  await git("init", "--initial-branch=trunk", "--quiet");
  const manifest = { name: "praxis-worker-application-fixture", version: "1.0.0", private: true,
    packageManager: "npm@11.19.1", scripts: { start: "node application.cjs", verify: "node verification.cjs" },
    praxisPreparation: { application: { start: "start", readyPath: "/" }, verify: "verify" } };
  await writeFile(join(repository, "package.json"), JSON.stringify(manifest));
  await writeFile(join(repository, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3, packages: { "": { name: manifest.name, version: manifest.version } },
  }));
  await writeFile(join(repository, ".npmrc"), "audit=false\nfund=false\n");
  await writeFile(join(repository, ".gitattributes"), "line-ending.txt text eol=lf\n");
  await writeFile(join(repository, "line-ending.txt"), "tracked text\n");
  await writeFile(join(repository, "application.cjs"), `
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const { readFileSync, writeFileSync } = require("node:fs");
const marker = readFileSync(join(__dirname, "marker.txt"), "utf8");
if (marker === "startup-fails") process.exit(4);
const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(join(process.env.PRAXIS_APP_DATA_DIR, "owners.json"), JSON.stringify({ app: process.pid, descendant: descendant.pid }));
let changes = 0;
require("node:http").createServer((request, response) => {
  if (request.url === "/download") {
    response.setHeader("Content-Disposition", 'attachment; filename="marker.txt"');
    response.end(marker);
  } else {
    if (request.method === "POST") changes++;
    response.end('<p id="marker">' + marker + '</p><a href="/download">Download</a>' +
      '<form method="post"><button>Change preview state</button></form><output>' + changes + '</output>');
  }
}).listen(Number(process.env.PORT), process.env.HOST);
`);
  await writeFile(join(repository, "verification.cjs"), `
const { chromium } = require(${JSON.stringify(playwright)});
const { join } = require("node:path");
const { writeFile, readFile } = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");
(async () => {
  const marker = await readFile(join(__dirname, "marker.txt"), "utf8");
  const url = process.env.PRAXIS_APPLICATION_URL;
  const context = await chromium.launchPersistentContext(process.env.PRAXIS_BROWSER_PROFILE, {
    executablePath: ${JSON.stringify(browser)}, headless: true, acceptDownloads: true,
  });
  try {
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(url);
    if (await page.locator("#marker").innerText() !== marker) throw new Error("wrong application");
    await context.addCookies([{ name: "worker", value: marker, url }]);
    if ((await context.cookies(url)).some((cookie) => cookie.name === "worker" && cookie.value !== marker)) {
      throw new Error("wrong browser state");
    }
    const downloading = page.waitForEvent("download");
    await page.getByRole("link", { name: "Download" }).click();
    const download = await downloading;
    await download.saveAs(join(process.env.PRAXIS_BROWSER_DOWNLOADS, "marker.txt"));
    await page.screenshot({ path: join(process.env.PRAXIS_BROWSER_REPORTS, "application.png") });
    await context.tracing.stop({ path: join(process.env.PRAXIS_BROWSER_TRACES, "trace.zip") });
    const report = { marker, url, profile: process.env.PRAXIS_BROWSER_PROFILE, browser: await page.evaluate(() => navigator.userAgent) };
    await writeFile(join(process.env.PRAXIS_VERIFICATION_ARTIFACTS, "runner.json"), JSON.stringify(report));
    for (let tries = 0; tries < 200; tries++) {
      if (await readFile(join(${JSON.stringify(root)}, "release-" + marker), "utf8").catch(() => "") === "release") return;
      await delay(100);
    }
    throw new Error("the controlled verifier did not receive release");
  } finally { await context.close(); }
})().catch(async (error) => {
  await writeFile(join(process.env.PRAXIS_VERIFICATION_ARTIFACTS, "fixture-error.txt"), String(error));
  process.exitCode = 1;
});
`);
  const setupWorker = async (suffix, marker) => {
    await writeFile(join(repository, "marker.txt"), marker);
    await git("add", "--all");
    await git("commit", "-m", "Worker application marker " + marker, "--quiet");
    const revision = await git("rev-parse", "HEAD");
    const layout = await readGitLayout(repository, ".git", [repository]);
    const ownedRoot = await workerRootFor(workspace);
    const id = "worker_" + suffix.repeat(64);
    const record = {
      schemaVersion: 1, id, taskId: "task_" + suffix, sessionId: "session_" + suffix,
      requestId: "event_" + suffix, scopeDigest: "fixture", assignee: "default",
      board: "fixture", path: join(ownedRoot.path, id), branch: "praxis/worker/" + id.slice(7),
      ownerPid: process.pid, preparation: "preparing", dispatch: "unsubmitted", retention: "active",
      source: { workspaceId: "workspace_app_test", repositoryId: "fixture-repository", checkoutId: "fixture-checkout",
        path: repository, workspaceRoot: workspace, worktreeRoot: ownedRoot.path, worktreeRootAnchor: ownedRoot.anchor,
        checkoutRootAnchor: layout.checkoutRootAnchor, checkoutAnchor: layout.checkoutAnchor,
        repositoryAnchor: layout.repositoryAnchor, base: "refs/heads/trunk", revision },
    };
    const lifecycle = store.workerWorktrees;
    assert.ok(lifecycle.reserve(record));
    const staged = await prepareWorkerWorktree(record);
    assert.ok(lifecycle.advance(lifecycle.find(id), { staged }));
    return { id, path: record.path, marker };
  };
  const invoke = async (worker, capacity, seen, stage = "pre_assignment") => {
    const lifecycle = store.workerWorktrees;
    const source = await workerApplicationSource(lifecycle.find(worker.id).record, stage);
    return verifyWorkerApplication({ lifecycle, workerId: worker.id, capacity, stage,
      sourceIdentity: source.fingerprint, progress: (receipt) => seen.push(receipt), authorize: async () => {}, budget: positiveBudget });
  };
  const directory = (receipt) => join(workspace, "praxis", "artifacts", ...receipt.artifactDirectory.split("/"));
  const release = (worker) => writeFile(join(root, "release-" + worker.marker), "release");
  return { root, store, setupWorker, invoke, directory, release, neighbourUrl, neighbourPort };
}

test("actual Windows app Jobs keep two live endpoints, Playwright profiles and descendant cleanup independent",
  { skip, timeout: 105_000 }, async (t) => {
    const fixtureApp = await fixture(t);
    const [first, second] = [await fixtureApp.setupWorker("a", "left"), await fixtureApp.setupWorker("b", "right")];
    const firstSteps = [], secondSteps = [];
    const firstJob = fixtureApp.invoke(first, 2, firstSteps);
    const secondJob = fixtureApp.invoke(second, 2, secondSteps);
    const jobs = [firstJob, secondJob];
    try {
      const receipts = await Promise.all([firstSteps, secondSteps].map((steps) => until(async () => {
        const stage = steps.find(({ status }) => status === "verifying");
        if (!stage) return;
        const folder = fixtureApp.directory(stage);
        const report = await readFile(join(folder, "runner.json"), "utf8").then(JSON.parse).catch(() => undefined);
        if (report) return { stage, folder, report };
      }, "The owned browser script did not finish its independent artifacts")));
      const [left, right] = receipts;
      assert.notEqual(left.stage.endpoint, right.stage.endpoint);
      assert.notEqual(left.report.profile, right.report.profile);
      assert.equal(left.report.url, left.stage.endpoint);
      assert.equal(right.report.url, right.stage.endpoint);
      assert.equal(left.report.marker, "left");
      assert.equal(right.report.marker, "right");
      for (const entry of receipts) {
        assert.match(entry.report.browser, /HeadlessChrome\/[0-9.]+/);
        assert.equal(await readFile(join(entry.folder, "downloads", "marker.txt"), "utf8"), entry.report.marker);
        assert.ok((await readFile(join(entry.folder, "traces", "trace.zip"))).length > 50);
        assert.ok((await readFile(join(entry.folder, "reports", "application.png"))).length > 50);
      }
      const leftOwner = JSON.parse(await readFile(join(left.folder, "app-data", "owners.json"), "utf8"));
      assert.ok(stillAlive(leftOwner.app) && stillAlive(leftOwner.descendant));
      await fixtureApp.release(first);
      const result = await firstJob;
      assert.equal(result.status, "passed", JSON.stringify(result));
      assert.equal(result.cleanup, "closed");
      assert.equal(stillAlive(leftOwner.app), false);
      assert.equal(stillAlive(leftOwner.descendant), false);
      await assert.rejects(fetch(left.stage.endpoint, { signal: AbortSignal.timeout(1000) }));
      assert.match(await (await fetch(right.stage.endpoint)).text(), /right/);
      assert.equal(await (await fetch(fixtureApp.neighbourUrl)).text(), "unrelated");
      await fixtureApp.release(second);
      assert.equal((await secondJob).status, "passed");
      console.log(JSON.stringify({ nativeOwners: 2, differentEndpoints: true, profiles: 2, traces: 2,
        downloads: 2, browser: left.report.browser, exactDescendantCleanup: true, siblingAndNeighbourSurvived: true }));
    } catch (error) {
      const diagnostic = await Promise.all([firstSteps, secondSteps].map(async (steps) => {
        const latest = steps.at(-1);
        const browser = latest?.artifactDirectory
          ? await readFile(join(fixtureApp.directory(latest), "fixture-error.txt"), "utf8").catch(() => undefined) : undefined;
        return { latest, browser };
      }));
      t.diagnostic(JSON.stringify(diagnostic));
      throw error;
    } finally {
      await Promise.allSettled([fixtureApp.release(first), fixtureApp.release(second)]);
      await Promise.allSettled(jobs);
    }
  });

test("a full Windows app slot waits and a closed native lease allows the next worker after restart",
  { skip, timeout: 105_000 }, async (t) => {
    const fixtureApp = await fixture(t);
    const first = await fixtureApp.setupWorker("d", "capacity-first");
    const second = await fixtureApp.setupWorker("e", "capacity-second");
    const firstSteps = [], secondSteps = [];
    const running = fixtureApp.invoke(first, 1, firstSteps);
    await until(() => firstSteps.find(({ status }) => status === "verifying"), "First worker did not take its slot");
    const waiting = fixtureApp.invoke(second, 1, secondSteps);
    try {
      await until(() => secondSteps.find(({ status }) => status === "waiting_capacity"), "Second worker did not report contention");
      assert.equal(secondSteps.some(({ status }) => status === "starting"), false);
      await fixtureApp.release(first);
      assert.equal((await running).cleanup, "closed");
      await until(() => secondSteps.find(({ status }) => status === "verifying"), "Verification capacity did not recover");
      await fixtureApp.release(second);
      assert.equal((await waiting).status, "passed");
      const reopened = new OperationalStore(join(fixtureApp.root, "operations.sqlite"));
      try { assert.equal(reopened.workerWorktrees.applications.preventsCleanup(second.id), false); }
      finally { reopened.close(); }
    } finally {
      await Promise.allSettled([fixtureApp.release(first), fixtureApp.release(second)]);
      await Promise.allSettled([running, waiting]);
    }
  });

test("a missing listener and a listener outside the Job are distinct after Windows ownership",
  { skip, timeout: 25_000 }, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-owner-loss-")));
    t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }));
    const manager = join(root, "fixture.cjs");
    await writeFile(manager, `
const { writeFileSync } = require("node:fs");
const server = require("node:http").createServer((_request, reply) => {
  reply.setHeader("Connection", "close");
  reply.end("owned");
  server.close(() => writeFileSync("released", ""));
});
server.listen(Number(process.env.PORT), "127.0.0.1");
setInterval(() => {}, 1_000);
`);
    for (const replace of [false, true]) {
      const neighbour = createServer((_request, response) => response.end("unrelated"));
      const bind = async port => {
        neighbour.listen(port, "127.0.0.1");
        await once(neighbour, "listening");
      };
      await bind(0);
      const port = neighbour.address().port;
      await new Promise(resolve => neighbour.close(resolve));
      const owner = new ApplicationOwner(await installedOwner(), root, {
        SystemRoot: process.env.SystemRoot, PORT: String(port), HOST: "127.0.0.1",
      });
      const path = join(root, "closed-" + replace + ".json");
      const nonce = "1b138bc8-2bad-4b57-a705-56c56f126d35";
      const url = "http://127.0.0.1:" + port;
      try {
        assert.deepEqual(await owner.send({ command: "register", closure: { path, nonce } }), { state: "registered" });
        assert.deepEqual(await owner.send({ command: "start", execution: {
          checkout: root, node: process.execPath, manager, startScript: "start", verifyScript: "verify", port,
        } }), { state: "started" });
        await until(async () => (await owner.send({ command: "observe" })).state === "owned", "Missing first listener", 5_000);
        assert.equal(await (await fetch(url)).text(), "owned");
        const released = join(root, "released");
        await until(() => readFile(released).then(() => true, () => false), "Listener never closed", 5_000);
        await rm(released);
        if (replace) await bind(port);
        const reason = replace ? "listener_outside_job" : "listener_missing";
        assert.deepEqual(await owner.send({ command: "observe" }), { state: "failed", reason });
      } finally {
        try {
          assert.equal(await owner.close(), true);
          assert.equal(JSON.parse(await readFile(path, "utf8")).nonce, nonce);
          if (neighbour.listening) assert.equal(await (await fetch(url)).text(), "unrelated");
        } finally {
          if (neighbour.listening) await new Promise(resolve => neighbour.close(resolve));
        }
      }
    }
  });

test("an existing IPv6 listener prevents an ambiguous Windows worker launch",
  { skip, timeout: 15_000 }, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-owner-v6-")));
    t.after(() => rm(root, { force: true, recursive: true }));
    const manager = join(root, "fixture.cjs");
    await writeFile(manager, "process.exit(0);\n");
    const neighbour = createServer((_request, response) => response.end("unrelated"));
    neighbour.listen({ port: 0, host: "::1", ipv6Only: true });
    await once(neighbour, "listening");
    t.after(() => new Promise(resolve => neighbour.close(resolve)));
    const port = neighbour.address().port;
    const owner = new ApplicationOwner(await installedOwner(), root, {
      SystemRoot: process.env.SystemRoot, PORT: String(port), HOST: "127.0.0.1",
    });
    const path = join(root, "closed.json");
    const nonce = "1b138bc8-2bad-4b57-a705-56c56f126d35";
    try {
      assert.deepEqual(await owner.send({ command: "register", closure: { path, nonce } }), { state: "registered" });
      const reply = await owner.send({ command: "start", execution: {
        checkout: root, node: process.execPath, manager, startScript: "start", verifyScript: "verify", port,
      } });
      assert.deepEqual(reply, { state: "failed", reason: "bind_conflict" });
    } finally { assert.equal(await owner.close(), true); }
    assert.equal(JSON.parse(await readFile(path, "utf8")).nonce, nonce);
    assert.equal(await (await fetch("http://[::1]:" + port)).text(), "unrelated");
  });

test("an owned startup failure and a foreign port leave the unrelated listener alone",
  { skip, timeout: 45_000 }, async (t) => {
    const fixtureApp = await fixture(t);
    const worker = await fixtureApp.setupWorker("f", "startup-fails");
    const failed = await fixtureApp.invoke(worker, 1, []);
    assert.equal(failed.status, "failed", JSON.stringify(failed));
    assert.equal(failed.cleanup, "closed");
    assert.equal(failed.detail, "The application exited before opening a listener. Check its build and start script.");
    const helper = new ApplicationOwner(await installedOwner(), worker.path, {
      SystemRoot: process.env.SystemRoot, PORT: String(fixtureApp.neighbourPort), HOST: "127.0.0.1",
    });
    try {
      const embedded = join(process.execPath, "..", "node_modules", "npm", "bin", "npm-cli.js");
      const path = join(fixtureApp.root, "foreign-closed.json");
      const nonce = "1b138bc8-2bad-4b57-a705-56c56f126d35";
      assert.deepEqual(await helper.send({ command: "register", closure: { path, nonce } }), { state: "registered" });
      const reply = await helper.send({ command: "start", execution: {
        checkout: worker.path, node: process.execPath, manager: embedded, startScript: "start", verifyScript: "verify",
        port: fixtureApp.neighbourPort,
      } });
      assert.deepEqual(reply, { state: "failed", reason: "bind_conflict" });
    } finally { assert.equal(await helper.close(), true); }
    assert.ok(await readFile(join(fixtureApp.root, "foreign-closed.json"), "utf8"));
    assert.equal(await (await fetch(fixtureApp.neighbourUrl)).text(), "unrelated");
  });

test("post-work verification covers materialized bytes and runs against the staged changed worker source",
  { skip, timeout: 45_000 }, async (t) => {
    const fixtureApp = await fixture(t);
    const worker = await fixtureApp.setupWorker("c", "source-coverage");
    const { record } = fixtureApp.store.workerWorktrees.find(worker.id);
    const first = await workerApplicationSource(record, "post_work");
    await writeFile(join(worker.path, "line-ending.txt"), "tracked text\r\n");
    assert.notEqual((await workerApplicationSource(record, "post_work")).fingerprint, first.fingerprint);
    await writeFile(join(worker.path, "created-by-worker.cjs"), "module.exports = 'new source';\n");
    await assert.rejects(workerApplicationSource(record, "post_work"), /stage or commit/i);
    await assert.rejects(workerApplicationSource(record, "pre_assignment"), /stage or commit/i);
    await writeFile(join(worker.path, "marker.txt"), "changed-worker-source");
    await execute("git", ["-C", worker.path, "add", "--", "created-by-worker.cjs", "marker.txt"],
      { windowsHide: true, timeout: 8_000 });
    const second = await workerApplicationSource(record, "post_work");
    assert.notEqual(second.fingerprint, first.fingerprint);
    assert.equal((await fixtureApp.invoke(worker, 1, [], "post_work")).status, "unavailable");
    const lifecycle = fixtureApp.store.workerWorktrees;
    assert.ok(lifecycle.advance(lifecycle.find(worker.id), {
      dispatch: "settled", retention: "modified",
      native: { status: "done", taskId: "controlled-post-task", runId: "controlled-post-run", outcome: "completed" },
    }));
    await fixtureApp.release({ marker: "changed-worker-source" });
    const verified = await fixtureApp.invoke(worker, 1, [], "post_work");
    assert.equal(verified.status, "passed", JSON.stringify(verified));
    assert.equal(verified.stage, "post_work");
    assert.equal(verified.sourceIdentity, second.fingerprint);
    assert.equal(await readFile(join(fixtureApp.directory(verified), "downloads", "marker.txt"), "utf8"), "changed-worker-source");
  });

test("the verified worker application supports fresh interactive use and closes across controller restart",
  { skip, timeout: 100_000 }, async (t) => {
    const app = await fixture(t);
    const worker = await app.setupWorker("e", "verified-interactive-source");
    const original = app.store.workerWorktrees;
    assert.ok(original.advance(original.find(worker.id), {
      dispatch: "settled", retention: "review", native: { status: "done", taskId: "t_aabb1234", runId: "22", outcome: "completed" },
    }));
    await app.release(worker);
    const checked = await app.invoke(worker, 1, [], "post_work");
    assert.equal(checked.status, "passed", JSON.stringify(checked));
    assert.equal(checked.cleanup, "closed");
    await assert.rejects(fetch(checked.endpoint, { signal: AbortSignal.timeout(1000) }));
    const browser = await chromium.launch({ executablePath: process.env.PRAXIS_WORKER_APPLICATION_TEST_BROWSER });
    t.after(() => browser.close());
    const open = async (lifecycle) => {
      const source = await workerApplicationSource(lifecycle.find(worker.id).record, "post_work");
      assert.equal(source.fingerprint, checked.sourceIdentity);
      const ready = Promise.withResolvers();
      const close = new AbortController();
      const started = verifyWorkerApplication({ lifecycle, workerId: worker.id, capacity: 1, stage: "post_work",
        sourceIdentity: checked.sourceIdentity, progress: () => {}, authorize: async () => {}, budget: positiveBudget,
        preview: { signal: close.signal, ready: ready.resolve },
      });
      try {
        const endpoint = await Promise.race([ready.promise, started.then(result => { throw new Error(JSON.stringify(result)); })]);
        const page = await browser.newPage();
        try {
          await page.goto(endpoint);
          assert.equal(await page.locator("#marker").textContent(), worker.marker);
          assert.equal(await page.locator("output").textContent(), "0");
          await page.getByRole("button", { name: "Change preview state" }).click();
          assert.equal(await page.locator("output").textContent(), "1");
        } finally { await page.close(); }
        return endpoint;
      } finally {
        close.abort();
        const closed = await started;
        assert.equal(closed.cleanup, "closed", JSON.stringify(closed));
        assert.equal(lifecycle.applications.preventsCleanup(worker.id), false);
      }
    };
    const first = await open(original);
    await assert.rejects(fetch(first, { signal: AbortSignal.timeout(1000) }));
    const reopened = new OperationalStore(join(app.root, "operations.sqlite"));
    try {
      const second = await open(reopened.workerWorktrees);
      await assert.rejects(fetch(second, { signal: AbortSignal.timeout(1000) }));
    } finally { reopened.close(); }
    assert.notEqual(checked.endpoint, first);
    assert.equal(await (await fetch(app.neighbourUrl)).text(), "unrelated");
    t.diagnostic(JSON.stringify({ sameVerifiedSource: checked.sourceIdentity, interactiveClicks: 2,
      durableReaderReopened: true, exactLeaseClosedBothTimes: true }));
  });

test("interrupting the actual controller before Start releases the registered native guardian after restart",
  { skip, timeout: 20_000 }, async (t) => {
    const fixtureApp = await fixture(t);
    const worker = await fixtureApp.setupWorker("1", "lost-before-start");
    const lifecycle = fixtureApp.store.workerWorktrees;
    const current = lifecycle.find(worker.id);
    const source = await workerApplicationSource(current.record, "pre_assignment");
    const id = "pre-start-recovery";
    const path = join(fixtureApp.root, "pre-start-closed.json");
    const nonce = "1b138bc8-2bad-4b57-a705-56c56f126d35";
    const database = join(fixtureApp.root, "operations.sqlite");
    const entry = join(fixtureApp.root, "controller.mjs");
    const closure = { path, nonce, anchor: await gitDirectoryAnchor(fixtureApp.root) };
    const lease = { id, workerId: worker.id, revision: current.revision, sourceIdentity: source.fingerprint, inputDigest: "test" };
    await writeFile(entry, `
import { OperationalStore } from ${JSON.stringify(new URL("../../packages/state/dist/index.js", import.meta.url).href)};
import { ApplicationOwner } from ${JSON.stringify(new URL("../../packages/shell/dist/worker-application/helper.js", import.meta.url).href)};
const database = new OperationalStore(${JSON.stringify(database)});
const leases = database.workerWorktrees.applications;
if (!leases.reserve(${JSON.stringify(lease)}, 1)) throw new Error("Failed to reserve the app fixture");
const owner = new ApplicationOwner(${JSON.stringify(await installedOwner())}, ${JSON.stringify(worker.path)}, {
  SystemRoot: process.env.SystemRoot,
});
const response = await owner.send({ command: "register", closure: ${JSON.stringify({ path, nonce })} });
if (response.state !== "registered" || !leases.bind(${JSON.stringify(id)}, owner.pid, ${JSON.stringify(closure)})) {
  throw new Error("Native owner exited without registering its closure identity");
}
process.send({ guardianPid: owner.pid });
`);
    const controller = fork(entry, [], { windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(controller, "exit");
    let guardianPid;
    try {
      const [reply] = await Promise.race([
        once(controller, "message"),
        exited.then(() => { throw new Error("Native owner exited without registering its closure identity"); }),
      ]);
      guardianPid = reply.guardianPid;
      assert.ok(stillAlive(guardianPid));
      assert.equal(lifecycle.applications.preventsCleanup(worker.id), true);
    } finally {
      if (controller.exitCode === null && controller.signalCode === null) controller.kill();
      await exited;
    }
    const reopened = new OperationalStore(database);
    try {
      await until(() => !reopened.workerWorktrees.applications.preventsCleanup(worker.id),
        "A restarted host could not recover its exact native closure", 5_000);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { pid: guardianPid, nonce });
      assert.ok(reopened.workerWorktrees.applications.reserve({ ...lease, id: "next" }, 1));
      await until(() => !stillAlive(guardianPid), "The test-owned guardian did not exit", 3_000);
    } finally { reopened.close(); }
  });

test("the native launcher normalizes benign Windows path spelling before admission",
  { skip, timeout: 20_000 }, async (t) => {
    const original = process.env.PRAXIS_WORKER_APPLICATION_HELPER;
    const canonical = await installedOwner();
    assert.ok(canonical);
    try {
      const spelling = win32.toNamespacedPath(canonical[0].toLowerCase() + canonical.slice(1));
      assert.notEqual(spelling, canonical);
      process.env.PRAXIS_WORKER_APPLICATION_HELPER = spelling;
      assert.equal(await installedOwner(), canonical);
      const example = await fixture(t);
      const worker = await example.setupWorker("2", "startup-fails");
      const result = await example.invoke(worker, 1, []);
      assert.equal(result.cleanup, "closed");
      assert.equal(result.detail, "The application exited before opening a listener. Check its build and start script.");
    } finally {
      process.env.PRAXIS_WORKER_APPLICATION_HELPER = original;
    }
  });
