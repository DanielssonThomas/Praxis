import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

const titles = [
  "Add catalog search filters", "Normalize warehouse API responses", "Cover checkout edge cases",
  "Review order export errors", "Document queue configuration", "Audit product filters",
  "Check keyboard navigation", "Cover empty search results", "Review checkout translations",
  "Verify inventory import behavior", "Check delayed sync events",
];
const longOutput = Array.from({ length: 100 }, (_, index) =>
  "Checking search and pagination fixture " + (index + 1) + ".").join("\n")
  + "\n" + "unbroken".repeat(120) + "\nFinished search fixture.";
const readOnly = { mode: "read_only", canTakeover: false, canGuide: false, canReturn: false, guidance: "none" };
const unknownUsage = { metering: "unknown", reason: "Native usage has not been reported." };

function projection(count) {
  const panes = titles.slice(0, count).map((title, index) => ({
    task: { id: "task_example_" + index, title },
    session: { id: "session_fixture_" + (index * 17 + 93), taskId: "task_example_" + index },
    ticket: "DEMO-" + (142 + index),
    highlighted: index === 1,
    runtime: {
      availability: "available",
      snapshot: {
        status: index === 1 ? "waiting_for_approval" : "running",
        output: {
          availability: "available",
          text: index === 0 ? longOutput : "Loaded task brief.\nReviewed fixture expectations.\nPreparing regression cases.",
          truncated: index === 0,
        },
      },
      usage: index === 0
        ? { metering: "reported", inputTokens: 32410, outputTokens: 1810, cost: { amount: 0.5, currency: "USD" } }
        : unknownUsage,
    },
    control: { ...readOnly, canTakeover: index === 0 },
    usageNotice: null,
  }));
  if (panes[2]) panes[2].runtime.snapshot.output.text = "";
  if (panes[3]) panes[3].runtime = { availability: "unavailable", reason: "Native worker is offline." };
  if (panes[4]) panes[4].runtime.snapshot.output = { availability: "unavailable", reason: "Native output buffer unavailable." };
  return { panes, page: { number: 1, count: 1 }, association: { available: true, reason: null } };
}

function installFixture({ initial, readOnly, pages }) {
  window.isTauri = true;
  window.overviewFixture = { projection: initial, controls: [], pages, readPages: [] };
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      const fixture = window.overviewFixture;
      switch (command) {
        case "review_desktop_request": {
          if (args.operation.kind === "list") return { items: [] };
          throw new Error("Unconfigured desktop review");
        }
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3" };
        case "read_overview": {
          const page = args?.request?.page ?? 1;
          fixture.readPages.push(page);
          if (fixture.denyPage === page) throw { code: "denied", message: "The selected workspace changed." };
          const view = args?.request?.view;
          const response = fixture.pages?.[view]?.[page] ?? fixture.pages?.[page] ?? fixture.projection;
          if (fixture.holdPage === page) {
            fixture.holdPage = null;
            await new Promise((resolve) => { fixture.releaseRead = resolve; });
          }
          return response;
        }
        case "lock_overview": return;
        case "unlock_overview": return fixture.pages?.active?.[1] ?? fixture.projection;
        case "change_overview_preference": {
          const change = args.request;
          (fixture.changes ??= []).push(change);
          if (fixture.stale) throw { code: "conflict", message: "This attempt changed. Refresh Overview." };
          const from = change.dismissed ? "attention" : "history";
          const to = change.dismissed ? "history" : "attention";
          const [row] = fixture.pages[from][1].panes.splice(0, 1);
          row.preference = { ...change, revision: change.revision + 1 };
          fixture.pages[to][1].panes.push(row);
          for (const view of ["active", "attention", "history"]) {
            fixture.pages[view][1].counts = { active: 0, attention: Number(!change.dismissed), history: Number(change.dismissed) };
          }
          return { changed: true };
        }
        case "control_session": {
          const request = args.request;
          fixture.controls.push(request);
          const pane = fixture.projection.panes.find((item) => item.session.id === request.sessionId);
          if (fixture.denyControl) throw { code: "denied", message: "Manual guidance is unavailable." };
          if (request.operation === "return" && pane?.control.canReturn) return (pane.control = { ...readOnly });
          if (request.operation === "guide" && pane?.control.canGuide) return pane.control;
          if (request.operation !== "takeover" || !pane?.control.canTakeover) {
            throw { code: "denied", message: "This fixture does not grant control." };
          }
          pane.control = { ...readOnly, mode: "manual", canGuide: true, canReturn: true,
            ...(fixture.draftKey && { draftKey: fixture.draftKey }) };
          return pane.control;
        }
        default: throw new Error("Unexpected fixture IPC command " + command);
      }
    },
  };
}

async function openOverview(t, viewport, observation, count, pages) {
  const fixture = { initial: pages?.[1] ?? projection(count), readOnly, pages };
  const initialize = `(${installFixture})(${JSON.stringify(fixture)})`;
  const page = await open(t, viewport, observation, "#/overview", { initialize });
  page.setDefaultTimeout(3_000);
  await page.getByRole("heading", { level: 1, name: "Overview", exact: true }).waitFor();
  await page.locator("praxis-overview").evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
  return page;
}

test("Overview suspends periodic reads while hidden and refreshes on return", async t => {
  const page = await openOverview(t, { width: 900, height: 700 }, "overview-background", 1);
  await page.clock.install();
  await page.reload();
  await workers(page).first().waitFor();
  const reads = () => page.evaluate(() => window.overviewFixture.readPages.length);
  const visibility = state => page.evaluate(state => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await visibility("hidden");
  const count = await reads();
  await page.clock.fastForward(5_000);
  assert.equal(await reads(), count);
  await visibility("visible");
  assert.equal(await reads(), count + 1);
  await page.clock.fastForward(1_100);
  assert.equal(await reads(), count + 2);
});

test("Overview separates active, attention and history before paging and refreshes counts", async t => {
  const counts = { active: 0, attention: 11, history: 1 };
  const empty = { ...projection(0), counts };
  const blocked = { ...projection(1), counts, page: { number: 2, count: 2 } };
  blocked.panes[0].runtime.snapshot.status = "failed";
  blocked.panes[0].task.title = "Review failed build";
  const finished = { ...projection(1), counts };
  finished.panes[0].runtime.snapshot.status = "completed";
  finished.panes[0].task.title = "Verified replacement";
  const page = await openOverview(t, { width: 900, height: 720 }, "overview-views", 0, {
    active: { 1: empty },
    attention: { 1: { ...projection(10), counts, page: { number: 1, count: 2 } }, 2: blocked },
    history: { 1: finished },
  });
  const button = name => page.getByRole("button", { name });
  await page.getByText(/No active sessions/).waitFor();
  assert.equal(await button(/Active 0/).getAttribute("aria-pressed"), "true");
  await button(/Needs attention 11/).click();
  await page.getByText("Page 1 of 2").waitFor();
  await button("Next").click();
  await page.getByText("Review failed build").waitFor();
  await page.evaluate(() => {
    const views = window.overviewFixture.pages;
    views.attention[2] = { ...views.active[1], counts: { active: 0, attention: 0, history: 1 } };
  });
  await page.getByText(/No sessions need attention/).waitFor();
  await button(/Needs attention 0/).waitFor();
  await page.getByText("Page 1 of 1").waitFor();
  await button(/History 1/).click();
  await page.getByText("Verified replacement").waitFor();
  await button(/Active 0/).click();
  await page.getByText(/No active sessions/).waitFor();
  assert.equal(await workers(page).count(), 0);
  await capture(page, "overview-views-idle");
});

test("Overview moves a settled attempt to History, restores by keyboard and explains stale clicks", async t => {
  const counts = { active: 0, attention: 1, history: 0 };
  const failed = { ...projection(1), counts };
  const row = failed.panes[0];
  row.control = readOnly;
  row.runtime.snapshot.status = "failed";
  row.reason = "Preparation was interrupted before dispatch.";
  row.preference = { workspaceId: "workspace_example", requestId: "event_example", revision: 0, dismissed: false,
    evidence: "a".repeat(64) };
  const page = await openOverview(t, { width: 390, height: 840 }, "overview-preference", 0, {
    active: { 1: { ...projection(0), counts } }, attention: { 1: failed }, history: { 1: { ...projection(0), counts } },
  });
  const button = name => page.getByRole("button", { name });
  await button(/Needs attention 1/).click();
  await button(/Expand Add catalog/).click();
  const dismiss = button("Dismiss to History");
  await dismiss.scrollIntoViewIfNeeded();
  await page.getByText(/Only changes where this attempt appears/).waitFor();
  await assertNoHorizontalOverflow(page);
  await capture(page, "overview-dismiss-mobile");
  await dismiss.click();
  await button(/History 1/).click();
  await button(/Expand Add catalog/).click();
  await button("Restore to Needs attention").press("Enter");
  await button(/Needs attention 1/).click();
  assert.deepEqual(await page.evaluate(() => window.overviewFixture.changes), [
    { ...row.preference, dismissed: true }, { ...row.preference, revision: 1, dismissed: false },
  ]);
  await page.evaluate(() => { window.overviewFixture.stale = true; });
  await button(/Expand Add catalog/).click();
  await dismiss.click();
  await page.getByText(/This attempt changed/).waitFor();
  await button(/Needs attention 1/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.overviewFixture.controls), []);
});

test("a verified replacement opens the exact session on its own History page", async t => {
  const counts = { active: 0, attention: 0, history: 11 };
  const old = { ...projection(1), counts, page: { number: 1, count: 2 } };
  const next = { ...projection(1), counts, page: { number: 2, count: 2 } };
  next.panes[0].session.id = "session_verified";
  next.panes[0].task.title = "Updated search";
  next.panes[0].worktree = { preparation: "ready", retention: "review", revision: "a".repeat(40),
    branch: "example", verification: { runId: "23", status: "complete", detail: "Passed" } };
  next.panes[0].runtime.snapshot.status = "completed";
  old.panes[0].replacement = { sessionId: "session_verified", page: 2, runId: "23" };
  old.panes[0].reason = "Replaced by verified run 23 for the same role.";
  const page = await openOverview(t, { width: 920, height: 760 }, "overview-replacement", 0, {
    active: { 1: { ...projection(0), counts } }, history: { 1: old, 2: next },
  });
  await page.getByRole("button", { name: /History 11/ }).click();
  await page.getByRole("button", { name: "Open verified run 23" }).click();
  await page.getByRole("button", { name: "Collapse Updated search" }).waitFor();
  await page.getByText("Page 2 of 2").waitFor();
});

test("Overview source failure preserves visible workers and recovers on refresh", async t => {
  const view = projection(1);
  view.sources = { codex: "unavailable", worktrees: "available", observedAt: "2026-12-15T10:00:00Z" };
  const page = await openOverview(t, { width: 1280, height: 800 }, "overview-source", 1, { 1: view });
  await page.getByText(/Codex workers unavailable/).waitFor();
  assert.equal(await workers(page).count(), 1);
  assert.equal(await page.getByText("Page 1 of 1").count(), 0);
  await page.getByRole("button", { name: "Refresh" }).waitFor();
  await page.getByText(/2026-12-15T10:00:00Z/).waitFor();
  await page.evaluate(() => {
    const view = window.overviewFixture.pages[1];
    window.overviewFixture.pages[1] = {
      ...view, panes: [], sources: { ...view.sources, worktrees: "unavailable" },
    };
  });
  await page.getByText(/Codex workers and prepared worktrees unavailable/).waitFor();
  assert.equal(await page.getByText(/No native session/).count(), 0);
  await page.evaluate(() => {
    const view = window.overviewFixture.pages[1];
    window.overviewFixture.pages[1] = {
      ...view, sources: { ...view.sources, codex: "available", worktrees: "unconfigured" },
    };
  });
  await page.getByText(/No native session/).waitFor();
  await page.getByText(/Prepared worktrees are not configured/).waitFor();
  assert.equal(await page.getByText(/Codex workers unavailable/).count(), 0);
  await page.getByText("Page 1 of 1").waitFor();
});

function workers(page) {
  return page.getByRole("region", { name: "Session panes" }).getByRole("article");
}

test("takeover remains discoverable when the worker moves to Needs attention", async t => {
  const counts = { active: 1, attention: 0, history: 0 };
  const active = { ...projection(1), counts };
  const attention = { ...projection(0), counts };
  const page = await openOverview(t, { width: 360, height: 620 }, "overview-takeover-move", 1, {
    active: { 1: active }, attention: { 1: attention },
  });
  await page.evaluate(() => { window.overviewFixture.draftKey = "a".repeat(64); });
  const pane = workers(page).first();
  await pane.getByRole("button", { name: /^Expand/ }).press("Enter");
  await pane.getByRole("button", { name: "Take over" }).press("Enter");
  const field = pane.getByRole("textbox", { name: "Manual guidance" });
  await field.fill("Keep the exact worker draft");
  await page.evaluate(() => {
    const fixture = window.overviewFixture;
    const pane = fixture.projection.panes[0];
    const counts = { active: 0, attention: 1, history: 0 };
    const manual = [{ sessionId: pane.session.id, page: 2, draftKey: fixture.draftKey }];
    fixture.pages.active[1] = { ...fixture.pages.active[1], panes: [], counts, manual };
    fixture.pages.attention[2] = { ...fixture.pages.attention[1], panes: [pane], counts, manual, page: { number: 2, count: 2 } };
  });
  await page.getByText(/Needs attention.*session_fixture_93/).waitFor();
  const link = page.getByRole("button", { name: /Open manual session/ });
  assert.equal(await link.evaluate(node => node === document.activeElement), true);
  await capture(page, "overview-manual-moved");
  await link.press("Enter");
  await page.getByText("Page 2 of 2").waitFor();
  assert.equal(await field.inputValue(), "Keep the exact worker draft");
  assert.ok(await field.evaluate(node => node === document.activeElement));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await capture(page, "overview-manual-resume");
  await page.evaluate(() => { window.overviewFixture.denyControl = true; });
  await pane.getByRole("button", { name: "Send guidance" }).click();
  await pane.getByText("Manual guidance is unavailable.").waitFor();
  assert.equal(await field.inputValue(), "Keep the exact worker draft");
  await page.evaluate(() => { window.overviewFixture.denyControl = false; });
  await pane.getByRole("button", { name: "Send guidance" }).click();
  await pane.getByText(/Hermes accepted/).waitFor();
  assert.equal(await field.inputValue(), "");
  assert.equal(await page.evaluate(() => window.overviewFixture.controls.at(-1).draftKey), "a".repeat(64));
  await pane.getByRole("button", { name: "Return control" }).press("Enter");
  await page.getByText(/Control returned.*Active/).waitFor();
});

test("Overview clears unsent guidance across a workspace switch, lock, and another manual session", async t => {
  const view = projection(2);
  view.counts = { active: 0, attention: 2, history: 0 };
  view.manual = view.panes.map((pane, index) => {
    const draftKey = (index ? "a" : "b").repeat(64);
    pane.control = { ...readOnly, canGuide: true, canReturn: true, mode: "manual", draftKey };
    return { sessionId: pane.session.id, page: 1, draftKey };
  });
  const page = await openOverview(t, { width: 900, height: 720 }, "overview-draft-isolation", 2, {
    active: { 1: { ...view, panes: [] } }, attention: { 1: view },
  });
  await page.getByRole("button", { name: /Needs attention 2/ }).click();
  const pane = workers(page);
  const expand = async index => {
    await pane.nth(index).getByRole("button", { name: /^Expand/ }).click();
    await pane.nth(index).getByRole("button", { name: /^Collapse/ }).waitFor();
  };
  await expand(0);
  const field = page.getByRole("textbox", { name: "Manual guidance" });
  await field.fill("First session only");
  await expand(1);
  assert.equal(await field.inputValue(), "");
  await expand(0);
  assert.equal(await field.inputValue(), "First session only");
  await page.evaluate(() => {
    const view = window.overviewFixture.pages.attention[1];
    view.manual[0].draftKey = view.panes[0].control.draftKey = "c".repeat(64);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
  await field.fill("Clear on lock");
  await page.getByRole("button", { name: "Lock overview" }).click();
  await page.getByText("Overview locked.").waitFor();
  await page.getByRole("form", { name: "Open Overview" }).getByLabel("Operator token").fill("fixture-operator-credential");
  await page.getByRole("button", { name: "Open overview" }).click();
  await page.getByRole("button", { name: /Needs attention 2/ }).click();
  await expand(0);
  assert.equal(await field.inputValue(), "");
});

test("Overview separates completed Hermes workers from verification review and real approval", async (t) => {
  const view = projection(3);
  const worktree = { preparation: "ready", retention: "review", revision: "a".repeat(40), branch: "praxis/worker/fixture" };
  view.panes[0].runtime.snapshot.status = "completed";
  view.panes[0].worktree = { ...worktree, verification: { runId: "7", status: "complete", detail: "Application verified." } };
  view.panes[2].runtime.snapshot.status = "completed";
  view.panes[2].worktree = { ...worktree, verification: { runId: "8", status: "review_required", detail: "Application prerequisites could not be qualified." } };
  const page = await openOverview(t, { width: 1280, height: 800 }, "overview-prepared-worker-verification", 3, { 1: view });
  const panes = workers(page);
  await panes.nth(0).getByText("Completed · verified", { exact: true }).waitFor();
  await panes.nth(1).getByText("Waiting for approval", { exact: true }).waitFor();
  await panes.nth(2).getByText("Completed · verification needs review", { exact: true }).waitFor();
  await panes.nth(2).getByRole("button", { name: /expand/i }).click();
  await panes.nth(2).getByText("Application prerequisites could not be qualified.", { exact: true }).waitFor();
});

for (const motion of ["no-preference", "reduce"]) {
  test(`keyboard Manager–Overview worker round trip with ${motion} motion`, async (t) => {
    const initialize = `(${installFixture})(${JSON.stringify({ initial: projection(3), readOnly })})`;
    const page = await open(t, { width: 1280, height: 800 }, `overview-keyboard-${motion}`, "#/manager", { initialize });
    await page.emulateMedia({ reducedMotion: motion });
    await page.getByRole("heading", { level: 1, name: "Manager" }).waitFor();
    const menu = page.getByRole("button", { name: "Menu", exact: true });
    assert.equal(await menu.getAttribute("aria-expanded"), "false");
    await page.keyboard.press("Tab");
    assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.getByRole("navigation", { name: "Main navigation" }).waitFor();
    await menu.press("ArrowDown");
    assert.equal(await page.getByRole("link", { name: "Manager", exact: true }).evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Tab");
    assert.equal(await page.getByRole("link", { name: "Overview", exact: true }).evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor();
    assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
    const pane = workers(page).first();
    const toggle = pane.getByRole("button", { expanded: false });
    await toggle.waitFor();
    for (let i = 0; i < 30 && !(await toggle.evaluate((node) => node === document.activeElement)); i++) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await toggle.evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Enter");
    assert.equal(await pane.getByRole("button", { expanded: true }).evaluate((node) => node === document.activeElement), true);
    await pane.getByRole("button", { name: "Take over" }).waitFor();
    assert.equal(await page.getByRole("form", { name: "Command bar" }).isVisible(), true);
    if (motion === "reduce") {
      assert.equal(await pane.evaluate((node) => getComputedStyle(node.closest("praxis-overview-worker")).transitionDuration), "0s");
      assert.equal(await page.locator("praxis-overview").evaluate((node) => getComputedStyle(node).animationName), "none");
    }
    for (let i = 0; i < 40 && !(await menu.evaluate((node) => node === document.activeElement)); i++) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.getByRole("navigation", { name: "Main navigation" }).waitFor();
    await menu.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { level: 1, name: "Manager" }).waitFor();
    assert.equal(await menu.evaluate((node) => node === document.activeElement), true);
    assert.equal(await page.locator('[role="status"], [aria-live]').filter({ hasText: /^Manager$/ }).count(), 1);
  });
}

async function updateProjection(page, next) {
  await page.evaluate((next) => { window.overviewFixture.projection = next; }, next);
}

test("workers arrive in order when returning from the Manager", async (t) => {
  const page = await openOverview(t, { width: 1280, height: 800 }, "overview-pane-arrival", 3);
  assert.equal(await workers(page).count(), 3);
  const command = page.getByRole("textbox", { name: "Command" });
  await command.fill("/manager");
  await command.press("Enter");
  await page.getByRole("heading", { name: "Manager", level: 1 }).waitFor();
  await command.fill("/overview");
  await command.press("Enter");
  await page.waitForFunction(() => {
    const panes = [...document.querySelectorAll("praxis-overview-worker")];
    return panes.length === 3 && panes.every((pane, index) => {
      const style = getComputedStyle(pane);
      return style.animationName.endsWith("pane-arrive")
        && Math.abs(parseFloat(style.animationDelay) - (0.1 + index * 0.045)) < 0.001;
    });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.deepEqual(await page.locator("praxis-overview-worker").evaluateAll(
    (panes) => panes.map((pane) => getComputedStyle(pane).animationName)
  ), ["none", "none", "none"]);
});

async function assertNoHorizontalOverflow(page) {
  assert.equal(await page.evaluate(() => {
    const main = document.querySelector("main");
    return main.scrollWidth <= main.clientWidth && document.documentElement.scrollWidth <= innerWidth;
  }), true, "Overview and its workspace fit horizontally");
}

test("a Codex Overview pane displays its own native identity and unavailable controls", async (t) => {
  const fixture = projection(1);
  const runId = "codex_fixture_native_run";
  const reason = "Takeover, guidance, and handback are unavailable for this Codex worker.";
  Object.assign(fixture.panes[0], {
    worker: { runtime: "codex", runId },
    control: { ...readOnly, unavailableReason: reason },
  });
  const page = await openOverview(t, { width: 1120, height: 760 }, "overview-codex-worker", 1, { 1: fixture });
  const pane = workers(page).first();
  await pane.waitFor();
  assert.equal(await pane.getAttribute("data-worker-runtime"), "codex");
  assert.equal(await pane.getAttribute("data-session-id"), fixture.panes[0].session.id);
  assert.equal(await pane.locator("[data-status]").textContent(), "Running");
  assert.equal(await pane.getByLabel("Session output").textContent(), longOutput);
  await pane.getByRole("button", { name: /^Expand/ }).press("Enter");
  for (const text of ["Runtime", "Codex", "Native run", runId, "Input tokens", "32,410"]) {
    await pane.getByText(text, { exact: true }).waitFor();
  }
  assert.equal(await pane.locator("[data-control-unavailable]").textContent(), reason);
  assert.equal(await pane.getByRole("button", { name: /take over|send guidance|return control/i }).count(), 0);
});

test("a prepared Hermes Overview pane explains why its exact checkout was retained", async (t) => {
  const fixture = projection(1);
  const revision = "a".repeat(40);
  const branch = "praxis/worker/" + "b".repeat(64);
  Object.assign(fixture.panes[0], {
    worktree: { preparation: "ready", retention: "modified", revision, branch },
    control: { ...readOnly, unavailableReason: "Hermes Kanban owns this worker’s lifecycle." },
  });
  const page = await openOverview(t, { width: 360, height: 620 }, "overview-prepared-worker", 1, { 1: fixture });
  const pane = workers(page).first();
  await pane.getByRole("button", { name: /^Expand/ }).press("Enter");
  for (const text of ["Hermes Kanban", "Checkout prepared", "Retained with modified, untracked, or ignored files", revision, branch]) {
    await pane.getByText(text, { exact: true }).waitFor();
  }
  await assertNoHorizontalOverflow(page);
});

test("desktop gives one loaded worker prominence and preserves its focused session controls", async (t) => {
  const page = await openOverview(t, { width: 1280, height: 800 }, "overview-desktop", 4);
  const panes = workers(page);
  const first = panes.nth(0);
  const second = panes.nth(1);
  await panes.nth(3).waitFor();
  assert.equal(await panes.count(), 4);
  const collapsed = await first.boundingBox();
  assert.equal((await second.boundingBox()).y, collapsed.y, "workers share the default desktop row");
  await capture(page, "overview-several");
  const firstToggle = first.getByRole("button", { expanded: false });
  const secondToggle = second.getByRole("button", { expanded: false });
  await firstToggle.press("Enter");
  await first.getByRole("button", { expanded: true }).waitFor();
  const [prominent, neighbor] = await Promise.all([first.boundingBox(), second.boundingBox()]);
  assert.ok(prominent.width > collapsed.width, "expanded worker gains horizontal prominence");
  assert.ok(prominent.x + prominent.width <= neighbor.x && prominent.y === neighbor.y,
    "a collapsed worker remains beside the featured pane on desktop");
  assert.equal(await first.getByRole("button", { expanded: true }).evaluate((node) => node === document.activeElement), true);
  const expandControl = first.getByRole("button", { name: "Take over" });
  await expandControl.waitFor();
  assert.equal(await second.getByRole("button", { name: "Take over" }).count(), 0);
  await first.getByText("Input tokens", { exact: true }).waitFor();
  await first.getByText("32,410", { exact: true }).waitFor();
  await first.getByText("Output tokens", { exact: true }).waitFor();
  await first.getByText("1,810", { exact: true }).waitFor();
  await first.getByText("0.5 USD", { exact: true }).waitFor();
  await first.getByText("Earlier output omitted.", { exact: true }).waitFor();
  assert.equal(await first.getAttribute("data-session-id"), projection(4).panes[0].session.id);
  await first.getByText(projection(4).panes[0].session.id, { exact: true }).waitFor();
  await assertNoHorizontalOverflow(page);
  await capture(page, "overview-expanded");

  const output = first.getByLabel("Session output");
  assert.equal(await output.textContent(), longOutput, "output uses the bounded bridge excerpt");
  await output.press("End");
  await page.waitForFunction((node) => node.scrollTop > 0
    && Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop) <= 1, await output.elementHandle());
  assert.ok(await output.evaluate((node) => node.scrollWidth <= node.clientWidth),
    "long unbroken text wraps within the terminal");
  await capture(page, "overview-output-end");

  await expandControl.click();
  const guide = first.getByRole("button", { name: "Send guidance" });
  const handback = first.getByRole("button", { name: "Return control" });
  await guide.waitFor();
  await handback.waitFor();
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.locator("main").evaluate((node) => { node.scrollTop = 0; });
  const [guideBox, handbackBox, workspace] = await Promise.all([
    guide.boundingBox(), handback.boundingBox(), page.locator("main").boundingBox(),
  ]);
  assert.ok(Math.max(guideBox.y + guideBox.height, handbackBox.y + handbackBox.height) <= workspace.y + workspace.height,
    "both manual controls fit above the dock at the default packaged window size");
  await capture(page, "overview-guide-desktop");
  const guidance = "Check the fixture search results.";
  await first.getByLabel("Manual guidance").fill(guidance);
  await guide.click();
  await first.getByText("Hermes accepted this guidance for delivery.", { exact: true }).waitFor();
  await page.setViewportSize({ width: 1280, height: 800 });
  const sessionId = projection(4).panes[0].session.id;
  assert.deepEqual(await page.evaluate(() => window.overviewFixture.controls), [
    { operation: "takeover", sessionId },
    { operation: "guide", sessionId, text: guidance },
  ]);

  await secondToggle.press("Space");
  await second.getByText(unknownUsage.reason, { exact: true }).waitFor();
  assert.equal(await panes.getByRole("button", { expanded: true }).count(), 1);
  assert.equal(await first.getByRole("button", { name: "Return control" }).count(), 0);
  await capture(page, "overview-unknown-usage");
  assert.equal(await second.getByRole("button", { expanded: true }).evaluate((node) => node === document.activeElement), true);
  assert.ok(await second.evaluate((node) => Number.parseFloat(getComputedStyle(node).transitionDuration)) > 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await second.evaluate((node) => getComputedStyle(node).transitionDuration), "0s");
  assert.equal(await page.locator("praxis-overview").evaluate((node) => getComputedStyle(node).animationName), "none");
});

for (const width of [360, 1280]) {
  test("same-name workers keep distinct visible and accessible session references at " + width, async t => {
    const page = await openOverview(t, { width, height: 800 }, "overview-names-" + width, 0);
    const next = projection(3);
    const name = "Review package checks";
    const [first, second, unique] = next.panes;
    for (const [pane, fragment] of [[first, "aa"], [second, "bb"]]) {
      pane.sessionName = name;
      pane.session.id = "session_review_" + fragment + "012345";
      pane.ticket = "DEMO-142";
      pane.runtime = structuredClone(unique.runtime);
    }
    const refresh = async () => {
      await updateProjection(page, next);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    };
    await refresh();
    const panes = workers(page);
    await panes.nth(2).waitFor();
    const labels = await panes.evaluateAll(items => items.map(item => item.getAttribute("aria-label")));
    assert.notEqual(labels[0], labels[1], "the two sessions had the same accessible name");
    assert.equal(labels[2], unique.task.title);
    for (const [index, fragment] of [[0, "aa012345"], [1, "bb012345"]]) {
      const pane = panes.nth(index);
      await pane.getByRole("heading", { name, exact: true }).waitFor();
      await pane.getByText("DEMO-142", { exact: true }).waitFor();
      const reference = "Session ending in " + fragment;
      await pane.getByText(reference, { exact: true }).waitFor();
      assert.equal(labels[index], name + ", " + reference);
      await page.getByRole("button", { name: "Expand " + labels[index], exact: true }).waitFor();
    }
    assert.equal(await panes.nth(2).getByText(/Session ending in/).count(), 0);
    await assertNoHorizontalOverflow(page);
    await capture(page, "overview-same-name-" + width);
    await page.getByRole("button", { name: "Expand " + labels[1], exact: true }).press("Enter");
    const selected = page.getByRole("article", { name: labels[1], exact: true });
    await selected.getByText(second.session.id, { exact: true }).waitFor();
    await selected.getByText("Manager activity", { exact: true }).waitFor();
    await selected.getByRole("button", { name: "Collapse " + labels[1], exact: true }).waitFor();
    assert.equal(await panes.getByRole("button", { expanded: true }).count(), 1);
    next.panes = [second, first, unique];
    await refresh();
    await panes.first().getByRole("button", { name: "Collapse " + labels[1], exact: true }).waitFor();
    await panes.nth(1).getByRole("button", { name: "Expand " + labels[0], exact: true }).waitFor();
    next.panes = [second, unique];
    await refresh();
    const collapse = panes.first().getByRole("button", { name: "Collapse " + name, exact: true });
    await collapse.waitFor();
    await panes.first().getByText(second.session.id, { exact: true }).waitFor();
    assert.equal(await panes.getByText(/Session ending in/).count(), 0);
    await collapse.press("Enter");
    await panes.first().getByRole("button", { name: "Expand " + name, exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.overviewFixture.controls), []);
  });
}

test("ten panes show bridge identities, status and explicit output states while manager activity moves and clears", async (t) => {
  const page = await openOverview(t, { width: 1280, height: 800 }, "overview-projection", 1);
  const panes = workers(page);
  await panes.first().waitFor();
  assert.equal(await panes.count(), 1);
  await capture(page, "overview-one");
  const next = projection(10);
  await updateProjection(page, next);
  await panes.nth(9).waitFor();
  assert.equal(await panes.count(), 10);
  const ids = await panes.evaluateAll((articles) => articles.map((article) => article.dataset.sessionId));
  assert.deepEqual(ids, next.panes.map((pane) => pane.session.id));
  for (const [index, pane] of next.panes.entries()) {
    await panes.nth(index).getByRole("heading", { name: pane.task.title, exact: true }).waitFor();
    await panes.nth(index).getByText(pane.ticket, { exact: true }).waitFor();
  }
  await panes.nth(1).getByText(/^waiting for approval$/i).waitFor();
  await panes.nth(2).getByText("No session output available yet.", { exact: true }).waitFor();
  await panes.nth(3).getByText("Native worker is offline.", { exact: true }).waitFor();
  await panes.nth(4).getByText("Native output buffer unavailable.", { exact: true }).waitFor();
  const marker = panes.getByText("Manager activity", { exact: true });
  await marker.waitFor();
  assert.equal(await panes.nth(1).getByText("Manager activity", { exact: true }).count(), 1);
  await assertNoHorizontalOverflow(page);
  await capture(page, "overview-ten");
  await panes.nth(9).getByRole("button", { expanded: false }).scrollIntoViewIfNeeded();
  await capture(page, "overview-ten-tail");
  const markedElsewhere = structuredClone(next);
  markedElsewhere.panes[1].highlighted = false;
  markedElsewhere.panes[5].highlighted = true;
  await updateProjection(page, markedElsewhere);
  await panes.nth(5).getByText("Manager activity", { exact: true }).waitFor();
  assert.equal(await marker.count(), 1);
  markedElsewhere.panes[5].highlighted = false;
  await updateProjection(page, markedElsewhere);
  await marker.waitFor({ state: "hidden" });
  await updateProjection(page, projection(0));
  await page.getByRole("status").filter({ hasText: "No native session assignments are registered." }).waitFor();
  assert.equal(await panes.count(), 0);
});

test("360-pixel Overview keeps panes, scoped controls and command bar operable", async (t) => {
  const page = await openOverview(t, { width: 360, height: 620 }, "overview-narrow", 10);
  const panes = workers(page);
  await panes.nth(9).waitFor();
  const [first, second] = await Promise.all([panes.nth(0).boundingBox(), panes.nth(1).boundingBox()]);
  assert.equal(first.x, second.x);
  assert.equal(first.width, second.width);
  assert.ok(first.y + first.height <= second.y, "the narrow grid is a single column");
  await assertNoHorizontalOverflow(page);
  await capture(page, "overview-narrow");
  await panes.first().getByRole("button", { expanded: false }).press("Enter");
  await panes.first().getByRole("button", { name: "Take over" }).waitFor();
  assert.equal(await panes.first().getByRole("button", { expanded: true }).evaluate((node) => node === document.activeElement), true);
  await capture(page, "overview-narrow-expanded");
  await panes.first().getByRole("button", { name: "Take over" }).scrollIntoViewIfNeeded();
  await capture(page, "overview-narrow-controls");
  await assertNoHorizontalOverflow(page);
  await panes.nth(9).getByRole("button", { expanded: false }).scrollIntoViewIfNeeded();
  const command = await page.getByRole("form", { name: "Command bar" }).boundingBox();
  assert.ok(command.y + command.height <= page.viewportSize().height);
  assert.ok(await page.locator("main").evaluate((node) => node.scrollTop > 0), "the workspace scrolls to the tenth worker");
  await capture(page, "overview-narrow-tenth");
  const last = panes.nth(9);
  await last.getByRole("button", { expanded: false }).press("Enter");
  const lastToggle = last.getByRole("button", { expanded: true });
  await lastToggle.waitFor();
  assert.equal(await lastToggle.evaluate((node) => node === document.activeElement), true);
  const [focused, workspace] = await Promise.all([lastToggle.boundingBox(), page.locator("main").boundingBox()]);
  assert.ok(focused.y >= workspace.y && focused.y + focused.height <= workspace.y + workspace.height,
    "the keyboard-focused disclosure stays visible when a scrolled pane expands");
  await capture(page, "overview-narrow-tenth-expanded");
});

function jumpPages() {
  const counts = { active: 0, attention: 76, history: 106 };
  const page = number => ({ ...projection(1), counts, page: { number, count: 8 } });
  const result = { active: { 1: { ...projection(0), counts } }, attention: { 1: page(1), 7: page(7) } };
  result.attention[7].panes[0].runtime.snapshot.status = "failed";
  result.attention[7].panes[0].task.title = "Review the interrupted checkout";
  return result;
}

test("Overview jumps to a known page in one read and keeps keyboard focus", async t => {
  const page = await openOverview(t, { width: 360, height: 620 }, "overview-jump", 0, jumpPages());
  await page.getByRole("button", { name: /Needs attention 76/ }).click();
  const pager = page.getByRole("navigation", { name: "Overview pages" });
  const field = pager.getByRole("textbox", { name: "Go to page" });
  await pager.getByText("Page 1 of 8").waitFor();
  assert.equal(await field.count(), 1);
  await field.fill("7");
  await page.evaluate(() => {
    const fixture = window.overviewFixture;
    fixture.readPages = [];
    fixture.holdPage = 7;
  });
  await field.press("Enter");
  await page.waitForFunction(() => typeof window.overviewFixture.releaseRead === "function");
  await pager.getByText(/Loading page 7/).waitFor();
  await field.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.overviewFixture.readPages.filter(p => p !== 1)), [7]);
  await page.evaluate(() => window.overviewFixture.releaseRead());
  await pager.getByText("Page 7 of 8").waitFor();
  await page.getByText("Review the interrupted checkout").waitFor();
  assert.equal(await field.evaluate(node => node === document.activeElement), true);
  assert.equal(await field.inputValue(), "");
  assert.equal(await pager.locator("[aria-live]").innerText(), "Page 7 of 8");
  await assertNoHorizontalOverflow(page);
  await capture(page, "overview-jump-360");
  await page.setViewportSize({ width: 1280, height: 800 });
  await assertNoHorizontalOverflow(page);
  await capture(page, "overview-jump-wide");
  await field.fill("1");
  await pager.getByRole("button", { name: "Go", exact: true }).click();
  await pager.getByText("Page 1 of 8").waitFor();
  assert.deepEqual(await page.evaluate(() => window.overviewFixture.controls), []);
});

test("Overview jump rejects invalid, partial and changed pages without a stray request", async t => {
  const page = await openOverview(t, { width: 360, height: 620 }, "overview-jump-invalid", 0, jumpPages());
  await page.getByRole("button", { name: /Needs attention 76/ }).click();
  await page.getByText("Page 1 of 8").waitFor();
  const field = page.getByRole("textbox", { name: "Go to page" });
  assert.equal(await field.count(), 1);
  for (const invalid of ["0", "7.5", "2e0", "9", ""]) {
    await field.fill(invalid);
    await field.press("Enter");
    await page.getByText("Enter a page from 1 to 8.").waitFor();
    assert.equal(await field.getAttribute("aria-invalid"), "true");
  }
  await capture(page, "overview-jump-invalid");
  await field.fill("7");
  await page.evaluate(() => {
    const { attention } = window.overviewFixture.pages;
    attention[1] = { ...attention[1], page: { number: 1, count: 6 }, counts: { ...attention[1].counts, attention: 56 } };
  });
  await page.getByText("Page 1 of 6").waitFor();
  await field.press("Enter");
  await page.getByText("Enter a page from 1 to 6.").waitFor();
  await page.evaluate(() => {
    const { attention } = window.overviewFixture.pages;
    attention[1] = { ...attention[1], sources: { codex: "unavailable", worktrees: "available",
      observedAt: "2026-12-15T10:00:00Z" } };
  });
  await page.getByText("Page 1 · partial results").waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await page.getByText(/Enter a page/).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.overviewFixture.readPages.filter(p => p !== 1)), []);
});

test("Overview jump clears the view after the selected workspace is refused", async t => {
  const page = await openOverview(t, { width: 900, height: 740 }, "overview-jump-workspace", 0, jumpPages());
  await page.getByRole("button", { name: /Needs attention 76/ }).click();
  await page.getByText("Page 1 of 8").waitFor();
  await page.evaluate(() => { window.overviewFixture.denyPage = 7; });
  const field = page.getByRole("textbox", { name: "Go to page" });
  await field.fill("7");
  await field.press("Enter");
  await page.getByText("The selected workspace changed.").waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await workers(page).count(), 0);
  assert.equal(await page.getByText("Review the interrupted checkout").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.overviewFixture.controls), []);
});

test("Overview jump ignores a late page after the operator locks the view", async t => {
  const page = await openOverview(t, { width: 900, height: 740 }, "overview-jump-lock", 0, jumpPages());
  await page.getByRole("button", { name: /Needs attention 76/ }).click();
  await page.getByText("Page 1 of 8").waitFor();
  const field = page.getByRole("textbox", { name: "Go to page" });
  assert.equal(await field.count(), 1);
  await page.evaluate(() => { window.overviewFixture.holdPage = 7; });
  await field.fill("7");
  await field.press("Enter");
  await page.waitForFunction(() => typeof window.overviewFixture.releaseRead === "function");
  await page.getByRole("button", { name: "Lock overview" }).click();
  await page.evaluate(async () => {
    window.overviewFixture.releaseRead();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await field.count(), 0);
  assert.equal(await workers(page).count(), 0);
  assert.equal(await page.getByText("Review the interrupted checkout").count(), 0);
});

test("Overview pages keep the eleventh worker reachable and discard a late first-page poll", async (t) => {
  const pageOne = { ...projection(10), page: { number: 1, count: 2 } };
  const pageTwo = { ...projection(11), page: { number: 2, count: 2 }, panes: [projection(11).panes[10]] };
  const page = await openOverview(t, { width: 360, height: 620 }, "overview-pages", 10, { 1: pageOne, 2: pageTwo });
  const pager = page.getByRole("navigation", { name: "Overview pages" });
  const previous = pager.getByRole("button", { name: "Previous", exact: true });
  const next = pager.getByRole("button", { name: "Next", exact: true });
  await pager.getByText("Page 1 of 2", { exact: true }).waitFor();
  assert.equal(await previous.getAttribute("aria-disabled"), "true");
  assert.equal(await next.getAttribute("aria-disabled"), "false");
  assert.equal(await workers(page).count(), 10);
  await workers(page).first().getByRole("button", { expanded: false }).press("Enter");
  await workers(page).getByRole("button", { expanded: true }).waitFor();
  await page.evaluate(() => { window.overviewFixture.holdPage = 1; });
  await page.waitForFunction(() => typeof window.overviewFixture.releaseRead === "function");

  await next.press("Enter");
  await pager.getByText("Page 2 of 2", { exact: true }).waitFor();
  const secondId = pageTwo.panes[0].session.id;
  assert.deepEqual(await workers(page).evaluateAll((panes) => panes.map((pane) => pane.dataset.sessionId)), [secondId]);
  assert.equal(await workers(page).getByRole("button", { expanded: true }).count(), 0);
  assert.equal(await next.getAttribute("aria-disabled"), "true");
  assert.equal(await next.evaluate((node) => node === document.activeElement), true);
  await assertNoHorizontalOverflow(page);
  await capture(page, "overview-page-two-narrow");

  await page.evaluate(async () => {
    window.overviewFixture.releaseRead();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await workers(page).first().getAttribute("data-session-id"), secondId);
  await next.press("Space");
  assert.equal(await page.evaluate(() => window.overviewFixture.readPages.includes(3)), false);
  await previous.press("Space");
  await pager.getByText("Page 1 of 2", { exact: true }).waitFor();
  assert.equal(await previous.getAttribute("aria-disabled"), "true");
  assert.equal(await previous.evaluate((node) => node === document.activeElement), true);
  assert.equal(await workers(page).count(), 10);
  assert.equal(await workers(page).getByRole("button", { expanded: true }).count(), 0);
});
