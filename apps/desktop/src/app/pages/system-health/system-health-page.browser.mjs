import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const desktop = { width: 1280, height: 800 };

function installHealthFixture(initial) {
  const ids = ["host", "manager", "workers", "provider", "board", "repositories", "worktrees", "approvals", "metering", "sync"];
  let online = initial !== "offline";
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      switch (command) {
        case "host_status":
          if (!online) throw { code: "host_unavailable", message: "canary-session-secret" };
          return { stage: "ready", nodeVersion: "24.22.3", managerConnection: initial === "fresh" ? "unconfigured" : "unavailable" };
        case "host_diagnostics": return null;
        case "inspect_setup": return { workerReady: true, provider: "ready", canary: "canary-login-token" };
        case "setup_environment": return { os: "windows", architecture: "x64", hostDirectory: "C:/canary-private-path/host" };
        case "plugin:window|is_decorated": return false;
        case "inspect_system_health":
          return {
            version: "1.0.0", channel: "release", canary: "canary-session-secret",
            checks: ids.map(id => ({
              id, checkedAt: 1796350000,
              state: !online || initial === "disconnected" && id === "workers" ? "unavailable" : id === "host" ? "ready" : "unconfigured",
              canary: "canary-login-token",
            })),
            lastHostFailure: initial === "offline" ? {
              unixSeconds: 1796349000, phase: "running", cause: { kind: "exitCode", value: 17, detail: "C:/canary-private-path" },
            } : null,
          };
        case "export_system_health": window.exportedHealth = args.checks; return true;
        case "retry_host": online = true; return null;
        default: throw new Error("Unexpected input: " + command);
      }
    },
  };
}

for (const state of ["fresh", "disconnected", "offline"]) {
  test(`System health opens independently while ${state}`, async (t) => {
    const page = await open(t, desktop, `system-health-${state}`, "", {
      workspaceConnected: false, initialize: installHealthFixture, initializeArg: state,
    });
    if (state === "offline") await page.getByText("Checking workspace access…", { exact: true }).waitFor();
    else await page.getByRole("heading", { level: 1, name: "Setup" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).count(), 0);
    await page.getByRole("link", { name: "System health", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "System health" }).waitFor();
    await page.getByRole("heading", { name: "Last Jira sync" }).waitFor();
    assert.equal(await page.getByRole("heading", { level: 1, name: "Setup" }).count(), 0);
    if (state === "disconnected") {
      assert.equal(await page.locator("[aria-labelledby=health-workers] strong").textContent(), "Unavailable");
    }
    if (state === "offline") {
      assert.equal(await page.getByText("Host exited with code 17.").count(), 1);
      await page.getByRole("button", { name: "Export redacted diagnostics" }).click();
      await page.getByText("Redacted diagnostics saved.").waitFor();
      const exported = await page.evaluate(() => window.exportedHealth);
      assert.doesNotMatch(JSON.stringify(exported), /canary/i);
      assert.equal(exported.filter(check => check.state === "unavailable").length, 10);
      await capture(page, "system-health-before-retry");
      await page.getByRole("button", { name: "Retry local host" }).click();
      await page.getByText(/Local host changed from unavailable to available/).waitFor();
    } else {
      await page.getByRole("button", { name: "Run checks" }).click();
      await page.getByText("Checks finished. No availability changed.").waitFor();
    }
    await capture(page, `system-health-${state}`);
    await page.getByRole("link", { name: "Open Setup" }).click();
    await page.getByRole("heading", { level: 1, name: "Setup" }).waitFor();
  });
}
