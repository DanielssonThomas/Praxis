import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function initialize(input) {
  const action = typeof input === "string" ? input : input.action;
  const request = { submissionId: "1b927590-9f8c-4368-8fe1-34df538b23f5", actor: "operator",
    workspaceId: "workspace_example", status: "pending", action, expiresAt: Date.now() + 600000 };
  const ops = window.nativeOperations = [];
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true };
      if (typeof input === "object" && (command === input.unlock || command === input.read)) {
        ops.push(command);
        throw { code: "locked", message: "Locked for review." };
      }
      if (command === "observe_read" && action === "observe_read") {
        ops.push(args.observation);
        return request.workspaceId;
      }
      if (command === "read_settings" && action === "observe_read") return { manager: { model: "private" } };
      if (command === "lock_overview" && action === "lock_overview") {
        ops.push("locked");
        return;
      }
      if (command === "read_overview" || (command === "unlock_overview" && action === "lock_overview")) return { page: { number: 1, count: 1 }, panes: [],
        association: { available: true, reason: null }, counts: { active: 0, history: 0, attention: 0 } };
      if (command === "review_desktop_request") {
        const input = args.operation;
        if (input.kind === "list" && action === "locked_queue") {
          window.lockedList = true;
          throw { code: "locked", message: "private details" };
        }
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
          request.status = "completed";
          request.outcome = window.wrongOutcome ? "linux" : input.outcome;
          if (window.dropReceipt) {
            window.dropReceipt = false;
            throw { code: "unavailable", message: "private details" };
          }
        }
        return { ...request };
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
test("a manual desktop before operator unlock has no outage or misleading retry", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-locked", "#/overview",
    { initialize, initializeArg: "locked_queue" });
  await page.waitForFunction(() => window.lockedList);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const banner = page.locator("praxis-desktop-request");
  assert.doesNotMatch(await banner.innerText(), /unavailable|health|private|retry/i);
  assert.equal(await banner.getByRole("button").count(), 0);
});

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

test("a desktop request cannot replay the operator's prior Activity read or consume its retry", async t => {
  const page = await open(t, mobile, "desktop-read", "#/overview", { initialize, initializeArg: "observe_read" });
  const key = "praxis.read-retry.preparation_preference";
  const prior = { operationId: "operation_preparation_preference_previous", attempt: 2, workspaceId: "workspace_example" };
  await page.evaluate(({ key, prior }) => localStorage.setItem(key, JSON.stringify(prior)), { key, prior });
  await page.getByRole("button", { name: "Check recording", exact: true }).click();
  await page.waitForFunction(() => window.nativeOperations.some(op => op.kind === "finish"));
  const events = await page.evaluate(() => window.nativeOperations);
  assert.deepEqual(events.map(x => x.kind ?? x.phase), ["begin", "begin", "success", "finish"]);
  assert.equal(events.at(-1).outcome, "recorded");
  assert.notEqual(events[1].operationId, prior.operationId);
  assert.equal(events[1].attempt, 1);
  assert.equal(events[1].operationId, events[2].operationId);
  assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key), prior);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

for (const [action, label, unlock, read] of [
  ["lock_manager", "Manager", "unlock_manager", "read_manager_briefing"],
  ["lock_reports", "Reports", "unlock_reports", "read_reports"],
  ["kanban_lock", "Kanban", "kanban_unlock", "kanban_list"],
  ["lock_overview", "Overview", "unlock_overview", "read_overview"],
  ["lock_activity", "Activity", "unlock_activity", "read_activity"],
]) {
  test("a device lock review never unlocks " + label + " while opening or confirming", async t => {
    const initial = action === "lock_overview" ? "#/reports" : "#/overview";
    const page = await open(t, mobile, "desktop-access-" + action, initial,
      { initialize, initializeArg: { action, unlock, read } });
    const panel = page.locator("praxis-desktop-request");
    await panel.getByRole("button", { name: "Open " + label, exact: true }).click({ timeout: 5000 });
    if (action !== "lock_activity") await page.waitForURL("**/#/" + label.toLowerCase(), { timeout: 4000 });
    await panel.getByRole("button", { name: "Check current access" }).click({ timeout: 4000 });
    await page.waitForFunction(() => window.nativeOperations.some(op => op.kind === "finish"), undefined, { timeout: 4000 });
    const ops = await page.evaluate(() => window.nativeOperations);
    assert.ok(!ops.includes(unlock), "Unexpected " + unlock + " on device access");
    assert.equal(ops.at(-1).outcome, "already_locked");
  });
}

test("opening Overview for a lock only reports the operator's actual lock", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-lock", "#/overview",
    { initialize, initializeArg: "lock_overview" });
  const notice = page.locator("praxis-desktop-request");
  await notice.getByRole("button", { name: "Open Overview", exact: true }).click();
  await notice.getByText(/Already locked/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.nativeOperations), []);
  await notice.getByRole("button", { name: "Check current access" }).click();
  await notice.getByText(/still open/i).waitFor();
  assert.deepEqual(await page.evaluate(() => window.nativeOperations), []);
  await capture(page, "desktop-access-lock-360");
  await page.getByRole("button", { name: "Lock overview", exact: true }).click();
  await page.waitForFunction(() => window.nativeOperations.some(op => op.kind === "finish"));
  const events = await page.evaluate(() => window.nativeOperations);
  assert.deepEqual(events.map(x => x.kind ?? x), ["locked", "begin", "finish"]);
  assert.equal(events.at(-1).outcome, "locked");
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
