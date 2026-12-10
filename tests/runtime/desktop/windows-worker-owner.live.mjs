import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultSettings } from "@praxis/settings";

const reviewed = process.env.PRAXIS_TEST_WINDOWS_REVIEWED_HERMES;
const upstream = process.env.PRAXIS_TEST_WINDOWS_UPSTREAM_HERMES;
const enabled = process.platform === "win32" && Boolean(reviewed && upstream);

test("Setup distinguishes the verified Windows worker owner from a compatible upstream Hermes", { skip: !enabled }, async () => {
  const { inspectHermesWorkerRuntime } = await import("../../../scripts/desktop/setup-hermes.mjs");
  const setup = dirname(dirname(dirname(dirname(reviewed))));
  assert.deepEqual(await inspectHermesWorkerRuntime(setup, { binary: upstream, ready: true }), { status: "unavailable" });
  assert.deepEqual(await inspectHermesWorkerRuntime(setup, { binary: reviewed, ready: true }), { status: "active" });
});

test("approved Windows Setup stages an owner beside a prepared connection and can select it for fresh Setup", {
  skip: process.platform !== "win32" || !process.env.PRAXIS_TEST_WINDOWS_HERMES_PROVISION,
  timeout: 240_000,
}, async (t) => {
  const launcher = process.env.PRAXIS_TEST_WINDOWS_HERMES_PROVISION;
  const root = await mkdtemp(join(await realpath(tmpdir()), "praxis-win-worker-owner-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const model = "praxis-worker-owner-fixture";
  const provider = createServer((request, response) => {
    if (request.url !== "/v1/models") return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  const source = join(root, "external-home");
  const settings = join(root, "settings.json");
  const existing = join(root, "established");
  const fresh = join(root, "fresh");
  await mkdir(source);
  const config = defaultSettings();
  await writeFile(settings, JSON.stringify({ ...config, policy: { ...config.policy, axiomEnabled: false } }));
  await writeFile(join(source, "config.yaml"), `model:\n  default: ${model}\n  provider: custom\n  base_url: http://127.0.0.1:${provider.address().port}/v1\n`);
  const entrypoint = fileURLToPath(new URL("../../../scripts/desktop/setup.mjs", import.meta.url));
  const setup = (managed, args, selection) => new Promise((resolve, reject) => {
    const fetchFixture = process.env.PRAXIS_TEST_WINDOWS_HERMES_FETCH_FIXTURE;
    const flags = fetchFixture ? ["--import", fetchFixture] : [];
    const child = execFile(process.execPath, [...flags, entrypoint, ...args], {
      env: {
        SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, "System32"), TEMP: root, TMP: root,
        HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, HERMES_HOME: source,
        PRAXIS_MANAGED_HOME: managed, PRAXIS_CONFIG_FILE: settings, PRAXIS_HERMES_BIN: launcher,
      },
      windowsHide: true, timeout: 110_000,
    }, (error, stdout) => error ? reject(new Error("Approved Setup command failed.", { cause: error })) : resolve(JSON.parse(stdout)));
    child.stdin.end(selection === undefined ? undefined : JSON.stringify(selection));
  });
  const approve = ["apply", "--approved"];
  const choice = { kind: "existingHermes", managerModel: model, workerModel: model };
  assert.equal((await setup(existing, ["inspect"])).hermesWorkerRuntime.status, "unavailable");
  assert.equal((await setup(existing, approve, choice)).localAccessReady, true);
  const protectedPaths = [
    "connection.json", "authority.json", "hermes-manager/profiles/praxis-manager/config.yaml",
    "hermes-worker/profiles/praxis-worker/config.yaml",
  ].map((file) => join(existing, file));
  const protectedDigest = async () => createHash("sha256")
    .update(JSON.stringify(await Promise.all(protectedPaths.map((file) => readFile(file, "utf8"))))).digest("hex");
  const before = await protectedDigest();
  const stage = { provider: null, agentImport: null, hermesWorkerRuntime: "stage" };
  await assert.rejects(setup(existing, ["apply"], stage));
  assert.equal((await setup(existing, approve, stage)).hermesWorkerRuntime.status, "staged");
  const stagePath = join(existing, "hermes-worker-runtime.json");
  const record = await readFile(stagePath, "utf8");
  assert.equal((await setup(existing, approve, stage)).hermesWorkerRuntime.status, "staged");
  assert.equal(await readFile(stagePath, "utf8"), record);
  const reused = await setup(existing, approve, { provider: null, agentImport: null, hermesWorkerRuntime: "use" });
  assert.match(reused.problem, /separate runtime activation review/);
  assert.equal(await protectedDigest(), before);

  const selected = await setup(fresh, approve, { provider: choice, agentImport: null, hermesWorkerRuntime: "use" });
  assert.equal(selected.problem, null);
  assert.equal(selected.hermesWorkerRuntime.status, "active");
  const connection = JSON.parse(await readFile(join(fresh, "connection.json"), "utf8"));
  const staged = JSON.parse(await readFile(join(fresh, "hermes-worker-runtime.json"), "utf8"));
  assert.equal(relative(await realpath(connection.binary), await realpath(staged.binary)), "");
  assert.equal(connection.portableHermes, true);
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
  const runtime = await import("../../../scripts/desktop/setup-hermes.mjs");
  const receipts = await import("../../../scripts/desktop/setup-runtime-destination.mjs");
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
