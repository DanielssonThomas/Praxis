import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const reviewed = process.env.PRAXIS_TEST_WINDOWS_REVIEWED_HERMES;
const upstream = process.env.PRAXIS_TEST_WINDOWS_UPSTREAM_HERMES;
const enabled = process.platform === "win32" && Boolean(reviewed && upstream);

test("the approved native owner can change without changing the existing logical board", { skip: !enabled }, async () => {
  const { HermesKanban } = await import("@praxis/kanban");
  const home = await mkdtemp(join(await realpath(tmpdir()), "praxis-worker-runtime-board-"));
  const original = new HermesKanban({ home, runtimeHome: home, executable: upstream });
  let current = false;
  const reviewedRuntime = () => ({ executable: reviewed, releaseRoot: dirname(dirname(dirname(reviewed))), current: async () => current });
  const activated = new HermesKanban({ home, runtimeHome: home, executable: upstream, reviewedRuntime });
  try {
    assert.equal(activated.worktreeBoard, original.worktreeBoard);
    assert.equal(activated.intakeBoard, original.intakeBoard);
    assert.equal((await activated.triageOwner.preparedCapability()).available, false);
    current = true;
    assert.equal((await activated.triageOwner.preparedCapability()).available, true);
    assert.equal((await activated.triageOwner.stopCapability()).available, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
