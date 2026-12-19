import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { before, test } from "node:test";

export * from "../../packages/shell/dist/worker/worktree-git.js";
export * from "../../packages/shell/dist/worker-application/index.js";
export * from "@praxis/settings";
export const readSettings = async () => ({ workerApplicationCapacity: 1 });
export const settingsPath = () => "unused";
export const workerApplicationSource = async () => ({ fingerprint: "a".repeat(64) });
export const workerChangedPaths = async () => [];
const callbacks = new Map();
export async function verifyWorkerApplication({ preview, budget }) {
  callbacks.set(preview ? "preview" : "post-work", budget);
  return { status: "failed", cleanup: "closed", detail: "No real owner in this fixture." };
}

// Capture the actual callbacks handed to the lifecycle. A synthetic throwing
// budget alone misses callers that accidentally renew an expired deadline.
const entry = new URL("../../packages/shell/dist/hermes-worktrees.js", import.meta.url);
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === entry.href && ["./worker-application/index.js", "./worker/worktree-git.js", "@praxis/settings"].includes(specifier)) {
    return { url: import.meta.url, shortCircuit: true };
  }
  return next(specifier, context);
} });
let HermesWorktreeService;
before(async () => {
  try { ({ HermesWorktreeService } = await import(entry)); }
  finally { hook.deregister(); }
});

for (const [kind, duration] of [["preview", 85_000], ["post-work", 120_000]]) {
  test(kind + " stops admission at its own deadline", async t => {
    let time = 0;
    t.mock.method(performance, "now", () => time);
    const native = { runId: "7", taskId: "t_example", status: "done", outcome: "completed", workerSettled: true };
    const record = { id: "worker_test", native, staged: {} };
    const service = Object.assign(Object.create(HermesWorktreeService.prototype), {
      previews: new Map(), verifying: new Map(), board: { observePreparedWorktree: async () => native },
      previewSource: () => "a".repeat(64), requireResultScope: () => {},
      lifecycle: { find: () => ({ record }), advance: (_, change) => ({ record: Object.assign(record, change) }) },
    });
    if (kind === "preview") await (await service.openInteractivePreview(record, native.runId, () => record)).done;
    else {
      assert.equal(service.scheduleResult({ record }, { ownedPaths: [] }, native), true);
      await service.verifying.get(record.id);
    }
    const budget = callbacks.get(kind);
    assert.equal(budget(500), 500);
    time = duration - 7;
    assert.equal(budget(500), 7);
    time = duration;
    assert.throws(() => budget(500), /deadline/i);
    time += 1_000;
    assert.throws(() => budget(500), /deadline/i);
  });
}
