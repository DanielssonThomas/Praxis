import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { selectedSetupProfiles, setupProviderOptions } from "../scripts/desktop-setup-providers.mjs";

const execute = promisify(execFile);

test("setup finds installed CLIs and real Hermes configuration without exposing credentials", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-provider-discovery-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const bin = join(home, "bin");
  const managed = join(home, "managed");
  await mkdir(bin);
  for (const [name, suffix] of [["codex", ".cmd"], ["claude", ".exe"]]) {
    await writeFile(join(bin, name + (process.platform === "win32" ? suffix : "")), "fixture", { mode: 0o700 });
  }
  const env = {
    ...process.env,
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    HERMES_HOME: home, PATH: bin, PRAXIS_MANAGED_HOME: managed, PRAXIS_HERMES_BIN: join(home, "missing-hermes"),
    OPENAI_API_KEY: "openai-env-fixture", ANTHROPIC_API_KEY: "",
  };
  const inspect = async () => {
    const { stdout, stderr } = await execute(process.execPath, ["scripts/desktop-setup.mjs", "inspect"], { env });
    for (const key of ["hermes-key-fixture", "openai-env-fixture"]) {
      assert.ok(!stdout.includes(key) && !stderr.includes(key));
    }
    return JSON.parse(stdout);
  };
  const missing = await inspect();
  assert.equal(missing.hermesVersion, null);
  assert.deepEqual(missing.installedTools, ["codex", "claudeCode"]);
  assert.deepEqual(missing.providers.find(({ kind }) => kind === "openai"), {
    kind: "openai", managerModel: "gpt-6.2-sol", workerModel: "gpt-6.1-terra",
    managerEffort: "high", workerEffort: "medium", models: [], credentialDetected: true,
  });
  assert.deepEqual(missing.providers.find(({ kind }) => kind === "anthropic"), {
    kind: "anthropic", managerModel: "claude-opus-5-5", workerModel: "claude-sonnet-5-5",
    managerEffort: "high", workerEffort: "medium", models: [], credentialDetected: false,
  });

  await writeFile(join(home, "config.yaml"), "model:\n  default: saved-model\n  provider: anthropic\nagent:\n  reasoning_effort: high\n");
  assert.ok(!(await inspect()).providers.some(({ kind }) => kind === "existingHermes"));
  await writeFile(join(home, ".env"), "ANTHROPIC_API_KEY=hermes-key-fixture\n");
  const configured = await inspect();
  assert.deepEqual(configured.providers.find(({ kind }) => kind === "existingHermes"), {
    kind: "existingHermes", managerModel: "saved-model", workerModel: "saved-model",
    managerEffort: "high", workerEffort: "high", models: [], credentialDetected: true,
  });
  assert.equal(configured.providers.find(({ kind }) => kind === "anthropic").credentialDetected, true);
  await assert.rejects(access(managed), { code: "ENOENT" });
});

test("setup offers the shared Hermes Codex sign-in separately from API keys and local models", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-codex-signin-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const managed = join(home, "managed");
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    HERMES_HOME: home, PRAXIS_MANAGED_HOME: managed, PRAXIS_HERMES_BIN: join(home, "missing-hermes"),
    OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", PATH: "",
  };
  const accessToken = "fixture-codex-access";
  const refreshToken = "fixture-codex-refresh";
  const credentials = { access_token: accessToken, refresh_token: refreshToken };
  const inspect = async (hermesHome = home) => {
    const result = await execute(process.execPath, ["scripts/desktop-setup.mjs", "inspect"],
      { env: { ...env, HERMES_HOME: hermesHome } });
    for (const token of [accessToken, refreshToken]) assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token));
    return JSON.parse(result.stdout);
  };
  assert.equal((await inspect()).hermesCodexSignIn, false);

  const auth = join(home, "auth.json");
  const apiOnly = JSON.stringify({ credential_pool: { "openai-codex": [{ auth_type: "api_key", ...credentials }] } });
  await writeFile(auth, apiOnly);
  assert.equal((await inspect()).hermesCodexSignIn, false);

  const oauth = JSON.stringify({ credential_pool: { "openai-codex": [{ auth_type: "oauth", ...credentials }] } });
  await writeFile(auth, oauth);
  await writeFile(join(home, "config.yaml"), "model:\n  default: gpt-6.2-sol\n  provider: openai-codex\n");
  const result = await inspect();
  assert.equal(result.hermesCodexSignIn, true);
  assert.deepEqual(result.providers.find(({ kind }) => kind === "hermesCodex"), {
    kind: "hermesCodex", managerModel: "gpt-6.2-sol", workerModel: "gpt-6.1-terra",
    managerEffort: "high", workerEffort: "medium", models: [], credentialDetected: true,
  });
  assert.equal(result.providers.find(({ kind }) => kind === "openai").credentialDetected, false);
  assert.ok(!result.providers.some(({ kind }) => kind === "existingHermes"));
  assert.equal(result.provider, "choose");
  assert.equal(await readFile(auth, "utf8"), oauth);
  await assert.rejects(access(managed), { code: "ENOENT" });

  const named = join(home, "profiles", "active-work");
  await mkdir(named, { recursive: true });
  assert.equal((await inspect(named)).hermesCodexSignIn, true, "named Hermes homes inherit the root sign-in");
  await writeFile(auth, apiOnly);
  await writeFile(join(home, "active_profile"), "active-work\n");
  await writeFile(join(named, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens: credentials } } }));
  const privateSignIn = await inspect();
  assert.equal(privateSignIn.hermesCodexSignIn, true, "the active named profile can own a sign-in");
  assert.ok(!privateSignIn.providers.some(({ kind }) => kind === "hermesCodex"),
    "a private named-profile credential is not shared by sibling profiles");
});

test("hosted setup checks both role models against the selected provider and plans separate profiles", async () => {
  for (const [kind, origin, managerModel, workerModel, keyName] of [
    ["openai", "https://api.openai.com", "gpt-6.2-sol", "gpt-6.1-terra", "OPENAI_API_KEY"],
    ["anthropic", "https://api.anthropic.com", "claude-opus-5-5", "claude-sonnet-5-5", "ANTHROPIC_API_KEY"],
  ]) {
    const selection = { kind, managerModel, workerModel, workerEffort: "medium", apiKey: "fixture-provider-key" };
    const checked = [];
    const profiles = await selectedSetupProfiles(selection, async (url, options) => {
      assert.ok(url.startsWith(origin + "/v1/models/"));
      assert.equal(options.redirect, "error");
      assert.equal(kind === "openai" ? options.headers.authorization : options.headers["x-api-key"],
        kind === "openai" ? "Bearer " + selection.apiKey : selection.apiKey);
      checked.push(url.split("/").at(-1));
      return new Response(null, { status: 200 });
    });
    assert.deepEqual(checked, [managerModel, workerModel]);
    for (const [role, model, effort] of [["manager", managerModel, "high"], ["worker", workerModel, "medium"]]) {
      assert.equal(profiles[role].model.default, model);
      assert.equal(profiles[role].model.base_url, origin + "/v1");
      assert.deepEqual(profiles[role].key, { name: keyName, value: selection.apiKey });
      assert.equal(profiles[role].effort, effort);
      assert.ok(!JSON.stringify(profiles[role].model).includes(selection.apiKey));
    }
    await assert.rejects(selectedSetupProfiles(selection, async () => new Response(selection.apiKey, { status: 401 })),
      { message: "The provider rejected the API key. Check the key and try again." });
  }
});

test("local setup enumerates loopback catalogs and rechecks selected models before configuring them", async () => {
  const response = (url) => {
    if (url === "http://127.0.0.1:11434/api/tags") return Response.json({ models: [
      { name: "local-a:latest" }, { name: "local-b:latest" },
      { name: "remote", remote_host: "https://example.com", remote_model: "elsewhere" },
    ] });
    assert.equal(url, "http://127.0.0.1:1234/v1/models");
    return Response.json({ data: [{ id: "org/local-c" }] });
  };
  const options = await setupProviderOptions(response);
  assert.deepEqual(options.find(({ kind }) => kind === "ollama")?.models, ["local-a:latest", "local-b:latest"]);
  assert.deepEqual(options.find(({ kind }) => kind === "lmstudio")?.models, ["org/local-c"]);
  const selection = { kind: "ollama", managerModel: "local-a:latest", workerModel: "local-b:latest" };
  const { manager, worker } = await selectedSetupProfiles(selection, response);
  assert.equal(manager.model.default, "local-a:latest");
  assert.deepEqual(worker, { model: { provider: "custom", default: "local-b:latest", base_url: "http://127.0.0.1:11434/v1" } });
  await assert.rejects(selectedSetupProfiles({ ...selection, workerModel: "remote" }, response), /no longer available/);
});

test("first-run inspection reports bundled Node and leaves setup untouched until approved", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-desktop-onboarding-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const managed = join(home, "managed");
  const environment = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    PRAXIS_MANAGED_HOME: managed, PRAXIS_HERMES_BIN: join(home, "missing-hermes"), PATH: "",
  };
  const setup = (...args) => execute(process.execPath, ["scripts/desktop-setup.mjs", ...args], { env: environment });
  const inventory = JSON.parse((await setup("inspect")).stdout);
  assert.equal(inventory.nodeVersion, process.versions.node);
  assert.equal(inventory.hermesVersion, null);
  assert.equal(inventory.managerProfile, "praxis-manager");
  assert.equal(inventory.workerReady, false);
  assert.equal(inventory.localAccessReady, false);
  await assert.rejects(access(managed), { code: "ENOENT" });

  await assert.rejects(setup("apply"), /approval/i);
  await assert.rejects(access(managed), { code: "ENOENT" });
});

test("inspection reports Hermes install metadata when an isolated version probe cannot verify the launcher", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-hermes-detection-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const bin = join(home, "hermes", "bin");
  const checkout = join(home, "hermes", "hermes-agent");
  await mkdir(bin, { recursive: true });
  await mkdir(checkout);
  const launcher = join(bin, process.platform === "win32" ? "hermes.exe" : "hermes");
  // Running this fixture with --version succeeds but does not return a Hermes version.
  await copyFile(process.execPath, launcher);
  await chmod(launcher, 0o700);
  const managed = join(home, "managed");
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    PRAXIS_MANAGED_HOME: managed, PRAXIS_HERMES_BIN: launcher, PATH: "",
  };
  for (const displayVersion of ["0.23.1+1.g6ebd6d7", "0.23.3"]) {
    await writeFile(join(checkout, "install-stamp.json"), JSON.stringify({ schemaVersion: 2, displayVersion }));
    const { stdout } = await execute(process.execPath, ["scripts/desktop-setup.mjs", "inspect"], { env });
    const inventory = JSON.parse(stdout);
    assert.equal(inventory.hermesVersion, displayVersion);
    assert.equal(inventory.hermesReady, false, "install metadata alone does not qualify a launcher for reuse");
  }
  await assert.rejects(access(managed), { code: "ENOENT" });
});
