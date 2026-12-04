import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const desktop = { width: 1280, height: 800 };

function installHealthFixture(initial) {
  const ids = ["host", "manager", "workers", "provider", "board", "repositories", "worktrees", "approvals", "metering", "sync"];
  let online = initial !== "offline";
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command) {
      switch (command) {
        case "host_status":
          if (!online) throw { code: "host_unavailable", message: "canary-session-secret" };
          return { stage: "ready", nodeVersion: "24.22.3", managerConnection: initial === "fresh" ? "unconfigured" : "unavailable" };
        case "host_diagnostics": return null;
        case "inspect_setup": throw { code: "host_unavailable", message: "canary-login-token" };
        case "setup_environment": return { os: "windows", architecture: "x64", hostDirectory: "C:/canary-private-path/host" };
        case "plugin:window|is_decorated": return false;
        case "inspect_system_health":
          return {
            version: "1.0.0", channel: "release", canary: "canary-session-secret",
            checks: ids.map(id => ({
              id, checkedAt: 1796350000, state: online ? id === "host" ? "ready" : "unconfigured" : "unavailable",
              canary: "canary-login-token",
            })),
            lastHostFailure: initial === "offline" ? {
              unixSeconds: 1796349000, phase: "running", cause: { kind: "exitCode", value: 17, detail: "C:/canary-private-path" },
            } : null,
          };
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
    await page.getByRole("heading", { level: 1, name: "Setup" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).count(), 0);
    await page.getByRole("link", { name: "System health", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "System health" }).waitFor();
    await page.getByRole("heading", { name: "Last Jira sync" }).waitFor();
    assert.equal(await page.getByRole("heading", { level: 1, name: "Setup" }).count(), 0);
    if (state === "offline") {
      assert.equal(await page.getByText("Host exited with code 17.").count(), 1);
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "Export redacted diagnostics" }).click();
      const report = await download;
      const chunks = [];
      for await (const chunk of await report.createReadStream()) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      assert.doesNotMatch(body, /canary/i);
      assert.deepEqual(JSON.parse(body).lastHostFailure.cause, { kind: "exitCode", value: 17 });
      assert.equal(JSON.parse(body).checks.filter(check => check.state === "unavailable").length, 10);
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
