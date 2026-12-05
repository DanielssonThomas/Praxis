import assert from "node:assert/strict";
import { dirname } from "node:path";
import { test } from "node:test";

const reviewed = process.env.PRAXIS_TEST_WINDOWS_REVIEWED_HERMES;
const upstream = process.env.PRAXIS_TEST_WINDOWS_UPSTREAM_HERMES;
const enabled = process.platform === "win32" && Boolean(reviewed && upstream);

test("Setup distinguishes the verified Windows worker owner from a compatible upstream Hermes", { skip: !enabled }, async () => {
  const { inspectHermesWorkerRuntime } = await import("../../scripts/desktop-setup-hermes.mjs");
  const setup = dirname(dirname(dirname(dirname(reviewed))));
  assert.deepEqual(await inspectHermesWorkerRuntime(setup, { binary: upstream, ready: true }), { status: "unavailable" });
  assert.deepEqual(await inspectHermesWorkerRuntime(setup, { binary: reviewed, ready: true }), { status: "active" });
});
