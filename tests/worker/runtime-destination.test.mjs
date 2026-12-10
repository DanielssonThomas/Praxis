import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";

const enabled = process.platform === "win32" && process.arch === "x64";

test("normal Setup retry streams signed historical archives across an empty intervening attempt", {
  skip: !enabled || !process.env.PRAXIS_TEST_WINDOWS_OFFLINE_ARCHIVES, timeout: 180_000,
}, async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "praxis-signed-retry-")));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const setup = join(temp, "setup"), volume = join(temp, "target");
  await Promise.all([mkdir(setup), mkdir(volume)]);
  const state = {
    binary: "installed-upstream-hermes.exe", managerProfile: "praxis-manager", manager: { port: 24562 }, prepared: true,
    operatorToken: randomBytes(32).toString("base64url"),
  };
  const { reviewWorkerRuntimeDestination, approveWorkerRuntimeDestination, externalRuntimeStageRecord } = await import("../../scripts/desktop/setup-runtime-destination.mjs");
  const { stageHermesWorkerRuntime } = await import("../../scripts/desktop/setup-hermes.mjs");
  const { approval } = await reviewWorkerRuntimeDestination(setup, state, volume);
  const destination = await approveWorkerRuntimeDestination(setup, state, approval);
  const prior = join(volume, "hermes-runtime-aaaaaa"), empty = join(volume, "hermes-runtime-bbbbbb");
  await Promise.all([mkdir(prior), mkdir(empty)]);
  const names = ["hermes.tar.gz", "uv.zip", "python.tar.gz"];
  for (const name of names) await copyFile(join(process.env.PRAXIS_TEST_WINDOWS_OFFLINE_ARCHIVES, name), join(prior, name));
  const receipt = JSON.stringify(externalRuntimeStageRecord(setup, state, destination, prior));
  const history = join(setup, "hermes-worker-hermes-runtime-aaaaaa.json");
  const invalid = { ...JSON.parse(receipt), proof: "0".repeat(64) };
  await writeFile(history, JSON.stringify(invalid));
  await writeFile(join(setup, "hermes-worker-runtime-pending.json"), JSON.stringify(externalRuntimeStageRecord(setup, state, destination, empty)));
  const blocked = t.mock.method(globalThis, "fetch", () => assert.fail("Setup retry fetched a retained pinned archive"));
  await assert.rejects(stageHermesWorkerRuntime(setup, undefined, { state, approval }), /could not acquire the pinned Hermes source/);
  assert.equal(blocked.mock.callCount(), 1);
  await writeFile(history, receipt);
  blocked.mock.resetCalls();
  await stageHermesWorkerRuntime(setup, undefined, { state, approval });
  assert.equal(blocked.mock.callCount(), 0);
  const published = JSON.parse(await readFile(join(setup, "hermes-worker-runtime.json")));
  assert.notEqual(published.folder.directory, prior);
  assert.notEqual(published.folder.directory, empty);
  assert.equal(await readFile(history, "utf8"), receipt);
  for (const name of names) await assert.rejects(readFile(join(published.folder.directory, name)), { code: "ENOENT" });
});

test("the approved runtime destination is tied to the exact physical folder and signed local operator", { skip: !enabled }, async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "praxis-runtime-destination-")));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const setup = join(temp, "setup"), volume = join(temp, "operator-choice");
  await Promise.all([mkdir(setup), mkdir(volume)]);
  const state = {
    binary: "installed-upstream-hermes.exe", managerProfile: "praxis-manager", manager: { port: 24562 }, prepared: true,
    operatorToken: randomBytes(32).toString("base64url"),
  };
  await writeFile(join(volume, "protected.txt"), "preserve the existing file");
  const { reviewWorkerRuntimeDestination, approveWorkerRuntimeDestination } = await import("../../scripts/desktop/setup-runtime-destination.mjs");
  const review = await reviewWorkerRuntimeDestination(setup, state, volume);
  assert.equal(review.directory, volume);
  assert.match(review.availableBytes, /^[0-9]+$/);
  assert.ok(BigInt(review.temporaryPeakBytes) >= BigInt(review.requiredBytes));
  assert.equal((await approveWorkerRuntimeDestination(setup, state, review.approval)).directory, volume);
  const tampered = review.approval.slice(0, -1) + (review.approval.endsWith("a") ? "b" : "a");
  await assert.rejects(approveWorkerRuntimeDestination(setup, state, tampered));
  await assert.rejects(approveWorkerRuntimeDestination(setup, { ...state, operatorToken: randomBytes(32).toString("base64url") }, review.approval));
  const junction = join(temp, "redirected");
  await symlink(volume, junction, "junction");
  await assert.rejects(reviewWorkerRuntimeDestination(setup, state, junction));
  const previous = join(temp, "previous-folder");
  assert.equal(await realpath(volume), volume);
  await rename(volume, previous);
  await mkdir(volume);
  await assert.rejects(approveWorkerRuntimeDestination(setup, state, review.approval));
  assert.equal(await readFile(join(previous, "protected.txt"), "utf8"), "preserve the existing file");
});

test("the reviewed destination publishes and recovers the same verified cross-volume runtime", {
  skip: !enabled || !process.env.PRAXIS_TEST_WINDOWS_RUNTIME_VOLUME,
  timeout: 180_000,
}, async (t) => {
  const setup = await realpath(await mkdtemp(join(process.env.LOCALAPPDATA, "praxis-runtime-volume-test-")));
  const volume = await realpath(await mkdtemp(join(resolve(process.env.PRAXIS_TEST_WINDOWS_RUNTIME_VOLUME), "praxis-runtime-volume-test-")));
  t.after(() => Promise.all([setup, volume].map(path => rm(path, { recursive: true, force: true, maxRetries: 3 }))));
  assert.notEqual(setup.slice(0, 2).toLowerCase(), volume.slice(0, 2).toLowerCase());
  const state = {
    binary: "installed-upstream-hermes.exe", managerProfile: "praxis-manager", manager: { port: 24562 }, prepared: true,
    operatorToken: randomBytes(32).toString("base64url"),
  };
  const protectedFile = join(volume, "protected.txt");
  await writeFile(protectedFile, "preserve");
  const { reviewWorkerRuntimeDestination, readExternalRuntimeStage } = await import("../../scripts/desktop/setup-runtime-destination.mjs");
  const { stageHermesWorkerRuntime, stagedHermesWorkerOwner } = await import("../../scripts/desktop/setup-hermes.mjs");
  const { approval } = await reviewWorkerRuntimeDestination(setup, state, volume);
  assert.ok(approval);
  const staged = await stageHermesWorkerRuntime(setup, undefined, { state, approval });
  assert.match(relative(volume, staged), /^hermes-runtime-[a-zA-Z0-9]{6}\\source\\/);
  assert.equal(await stageHermesWorkerRuntime(setup, undefined, { state, approval }), staged);
  const pointer = join(setup, "hermes-worker-runtime.json");
  const receipt = JSON.parse(await readFile(pointer, "utf8"));
  assert.equal(readExternalRuntimeStage(setup, state, receipt).binary, staged);
  await rename(pointer, join(setup, "saved-completed-pointer.json"));
  const restartedReview = await reviewWorkerRuntimeDestination(setup, state, volume);
  assert.equal(await stageHermesWorkerRuntime(setup, undefined, { state, approval: restartedReview.approval }), staged);
  assert.equal((await stagedHermesWorkerOwner(setup, state)).binary, staged);
  assert.equal(await readFile(protectedFile, "utf8"), "preserve");
});

test("the explicit local archive review fails closed before it can authorize missing pins", { skip: !enabled }, async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "praxis-runtime-offline-")));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const setup = join(temp, "setup"), volume = join(temp, "target"), archives = join(temp, "archives");
  await Promise.all([mkdir(setup), mkdir(volume), mkdir(archives)]);
  const state = {
    binary: "installed-upstream-hermes.exe", managerProfile: "praxis-manager", manager: { port: 24562 }, prepared: true,
    operatorToken: randomBytes(32).toString("base64url"),
  };
  const { reviewWorkerRuntimeDestination, reviewWorkerRuntimeArchiveSource } = await import("../../scripts/desktop/setup-runtime-destination.mjs");
  const { approval } = await reviewWorkerRuntimeDestination(setup, state, volume);
  assert.equal(typeof reviewWorkerRuntimeArchiveSource, "function");
  await assert.rejects(reviewWorkerRuntimeArchiveSource(setup, state, approval, archives), /missing|verified/i);
  await assert.rejects(reviewWorkerRuntimeArchiveSource(setup, state, approval, volume), /separate/i);
  await Promise.all(["hermes.tar.gz", "uv.zip", "python.tar.gz"].map(file => writeFile(join(archives, file), "unverified")));
  await assert.rejects(reviewWorkerRuntimeArchiveSource(setup, state, approval, archives), /checksum|verify/i);
  for (const file of ["hermes.tar.gz", "uv.zip", "python.tar.gz"]) assert.equal(await readFile(join(archives, file), "utf8"), "unverified");
});

test("the approved local archives stage the pinned runtime without release acquisition or duplicate files", {
  skip: !enabled || !process.env.PRAXIS_TEST_WINDOWS_OFFLINE_ARCHIVES,
  timeout: 180_000,
}, async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "praxis-runtime-offline-pins-")));
  const setup = join(temp, "setup"), volume = join(temp, "target");
  await Promise.all([mkdir(setup), mkdir(volume)]);
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const archives = await realpath(process.env.PRAXIS_TEST_WINDOWS_OFFLINE_ARCHIVES);
  const state = {
    binary: "installed-upstream-hermes.exe", managerProfile: "praxis-manager", manager: { port: 24562 }, prepared: true,
    operatorToken: randomBytes(32).toString("base64url"),
  };
  const names = ["hermes.tar.gz", "uv.zip", "python.tar.gz"];
  const { windowsWorkerArchivePins, withVerifiedSetupArchive, downloadHermes } = await import("../../scripts/desktop/setup-downloads.mjs");
  const { reviewWorkerRuntimeDestination, reviewWorkerRuntimeArchiveSource } = await import("../../scripts/desktop/setup-runtime-destination.mjs");
  const { stageHermesWorkerRuntime, stagedHermesWorkerOwner } = await import("../../scripts/desktop/setup-hermes.mjs");
  const { approval } = await reviewWorkerRuntimeDestination(setup, state, volume);
  const verified = await reviewWorkerRuntimeArchiveSource(setup, state, approval, archives);
  assert.deepEqual(verified.archiveFiles, names);
  assert.equal(verified.archiveDirectory, archives);
  assert.equal(verified.directory, volume);
  assert.notEqual(verified.approval, approval);
  const blocked = t.mock.method(globalThis, "fetch", () => assert.fail("Reviewed local staging fetched a release archive."));
  const failed = join(temp, "denied");
  await mkdir(failed);
  await assert.rejects(downloadHermes(failed, undefined, undefined, undefined, () => undefined), /pinned checksum/);
  const done = await stageHermesWorkerRuntime(setup, undefined, { state, approval: verified.approval });
  assert.equal(blocked.mock.callCount(), 0);
  const owner = await stagedHermesWorkerOwner(setup, state);
  assert.equal(owner.binary, done);
  assert.equal(owner.externalStage.destination.directory, volume);
  for (const name of names) {
    await assert.rejects(readFile(join(owner.externalStage.folder.directory, name)), { code: "ENOENT" });
    const pin = windowsWorkerArchivePins[name];
    assert.equal(await withVerifiedSetupArchive(join(archives, name), pin.limit, pin.sha256, () => {}), true);
  }
});
