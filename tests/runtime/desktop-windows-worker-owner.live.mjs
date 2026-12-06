import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

const retained = process.env.PRAXIS_TEST_WINDOWS_RETAINED_OWNER7;
test("Setup retains a previously signed owner.7 stage without approving it as the current runtime", {
  skip: process.platform !== "win32" || !retained, timeout: 60_000,
}, async (t) => {
  const root = await realpath(await mkdtemp("D:/tmp/p114-stage-"));
  const binary = await realpath(retained);
  assert.ok(binary.toUpperCase().startsWith("D:"));
  const source = dirname(dirname(dirname(binary)));
  const folder = dirname(dirname(source));
  const destination = dirname(folder);
  const state = { binary: "fixture-manager.exe", prepared: true, managerProfile: "praxis-manager",
    manager: { port: 24562 }, operatorToken: randomBytes(32).toString("base64url") };
  const runtime = await import("../../scripts/desktop-setup-hermes.mjs");
  const receipts = await import("../../scripts/desktop-setup-runtime-destination.mjs");
  const review = await receipts.reviewWorkerRuntimeDestination(root, state, destination);
  const { archiveSource: _, ...reviewed } = await receipts.approveWorkerRuntimeDestination(root, state, review.approval);
  const receipt = receipts.externalRuntimeStageRecord(root, state, reviewed, folder, binary);
  const file = join(root, "hermes-worker-runtime.json");
  await writeFile(file, JSON.stringify(receipt), { flag: "wx" });
  assert.equal(await runtime.stagedHermesWorkerOwner(root, state), undefined);
  assert.deepEqual(await runtime.inspectHermesWorkerRuntime(root, { ready: false }, state), { status: "retained", directory: destination });
  assert.deepEqual(await readdir(root), ["hermes-worker-runtime.json"]);
  await writeFile(file, JSON.stringify({ ...receipt, proof: "0".repeat(64) }));
  assert.deepEqual(await runtime.inspectHermesWorkerRuntime(root, { ready: false }, state), { status: "unavailable" });
  await writeFile(file, JSON.stringify({ ...receipt,
    folder: { ...receipt.folder, identity: [receipt.folder.identity[0], "1"] } }));
  assert.deepEqual(await runtime.inspectHermesWorkerRuntime(root, { ready: false }, state), { status: "unavailable" });
  const replacementTarget = join(root, "replacement");
  await mkdir(replacementTarget);
  const oldFolder = await realpath(await mkdtemp(join(replacementTarget, "hermes-runtime-")));
  const stagedFile = join(oldFolder, "fixture.exe");
  await writeFile(stagedFile, "fixture stamp");
  const latestReview = await receipts.reviewWorkerRuntimeDestination(root, state, replacementTarget);
  const { archiveSource: _none, ...replacement } = await receipts.approveWorkerRuntimeDestination(root, state, latestReview.approval);
  const signed = receipts.externalRuntimeStageRecord(root, state, replacement, oldFolder, stagedFile);
  assert.equal(receipts.readExternalRuntimeStage(root, state, signed).binary, stagedFile);
  await rename(oldFolder, join(replacementTarget, "retained-original"));
  await mkdir(oldFolder);
  await writeFile(stagedFile, "fixture stamp");
  assert.throws(() => receipts.readExternalRuntimeStage(root, state, signed), /physical volume changed/);
  await writeFile(file, JSON.stringify(signed));
  assert.deepEqual(await runtime.inspectHermesWorkerRuntime(root, { ready: false }, state), { status: "unavailable" });
  t.diagnostic("Retained disposable qualification workspace: " + root);
});
