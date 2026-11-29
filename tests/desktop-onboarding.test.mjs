import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import { defaultSettings } from "@praxis/settings";
import { hermesPython, resolveHermesExecutable } from "../scripts/desktop-setup-hermes.mjs";
import { detectHermesCodexSignIn, hostedModelCatalog, selectedSetupProfiles, setupProviderOptions } from "../scripts/desktop-setup-providers.mjs";
import { prepareManagerAccess } from "../scripts/desktop-setup-runtime.mjs";

const execute = promisify(execFile);

test("approved Setup recovers an empty marker left before an interrupted owner publication", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "praxis-setup-interrupted-")));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const managed = join(directory, "managed");
  const config = join(directory, "settings.json");
  const lock = join(managed, ".setup.lock");
  await mkdir(managed);
  const settings = defaultSettings();
  await writeFile(config, JSON.stringify({ ...settings, policy: { ...settings.policy, axiomEnabled: false } }));
  await writeFile(lock, "");
  const abandoned = new Date(Date.now() - 60_000);
  await utimes(lock, abandoned, abandoned);
  const child = execFile(process.execPath, ["scripts/desktop-setup.mjs", "apply", "--approved"], {
    env: {
      SystemRoot: process.env.SystemRoot, PATH: "", HOME: directory, USERPROFILE: directory, LOCALAPPDATA: directory,
      HERMES_HOME: directory, PRAXIS_MANAGED_HOME: managed, PRAXIS_CONFIG_FILE: config,
    },
  });
  const chunks = [];
  child.stdin.end("null");
  for await (const chunk of child.stdout) chunks.push(chunk);
  assert.equal(JSON.parse(chunks.join("")).problem, "Choose a model provider for the Manager and Worker.");
  await assert.rejects(access(lock), { code: "ENOENT" });
});

test("simultaneous stale recovery cannot remove a newly acquired Setup claim", { timeout: 20_000 }, async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "praxis-setup-lock-race-")));
  const managed = join(directory, "managed");
  const config = join(directory, "settings.json");
  const lock = join(managed, ".setup.lock");
  const preload = join(directory, "reclaim-fence.mjs");
  const children = [];
  t.after(async () => {
    for (const child of children) child.kill();
    await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  await mkdir(managed);
  const settings = defaultSettings();
  await writeFile(config, JSON.stringify({ ...settings, policy: { ...settings.policy, axiomEnabled: false } }));
  await writeFile(lock, "");
  const abandoned = new Date(Date.now() - 60_000);
  await utimes(lock, abandoned, abandoned);
  await writeFile(preload, `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    const { PRAXIS_TEST_DIR: base, PRAXIS_TEST_LOCK: lock, PRAXIS_TEST_CHILD: child } = process.env;
    const originalRm = fs.rm;
    const originalLink = fs.link;
    let reclaimed = false;
    async function wait(name) {
      for (let attempt = 0; attempt < 500; attempt++) {
        if (await fs.access(join(base, name)).then(() => true, () => false)) return;
        await delay(20);
      }
      throw new Error("The stale lock fixture did not release " + name);
    }
    fs.rm = async (file, options) => {
      if (file === lock && !reclaimed) {
        reclaimed = true;
        await fs.writeFile(join(base, "ready-" + child), "");
        await wait("release-" + child);
      }
      return originalRm(file, options);
    };
    fs.link = async (source, destination) => {
      await originalLink(source, destination);
      if (destination === lock && child === "first") {
        await fs.writeFile(join(base, "published"), "");
        await wait("finish");
      }
    };
    syncBuiltinESMExports();
  `);
  async function marker(name, finished = () => false) {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (finished() || await access(join(directory, name)).then(() => true, () => false)) return;
      await delay(20);
    }
    throw new Error("The stale lock fixture did not reach " + name);
  }
  function apply(childName) {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [
        "--import", pathToFileURL(preload).href, "scripts/desktop-setup.mjs", "apply", "--approved",
      ], {
        env: {
          SystemRoot: process.env.SystemRoot, PATH: "", HOME: directory, USERPROFILE: directory, LOCALAPPDATA: directory,
          HERMES_HOME: directory, PRAXIS_MANAGED_HOME: managed, PRAXIS_CONFIG_FILE: config,
          PRAXIS_TEST_DIR: directory, PRAXIS_TEST_LOCK: lock, PRAXIS_TEST_CHILD: childName,
        },
      }, (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout).problem));
      children.push(child);
      child.stdin.end("null");
    });
  }

  const first = apply("first");
  await marker("ready-first");
  const second = apply("second");
  let secondFinished = false;
  void second.then(() => { secondFinished = true; }, () => { secondFinished = true; });
  await marker("ready-second", () => secondFinished);
  await writeFile(join(directory, "release-first"), "");
  await marker("published");
  await writeFile(join(directory, "release-second"), "");
  try {
    assert.match(await second, /^Setup is already running/);
  } finally {
    await writeFile(join(directory, "finish"), "");
    await first;
  }
});

test("the managed Manager inherits native tool choices and live skill roots from the Hermes profile", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-manager-access-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "hermes");
  const profile = join(home, "profiles", "praxis-manager");
  const settings = join(profile, "config.yaml");
  const sourceFile = join(home, "config.yaml");
  const source = {
    platform_toolsets: { cli: ["terminal", "skills", "mcp-fixture"] },
    agent: { disabled_toolsets: ["browser"] },
    mcp_servers: { fixture: { url: "http://127.0.0.1:49281/mcp", headers: { Authorization: "Bearer \${HERMES_FIXTURE_KEY}" } } },
    skills: { disabled: ["unavailable-fixture"] },
  };
  const sourceText = JSON.stringify(source);
  await mkdir(profile, { recursive: true });
  await writeFile(sourceFile, sourceText);
  await writeFile(join(home, ".env"), 'HERMES_FIXTURE_KEY="local-fixture"\nAPI_SERVER_ENABLED=true\n');
  await writeFile(settings, JSON.stringify({
    model: { provider: "openai-codex", default: "selected" },
    mcp_servers: { praxis: { url: "http://127.0.0.1:3211/mcp" } },
  }));
  await writeFile(join(profile, ".env"), 'PRAXIS_MCP_TOKEN="managed-fixture"\n');
  await prepareManagerAccess(root, { sharedCodexHome: home, managerProfile: "praxis-manager" });
  const result = parse(await readFile(settings, "utf8"));
  assert.deepEqual(result.platform_toolsets.api_server, ["terminal", "skills", "mcp-fixture", "kanban"]);
  assert.deepEqual(result.agent.disabled_toolsets, ["browser"]);
  assert.deepEqual(result.mcp_servers, {
    praxis: { url: "http://127.0.0.1:3211/mcp" }, fixture: source.mcp_servers.fixture,
  });
  assert.deepEqual(result.skills, {
    disabled: ["unavailable-fixture"], external_dirs: [join(home, "skills")],
  });
  assert.deepEqual(result.model, { provider: "openai-codex", default: "selected" });
  assert.equal(await readFile(sourceFile, "utf8"), sourceText);
  const environment = await readFile(join(profile, ".env"), "utf8");
  assert.match(environment, /HERMES_FIXTURE_KEY="local-fixture"/);
  assert.match(environment, /PRAXIS_MCP_TOKEN="managed-fixture"/);
  assert.doesNotMatch(environment, /API_SERVER_ENABLED/);
  result.platform_toolsets.api_server = [];
  await writeFile(settings, JSON.stringify(result));
  await writeFile(sourceFile, JSON.stringify({ ...source, mcp_servers: {} }));
  await prepareManagerAccess(root, { sharedCodexHome: home, managerProfile: "praxis-manager" });
  const refreshed = parse(await readFile(settings, "utf8"));
  assert.deepEqual(refreshed.platform_toolsets.api_server, []);
  assert.deepEqual(Object.keys(refreshed.mcp_servers), ["praxis"]);
  assert.doesNotMatch(await readFile(join(profile, ".env"), "utf8"), /HERMES_FIXTURE_KEY/);
});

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
    managerEffort: "high", workerEffort: "medium", models: [
      { id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "gpt-6.1-terra", efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
    ], credentialDetected: true,
  });
  assert.deepEqual(missing.providers.find(({ kind }) => kind === "anthropic"), {
    kind: "anthropic", managerModel: "claude-opus-5-5", workerModel: "claude-sonnet-5-5",
    managerEffort: "high", workerEffort: "medium", models: [
      { id: "claude-opus-5-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "claude-sonnet-5-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
    ], credentialDetected: false,
  });

  await writeFile(join(home, "config.yaml"), "model:\n  default: saved-model\n  provider: anthropic\nagent:\n  reasoning_effort: high\n");
  assert.ok(!(await inspect()).providers.some(({ kind }) => kind === "existingHermes"));
  await writeFile(join(home, ".env"), "ANTHROPIC_API_KEY=hermes-key-fixture\n");
  const configured = await inspect();
  assert.deepEqual(configured.providers.find(({ kind }) => kind === "existingHermes"), {
    kind: "existingHermes", managerModel: "saved-model", workerModel: "saved-model",
    managerEffort: "high", workerEffort: "high", models: [{ id: "saved-model", efforts: ["high"] }], credentialDetected: true,
  });
  assert.equal(configured.providers.find(({ kind }) => kind === "anthropic").credentialDetected, true);
  await assert.rejects(access(managed), { code: "ENOENT" });
});

test("setup offers the shared Hermes Codex sign-in separately from API keys and local models", async (t) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "praxis-codex-signin-"));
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
  const signedOut = await inspect();
  assert.equal(signedOut.hermesCodexSignIn, false);
  assert.equal(signedOut.providers.find(({ kind }) => kind === "hermesCodex")?.credentialDetected, false,
    "the subscription can be selected before Hermes has a saved grant");

  const auth = join(home, "auth.json");
  const oauth = JSON.stringify({ credential_pool: { "openai-codex": [{ auth_type: "oauth", ...credentials }] } });
  await writeFile(auth, oauth);
  assert.equal((await inspect()).hermesCodexSignIn, false, "Praxis relies on the native status instead of reading tokens itself");
  await writeFile(join(home, "config.yaml"), "model:\n  default: gpt-6.2-sol\n  provider: openai-codex\n");
  const previousHome = process.env.HERMES_HOME;
  t.after(() => { if (previousHome === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = previousHome; });
  process.env.HERMES_HOME = home;
  const sharedSignIn = await detectHermesCodexSignIn(async (profile, owner) => profile === home && owner === home);
  assert.deepEqual(sharedSignIn, { found: true, sharedHome: home });
  const options = await setupProviderOptions(async () => new Response(null, { status: 404 }), sharedSignIn.sharedHome);
  assert.deepEqual(options.find(({ kind }) => kind === "hermesCodex"), {
    kind: "hermesCodex", managerModel: "gpt-6.2-sol", workerModel: "gpt-6.1-terra",
    managerEffort: "high", workerEffort: "medium", models: [
      { id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "gpt-6.1-terra", efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
    ], credentialDetected: true,
  });
  assert.ok(!options.some(({ kind }) => kind === "existingHermes"));
  assert.equal(await readFile(auth, "utf8"), oauth);
  await assert.rejects(access(managed), { code: "ENOENT" });

  const named = join(home, "profiles", "active-work");
  await mkdir(named, { recursive: true });
  process.env.HERMES_HOME = named;
  assert.deepEqual(await detectHermesCodexSignIn(async (profile) => profile === home), sharedSignIn);
  process.env.HERMES_HOME = home;
  await writeFile(join(home, "active_profile"), "active-work\n");
  await writeFile(join(named, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens: credentials } } }));
  const privateSignIn = await detectHermesCodexSignIn(async (profile, owner) => profile === named && owner === home);
  assert.deepEqual(privateSignIn, { found: true, sharedHome: undefined }, "a private grant is not shared by sibling profiles");
});

test("hosted setup checks both role models against the selected provider and plans separate profiles", async () => {
  for (const [kind, origin, managerModel, workerModel, keyName] of [
    ["openai", "https://api.openai.com", "gpt-6.2-sol", "gpt-6.1-terra", "OPENAI_API_KEY"],
    ["anthropic", "https://api.anthropic.com", "claude-opus-5-5", "claude-sonnet-5-5", "ANTHROPIC_API_KEY"],
  ]) {
    const selection = { kind, managerModel, workerModel, managerEffort: "xhigh", workerEffort: "low", apiKey: "fixture-provider-key" };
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
    for (const [role, model, effort] of [["manager", managerModel, "xhigh"], ["worker", workerModel, "low"]]) {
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

test("hosted catalogs return the account’s text models and published reasoning levels", async () => {
  const openai = await hostedModelCatalog("openai", "fixture-key", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/models");
    assert.equal(init.headers.authorization, "Bearer fixture-key");
    assert.equal(init.redirect, "error");
    return Response.json({ data: [{ id: "gpt-6.1-terra" }, { id: "gpt-6.2-sol" }, { id: "gpt-image-2" }] });
  });
  assert.deepEqual(openai.map(({ id }) => id), ["gpt-6.1-terra", "gpt-6.2-sol"]);
  assert.ok(openai[0].efforts.includes("none") && !openai[1].efforts.includes("none"));
  const claude = await hostedModelCatalog("anthropic", "fixture-key", async (url, init) => {
    assert.equal(new URL(url).origin, "https://api.anthropic.com");
    assert.equal(init.headers["x-api-key"], "fixture-key");
    const next = new URL(url).searchParams.get("after_id");
    if (!next) return Response.json({ data: [{ id: "claude-opus-5-5", capabilities: { effort: {
      supported: true, low: { supported: true }, max: { supported: true },
    } } }], has_more: true, last_id: "claude-opus-5-5" });
    assert.equal(next, "claude-opus-5-5");
    return Response.json({ data: [{ id: "claude-sonnet-5-5", capabilities: { effort: { supported: false } } }], has_more: false });
  });
  assert.deepEqual(claude, [{ id: "claude-opus-5-5", efforts: ["low", "max"] }, { id: "claude-sonnet-5-5", efforts: [] }]);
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
  assert.deepEqual(options.find(({ kind }) => kind === "ollama")?.models.map(({ id }) => id), ["local-a:latest", "local-b:latest"]);
  assert.deepEqual(options.find(({ kind }) => kind === "lmstudio")?.models.map(({ id }) => id), ["org/local-c"]);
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
  assert.equal(inventory.hermesMinimumVersion, "0.23.5");
  assert.equal(inventory.hermesUpdateRequired, false);
  assert.equal(inventory.managerProfile, "praxis-manager");
  assert.equal(inventory.workerReady, false);
  assert.equal(inventory.localAccessReady, false);
  await assert.rejects(access(managed), { code: "ENOENT" });

  await assert.rejects(setup("apply"), /approval/i);
  await assert.rejects(setup("prepare-codex"), /approval/i);
  await assert.rejects(access(managed), { code: "ENOENT" });
});

test("inspection accepts verified Hermes releases at or above 0.23.5", { skip: process.platform === "win32" }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-hermes-minimum-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const managed = join(home, "managed");
  const launcher = join(home, "hermes");
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    PRAXIS_MANAGED_HOME: managed, PRAXIS_HERMES_BIN: launcher, PATH: "",
  };
  for (const [version, ready] of [
    ["0.23.5", true], ["0.23.10", true], ["0.24.0", true], ["0.23.5+1.g6ebd6d7", true],
    ["0.23.4", false], ["0.23.5-rc.1+build.1", false],
  ]) {
    await writeFile(launcher, `#!/bin/sh\nprintf '%s\\n' 'Hermes Agent v${version}'\n`, { mode: 0o700 });
    const { stdout } = await execute(process.execPath, ["scripts/desktop-setup.mjs", "inspect"], { env });
    const inventory = JSON.parse(stdout);
    assert.equal(inventory.hermesVersion, version);
    assert.equal(inventory.hermesReady, ready, `Hermes ${version} readiness`);
    assert.equal(inventory.hermesUpdateRequired, !ready, `Hermes ${version} version warning`);
  }
  await assert.rejects(access(managed), { code: "ENOENT" });
});

test("inspection identifies unstamped portable Hermes releases by their pinned archive", { skip: process.platform === "win32" }, async (t) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "praxis-hermes-archive-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const managed = join(home, "managed");
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    PRAXIS_MANAGED_HOME: managed, PATH: "",
  };
  for (const [revision, version, ready] of [
    ["caafe5389ae585ef77387a962aee05b1bcf17029", "0.23.3", false],
    ["a428f5344f777ccafe389c79d5b09384abef1437", "0.23.5", true],
  ]) {
    const bin = join(managed, "hermes-runtime-fixture", "source", `hermes-agent-${revision}`, ".venv", "bin");
    const binary = join(bin, "hermes");
    await mkdir(bin, { recursive: true });
    await writeFile(binary, "#!/bin/sh\nprintf '%s\\n' 'Hermes Agent vunknown'\n", { mode: 0o700 });
    await writeFile(join(managed, "hermes-runtime.json"), JSON.stringify({ binary }));
    const { stdout } = await execute(process.execPath, ["scripts/desktop-setup.mjs", "inspect"], { env });
    const inventory = JSON.parse(stdout);
    assert.equal(inventory.hermesVersion, version);
    assert.equal(inventory.hermesReady, ready);
    assert.equal(inventory.hermesUpdateRequired, !ready);
  }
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
  for (const [displayVersion, updateRequired] of [["0.23.4+1.g6ebd6d7", true], ["0.23.5", false], ["0.23.10", false]]) {
    await writeFile(join(checkout, "install-stamp.json"), JSON.stringify({ schemaVersion: 2, displayVersion }));
    const { stdout } = await execute(process.execPath, ["scripts/desktop-setup.mjs", "inspect"], { env });
    const inventory = JSON.parse(stdout);
    assert.equal(inventory.hermesVersion, displayVersion);
    assert.equal(inventory.hermesReady, false, "install metadata alone does not qualify a launcher for reuse");
    assert.equal(inventory.hermesUpdateRequired, updateRequired);
  }
  await assert.rejects(access(managed), { code: "ENOENT" });
});

test("Hermes helpers use the current PM interpreter behind a saved launcher with a separate profile", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-hermes-pm-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const windows = process.platform === "win32";
  const profile = join(root, "praxis", "hermes-manager");
  const home = join(root, "hermes");
  const checkout = join(home, "hermes-agent");
  const bin = join(home, "bin");
  const launcher = join(bin, windows ? "hermes.exe" : "hermes");
  await Promise.all([profile, checkout, bin].map((path) => mkdir(path, { recursive: true })));
  await writeFile(launcher, "fixture");
  const key = createHash("sha256").update(await realpath(checkout)).digest("hex").slice(0, 16);
  const install = join(home, "installs", key);
  for (const name of ["first", "updated"]) {
    const environment = join(install, "environments", name);
    const commands = join(environment, windows ? "Scripts" : "bin");
    const python = join(commands, windows ? "python.exe" : "python");
    const executable = join(commands, windows ? "hermes.exe" : "hermes");
    await mkdir(commands, { recursive: true });
    await writeFile(python, "fixture");
    // Restoration resolves the committed path without running a second version probe.
    await writeFile(executable, "fixture");
    await writeFile(join(install, "facts.json"), JSON.stringify({ packages: { venv: { environment } } }));
    assert.equal(await hermesPython(profile, [launcher]), python);
    assert.equal(await resolveHermesExecutable(launcher), windows ? executable : launcher);
  }
});
