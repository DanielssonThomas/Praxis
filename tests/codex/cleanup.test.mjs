import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const asModule = source => ({ url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true });

async function cleanupFixture(t, permanent) {
  const root = await mkdtemp(join(tmpdir(), "praxis-codex-cleanup-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const entry = new URL("../../packages/codex-runtime/dist/index.js", import.meta.url);
  entry.searchParams.set("cleanup", String(permanent));
  const hook = registerHooks({ resolve(name, context, next) {
    if (context.parentURL !== entry.href) return next(name, context);
    if (name === "./native.js") return asModule(`
      export class CodexRun {
        started = Promise.resolve();
        finished = Promise.resolve();
        status = "completed";
        output = { availability: "available", text: "Fixture completed", truncated: false };
        usage = { input_tokens: 9, output_tokens: 3 };
      }`);
    if (name === "./axiom.js") return asModule("export async function loadAxiom() { return { parse: value => value, prepare() {} }; }");
    if (name === "node:fs/promises") return asModule(`
      export * from "node:fs/promises";
      import { rm as remove } from "node:fs/promises";
      import { basename } from "node:path";
      export async function rm(path, options) {
        if (basename(path) === "codex") {
          if (${permanent}) throw Object.assign(new Error("private-fixture"), { code: "EACCES" });
          if (!(options.maxRetries > 0 && options.maxRetries <= 10 && options.retryDelay > 0)) {
            throw Object.assign(new Error("late profile write"), { code: "ENOTEMPTY" });
          }
        }
        await remove(path, options);
      }`);
    return next(name, context);
  } });
  let executor;
  try {
    const { CodexExecutor } = await import(entry.href);
    executor = new CodexExecutor({ root, axiomRoot: root, program: process.execPath, model: "fixture" });
  } finally { hook.deregister(); }
  executor.capabilities = async () => ({ launch: { available: true } });
  const task = { schemaVersion: 1, id: "task_cleanup", title: "Complete cleanup fixture" };
  const session = { schemaVersion: 1, taskId: task.id, id: "session_cleanup" };
  const assignment = await executor.createAssignment({ task, session,
    brief: { id: task.id, ownedPaths: ["fixture"], policy: { profiles: [] }, requiredCapabilities: [],
      limits: { timeoutMs: 12000, maxAttempts: 1, maxConcurrency: 1 } } });
  const first = executor.inspectAssignment(assignment);
  assert.equal(first.snapshot.status, "stopping", "a fast exit cannot settle before cleanup is known");
  const result = await executor.waitAssignment(assignment);
  assert.deepEqual(executor.inspectAssignment(assignment), result);
  const workspace = executor.workspaceFor(assignment);
  await access(workspace);
  await assert.rejects(access(join(dirname(workspace), "home")), { code: "ENOENT" });
  if (!permanent) await assert.rejects(access(join(dirname(workspace), "codex")), { code: "ENOENT" });
  assert.equal(result.usage.metering, "reported");
  return result.snapshot;
}

test("late private profile files get bounded removal retries while retaining the worker checkout", async t => {
  const snapshot = await cleanupFixture(t, false);
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.output.text, "Fixture completed");
});

test("persistent cleanup failure settles visibly as interrupted instead of losing the exact run", async t => {
  const snapshot = await cleanupFixture(t, true);
  assert.equal(snapshot.status, "interrupted");
  assert.equal(snapshot.output.availability, "unavailable");
  assert.match(snapshot.output.reason, /cleanup.*check.*before/i);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-fixture|EACCES|Fixture completed/);
});
