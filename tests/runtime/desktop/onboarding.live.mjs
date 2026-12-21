import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { OperationalStore } from "@praxis/state";
import { parse } from "yaml";
import { policyInstalled } from "../../../scripts/desktop/setup-policy.mjs";
import { desktopPackageRoot, enter, eventually, startDesktop } from "./fixture.mjs";
import { providerFixture, stopProcess } from "../hermes/fixture.mjs";

async function stopFixtureServices(root) {
  const marker = `PRAXIS_MANAGED_HOME=${root}`;
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const environment = await readFile(join("/proc", pid, "environ"), "utf8").catch(() => "");
    if (environment.split("\0").includes(marker)) {
      try { process.kill(Number(pid), "SIGTERM"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
}

async function enrollWorkspace(desktop, directory) {
  const section = 'section[aria-label="Workspace enrollment"]';
  await desktop.waitForText(section + " h1", "Set up your workspace");
  const form = section + ' form[aria-label="Create a workspace"]';
  const name = await desktop.element(form + ' input[maxlength="100"]');
  await name.clear();
  await name.type("Local fixture");
  const folder = await desktop.element(form + ' input[maxlength="2048"]');
  await folder.clear();
  await folder.type(join(directory, "fixture-workspace"));
  await (await desktop.element(form + ' button[type="submit"]')).click();
  const defer = section + " > button";
  await desktop.waitForText(defer, "Defer discovery");
  await eventually(() => desktop.execute("return document.querySelector(arguments[0])?.disabled === false", defer),
    "Workspace enrollment did not release its discovery controls.");
  await (await desktop.element(defer)).click();
  await desktop.waitForManagerEntry();
}

test("Linux packaged approval provisions the verified Axiom policy for a native scoped read", { timeout: 100_000 }, async (t) => {
  const { PRAXIS_DESKTOP_DEB: deb, PRAXIS_HERMES_BIN: hermes } = process.env;
  assert.ok([deb, hermes].every((file) => file && isAbsolute(file)), "Set the packaged app and pinned Hermes paths.");
  const directory = await mkdtemp(join(tmpdir(), "praxis-axiom-desktop-linux-"));
  const root = join(directory, "setup");
  const source = join(directory, "existing-hermes");
  const host = join(desktopPackageRoot(deb, directory), "usr/lib/Praxis/host");
  const node = join(host, "bin/node");
  const task = { schemaVersion: 1, id: "task_scoped_linux_axiom", title: "Linux scoped policy fixture" };
  const prompt = "Read the Linux scoped policy fixture through Praxis.";
  const reply = "The Linux named Manager read the scoped task.";
  const tool = "mcp__praxis__inspect_task";
  let observedTool = false;
  const provider = await providerFixture((call) => {
    const lastUser = call.messages.findLastIndex(({ role }) => role === "user");
    const names = call.tools?.map(({ function: item }) => item.name) ?? [];
    const respond = (content) => ({ message: { role: "assistant", content } });
    if (call.messages[lastUser]?.content !== prompt || !names.length) return respond("Fixture title");
    const results = call.messages.slice(lastUser + 1).filter(({ role }) => role === "tool");
    if (results.length) {
      observedTool = results.some(({ content }) => JSON.stringify(content).includes(task.title));
      return respond(observedTool ? reply : "The scoped read returned an unexpected result.");
    }
    const args = { taskId: task.id };
    const invoke = names.includes(tool) ? { name: tool, arguments: args }
      : { name: "tool_call", arguments: { calls: [{ name: tool, arguments: args }] } };
    return { finishReason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
      { id: "call_praxis_linux_fixture", type: "function",
        function: { name: invoke.name, arguments: JSON.stringify(invoke.arguments) } },
    ] } };
  });
  let shell;
  t.after(async () => {
    try { await stopProcess(shell); }
    finally {
      await stopFixtureServices(root);
      await provider.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  await mkdir(source);
  await writeFile(join(source, "config.yaml"), JSON.stringify({ model: {
    provider: "custom", default: "fake-model", base_url: provider.origin, api_key: "fixture-only", context_length: 128000,
  } }), { mode: 0o600 });
  const environment = {
    PATH: "/usr/local/bin:/usr/bin:/bin", HOME: directory, HERMES_HOME: source, PRAXIS_HERMES_BIN: hermes,
    PRAXIS_MANAGED_HOME: root, PRAXIS_CONFIG_FILE: join(directory, "settings.json"),
  };
  async function setup(...args) {
    const script = join(host, "setup/desktop/setup.mjs");
    const child = spawn(node, [script, ...args], { env: environment, stdio: ["pipe", "pipe", "ignore"] });
    const closed = once(child, "close");
    child.stdin.end(args.includes("--approved") ? JSON.stringify({
      kind: "existingHermes", managerModel: "fake-model", workerModel: "fake-model",
    }) : undefined);
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    assert.equal((await closed)[0], 0, "The packaged setup command must exit successfully.");
    return JSON.parse(Buffer.concat(chunks));
  }
  const inspected = await setup("inspect");
  assert.equal(inspected.axiomReady, true);
  assert.equal(inspected.hermesVersion, "0.23.5");
  assert.equal(inspected.nodeVersion, "24.22.3");
  assert.equal(inspected.localAccessReady, false);
  await assert.rejects(access(root), { code: "ENOENT" });
  const approved = await setup("apply", "--approved");
  assert.equal(approved.problem, null);
  assert.equal(approved.localAccessReady && approved.managerReady && approved.workerReady, true);
  for (const [role, profile] of [["manager", "praxis-manager"], ["worker", "praxis-worker"]]) {
    assert.equal(await policyInstalled(join(root, `hermes-${role}`, "profiles", profile, "plugins", "axiom")), true);
  }
  const authorityFile = join(root, "authority.json");
  const authority = JSON.parse(await readFile(authorityFile, "utf8"));
  const store = new OperationalStore(authority.database);
  try { store.recordTask(task); }
  finally { store.close(); }
  authority.grants.find(({ principalId }) => principalId === "principal_praxis_manager").taskIds.push(task.id);
  await writeFile(authorityFile, JSON.stringify(authority));
  const { readConnection, inspectManagedMcpStartup } = await import(join(host, "setup/desktop/setup-runtime.mjs"));
  const connection = await readConnection(root);
  const { manager, managerProfile } = connection;
  shell = spawn(node, [join(host, "app/dist/cli.js")], {
    env: { ...environment, PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0" }, stdio: ["pipe", "ignore", "ignore"],
  });
  await eventually(async () => {
    assert.equal(shell.exitCode, null, "The packaged host exited before attesting the managed service.");
    return await inspectManagedMcpStartup(root, connection) === "current";
  }, "The packaged host could not attest its managed MCP service.", 15_000);
  const runtime = new HermesRuntime({
    origin: `http://127.0.0.1:${manager.port}/p/${managerProfile}`, apiKey: manager.gateway,
  });
  await eventually(async () => (await runtime.capabilities().catch(() => null))?.submission.available,
    "The designated Manager gateway did not come up from the packaged host.", 30_000);
  const run = await runtime.submitTurn({ schemaVersion: 1, taskId: task.id, id: "session_linux_axiom_fixture" }, prompt, "linux-axiom");
  await eventually(async () => {
    const result = await runtime.inspectAssignment(run);
    return result.status === "completed" && result.output.availability === "available" && result.output.text === reply;
  }, "The native Linux named Manager did not return the scoped task.", 25_000);
  assert.ok(observedTool);
  t.diagnostic("Packaged Linux Node 24.22.3 provisioned Hermes 0.23.5 and completed a scoped MCP read through the installed policy.");
});

test("packaged first run provisions a Manager and Worker with a reused model", { timeout: 150_000 }, async (t) => {
  const deb = process.env.PRAXIS_DESKTOP_DEB;
  const hermes = process.env.PRAXIS_HERMES_BIN;
  assert.ok([deb, hermes].every((value) => value && isAbsolute(value)), "Set the packaged app and pinned Hermes paths.");
  const directory = await mkdtemp(join(tmpdir(), "praxis-desktop-onboarding-"));
  const data = join(directory, "data");
  const root = join(data, "app.praxis.desktop", "setup");
  const source = join(directory, "existing-hermes");
  const response = "The approved local Manager connection answered.";
  let observedPolicy = false;
  const provider = await providerFixture((call) => {
    const system = call.messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n");
    observedPolicy ||= system.includes("Axiom policy digest sha256:2e968204a73b3d6384af8ff0687c8126c3ef798725f4d566ccbf655151ebcc78");
    return { message: { role: "assistant", content: response } };
  });
  let desktop;
  t.after(async () => {
    await desktop?.close();
    await stopFixtureServices(root);
    await provider.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  await mkdir(source, { mode: 0o700 });
  const original = JSON.stringify({ model: {
    provider: "custom", default: "fake-model", base_url: provider.origin, api_key: "fixture-only", context_length: 128000,
  } });
  await writeFile(join(source, "config.yaml"), original, { mode: 0o600 });
  const originalAuth = JSON.stringify({ credential_pool: { "openai-codex": [
    { auth_type: "oauth", access_token: "fixture-codex-access", refresh_token: "fixture-codex-refresh" },
  ] } });
  await writeFile(join(source, "auth.json"), originalAuth, { mode: 0o600 });
  const installed = desktopPackageRoot(deb, directory);
  const binary = join(installed, "usr/bin/praxis-desktop");
  const environment = {
    HOME: directory, HERMES_HOME: source, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(directory, "config"),
    XDG_CACHE_HOME: join(directory, "cache"), PRAXIS_CONFIG_FILE: join(directory, "settings.json"),
    PRAXIS_HERMES_BIN: hermes,
  };
  desktop = await startDesktop(binary, { environment });
  await desktop.waitForText("h1", "Setup");
  await desktop.waitForText(".requirements", /Hermes Agent 0\.23\.5 is ready/);
  await desktop.waitForText(".requirements", /Codex sign-in found in your existing Hermes home/);
  await eventually(() => desktop.execute(`
    return [...document.fonts].some(face => face.family.includes('Montserrat') && face.status === 'loaded');
  `), "The packaged Setup headings did not load the bundled font.");
  await desktop.waitForText(".provider-details", /fake-model/);
  assert.equal(await desktop.execute("return document.querySelector('#setup-provider').value"), "existingHermes");
  await desktop.waitForText(".requirements", /Ready for both profiles/);
  assert.equal(await desktop.execute(`
    const requirements = document.querySelector('.requirements');
    const actions = document.querySelector('.setup-actions');
    return requirements.nextElementSibling?.tagName === 'HR' &&
      [[requirements, 4], [actions, 3]].every(([list, count]) => {
        const rows = [...list.children].map(row => row.getBoundingClientRect());
        return rows.length === count && rows.every((row, index) => index === 0 || row.top >= rows[index - 1].bottom);
      });
  `), true, "the package shows distinct requirement and setup action rows");
  const operatorHelp = '[aria-controls="setup-operator-help"]';
  await desktop.execute(`
    const explanation = document.getElementById('setup-operator-help');
    window.operatorHelpTransitions = 0;
    explanation.addEventListener('transitionend', event => {
      if (event.target === explanation && event.propertyName === 'grid-template-rows') window.operatorHelpTransitions++;
    });
  `);
  for (const [count, expanded] of [[1, "true"], [2, "false"]]) {
    await (await desktop.element(operatorHelp)).click();
    await eventually(() => desktop.execute(`
      return window.operatorHelpTransitions === arguments[0] &&
        document.querySelector(arguments[1]).getAttribute('aria-expanded') === arguments[2];
    `, count, operatorHelp, expanded), "The operator access explanation did not transition.");
  }
  await assert.rejects(access(root), { code: "ENOENT" });
  assert.equal(await desktop.execute("return document.querySelectorAll('praxis-command-bar, #main-navigation, #activity-toggle').length"), 0);

  const approval = "praxis-setup footer .primary";
  await desktop.waitForText(approval, "Approve and set up");
  assert.equal(await desktop.execute("return document.querySelector(arguments[0]).disabled", approval), false);
  await (await desktop.element(approval)).click();
  await desktop.waitForText(".setup-progress h1", "Setting up Praxis");
  assert.equal(await desktop.execute("return document.querySelector('.requirements') === null"), true);
  const complete = "praxis-setup dialog[open] button.primary";
  await eventually(() => desktop.execute("return document.querySelector(arguments[0])?.textContent.trim() === 'Go to workspace'", complete),
    "The approved Manager connection was not verified.", 60_000);
  const state = JSON.parse(await readFile(join(root, "connection.json"), "utf8"));
  assert.equal(state.prepared && state.managerModelReady && state.workerModelReady, true);
  assert.equal(new Set([state.operatorToken, state.manager.gateway, state.manager.mcp, state.worker.gateway, state.worker.mcp]).size, 5);
  assert.equal((await stat(join(root, "connection.json"))).mode & 0o077, 0);
  const authority = JSON.parse(await readFile(join(root, "authority.json"), "utf8"));
  assert.deepEqual(authority.grants.map(({ principalId, sessions, actionKinds }) => ({ principalId, sessions, actionKinds })), [
    { principalId: "principal_praxis_manager", sessions: [], actionKinds: [] },
    { principalId: "principal_praxis_worker", sessions: [], actionKinds: [] },
  ]);
  const worker = new HermesRuntime({ origin: `http://127.0.0.1:${state.worker.port}/p/praxis-worker`, apiKey: state.worker.gateway });
  await eventually(async () => (await worker.capabilities().catch(() => null))?.submission.available,
    "The approved Worker gateway did not start.", 30_000);
  assert.equal(await readFile(join(source, "config.yaml"), "utf8"), original);
  assert.equal(await readFile(join(source, "auth.json"), "utf8"), originalAuth);
  assert.equal(await desktop.execute("return document.querySelectorAll('input[type=password]').length"), 0);
  await (await desktop.element(complete)).click();
  await enrollWorkspace(desktop, directory);
  await desktop.element("#manager-context-toggle");
  const command = await desktop.element('[aria-label="Command"]');
  await command.type("Confirm the approved connection." + enter);
  await eventually(() => desktop.execute("return document.querySelector('[role=log]')?.textContent.includes(arguments[0])", response),
    "The approved Manager did not answer the local provider.");
  assert.equal(observedPolicy, true);

  await desktop.close();
  desktop = await startDesktop(binary, { environment });
  await desktop.element("#manager-context-toggle");
  assert.equal(await desktop.execute("return document.querySelectorAll('input[type=password]').length"), 0);
  t.diagnostic("Inspected before consent, reused the configured Hermes model, and generated separate local credentials. The authenticated Manager answered with Axiom policy and reopened without a token prompt.");
});

test("packaged first run reuses the shared Hermes Codex sign-in for both roles", { timeout: 150_000 }, async (t) => {
  const deb = process.env.PRAXIS_DESKTOP_DEB;
  const hermes = process.env.PRAXIS_HERMES_BIN;
  assert.ok([deb, hermes].every((value) => value && isAbsolute(value)), "Set the packaged app and pinned Hermes paths.");
  const directory = await mkdtemp(join(tmpdir(), "praxis-desktop-codex-signin-"));
  const data = join(directory, "data");
  const root = join(data, "app.praxis.desktop", "setup");
  const source = join(directory, "existing-hermes");
  const profiles = join(source, "profiles");
  const sibling = join(profiles, "ivy-fixture");
  const manager = join(profiles, "praxis-manager");
  const worker = join(profiles, "praxis-worker");
  const models = ["gpt-6.2-sol", "gpt-6.1-terra"];
  const reply = "The existing Hermes Codex sign-in answered.";
  const managerPrompt = "Check the Manager's saved sign-in.";
  const workerPrompt = "Check the Worker's saved sign-in.";
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const accessToken = `${encode({ alg: "RS256" })}.${encode({ exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
  })}.fixture`;
  const modelCalls = [];
  let responseCount = 0;
  let catalogRequests = 0;
  const provider = createServer(async (request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    if (request.headers.authorization !== `Bearer ${accessToken}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "GET" && path === "/v1/models") {
      catalogRequests++;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: models.map((id) => ({ id, object: "model" })), models: models.map((slug) => ({ slug })),
      }));
      return;
    }
    if (request.method !== "POST" || path !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks));
    const content = Array.isArray(call.input) ? call.input.findLast(({ role }) => role === "user")?.content : call.input;
    const prompt = (Array.isArray(content) ? content.map(({ text }) => text).join("") : content)?.trim();
    modelCalls.push({ prompt, model: call.model, effort: call.reasoning?.effort });
    const id = `response-${++responseCount}`;
    const item = { id: `message-${responseCount}`, type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: reply, annotations: [] }],
    };
    const frame = (event) => `data: ${JSON.stringify(event)}\n\n`;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(frame({ type: "response.created", response: { id } }));
    response.write(frame({ type: "response.output_item.added", item: { ...item, content: [], status: "in_progress" } }));
    response.write(frame({ type: "response.output_text.delta", delta: reply, item_id: item.id, output_index: 0, content_index: 0 }));
    response.write(frame({ type: "response.output_item.done", item }));
    response.end(frame({ type: "response.completed", response: { id, status: "completed", output: [item],
      usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 },
    } }));
  }).listen(0, "127.0.0.1");
  let desktop;
  t.after(async () => {
    try { await desktop?.close(); }
    finally {
      await stopFixtureServices(root);
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  await once(provider, "listening");
  await mkdir(sibling, { recursive: true, mode: 0o700 });
  const seed = new Map([
    [join(source, "auth.json"), JSON.stringify({ credential_pool: { "openai-codex": [{
      id: "fixture", label: "Fixture", priority: 0, source: "manual:device_code", auth_type: "oauth",
      access_token: accessToken, refresh_token: "fixture-refresh", base_url: `http://127.0.0.1:${provider.address().port}/v1`,
    }] } })],
    [join(source, "config.yaml"), "model:\n  provider: ollama\n  default: qwen-fixture\n"],
    [join(source, "active_profile"), "ivy-fixture\n"],
    [join(sibling, "config.yaml"), "model:\n  provider: ollama\n  default: qwen-fixture\n"],
    [join(sibling, "fixture-session"), "Existing profile session belongs to its original owner.\n"],
  ]);
  for (const [file, contents] of seed) await writeFile(file, contents, { mode: 0o600 });
  const binary = join(desktopPackageRoot(deb, directory), "usr/bin/praxis-desktop");
  const environment = {
    HOME: directory, HERMES_HOME: source, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(directory, "config"),
    XDG_CACHE_HOME: join(directory, "cache"), PRAXIS_CONFIG_FILE: join(directory, "settings.json"),
    PRAXIS_HERMES_BIN: hermes,
  };
  desktop = await startDesktop(binary, { environment });
  await desktop.waitForText("#setup-provider option[value=hermesCodex]", "Codex subscription (Hermes)");
  await desktop.execute(`
    const select = document.querySelector('#setup-provider');
    select.value = 'hermesCodex';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  `);
  await desktop.waitForText(".requirements", /Ready for both profiles/);
  await assert.rejects(access(root), { code: "ENOENT" });
  await assert.rejects(access(manager), { code: "ENOENT" });
  await assert.rejects(access(worker), { code: "ENOENT" });
  assert.equal(responseCount, 0);

  // An existing role directory must survive approval for a different set of profiles.
  await mkdir(worker);
  const occupied = join(worker, "owned-by-existing-user");
  await writeFile(occupied, "Existing Worker\n");
  const approval = "praxis-setup footer .primary";
  await eventually(() => desktop.execute("return document.querySelector(arguments[0])?.disabled === false", approval),
    "The saved Codex catalog did not finish loading.");
  assert.ok(catalogRequests > 0, "Hermes queried the saved account before profile approval");
  assert.equal(await desktop.execute("return document.getElementById('setup-model-Manager').value"), models[0]);
  assert.equal(await desktop.execute("return document.getElementById('setup-model-Worker').value"), models[1]);
  await (await desktop.element(approval)).click();
  const dialog = "praxis-setup dialog[open]";
  await desktop.waitForText(`${dialog} #setup-result-problem`, /Hermes already has a profile named praxis-worker/);
  assert.equal(await readFile(occupied, "utf8"), "Existing Worker\n");
  await assert.rejects(access(join(root, "connection.json")), { code: "ENOENT" });
  await assert.rejects(access(manager), { code: "ENOENT" });
  await rm(worker, { recursive: true });
  await desktop.waitForText(`${dialog} button`, "Back to Setup");
  await (await desktop.element(`${dialog} button`)).click();

  await (await desktop.element(approval)).click();
  const complete = `${dialog} button.primary`;
  try {
    await eventually(() => desktop.execute("return document.querySelector(arguments[0])?.textContent.trim() === 'Go to workspace'", complete),
      "The shared Codex sign-in setup was not verified.", 60_000);
  } catch (error) {
    t.diagnostic(await desktop.execute("return document.querySelector('praxis-setup dialog[open], .setup-progress, .setup-status')?.textContent.trim()"));
    throw error;
  }
  const state = JSON.parse(await readFile(join(root, "connection.json"), "utf8"));
  assert.equal(state.sharedCodexHome, source);
  assert.equal(state.prepared && state.managerModelReady && state.workerModelReady, true);
  assert.equal((await stat(join(root, "connection.json"))).mode & 0o077, 0);
  assert.equal(new Set([state.operatorToken, state.manager.gateway, state.manager.mcp, state.worker.gateway, state.worker.mcp]).size, 5);
  for (const [profile, model, effort] of [[manager, models[0], "high"], [worker, models[1], "medium"]]) {
    const config = parse(await readFile(join(profile, "config.yaml"), "utf8"));
    assert.equal(config.model.provider, "openai-codex");
    assert.equal(config.model.default, model);
    assert.equal(config.agent.reasoning_effort, effort);
    assert.equal(config.gateway.standalone, true);
    const profileEnv = await readFile(join(profile, ".env"), "utf8");
    assert.ok(!profileEnv.includes(accessToken) && !profileEnv.includes("fixture-refresh"));
    await assert.rejects(access(join(profile, "auth.json")), { code: "ENOENT" });
  }
  const workerOrigin = `http://127.0.0.1:${state.worker.port}`;
  const runtime = new HermesRuntime({ origin: `${workerOrigin}/p/praxis-worker`, apiKey: state.worker.gateway });
  await eventually(async () => (await runtime.capabilities().catch(() => null))?.submission.available,
    "The shared-sign-in Worker gateway did not start.", 30_000);
  const otherProfile = await fetch(`${workerOrigin}/p/ivy-fixture/v1/capabilities`, {
    headers: { authorization: `Bearer ${state.worker.gateway}` },
  });
  assert.equal(otherProfile.status, 404);
  const managerKey = new HermesRuntime({ origin: `${workerOrigin}/p/praxis-worker`, apiKey: state.manager.gateway });
  await assert.rejects(managerKey.capabilities(), { code: "unauthorized" });

  await (await desktop.element(complete)).click();
  await enrollWorkspace(desktop, directory);
  await desktop.element("#manager-context-toggle");
  await (await desktop.element('[aria-label="Command"]')).type(managerPrompt + enter);
  await eventually(() => desktop.execute("return document.querySelector('[role=log]')?.textContent.includes(arguments[0])", reply),
    "Manager did not answer through the shared Codex sign-in.", 35_000);
  const run = await runtime.createAssignment({ schemaVersion: 1, taskId: "task_shared_codex", id: "session_shared_codex" }, workerPrompt);
  await eventually(async () => {
    const current = await runtime.inspectAssignment(run);
    return current.status === "completed" && current.output.availability === "available" && current.output.text.includes(reply);
  }, "Worker did not answer through the shared Codex sign-in.", 35_000);
  // Hermes also makes auxiliary requests using the same prompt with its own reasoning settings.
  for (const [prompt, model, effort] of [[managerPrompt, models[0], "high"], [workerPrompt, models[1], "medium"]]) {
    assert.ok(modelCalls.some((call) => call.prompt === prompt && call.model === model && call.effort === effort));
  }

  await desktop.close();
  desktop = await startDesktop(binary, { environment });
  await desktop.element("#manager-context-toggle");
  await eventually(() => desktop.execute("return document.querySelector('[role=log]')?.textContent.includes(arguments[0])", reply),
    "The Manager transcript did not reopen through the same shared-sign-in profile.");
  for (const [file, contents] of seed) assert.equal((await readFile(file, "utf8")) === contents, true, `Preserved ${file}`);
  t.diagnostic("Both profiles answered through the one disposable Hermes Codex grant, and Praxis reopened without an operator token prompt.");
});

test("packaged Setup starts and cancels Hermes browser sign-in, then loads the signed-in account catalog", { timeout: 100_000 }, async (t) => {
  const deb = process.env.PRAXIS_DESKTOP_DEB;
  const hermes = process.env.PRAXIS_HERMES_BIN;
  assert.ok([deb, hermes].every((value) => value && isAbsolute(value)), "Set the packaged app and pinned Hermes paths.");
  const python = join(dirname(hermes), "python");
  const directory = await mkdtemp(join(tmpdir(), "praxis-desktop-codex-browser-"));
  const source = join(directory, ".hermes");
  const bin = join(directory, "bin");
  const launcher = join(bin, "hermes");
  const data = join(directory, "data");
  const setup = join(data, "app.praxis.desktop", "setup");
  const browserOpened = join(directory, "browser-opened");
  const approve = join(directory, "approve-fixture");
  const processFile = join(directory, "hermes-login-pid");
  const loginErrors = join(directory, "hermes-login-errors");
  const authFile = join(source, "auth.json");
  const token = "fixture-codex-browser-access";
  const refresh = "fixture-codex-browser-refresh";
  let modelProbes = 0;
  const provider = createServer((request, response) => {
    if (request.method === "GET" && request.url.startsWith("/v1/models?") && request.headers.authorization === `Bearer ${token}`) {
      modelProbes++;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        models: [{ slug: "gpt-6-sol", priority: 1 }, { slug: "gpt-6-luna", priority: 2 }],
      }));
    } else response.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  let desktop;
  t.after(async () => {
    try { await desktop?.close(); }
    finally {
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  await once(provider, "listening");
  await mkdir(source);
  await mkdir(bin);
  const config = "model:\n  provider: ollama\n  default: qwen-fixture\n";
  await writeFile(join(source, "config.yaml"), config);
  const patch = join(directory, "fixture-login.py");
  const pythonString = JSON.stringify;
  // The real CLI handles the callback and persistence. Only the external token exchange is replaced.
  await writeFile(patch, [
    "import os, sys",
    "from pathlib import Path",
    `sys.stderr = open(${pythonString(loginErrors)}, 'w', encoding='utf-8')`,
    "from hermes_cli import auth, auth_codex, auth_codex_browser",
    `Path(${pythonString(processFile)}).write_text(str(os.getpid()))`,
    "def no_device_code(): raise RuntimeError('The disposable fixture requires the browser callback port.')",
    "auth._codex_device_code_login = no_device_code",
    `auth_codex._codex_base_url = lambda: ${pythonString(`http://127.0.0.1:${provider.address().port}/v1`)}`,
    `auth_codex_browser._codex_browser_exchange_code = lambda code, **kwargs: {"access_token": ${pythonString(token)}, "refresh_token": ${pythonString(refresh)}}`,
    "from hermes_cli.main import main",
    "main()",
  ].join("\n"));
  await writeFile(launcher, `#!/usr/bin/python3\nimport os, sys\nos.execv(${pythonString(hermes)}, [${pythonString(hermes)}, *sys.argv[1:]])\n`, { mode: 0o700 });
  await writeFile(join(bin, "python"), [
    "#!/usr/bin/python3", "import os, sys", "args = sys.argv[1:]",
    `if '-m' in args and args[args.index('-m')+1] == 'hermes_cli.main': args = ['-I', '-u', ${pythonString(patch)}, *args[args.index('-m')+2:]]`,
    `os.execv(${pythonString(python)}, [${pythonString(python)}, *args])`, "",
  ].join("\n"), { mode: 0o700 });
  await writeFile(join(bin, "gio"), [
    `#!${process.execPath}`, "const { appendFile, access } = require('node:fs/promises');",
    "async function authorize() {",
    "  const url = new URL(process.argv[3]);",
    "  if (process.argv[2] !== 'open' || url.origin !== 'https://auth.openai.com' || url.pathname !== '/oauth/authorize') throw Error('Unexpected browser action');",
    `  await appendFile(${JSON.stringify(browserOpened)}, 'open\\n');`,
    `  if (!await access(${JSON.stringify(approve)}).then(() => true, () => false)) return;`,
    "  const callback = new URL(url.searchParams.get('redirect_uri'));",
    "  if (callback.href !== 'http://localhost:1455/auth/callback') throw Error('Unexpected Hermes callback');",
    "  callback.hostname = '127.0.0.1';",
    "  callback.searchParams.set('code', 'fixture-approval');",
    "  callback.searchParams.set('state', url.searchParams.get('state'));",
    "  const result = await fetch(callback, { signal: AbortSignal.timeout(3000) });",
    "  if (!result.ok) throw Error('The native callback refused fixture authorization');",
    "}", "authorize().catch(() => { process.exitCode = 1; });", "",
  ].join("\n"), { mode: 0o700 });
  const binary = join(desktopPackageRoot(deb, directory), "usr/bin/praxis-desktop");
  desktop = await startDesktop(binary, { environment: {
    HOME: directory, HERMES_HOME: source, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(directory, "config"),
    XDG_CACHE_HOME: join(directory, "cache"), PRAXIS_CONFIG_FILE: join(directory, "settings.json"),
    PRAXIS_HERMES_BIN: launcher, PATH: `${bin}${delimiter}${process.env.PATH}`,
  } });
  await desktop.waitForText("#setup-provider option[value=hermesCodex]", "Codex subscription (Hermes)");
  await desktop.execute(`
    const select = document.querySelector('#setup-provider');
    select.value = 'hermesCodex';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  `);
  await assert.rejects(access(authFile), { code: "ENOENT" });
  await assert.rejects(access(setup), { code: "ENOENT" });
  assert.equal(modelProbes, 0);
  const click = async (label) => {
    assert.equal(await desktop.execute(`
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === arguments[0]);
      if (button && !button.disabled) { button.click(); return true; }
      return false;
    `, label), true, `Missing enabled ${label} button.`);
  };
  await click("Sign in with ChatGPT");
  try {
    await eventually(() => access(browserOpened).then(() => true, () => false), "Hermes did not open the browser sign-in.");
  } catch (error) {
    t.diagnostic(await desktop.execute("return document.querySelector('.provider-details [role=status]')?.textContent.trim()"));
    t.diagnostic((await readFile(loginErrors, "utf8").catch(() => "Hermes did not start.")).replace(/https?:[^\s]+/g, "[URL]"));
    throw error;
  }
  const pendingPid = Number(await readFile(processFile, "utf8"));
  assert.ok(pendingPid > 1);
  await click("Cancel sign-in");
  await eventually(() => {
    try { process.kill(pendingPid, 0); return false; }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
  }, "Cancel did not stop the Hermes sign-in process.");
  await assert.rejects(access(authFile), { code: "ENOENT" });
  await writeFile(approve, "Browser fixture authorized.\n");
  await eventually(() => desktop.execute("return Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Sign in with ChatGPT' && !b.disabled)"),
    "The sign-in control did not return after canceling.");
  await click("Sign in with ChatGPT");
  await desktop.waitForText(".requirements", /Hermes is signed in to ChatGPT/);
  await eventually(() => desktop.execute("return document.getElementById('setup-model-Manager')?.value === 'gpt-6-sol'"),
    "The account catalog did not replace the unavailable Manager default.");
  assert.equal(await desktop.execute("return document.querySelector('#setup-model-Worker').value"), "gpt-6-sol");
  assert.ok(modelProbes > 0);
  const auth = JSON.parse(await readFile(authFile, "utf8"));
  assert.equal(auth.credential_pool?.["openai-codex"]?.some((row) => row.auth_type === "oauth" &&
    row.access_token === token && row.refresh_token === refresh), true);
  assert.equal(await readFile(join(source, "config.yaml"), "utf8"), config);
  await assert.rejects(access(setup), { code: "ENOENT" });
  await assert.rejects(access(join(source, "profiles", "praxis-manager")), { code: "ENOENT" });
  t.diagnostic("The real Hermes CLI owned the OAuth listener and token persistence. The packaged UI opened the browser, canceled and retried, then loaded the disposable account's model catalog.");
});
