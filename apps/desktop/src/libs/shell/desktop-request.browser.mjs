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
    async invoke(command, args) {
      if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true };
      if (command === "read_overview") return { page: { number: 1, count: 1 }, panes: [],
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
