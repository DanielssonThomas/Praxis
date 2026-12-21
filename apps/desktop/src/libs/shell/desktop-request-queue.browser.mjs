import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function initialize(mode) {
  window.isTauri = true;
  const calls = window.decisions = [];
  const first = { action: "host_diagnostics", workspaceId: "workspace_example", status: "pending",
    submissionId: "e404d38a-dab2-4414-a610-61ff16d9827e", actor: "operator", expiresAt: Date.now() + 600000 };
  const second = { ...first, submissionId: "7b72ac4f-d203-4e51-98fb-c69a9ea3bd3b",
    actor: mode === "pointer" ? first.actor : "a6ae2296-d8de-45dd-91ed-05ca127937b1" };
  window.queue = [first, second];
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true };
      if (command === "plugin:window|is_maximized") return false;
      if (command === "host_diagnostics") return null;
      if (command === "review_desktop_request") {
        const input = args.operation;
        if (input.kind === "list") return { items: window.queue.filter(row => row.status === "pending").map(row => ({ ...row })) };
        calls.push([input.kind, input.submissionId.slice(0, 8)]);
        const row = window.queue.find(entry => entry.submissionId === input.submissionId);
        if (!row) throw new Error("Missing decision");
        if (input.kind === "begin") row.status = "running";
        if (input.kind === "decline") row.status = "declined";
        if (input.kind === "finish") {
          row.status = "completed";
          row.outcome = input.outcome;
          if (mode === "lost" && calls.length === 2) throw { code: "unavailable", message: "private details" };
        }
        return { ...row };
      }
      throw { code: "locked", message: "Overview is locked." };
    },
  };
}

async function repaint(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

for (const mode of ["pointer", "keyboard", "decline", "lost"]) {
  test("desktop request completion keeps repeated input away from the next decision " + mode, async t => {
    const mobile = mode !== "pointer";
    const tag = "desktop-queue-" + mode;
    const page = await open(t, mobile ? { width: 360, height: 620 } : { width: 1280, height: 800 }, tag, "#/overview",
      { initialize, initializeArg: mode });
    const panel = page.locator("praxis-desktop-request");
    const act = panel.getByRole("button", { name: mode === "decline" ? "Decline request" : "Check host", exact: true });
    await act.waitFor();
    assert.match(await panel.innerText(), /e404d38a/);
    const first = await act.boundingBox();
    if (mode === "keyboard") {
      await act.focus();
      await page.keyboard.down("Enter");
    } else await act.click();
    await page.waitForFunction(() => window.decisions.some(([kind]) => kind === "decline" || kind === "finish"));
    await repaint(page);
    if (mode === "pointer") {
      await page.mouse.click(first.x + first.width / 2, first.y + first.height / 2, { clickCount: 2 });
    }
    if (mode === "keyboard") {
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
    }
    await repaint(page);
    const expected = mode === "decline" ? [["decline", "e404d38a"]] : [["begin", "e404d38a"], ["finish", "e404d38a"]];
    assert.deepEqual(await page.evaluate(() => window.decisions), expected, "only the first decision was made");
    assert.equal(await panel.getByRole("button", { name: "Check host", exact: true }).count(), 0);
    const status = panel.getByRole("status");
    assert.match(await status.innerText(), /Host diagnostics.*e404d38a/s);
    if (mode === "lost") {
      assert.match(await status.innerText(), /unconfirmed/i);
      await panel.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.waitForFunction(() => window.decisions.length === 3);
      expected.push(["finish", "e404d38a"]);
    }
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await repaint(page);
    await capture(page, tag);
    const next = panel.getByRole("button", { name: "Review next request" });
    await next.waitFor();
    assert.ok(await panel.evaluate(panel => panel.parentElement.scrollWidth <= panel.parentElement.clientWidth));
    await next.press("Enter");
    await panel.getByText(/7b72ac4f/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.decisions), expected);
    await panel.getByRole("button", { name: "Decline request" }).click();
    await page.waitForFunction(() => window.decisions.some(([kind, id]) => kind === "decline" && id === "7b72ac4f"));
    await next.waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => window.decisions), [...expected, ["decline", "7b72ac4f"]]);
  });
}

test("review next checks the live queue before showing a withdrawn request", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-queue-next-recheck", "#/overview",
    { initialize, initializeArg: "revoke" });
  const panel = page.locator("praxis-desktop-request");
  await panel.getByRole("button", { name: "Decline request" }).click();
  const next = panel.getByRole("button", { name: "Review next request" });
  await next.waitFor();
  await page.evaluate(() => { window.queue.length = 0; });
  await next.press("Enter");
  await next.waitFor({ state: "detached" });
  assert.doesNotMatch(await panel.innerText(), /7b72ac4f/);
  assert.deepEqual(await page.evaluate(() => window.decisions), [["decline", "e404d38a"]]);
});

test("passive cancellation of the first request requires a new review", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-queue-passive", "#/overview",
    { initialize, initializeArg: "revoke" });
  const panel = page.locator("praxis-desktop-request");
  await panel.getByText(/e404d38a/).waitFor();
  await page.evaluate(() => {
    window.queue.shift();
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const next = panel.getByRole("button", { name: "Review next request" });
  await next.waitFor();
  assert.match(await panel.innerText(), /no longer pending/);
  assert.doesNotMatch(await panel.innerText(), /7b72ac4f/);
  await next.press("Enter");
  await panel.getByText(/7b72ac4f/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.decisions), []);
});

test("a withdrawn next desktop request cannot be revealed from a stale receipt", async t => {
  const page = await open(t, { width: 360, height: 620 }, "desktop-queue-revoked", "#/overview",
    { initialize, initializeArg: "revoke" });
  const panel = page.locator("praxis-desktop-request");
  await panel.getByRole("button", { name: "Decline request" }).click();
  const next = panel.getByRole("button", { name: "Review next request" });
  await next.waitFor();
  await page.evaluate(() => {
    window.queue.length = 0;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await next.waitFor({ state: "detached" });
  assert.doesNotMatch(await panel.innerText(), /7b72ac4f/);
  assert.deepEqual(await page.evaluate(() => window.decisions), [["decline", "e404d38a"]]);
});
