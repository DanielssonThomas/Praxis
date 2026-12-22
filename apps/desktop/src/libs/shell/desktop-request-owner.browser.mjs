import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function initialize(requester) {
  window.isTauri = true;
  window.decisions = [];
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true };
      if (command === "plugin:window|is_maximized") return false;
      if (command === "review_desktop_request") {
        if (args.operation.kind !== "list") window.decisions.push(args.operation.kind);
        return { items: window.gone ? [] : [{
          submissionId: "8609cd25-d375-4bd5-b549-2de6f82dfbcd", action: "exchange_desktop_presentation",
          actor: "67bbad48-b7ae-440c-93dd-e2b4e456f3fd", status: "pending", workspaceId: "workspace_example",
          expiresAt: Date.now() + 600000, requester,
        }] };
      }
      throw { code: "locked", message: "Overview is locked." };
    },
  };
}

for (const [width, name] of [[360, "A".repeat(64)], [1280, "Local operator"]]) {
  test("native request separates the client name and reference from the request at " + width, async t => {
    const observation = "desktop-request-requester-" + width;
    const page = await open(t, { width, height: 620 }, observation, "#/overview",
      { initialize, initializeArg: { name, reference: "67bbad48" } });
    const panel = page.getByRole("complementary", { name: "Desktop request" });
    await panel.waitFor();
    const label = await panel.innerText();
    assert.ok(label.includes("Paired client") && label.includes(name), "identify a paired client explicitly, even for an operator-like display name");
    assert.match(label, /ID 67bbad48/);
    assert.match(label, /Request 8609cd25/);
    assert.doesNotMatch(label, /-b7ae-|MCP request · Local operator/);
    assert.ok(await panel.evaluate(panel => panel.scrollWidth <= panel.clientWidth));
    await capture(page, observation);
    await page.evaluate(() => {
      window.gone = true;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await panel.waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => window.decisions), []);
  });
}

test("missing client details keep a paired identity distinct from the local operator", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-request-requester-fallback", "#/overview", { initialize });
  const panel = page.getByRole("complementary", { name: "Desktop request" });
  await panel.waitFor();
  assert.match(await panel.innerText(), /Paired client.*67bbad48-b7ae-/s);
  assert.doesNotMatch(await panel.innerText(), /Local operator/);
});
