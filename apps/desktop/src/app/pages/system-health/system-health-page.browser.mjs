import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const desktop = { width: 1280, height: 800 };

function installHealthFixture(initial) {
  const ids = ["host", "manager", "workers", "provider", "board", "repositories", "worktrees", "approvals", "metering", "sync"];
  let online = initial !== "offline";
  window.healthPhase = "idle";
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
          if (initial === "evidence" && window.healthPhase === "running") {
            await new Promise(resolve => { window.finishHealth = resolve; });
          }
          if (initial === "evidence" && window.healthPhase === "failed") throw new Error("connection failed");
          return {
            version: "1.0.0", channel: "release", canary: "canary-session-secret",
            checks: ids.map(id => ({
              id, checkedAt: 1796350000,
              state: initial === "board" ? (id === "board" && window.healthPhase === "idle" ? "unavailable"
                : id === "worktrees" ? "unverified" : "ready")
                : initial === "workspace" ? (window.healthPhase === "idle" &&
                  ["workers", "repositories", "worktrees", "approvals"].includes(id) ? "unavailable" : "ready")
                : initial === "evidence" ? (window.healthPhase === "manager-down" && id === "manager" ? "unavailable"
                : ["provider", "worktrees", "repositories"].includes(id) ? "unverified" : "ready")
                : !online || initial === "disconnected" && id === "workers" ? "unavailable" : id === "host" ? "ready" : "unconfigured",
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

test("one board observation explains the missing check on narrow screens until a fresh read confirms it", async t => {
  const page = await open(t, { width: 360, height: 620 }, "system-health-board", "", {
    workspaceConnected: false, initialize: installHealthFixture, initializeArg: "board",
  });
  await page.getByRole("link", { name: "System health", exact: true }).click();
  const board = page.locator("[aria-labelledby=health-board]");
  const worktrees = page.locator("[aria-labelledby=health-worktrees]");
  await board.getByText("Unavailable", { exact: true }).waitFor();
  assert.doesNotMatch(await worktrees.innerText(), /can read|readable|canary/i);
  assert.match(await worktrees.innerText(), /board.*run checks/is);
  await worktrees.scrollIntoViewIfNeeded();
  assert.ok(await worktrees.evaluate(row => row.getBoundingClientRect().right <= innerWidth));
  await capture(page, "board-unavailable-360");
  await page.evaluate(() => { window.healthPhase = "restored"; });
  await page.getByRole("button", { name: "Run checks" }).click();
  await board.getByText("Available", { exact: true }).waitFor();
  await worktrees.getByText(/can read the workspace and board/i).waitFor();
  assert.match(await worktrees.innerText(), /does not verify worktree creation/);
});

test("unavailable workspace checks recover without recommending reconfiguration at minimum width", async t => {
  const page = await open(t, { width: 360, height: 620 }, "system-health-scope", "", {
    workspaceConnected: false, initialize: installHealthFixture, initializeArg: "workspace",
  });
  await page.getByRole("link", { name: "System health", exact: true }).click();
  const worker = page.locator("[aria-labelledby=health-workers]");
  await worker.getByText("Unavailable", { exact: true }).waitFor();
  for (const id of ["workers", "repositories", "worktrees", "approvals"]) {
    const row = page.locator("[aria-labelledby=health-" + id + "]");
    const text = await row.innerText();
    assert.match(text, /workspace.*run checks/is);
    assert.doesNotMatch(text, /not configured|open setup|canary/i);
  }
  await worker.scrollIntoViewIfNeeded();
  assert.ok(await worker.evaluate(row => row.getBoundingClientRect().right <= innerWidth));
  await capture(page, "workspace-proof-360");
  await page.evaluate(() => { window.healthPhase = "restored"; });
  await page.getByRole("button", { name: "Run checks" }).click();
  await worker.getByText("Available", { exact: true }).waitFor();
  assert.doesNotMatch(await worker.innerText(), /unavailable|cannot confirm/i);
});

test("unverified provider and worktree evidence remains honest while checks run and recover", async t => {
  const page = await open(t, desktop, "system-health-evidence", "", {
    workspaceConnected: false, initialize: installHealthFixture, initializeArg: "evidence",
  });
  await page.getByRole("link", { name: "System health", exact: true }).click();
  const provider = page.locator("[aria-labelledby=health-provider]");
  const worktrees = page.locator("[aria-labelledby=health-worktrees]");
  await provider.getByText("Unverified", { exact: true }).waitFor();
  assert.equal(await page.locator("[aria-labelledby=health-workers] strong").textContent(), "Available");
  await provider.getByText(/does not verify provider sign-in/i).waitFor();
  await worktrees.getByText(/does not verify.*worktree/i).waitFor();
  await page.locator("[aria-labelledby=health-repositories]").getByText(/more than 24 registered checkouts/).waitFor();
  await capture(page, "system-health-check-evidence");
  await provider.getByText("Stale observation").waitFor();
  const staleManager = page.locator("[aria-labelledby=health-manager]");
  assert.equal(await staleManager.getByText("No action needed.").count(), 0);
  await staleManager.getByText(/run checks.*current availability/i).waitFor();
  const checked = await provider.getByText(/^Last checked /).textContent();
  await page.evaluate(() => { window.healthPhase = "running"; });
  await page.getByRole("button", { name: "Run checks" }).click();
  await page.locator('.checks[aria-busy="true"]').waitFor();
  assert.equal(await provider.getByText(/^Last checked /).textContent(), checked);
  assert.equal(await provider.locator("strong").textContent(), "Unverified");
  await page.evaluate(() => { window.healthPhase = "idle"; window.finishHealth(); });
  await page.getByText("Checks finished. No availability changed.").waitFor();
  await page.evaluate(() => { window.healthPhase = "manager-down"; });
  await page.getByRole("button", { name: "Run checks" }).click();
  await page.getByText(/Manager changed from available to unavailable/).waitFor();
  assert.equal(await provider.locator("strong").textContent(), "Unverified");
  await page.evaluate(() => { window.healthPhase = "idle"; });
  await page.getByRole("button", { name: "Run checks" }).click();
  await page.getByText(/Manager changed from unavailable to available/).waitFor();
  await page.evaluate(() => { window.healthPhase = "failed"; });
  await page.getByRole("button", { name: "Run checks" }).click();
  await page.getByText(/could not read system health/i).waitFor();
  await page.getByText(/last results are unchanged and may be out of date/i).waitFor();
  assert.equal(await provider.getByText(/^Last checked /).textContent(), checked);
  assert.equal(await provider.locator("strong").textContent(), "Unverified");
  await page.evaluate(() => { window.healthPhase = "idle"; });
  await page.getByRole("button", { name: "Run checks" }).click();
  await page.getByText("Checks finished. No availability changed.").waitFor();
  assert.equal(await worktrees.locator("strong").textContent(), "Unverified");
});

for (const state of ["fresh", "disconnected", "offline"]) {
  test(`System health opens independently while ${state}`, async (t) => {
    const page = await open(t, desktop, `system-health-${state}`, "", {
      workspaceConnected: false, initialize: installHealthFixture, initializeArg: state,
    });
    if (state === "offline") {
      await page.getByText("Workspace access is paused. Retry the local host or open Setup to check requirements.",
        { exact: true }).waitFor();
    }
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
