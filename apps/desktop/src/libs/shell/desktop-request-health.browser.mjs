import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function initialize(code) {
  window.isTauri = true;
  const calls = window.calls = [];
  window.queueError = code;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true };
      if (command === "plugin:window|is_maximized") return false;
      if (command === "read_overview" || command === "unlock_overview") {
        calls.push(command);
        throw { code: "locked", message: "Overview is locked." };
      }
      if (command === "review_desktop_request") {
        calls.push(args.operation.kind);
        if (window.queueError) throw { code: window.queueError, message: "private details" };
        return { items: [{ submissionId: "1b927590-9f8c-4368-8fe1-34df538b23f5", actor: "operator",
          workspaceId: "workspace_example", status: "pending", action: "export_system_health", expiresAt: Date.now() + 600000 }] };
      }
      calls.push(command);
      throw { code: "unavailable", message: "private details" };
    },
  };
}

for (const viewport of [{ width: 360, height: 620 }, { width: 1280, height: 800 }]) {
  test("a queue outage links to health by keyboard without acting on requests at " + viewport.width, async t => {
    const name = "desktop-request-health-" + viewport.width;
    const page = await open(t, viewport, name, "#/overview", { initialize, initializeArg: "unavailable" });
    const panel = page.locator("praxis-desktop-request");
    const retry = panel.getByRole("button", { name: "Retry request check" });
    await retry.waitFor();
    const health = panel.getByRole("button", { name: "Open System health", exact: true });
    assert.equal(await health.count(), 1, "offer the recovery view in the unavailable request notice");
    assert.match(await panel.innerText(), /pending request.*retry.*without running/i);
    assert.doesNotMatch(await panel.innerText(), /private/i);
    await page.getByText("Overview is locked.", { exact: true }).waitFor();
    await retry.focus();
    await page.keyboard.press("Tab");
    assert.equal(await health.evaluate(button => button === document.activeElement), true);
    for (const button of await panel.getByRole("button").all()) {
      const box = await button.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height);
    }
    await capture(page, name);
    await page.evaluate(() => { window.calls.length = 0; });
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "System health", exact: true }).waitFor();
    await page.waitForFunction(() => window.calls.includes("inspect_system_health"));
    assert.equal(await health.count(), 0, "avoid offering the current page");
    assert.match(page.url(), /#\/health$/);
    await page.evaluate(() => {
      window.queueError = null;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await panel.getByText("Export redacted diagnostics", { exact: true }).waitFor();
    assert.equal(await retry.count(), 0);
    const calls = await page.evaluate(() => window.calls);
    assert.deepEqual(calls.filter(command => /unlock|export|begin|finish|decline|dialog|update|retry/.test(command)), []);
    assert.ok(calls.includes("list"), "the pending decision remains available after passive recovery");
  });
}

test("denied desktop access offers workspace guidance without an outage shortcut", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-request-denied", "#/overview",
    { initialize, initializeArg: "denied" });
  const panel = page.locator("praxis-desktop-request");
  await panel.getByText(/refused.*Manage workspaces/i).waitFor();
  assert.equal(await panel.getByRole("button", { name: /System health|retry request/i }).count(), 0);
  const dismiss = panel.getByRole("button", { name: "Dismiss" });
  await dismiss.click();
  await dismiss.waitFor({ state: "detached" });
  await page.evaluate(() => {
    window.calls.length = 0;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction(() => window.calls.includes("list"));
  assert.equal(await panel.getByRole("button").count(), 0);
});
