import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// Keep the public application lifecycle intact. Substitute only the external
// owner, source facts and project declaration for this isolated test process.
const entry = pathToFileURL(resolve("packages/shell/dist/worker-application/index.js"));
const project = await import(new URL("../project-preparation/project.js", entry));
export const PreparationDeadlineExceeded = project.PreparationDeadlineExceeded;
const commands = [];
const observations = [];
export const installedOwner = async () => process.execPath;
export const workerApplicationGitState = async () => {};
export const workerApplicationSource = async () => ({ fingerprint: "a".repeat(64) });
export const inspectProject = async () => ({ application: { start: "start", readyPath: "/" },
  tool: "npm", manager: "npm", verify: "check", browsers: [], inputs: {} });
export const qualifyProject = async input => input;
export const projectInputsUnchanged = async () => true;
export class ApplicationOwner {
  pid = process.pid;
  async send({ command }) {
    commands.push(command);
    if (command === "observe" && observations.length) return observations.shift();
    return { state: { register: "registered", start: "started", observe: "owned", verify: "verifying" }[command] };
  }
  async close() { commands.push("close"); return true; }
}

test("the public worker lifecycle never sends verify after preparation time runs out", async t => {
  const dependencies = ["./helper.js", "../worker/worktree-git.js", "../project-preparation/project.js"];
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === entry.href && dependencies.includes(specifier)) return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hook.deregister());
  const { verifyWorkerApplication } = await import(entry);
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-budget-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  for (const name of ["artifacts", "state", "checkout"]) await mkdir(join(root, "praxis", name), { recursive: true });
  const workerId = "worker_" + "b".repeat(64);
  const record = { id: workerId, path: join(root, "praxis", "checkout"), source: { workspaceRoot: root },
    staged: { rootAnchor: "root", gitAnchor: "git" }, scopeDigest: "c".repeat(64) };
  const lifecycle = { find: () => ({ record, revision: 1 }), applications: {
    reserve: () => true, bind: () => true, claimPort: () => true, owns: () => true,
    closureConfirmed: (_lease, closed) => closed, settle: (_lease, closed) => closed,
  } };
  let timeLeft = true;
  t.mock.method(globalThis, "fetch", async () => { timeLeft = false; return { ok: true }; });
  const receipt = await verifyWorkerApplication({ lifecycle, workerId, capacity: 1, stage: "pre_assignment",
    authorize: async () => {}, progress: () => {}, budget: cap => {
      if (!timeLeft) throw new (PreparationDeadlineExceeded ?? Error)("The project preparation reached its deadline.");
      return cap;
    } });
  assert.deepEqual(commands, ["register", "start", "observe", "close"]);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.cleanup, "closed");
  assert.equal(receipt.detail, "The project preparation reached its deadline.");

  commands.length = 0;
  timeLeft = true;
  Object.assign(record, { dispatch: "settled", native: { taskId: "t_example", runId: "44", status: "done" } });
  const controller = new AbortController();
  const preview = await verifyWorkerApplication({ lifecycle, workerId, capacity: 1, stage: "post_work",
    authorize: async () => {}, progress: () => {}, budget: cap => {
      if (!timeLeft) throw new PreparationDeadlineExceeded();
      return cap;
    }, preview: { signal: controller.signal, ready: () => { commands.push("published"); controller.abort(); } } });
  assert.deepEqual(commands, ["register", "start", "observe", "close"], "an expired preview must not publish the endpoint");
  assert.equal(preview.status, "failed");
  assert.equal(preview.cleanup, "closed");

  const owned = { state: "owned", pid: process.pid };
  const failed = reason => ({ state: "failed", reason });
  const current = { lifecycle, workerId, capacity: 1, stage: "post_work",
    authorize: async () => {}, progress: () => {}, budget: cap => cap };
  await t.test("the final observation keeps the actual native failure in the receipt", async () => {
    observations.push(owned, { state: "verified" }, failed("listener_missing"));
    const final = await verifyWorkerApplication(current);
    assert.equal(final.status, "failed");
    assert.equal(final.cleanup, "closed");
    assert.match(final.detail, /no longer listening/);
  });
  await t.test("a preview cannot publish when ownership changed after the readiness probe", async () => {
    observations.length = 0;
    observations.push(owned, failed("listener_outside_job"));
    let published = false;
    const stop = new AbortController();
    const refused = await verifyWorkerApplication({ ...current, preview: {
      signal: stop.signal, ready: () => { published = true; stop.abort(); },
    } });
    assert.equal(refused.cleanup, "closed");
    assert.equal(published, false);
    assert.equal(refused.status, "failed");
    assert.match(refused.detail, /outside the worker job/);
  });
  await t.test("an open preview preserves the cause of an interrupted listener", async () => {
    observations.length = 0;
    observations.push(owned, owned, failed("listener_conflict"));
    let published = false;
    const stopped = await verifyWorkerApplication({ ...current, preview: {
      signal: AbortSignal.timeout(8_000), ready: () => { published = true; },
    } });
    assert.equal(stopped.cleanup, "closed");
    assert.equal(published, true);
    assert.equal(stopped.status, "failed");
    assert.match(stopped.detail, /Multiple listeners/);
  });
});
