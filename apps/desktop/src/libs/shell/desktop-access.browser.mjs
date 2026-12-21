import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open } = desktopBrowserSuite();
const mobile = { width: 390, height: 844 };
const submissionId = "1b927590-9f8c-4368-8fe1-34df538b23f5";
const workspaceId = "workspace_example";
const action = "pick_workspace_root";
const privatePath = "/private/fixture/selected-folder";

function initialize() {
  const key = "desktop-access-fixture";
  const load = () => JSON.parse(sessionStorage.getItem(key) ?? JSON.stringify({ status: "pending", events: [], lists: 0 }));
  const save = state => sessionStorage.setItem(key, JSON.stringify(state));
  const request = { submissionId: "1b927590-9f8c-4368-8fe1-34df538b23f5", actor: "operator",
    workspaceId: "workspace_example", action: "pick_workspace_root", expiresAt: Date.now() + 600000 };
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", deviceOperator: true };
      if (command === "read_overview") return { page: { number: 1, count: 1 }, panes: [],
        association: { available: true, reason: null }, counts: { active: 0, history: 0, attention: 0 } };
      if (command === "plugin:window|is_maximized") return false;
      const state = load();
      if (command === "review_desktop_request" && args.operation.kind === "list") {
        state.lists++;
        save(state);
        return { items: state.status === "pending" ? [{ ...request, status: state.status }] : [] };
      }
      // Window, operator and presentation reads run independently at startup.
      if (command !== "review_desktop_request" && command !== "pick_workspace_root")
        throw new Error("Unconfigured fixture command " + command);
      state.events.push({ command, args });
      if (command === "review_desktop_request") {
        const operation = args.operation;
        if (operation.kind === "begin") state.status = "running";
        if (operation.kind === "decline") state.status = "declined";
        if (operation.kind === "finish") state.status = "completed";
        save(state);
        return { ...request, status: state.status, ...(operation.kind === "finish" ? { outcome: operation.outcome } : {}) };
      }
      save(state);
      return "/private/fixture/selected-folder";
    },
  };
}

const state = page => page.evaluate(() => JSON.parse(sessionStorage.getItem("desktop-access-fixture")));

test("folder selection waits for local review and shares only the selected outcome", async t => {
  const page = await open(t, mobile, "desktop-access-choose", "#/overview", { initialize });
  const notice = page.locator("praxis-desktop-request");
  const choose = notice.getByRole("button", { name: "Choose folder", exact: true });
  await choose.waitFor();
  assert.match(await choose.getAttribute("class"), /\bprimary\b/);
  assert.deepEqual((await state(page)).events, []);
  assert.ok(page.url().endsWith("#/overview"));
  await choose.click();
  await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("desktop-access-fixture")).events
    .some(event => event.command === "review_desktop_request" && event.args.operation.kind === "finish"));
  const events = (await state(page)).events;
  assert.equal(events.length, 3);
  const claimId = events[0].args.operation.claimId;
  assert.match(claimId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.deepEqual(events, [
    { command: "review_desktop_request", args: { operation: { kind: "begin", submissionId, workspaceId, action, claimId } } },
    { command: "pick_workspace_root", args: { directory: null } },
    { command: "review_desktop_request", args: { operation: { kind: "finish", submissionId, workspaceId, action, claimId, outcome: "selected" } } },
  ]);
  assert.ok(!JSON.stringify(events.filter(event => event.command === "review_desktop_request")).includes(privatePath));
});

test("declining folder selection never opens the picker or executes after refresh", async t => {
  const page = await open(t, mobile, "desktop-access-decline", "#/overview", { initialize });
  const notice = page.locator("praxis-desktop-request");
  await notice.getByRole("button", { name: "Decline request", exact: true }).click();
  await page.getByText("Request declined.").waitFor();
  const before = await state(page);
  assert.deepEqual(before.events, [
    { command: "review_desktop_request", args: { operation: { kind: "decline", submissionId, workspaceId, action } } },
  ]);
  assert.ok(page.url().endsWith("#/overview"));
  await page.reload();
  await page.waitForFunction(previous => JSON.parse(sessionStorage.getItem("desktop-access-fixture")).lists > previous, before.lists);
  assert.deepEqual((await state(page)).events, before.events);
  assert.equal(await notice.getByRole("button", { name: "Choose folder", exact: true }).count(), 0);
  assert.ok(page.url().endsWith("#/overview"));
});
