import assert from "node:assert/strict";
import { test } from "node:test";
import { installManagerFixture } from "../manager/manager-browser-fixture.mjs";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function commandField(page) {
  return page.getByRole("textbox", { name: "Command", exact: true });
}

async function command(page, value) {
  await commandField(page).fill(value);
  await commandField(page).press("Enter");
}

async function heading(page, name) {
  await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
}

async function unlockManager(page) {
  const form = page.getByRole("form", { name: "Open Manager" });
  await form.getByLabel("Operator token").fill("test-operator");
  await form.getByRole("button", { name: "Open manager", exact: true }).click();
  await page.locator("#manager-context-toggle").waitFor();
}

async function assertLayout(page) {
  const [menu, workspace, form] = await Promise.all([
    page.getByRole("banner").boundingBox(),
    page.getByRole("main").boundingBox(),
    page.getByRole("form", { name: "Command bar" }).boundingBox(),
  ]);
  assert.ok(menu && workspace && form);
  assert.ok(menu.y + menu.height <= workspace.y, "header and workspace do not overlap");
  assert.ok(workspace.y + workspace.height <= form.y, "workspace and command bar do not overlap");
  assert.ok(form.y + form.height <= page.viewportSize().height, "command bar fits in the viewport");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}

async function assertPageCentered(page, view) {
  await heading(page, view);
  const placement = await page.locator(`praxis-${view.toLowerCase()}`).evaluate((element) => {
    const main = element.closest("main");
    const view = element.getBoundingClientRect();
    const status = main.querySelector("praxis-host-launch")?.getBoundingClientRect();
    return {
      center: view.left + view.width / 2,
      midpoint: main.getBoundingClientRect().left + main.clientWidth / 2,
      width: view.width,
      statusOffset: status && status.left - view.left,
    };
  });
  assert.ok(Math.abs(placement.center - placement.midpoint) < 2,
    `${view} stays centered in the available workspace`);
  assert.ok(placement.width <= 1_536, `${view} has a readable width on a wide window`);
  if (placement.statusOffset !== undefined) {
    assert.ok(Math.abs(placement.statusOffset) < 2, `${view} and the host status share a content edge`);
  }
}

test("pages share a centered content area on wide windows and between open panels", async (t) => {
  const page = await open(t, { width: 2560, height: 1080 }, "centered-pages");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await assertPageCentered(page, "Manager");
  for (const view of ["Overview", "Kanban", "Reports", "Settings", "Setup"]) {
    await command(page, `/${view.toLowerCase()}`);
    await assertPageCentered(page, view);
  }

  await command(page, "/overview");
  await heading(page, "Overview");
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("navigation", { name: "Main navigation" }).waitFor();
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await page.getByRole("complementary", { name: "Activity" }).waitFor();
  await assertPageCentered(page, "Overview");
  await assertLayout(page);
  await capture(page, "centered-pages-with-panels");
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 360, height: 620 }]) {
  test(`menu keyboard access and permanent shell layout at ${viewport.width} × ${viewport.height}`, async (t) => {
    const page = await open(t, viewport, `menu-${viewport.width}`);
    const menu = page.getByRole("button", { name: "Menu" });
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await heading(page, "Manager");
    await assertLayout(page);
    assert.equal(await page.getByRole("group", { name: "Window controls" }).count(), 1);
    await capture(page, "shell-default-" + viewport.width);
    await page.keyboard.press("Tab");
    assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
    assert.equal(await menu.evaluate((node) => getComputedStyle(node).outlineStyle), "solid");
    assert.ok((await menu.boundingBox()).x < 40, "the compact Menu sits at the top left");
    await page.keyboard.press("Enter");
    await nav.waitFor();
    await nav.evaluate((node) => Promise.all(node.parentElement.getAnimations().map(({ finished }) => finished)));
    assert.equal(await menu.getAttribute("aria-expanded"), "true");
    await assertLayout(page);
    assert.ok(await nav.getByRole("group", { name: "Workspace" }).getByRole("link", { name: "Manager" }).isVisible());
    assert.ok(await nav.getByRole("group", { name: "Configuration" }).getByRole("link", { name: "Settings" }).isVisible());
    assert.equal(await nav.evaluate((node) => node.scrollWidth <= node.clientWidth), true, "the rail fits its viewport");
    const [rail, content] = await Promise.all([nav.boundingBox(), page.getByRole("main").boundingBox()]);
    const railIsLeft = rail.x + rail.width <= content.x;
    const railIsAbove = rail.y + rail.height <= content.y;
    assert.ok(railIsLeft || railIsAbove, "the open rail leaves workspace controls uncovered");
    await capture(page, "shell-menu-open-" + viewport.width);
    await menu.press("ArrowDown");
    assert.equal(await nav.getByRole("link", { name: "Manager" }).evaluate((node) => node === document.activeElement), true);
    assert.equal(await nav.getByRole("link", { name: "Manager" }).getAttribute("aria-current"), "page");
    await page.keyboard.press("Escape");
    await nav.waitFor({ state: "hidden" });
    assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
    await menu.press("Enter");
    await nav.getByRole("link", { name: "Overview" }).press("Enter");
    await heading(page, "Overview");
    await nav.waitFor({ state: "hidden" });
    assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
    await assertLayout(page);
  });

  test("local slash suggestions and keyboard selection at " + viewport.width + " × " + viewport.height, async (t) => {
    const page = await open(t, viewport, "composer-suggestions-" + viewport.width);
    await heading(page, "Manager");
    const field = commandField(page);
    const suggestions = page.getByRole("listbox", { name: "Command suggestions" });
    await field.fill("/");
    await suggestions.getByRole("option", { name: /\/help.*\/h/ }).waitFor();
    await field.press("ArrowDown");
    const option = suggestions.getByRole("option", { selected: true });
    await option.waitFor();
    assert.equal(await field.getAttribute("aria-activedescendant"), await option.getAttribute("id"));
    await assertLayout(page);
    await capture(page, "shell-suggestions-" + viewport.width);
    await field.press("Escape");
    await suggestions.waitFor({ state: "hidden" });
    assert.equal(await field.inputValue(), "/");
    assert.equal(await field.evaluate((node) => node === document.activeElement), true);
    await field.fill("/o");
    await suggestions.getByRole("option", { name: /\/overview.*\/o/ }).waitFor();
    await field.press("ArrowDown");
    await field.press("Enter");
    await heading(page, "Overview");
    assert.equal(await field.inputValue(), "");
    assert.equal(await field.evaluate((node) => node === document.activeElement), true);
    await field.fill("/he");
    await suggestions.getByRole("option", { name: /\/help.*\/h/ }).click();
    await page.getByText(/\/manager.*\/overview.*\/help/).waitFor();
    assert.equal(await field.evaluate((node) => node === document.activeElement), true);
  });
}

function installWindowFixture({ deferredDecorations = false } = {}) {
  let deliverDecorations;
  let rejectDecorations;
  const decorations = deferredDecorations ? new Promise((resolve, reject) => {
    deliverDecorations = resolve;
    rejectDecorations = () => reject(new Error("Window decoration state unavailable"));
  }) : false;
  window.isTauri = true;
  let maximized = false;
  let hidden = false;
  const actions = [];
  window.windowFixture = {
    actions,
    deliverDecorations,
    rejectDecorations,
    checks: 0,
    decorationReads: 0,
    setHidden(value) {
      hidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    },
  };
  Object.defineProperty(document, "hidden", { get: () => hidden });
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      if (command === "host_status") {
        window.windowFixture.checks += 1;
        return { stage: "ready", nodeVersion: "24.22.3" };
      }
      if (command === "plugin:window|is_decorated") {
        window.windowFixture.decorationReads += 1;
        return decorations;
      }
      if (command === "plugin:window|is_maximized") return maximized;
      if (["toggle_maximize", "minimize", "close"].some((action) => command === "plugin:window|" + action)) {
        if (command.endsWith("toggle_maximize")) maximized = !maximized;
        actions.push({ command, label: args.label });
      }
    },
  };
}

test("the native header has dark, keyboard-accessible window controls at minimum width", async (t) => {
  const page = await open(t, { width: 360, height: 620 }, "native-window-controls", "", { initialize: installWindowFixture });
  const header = page.getByRole("banner");
  const controls = header.getByRole("group", { name: "Window controls" });
  const dragArea = header.locator("[data-tauri-drag-region]");
  await dragArea.waitFor();
  await controls.waitFor();
  assert.equal(await controls.locator("[data-tauri-drag-region]").count(), 0);
  assert.equal(await header.evaluate((node) => getComputedStyle(node).colorScheme), "dark");
  await assertLayout(page);
  await controls.getByRole("button", { name: "Maximize window" }).press("Enter");
  await controls.getByRole("button", { name: "Restore window" }).press("Enter");
  await controls.getByRole("button", { name: "Maximize window" }).waitFor();
  await controls.getByRole("button", { name: "Minimize window" }).click();
  await controls.getByRole("button", { name: "Close window" }).click();
  assert.deepEqual(await page.evaluate(() => window.windowFixture.actions), [
    "toggle_maximize", "toggle_maximize", "minimize", "close",
  ].map((action) => ({ command: "plugin:window|" + action, label: "main" })));
  await capture(page, "native-dark-window-controls");
});

test("a decorated native window leaves window controls and dragging to the OS", async (t) => {
  const page = await open(t, { width: 360, height: 620 }, "system-window-controls", "", {
    initialize: installWindowFixture,
    initializeArg: { deferredDecorations: true },
  });
  const header = page.getByRole("banner");
  const controls = header.getByRole("group", { name: "Window controls" });
  await heading(page, "Manager");
  await page.waitForFunction(() => window.windowFixture.decorationReads === 1);
  assert.equal(await controls.count(), 1, "custom controls work while the window state is pending");
  await page.evaluate(() => window.windowFixture.deliverDecorations(true));
  await controls.waitFor({ state: "detached" });
  assert.equal(await header.locator("[data-tauri-drag-region]").count(), 0);
  await assertLayout(page);
});

for (const { platform, userAgent, customControls } of [
  { platform: "macOS", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", customControls: 0 },
  { platform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", customControls: 1 },
  { platform: "Linux", userAgent: "Mozilla/5.0 (X11; Linux x86_64)", customControls: 1 },
]) {
  test(`window controls use the ${platform} default when decoration state is unavailable`, async (t) => {
    const page = await open(t, { width: 360, height: 620 }, `window-controls-${platform}`, "", {
      initialize: installWindowFixture,
      initializeArg: { deferredDecorations: true },
      userAgent,
    });
    const header = page.getByRole("banner");
    const controls = header.getByRole("group", { name: "Window controls" });
    await heading(page, "Manager");
    await page.waitForFunction(() => window.windowFixture.decorationReads === 1);
    assert.equal(await controls.count(), customControls, "the platform default applies while the query is pending");
    await page.evaluate(() => {
      window.windowFixture.rejectDecorations();
      return new Promise((resolve) => requestAnimationFrame(resolve));
    });
    assert.equal(await controls.count(), customControls, "a rejected query preserves the platform default");
    assert.equal(await header.locator("[data-tauri-drag-region]").count(), customControls);
  });
}

test("the ready host avoids rapid checks and refreshes as soon as the window returns", async (t) => {
  const page = await open(t, { width: 1120, height: 760 }, "host-check-visibility", "#/overview", { initialize: installWindowFixture });
  await page.getByText("Local Praxis host ready.", { exact: true }).waitFor();
  const checks = () => page.evaluate(() => window.windowFixture.checks);
  const first = await checks();
  await page.waitForTimeout(1_050);
  assert.equal(await checks(), first, "a ready host should not be checked several times per second");
  await page.evaluate(() => window.windowFixture.setHidden(true));
  await page.waitForTimeout(3_250);
  assert.equal(await checks(), first, "a hidden window should not check the host");
  await page.evaluate(() => window.windowFixture.setHidden(false));
  await page.waitForFunction((count) => window.windowFixture.checks > count, first, { timeout: 1_000 });
});

test("a verified older Manager service explains the safe next step until recovery", async t => {
  const page = await open(t, { width: 390, height: 760 }, "manager-recovery", "", {
    workspaceConnected: false,
    initialize: () => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { async invoke(command) {
        if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true,
          managerConnection: window.recovered ? "connected" : "unavailable", managerRecovery: window.hint ?? "previous", retryAfterMs: 100 };
        if (command === "host_diagnostics") return null;
        throw { code: "unavailable", message: "Unavailable" };
      } };
    },
  });
  const hint = page.getByText("Praxis kept the earlier Manager service because it could not verify a safe update. Check Activity and System health. If no work is active, close and reopen Praxis.", { exact: true });
  await hint.waitFor();
  await page.getByRole("button", { name: "Open Setup" }).waitFor();
  await capture(page, "manager-update-unverified");
  await page.evaluate(() => { window.hint = "upgradeWork"; });
  const work = page.getByText("Praxis found unfinished work during the Manager update. Check Activity and Overview. Once work is complete, close and reopen Praxis.", { exact: true });
  await work.waitFor({ timeout: 5_000 });
  await hint.waitFor({ state: "hidden" });
  await capture(page, "manager-update-pending");
  await page.evaluate(() => { window.recovered = true; });
  await work.waitFor({ state: "hidden", timeout: 5_000 });
});

test("an inconclusive Manager probe explains the next step and clears on recovery", async t => {
  const page = await open(t, { width: 360, height: 620 }, "manager-probe", "", {
    workspaceConnected: false,
    initialize: () => {
      window.isTauri = true;
      window.reason = "probe";
      window.__TAURI_INTERNALS__ = { async invoke(command) {
        if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true,
          managerConnection: window.reason ? "unavailable" : "connected", managerRecovery: window.reason, retryAfterMs: 100 };
        if (command === "host_diagnostics") return null;
        throw { code: "unavailable", message: "Unavailable" };
      } };
    },
  });
  const uncertain = page.getByText("Praxis could not reach Manager. It will check again. If this continues, open System health.");
  await uncertain.waitFor({ timeout: 5000 });
  await capture(page, "manager-probe-360");
  await page.evaluate(() => { window.reason = "capabilities"; });
  const unavailable = page.getByText("Praxis could not confirm Manager access and run controls. Check the Manager connection in Setup.");
  await unavailable.waitFor({ timeout: 5000 });
  assert.equal(await uncertain.isVisible(), false);
  await page.evaluate(() => { window.reason = null; });
  await unavailable.waitFor({ state: "hidden", timeout: 5000 });
});

function installSyntheticDesktop() {
  window.isTauri = true;
  window.shellTestPrompts = [];
  let failed = false;
  let recovered = false;
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    async invoke(command, args) {
      switch (command) {
        case "host_diagnostics":
          return failed ? { phase: "startup", unixSeconds: 1796236980, cause: { kind: "exitCode", value: 37 } } : null;
        case "host_status":
          if (recovered) return { stage: "ready", nodeVersion: "24.22.3" };
          if (failed) throw { code: "host_unavailable", message: "The local Praxis host is offline." };
          failed = true;
          return { stage: "starting", nodeVersion: null, retryAfterMs: 200 };
        case "retry_host":
          recovered = true;
          return null;
        case "unlock_manager":
          return { messages: [], context: null };
        case "unlock_activity":
        case "read_activity":
          return Array.from({ length: 6 }, (_, index) => ({
            requestId: "synthetic-request-" + index,
            actorId: "Fixture worker",
            action: { kind: "guidance", target: { kind: "session", id: "synthetic-session" } },
            phase: { state: "processing" },
          }));
        case "manager_turn":
          window.shellTestPrompts.push(args.request.prompt);
          return null;
        default:
          throw new Error("Unexpected synthetic IPC command " + command);
      }
    },
  };
}

test("/update checks and installs a preview through the native bridge", async (t) => {
  const page = await open(t, { width: 1280, height: 800 }, "windows-preview-update", "", {
    initialize: () => {
      const callbacks = new Map();
      let id = 0;
      let attempts = 0;
      let current;
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        transformCallback(callback) { callbacks.set(++id, callback); return id; },
        unregisterCallback(key) { callbacks.delete(key); },
        async invoke(name, args) {
          if (name === "host_status") return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected" };
          if (name !== "update_desktop") throw new Error("Unexpected fixture command " + name);
          attempts++;
          return new Promise((resolve, reject) => {
            current = { resolve, reject, key: args.progress.id, index: 0 };
          });
        },
      };
      window.updateFixture = {
        attempts: () => attempts,
        emit(message) { callbacks.get(current.key)({ index: current.index++, message }); },
        fail() {
          current.reject({ code: "unavailable", message: "Could not check the Windows preview. Try /update again." });
        },
        finish() { current.resolve({ version: "0.1.1-preview.2.1" }); },
      };
    },
  });
  const command = page.getByRole("textbox", { name: "Command", exact: true });
  const feedback = page.getByRole("form", { name: "Command bar" }).getByRole("status");
  await command.fill("/upd");
  await page.getByRole("option", { name: /Update Praxis/ }).waitFor();
  await command.press("ArrowDown");
  await command.press("Enter");
  await feedback.getByText("Checking for Praxis updates…").waitFor();
  await command.fill("/update");
  await command.press("Enter");
  assert.equal(await page.evaluate(() => window.updateFixture.attempts()), 1);
  await page.evaluate(() => window.updateFixture.emit({ kind: "downloading", version: "0.1.1-preview.2.1" }));
  await feedback.getByText("Downloading Praxis 0.1.1-preview.2.1…").waitFor();
  await page.evaluate(() => window.updateFixture.emit({ kind: "installing", version: "0.1.1-preview.2.1" }));
  await feedback.getByText("Installing Praxis 0.1.1-preview.2.1. Praxis will reopen after the update.").waitFor();
  await page.evaluate(() => window.updateFixture.fail());
  await feedback.getByText("Could not check the Windows preview. Try /update again.").waitFor();
  await command.fill("/update");
  await command.press("Enter");
  assert.equal(await page.evaluate(() => window.updateFixture.attempts()), 2);
  await page.evaluate(() => window.updateFixture.finish());
  await feedback.getByText("Praxis 0.1.1-preview.2.1 is up to date.").waitFor();
});

test("a typed Hermes skill with arguments starts a Manager turn directly", async (t) => {
  const page = await open(t, { width: 800, height: 700 }, "manager-skill-command", "", {
    initialize: installManagerFixture,
    initializeArg: { skills: [{ name: "user-skill", description: "A user-created Hermes skill.", available: true }] },
  });
  await unlockManager(page);
  const prompt = "/user-skill Keep THIS case.\nApply it to the current report.";
  await command(page, prompt);
  await page.waitForFunction(() => window.managerFixture.requests().length === 1, null, { timeout: 2500 });
  assert.equal(await page.evaluate(() => window.managerFixture.requests()[0].prompt), prompt);
  assert.equal(await page.getByRole("region", { name: "Hermes skills" }).count(), 0);
});

test("the composer suggests available Hermes skills without a skills panel", async (t) => {
  const page = await open(t, { width: 800, height: 700 }, "manager-skill-suggestions", "", {
    initialize: installManagerFixture,
    initializeArg: {
      refusedPrompts: ["/skills"],
      skills: [{ name: "user-disabled", description: "Disabled skill", available: false },
        { name: "tools", description: "Shadowed skill", available: true }],
      tools: [{ name: "kanban", description: "Native Kanban", available: true },
        { name: "browser", description: "Browser automation", available: false },
        { name: "Praxis worker discovery", description: "Use list_workspace_workers.", available: true }],
    },
  });
  await unlockManager(page);
  await command(page, "/skills");
  await page.getByText("Hermes skill command unavailable. Check the name and your Hermes profile.").waitFor();
  assert.equal(await page.getByRole("region", { name: "Hermes skills" }).count(), 0);
  await page.evaluate(() => window.managerFixture.addSkill({
    name: "user-late-skill", description: "Newly added skill", available: true,
  }));
  await commandField(page).fill("/user-");
  const skill = page.getByRole("option", { name: /\/user-late-skill.*Newly added skill/ });
  await skill.waitFor();
  assert.equal(await page.getByRole("option", { name: /user-disabled/ }).count(), 0);
  await commandField(page).press("ArrowDown");
  await commandField(page).press("Enter");
  assert.equal(await page.evaluate(() => window.managerFixture.requests().at(-1).prompt), "/user-late-skill");
  await commandField(page).fill("/tool");
  assert.equal(await page.getByRole("option", { name: /Shadowed skill/ }).count(), 0);
  await command(page, "/tools");
  const tools = page.getByRole("region", { name: "Hermes toolsets" });
  await tools.getByText("kanban", { exact: true }).waitFor();
  assert.match(await tools.textContent(), /current conversation.*\/tools.*workspace/i);
  await tools.getByText("Unavailable", { exact: true }).waitFor();
  await tools.getByText("Use list_workspace_workers.", { exact: true }).waitFor();
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Lock manager" }).click();
  await tools.waitFor({ state: "hidden" });
});

test("the permanent composer sends multiline text and retains native status and Activity access", async (t) => {
  const page = await open(t, { width: 360, height: 620 }, "native-shell-controls", "", {
    initialize: installSyntheticDesktop,
  });
  await page.getByText("Starting the local Praxis host.", { exact: true }).waitFor();
  await page.getByText("The local Praxis host is offline.").waitFor();
  await page.getByText(/workspace access is paused.*retry the local host/i).waitFor();
  assert.equal(await page.getByText("Checking workspace access…", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Open Setup", exact: true }).waitFor();
  await page.getByText("Last local host failure").click();
  await page.getByText("Host exited with code 37.").waitFor();
  await page.getByText(/Manager, task updates and reports require/).waitFor();
  await page.getByRole("button", { name: "Retry local host" }).click();
  await command(page, "/overview");
  await page.getByText("Local Praxis host ready.").waitFor();
  await page.getByText("Last local host failure").click();
  await page.getByText("The host is ready. Resume your work.").waitFor();
  await page.getByText("Host exited with code 37.").waitFor();
  await command(page, "/manager");

  const menu = page.getByRole("button", { name: "Menu" });
  const activity = page.getByRole("button", { name: "Activity", exact: true });
  const activityPanel = page.getByRole("complementary", { name: "Activity" });
  await activity.press("Enter");
  await activityPanel.waitFor();
  await activity.press("Enter");
  await activityPanel.waitFor({ state: "hidden" });
  await menu.press("Enter");
  await page.getByRole("navigation", { name: "Main navigation" }).waitFor({ state: "visible" });
  await menu.press("ArrowDown");
  assert.equal(await page.getByRole("link", { name: "Manager" }).evaluate((node) => node === document.activeElement), true);
  await activity.press("Enter");
  await activityPanel.waitFor();
  assert.equal(await activity.getAttribute("aria-expanded"), "true");
  await activity.press("Enter");
  await activityPanel.waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");

  const unlock = page.getByRole("form", { name: "Open Manager" });
  await unlock.getByLabel("Operator token").fill("synthetic-browser-fixture");
  await unlock.getByRole("button", { name: "Open manager" }).click();
  await unlock.waitFor({ state: "hidden" });
  const field = commandField(page);
  await field.fill("First line");
  await field.press("Shift+Enter");
  await page.keyboard.insertText("Second line");
  assert.equal(await field.inputValue(), "First line\nSecond line");
  assert.deepEqual(await page.evaluate(() => window.shellTestPrompts), []);
  await assertLayout(page);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.shellTestPrompts), ["First line\nSecond line"]);
  assert.equal(await field.inputValue(), "");
});

test("the narrow shell keeps Activity controls and slash options within separate spaces", async (t) => {
  const page = await open(t, { width: 360, height: 620 }, "narrow-activity-and-composer", "", {
    initialize: installSyntheticDesktop,
  });
  await page.getByRole("button", { name: "Retry local host" }).click();
  await heading(page, "Manager");
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  const unlock = page.getByRole("form", { name: "Unlock activity" });
  await unlock.getByLabel("Operator token").fill("synthetic-browser-fixture");
  await unlock.getByRole("button", { name: "Unlock activity" }).click();
  await page.getByRole("button", { name: "Inspect" }).first().waitFor();
  const field = commandField(page);
  await field.fill("/");
  await field.press("ArrowUp");
  const help = page.getByRole("option", { name: /\/help.*\/h/ });
  await help.waitFor();
  const activity = page.getByRole("complementary", { name: "Activity" });
  const [panel, form] = await Promise.all([
    activity.boundingBox(), page.getByRole("form", { name: "Command bar" }).boundingBox(),
  ]);
  assert.ok(panel && form && panel.y + panel.height <= form.y, "Activity stays above the composer and suggestions");
  await assertLayout(page);
  await capture(page, "shell-activity-and-suggestions-360");
  await help.click();
  await page.getByText(/\/manager.*\/overview.*\/help/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.shellTestPrompts), []);
});

test("all navigation spellings, help and unknown commands are handled locally", async (t) => {
  const page = await open(t, { width: 1280, height: 800 }, "local-commands");
  await heading(page, "Manager");
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));
  for (const [view, short] of [["Overview", "o"], ["Kanban", "k"], ["Reports", "r"], ["Settings", "s"], ["Manager", "m"]]) {
    await command(page, ` /${view.toUpperCase()} `);
    await heading(page, view);
    await command(page, `/${short}`);
    await heading(page, view);
    await assertLayout(page);
    assert.equal(await commandField(page).inputValue(), "");
  }
  for (const spelling of ["/help", "/h"]) {
    await command(page, spelling);
    await page.getByText(/\/manager.*\/overview.*\/help/).waitFor();
  }
  await command(page, "/unrecognized");
  await page.getByText("Unknown command. Try /help.").waitFor();
  assert.equal(await commandField(page).inputValue(), "/unrecognized");
  assert.equal(await commandField(page).evaluate((node) => node === document.activeElement), true);
  assert.deepEqual(requests, []);
});

test("menu navigation and history restore the unsubmitted draft for the selected view", async (t) => {
  const page = await open(t, { width: 360, height: 620 }, "draft-history", "#/overview");
  const field = commandField(page);
  const select = async (name) => {
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("link", { name, exact: true }).click();
    await heading(page, name);
  };

  await heading(page, "Overview");
  await field.fill("Overview draft");
  await select("Manager");
  assert.equal(await field.inputValue(), "");
  await field.fill("Manager draft");
  await select("Overview");
  assert.equal(await field.inputValue(), "Overview draft");
  await page.goBack();
  await heading(page, "Manager");
  assert.equal(await field.inputValue(), "Manager draft");
  await page.goForward();
  await heading(page, "Overview");
  assert.equal(await field.inputValue(), "Overview draft");
});

test("the routed Overview respects reduced motion", async (t) => {
  const page = await open(t, { width: 960, height: 720 }, "overview-reduced-motion", "#/overview");
  const animation = () => page.locator("praxis-overview").evaluate((element) => getComputedStyle(element).animationName);
  await heading(page, "Overview");
  assert.match(await animation(), /overview-enter$/);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await animation(), "none");
});

test("the closing menu leaves navigation role queries while it is still painted", async (t) => {
  const page = await open(t, { width: 960, height: 720 }, "closing-menu-semantics");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const nav = page.getByRole("navigation", { name: "Main navigation", exact: true });
  await menu.press("Enter");
  await nav.evaluate(async (node) => {
    const slot = node.parentElement;
    await Promise.all(slot.getAnimations().map(({ finished }) => finished));
    // Freeze the real transition when Angular marks the closing menu inert.
    // A round trip to the test process can outlast the entire animation.
    const observer = new MutationObserver(() => {
      if (!slot.inert) return;
      observer.disconnect();
      for (const transition of slot.getAnimations()) {
        transition.pause();
        transition.currentTime = 50;
      }
    });
    observer.observe(slot, { attributes: true, attributeFilter: ["inert"] });
  });
  await menu.press("Escape");
  const slot = page.locator("#main-navigation").locator("..").and(page.locator("[inert]"));
  const closing = await slot.evaluate((element) => ({
    inert: element.inert,
    visible: getComputedStyle(element).visibility === "visible" && Number(getComputedStyle(element).opacity) > 0,
    paused: element.getAnimations().some(animation => animation.playState === "paused"),
  }));
  assert.deepEqual(closing, { inert: true, visible: true, paused: true });
  assert.equal(await nav.count(), 0, "a painted closing link cannot be located for keyboard navigation");
  await slot.evaluate(element => Promise.all(element.getAnimations().map(animation => {
    animation.play();
    return animation.finished;
  })));
  await slot.waitFor({ state: "hidden" });
});

test("keyboard navigation announces the destination once while retaining focus", async (t) => {
  const page = await open(t, { width: 960, height: 720 }, "navigation-announcement");
  await heading(page, "Manager");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  await menu.press("Enter");
  await page.getByRole("link", { name: "Overview", exact: true }).press("Enter");
  await heading(page, "Overview");
  assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
  const announcements = page.locator('[role="status"], [aria-live]');
  assert.equal(await announcements.filter({ hasText: /^Overview$/ }).count(), 1);
  await menu.press("Enter");
  await page.getByRole("link", { name: "Manager", exact: true }).press("Enter");
  await heading(page, "Manager");
  assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
  assert.equal(await announcements.filter({ hasText: /^Manager$/ }).count(), 1);
});

test("the workspace zooms out from Manager and back from Overview", async (t) => {
  const page = await open(t, { width: 960, height: 720 }, "manager-overview-zoom", "#/manager");
  const field = commandField(page);
  const composer = await field.boundingBox();
  const zoom = (name) => page.waitForFunction((animationName) => document.getAnimations().some(
    (animation) => animation.animationName === animationName &&
      animation.effect?.pseudoElement === "::view-transition-old(praxis-workspace)"
  ), name, { timeout: 3_000 });
  await heading(page, "Manager");
  await command(page, "/overview");
  await zoom("manager-zoom-away");
  await heading(page, "Overview");
  assert.deepEqual(await field.boundingBox(), composer);
  await command(page, "/manager");
  await zoom("overview-zoom-back");
  await heading(page, "Manager");
  assert.deepEqual(await field.boundingBox(), composer);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await command(page, "/overview");
  await heading(page, "Overview");
  assert.equal(await page.evaluate(() => document.getAnimations().some(
    (animation) => animation.animationName === "manager-zoom-away"
  )), false);
});
