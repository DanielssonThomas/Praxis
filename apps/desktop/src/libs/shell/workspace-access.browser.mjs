import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const viewport = { width: 1280, height: 800 };
const views = {
  Overview: { content: "No native session assignments are registered.", form: "Open Overview", unlock: "Open overview", lock: "Lock overview" },
  Reports: { content: "No measurements in this range.", form: "Open reports", unlock: "Open reports", lock: "Lock reports" },
  Kanban: { content: "No tasks on the selected Hermes board.", form: "Open Kanban", unlock: "Open board", lock: "Lock board" },
  Activity: { content: "No activity.", form: "Unlock activity", unlock: "Unlock activity", lock: "Lock activity" },
};
const disposableToken = "disposable-workspace-fixture";

function installWorkspaceAccess({ connection, managed, acceptManaged, disposableToken, recoveringStartup = false, initialWorkspaceUnavailable = false, dispatcherTransfer = false, paging = false }) {
  const model = "fixture-local-model";
  const authorized = new Set();
  const calls = [];
  const settings = {
    schemaVersion: 1, policy: { axiomEnabled: true, profiles: [] },
    manager: { runtime: "hermes", profile: "praxis-manager", model },
    worker: { runtime: "hermes", model },
    budgets: { maxTaskTokens: null, maxTaskUsd: null }, memory: { enabled: true }, display: { autoPresent: true },
    reports: { collectionEnabled: true, retentionDays: 90, visibleMetrics: ["tokens"], allowExport: false, allowClearHistory: false },
  };
  let approved = false;
  let selectedWorkspace = "workspace_fixture";
  let deferredWorkspace;
  let waitingForWorkspace = false;
  let temporaryWorkspaceFailure = initialWorkspaceUnavailable;
  let workspaceReadFailures = 0;
  let observedWorkspace = false;
  let overviewReadFailure;
  const overviewPages = [];
  let refusePage = 0;
  let holdPage = false;
  let releasePage;
  let stalePage;
  const overviewProjection = (view, number, stale = false) => ({
    panes: [], page: { number, count: view === "attention" ? 2 : 1 },
    counts: { active: 0, attention: stale ? 999 : 16, history: 3 },
    association: { available: true, reason: null },
  });
  let statusChecks = 0;
  let enrollmentPending = false;
  let diagnosticsCalls = 0;
  let waitForDispatcher, managerWorkspace, disconnectedChecks = 0;
  let offer = null;
  let displayedQuestion = null;
  let automatic = true;
  let presentationPolls = 0;
  const presentationReceipts = [];
  window.workspaceFixture = {
    calls,
    get dispatcherPending() { return Boolean(waitForDispatcher); },
    get managerWorkspace() { return managerWorkspace; },
    get disconnectedChecks() { return disconnectedChecks; },
    releaseDispatcher() { waitForDispatcher?.resolve(); },
    disconnectManager() { connection = "unavailable"; authorized.clear(); },
    restoreManagerConnection(workspace = selectedWorkspace) { selectedWorkspace = workspace; connection = "connected"; },
    selectWorkspaceAwaitingEnrollment() { selectedWorkspace = "workspace_unfinished"; enrollmentPending = true; },
    removeManagedAccess() { managed = false; },
    delayWorkspaceRead() {
      deferredWorkspace = Promise.withResolvers();
    },
    releaseWorkspaceRead() { deferredWorkspace?.resolve(); },
    failNextWorkspaceRead() { temporaryWorkspaceFailure = true; },
    failNextOverviewRead(code) { overviewReadFailure = code; },
    overviewPages,
    failNavigation(times = 1) { refusePage = times; },
    holdNavigation() { holdPage = true; },
    get waitingForPage() { return Boolean(releasePage); },
    releaseNavigation(stale = false) {
      stalePage = stale;
      releasePage?.();
      releasePage = undefined;
    },
    get waitingForWorkspace() { return waitingForWorkspace; },
    get workspaceReadFailures() { return workspaceReadFailures; },
    get observedWorkspace() { return observedWorkspace; },
    get approved() { return approved; },
    get statusChecks() { return statusChecks; },
    get diagnosticsCalls() { return diagnosticsCalls; },
    present(request, auto = true) { offer = request; automatic = auto; displayedQuestion = null; },
    revokeQuestionPresentation() { offer = null; displayedQuestion = null; },
    get presentationPolls() { return presentationPolls; },
    presentationReceipts,
  };
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    transformCallback: () => 1,
    unregisterCallback: () => {},
    async invoke(command, args) {
      const connected = connection === "connected";
      const inventory = {
        nodeVersion: "24.22.3", systemNodeVersion: "24.22.3", hermesVersion: "0.23.5", hermesReady: true,
        hermesMinimumVersion: "0.23.5", hermesUpdateRequired: false, workerProfile: "praxis-worker",
        hermesCodexSignIn: false, axiomRequired: true, axiomReady: true, managerProfile: "praxis-manager",
        managerReady: connected, workerReady: connected, localAccessReady: connected, provider: connected ? "ready" : "choose",
        installedTools: [], manual: false, problem: null,
        providers: [{ kind: "existingHermes", managerModel: model, workerModel: model, managerEffort: null, workerEffort: null,
          models: [{ id: model, efforts: [] }], credentialDetected: true }],
      };
      switch (command) {
        case "host_diagnostics":
          diagnosticsCalls += 1;
          return null;
        case "host_status":
          statusChecks += 1;
          if (recoveringStartup && statusChecks === 1) throw { code: "host_timed_out" };
          if (recoveringStartup && statusChecks <= 3) return { stage: "starting", retryAfterMs: 120 };
          if (!connected) disconnectedChecks += 1;
          return { stage: "ready", nodeVersion: "24.22.3", managerConnection: connection, deviceOperator: managed,
            workspaceEnrollmentPending: enrollmentPending, retryAfterMs: 120 };
        case "plugin:window|is_decorated":
        case "plugin:window|is_maximized": return false;
        case "setup_environment": return { os: "windows", architecture: "x64", hostDirectory: "C:/fixture/host" };
        case "setup_codex_sign_in":
          if (args.request.action === "recover") {
            return { stage: "idle", attempt: null, canOpenBrowser: false, deviceCode: null, problem: null };
          }
          throw new Error("Unexpected setup sign-in request");
        case "inspect_setup": return inventory;
        case "apply_setup":
          if (args.request.approved !== true) throw new Error("Setup needs approval");
          approved = true;
          connection = "connected";
          managed = true;
          return { ...inventory, managerReady: true, workerReady: true, localAccessReady: true, provider: "ready" };
        case "read_settings": return settings;
        case "exchange_desktop_presentation": {
          const { kind, submissionId, status } = args.operation;
          if (kind === "poll") {
            presentationPolls += 1;
            return { accepted: connected, offer: connected ? offer : null, displayedQuestion: connected ? displayedQuestion : null, automatic };
          }
          if (kind === "acknowledge") {
            presentationReceipts.push({ submissionId, status });
            if (offer?.submissionId === submissionId && offer.target === "worker_question" && status === "displayed") displayedQuestion = submissionId;
            if (displayedQuestion === submissionId && status === "dismissed") displayedQuestion = null;
            if (offer?.submissionId === submissionId) offer = null;
          }
          return { accepted: connected, offer: null, automatic };
        }
        case "read_workspace_registry":
        case "unlock_workspace_registry": {
          if (temporaryWorkspaceFailure) {
            temporaryWorkspaceFailure = false;
            workspaceReadFailures += 1;
            throw { code: "unavailable", message: "The workspace registry is warming up." };
          }
          const opening = command === "unlock_workspace_registry";
          if (opening && connected && managed && args.credential === "") authorized.add("workspaces");
          if (!connected || !managed || !authorized.has("workspaces")) throw { code: "locked", message: "Workspace access is required." };
          const selected = selectedWorkspace === null ? null : { id: selectedWorkspace };
          if (deferredWorkspace) {
            waitingForWorkspace = true;
            await deferredWorkspace.promise;
            deferredWorkspace = undefined;
            waitingForWorkspace = false;
          }
          observedWorkspace = true;
          return { selected };
        }
        case "unlock_manager":
          managerWorkspace = selectedWorkspace;
          return { messages: [], context: null, ...(dispatcherTransfer ? { workspaceInit: { workspaceId: selectedWorkspace, state: "ready", canRefresh: false } } : {}) };
        case "manager_dispatcher_transfer":
          if (!dispatcherTransfer || !managed) throw { code: "locked", message: "Dispatcher approval was revoked." };
          if (args.approval === null) return { status: "review", id: "a".repeat(64), proof: "b".repeat(64) };
          if (args.approval.approved !== true) throw new Error("Explicit approval required");
          waitForDispatcher = Promise.withResolvers();
          await waitForDispatcher.promise;
          return { status: "complete" };
      }
      const [verb, scope] = command.startsWith("kanban_")
        ? [command.split("_")[1], "kanban"]
        : command.split("_");
      const credential = args?.token ?? args?.request?.credential ?? args?.credential;
      calls.push({ verb, scope, credentialKind: credential === "" ? "device" : credential ? "manual" : null });
      if (verb === "read" && scope === "overview" && overviewReadFailure) {
        const code = overviewReadFailure;
        overviewReadFailure = undefined;
        throw { code, message: "The Overview read failed." };
      }
      if (verb === "lock") {
        authorized.delete(scope);
        return;
      }
      if (verb === "unlock" && connected && (credential === disposableToken || (managed && acceptManaged && credential === ""))) {
        authorized.add(scope);
      } else if (!connected || !authorized.has(scope) || verb === "unlock") {
        if (scope === "kanban") throw { kind: "operator_required" };
        throw { code: verb === "unlock" ? "denied" : "locked", message: "The fixture did not authorize access." };
      }
      switch (scope) {
        case "overview": {
          if (!paging) return { panes: [], page: { number: 1, count: 1 }, association: { available: true, reason: null } };
          const view = args?.request?.view ?? "active";
          const number = args?.request?.page ?? 1;
          overviewPages.push({ view, number, verb });
          if (verb === "read" && view === "attention") {
            if (refusePage > 0) {
              refusePage--;
              throw { code: "unavailable", message: "The Overview read failed." };
            }
            if (holdPage) {
              holdPage = false;
              await new Promise(resolve => { releasePage = resolve; });
              return overviewProjection(view, number, stalePage);
            }
          }
          return overviewProjection(view, number);
        }
        case "kanban": return { tasks: [], provider: { available: true } };
        case "reports": return { days: args?.request?.days ?? args.days, preferences: settings.reports, buckets: [] };
        case "activity": return [];
        default: throw new Error(`Unexpected workspace fixture command: ${command}`);
      }
    },
  };
}

function start(t, observation, fragment = "", options = {}) {
  const fixture = { connection: "connected", managed: true, acceptManaged: true, ...options, disposableToken };
  return open(t, viewport, observation, fragment, {
    workspaceConnected: false,
    initialize: { content: `(${installWorkspaceAccess})(${JSON.stringify(fixture)})` },
  });
}

async function navigate(page, view, menu = false) {
  if (view === "Activity") {
    await page.getByRole("button", { name: "Activity", exact: true }).click();
  } else if (menu) {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("link", { name: view, exact: true }).click();
  } else {
    const command = page.getByRole("textbox", { name: "Command", exact: true });
    await command.fill(`/${view.toLowerCase()}`);
    await command.press("Enter");
  }
  if (view !== "Activity") await page.getByRole("heading", { level: 1, name: view, exact: true }).waitFor();
}

function form(page, view) {
  return page.getByRole("form", { name: views[view].form, exact: true });
}

function content(page, view) {
  return page.getByText(views[view].content, { exact: true });
}

test("the presented worker question is read-only text and closes when its scoped display is revoked", async (t) => {
  const page = await start(t, "worker-question-presentation", "#/manager");
  const text = "Use <button>the first fixture</button> or wait for approval?";
  const present = (submissionId, automatic) => page.evaluate(({ submissionId, automatic, text }) => {
    window.workspaceFixture.present({ submissionId, workspaceId: "workspace_fixture", target: "worker_question", reviewId: null,
      questionId: "event_exact_question", question: { sessionId: "session_question_worker", worker: "Review worker", message: text } }, automatic);
  }, { submissionId, automatic, text });
  const pending = page.getByRole("complementary", { name: "Manager presentation request" });
  const card = page.getByRole("complementary", { name: "Worker question", exact: true });

  await present("fixture-question-manual", false);
  await pending.getByText("Worker question requested").waitFor();
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  await pending.getByRole("button", { name: "Open", exact: true }).click();
  await card.getByText("Review worker", { exact: true }).waitFor();
  await card.getByText(text, { exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: "the first fixture" }).count(), 0);
  assert.match(page.url(), /#\/manager$/);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await card.waitFor({ state: "hidden" });

  await present("fixture-question-revoked", true);
  await card.getByText(text, { exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.revokeQuestionPresentation());
  await card.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.workspaceFixture.presentationReceipts), [
    { submissionId: "fixture-question-manual", status: "displayed" }, { submissionId: "fixture-question-manual", status: "dismissed" },
    { submissionId: "fixture-question-revoked", status: "displayed" },
  ]);
});

test("desktop presentation respects the modal, saved preference, workspace guard and editor drafts", async (t) => {
  const page = await start(t, "desktop-presentation", "#/manager");
  const command = page.getByRole("textbox", { name: "Command", exact: true });
  const request = (target, submissionId, automatic = true, workspaceId = "workspace_fixture") => page.evaluate(
    ({ target, submissionId, automatic, workspaceId }) => window.workspaceFixture.present({ target, submissionId, workspaceId, reviewId: null }, automatic),
    { target, submissionId, automatic, workspaceId });
  const offer = page.getByRole("complementary", { name: "Manager presentation request" });
  await command.fill("Keep this Manager draft");
  await page.evaluate(() => {
    const modal = document.createElement("dialog");
    modal.id = "presentation-fixture-dialog";
    modal.textContent = "Existing editor dialog";
    document.body.append(modal);
    modal.showModal();
  });
  await request("overview", "fixture-modal");
  await page.locator(".presentation-request").waitFor();
  assert.match(page.url(), /#\/manager$/);
  assert.deepEqual(await page.evaluate(() => window.workspaceFixture.presentationReceipts), []);
  await page.evaluate(() => document.getElementById("presentation-fixture-dialog").close());
  await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor();
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("link", { name: "Manager", exact: true }).click();
  await page.locator('main[data-view="manager"]').waitFor();
  assert.equal(await command.inputValue(), "Keep this Manager draft");

  await request("reports", "fixture-manual", false);
  await offer.getByText("Reports requested").waitFor();
  assert.match(page.url(), /#\/manager$/);
  await offer.getByRole("button", { name: "Open", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Reports" }).waitFor();
  await page.getByRole("complementary", { name: "Manager presentation", exact: true }).getByRole("button", { name: "Dismiss" }).click();
  await page.waitForFunction(() => window.workspaceFixture.presentationReceipts.some((receipt) => receipt.status === "dismissed"));

  const priorPolls = await page.evaluate(() => window.workspaceFixture.presentationPolls);
  await request("overview", "fixture-wrong-workspace", true, "workspace_elsewhere");
  await page.waitForFunction((previous) => window.workspaceFixture.presentationPolls > previous, priorPolls);
  await offer.waitFor({ state: "hidden" });
  assert.match(page.url(), /#\/reports$/);
  assert.deepEqual(await page.evaluate(() => window.workspaceFixture.presentationReceipts), [
    { submissionId: "fixture-modal", status: "displayed" }, { submissionId: "fixture-manual", status: "displayed" },
    { submissionId: "fixture-manual", status: "dismissed" },
  ]);

  await navigate(page, "Settings", true);
  const editor = page.getByRole("textbox", { name: "Manager model", exact: true });
  await editor.fill("unsaved fixture model");
  await editor.blur();
  await request("overview", "fixture-editor");
  await offer.getByText("Overview requested").waitFor();
  await offer.getByRole("button", { name: "Open", exact: true }).click();
  await offer.getByRole("status").getByText("Finish the current editor before opening this request.").waitFor();
  assert.equal(await editor.inputValue(), "unsaved fixture model");
  assert.match(page.url(), /#\/settings$/);
});

test("approved setup opens the workspace and lets the operator visit each protected view directly", async (t) => {
  const page = await start(t, "workspace-after-approval", "", { connection: "unconfigured", managed: false });
  const approve = page.getByRole("button", { name: "Approve and set up", exact: true });
  await approve.waitFor();
  assert.equal(await page.evaluate(() => window.workspaceFixture.approved), false);
  await approve.click();
  const complete = page.getByRole("dialog", { name: "Connection ready", exact: true });
  await complete.getByRole("button", { name: "Go to workspace", exact: true }).click();
  await page.locator("#manager-context-toggle").waitFor();
  for (const [view, menu] of [["Overview", true], ["Reports", false], ["Kanban", true], ["Activity", false]]) {
    await navigate(page, view, menu);
    await content(page, view).waitFor();
    assert.equal(await form(page, view).count(), 0);
    await capture(page, `workspace-open-${view.toLowerCase()}`);
  }
  await navigate(page, "Settings");
  await page.getByRole("form", { name: "Portable settings" }).waitFor();
  assert.equal(await page.evaluate(() => window.workspaceFixture.approved), true);
  await navigate(page, "Manager", true);
  await page.locator("#manager-context-toggle").waitFor();
});

for (const view of Object.keys(views)) {
  test(`${view} opens from a verified start and stays locked until an explicit unlock`, async (t) => {
    const route = view === "Activity" ? "#/manager" : `#/${view.toLowerCase()}`;
    const page = await start(t, `workspace-reopen-${view.toLowerCase()}`, route);
    if (view === "Activity") await navigate(page, view);
    await content(page, view).waitFor();
    if (view !== "Activity") assert.equal(new URL(page.url()).hash, route);
    await page.getByRole("button", { name: views[view].lock, exact: true }).click();
    await form(page, view).waitFor();
    if (view === "Activity") await navigate(page, view);
    else await navigate(page, "Settings");
    await navigate(page, view);
    await form(page, view).waitFor();
    await content(page, view).waitFor({ state: "hidden" });
    assert.equal(await page.evaluate((scope) => window.workspaceFixture.calls.filter(
      (call) => call.scope === scope && call.verb === "unlock",
    ).length, view.toLowerCase()), 1);
    await form(page, view).getByRole("button", { name: views[view].unlock, exact: true }).click();
    await content(page, view).waitFor();
  });
}

test("root launch waits through a timeout and starting reports before opening Manager", async t => {
  const page = await start(t, "workspace-recovering-root", "#/", { recoveringStartup: true });
  await page.waitForFunction(() => window.workspaceFixture.statusChecks >= 4, undefined, { timeout: 10000 });
  await page.getByRole("heading", { name: "Manager", exact: true }).waitFor({ timeout: 3000 });
  assert.equal(new URL(page.url()).hash, "#/manager");
  assert.equal(await page.evaluate(() => window.workspaceFixture.approved), false);
});

test("a direct route waits for its existing managed connection during startup", async (t) => {
  const route = "#/reports";
  const page = await start(t, "workspace-reopen-while-starting", route, { connection: "unavailable" });
  await page.getByText("Checking workspace access…", { exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Setup", exact: true }).count(), 0);
  await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
  await page.waitForFunction(() => window.workspaceFixture.diagnosticsCalls > 0);
  assert.equal(await content(page, "Reports").count(), 0);
  assert.equal(await page.evaluate(() => window.workspaceFixture.calls.length), 0);
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await content(page, "Reports").waitFor();
  assert.equal(new URL(page.url()).hash, route);
  assert.equal(await form(page, "Reports").count(), 0);
});

test("pending enrollment replaces the previously open workspace even when Manager stays connected", async (t) => {
  const page = await start(t, "workspace-enrollment-after-selection", "#/overview");
  await content(page, "Overview").waitFor();
  await page.evaluate(() => window.workspaceFixture.selectWorkspaceAwaitingEnrollment());
  await page.getByRole("region", { name: "Workspace enrollment" }).waitFor();
  assert.equal(await content(page, "Overview").count(), 0);
  assert.equal(await page.getByRole("textbox", { name: "Command", exact: true }).count(), 0);
});

test("manual configuration still validates an operator token", async (t) => {
  const page = await start(t, "workspace-manual-authorization", "#/reports", { managed: false });
  const unlock = form(page, "Reports");
  const token = unlock.getByLabel("Operator token");
  await token.fill("disposable-denied-fixture");
  await unlock.getByRole("button", { name: "Open reports" }).click();
  await page.getByText("The fixture did not authorize access.", { exact: true }).waitFor();
  assert.equal(await content(page, "Reports").count(), 0);
  assert.equal(await token.inputValue(), "");
  await token.fill(disposableToken);
  await unlock.getByRole("button", { name: "Open reports" }).click();
  await content(page, "Reports").waitFor();
});

test("a rejected device credential leaves protected content hidden and lets the operator retry", async (t) => {
  const page = await start(t, "workspace-device-denial", "#/overview", { acceptManaged: false });
  await page.getByText("The fixture did not authorize access.", { exact: true }).waitFor();
  await form(page, "Overview").waitFor();
  assert.equal(await content(page, "Overview").count(), 0);
  assert.equal(await page.evaluate(() => window.workspaceFixture.calls.filter(
    (call) => call.verb === "unlock" && call.credentialKind === "device",
  ).length), 1);
});

test("losing verified managed access removes already rendered protected content", async (t) => {
  const page = await start(t, "workspace-device-disconnect", "#/overview");
  await content(page, "Overview").waitFor();
  await navigate(page, "Activity");
  await content(page, "Activity").waitFor();
  await page.evaluate(() => window.workspaceFixture.removeManagedAccess());
  await content(page, "Overview").waitFor({ state: "hidden" });
  await content(page, "Activity").waitFor({ state: "hidden" });
  await form(page, "Overview").getByLabel("Operator token").waitFor();
  await form(page, "Activity").getByLabel("Operator token").waitFor();
});

async function pagingOverview(t, name) {
  const page = await start(t, "overview-navigation-" + name, "#/overview", { paging: true });
  const button = page.getByRole("button", { name: /Needs attention 16/ });
  await button.waitFor();
  await page.waitForFunction(() => window.workspaceFixture.observedWorkspace && window.workspaceFixture.statusChecks > 1);
  return { page, button };
}

for (const target of [1, 2]) test("Overview navigation resumes the same managed selection on page " + target, async t => {
  const { page, button } = await pagingOverview(t, "resume-" + target);
  if (target === 2) {
    await button.click();
    await page.getByText("Page 1 of 2").waitFor();
  }
  await page.evaluate(() => window.workspaceFixture.holdNavigation());
  await (target === 1 ? button : page.getByRole("button", { name: "Next", exact: true })).click();
  await page.waitForFunction(() => window.workspaceFixture.waitingForPage);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor();
  assert.equal(await button.count(), 0);
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await page.getByText("Page " + target + " of 2").waitFor({ timeout: 5000 });
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  await page.evaluate(async () => {
    window.workspaceFixture.releaseNavigation(true);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByText(/Needs attention 999/).count(), 0);
  assert.equal(await page.evaluate(() => window.workspaceFixture.calls.filter(
    x => x.scope === "overview" && !["read", "unlock"].includes(x.verb)).length), 0);
  if (target === 2) await capture(page, "overview-resumed-page");
});

test("Overview navigation repeats a lost page read once while the same workspace is verified", async t => {
  const { page, button } = await pagingOverview(t, "short-loss");
  await page.evaluate(() => window.workspaceFixture.failNavigation());
  await button.click();
  await page.getByText("Page 1 of 2").waitFor({ timeout: 4000 });
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  assert.equal(await page.evaluate(() => window.workspaceFixture.overviewPages.filter(p => p.view === "attention").length), 2);
});

test("Overview navigation explains persistent loss and never loops on a missing page", async t => {
  const { page, button } = await pagingOverview(t, "persistent-loss");
  await page.evaluate(() => window.workspaceFixture.failNavigation(20));
  await button.click();
  await page.getByText(/could not load.*Overview.*System health/i).waitFor({ timeout: 4000 });
  await form(page, "Overview").waitFor();
  assert.equal(await button.count(), 0);
  const checks = await page.evaluate(() => window.workspaceFixture.statusChecks);
  await page.waitForFunction(n => window.workspaceFixture.statusChecks >= n + 4, checks);
  assert.equal(await page.evaluate(() => window.workspaceFixture.overviewPages.filter(p => p.view === "attention").length), 2);
  await capture(page, "overview-page-lost");
  const health = page.getByRole("link", { name: "Open System health" });
  await health.waitFor({ timeout: 2000 });
  await health.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(/#\/health$/);
});

for (const when of ["before", "during"]) test("Overview navigation checks workspace " + when + " read recovery", async t => {
  const { page, button } = await pagingOverview(t, "changed-" + when);
  await page.evaluate(when => {
    const f = window.workspaceFixture;
    f.failNavigation();
    if (when === "before") f.restoreManagerConnection("workspace_other");
    else f.holdNavigation();
  }, when);
  await button.click();
  if (when === "during") {
    await page.waitForFunction(() => window.workspaceFixture.waitingForPage, undefined, { timeout: 4000 });
    await page.getByText("Checking the selected workspace before reloading Overview…", { exact: true }).waitFor({ timeout: 3000 });
    assert.equal(await button.count(), 0);
    await page.evaluate(() => {
      window.workspaceFixture.restoreManagerConnection("workspace_other");
      window.workspaceFixture.releaseNavigation(true);
    });
  }
  await page.getByText(/could not verify.*workspace.*reopen Overview/i).waitFor({ timeout: 4000 });
  assert.equal(await page.getByText(/Needs attention/).count(), 0);
  assert.equal(await page.evaluate(() => window.workspaceFixture.overviewPages.filter(p => p.view === "attention").length),
    when === "before" ? 1 : 2);
});

test("Overview navigation keeps the page when host polling notices a disconnect after the page arrives", async t => {
  const { page, button } = await pagingOverview(t, "settled");
  await button.click();
  await page.getByText("Page 1 of 2").waitFor();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByText("Page 2 of 2").waitFor();
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor();
  assert.equal(await button.count(), 0);
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await page.getByText("Page 2 of 2").waitFor({ timeout: 5000 });
  assert.equal(await button.getAttribute("aria-pressed"), "true");
});

test("Overview navigation forgets an abandoned request on a different route", async t => {
  const { page, button } = await pagingOverview(t, "abandoned");
  await page.evaluate(() => window.workspaceFixture.holdNavigation());
  await button.click();
  await page.waitForFunction(() => window.workspaceFixture.waitingForPage);
  await navigate(page, "Kanban", true);
  await content(page, "Kanban").waitFor();
  await page.waitForURL(/#\/kanban$/);
  await page.evaluate(async () => {
    window.workspaceFixture.releaseNavigation(true);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await navigate(page, "Overview");
  await page.getByRole("button", { name: /Active 0/ }).waitFor({ timeout: 3000 });
  assert.equal(await page.getByText(/Needs attention 999/).count(), 0);
  assert.equal(await button.getAttribute("aria-pressed"), "false");
});

test("Overview navigation discards a pending page when explicitly locked", async t => {
  const { page, button } = await pagingOverview(t, "locked");
  await page.evaluate(() => window.workspaceFixture.holdNavigation());
  await button.click();
  await page.waitForFunction(() => window.workspaceFixture.waitingForPage);
  await page.getByRole("button", { name: "Lock overview", exact: true }).click();
  await page.getByText("Overview locked.", { exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.releaseNavigation(true));
  await form(page, "Overview").getByRole("button", { name: "Open overview" }).click();
  await page.getByRole("button", { name: /Active 0/ }).waitFor({ timeout: 3000 });
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  assert.equal(await page.evaluate(() => window.workspaceFixture.overviewPages.filter(p => p.view === "attention").length), 1);
});

for (const failure of ["unavailable", "denied", "setup_required"]) test("Overview navigation refuses to resume after " + failure, async t => {
  const { page, button } = await pagingOverview(t, "refused-" + failure);
  await page.evaluate(kind => {
    const f = window.workspaceFixture;
    if (kind === "unavailable") {
      f.failNavigation();
      f.failNextWorkspaceRead();
    } else f.failNextOverviewRead(kind);
  }, failure);
  await button.click();
  await page.getByText(failure === "unavailable" ? /could not verify.*workspace.*reopen Overview/i : "The Overview read failed.").waitFor({ timeout: 3000 });
  assert.equal(await button.count(), 0);
  assert.equal(await page.evaluate(() => window.workspaceFixture.overviewPages.filter(p => p.view === "attention").length),
    failure === "unavailable" ? 1 : 0);
  assert.equal(await page.evaluate(() => window.workspaceFixture.overviewPages.filter(p => p.verb === "unlock").length), 1);
});

test("Overview navigation distinguishes loss of device access from a host outage", async t => {
  const { page, button } = await pagingOverview(t, "operator-loss");
  await page.evaluate(() => window.workspaceFixture.holdNavigation());
  await button.click();
  await page.waitForFunction(() => window.workspaceFixture.waitingForPage);
  await page.evaluate(() => window.workspaceFixture.removeManagedAccess());
  await form(page, "Overview").getByLabel("Operator token").waitFor();
  await page.getByText(/automatic Overview access.*System health/i).waitFor({ timeout: 4000 });
  await page.evaluate(() => window.workspaceFixture.releaseNavigation(true));
  assert.equal(await page.getByText(/Needs attention/).count(), 0);
  await capture(page, "overview-operator-lost");
});

test("Overview navigation never automatically reopens a manually authorized view", async t => {
  const page = await start(t, "overview-navigation-manual", "#/overview", { paging: true, managed: false });
  const unlock = form(page, "Overview");
  await unlock.getByLabel("Operator token").fill(disposableToken);
  await unlock.getByRole("button", { name: "Open overview" }).click();
  await page.evaluate(() => window.workspaceFixture.failNavigation());
  await page.getByRole("button", { name: /Needs attention 16/ }).click();
  await page.getByText("The Overview read failed.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.workspaceFixture.overviewPages.filter(p => p.view === "attention").length), 1);
  assert.equal(await page.evaluate(() => window.workspaceFixture.calls.some(
    x => x.scope === "overview" && x.credentialKind === "device")), false);
});

test("Overview holds its route and automatically reopens the same workspace after Manager returns", async (t) => {
  const route = "#/overview";
  const page = await start(t, "overview-reconnect-same-workspace", route);
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
  await navigate(page, "Activity");
  await content(page, "Activity").waitFor();
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(new URL(page.url()).hash, route);
  await page.getByRole("heading", { level: 1, name: "Overview", exact: true }).waitFor();
  assert.equal(await content(page, "Overview").count(), 0);
  assert.equal(await content(page, "Activity").count(), 0);
  assert.equal(await page.getByRole("textbox", { name: "Command" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Lock overview" }).count(), 0);
  await capture(page, "overview-reconnecting");
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await content(page, "Overview").waitFor();
  assert.equal(new URL(page.url()).hash, route);
  assert.equal(await form(page, "Overview").count(), 0);
});

for (const workspace of ["workspace_other", null]) test(
  `Overview refuses automatic reopening with ${workspace ? "a different" : "no"} selected workspace`, async (t) => {
  const page = await start(t, `overview-reconnect-scope-${workspace ?? "missing"}`, "#/overview");
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor({ timeout: 5000 });
  await page.evaluate((selected) => window.workspaceFixture.restoreManagerConnection(selected), workspace);
  await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  assert.equal(await content(page, "Overview").count(), 0);
  assert.equal(await page.evaluate(() => window.workspaceFixture.calls.filter(
    ({ verb, scope }) => verb === "unlock" && scope === "overview",
  ).length), 1);
});

test("Overview discards a pending reconnect after the operator opens System health", async (t) => {
  const page = await start(t, "overview-reconnect-navigates-away", "#/overview");
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor();
  await page.evaluate(() => {
    window.workspaceFixture.delayWorkspaceRead();
    window.workspaceFixture.restoreManagerConnection();
  });
  await page.waitForFunction(() => window.workspaceFixture.waitingForWorkspace);
  await page.getByRole("banner").getByRole("link", { name: "System health", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "System health", exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.releaseWorkspaceRead());
  await page.waitForFunction(() => !window.workspaceFixture.waitingForWorkspace);
  assert.equal(new URL(page.url()).hash, "#/health");
  assert.equal(await content(page, "Overview").count(), 0);
  assert.equal(await page.getByRole("textbox", { name: "Command" }).count(), 0);
  await page.goBack();
  await page.getByRole("button", { name: "Open workspace", exact: true }).click();
  await navigate(page, "Overview");
  await content(page, "Overview").waitFor();
  assert.equal(await page.evaluate(() => window.workspaceFixture.approved), false);
});

test("Overview retries an unavailable workspace read while keeping protected content hidden", async (t) => {
  const page = await start(t, "overview-reconnect-registry-warming-up", "#/overview");
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  const reconnect = page.getByText("Reconnecting to the Hermes Manager…", { exact: true });
  await reconnect.waitFor();
  await page.evaluate(() => {
    window.workspaceFixture.failNextWorkspaceRead();
    window.workspaceFixture.restoreManagerConnection();
  });
  await page.waitForFunction(() => window.workspaceFixture.workspaceReadFailures === 1);
  await reconnect.waitFor({ timeout: 500 });
  assert.equal(await content(page, "Overview").count(), 0);
  await content(page, "Overview").waitFor({ timeout: 5000 });
  assert.equal(new URL(page.url()).hash, "#/overview");
});

test("Overview retries its first workspace observation before a later Manager interruption", async (t) => {
  const page = await start(t, "overview-reconnect-first-workspace-observation", "#/overview", { initialWorkspaceUnavailable: true });
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.workspaceReadFailures === 1);
  await page.waitForFunction(() => window.workspaceFixture.observedWorkspace, undefined, { timeout: 5000 });
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor({ timeout: 5000 });
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await content(page, "Overview").waitFor();
});

for (const code of ["unavailable", "denied"]) test(
  `Overview ${code === "unavailable" ? "retains" : "forgets"} verified scope when projection reports ${code} before host polling`, async (t) => {
  const page = await start(t, `overview-reconnect-projection-${code}`, "#/overview");
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
  await page.evaluate((failure) => window.workspaceFixture.failNextOverviewRead(failure), code);
  await page.getByText("The Overview read failed.", { exact: true }).waitFor();
  assert.equal(await content(page, "Overview").count(), 0);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  if (code === "unavailable") {
    await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor({ timeout: 5000 });
    await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
    await content(page, "Overview").waitFor();
  } else {
    await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  }
});

test("Overview stops automatic recovery when device operator access disappears", async (t) => {
  const page = await start(t, "overview-reconnect-device-loss", "#/overview");
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByText("Reconnecting to the Hermes Manager…", { exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.removeManagedAccess());
  await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  assert.equal(await content(page, "Overview").count(), 0);
});

test("a transient Manager disconnect does not reopen explicitly locked Overview", async (t) => {
  const page = await start(t, "overview-reconnect-preserves-lock", "#/overview");
  await content(page, "Overview").waitFor();
  await page.getByRole("button", { name: "Lock overview", exact: true }).click();
  await form(page, "Overview").waitFor();
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  assert.equal(await content(page, "Overview").count(), 0);
});

for (const reopenBeforeGo of [false, true, "scan", "resume scan"]) test(
  "fresh Setup enters explicit working folder enrollment " + (reopenBeforeGo === "resume scan" ? "and retains agreed roots after a scan interruption"
    : reopenBeforeGo === "scan" ? "and scans the selected workspace" : reopenBeforeGo ? "after restarting before Go to workspace" : "before Manager"),
  async (t) => {
  const installPending = `(${installWorkspaceAccess})(${JSON.stringify({ connection: "unconfigured", managed: false, acceptManaged: true, disposableToken })});
    const shellInvoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
    let pending = sessionStorage.getItem("fixture-enrollment-pending") === "1";
    let mode = sessionStorage.getItem("fixture-enrollment-mode");
    let reportScan;
    let releaseDefer;
    let holdDefer = false;
    let releasePreference;
    let savedPreference;
    const worker = { name: "praxis-guided-fixture", model: "fixture-model", provider: "custom", reviewId: "review", problem: null };
    const preparedWorker = () => sessionStorage.getItem("fixture-worker-ready")
      ? { ...worker, status: "ready", identity: "a".repeat(64) }
      : { ...worker, status: "available", identity: null };
    window.discoveryFixture = { deferred: 0, scanned: 0, roots: [], scanIds: [], registrations: [], preferenceSaves: 0, releaseScan() { reportScan(); },
      holdDefer() { holdDefer = true; }, releaseDefer() { releaseDefer(); }, releasePreference() { releasePreference(); } };
    if (pending) window.workspaceFixture.restoreManagerConnection();
    const registry = () => ({ defaultRoot: "C:/fixture/workspace", workspaces: mode ? [{ id: "workspace_fixture", name: "Local workspace", kind: "personal" }] : [],
      selected: mode ? { schemaVersion: 1, id: "workspace_fixture", name: "Local workspace", mode, kind: "personal", root: "C:/fixture/workspace", rootStatus: "ready",
        onboarding: { discovery: pending ? "waiting" : "skipped", managerInit: "waiting" }, locations: {} } : null });
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === "read_settings" && savedPreference) return savedPreference;
      if (command === "save_settings") {
        window.discoveryFixture.preferenceSaves += 1;
        await new Promise((resolve) => { releasePreference = resolve; });
        savedPreference = args.settings;
        return savedPreference;
      }
      if (command === "host_status") return { ...await shellInvoke(command, args), deviceOperator: pending || Boolean(mode) || window.workspaceFixture.approved, workspaceEnrollmentPending: pending };
      if (command === "inspect_setup" && pending) return { ...await shellInvoke(command, args), guidedWorker: preparedWorker() };
      if (command === "apply_setup" && args.request.guidedWorker) {
        window.discoveryFixture.guidedApproval = args.request;
        sessionStorage.setItem("fixture-worker-ready", "1");
        return { guidedWorker: preparedWorker() };
      }
      if (command === "manager_delegation" && args.request.kind === "read_profile") {
        return { workspaceId: "workspace_fixture", profile: sessionStorage.getItem("fixture-worker-selected") ? worker : null, availability: "ready" };
      }
      if (command === "manager_delegation" && args.request.kind === "select_profile") {
        window.discoveryFixture.guidedSelection = args.request;
        sessionStorage.setItem("fixture-worker-selected", "1");
        return { workspaceId: "workspace_fixture", profile: worker, availability: "ready" };
      }
      if (command === "apply_setup") {
        const result = await shellInvoke(command, args);
        pending = true;
        sessionStorage.setItem("fixture-enrollment-pending", "1");
        return result;
      }
      if (command === "unlock_workspace_registry" || command === "read_workspace_registry") return registry();
      if (command === "create_workspace") {
        mode = args.workspace.mode;
        sessionStorage.setItem("fixture-enrollment-mode", mode);
        return registry();
      }
      if (command === "choose_workspace_onboarding") {
        window.discoveryFixture.deferred += 1;
        if (holdDefer) {
          document.querySelector('[aria-label="Select repository folders"]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
          await new Promise((resolve) => { releaseDefer = resolve; });
        }
        pending = false;
        sessionStorage.removeItem("fixture-enrollment-pending");
        return registry();
      }
      if (command === "workspace_repository_discovery" && args.request.action === "read") return { stage: "registry", data: { repositories: [{ id: "known", name: "Known", alias: "Known", checkouts: [{ id: "repair", path: "C:/fixture/repair" }, { id: "other", path: "C:/fixture/unselected" }] }] } };
      if (command === "workspace_repository_discovery" && args.request.action === "scan") {
        window.discoveryFixture.scanned += 1;
        window.discoveryFixture.roots.push(args.request.data.roots);
        window.discoveryFixture.scanIds.push(args.request.data.scanId);
        await new Promise((resolve) => { reportScan = resolve; });
        const retry = args.request.data.roots[0] === "C:/fixture/repair";
        const replacement = args.request.data.roots[0] === "C:/fixture/edited" || retry;
        if (replacement) return { stage: "report", data: {
          scannedRoots: ["C:/fixture/edited", ...(retry ? ["C:/fixture/repair"] : [])], scannedDirectories: retry ? 2 : 1,
          excluded: [{ path: "C:/fixture/edited/dist", reason: "generated" }], excludedCount: 1,
          failures: [{ path: "C:/fixture/edited/broken", reason: "invalid_metadata" }, ...(retry ? [] : [{ path: "C:/fixture/repair", reason: "unavailable" }])],
          failureCount: retry ? 1 : 2, skippedCount: 1, inaccessibleCount: retry ? 0 : 1, retryableRoots: retry ? [] : ["C:/fixture/repair"],
          partial: true, limited: false, cancelled: false, candidates: [
            { key: "edited-candidate", group: "group", label: "Project", path: "C:/fixture/edited/project", alreadyRegistered: false },
            { key: "known", group: "known", label: "Known", path: "C:/fixture/edited/known", alreadyRegistered: true }] } };
        return { stage: "report", data: { scannedRoots: args.request.data.roots, scannedDirectories: 1, excluded: [{ path: "C:/fixture/node_modules", reason: "generated" }], excludedCount: 1,
          failures: [], failureCount: 0, limited: false, partial: false, cancelled: false, candidates: [{ key: replacement ? "edited-candidate" : "candidate", group: "group", label: "Project", path: replacement ? "C:/fixture/edited/project" : "C:/fixture/workspace/project", linked: false, parent: null, remoteLabel: null, alias: null }] } };
      }
      if (command === "workspace_repository_discovery" && args.request.action === "register") {
        window.discoveryFixture.registrations.push(args.request.data);
        return { stage: "registry", data: { repositories: [] } };
      }
      if (command === "workspace_repository_discovery" && args.request.action === "cancel") {
        throw { code: "unavailable", message: "Fixture cancellation could not be confirmed." };
      }
      if (command === "workspace_repository_discovery") throw new Error("Discovery must be explicitly initiated");
      return shellInvoke(command, args);
    };`;
  const page = await open(t, viewport, "workspace-enrollment-first-run-" + reopenBeforeGo, "", { workspaceConnected: false, initialize: { content: installPending } });
  await page.getByRole("button", { name: "Approve and set up", exact: true }).click();
  const complete = page.getByRole("dialog", { name: "Connection ready", exact: true });
  if (reopenBeforeGo === true) {
    await complete.waitFor();
    await page.reload();
  } else {
    await complete.getByRole("button", { name: "Go to workspace", exact: true }).click();
  }
  await page.getByRole("region", { name: "Workspace enrollment" }).waitFor();
  assert.equal(await page.locator("#manager-context-toggle").count(), 0);
  const enrollment = page.getByRole("region", { name: "Workspace enrollment" });
  await enrollment.waitFor();
  assert.equal(await page.locator("#manager-context-toggle").count(), 0);
  const suggestedRoot = enrollment.getByRole("textbox", { name: "Workspace folder" });
  assert.equal(await suggestedRoot.inputValue(), "C:/fixture/workspace");
  await enrollment.getByRole("textbox", { name: "Workspace name" }).fill("Local workspace");
  await enrollment.getByRole("button", { name: "Create workspace" }).click();
  await enrollment.getByRole("heading", { name: "Discover repositories" }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem("fixture-enrollment-mode")), "new");
  assert.equal(await page.evaluate(() => window.discoveryFixture.scanned), 0);
  assert.equal(await enrollment.getByRole("textbox", { name: "Search folder 1" }).inputValue(), "C:/fixture/workspace");
  if (reopenBeforeGo === "resume scan") {
    await enrollment.getByRole("textbox", { name: "Search folder 1" }).fill("C:/fixture/edited");
    await enrollment.getByRole("button", { name: "Scan selected folders" }).click();
    await enrollment.getByText("Scanning the selected folders…").waitFor();
    await page.reload();
    const root = enrollment.getByRole("textbox", { name: "Search folder 1" });
    await root.waitFor();
    assert.equal(await root.inputValue(), "C:/fixture/edited");
    assert.equal(await page.evaluate(() => window.discoveryFixture.scanned), 0);
    await enrollment.getByRole("button", { name: "Scan selected folders" }).click();
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.roots), [["C:/fixture/edited"]]);
    await page.evaluate(() => window.discoveryFixture.releaseScan());
    await enrollment.getByText("C:/fixture/edited/project", { exact: true }).waitFor();
    return;
  }
  if (reopenBeforeGo === false) {
    const guided = enrollment.getByRole("region", { name: "Dedicated Worker" });
    await guided.getByRole("button", { name: "Review dedicated Worker" }).click();
    await guided.getByText("fixture-model", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.discoveryFixture.guidedApproval), undefined);
    await guided.getByRole("button", { name: "Cancel review" }).click();
    assert.equal(await page.evaluate(() => sessionStorage.getItem("fixture-worker-ready")), null);
    await guided.getByRole("button", { name: "Review dedicated Worker" }).click();
    await guided.getByRole("button", { name: "Approve dedicated Worker" }).click();
    await guided.getByRole("button", { name: "Use this Worker" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.guidedApproval), {
      approved: true, provider: null, agentImport: null, guidedWorker: "review",
    });
    await page.reload();
    await guided.getByRole("button", { name: "Review dedicated Worker" }).click();
    await guided.getByRole("button", { name: "Use this Worker" }).click();
    await guided.getByText("Prepared Worker selected", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.guidedSelection), {
      kind: "select_profile", workspaceId: "workspace_fixture", profile: "praxis-guided-fixture", preserveExisting: true,
      expectedIdentity: "a".repeat(64),
    });
    assert.equal(await page.evaluate(() => window.discoveryFixture.registrations.length), 0);
  }
  if (reopenBeforeGo === "scan") {
    await enrollment.getByRole("list", { name: "Agreed search roots" }).getByText("C:/fixture/workspace").waitFor();
    const root = enrollment.getByRole("textbox", { name: "Search folder 1" });
    const scan = enrollment.getByRole("button", { name: "Scan selected folders" });
    await scan.click();
    await enrollment.getByText("Scanning the selected folders…").waitFor();
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.roots), [["C:/fixture/workspace"]]);
    assert.equal(await scan.isDisabled(), true, "a pending scan disables another scan");
    await enrollment.getByRole("form", { name: "Select repository folders" }).dispatchEvent("submit");
    assert.equal(await page.evaluate(() => window.discoveryFixture.scanned), 1, "a pending scan ignores another submission");
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.roots), [["C:/fixture/workspace"]]);
    await page.evaluate(() => window.discoveryFixture.releaseScan());
    await enrollment.getByText("1 folders inspected. 1 exclusions. 0 failures.").waitFor();
    await enrollment.getByText("Project", { exact: false }).first().waitFor();
    await enrollment.getByText("Excluded paths").click();
    await enrollment.getByText("C:/fixture/node_modules · Generated folder").waitFor();
    await root.fill("");
    await scan.click();
    await enrollment.getByText("Enter or choose a folder to scan, or defer discovery to continue later.").waitFor();
    assert.equal(await page.evaluate(() => window.discoveryFixture.scanned), 1);
    await root.fill("C:/fixture/edited");
    await enrollment.getByRole("button", { name: "Include suggested folder: C:/fixture/repair" }).click();
    await enrollment.getByRole("list", { name: "Agreed search roots" }).getByText("C:/fixture/repair").waitFor();
    assert.deepEqual(await enrollment.getByRole("list", { name: "Agreed search roots" }).getByRole("listitem").allTextContents(), ["C:/fixture/edited", "C:/fixture/repair"]);
    await scan.click();
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.roots), [["C:/fixture/workspace"], ["C:/fixture/edited", "C:/fixture/repair"]]);
    await page.evaluate(() => window.discoveryFixture.releaseScan());
    await enrollment.getByText("C:/fixture/edited/project", { exact: true }).waitFor();
    await enrollment.getByRole("checkbox", { name: /Project/ }).check();
    await enrollment.getByText("Found: 1 · Already registered: 1").waitFor();
    await enrollment.getByText("Skipped: 1 · Excluded: 1 · Inaccessible: 1").waitFor();
    await enrollment.getByRole("button", { name: "Retry inaccessible root: C:/fixture/repair" }).click();
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.roots.slice(2)), [["C:/fixture/repair"]]);
    await page.evaluate(() => window.discoveryFixture.releaseScan());
    await enrollment.getByText("Skipped: 1 · Excluded: 1 · Inaccessible: 0").waitFor();
    assert.equal(await enrollment.getByRole("checkbox", { name: /Project/ }).isChecked(), true);
    await enrollment.getByRole("button", { name: "Register selected checkouts" }).click();
    await page.waitForFunction(() => window.discoveryFixture.registrations.length === 1);
    assert.deepEqual(await page.evaluate(() => window.discoveryFixture.registrations[0].entries), [{ candidate: "edited-candidate", alias: "Project" }]);
    assert.equal(await page.evaluate(() => window.discoveryFixture.registrations[0].scanId),
      await page.evaluate(() => window.discoveryFixture.scanIds[1]), "registration uses the replacement scan report");
    return;
  }
  if (!reopenBeforeGo) {
    const defer = enrollment.getByRole("button", { name: "Defer discovery" });
    const scan = enrollment.getByRole("button", { name: "Scan selected folders" });
    await enrollment.getByText("Advanced project preparation", { exact: true }).click();
    const preference = enrollment.getByRole("combobox", { name: "Default for workspace workers" });
    assert.equal(await preference.locator('option[value="compatible_downloads"]').textContent(),
      "Reuse compatible downloads with the same package manager");
    const savePreference = enrollment.getByRole("button", { name: "Save preparation default" });
    await enrollment.getByRole("textbox", { name: "Search folder 1" }).fill("C:/fixture/approved");
    await preference.selectOption("evaluate_migration");
    await savePreference.click();
    await page.waitForFunction(() => window.discoveryFixture.preferenceSaves === 1);
    await defer.and(page.locator(":disabled")).waitFor();
    assert.equal(await scan.isDisabled(), true, "Setup locks discovery while saving preparation choices");
    assert.equal(await preference.isDisabled(), true, "Setup locks the choice until the verified preference is saved");
    await defer.dispatchEvent("click");
    await enrollment.getByRole("form", { name: "Select repository folders" }).dispatchEvent("submit");
    await savePreference.dispatchEvent("click");
    assert.deepEqual(await page.evaluate(() => {
      const { deferred, scanned, preferenceSaves } = window.discoveryFixture;
      return { deferred, scanned, preferenceSaves };
    }), { deferred: 0, scanned: 0, preferenceSaves: 1 });
    await page.evaluate(() => window.discoveryFixture.releasePreference());
    await enrollment.getByText("Preparation default saved.").waitFor();
    await preference.selectOption("compatible_downloads");
    await scan.click();
    const cancel = enrollment.getByRole("button", { name: "Cancel scan" });
    await cancel.waitFor();
    assert.equal(await defer.isDisabled(), true, "Setup cannot defer discovery while a scan owns the controls");
    assert.equal(await preference.isDisabled(), true, "Setup locks preparation choices during discovery");
    assert.equal(await savePreference.isDisabled(), true, "Setup cannot save preparation choices during discovery");
    await savePreference.dispatchEvent("click");
    assert.equal(await page.evaluate(() => window.discoveryFixture.preferenceSaves), 1);
    await defer.dispatchEvent("click");
    assert.equal(await page.evaluate(() => window.discoveryFixture.deferred), 0);
    await cancel.click();
    await enrollment.getByText("Fixture cancellation could not be confirmed.").waitFor();
    assert.equal(await defer.isDisabled(), true);
    assert.equal(await scan.isDisabled(), true, "unconfirmed cancellation must wait for the original scan");
    await page.evaluate(() => window.discoveryFixture.releaseScan());
    await enrollment.getByText("1 folders inspected.", { exact: false }).waitFor();
    assert.equal(await defer.isEnabled(), true);
    assert.equal(await preference.isEnabled(), true);
  }
  await page.reload();
  await enrollment.getByRole("heading", { name: "Discover repositories" }).waitFor();
  await enrollment.getByRole("textbox", { name: "Search folder 1" }).fill("C:/fixture/unsent");
  await page.evaluate(() => window.discoveryFixture.holdDefer());
  await enrollment.getByRole("button", { name: "Defer discovery" }).click();
  await page.waitForFunction(() => window.discoveryFixture.deferred === 1);
  await enrollment.getByRole("button", { name: "Scan selected folders" }).and(page.locator(":disabled")).waitFor();
  await enrollment.getByRole("form", { name: "Select repository folders" }).dispatchEvent("submit");
  assert.equal(await page.evaluate(() => window.discoveryFixture.scanned), 0);
  await page.evaluate(() => window.discoveryFixture.releaseDefer());
  await page.locator("#manager-context-toggle").waitFor();
});

async function approveSharedDispatcher(page) {
  const panel = page.locator("praxis-dispatcher-transfer");
  await panel.getByText("Prepared dispatcher", { exact: true }).click();
  await panel.getByRole("button", { name: "Review transfer", exact: true }).click();
  await panel.getByRole("button", { name: "Approve and transfer dispatch", exact: true }).click();
  await page.waitForFunction(() => window.workspaceFixture.dispatcherPending);
  return panel;
}

test("a reviewed dispatcher transfer keeps the Manager view through its planned restart", async t => {
  const page = await start(t, "dispatcher-workspace-retention", "#/manager?operations=open", { dispatcherTransfer: true });
  const panel = await approveSharedDispatcher(page);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.waitForFunction(() => window.workspaceFixture.disconnectedChecks > 1);
  assert.equal(await panel.count(), 1);
  await page.evaluate(() => window.workspaceFixture.releaseDispatcher());
  await panel.getByText("Prepared dispatch is assigned to the managed Worker.", { exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
  await panel.getByText("Prepared dispatch is assigned to the managed Worker.", { exact: true }).waitFor();
});

test("dispatcher retention clears the approval when device authority is revoked during restart", async t => {
  const page = await start(t, "dispatcher-revoked-device", "#/manager?operations=open", { dispatcherTransfer: true });
  const panel = await approveSharedDispatcher(page);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.waitForFunction(() => window.workspaceFixture.disconnectedChecks > 1);
  assert.equal(await panel.count(), 1);
  await page.evaluate(() => window.workspaceFixture.removeManagedAccess());
  await panel.waitFor({ state: "detached" });
  await page.evaluate(() => window.workspaceFixture.releaseDispatcher());
  assert.equal(await panel.count(), 0);
});

test("dispatcher retention discards a late receipt after a different workspace verifies", async t => {
  const page = await start(t, "dispatcher-review-workspace-changes", "#/manager?operations=open", { dispatcherTransfer: true });
  const panel = await approveSharedDispatcher(page);
  await page.evaluate(() => window.workspaceFixture.disconnectManager());
  await page.waitForFunction(() => window.workspaceFixture.disconnectedChecks > 1);
  assert.equal(await panel.count(), 1);
  await page.evaluate(() => window.workspaceFixture.restoreManagerConnection("workspace_other"));
  await page.waitForFunction(() => window.workspaceFixture.managerWorkspace === "workspace_other");
  await panel.getByRole("button", { name: "Review transfer", exact: true }).waitFor();
  await page.evaluate(() => window.workspaceFixture.releaseDispatcher());
  assert.equal(await panel.getByText("Prepared dispatch is assigned to the managed Worker.", { exact: true }).count(), 0);
});

test("a host timeout preserves verified Overview until the same workspace is reverified", async t => {
  const page = await start(t, "overview-host-timeout", "#/overview");
  await content(page, "Overview").waitFor();
  await page.waitForFunction(() => window.workspaceFixture.observedWorkspace);
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (command, ...args) => {
      if (command === "host_status") throw { code: "host_timed_out", message: "Host took too long." };
      return invoke(command, ...args);
    };
    window.releaseHostTimeout = () => { api.invoke = invoke; };
  });
  await content(page, "Overview").waitFor({ state: "hidden", timeout: 5000 });
  assert.equal(await page.getByRole("heading", { name: "Setup", exact: true }).count(), 0);
  await page.evaluate(() => window.releaseHostTimeout());
  await content(page, "Overview").waitFor({ timeout: 7000 });
  assert.equal(new URL(page.url()).hash, "#/overview");
});

for (const view of ["Manager", "Kanban", "Reports", "Settings", "Today"]) test(
  view + " resumes the same verified workspace after Manager returns", async t => {
    const route = "#/" + view.toLowerCase();
    const page = await start(t, "managed-route-recovery", route);
    const command = page.getByRole("textbox", { name: "Command", exact: true });
    await command.waitFor();
    await page.waitForFunction(() => window.workspaceFixture.statusChecks > 1);
    await page.evaluate(() => window.workspaceFixture.disconnectManager());
    await command.waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await page.getByRole("heading", { name: "Setup", exact: true }).count(), 0);
    await page.evaluate(() => window.workspaceFixture.restoreManagerConnection());
    await command.waitFor({ timeout: 5000 });
    assert.equal(new URL(page.url()).hash, route);
  });

test("failed dismissal keeps the request until a retry is acknowledged", async t => {
  const page = await start(t, "presentation-dismiss-retry", "#/manager");
  await page.evaluate(() => window.workspaceFixture.present({
    target: "reports", submissionId: "fixture-dismiss", workspaceId: "workspace_fixture", reviewId: null,
  }, false));
  const offer = page.getByRole("complementary", { name: "Manager presentation request" });
  await offer.waitFor();
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (command, args) => {
      if (command === "exchange_desktop_presentation" && args.operation.kind === "acknowledge") {
        api.invoke = invoke;
        throw { code: "unavailable", message: "Try again." };
      }
      return invoke(command, args);
    };
  });
  const dismiss = offer.getByRole("button", { name: "Dismiss" });
  await dismiss.click();
  await offer.getByRole("status").getByText(/dismiss/i).waitFor();
  await dismiss.click();
  await offer.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.workspaceFixture.presentationReceipts.at(-1)?.status), "dismissed");
});

test("native Setup retries a failed platform lookup", async t => {
  const page = await start(t, "setup-platform-recovery", "#/manager");
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (command, ...args) => {
      if (command === "setup_environment") {
        api.invoke = invoke;
        throw { code: "unavailable", message: "Platform lookup failed." };
      }
      return invoke(command, ...args);
    };
  });
  await navigate(page, "Setup");
  await page.getByRole("button", { name: "Advanced setup" }).click();
  await page.getByRole("button", { name: "Hermes profile" }).click();
  await page.getByRole("button", { name: "Retry platform detection" }).click();
  await page.getByText("Praxis detected Windows (x64).").waitFor();
});

test("an unavailable entry bundle leaves visible recovery instructions", async t => {
  const page = await start(t, "entry-bundle-recovery", "#/manager");
  const entry = /\/main-[^/]+\.js$/;
  await page.route(entry, route => route.abort("failed"));
  await page.reload();
  await page.getByText(/reopen Praxis/i).waitFor();
  await page.unroute(entry);
  await page.reload();
  await page.getByRole("textbox", { name: "Command", exact: true }).waitFor();
  assert.equal(await page.locator("#startup-fallback").count(), 0);
});
