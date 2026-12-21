import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function initialize(action) {
  const request = { submissionId: "1b927590-9f8c-4368-8fe1-34df538b23f5", actor: "operator",
    workspaceId: "workspace_example", status: "pending", action, expiresAt: Date.now() + 600000 };
  const ops = window.nativeOperations = [];
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    transformCallback(callback) { window.progress = callback; return 1; },
    unregisterCallback() { delete window.progress; },
    async invoke(command, args) {
      if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true };
      if (command === "read_overview") return { page: { number: 1, count: 1 }, panes: [],
        association: { available: true, reason: null }, counts: { active: 0, history: 0, attention: 0 } };
      if (command === "review_desktop_request") {
        const input = args.operation;
        if (input.kind === "list" && action === "queue_unavailable") {
          if (window.failedList) return { items: [] };
          window.failedList = true;
          throw { code: "unavailable", message: "private details" };
        }
        if (input.kind === "list") return { items: request.status === "pending" ? [request] : [] };
        ops.push(input);
        if (window.refuseClaim && input.kind === "begin") throw { code: "denied", message: "private details" };
        if (input.kind === "begin") request.status = "running";
        if (input.kind === "decline") request.status = "declined";
        if (input.kind === "finish") {
          request.status = input.outcome === "verification_failed" ? "failed" : "completed";
          request.outcome = window.wrongOutcome ? "linux" : input.outcome;
          if (window.dropReceipt) {
            window.dropReceipt = false;
            throw { code: "unavailable", message: "private details" };
          }
        }
        return { ...request };
      }
      if ((command === "read_reports" || command === "unlock_reports") && action === "export_report") {
        return { days: 30, preferences: { collectionEnabled: true, retentionDays: 90, visibleMetrics: ["tokens"],
          allowExport: true, allowClearHistory: false }, buckets: [{ day: "2026-03-01", metrics: { tokens: 22 } }] };
      }
      if (command === "check_desktop_update") {
        ops.push(command);
        const installedVersion = "0.1.1-preview.8.1", executableSha256 = "1".repeat(64);
        if (window.mode === "unsupported") return { state: "unsupported", target: null, installedVersion, executableSha256 };
        return { installedVersion, executableSha256, state: "available",
          target: { version: "0.1.1-preview.9.1", revision: "a".repeat(40), installerSha256: "2".repeat(64) } };
      }
      if (command === "update_desktop") {
        ops.push({ kind: "install", expected: args.expected });
        if (window.mode === "verification") throw { code: "denied", message: "private details" };
        return { version: "0.1.1-preview.8.1" };
      }
      if (command === "hermes_recovery") {
        ops.push(args.approved ? "installed" : "checked");
        return window.recoveryStatus;
      }
      if (command === "setup_environment") {
        ops.push(command);
        return { os: "windows", architecture: "x64", hostDirectory: "private-host-path" };
      }
      if (command === "plugin:window|is_maximized") return false;
      throw new Error("Unconfigured fixture");
    },
  };
}

const mobile = { width: 390, height: 844 };
test("a local report download requires a separate click and shares no report data", async t => {
  const page = await open(t, mobile, "desktop-report-export", "#/overview", { initialize, initializeArg: "export_report" });
  await page.locator("praxis-desktop-request").getByRole("button", { name: "Open Reports" }).click();
  const button = page.getByRole("button", { name: "Export JSON" });
  await button.waitFor();
  assert.deepEqual(await page.evaluate(() => window.nativeOperations), []);
  const download = page.waitForEvent("download");
  await button.click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "praxis-report.json");
  await page.waitForFunction(() => window.nativeOperations.some(op => op.kind === "finish"));
  const events = await page.evaluate(() => window.nativeOperations);
  assert.deepEqual(events.map(x => x.kind), ["begin", "finish"]);
  assert.equal(events.at(-1).outcome, "download_requested");
  assert.doesNotMatch(JSON.stringify(events), /tokens|preferences|buckets|filename|praxis-report/);
});

test("an update requires a visible exact preview, a second click and a live request", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-preview", "#/overview",
    { initialize, initializeArg: "update_desktop" });
  const panel = page.locator("praxis-desktop-request");
  await panel.getByRole("button", { name: "Review update" }).click({ timeout: 5000 });
  const confirm = panel.getByRole("button", { name: "Install 0.1.1-preview.9.1 and restart" });
  await confirm.waitFor({ timeout: 3000 });
  assert.deepEqual(await page.evaluate(() => window.nativeOperations), ["check_desktop_update"]);
  const copy = await panel.innerText();
  assert.match(copy, /0\.1\.1-preview\.8\.1/);
  assert.match(copy, /a{40}/);
  assert.match(copy, /2{64}/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await capture(page, "update-consent-360");
  await confirm.click();
  await page.waitForFunction(() => window.nativeOperations.some(op => op.kind === "finish"), undefined, { timeout: 3000 });
  const ops = await page.evaluate(() => window.nativeOperations);
  assert.deepEqual(ops.map(op => op.kind ?? op), ["check_desktop_update", "begin", "install", "finish"]);
  assert.deepEqual(ops[2].expected, ops[1].update.target);
  assert.equal(ops.at(-1).outcome, "installer_started");
  assert.doesNotMatch(await panel.innerText(), /up to date|successfully installed/i);
});

for (const mode of ["decline", "revoked", "inspect", "unsupported", "verification"]) {
  test("desktop update " + mode + " never reports an unconfirmed installation", async t => {
    const page = await open(t, mobile, "desktop-update-" + mode, "#/overview",
      { initialize, initializeArg: mode === "inspect" ? "check_desktop_update" : "update_desktop" });
    const panel = page.locator("praxis-desktop-request");
    await page.evaluate(value => { window.mode = value; }, mode);
    await panel.getByRole("button", { name: mode === "inspect" ? "Check for updates" : "Review update" }).click({ timeout: 3500 });
    if (mode === "decline") {
      await panel.getByText(/Install 0\.1/).waitFor({ timeout: 3000 });
      await panel.getByRole("button", { name: "Decline request" }).click();
    } else if (mode === "revoked" || mode === "verification") {
      await page.evaluate(() => { window.refuseClaim = window.mode === "revoked"; });
      await panel.getByText(/Install 0\.1/).click({ timeout: 3000 });
    }
    await page.waitForFunction(() => window.nativeOperations.some(op => op.kind ===
      (window.mode === "decline" ? "decline" : window.mode === "revoked" ? "begin" : "finish")), undefined, { timeout: 3000 });
    const ops = await page.evaluate(() => window.nativeOperations);
    assert.equal(ops.filter(op => op.kind === "install").length, mode === "verification" ? 1 : 0);
    if (mode === "inspect") assert.equal(ops.at(-1).outcome, "available");
    if (mode === "unsupported") assert.equal(ops.at(-1).outcome, "unsupported");
    if (mode === "verification") assert.equal(ops.at(-1).outcome, "verification_failed");
    assert.doesNotMatch(await panel.innerText(), /private|successfully installed|up to date/i);
  });
}

test("an unavailable desktop queue is visible, distinct from Overview refresh and safe to retry", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-unavailable", "#/overview",
    { initialize, initializeArg: "queue_unavailable" });
  const notice = page.locator("praxis-desktop-request");
  await notice.getByText(/unavailable/i).waitFor();
  assert.doesNotMatch(await notice.innerText(), /private/);
  const retry = notice.getByRole("button", { name: "Retry request check" });
  await retry.waitFor();
  assert.equal(await notice.getByRole("button", { name: "Refresh", exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth), true);
  await capture(page, "desktop-review-retry-mobile");
  await retry.click();
  await notice.getByText(/unavailable/i).waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.nativeOperations), []);
});

test("the desktop waits for local review and returns only the native environment category", async t => {
  const page = await open(t, mobile, "desktop-review", "#/overview", { initialize, initializeArg: "setup_environment" });
  const button = page.getByRole("button", { name: "Check environment" });
  await button.waitFor();
  assert.deepEqual(await page.evaluate(() => window.nativeOperations), []);
  assert.ok(page.url().endsWith("#/overview"));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await capture(page, "desktop-review-mobile");
  await button.click();
  await page.waitForFunction(() => window.nativeOperations.some(op => op.kind === "finish"));
  const events = await page.evaluate(() => window.nativeOperations);
  assert.deepEqual(events.map(x => x.kind ?? x), ["begin", "setup_environment", "finish"]);
  assert.equal(events[0].claimId, events[2].claimId);
  assert.equal(events[2].outcome, "windows");
  assert.doesNotMatch(JSON.stringify(events), /private-host/);
});

for (const status of ["ready", "unavailable", "available"]) {
  test("desktop request reports recovery " + status + " without installing anything", async t => {
    const page = await open(t, mobile, "desktop-recovery-" + status, "#/overview", { initialize, initializeArg: "hermes_recovery" });
    await page.evaluate(value => { window.recoveryStatus = value; }, status);
    await page.locator("praxis-desktop-request button.primary").click({ timeout: 5000 });
    await page.waitForFunction(() => window.nativeOperations.some(op => op.kind === "finish"), undefined, { timeout: 3000 });
    const events = await page.evaluate(() => window.nativeOperations);
    assert.deepEqual(events.map(x => x.kind ?? x), ["begin", "checked", "finish"]);
    assert.equal(events.at(-1).outcome, status);
  });
}

test("a conflicting native outcome is never shown as a confirmed receipt", async t => {
  const page = await open(t, mobile, "desktop-conflict", "#/overview", { initialize, initializeArg: "setup_environment" });
  await page.evaluate(() => { window.wrongOutcome = true; });
  await page.getByRole("button", { name: "Check environment" }).click();
  await page.getByText(/result unconfirmed/i).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /desktop result was recorded/i);
});

test("the desktop replays only the receipt when the native action succeeded but the reply dropped", async t => {
  const page = await open(t, mobile, "desktop-receipt", "#/overview", { initialize, initializeArg: "setup_environment" });
  await page.evaluate(() => { window.dropReceipt = true; });
  await page.getByRole("button", { name: "Check environment" }).click();
  await page.getByText(/result unconfirmed/i).waitFor();
  await page.locator("praxis-desktop-request").getByRole("button", { name: "Refresh" }).click();
  await page.getByText(/desktop result was recorded/i).waitFor();
  const events = await page.evaluate(() => window.nativeOperations);
  assert.deepEqual(events.map(x => x.kind ?? x), ["begin", "setup_environment", "finish", "finish"]);
  assert.deepEqual(events[2], events[3]);
});

test("declining a local export never opens a file dialog", async t => {
  const page = await open(t, mobile, "desktop-decline", "#/overview", { initialize, initializeArg: "export_system_health" });
  await page.getByRole("button", { name: "Decline request" }).click();
  assert.deepEqual(await page.evaluate(() => window.nativeOperations.map(x => x.kind)), ["decline"]);
  assert.ok(page.url().endsWith("#/overview"));
});

test("loss of the exact native claim prevents execution and gives a safe recovery step", async t => {
  const page = await open(t, mobile, "desktop-stale", "#/overview", { initialize, initializeArg: "setup_environment" });
  await page.evaluate(() => { window.refuseClaim = true; });
  await page.getByRole("button", { name: "Check environment" }).click();
  await page.getByText(/Refresh the request/i).first().waitFor();
  assert.deepEqual(await page.evaluate(() => window.nativeOperations.map(x => x.kind)), ["begin"]);
  assert.doesNotMatch(await page.locator("body").innerText(), /private details/);
});
