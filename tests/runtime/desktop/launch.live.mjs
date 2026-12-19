import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, readlink, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { startDesktop } from "./fixture.mjs";
import { startHermesFixture, until } from "../hermes/fixture.mjs";

const launchStatus = "#setup-host-status";
const retryButton = ".host-check button";
const readyMessage = "Local Praxis host ready.";

async function verifyNativeStatus(desktop) {
  await desktop.waitForText("h1", "Setup");
  await desktop.waitForText(launchStatus, new RegExp(readyMessage));
  await desktop.waitForText(launchStatus + " span", `Node.js ${process.versions.node}`);
  assert.equal(await desktop.execute("return !document.querySelector('praxis-command-bar, #main-navigation')"), true);
}

function execute(command, args) {
  return execFileSync(command, args, { encoding: "utf8", timeout: 10_000 }).trim();
}

async function pidFor(executable) {
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const actual = await readlink(`/proc/${name}/exe`).catch(() => undefined);
    if (actual === executable) return Number(name);
  }
}

async function verifyLoopbackHost(executable) {
  const pid = await until(() => pidFor(executable), "The packaged Node sidecar did not start.");
  const listening = execute("ss", ["-H", "-ltnp"]).split("\n").filter((row) => row.includes(`pid=${pid},`));
  assert.equal(listening.length, 1, "the sidecar should have exactly one listener");
  const address = listening[0].trim().split(/\s+/)[3];
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  const response = await fetch(`http://${address}/api/desktop/status`, { signal: AbortSignal.timeout(4_000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    protocolVersion: 1, nodeVersion: process.versions.node, managerConnection: "unconfigured",
  });
  const settings = await fetch(`http://${address}/api/settings`, { signal: AbortSignal.timeout(4_000) });
  assert.equal(settings.status, 200);
  assert.equal(typeof (await settings.json()).manager.profile, "string");
  return pid;
}

async function visibleWindow(binary) {
  const pid = await until(() => pidFor(binary), "The packaged desktop process did not start.");
  const window = execute("xdotool", ["search", "--onlyvisible", "--pid", String(pid), "--name", "^Praxis$"]);
  assert.match(window, /^\d+$/, "the desktop should have exactly one visible Praxis window");
  return window;
}

async function verifyWindowControls(desktop, binary) {
  const window = await visibleWindow(binary);
  // GTK asks the X11 window manager to omit its own frame.
  const hints = execute("xprop", ["-id", window, "_MOTIF_WM_HINTS"]).split(" = ").at(1);
  const [flags, , decorations] = hints?.split(", ").map(Number) ?? [];
  assert.ok((flags & 2) && decorations === 0, "the packaged window should use the in-app frame");
  const state = () => execute("xprop", ["-id", window, "_NET_WM_STATE"]);
  const maximized = () => state().includes("_NET_WM_STATE_MAXIMIZED_VERT") && state().includes("_NET_WM_STATE_MAXIMIZED_HORZ");
  const viewport = () => desktop.execute("return innerWidth + '×' + innerHeight");
  const restoredViewport = await viewport();
  await (await desktop.element('button[aria-label="Maximize window"]')).click();
  await until(maximized, "The window manager did not maximize Praxis.");
  await until(async () => await viewport() !== restoredViewport, "The webview did not reach its maximized size.");
  await (await desktop.element('button[aria-label="Restore window"]')).click();
  await until(() => !maximized(), "The window manager did not restore Praxis.");
  await until(async () => await viewport() === restoredViewport, "The webview did not return to its windowed size.");

  await (await desktop.element('button[aria-label="Minimize window"]')).click();
  await until(() => state().includes("_NET_WM_STATE_HIDDEN"), "The window manager did not minimize Praxis.");
  execute("xdotool", ["windowactivate", "--sync", window]);
  await until(() => !state().includes("_NET_WM_STATE_HIDDEN"), "Praxis did not return from the taskbar.");
}

async function verifyWindowClosed(binary, sidecar) {
  await until(async () => (await pidFor(binary)) === undefined, "The desktop stayed running after closing its window.");
  await until(async () => (await pidFor(sidecar)) === undefined, "The desktop-owned host survived its owner.");
}

async function closeWindow(binary, sidecar) {
  const window = await visibleWindow(binary);
  execute("xdotool", ["windowactivate", "--sync", window, "key", "alt+F4"]);
  await verifyWindowClosed(binary, sidecar);
}

test("packaged Linux desktop recovers the local host and leaves independent Hermes work running", {
  timeout: 120_000,
}, async (t) => {
  const packagePath = process.env.PRAXIS_DESKTOP_DEB;
  assert.ok(packagePath && isAbsolute(packagePath), "Set PRAXIS_DESKTOP_DEB to the absolute development package path.");
  assert.equal(execute("dpkg-deb", ["--field", packagePath, "Architecture"]), "amd64");
  const directory = await mkdtemp(join(tmpdir(), "praxis-desktop-launch-"));
  let desktop;
  t.after(async () => {
    try {
      await desktop?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const installed = join(directory, "installed");
  execute("dpkg-deb", ["--extract", packagePath, installed]);
  const binary = join(installed, "usr/bin/praxis-desktop");
  const sidecar = join(installed, "usr/lib/Praxis/host/bin/node");
  const withheld = join(directory, "withheld-node");
  const launcher = await readFile(join(installed, "usr/share/applications/Praxis.desktop"), "utf8");
  assert.match(launcher, /^Terminal=false$/m);
  assert.equal(execute(sidecar, ["--version"]), process.version);

  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let requests = 0;
  const { runtime } = await startHermesFixture(t, async () => {
    requests += 1;
    await hold;
    return { message: { role: "assistant", content: "The independent Hermes work completed." } };
  });
  try {
    const run = await runtime.createAssignment({
      schemaVersion: 1, id: "session_desktop_lifecycle", taskId: "task_desktop_lifecycle",
    }, "Wait for the Praxis desktop lifecycle fixture.");
    await until(() => requests === 1, "The independent Hermes work did not begin.");
    const environment = Object.fromEntries(Object.keys(process.env)
      .filter((name) => name.startsWith("PRAXIS_"))
      .map((name) => [name, undefined]));
    environment.PRAXIS_CONFIG_FILE = join(directory, "settings.json");
    environment.XDG_DATA_HOME = join(directory, "data");
    environment.XDG_CONFIG_HOME = join(directory, "config");
    environment.XDG_CACHE_HOME = join(directory, "cache");
    const evidence = process.env.PRAXIS_DESKTOP_EVIDENCE_DIR;
    if (evidence) await mkdir(evidence, { recursive: true });

    await rename(sidecar, withheld);
    desktop = await startDesktop(binary, { environment });
    const wryVersion = desktop.capabilities.browserVersion;
    const webkitVersion = execute("pkg-config", ["--modversion", "webkit2gtk-4.1"]);
    assert.equal((await desktop.handles()).length, 1);
    assert.deepEqual(await desktop.execute("return [location.protocol, location.host]"), ["tauri:", "localhost"]);
    await desktop.waitForText('main[data-view="starting"] .page-content > p', /Workspace access is paused/);
    const openSetup = 'main[data-view="starting"] .page-content > button';
    await desktop.waitForText(openSetup, "Open Setup");
    await (await desktop.element(openSetup)).click();
    await desktop.waitForText("h1", "Setup");
    await desktop.waitForText(launchStatus, "The local Praxis host resources are missing.");
    if (evidence) await desktop.screenshot(join(evidence, "desktop-host-missing.png"));

    await rename(withheld, sidecar);
    await (await desktop.element(retryButton)).click();
    await verifyNativeStatus(desktop);
    const hostPid = await verifyLoopbackHost(sidecar);
    if (evidence) await desktop.screenshot(join(evidence, "desktop-host-ready.png"));
    await verifyWindowControls(desktop, binary);

    process.kill(hostPid, "SIGKILL");
    await desktop.waitForText(launchStatus, "The local Praxis host stopped.");
    await (await desktop.element(retryButton)).click();
    await verifyNativeStatus(desktop);
    assert.notEqual(await verifyLoopbackHost(sidecar), hostPid);
    assert.equal(await desktop.execute(`
      const button = document.querySelector('button[aria-label="Close window"]');
      if (!button) return false;
      // Acknowledge the script before the button destroys the WebDriver session.
      setTimeout(() => button.click(), 100);
      return true;
    `), true);
    await verifyWindowClosed(binary, sidecar);
    await desktop.close();
    desktop = undefined;
    assert.equal((await runtime.inspectAssignment(run)).status, "running");

    desktop = await startDesktop(binary, { environment });
    await verifyNativeStatus(desktop);
    assert.equal((await desktop.handles()).length, 1);
    await verifyLoopbackHost(sidecar);
    assert.equal((await runtime.inspectAssignment(run)).status, "running");
    assert.equal(requests, 1);
    await closeWindow(binary, sidecar);
    await desktop.close();
    desktop = undefined;
    t.diagnostic(`One Linux window (WebKitGTK ${webkitVersion}, Wry ${wryVersion}), custom frame, minimize, maximize, restore, close, retry and continuing Hermes work passed.`);
  } finally {
    release();
  }
});
