import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";
import { WorkerBrowserBinaries } from "../packages/shell/dist/worker-application/browser-binaries.js";

test("worker app capacity and Git removal use the same durable ownership fence", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "praxis-app-lease-"));
  const database = join(temporary, "operations.sqlite");
  const firstHost = new OperationalStore(database);
  const secondHost = new OperationalStore(database);
  t.after(async () => {
    firstHost.close();
    secondHost.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const first = firstHost.workerWorktrees;
  const second = secondHost.workerWorktrees;
  for (const suffix of ["a", "b", "c"]) {
    assert.ok(first.reserve({ id: "worker_" + suffix.repeat(64), requestId: "event_" + suffix,
      taskId: "task_" + suffix, sessionId: "session_" + suffix, path: join(temporary, suffix),
      staged: { rootAnchor: "physical-root", gitAnchor: "physical-git" }, retention: "review" }));
  }
  const request = (suffix, lease, entries) => {
    const workerId = "worker_" + suffix.repeat(64);
    return { id: lease, workerId, revision: entries.find(workerId).revision,
      sourceIdentity: "3".repeat(64), inputDigest: "4".repeat(64) };
  };
  const runA = request("a", "run-a", first);
  const runB = request("b", "run-b", second);
  assert.equal(first.applications.reserve(runA, 1), true);
  assert.equal(second.applications.reserve(runB, 1), false);
  assert.equal(first.applications.claimPort("run-a", 39_812), true);
  assert.equal(first.applications.bind("run-a", process.pid, {
    path: join(temporary, "unconfirmed.json"), nonce: "test-lease", anchor: "unconfirmed-directory",
  }), true);
  assert.equal(second.applications.owns("run-a", runA.workerId, process.pid), true);
  assert.equal(second.advance(second.find(runA.workerId), { retention: "removing" }), undefined);
  first.applications.settle("run-a", false);
  assert.equal(second.applications.reserve(runB, 1), false, "an unverified native owner holds capacity");
  assert.equal(second.applications.preventsCleanup(runA.workerId), true);

  const runC = request("c", "run-c", second);
  assert.ok(second.advance(second.find(runC.workerId), { retention: "removing" }));
  assert.equal(first.applications.reserve(request("c", "run-d", first), 3), false);
  assert.equal(second.applications.reserve(runB, 2), true);
  assert.equal(second.applications.claimPort("run-b", 39_812), false);
  assert.equal(second.applications.claimPort("run-b", 39_813), true);
  second.applications.settle("run-b", true);
  assert.ok(first.advance(first.find(runB.workerId), { retention: "removing" }));
});

test("a departed native guardian cannot free its lease without exact closure proof", async (t) => {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "praxis-departed-guardian-")));
  const store = new OperationalStore(join(temporary, "ops.sqlite"));
  t.after(async () => {
    store.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const operations = store.workerWorktrees;
  const workerId = "worker_" + "d".repeat(64);
  assert.ok(operations.reserve({ id: workerId, requestId: "event_app_guardian", taskId: "task_app_guardian",
    sessionId: "session_app_guardian", path: join(temporary, "checkout"),
    staged: { rootAnchor: "worker-directory", gitAnchor: "worker-git" }, retention: "review" }));
  assert.ok(operations.applications.reserve({ id: "lease-d", workerId,
    revision: operations.find(workerId).revision, sourceIdentity: "9".repeat(64), inputDigest: "x" }, 1));
  const child = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  const exited = once(child, "exit");
  const pid = child.pid;
  const info = await lstat(temporary, { bigint: true });
  const anchor = createHash("sha256").update([info.dev, info.ino, info.birthtimeNs].join("/")).digest("hex");
  const path = join(temporary, "closed.json");
  const nonce = "9d8e1052-0f3b-4387-86eb-e612891c610c";
  assert.ok(operations.applications.bind("lease-d", pid, { path, nonce, anchor }));
  await exited;
  operations.applications.settle("lease-d", false);
  assert.equal(operations.applications.preventsCleanup(workerId), true);
  await writeFile(path, JSON.stringify({ pid, nonce: "a different owner" }));
  assert.equal(operations.applications.preventsCleanup(workerId), true);
  await writeFile(path, JSON.stringify({ pid, nonce }));
  assert.equal(operations.applications.preventsCleanup(workerId), false);
});

test("short browser staging uses only independent worker binaries and preserves unexplained files", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-short-browser-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "qualified");
  const target = join(root, "short");
  const original = join(source, "engine.exe");
  const staged = join(target, "engine.exe");
  await mkdir(source);
  await writeFile(original, "qualified worker browser");
  const bins = new WorkerBrowserBinaries(source, target);
  await bins.prepare();
  await bins.check();
  assert.equal((await lstat(staged, { bigint: true })).ino, (await lstat(original, { bigint: true })).ino);
  assert.equal((await lstat(original)).nlink, 2);
  const duplicate = new WorkerBrowserBinaries(source, join(root, "other"));
  await assert.rejects(duplicate.prepare(), /shared or redirected files/);
  await duplicate.release();
  await bins.release();
  assert.equal((await lstat(original)).nlink, 1);
  await assert.rejects(lstat(target), { code: "ENOENT" });

  const replacement = new WorkerBrowserBinaries(source, target);
  await replacement.prepare();
  await unlink(staged);
  await writeFile(staged, "unexplained replacement");
  await assert.rejects(replacement.check(), /binary changed/);
  await replacement.release();
  assert.equal(await readFile(staged, "utf8"), "unexplained replacement");
  assert.equal(await readFile(original, "utf8"), "qualified worker browser");
});
