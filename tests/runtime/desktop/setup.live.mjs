import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { defaultSettings } from "@praxis/settings";
import { enter, eventually, startDesktop } from "./fixture.mjs";
import { startNamedHermesFixture } from "../hermes/named-fixture.mjs";

const profile = "praxis-desktop-setup-fixture";
const reply = "The configured named Hermes profile answered.";
const hostStatus = "#setup-host-status";
const guideHeading = "#setup-step-heading";
const operatorInput = 'form[aria-label="Open Manager"] input[type="password"]';
const digest = (token) => createHash("sha256").update(token).digest("hex");

async function command(desktop, value) {
  const field = await desktop.element('[aria-label="Command"]');
  await field.click();
  await field.clear();
  await field.type(value + enter);
}

test("packaged Setup gates the workspace through host recovery and Manager disconnect", {
  timeout: 120_000,
}, async (t) => {
  const packagePath = process.env.PRAXIS_DESKTOP_DEB;
  assert.ok(packagePath && isAbsolute(packagePath), "Set PRAXIS_DESKTOP_DEB to the absolute development package path.");
  const directory = await mkdtemp(join(tmpdir(), "praxis-desktop-setup-"));
  let desktop;
  t.after(async () => {
    try {
      await desktop?.close();
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
  const installed = join(directory, "installed");
  execFileSync("dpkg-deb", ["--extract", packagePath, installed], { timeout: 20_000 });
  const binary = join(installed, "usr/bin/praxis-desktop");
  const sidecar = join(installed, "usr/lib/Praxis/host/bin/node");
  const withheld = join(directory, "withheld-node");
  const configPath = join(directory, "settings.json");
  const authorityPath = join(directory, "authority.json");
  const defaults = defaultSettings();
  await writeFile(configPath, JSON.stringify(defaults), { mode: 0o600 });
  const operator = randomBytes(32).toString("base64url");
  await writeFile(authorityPath, JSON.stringify({
    schemaVersion: 1,
    database: join(directory, "state.sqlite"),
    grants: [{
      principalId: "principal_setup_fixture",
      tokenDigest: digest(randomBytes(32)),
      taskIds: [],
      sessions: [],
      actionKinds: [],
    }],
  }), { mode: 0o600 });
  const { origin, apiKey, stop } = await startNamedHermesFixture(t, profile,
    () => ({ message: { role: "assistant", content: reply } }));
  const environment = {
    HOME: directory, XDG_DATA_HOME: join(directory, "data"),
    XDG_CONFIG_HOME: join(directory, "config"), XDG_CACHE_HOME: join(directory, "cache"),
    PRAXIS_CONFIG_FILE: configPath, PRAXIS_HERMES_ORIGIN: origin, PRAXIS_HERMES_API_KEY: apiKey,
    PRAXIS_MCP_CONFIG_FILE: authorityPath, PRAXIS_OPERATOR_TOKEN_DIGEST: digest(operator),
  };
  const evidence = process.env.PRAXIS_DESKTOP_EVIDENCE_DIR;
  if (evidence) await mkdir(evidence, { recursive: true });

  await rename(sidecar, withheld);
  desktop = await startDesktop(binary, { environment });
  assert.equal((await desktop.handles()).length, 1);
  assert.equal(await desktop.execute("return location.protocol"), "tauri:");
  const openSetup = 'main[data-view="starting"] .page-content > button';
  await desktop.waitForText(openSetup, "Open Setup");
  await (await desktop.element(openSetup)).click();
  await desktop.waitForText("h1", "Setup");
  await desktop.waitForText("praxis-setup section > p", "Praxis detected Linux (x64).");
  assert.equal(await desktop.execute("return !document.querySelector('praxis-command-bar, #main-navigation')"), true);
  await desktop.waitForText(hostStatus, "The local Praxis host resources are missing.");
  await desktop.waitForText(".host-check p:nth-child(2)", "Check the desktop installation, then retry the local host.");
  assert.equal(await desktop.execute("return !document.querySelector('praxis-host-launch [role=status], praxis-host-launch button')"), true);
  const retry = await desktop.element(".host-check button");
  assert.equal(await retry.text(), "Retry local host");
  if (evidence) await desktop.screenshot(join(evidence, "setup-native-missing-host.png"));

  await rename(withheld, sidecar);
  await retry.click();
  try {
    await desktop.waitForText(hostStatus, /Local Praxis host ready/);
  } catch (error) {
    t.diagnostic("Observed host status after Retry was " + await (await desktop.element(hostStatus)).text());
    if (evidence) await desktop.screenshot(join(evidence, "setup-native-retry-failed.png"));
    throw error;
  }
  await desktop.waitForText(hostStatus + " span", "Node.js " + process.versions.node);
  await desktop.waitForText("h1", "Setup");
  if (evidence) await desktop.screenshot(join(evidence, "setup-native-ready-host.png"));

  await (await desktop.element("praxis-setup footer button.primary")).click();
  await desktop.waitForText(guideHeading, "Connect a named Hermes profile");
  await eventually(() => desktop.execute("return document.querySelector('#setup-profile-name')?.value === arguments[0]", defaults.manager.profile),
    "Setup did not show the configured named Manager profile.");
  const profileField = await desktop.element("#setup-profile-name");
  await profileField.clear();
  await profileField.type(profile + enter);
  await desktop.waitForText("praxis-setup .profile-form + .feedback", "Profile saved. Continue to verify the connection.");
  await (await desktop.element("praxis-setup footer button.primary")).click();
  await desktop.waitForText(guideHeading, "Verify the Manager connection");
  await desktop.waitForText(".connection-status", "The named Hermes Manager is connected.");
  assert.equal(await desktop.execute("return document.querySelectorAll('praxis-setup input').length"), 0);
  if (evidence) await desktop.screenshot(join(evidence, "setup-native-operator-access.png"));
  await desktop.waitForText("praxis-setup footer button.primary", "Open workspace");
  await (await desktop.element("praxis-setup footer button.primary")).click();
  await desktop.waitForText("h1", "Manager");
  await (await desktop.element(operatorInput)).type("invalid-fixture-operator-token" + enter);
  await desktop.waitForText("praxis-manager [role=status]", /operator token was refused/i);
  await (await desktop.element(operatorInput)).clear();
  await (await desktop.element(operatorInput)).type(operator + enter);
  await desktop.element("#manager-context-toggle");
  await desktop.waitForText("#manager-start", "What are we working on?");
  if (evidence) await desktop.screenshot(join(evidence, "setup-native-manager-unlocked.png"));
  await command(desktop, "Check the configured fixture.");
  await eventually(() => desktop.execute(
    "return Array.from(document.querySelectorAll('[role=log] li')).some(node => node.textContent.includes(arguments[0]))",
    reply,
  ), "The configured named Hermes profile did not answer after the Setup handoff.");
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
    ...defaults, manager: { ...defaults.manager, profile },
  });
  const workspaceHash = await desktop.execute("return location.hash");
  await stop();
  await desktop.waitForText("h1", "Setup");
  assert.equal(await desktop.execute("return location.hash"), workspaceHash);
  assert.equal(await desktop.execute("return !document.querySelector('praxis-command-bar, #main-navigation, #activity-toggle')"), true);
  if (evidence) await desktop.screenshot(join(evidence, "setup-native-manager-disconnected.png"));
  const webkit = execFileSync("pkg-config", ["--modversion", "webkit2gtk-4.1"], { encoding: "utf8" }).trim();
  const viewport = await desktop.execute("return [innerWidth, innerHeight]");
  t.diagnostic(`Linux x64 WebKitGTK ${webkit}, Wry ${desktop.capabilities.browserVersion}, ${viewport.join(" × ")}.`);
  t.diagnostic("Setup recovered the bundled Node host, saved the selected profile, and verified the named gateway before workspace entry. Operator refusal and an authenticated Hermes turn passed. Stopping the gateway restored Setup with the same URL.");
});
