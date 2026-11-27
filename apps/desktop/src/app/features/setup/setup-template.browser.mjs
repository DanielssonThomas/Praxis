import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const wide = { width: 1280, height: 800 };
const narrow = { width: 360, height: 620 };

function installFixture(options = {}) {
  let host = options.host ?? "starting";
  let managerConnection = options.managerConnection ?? "unconfigured";
  let retries = 0;
  let unlocks = 0;
  let settings = { manager: { profile: "praxis-manager", runtime: "hermes", model: null }, display: { autoPresent: true } };
  let inventory = options.inventory;
  let setupRequest = null;
  window.isTauri = true;
  window.setupFixture = {
    failHost() { host = "unavailable"; },
    setManagerConnection(next) { managerConnection = next; },
    settings() { return settings; },
    requests() { return { retries, unlocks }; },
    setupRequest() { return setupRequest; },
  };
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      switch (command) {
        case "setup_environment":
          return options.environment ?? { os: "linux", architecture: "x64", hostDirectory: "/usr/lib/Praxis/host" };
        case "inspect_setup":
          if (inventory) return inventory;
          throw new Error("Fixture uses manual setup");
        case "apply_setup":
          setupRequest = args.request;
          inventory = { ...inventory, hermesVersion: "0.23.3", hermesReady: true, managerReady: true,
            workerReady: setupRequest.installWorker, localAccessReady: true, provider: "ready" };
          managerConnection = "connected";
          return inventory;
        case "host_status":
          if (host === "unavailable") {
            throw { code: "host_unavailable", message: "The local Praxis host resources are missing." };
          }
          return host === "ready"
            ? { stage: "ready", nodeVersion: "24.22.3", managerConnection }
            : { stage: "starting", nodeVersion: null, retryAfterMs: 40 };
        case "retry_host":
          retries += 1;
          host = "ready";
          return null;
        case "read_settings":
          return settings;
        case "save_settings":
          settings = args.settings;
          return settings;
        case "unlock_manager":
          unlocks += 1;
          throw { code: "setup_required", message: "Configure the local operator and named Hermes manager." };
        default:
          throw new Error(`Unexpected fixture command: ${command}`);
      }
    },
  };
}

test("first run explains detected requirements and provisions only after approval", async (t) => {
  const inventory = {
    nodeVersion: "24.22.3", systemNodeVersion: "22.18.0", hermesVersion: null, hermesReady: false,
    axiomRequired: true, axiomReady: true, managerProfile: "praxis-manager", managerReady: false,
    workerProfile: "praxis-worker", workerReady: false, localAccessReady: false, provider: "reusable",
    modelCommand: null, workerModelCommand: null, manual: false, problem: null,
  };
  const page = await open(t, narrow, "setup-install-approval", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({ host: "ready", inventory })})`,
    workspaceConnected: false,
  });
  const requirements = page.getByRole("list", { name: "Praxis requirements" });
  await requirements.getByText("Node.js", { exact: true }).waitFor();
  await requirements.getByText(/Bundled 24\.22\.3/).waitFor();
  await requirements.getByText(/Install Hermes Agent/).waitFor();
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);
  await page.setViewportSize({ width: 1120, height: 760 });
  const approve = page.getByRole("button", { name: "Approve and set up" });
  const approval = await approve.boundingBox();
  await capture(page, "setup-install-approval");
  assert.ok(approval && approval.y + approval.height <= 760, "approval is in view at the default desktop size");
  await approve.click();
  await requirements.getByText(/Hermes Agent 0\.23\.3 is ready/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.setupFixture.setupRequest()), {
    approved: true, installWorker: true, reuseProvider: true,
  });
  await page.getByRole("button", { name: "Open workspace" }).waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Operator token" }).count(), 0);
  await assertLayout(page);
});

test("a disconnected native window exposes only Setup, even on saved workspace routes", async (t) => {
  const page = await open(t, narrow, "setup-only-deep-link", "#/overview", {
    initialize: `(${installFixture.toString()})({host:"ready"})`,
    workspaceConnected: false,
  });
  await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor({ timeout: 3_000 });
  for (const fragment of ["#/overview", "#/manager", "#/kanban", "#/reports", "#/settings"]) {
    await page.evaluate((fragment) => { location.hash = fragment; }, fragment);
    await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor();
    assert.equal(new URL(page.url()).hash, fragment);
    assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Activity", exact: true }).count(), 0);
    assert.equal(await page.getByRole("textbox", { name: "Command", exact: true }).count(), 0);
  }
  await page.getByRole("button", { name: "Hermes profile" }).click();
  assert.equal(await page.getByRole("link", { name: "Open Settings" }).count(), 0);
  await page.getByRole("button", { name: "Operator access" }).click();
  assert.equal(await page.getByRole("link", { name: "Open Manager" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Open workspace" }).count(), 0);
  await capture(page, "setup-only-deep-link");
});

test("Setup is centered when it fits and remains scrollable when the guide grows", async (t) => {
  const page = await open(t, wide, "setup-centered", "", {
    initialize: `(${installFixture.toString()})({host:"ready"})`, workspaceConnected: false,
  });
  await page.getByText("Node.js 24.22.3", { exact: true }).waitFor();
  const main = page.getByRole("main");
  const setup = page.locator("praxis-setup");
  const [viewport, guide] = await Promise.all([main.boundingBox(), setup.boundingBox()]);
  assert.ok(viewport && guide);
  assert.ok(Math.abs(guide.x + guide.width / 2 - viewport.x - viewport.width / 2) < 2,
    "Setup is centered across the window");
  assert.ok(Math.abs(guide.y + guide.height / 2 - viewport.y - viewport.height / 2) < 2,
    "Setup is centered between the title bar and the bottom of the window");
  await capture(page, "setup-centered");

  await page.setViewportSize({ width: 360, height: 480 });
  await page.getByRole("button", { name: "Hermes profile" }).click();
  await page.getByText("Prepare the Manager profile", { exact: true }).click();
  await page.getByText("Connect the named gateway", { exact: true }).click();
  await main.evaluate((node) => { node.scrollTop = 0; });
  const [narrowViewport, tallGuide] = await Promise.all([main.boundingBox(), setup.boundingBox()]);
  assert.ok(narrowViewport && tallGuide && tallGuide.height > narrowViewport.height);
  assert.ok(tallGuide.y >= narrowViewport.y, "the top of the tall guide stays reachable");
  const next = page.getByRole("button", { name: "Continue" });
  await next.scrollIntoViewIfNeeded();
  const button = await next.boundingBox();
  assert.ok(button && button.y + button.height <= narrowViewport.y + narrowViewport.height,
    "the last step action stays reachable by scrolling");
  await assertLayout(page);
});

test("Setup stays put after verification until the user opens the workspace, and returns on disconnect", async (t) => {
  const page = await open(t, wide, "setup-explicit-entry", "#/reports", {
    initialize: `(${installFixture.toString()})({host:"ready"})`,
    workspaceConnected: false,
  });
  await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor({ timeout: 3_000 });
  await page.getByRole("button", { name: "Operator access" }).click();
  await page.evaluate(() => window.setupFixture.setManagerConnection("unavailable"));
  await page.getByRole("button", { name: "Check connection", exact: true }).click();
  await page.getByText("The named Hermes Manager could not be verified.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Open workspace" }).count(), 0);
  await page.evaluate(() => window.setupFixture.setManagerConnection("connected"));
  await page.getByRole("button", { name: "Check connection", exact: true }).click();
  const enter = page.getByRole("button", { name: "Open workspace", exact: true });
  await enter.waitFor();
  assert.equal(new URL(page.url()).hash, "#/reports");
  assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).count(), 0);
  await enter.click();
  await page.getByRole("heading", { name: "Manager", exact: true, level: 1 }).waitFor();
  assert.equal(new URL(page.url()).hash, "#/manager");

  await page.evaluate(() => window.setupFixture.setManagerConnection("unavailable"));
  await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor({ timeout: 5_000 });
  assert.equal(new URL(page.url()).hash, "#/manager");
  assert.equal(await page.getByRole("textbox", { name: "Command", exact: true }).count(), 0);

  await page.evaluate(() => window.setupFixture.setManagerConnection("connected"));
  await page.getByRole("button", { name: "Operator access" }).click();
  await page.getByRole("button", { name: "Check connection", exact: true }).click();
  await enter.click();
  await page.getByRole("heading", { name: "Manager", exact: true, level: 1 }).waitFor();
});

for (const environment of [
  { os: "windows", architecture: "x64", hostDirectory: "C:\\Program Files\\Praxis\\host", label: "Windows", node: "bin\\node.exe" },
  { os: "linux", architecture: "x64", hostDirectory: "/usr/lib/Praxis/host", label: "Linux", node: "bin/node" },
  { os: "macos", architecture: "arm64", hostDirectory: "/Applications/Praxis.app/Contents/Resources/host", label: "macOS", node: "bin/node" },
]) {
  test(`Setup detects ${environment.label} and offers its native Manager profile installer`, async (t) => {
    const nativeEnvironment = environment.os === "windows"
      ? { ...environment, hostDirectory: "\\\\?\\" + environment.hostDirectory } : environment;
    const page = await open(t, narrow, `setup-${environment.os}`, "#/setup", {
      workspaceConnected: false,
      initialize: { content: `(${installFixture.toString()})(${JSON.stringify({ environment: nativeEnvironment })})` },
    });
    await page.getByRole("button", { name: "Hermes profile" }).click();
    await page.getByText(`Praxis detected ${environment.label} (${environment.architecture}).`, { exact: true }).waitFor({ timeout: 3_000 });
    await page.getByText("Prepare the Manager profile", { exact: true }).click();
    const command = page.locator("pre").filter({ hasText: "install-hermes-manager.mjs" });
    const text = await command.innerText();
    assert.ok(text.includes(environment.hostDirectory));
    assert.ok(text.includes(environment.node));
    assert.equal(text.startsWith("& "), environment.os === "windows");
    assert.equal(text.includes("\\\\?\\"), false);
    await assertLayout(page);
  });
}

function focused(locator) {
  return locator.evaluate((node) => node === document.activeElement);
}

async function assertLayout(page) {
  const main = page.getByRole("main");
  assert.equal(await main.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}

test("a browser without the native bridge shows only Setup", async (t) => {
  const page = await open(t, wide, "setup-browser-unavailable", "#/manager", { workspaceConnected: false });
  await page.getByRole("heading", { name: "Setup", level: 1 }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Menu" }).count(), 0);
  await page.getByText("Open the Praxis desktop app to check the local host.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry local host" }).count(), 0);
  await capture(page, "setup-browser-unavailable");
});

for (const viewport of [wide, narrow]) {
  test(`Setup guides host recovery and verifies the connection at ${viewport.width} × ${viewport.height}`, async (t) => {
    const page = await open(t, viewport, `setup-keyboard-${viewport.width}`, "", {
      initialize: installFixture, workspaceConnected: false,
    });
    await page.getByRole("heading", { name: "Setup", level: 1 }).waitFor();
    const guide = page.getByRole("region", { name: "Check the local Praxis host" });
    const status = guide.getByRole("status");
    const steps = page.getByRole("navigation", { name: "Setup steps" });
    await status.getByText("Starting the local Praxis host.", { exact: true }).waitFor();
    assert.equal(await steps.getByRole("button", { name: "Local host" }).getAttribute("aria-current"), "step");
    await page.evaluate(() => window.setupFixture.failHost());
    await status.getByText("The local Praxis host resources are missing.", { exact: true }).waitFor();
    await guide.getByText("Check the desktop installation, then retry the local host.").waitFor();
    await assertLayout(page);
    await capture(page, `setup-host-missing-${viewport.width}`);
    await guide.getByRole("button", { name: "Retry local host" }).press("Enter");
    await status.getByText("Node.js 24.22.3", { exact: true }).waitFor();
    assert.equal(await focused(status), true);
    assert.deepEqual(await page.evaluate(() => window.setupFixture.requests()), { retries: 1, unlocks: 0 });
    await capture(page, `setup-host-ready-${viewport.width}`);

    const next = page.getByRole("button", { name: "Continue" });
    await next.press("Enter");
    const profile = page.getByRole("heading", { name: "Connect a named Hermes profile" });
    await profile.waitFor();
    assert.equal(await focused(profile), true);
    assert.equal(await steps.getByRole("button", { name: "Hermes profile" }).getAttribute("aria-current"), "step");
    const name = page.getByLabel("Manager profile name");
    await name.fill("praxis-test-manager");
    await page.getByRole("button", { name: "Save profile" }).click();
    await page.getByText("Profile saved. Continue to verify the connection.").waitFor();
    assert.deepEqual(await page.evaluate(() => window.setupFixture.settings()), {
      manager: { profile: "praxis-test-manager", runtime: "hermes", model: null }, display: { autoPresent: true },
    });
    await page.getByText("Prepare the Manager profile", { exact: true }).press("Enter");
    await page.getByText(/\/usr\/lib\/Praxis\/host\/setup\/install-hermes-manager\.mjs/).waitFor();
    await page.getByText("Connect the named gateway", { exact: true }).press("Enter");
    await page.getByText("PRAXIS_HERMES_ORIGIN", { exact: true }).waitFor();
    assert.equal(await page.getByText("PRAXIS_MCP_CONFIG_FILE", { exact: true }).count(), 1,
      "the guide identifies the authority file required by the configured local host");
    assert.match(await page.getByRole("link", { name: "Axiom v1.0.0", exact: true }).getAttribute("href"), /Axiom\/releases\/tag\/v1\.0\.0$/);
    await assertLayout(page);
    await capture(page, `setup-profile-${viewport.width}`);
    await next.press("Enter");
    const access = page.getByRole("heading", { name: "Verify the Manager connection" });
    await access.waitFor();
    assert.equal(await focused(access), true);
    assert.equal(await page.getByRole("main").locator("input").count(), 0);
    await page.getByText("PRAXIS_OPERATOR_TOKEN_DIGEST", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Back", exact: true }).press("Enter");
    await profile.waitFor();
    await steps.getByRole("button", { name: "Operator access" }).press("Enter");
    await access.waitFor();
    await capture(page, `setup-operator-${viewport.width}`);
    await page.getByRole("button", { name: "Check connection", exact: true }).press("Enter");
    await page.getByText("Configure the named Hermes Manager and local operator access.", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.setupFixture.requests()), { retries: 1, unlocks: 0 });
  });
}
