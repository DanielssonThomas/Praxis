import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";
import { WorkerBrowserBinaries } from "../../packages/shell/dist/worker-application/browser-binaries.js";
import { awaitWorkerReadiness } from "../../packages/shell/dist/worker-application/index.js";
import * as application from "../../packages/shell/dist/worker-application/index.js";
import { preparationFailure } from "../../packages/shell/dist/hermes-worktrees.js";
import { preparationFailureReason } from "@praxis/mcp";
import { PreparationDeadlineExceeded } from "../../packages/shell/dist/project-preparation/project.js";

test("the parent can expire while waiting for a verification receipt or listener", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const budget = cap => {
    if (now >= 10) throw new PreparationDeadlineExceeded();
    return Math.min(10 - now, cap);
  };
  await assert.rejects(application.awaitWorkerVerification({ async send(request) {
    if (request.command === "verify") return { state: "verifying" };
    now = 20;
    return { state: "verified" };
  } }, budget, () => {}), PreparationDeadlineExceeded);
  now = 0;
  await assert.rejects(awaitWorkerReadiness({ async send() {
    now = 20;
    return { state: "waiting" };
  } }, "http://127.0.0.1:8000", "/", budget, () => {}), PreparationDeadlineExceeded);
});

test("only a confirmed preparation deadline is reported without changing ownership or leaking raw detail", async () => {
  const { confirmedStartupTimeout } = await import("@praxis/mcp");
  const detail = new PreparationDeadlineExceeded().message;
  const application = { stage: "pre_assignment", status: "failed", detail, cleanup: "closed" };
  const ready = { status: "failed", phases: [{ id: "install", status: "completed", detail: "private step" }], application };
  const record = { dispatch: "unsubmitted", preparation: "interrupted", projectReadiness: ready };
  assert.match(preparationFailureReason(record), /not been submitted.*preparation reached its deadline.*install.*fresh checkout/i);
  assert.doesNotMatch(preparationFailureReason(record), /private|startup timed out/i);
  assert.equal(confirmedStartupTimeout(ready), false);
  assert.equal(preparationFailure(ready).code, "invalidated");
  assert.match(preparationFailure(ready).message, /preparation reached its deadline/i);
  assert.equal(preparationFailure({ status: "failed", detail }).code, "invalidated");
  application.cleanup = "unverified";
  assert.match(preparationFailureReason(record), /cleanup is unverified/i);
  assert.equal(preparationFailure(ready).code, undefined);
  application.cleanup = "closed";
  application.detail += " private";
  assert.doesNotMatch(preparationFailureReason(record), /deadline|private/i);
  assert.equal(preparationFailure(ready).code, undefined);
});

test("a tool interruption cannot imply a timeout without matching retained evidence", async () => {
  const detail = "The preparation tool timed out. Its process family is unverified. The checkout and temporary files were retained.";
  const ready = { status: "interrupted", detail, phases: [{ id: "install", status: "failed", detail }] };
  const record = { dispatch: "unsubmitted", preparation: "interrupted", projectReadiness: ready };
  assert.match(preparationFailureReason(record), /not been submitted.*install.*timed out.*unverified.*check.*fresh checkout/i);
  assert.equal(preparationFailure(ready).code, undefined);
  ready.phases[0].id = "browser";
  assert.match(preparationFailureReason(record), /browser.*timed out/i);
  ready.phases[0].detail += " private";
  assert.doesNotMatch(preparationFailureReason(record), /timed out|private/i);
  ready.detail = ready.phases[0].detail;
  assert.doesNotMatch(preparationFailureReason(record), /timed out|private/i);
  ready.detail = ready.phases[0].detail = detail;
  record.native = { runId: "7" };
  assert.equal(preparationFailureReason(record), undefined);
});

test("verification checks the parent budget before sending verify", async () => {
  const commands = [];
  const exhausted = new Error("parent exhausted");
  await assert.rejects(application.awaitWorkerVerification({ async send(request) {
    commands.push(request.command);
    return { state: "verifying" };
  } }, () => { throw exhausted; }, () => {}), error => error === exhausted);
  assert.deepEqual(commands, []);
});

test("verification rejects a receipt arriving after its own deadline", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const commands = [];
  await assert.rejects(application.awaitWorkerVerification({ async send(request) {
    commands.push(request.command);
    if (request.command === "verify") return { state: "verifying" };
    now = 101;
    return { state: "verified" };
  } }, () => 100, () => {}), { message: "The declared verification script ran out of time." });
  assert.deepEqual(commands, ["verify", "observe"]);
});

test("deadline cleanup releases browsers only with confirmed closure and preserves an unverified lease", async () => {
  for (const acknowledged of [true, false]) {
    const calls = [];
    const owner = { async close() { calls.push("close"); return acknowledged; } };
    const applications = {
      closureConfirmed(lease, closed) { calls.push(["confirm", lease, closed]); return closed; },
      settle(lease, closed) { calls.push(["settle", lease, closed]); return closed; },
    };
    const binaries = { async release() { calls.push("release"); } };
    assert.equal(await application.settleWorkerApplication(owner, applications, "lease", true, binaries), acknowledged);
    assert.deepEqual(calls, ["close", ["confirm", "lease", acknowledged],
      ...(acknowledged ? ["release"] : []), ["settle", "lease", acknowledged]]);
  }
});

test("verification preserves native failures and rejects a late launch acknowledgement", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  await assert.rejects(application.awaitWorkerVerification({ async send() {
    return { state: "failed", reason: "listener_changed" };
  } }, () => 100, () => {}), { message: "The application listener changed after its native owner was verified. Check which process restarted it." });
  await assert.rejects(application.awaitWorkerVerification({ async send() {
    now = 100;
    return { state: "verifying" };
  } }, () => 100, () => {}), { message: "The declared verification script ran out of time." });
});

test("startup diagnostics retain the timed-out phase only with confirmed cleanup and no dispatch", () => {
  for (const [detail, phase] of [
    ["Timed out waiting for the worker application's owned listener.", /listener/i],
    ["Timed out waiting for the owned worker application's HTTP readiness check.", /HTTP/i],
  ]) {
    const application = { stage: "pre_assignment", status: "failed", cleanup: "closed", detail };
    const projectReadiness = { status: "failed", application };
    const record = { dispatch: "unsubmitted", preparation: "interrupted", projectReadiness };
    assert.match(preparationFailure(projectReadiness).message, phase);
    assert.match(preparationFailureReason(record), phase);
    assert.equal(preparationFailureReason({ ...record, dispatch: "submitting" }), undefined);
    application.cleanup = "unverified";
    assert.match(preparationFailureReason(record), /cleanup is unverified/);
    assert.doesNotMatch(preparationFailure(projectReadiness).message, phase);
    application.cleanup = "closed";
    application.detail = detail + " private-suffix";
    assert.doesNotMatch(preparationFailureReason(record), /private-suffix|HTTP|listener/i);
  }
});

test("slow owned application startup can finish within the remaining preparation budget", async t => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const phases = [];
  const owner = { async send(request) {
    assert.deepEqual(request, { command: "observe" });
    if (!elapsed) {
      elapsed = 32_000;
      return { state: "waiting" };
    }
    return { state: "owned", pid: 123 };
  } };
  const probe = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "http://127.0.0.1:8080/health");
    assert.equal(options.redirect, "error");
    return { ok: true };
  });
  await awaitWorkerReadiness(owner, "http://127.0.0.1:8080", "/health", cap => cap,
    detail => phases.push(detail));
  assert.equal(probe.mock.callCount(), 1);
  assert.match(phases.join(" "), /waiting for.*listener/i);
});

test("readiness distinguishes a missing listener from an unready HTTP endpoint and bounds both", async t => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const probe = t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  for (const [state, expected, remaining] of [
    ["waiting", /listener/i, 4_000], ["owned", /HTTP/i, 4_000], ["waiting", /listener/i, 100_000],
  ]) {
    elapsed = 0;
    let checks = 0;
    const owner = { async send() {
      checks++;
      elapsed += 3_000;
      if (checks > 1) elapsed += 65_000;
      if (checks > 2) throw new Error("Unbounded readiness check");
      return { state, pid: 123 };
    } };
    await assert.rejects(awaitWorkerReadiness(owner, "http://127.0.0.1:8080", "/", cap => Math.min(remaining, cap),
      () => {}), expected);
    assert.equal(checks, 2);
  }
  assert.equal(probe.mock.callCount(), 1, "probe only the owned listener before the deadline");
});

test("launch, early build exit and HTTP exit remain distinct without revealing process output", async t => {
  t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  for (const [phase, detail] of [
    ["launch", "The declared worker application could not start."],
    ["build", "The application exited before opening a listener. Check its build and start script."],
    ["http", "The application exited during the HTTP readiness check."],
  ]) {
    let first = true;
    const owner = { async send() {
      if (phase === "http" && first) {
        first = false;
        return { state: "owned", pid: 123 };
      }
      return { state: "failed", reason: phase === "launch" ? "application_start_failed" : "application_stopped" };
    } };
    await assert.rejects(awaitWorkerReadiness(owner, "http://127.0.0.1:8080", "/", cap => cap, () => {}),
      { message: detail });
    const application = { stage: "pre_assignment", status: "failed", cleanup: "closed", detail };
    const projectReadiness = { status: "failed", application };
    const record = { dispatch: "unsubmitted", preparation: "interrupted", projectReadiness };
    assert.ok(preparationFailureReason(record).includes(detail));
    assert.ok(preparationFailure(projectReadiness).message.includes(detail));
    application.detail += " private content";
    assert.doesNotMatch(preparationFailureReason(record), /private content/);
    application.detail = detail;
    application.cleanup = "unverified";
    assert.ok(!preparationFailure(projectReadiness).message.includes(detail));
  }
});

test("ownership failures preserve the exact observation without exposing endpoints or retrying", async t => {
  const probe = t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  for (const [reason, match] of [
    ["listener_missing", /no longer listening.*startup|no longer present.*start/i],
    ["listener_outside_job", /outside.*job.*review/i],
    ["listener_conflict", /multiple|address.*conflict/i],
    ["listener_changed", /listener changed.*process/i],
    ["listener_unverified", /could not verify.*owner.*check/i],
    ["application_state_unverified", /could not confirm.*running/i],
    ["bind_conflict", /already in use/i],
  ]) {
    let calls = 0;
    const owner = { async send() { calls++; return { state: "failed", reason, diagnostic: "private-canary" }; } };
    let detail;
    await assert.rejects(awaitWorkerReadiness(owner, "http://127.0.0.1:8080", "/", n => n, () => {}), error => {
      detail = error.message;
      assert.match(detail, match);
      assert.doesNotMatch(detail, /private-canary|127\.0\.0\.1|8080|timed out/i);
      return true;
    });
    assert.equal(calls, 1);
    const application = { stage: "pre_assignment", status: "failed", cleanup: "closed", detail };
    const projectReadiness = { status: "failed", application };
    const record = { dispatch: "unsubmitted", preparation: "interrupted", projectReadiness };
    assert.ok(preparationFailureReason(record).includes(detail));
    assert.ok(preparationFailure(projectReadiness).message.includes(detail));
    application.detail += " private-canary";
    assert.doesNotMatch(preparationFailureReason(record), /private-canary/);
    application.detail = detail;
    application.cleanup = "unverified";
    assert.ok(!preparationFailure(projectReadiness).message.includes(detail));
  }
  assert.equal(probe.mock.callCount(), 0);
});

test("unknown owner diagnostics use the same safe fallback for inherited names", async () => {
  for (const reason of ["private-canary", "constructor", "__proto__"]) {
    const owner = { async send() { return { state: "failed", reason }; } };
    await assert.rejects(awaitWorkerReadiness(owner, "http://127.0.0.1:8080", "/", n => n, () => {}),
      { message: "The managed application owner could not verify the requested operation." });
  }
});

test("a failed native owner prevents readiness probes", async t => {
  const probe = t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  const owner = { async send() { return { state: "failed", reason: "listener_changed" }; } };
  await assert.rejects(awaitWorkerReadiness(owner, "http://127.0.0.1:8080", "/", cap => cap, () => {}),
    /listener changed/);
  assert.equal(probe.mock.callCount(), 0);
});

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
  await writeFile(join(target, "other.txt"), "unexplained addition");
  await assert.rejects(bins.check(), /unexplained entries/);
  await bins.release();
  assert.equal((await lstat(original)).nlink, 1);
  assert.equal(await readFile(join(target, "other.txt"), "utf8"), "unexplained addition");

  const other = join(root, "replacement");
  const replacement = new WorkerBrowserBinaries(source, other);
  await replacement.prepare();
  await unlink(join(other, "engine.exe"));
  await writeFile(join(other, "engine.exe"), "unexplained replacement");
  await assert.rejects(replacement.check(), /binary changed/);
  await replacement.release();
  assert.equal(await readFile(join(other, "engine.exe"), "utf8"), "unexplained replacement");
  assert.equal(await readFile(original, "utf8"), "qualified worker browser");
});

test("after staging is interrupted before native bind, another preparation can use the same qualified browser",
  { timeout: 15_000 }, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-browser-interruption-")));
    const source = join(root, "qualified");
    const previous = join(root, "previous");
    const target = join(root, "new");
    const database = join(root, "operations.sqlite");
    const workerId = "worker_" + "a".repeat(64);
    const store = new OperationalStore(database);
    t.after(async () => {
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 2 });
    });
    assert.ok(store.workerWorktrees.reserve({
      id: workerId, requestId: "event_short", taskId: "task_short", sessionId: "session_short",
      path: join(root, "checkout"), staged: { rootAnchor: "root", gitAnchor: "git" }, retention: "review",
    }));
    const revision = store.workerWorktrees.find(workerId).revision;
    const scope = { workerId, revision, sourceIdentity: "a".repeat(64), inputDigest: "receipt" };
    await mkdir(source);
    await writeFile(join(source, "engine.exe"), "qualified independent engine");
    const entry = join(root, "controller.mjs");
    await writeFile(entry, `
import { OperationalStore } from ${JSON.stringify(new URL("../../packages/state/dist/index.js", import.meta.url).href)};
import { WorkerBrowserBinaries } from ${JSON.stringify(new URL("../../packages/shell/dist/worker-application/browser-binaries.js", import.meta.url).href)};
const db = new OperationalStore(${JSON.stringify(database)});
if (!db.workerWorktrees.applications.reserve(${JSON.stringify({ ...scope, id: "interrupted" })}, 1)) throw Error("fixture admission");
await new WorkerBrowserBinaries(${JSON.stringify(source)}, ${JSON.stringify(previous)}).prepare();
process.send("prepared");
setInterval(() => {}, 1000);
`);
    const child = fork(entry, [], { windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(child, "exit");
    try {
      const [ready] = await Promise.race([once(child, "message"), exited]);
      assert.equal(ready, "prepared");
      assert.equal((await lstat(join(source, "engine.exe"))).nlink, 2);
      assert.equal(store.workerWorktrees.applications.reserve({ ...scope, id: "next" }, 1), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }

    const reopened = new OperationalStore(database);
    try {
      assert.ok(reopened.workerWorktrees.applications.reserve({ ...scope, id: "next" }, 1));
      const next = new WorkerBrowserBinaries(source, target);
      await next.prepare();
      await next.check();
      const [original, copied] = await Promise.all(["qualified", "new"].map((folder) =>
        lstat(join(root, folder, "engine.exe"), { bigint: true })));
      assert.notEqual(copied.ino, original.ino);
      assert.equal(copied.nlink, 1n);
      assert.equal(await readFile(join(target, "engine.exe"), "utf8"), "qualified independent engine");
      await next.release();
      assert.equal(await readFile(join(previous, "engine.exe"), "utf8"), "qualified independent engine");
      assert.equal((await lstat(join(source, "engine.exe"))).nlink, 2);
    } finally { reopened.close(); }
  });
