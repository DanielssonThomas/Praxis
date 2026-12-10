import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewDispatcherTransfer, applyDispatcherTransfer } from "../scripts/desktop/dispatcher-transfer.mjs";

const scope = "selected-workspace";
const role = (binding, dispatch) => ({ binding, incarnation: `${binding}:original`, state: "ready", idle: true, dispatch });

function fixture() {
  let state = { board: "verified-managed-board", dispatcher: "manager", verifiedIdle: true,
    claims: { active: 0, queued: 0, uncertain: 0 }, manager: role("owned-manager", true), worker: role("owned-worker", false) };
  let durable;
  let published = false;
  let validScope = true;
  const operations = [];
  const ports = {
    journal: { withWriter: async work => work(), read: async () => durable, write: async row => { durable = structuredClone(row); } },
    verifyScope: () => { if (!validScope) throw Error("The approved workspace changed."); },
    native: {
      read: async () => structuredClone(state),
      async pause(which, intent) {
        operations.push(`pause:${which}`);
        state[which].pause = intent;
      },
      async stop(which) {
        operations.push(`stop:${which}`);
        state[which].state = "stopped";
        if (which === "manager") state.dispatcher = "none";
      },
      async configure() {
        operations.push("configure");
        state.manager.dispatch = false;
        state.worker.dispatch = true;
      },
      async start(which, intent) {
        operations.push(`start:${which}`);
        state[which].state = "ready";
        state[which].incarnation = `${which}:replacement`;
        state[which].startIntent = intent;
        if (which === "worker") state.dispatcher = "worker";
      },
      async publish() { if (!published) operations.push("publish"); published = true; },
      async resume(which) { operations.push(`resume:${which}`); delete state[which].pause; },
    },
  };
  return { ports, operations, get state() { return state; }, get phase() { return durable?.phase; },
    review: () => reviewDispatcherTransfer(scope, ports),
    run: proof => applyDispatcherTransfer({ id: "review-one", scope, proof }, ports),
    changeScope: () => { validScope = false; },
  };
}

test("a reviewed exact transfer changes the dedicated native owner once and preserves the physical board", async () => {
  const f = fixture();
  const plan = await f.review();
  assert.equal(plan.board, f.state.board);
  assert.deepEqual(f.operations, []);
  await assert.rejects(f.run("unreviewed-plan"));
  assert.deepEqual(f.operations, []);
  const receipt = await f.run(plan.proof);
  assert.deepEqual(receipt, { board: f.state.board, dispatcher: "owned-worker" });
  assert.deepEqual(await f.run(plan.proof), receipt);
  assert.deepEqual(f.operations, ["pause:manager", "pause:worker", "stop:manager", "stop:worker", "configure",
    "start:worker", "start:manager", "publish", "resume:worker", "resume:manager"]);
});

test("active, queued, uncertain and unproved prepared work prevent any dispatcher change", async () => {
  for (const claim of ["active", "queued", "uncertain"]) {
    const f = fixture();
    const plan = await f.review();
    f.state.claims[claim] = 1;
    await assert.rejects(f.run(plan.proof));
    assert.deepEqual(f.operations, []);
    assert.equal(f.phase, undefined);
  }
  for (const change of [f => { f.state.verifiedIdle = false; }, f => { f.state.dispatcher = "unknown"; },
    f => { f.state.worker.incarnation = "external-actor"; }, f => f.changeScope()]) {
    const f = fixture();
    const plan = await f.review();
    change(f);
    await assert.rejects(f.run(plan.proof));
    assert.deepEqual(f.operations, []);
  }
});

test("a discovered native run after pausing holds the transfer before any stop", async () => {
  const f = fixture();
  const plan = await f.review();
  const pause = f.ports.native.pause;
  f.ports.native.pause = async (...args) => { await pause(...args); if (args[0] === "worker") f.state.worker.idle = false; };
  await assert.rejects(f.run(plan.proof));
  assert.deepEqual(f.operations, ["pause:manager", "pause:worker"]);
  assert.equal(f.phase, "paused");
  f.state.worker.idle = true;
  await f.run(plan.proof);
  assert.equal(f.operations.filter(action => action === "stop:worker").length, 1);
});

test("a lost stop and incomplete dispatcher lock proof never publish or blindly restart", async () => {
  const f = fixture();
  const plan = await f.review();
  const stop = f.ports.native.stop;
  f.ports.native.stop = async (...args) => { await stop(...args); if (args[0] === "manager") throw Error("Lost exact stop reply."); };
  const start = f.ports.native.start;
  f.ports.native.start = async (...args) => { await start(...args); if (args[0] === "worker") f.state.dispatcher = "unknown"; };
  await assert.rejects(f.run(plan.proof), /Lost exact stop reply/);
  assert.equal(f.phase, "paused");
  await assert.rejects(f.run(plan.proof));
  assert.equal(f.phase, "configured");
  assert.deepEqual(f.operations, ["pause:manager", "pause:worker", "stop:manager", "stop:worker", "configure", "start:worker"]);
  f.state.dispatcher = "worker";
  await f.run(plan.proof);
  assert.deepEqual(f.operations.slice(-4), ["start:manager", "publish", "resume:worker", "resume:manager"]);
});

test("replay preserves another pause and refuses an unreceipted replacement even with a dispatcher lock", async () => {
  const f = fixture();
  const plan = await f.review();
  const start = f.ports.native.start;
  f.ports.native.start = async (...args) => { await start(...args); delete f.state[args[0]].startIntent; };
  await assert.rejects(f.run(plan.proof));
  assert.equal(f.phase, "configured");
  assert.equal(f.state.dispatcher, "worker");
  assert.deepEqual(f.operations.slice(-1), ["start:worker"]);
  f.state.worker.startIntent = "review-one";
  f.state.worker.pause = "another-review";
  await assert.rejects(f.run(plan.proof));
  assert.deepEqual(f.operations.slice(-1), ["start:worker"]);
  assert.equal(f.state.worker.pause, "another-review");
});

test("the native mutation boundary can revalidate operator scope after its own wait", async () => {
  const f = fixture();
  const plan = await f.review();
  const stop = f.ports.native.stop;
  f.ports.native.stop = async (which, id, guard) => {
    await Promise.resolve();
    f.changeScope();
    guard.authorize();
    await stop(which, id, guard);
  };
  await assert.rejects(f.run(plan.proof), /approved workspace changed/);
  assert.equal(f.phase, "paused");
  assert.deepEqual(f.operations, ["pause:manager", "pause:worker"]);
  assert.equal(f.state.dispatcher, "manager");
});

test("a lost resume reply cannot repeat publication or remove another intent's pause", async () => {
  const f = fixture();
  const plan = await f.review();
  const resume = f.ports.native.resume;
  f.ports.native.resume = async (which, ...args) => {
    await resume(which, ...args);
    if (which === "worker") {
      f.state.claims.active = 1;
      throw Error("Lost resume reply.");
    }
  };
  await assert.rejects(f.run(plan.proof), /Lost resume reply/);
  assert.equal(f.phase, "published");
  f.state.worker.pause = "external-hold";
  await assert.rejects(f.run(plan.proof));
  assert.equal(f.state.worker.pause, "external-hold");
  assert.deepEqual(f.operations.slice(-2), ["publish", "resume:worker"]);
  delete f.state.worker.pause;
  await f.run(plan.proof);
  assert.deepEqual(f.operations.slice(-3), ["publish", "resume:worker", "resume:manager"]);
  assert.equal(f.phase, "complete");
});

test("legacy shared profiles both permit dispatch but only the proven Manager holds the singleton", async () => {
  const f = fixture();
  f.state.worker.dispatch = true;
  const plan = await f.review();
  const receipt = await f.run(plan.proof);
  assert.deepEqual(receipt, { board: f.state.board, dispatcher: "owned-worker" });
  assert.equal(f.state.manager.dispatch, false);
  assert.equal(f.state.worker.dispatch, true);
});

test("a same-size substituted dormant queue invalidates the operator's reviewed snapshot", async () => {
  const f = fixture();
  f.state.queue = "original-board-and-queue";
  const review = await f.review();
  f.state.queue = "different-cards-at-the-same-count";
  await assert.rejects(f.run(review.proof));
  assert.deepEqual(f.operations, []);
  assert.equal(f.phase, undefined);
});

test("dormant card changes after both owned pauses refuse the native stop", async () => {
  const f = fixture();
  f.state.queue = "initial-card-set";
  const review = await f.review();
  const pause = f.ports.native.pause;
  f.ports.native.pause = async (...args) => {
    await pause(...args);
    if (args[0] === "worker") f.state.queue = "externally-changed-card-set";
  };
  await assert.rejects(f.run(review.proof));
  assert.deepEqual(f.operations, ["pause:manager", "pause:worker"]);
});

test("an earlier idle-only approval cannot start changing a nonempty dormant queue after update", async () => {
  const f = fixture();
  const review = await f.review();
  const originalPause = f.ports.native.pause;
  f.ports.native.pause = async (...args) => {
    await originalPause(...args);
    f.state.claims.dormant = 1;
    f.state.queue = "newly-observed-dormant-cards";
  };
  await assert.rejects(f.run(review.proof));
  assert.deepEqual(f.operations, ["pause:manager"]);
});

test("the approved staged runtime and its exact native Worker generation are both required", async () => {
  const f = fixture();
  f.state.queue = "preserved-dormant-cards";
  const reviewedRuntime = "a".repeat(64);
  f.ports.workerRuntime = reviewedRuntime;
  const review = await f.review();
  f.ports.workerRuntime = "b".repeat(64);
  await assert.rejects(f.run(review.proof));
  assert.deepEqual(f.operations, [], "changing the candidate does not even pause the original profiles");
  f.ports.workerRuntime = reviewedRuntime;
  await assert.rejects(f.run(review.proof));
  assert.equal(f.phase, "configured");
  assert.equal(f.state.worker.pause, "review-one");
  assert.equal(f.operations.includes("publish"), false, "an unproved runtime cannot take ownership");
  f.state.worker.runtime = reviewedRuntime;
  f.ports.workerRuntime = "b".repeat(64);
  await assert.rejects(f.run(review.proof), "a different staged runtime cannot resume a recorded handoff");
  assert.equal(f.state.worker.pause, "review-one");
  f.ports.workerRuntime = reviewedRuntime;
  assert.deepEqual(await f.run(review.proof), { board: f.state.board, dispatcher: "owned-worker" });
  assert.equal(f.state.queue, "preserved-dormant-cards");
  assert.equal(f.operations.filter(action => action === "start:worker").length, 1);
});
