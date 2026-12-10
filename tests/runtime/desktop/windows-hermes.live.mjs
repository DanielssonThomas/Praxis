import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultSettings } from "@praxis/settings";
import { disableManagedAutoDecomposition } from "../../../scripts/desktop/setup-manager-profile.mjs";

const setupScript = fileURLToPath(new URL("../../../scripts/desktop/setup.mjs", import.meta.url));

test("Windows Setup verifies Hermes 0.23.5 and reuses it for both profiles", {
  skip: process.platform !== "win32", timeout: 120_000,
}, async (t) => {
  const launcher = process.env.PRAXIS_HERMES_BIN;
  assert.ok(launcher && isAbsolute(launcher), "Set PRAXIS_HERMES_BIN to the installed Windows Hermes 0.23.5 launcher.");
  const directory = await mkdtemp(join(await realpath(tmpdir()), "praxis-win-hermes-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const home = join(directory, "source");
  const managed = join(directory, "managed");
  const config = join(directory, "settings.json");
  const settings = defaultSettings();
  const model = "praxis-fixture-model";
  let modelAvailable = true;
  const provider = createServer((request, response) => {
    if (!modelAvailable || request.url !== "/v1/models") return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  await mkdir(home);
  await writeFile(config, JSON.stringify({ ...settings, policy: { ...settings.policy, axiomEnabled: false } }));
  await writeFile(join(home, "config.yaml"), `model:\n  default: ${model}\n  provider: custom\n  base_url: http://127.0.0.1:${provider.address().port}/v1\n`);
  const { SystemRoot } = process.env;
  const env = {
    SystemRoot, PATH: join(SystemRoot, "System32"), TEMP: directory, TMP: directory,
    HOME: directory, USERPROFILE: directory, LOCALAPPDATA: directory, APPDATA: directory,
    HERMES_HOME: home, PRAXIS_MANAGED_HOME: managed, PRAXIS_CONFIG_FILE: config, PRAXIS_HERMES_BIN: launcher,
  };
  const setup = (args, selection) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [setupScript, ...args], { env, windowsHide: true, timeout: 90_000 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(selection === undefined ? undefined : JSON.stringify(selection));
  });

  const detected = JSON.parse(await setup(["inspect"]));
  assert.equal(detected.hermesVersion, "0.23.5");
  assert.equal(detected.hermesReady, true, "the installed launcher can run with an isolated Hermes home");
  assert.equal(detected.hermesUpdateRequired, false);
  await assert.rejects(access(managed), { code: "ENOENT" });

  // Simulate interruption after the profiles verify but before local access can be committed.
  await mkdir(managed);
  const authority = join(managed, "authority.json");
  await mkdir(authority);
  const first = JSON.parse(await setup(["apply", "--approved"], {
    kind: "existingHermes", managerModel: model, workerModel: model,
  }));
  assert.ok(first.problem, "the first attempt cannot overwrite the blocked local authority");
  const saved = JSON.parse(await readFile(join(managed, "connection.json"), "utf8"));
  assert.equal(saved.prepared, false);
  assert.equal(saved.managerModelReady && saved.workerModelReady, true);
  assert.equal(JSON.parse(await setup(["inspect"])).provider, "ready", "Setup validates both saved profiles on reopen");
  await rmdir(authority);

  const output = await setup(["apply", "--approved", "--progress"], null);
  const frames = output.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const applied = frames.pop();
  assert.deepEqual(frames.map(({ setupProgress }) => setupProgress), [
    "checkingRequirements", "checkingProvider", "checkingHermes", "preparingManager", "preparingWorker",
    "verifyingProfiles", "savingLocalAccess",
  ]);
  assert.equal(applied.problem, null);
  assert.equal(applied.hermesReady, true);
  assert.equal(applied.managerReady, true);
  assert.equal(applied.workerReady, true);
  const state = JSON.parse(await readFile(join(managed, "connection.json"), "utf8"));
  assert.equal(relative(await realpath(launcher), await realpath(state.binary)), "");
  assert.equal(state.portableHermes, false);
  await assert.rejects(access(join(managed, "hermes-runtime.json")), { code: "ENOENT" });
  for (const [role, profile] of [["manager", "praxis-manager"], ["worker", "praxis-worker"]]) {
    await access(join(managed, `hermes-${role}`, "profiles", profile, "config.yaml"));
  }
  t.diagnostic("The approved setup reused the verified launcher and resumed verified profiles after the interrupted local-access step.");

  // Match the guarded gateway configuration written by ordinary managed host startup.
  await disableManagedAutoDecomposition(join(managed, "hermes-manager"));
  await disableManagedAutoDecomposition(join(managed, "hermes-worker", "profiles", "praxis-worker"));
  const unchanged = [authority, join(managed, "connection.json"),
    join(managed, "hermes-manager", "profiles", "praxis-manager", "config.yaml"),
    join(managed, "hermes-worker", "profiles", "praxis-worker", "config.yaml"),
    join(managed, "hermes-worker", "profiles", "praxis-worker", ".env")];
  const prior = await Promise.all(unchanged.map((file) => readFile(file, "utf8")));
  const preview = (JSON.parse(await setup(["inspect"]))).guidedWorker;
  assert.ok(preview?.reviewId, "Setup offers explicit review for a separate file-capable Worker");
  assert.equal(preview.status, "available");
  assert.equal(preview.model, model);
  assert.equal(preview.provider, "custom");
  assert.notEqual(preview.name, "praxis-worker");
  const dedicated = join(managed, "hermes-manager", "profiles", preview.name);
  await assert.rejects(access(dedicated), { code: "ENOENT" });
  const stale = JSON.parse(await setup(["apply", "--approved"], { provider: null, guidedWorker: "stale-review" }));
  assert.match(stale.guidedWorker?.problem ?? stale.problem, /changed|review/i);
  await assert.rejects(access(dedicated), { code: "ENOENT" });
  const approved = { provider: null, guidedWorker: preview.reviewId };
  modelAvailable = false;
  const unavailable = (JSON.parse(await setup(["apply", "--approved"], approved))).guidedWorker;
  assert.equal(unavailable.status, "available");
  assert.match(unavailable.problem, /connection/i);
  await assert.rejects(access(dedicated), { code: "ENOENT" });
  modelAvailable = true;
  const qualified = (JSON.parse(await setup(["apply", "--approved"], approved))).guidedWorker;
  assert.equal(qualified.status, "ready", qualified.problem ?? "The original reviewed Worker is ready");
  assert.match(qualified.identity, /^[a-f0-9]{64}$/);
  const restart = (JSON.parse(await setup(["inspect"]))).guidedWorker;
  assert.deepEqual(restart, qualified);
  const credential = await readFile(join(dedicated, ".env"), "utf8");
  assert.match(credential, /^PRAXIS_MCP_TOKEN=/m);
  assert.doesNotMatch(JSON.stringify(qualified), /PRAXIS_MCP_TOKEN|Bearer/);
  assert.deepEqual((JSON.parse(await setup(["apply", "--approved"], approved))).guidedWorker, qualified);
  assert.equal(await readFile(join(dedicated, ".env"), "utf8"), credential, "retry reuses the same reporting binding");
  assert.deepEqual(await Promise.all(unchanged.map((file) => readFile(file, "utf8"))), prior,
    "the original connections, profiles and grants are unchanged");
});

test("Windows guided Worker reuses the linked Codex selection without copying its credentials", {
  skip: process.platform !== "win32", timeout: 125_000,
}, async (t) => {
  const launcher = process.env.PRAXIS_HERMES_BIN;
  assert.ok(launcher && isAbsolute(launcher), "Use the qualified disposable Hermes 0.23.5 launcher.");
  const root = await mkdtemp(join(await realpath(tmpdir()), "praxis-win-guided-codex-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const home = join(root, "linked-hermes");
  const managed = join(root, "setup");
  const settings = defaultSettings();
  const config = join(root, "settings.json");
  const model = "gpt-6.2-sol";
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const accessToken = `${encode({ alg: "RS256" })}.${encode({ exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
  })}.fixture`;
  const provider = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${accessToken}` || !request.url.startsWith("/v1/models")) {
      return response.writeHead(401).end();
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      data: [{ id: model, object: "model" }], models: [{ slug: model }],
    }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  await mkdir(home);
  const auth = join(home, "auth.json");
  const credentials = JSON.stringify({ credential_pool: { "openai-codex": [{
    id: "fixture", label: "Fixture", priority: 0, source: "manual:device_code", auth_type: "oauth",
    access_token: accessToken, refresh_token: "fixture-refresh", base_url: `http://127.0.0.1:${provider.address().port}/v1`,
  }] } });
  await writeFile(auth, credentials);
  await writeFile(config, JSON.stringify({ ...settings, policy: { ...settings.policy, axiomEnabled: false } }));
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, "System32"), TEMP: root, TMP: root,
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, HERMES_HOME: home,
    PRAXIS_MANAGED_HOME: managed, PRAXIS_CONFIG_FILE: config, PRAXIS_HERMES_BIN: launcher,
  };
  const setup = (args, selection) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [setupScript, ...args], { env, windowsHide: true, timeout: 90_000 },
      (error, stdout) => error ? reject(new Error("Disposable linked-Codex Setup helper failed.")) : resolve(JSON.parse(stdout)));
    child.stdin.end(selection === undefined ? undefined : JSON.stringify(selection));
  });
  const initial = await setup(["apply", "--approved"], { kind: "hermesCodex", managerModel: model, workerModel: model });
  assert.equal(initial.problem, null, initial.problem);
  const profiles = join(home, "profiles");
  const manager = join(profiles, "praxis-manager");
  const worker = join(profiles, "praxis-worker");
  for (const role of [manager, worker]) await disableManagedAutoDecomposition(role);
  const unchanged = [join(manager, "config.yaml"), join(worker, "config.yaml"), join(managed, "authority.json")];
  const before = await Promise.all(unchanged.map((file) => readFile(file, "utf8")));
  const { guidedWorker: offered } = await setup(["inspect"]);
  assert.equal(offered.status, "available");
  assert.equal(offered.provider, "openai-codex");
  const reviewed = { provider: null, guidedWorker: offered.reviewId };
  const { guidedWorker: ready } = await setup(["apply", "--approved"], reviewed);
  assert.equal(ready.status, "ready", ready.problem);
  assert.equal(ready.model, model);
  assert.deepEqual((await setup(["inspect"])).guidedWorker, ready);
  assert.deepEqual((await setup(["apply", "--approved"], reviewed)).guidedWorker, ready);
  const directory = join(profiles, ready.name);
  const envFile = await readFile(join(directory, ".env"), "utf8");
  assert.match(envFile, /^PRAXIS_MCP_TOKEN=/m);
  assert.equal(envFile.includes(accessToken), false, "profile receives only its own reporting credential");
  await assert.rejects(access(join(directory, "auth.json")), { code: "ENOENT" });
  assert.equal(await readFile(auth, "utf8"), credentials);
  assert.deepEqual(await Promise.all(unchanged.map((file) => readFile(file, "utf8"))), before);
});
