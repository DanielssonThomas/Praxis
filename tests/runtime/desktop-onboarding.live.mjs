import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { desktopPackageRoot, enter, eventually, startDesktop } from "./desktop-fixture.mjs";
import { providerFixture } from "./hermes-fixture.mjs";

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
  await desktop.waitForText(".requirements", /Hermes Agent 0\.23\.3 is ready/);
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
  await eventually(() => desktop.execute("return document.querySelector('praxis-setup footer .primary')?.textContent.trim() === 'Open workspace'"),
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
  await (await desktop.element(approval)).click();
  await desktop.waitForText("#manager-lock", "Lock manager");
  const command = await desktop.element('[aria-label="Command"]');
  await command.type("Confirm the approved connection." + enter);
  await eventually(() => desktop.execute("return document.querySelector('[role=log]')?.textContent.includes(arguments[0])", response),
    "The approved Manager did not answer the local provider.");
  assert.equal(observedPolicy, true);

  await desktop.close();
  desktop = await startDesktop(binary, { environment });
  await desktop.waitForText("#manager-lock", "Lock manager");
  assert.equal(await desktop.execute("return document.querySelectorAll('input[type=password]').length"), 0);
  t.diagnostic("Inspected before consent, reused the configured Hermes model, and generated separate local credentials. The authenticated Manager answered with Axiom policy and reopened without a token prompt.");
});
