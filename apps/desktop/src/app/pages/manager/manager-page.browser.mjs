import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { installManagerFixture } from "../../../libs/manager/manager-browser-fixture.mjs";

const bundle = new URL("../../../../dist/browser/", import.meta.url);
const evidence = process.env.PRAXIS_UI_EVIDENCE_DIR;
let browser;

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.PRAXIS_TEST_CHROMIUM });
  if (evidence) await mkdir(evidence, { recursive: true });
  console.log(`Manager bundle exercised in Chromium ${browser.version()} on ${process.platform} ${process.arch}`);
});

after(async () => { await browser?.close(); });

async function open(t, viewport, observation, options = {}) {
  const context = await browser.newContext({ viewport, colorScheme: "dark" });
  if (evidence) await context.tracing.start({ screenshots: true, snapshots: true });
  t.after(async () => {
    if (evidence) await context.tracing.stop({ path: join(evidence, `${observation}.zip`) });
    await context.close();
  });
  await context.route("http://127.0.0.1/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const asset = pathname === "/" ? "index.html" : pathname.slice(1);
    if (!/^[\w.-]+$/.test(asset) || asset.startsWith(".")) {
      await route.abort();
      return;
    }
    await route.fulfill({ path: fileURLToPath(new URL(asset, bundle)) });
  });
  await context.addInitScript(installManagerFixture, options);
  const page = await context.newPage();
  page.setDefaultTimeout(3_000);
  const response = await page.goto("http://127.0.0.1/");
  assert.equal(response?.status(), 200);
  return page;
}

function focused(locator) {
  return locator.evaluate((element) => element === document.activeElement);
}

async function screenshot(page, name) {
  if (evidence) await page.screenshot({ path: join(evidence, `${name}.png`) });
}

async function unlock(page) {
  const form = page.getByRole("form", { name: "Open Manager" });
  await form.getByLabel("Operator token").fill("fixture-token");
  await form.getByRole("button", { name: "Open manager", exact: true }).press("Enter");
}

async function command(page, value) {
  const field = page.getByRole("textbox", { name: "Command", exact: true });
  await field.fill(value);
  await field.press("Enter");
}

async function emit(page, text, { resources, status = "running", usage = { metering: "unknown", reason: "unsupported" } } = {}) {
  await page.evaluate((message) => window.managerFixture.emit(message), {
    kind: "snapshot", snapshot: { status, output: { availability: "available", text, truncated: false } }, usage, resources,
  });
  await page.getByRole("log").getByText(text, { exact: true }).waitFor();
}

const task = { kind: "task", task: { id: "task_fixture", title: "Fixture delivery" } };
const worker = { kind: "session", session: { id: "session_fixture", taskId: task.task.id }, status: "running" };
const wide = { width: 1280, height: 800 };
const narrow = { width: 360, height: 620 };

test("Manager withholds cross-workspace and expired briefing actions", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  for (const sameWorkspace of [false, true]) {
    const page = await open(t, wide, "manager-briefing-scope-" + sameWorkspace, {
      deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
      briefing: { availability: "briefing", reason: "new_day", day: "2026-12-05", zone: "Europe/Mariehamn",
        handover: { workspaceId: sameWorkspace ? workspaceId : "workspace_foreign", repositoryCount: 1, initialization: "ready" },
        proposal: { previewId: "a".repeat(64), proposalId: "b".repeat(64), generation: "c".repeat(64),
          title: "Out of scope proposal", ticketId: "PAX-82", expiresAt: new Date(Date.now() + (sameWorkspace ? -5_000 : 60_000)).toISOString() } },
    });
    await page.getByRole("heading", { name: "What are we working on?" }).waitFor();
    const region = page.getByRole("region", { name: "Manager briefing" });
    if (sameWorkspace) await region.getByRole("heading", { name: "New day briefing" }).waitFor();
    else assert.equal(await region.count(), 0);
    assert.equal(await page.getByText("Out of scope proposal").count(), 0);
    assert.equal(await page.getByRole("button", { name: "Yes, request review" }).count(), 0);
  }
});

test("Manager briefing requests Activity review only for the displayed proposal", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const proposal = { previewId: "a".repeat(64), proposalId: "b".repeat(64), generation: "c".repeat(64),
    title: "Verify packaged Manager", ticketId: "PAX-82", expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const page = await open(t, wide, "manager-briefing", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    briefing: { availability: "briefing", reason: "inactivity", day: "2026-12-05", zone: "Europe/Mariehamn",
      handover: { workspaceId, repositoryCount: 2, initialization: "ready" }, proposal },
  });
  const briefing = page.getByRole("region", { name: "Manager briefing" });
  await briefing.getByText(proposal.title, { exact: true }).waitFor();
  assert.equal(await briefing.locator("time").getAttribute("datetime"), proposal.expiresAt);
  await briefing.getByRole("button", { name: "Not now" }).waitFor();
  await briefing.getByRole("button", { name: "Yes, request review" }).click();
  await briefing.getByText(/queued in Activity/i).waitFor();
  await briefing.getByRole("button", { name: "Open request in Activity" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.managerFixture.briefingRequests()), [{
    decision: "yes", previewId: proposal.previewId, proposalId: proposal.proposalId, generation: proposal.generation,
  }]);
  assert.equal(await briefing.getByRole("button", { name: "Yes, request review" }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.managerFixture.requests()), []);
});

test("Manager Yes cannot submit the next proposal while the old one is rendered", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const original = { previewId: "a".repeat(64), proposalId: "b".repeat(64), generation: "c".repeat(64),
    title: "Original held proposal", ticketId: "PAX-82", expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const replacement = { ...original, previewId: "d".repeat(64), proposalId: "e".repeat(64), title: "Replacement held proposal" };
  const briefing = { availability: "briefing", reason: "inactivity", day: "2026-12-05", zone: "Europe/Mariehamn",
    handover: { workspaceId, repositoryCount: 1, initialization: "ready" }, proposal: original };
  const page = await open(t, wide, "manager-briefing-refresh-race", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true }, briefing,
  });
  const region = page.getByRole("region", { name: "Manager briefing" });
  await region.getByText(original.title, { exact: true }).waitFor();
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 2_000));
  const yes = region.getByRole("button", { name: "Yes, request review" });
  const beforeRender = await yes.evaluate(async (button, next) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    let read = false;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command !== "read_manager_briefing") return invoke(command, args);
      read = true;
      return structuredClone(next);
    };
    document.dispatchEvent(new Event("visibilitychange"));
    // Let the IPC response settle without advancing Angular's render timers.
    await new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
      channel.port2.postMessage(null);
    });
    const shown = button.closest("section").querySelector("strong").textContent;
    button.click();
    return { read, shown, requests: window.managerFixture.briefingRequests() };
  }, { ...briefing, proposal: replacement });
  assert.equal(beforeRender.read, true);
  assert.equal(beforeRender.shown, original.title);
  assert.deepEqual(beforeRender.requests, [], "The old button must send neither proposal");
  await page.clock.resume();
  await region.getByText(replacement.title, { exact: true }).waitFor();
  await yes.click();
  assert.deepEqual(await page.evaluate(() => window.managerFixture.briefingRequests()), [{
    decision: "yes", proposalId: replacement.proposalId, previewId: replacement.previewId, generation: replacement.generation,
  }]);
});

test("Manager refuses an expired or dismissed rendered proposal and keeps ordinary yes in chat", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const proposal = { previewId: "a".repeat(64), proposalId: "b".repeat(64), generation: "c".repeat(64),
    title: "Present held proposal", ticketId: "PAX-82", expiresAt };
  const options = { deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    briefing: { availability: "briefing", reason: "inactivity", day: "2026-12-05", zone: "Europe/Mariehamn",
      handover: { workspaceId, repositoryCount: 1, initialization: "ready" }, proposal } };
  const expired = await open(t, wide, "manager-briefing-expired-during-click", options);
  const expiredYes = expired.getByRole("button", { name: "Yes, request review" });
  await expiredYes.waitFor();
  // Move wall time across expiry while leaving the already rendered button in place.
  await expired.clock.setFixedTime(new Date(Date.parse(expiresAt) + 1));
  await expiredYes.click();
  assert.deepEqual(await expired.evaluate(() => window.managerFixture.briefingRequests()), []);

  const dismissed = await open(t, wide, "manager-briefing-dismissed-during-click", options);
  const briefingRegion = dismissed.getByRole("region", { name: "Manager briefing" });
  const dismissedYes = briefingRegion.getByRole("button", { name: "Yes, request review" });
  await dismissedYes.evaluate((button) => {
    const dismiss = [...button.closest("section").querySelectorAll("button")].find((item) => item.textContent === "Not now");
    dismiss.click();
    button.click();
  });
  await briefingRegion.waitFor({ state: "hidden" });
  await command(dismissed, "yes");
  await dismissed.waitForFunction(() => window.managerFixture.requests().some(({ prompt }) => prompt === "yes"));
  assert.deepEqual(await dismissed.evaluate(() => window.managerFixture.briefingRequests()), []);
});

test("Manager locally inspects classified workflow evidence, requests review, and shows the exact decision", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const evidenceDigest = "a".repeat(64);
  const findingKey = "workflow-" + "b".repeat(55);
  const example = {
    source: { provider: "github", repository: "fixture/project", issueNumber: 42 },
    evidenceDigest, explicitCount: 1, inferredCount: 1, concerns: [],
  };
  const approval = { decision: "create", skillId: "apply-verified-issue-workflow", version: 1 };
  const draft = { findingKey, revision: 7, taskId: task.task.id, evidenceDigest, stale: false, approval };
  const claims = [
    { classification: "explicit", selector: "acceptance_criteria", text: "Verify the fixture output." },
    { classification: "inferred", selector: "body", text: "Must preserve the fixture branch." },
  ];
  const view = { workspaceId, enabled: true, examples: [example], tasks: [task.task], proposals: [] };
  const page = await open(t, wide, "manager-workflow-review", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    workflowResponses: {
      list: view, inspect_example: { ...view, inspected: { evidenceDigest, claims } },
      propose: { ...view, proposals: [draft] }, review: { ...view, proposals: [{ ...draft, review: { state: "queued" } }] },
      approve: { ...view, proposals: [{ ...draft, approval: null, decision: "create", rationale: "The exact criteria were verified.",
        skill: { skillId: approval.skillId, version: 1, digest: "c".repeat(64) } }] },
    },
  });
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Workflow curation", exact: true }).click();
  assert.equal(await page.getByText("Verify the fixture output.").count(), 0);
  await page.getByRole("button", { name: "Inspect example", exact: true }).click();
  await page.getByText("Verify the fixture output.").waitFor();
  await page.getByText("Inferred", { exact: true }).waitFor();
  await page.getByLabel("Curation task").selectOption(task.task.id);
  await page.getByRole("button", { name: "Propose procedure" }).click();
  await page.getByRole("button", { name: "Request review" }).click();
  await page.getByText("Review queued").waitFor();
  await page.getByLabel("Decision rationale").fill("The exact criteria were verified.");
  await page.getByRole("button", { name: "Approve procedure" }).click();
  await page.getByText("Published version 1").waitFor();
  assert.deepEqual(await page.evaluate(() => window.managerFixture.workflowRequests().at(-1)),
    { kind: "approve", workspaceId, findingKey, revision: 7, expected: approval, rationale: "The exact criteria were verified." });
  await screenshot(page, "manager-workflow-review");
});

test("a reserved prepared worker offers a safe wait or a different profile at minimum width", async t => {
  const workspaceId = "workspace_manager_fixture";
  const page = await open(t, { width: 360, height: 620 }, "manager-busy", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    delegationResponses: { list: { workspaceId, availability: "profile_required", profileIssue: "reporting_reserved",
      profile: { name: "worker", provider: "fixture", model: "fixture" }, workflows: [], checkouts: [], requests: [] } },
  });
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Delegate a task", exact: true }).click();
  const notice = page.getByText("Another assignment has reserved this worker. Wait and refresh task results, or choose another qualified worker in Settings.");
  await notice.waitFor();
  await notice.scrollIntoViewIfNeeded();
  assert.ok(await notice.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
  assert.equal(await page.locator("#manager-delegation form").count(), 0);
  await screenshot(page, "worker-reserved-360");
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      const value = await original(command, args);
      if (command === "manager_delegation") return { ...value, profileIssue: "reporter_unavailable" };
      return value;
    };
  });
  await page.getByRole("button", { name: "Refresh task results" }).click();
  await page.getByText("Praxis cannot confirm worker reporting. Check the worker connection in Settings and refresh task results.").waitFor();
  assert.equal(await notice.count(), 0);
});

test("Manager shows shared severity and the next step for a prepared approval", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const request = { requestId: "event_prepared_review", title: "Keep one original task", stage: "pending_approval",
    base: "refs/heads/maintenance", revision: "a".repeat(40) };
  const unsettled = { ...request, requestId: "event_native_unverified", title: "Check worker ownership", stage: "unverified" };
  const page = await open(t, wide, "manager-prepared-status", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    delegationResponses: { list: { workspaceId, availability: "ready", workflows: [], checkouts: [],
      requests: [request, unsettled] } },
    activityCards: [{ requestId: unsettled.requestId, actorId: "principal_fixture",
      action: { kind: "task.delegate", target: { kind: "task", id: "task_fixture" } },
      phase: { state: "resolved", native: { status: "running" } } }],
  });
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Delegate a task", exact: true }).click();
  const cards = page.getByRole("article", { name: "Prepared task" });
  const card = cards.filter({ hasText: request.title });
  await card.getByText("Warning", { exact: true }).waitFor({ timeout: 5000 });
  await card.getByText("Pending Activity approval", { exact: true }).waitFor();
  await card.getByText("Open the exact Activity request to review.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await page.getByRole("complementary", { name: "Activity", exact: true }).getByText("Decision resolved", { exact: true }).waitFor();
  const nativeStatus = cards.filter({ hasText: unsettled.title });
  await nativeStatus.getByText("Native worker ownership needs verification", { exact: true }).waitFor({ timeout: 5000 });
  await nativeStatus.getByText("Warning", { exact: true }).waitFor();
});

test("prepared Manager intake requires the operator to choose the registered non-main Git ref", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const checkoutId = "checkout_fixture";
  const view = { workspaceId, availability: "ready", workflows: [], requests: [], created: null,
    profile: { name: "fixture-worker", provider: "custom", model: "fixture-model" },
    checkouts: [{ repositoryId: "repository_fixture", checkoutId, alias: "Fixture maintenance", path: "C:/fixture/maintenance" }] };
  const page = await open(t, wide, "manager-prepared-exact-ref", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    delegationResponses: { list: view, create: { ...view, created: { requestId: "event_created" } } },
  });
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Delegate a task", exact: true }).click();
  const form = page.getByRole("form", { name: "Request a prepared Hermes task" });
  assert.equal(await page.getByRole("button", { name: "Plan collaboration" }).count(), 0);
  await form.getByLabel("Registered checkout").selectOption(checkoutId);
  const base = form.getByLabel("Base ref");
  assert.equal(await base.inputValue(), "");
  await form.getByLabel("Task objective").fill("Update the maintenance marker");
  await form.getByLabel("Acceptance criteria").fill("Retain the marker shape.");
  await form.getByLabel("Allowed paths").fill("marker.txt");
  const submit = form.getByRole("button", { name: "Request Hermes approval" });
  await submit.click();
  assert.equal(await base.evaluate((field) => field.validity.valueMissing), true);
  assert.deepEqual(await page.evaluate(() => window.managerFixture.delegationRequests().map(({ kind }) => kind)), ["list"]);
  await base.fill("refs/heads/maintenance");
  const terminal = form.getByRole("checkbox", { name: "Require a local terminal and Git" });
  assert.equal(await terminal.count(), 1);
  assert.equal(await terminal.isChecked(), false);
  await terminal.focus();
  await page.keyboard.press("Space");
  assert.equal(await terminal.isChecked(), true);
  const visible = await form.locator("#terminal-git-help").evaluate(element => new Promise(resolve => {
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      resolve(entry.intersectionRatio);
    });
    observer.observe(element);
  }));
  assert.ok(visible > 0.99, "keyboard focus keeps the terminal requirement guidance in view");
  await screenshot(page, "manager-terminal-git");
  await submit.click();
  await page.getByText("Task requested.", { exact: false }).waitFor();
  const sent = await page.evaluate(() => window.managerFixture.delegationRequests().at(-1));
  assert.equal(sent.base, "refs/heads/maintenance");
  assert.equal(sent.requiresTerminalGit, true);
  assert.equal(await terminal.isChecked(), false, "a completed request clears the explicit requirement");
  assert.equal(sent.checkoutId, checkoutId);
  assert.equal(await base.inputValue(), "", "A confirmed request clears the completed form");
  await submit.click();
  assert.equal(await page.evaluate(() => window.managerFixture.delegationRequests().filter(({ kind }) => kind === "create").length), 1);
  await form.getByLabel("Registered checkout").selectOption(checkoutId);
  await base.fill(sent.base);
  await form.getByLabel("Task objective").fill(sent.objective);
  await form.getByLabel("Acceptance criteria").fill(sent.acceptance[0]);
  await form.getByLabel("Allowed paths").fill(sent.ownedPaths[0]);
  await submit.click();
  const repeated = await page.evaluate(() => window.managerFixture.delegationRequests().at(-1));
  assert.notEqual(repeated.submissionId, sent.submissionId);
  assert.ok(!Object.hasOwn(repeated, "requiresTerminalGit"), "file-only tasks keep their original payload");
});

test("Manager submits recovery review for the displayed held attempt", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const requestId = "event_prepared_original";
  const title = "Complete the held fixture marker";
  const reason = "The marker needs an approved recovery value.";
  const view = { workspaceId, availability: "ready", workflows: [], checkouts: [], collaborations: [], created: null,
    profile: { name: "fixture-worker", provider: "custom", model: "fixture-model" },
    requests: [{ requestId, title, stage: "triage", nativeId: "t_12345678", base: "refs/heads/trunk", revision: "a".repeat(40),
      resumeReview: { role: "fixture-worker", runId: "46", reason } }] };
  const unavailable = "Install the reviewed Hermes recovery upgrade in System health.";
  const older = await open(t, wide, "manager-prepared-resume-unavailable", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    delegationResponses: { list: { ...view, requests: view.requests.map((request) => ({
      ...request, resumeReview: { ...request.resumeReview, unavailable },
    })) } },
  });
  await older.locator("#manager-context-toggle").click();
  await older.getByRole("link", { name: "Manager operations" }).click();
  await older.getByRole("button", { name: "Delegate a task", exact: true }).click();
  const unavailableRequest = older.getByRole("article", { name: "Prepared task" });
  await unavailableRequest.getByText(reason, { exact: true }).waitFor();
  await unavailableRequest.getByText(unavailable, { exact: true }).waitFor();
  assert.equal(await unavailableRequest.getByRole("button", { name: "Request resume review", exact: true }).count(), 0);
  assert.equal(await unavailableRequest.getByLabel("Recovery guidance").count(), 0);
  const page = await open(t, wide, "manager-prepared-resume-review", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    delegationResponses: { list: view, request_resume: { ...view, resumeRequestId: "event_fresh_resume" } },
  });
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Delegate a task", exact: true }).click();
  const held = page.getByRole("article", { name: "Prepared task" });
  await held.getByText(title, { exact: true }).waitFor();
  await held.getByText(reason, { exact: true }).waitFor();
  await held.getByText("Held worker fixture-worker · Hermes attempt 46", { exact: true }).waitFor();
  const guidance = held.getByLabel("Recovery guidance");
  await guidance.fill("Keep the original marker-only scope.");
  await held.getByRole("button", { name: "Request resume review", exact: true }).click();
  await page.getByText("Resume requested. Open Activity to review the held attempt and guidance.", { exact: true }).waitFor();
  const [list, submitted] = await page.evaluate(() => window.managerFixture.delegationRequests());
  assert.equal(list.kind, "list");
  const { submissionId, ...exact } = submitted;
  assert.match(submissionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(exact, { kind: "request_resume", workspaceId, requestId, runId: "46", guidance: "Keep the original marker-only scope." });
  await screenshot(page, "manager-prepared-resume-review");
});

test("Manager shows the settled Worker question and requests review of its answer", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const requestId = "event_prepared_original";
  const questionId = "event_" + "a".repeat(64);
  const question = "Which marker value should I retain?";
  const answer = "Keep the exact reviewed marker value.";
  const view = { workspaceId, availability: "ready", workflows: [], checkouts: [], collaborations: [], created: null,
    profile: { name: "fixture-worker", provider: "custom", model: "fixture-model" },
    requests: [{ requestId, title: "Complete the held fixture marker", stage: "blocked", nativeId: "t_12345678",
      base: "refs/heads/trunk", revision: "a".repeat(40), resumeReview: { role: "fixture-worker", runId: "46",
        reason: "Waiting for the operator's answer.", blockingQuestion: { id: questionId, text: question } } }] };
  const page = await open(t, wide, "manager-worker-question-after-stop", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    delegationResponses: { list: view, request_resume: { ...view, resumeRequestId: "event_fresh_resume" } },
  });
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Delegate a task", exact: true }).click();
  const held = page.getByRole("article", { name: "Prepared task" });
  await held.getByText(question, { exact: true }).waitFor();
  await held.getByLabel("Recovery guidance").fill("Preserve the prepared source.");
  const review = held.getByRole("button", { name: "Request resume review", exact: true });
  await review.click();
  assert.equal(await page.evaluate(() => window.managerFixture.delegationRequests().length), 1);
  await held.getByLabel("Answer to the Worker").fill(answer);
  await review.click();
  await page.getByText("Resume requested. Open Activity to review the held attempt and guidance.", { exact: true }).waitFor();
  const { submissionId, ...submitted } = await page.evaluate(() => window.managerFixture.delegationRequests().at(-1));
  assert.match(submissionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(submitted, { kind: "request_resume", workspaceId, requestId, runId: "46", guidance: "Preserve the prepared source.",
    blockingAnswer: { questionId, text: answer } });
});

test("Manager plans scoped roles and requests each worker through the existing approval entry", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const checkoutId = "checkout_fixture";
  const coordinator = { id: "coordinator", name: "Integration owner", objective: "Combine both markers",
    ownedPaths: ["left/marker.txt", "right/marker.txt"], attempts: [], canRequest: false };
  const workers = [
    { id: "worker-1", name: "Alpha", objective: "Write left marker", ownedPaths: ["left/marker.txt"], attempts: [], canRequest: true },
    { id: "worker-2", name: "Beta", objective: "Write right marker", ownedPaths: ["right/marker.txt"], attempts: [], canRequest: true },
  ];
  const plan = { id: "collaboration_fixture", base: "refs/heads/trunk", objective: coordinator.objective,
    revision: "a".repeat(40), coordinator, workers, entries: [] };
  const view = { workspaceId, availability: "ready", workflows: [], requests: [], created: null,
    collaboration: { enabled: true, capacity: 2 }, collaborations: [],
    profile: { name: "fixture-worker", provider: "custom", model: "fixture-model" },
    checkouts: [{ repositoryId: "repository_fixture", checkoutId, alias: "Fixture", path: "C:/fixture" }] };
  const page = await open(t, wide, "manager-collaboration-plan", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    delegationResponses: { list: view, create_collaboration: { ...view, collaborations: [plan] },
      request_collaboration_attempt: { ...view, collaborations: [plan], created: { requestId: "event_role" } } },
  });
  await page.locator("#manager-context-toggle").click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Delegate a task", exact: true }).click();
  await page.getByRole("button", { name: "Plan collaboration", exact: true }).click();
  const form = page.getByRole("form", { name: "Plan a coordinated task" });
  await form.getByLabel("Collaboration checkout").selectOption(checkoutId);
  await form.getByLabel("Collaboration base ref").fill(plan.base);
  await form.getByLabel("Collaboration objective").fill(plan.objective);
  await form.getByLabel("Combined acceptance criteria").fill("Both markers are verified together.");
  await form.getByLabel("Integration owner").fill(coordinator.name);
  for (const [index, { name, objective, ownedPaths }] of workers.entries()) {
    await form.getByLabel("Worker " + (index + 1) + " name").fill(name);
    await form.getByLabel("Worker " + (index + 1) + " objective").fill(objective);
    await form.getByLabel("Worker " + (index + 1) + " paths").fill(ownedPaths[0]);
  }
  await form.getByRole("button", { name: "Create collaboration plan" }).click();
  const article = page.getByRole("article", { name: "Collaboration plan" });
  await article.getByText("Integration and verification owner Integration owner").waitFor();
  assert.equal(await article.getByRole("button", { name: "Request Integration owner approval" }).count(), 0);
  await article.getByRole("region", { name: "Alpha role" }).getByRole("button", { name: "Request Alpha approval" }).click();
  await page.getByText("Role attempt requested.", { exact: false }).waitFor();
  const actions = await page.evaluate(() => window.managerFixture.delegationRequests());
  assert.deepEqual(actions.map(({ kind }) => kind), ["list", "create_collaboration", "request_collaboration_attempt"]);
  assert.deepEqual(actions[1].workers, workers.map(({ name, objective, ownedPaths }) => ({ name, objective, ownedPaths })));
  assert.equal(actions[2].planId, plan.id);
  assert.equal(actions[2].roleId, "worker-1");
});

test("device entry starts eligible workspace /init and a later explicit /init is a refresh", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const page = await open(t, wide, "manager-workspace-init", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "eligible", canRefresh: true },
    history: [{ role: "assistant", text: "An existing Manager conversation is still here." }],
  });
  await page.waitForFunction(() => window.managerFixture.requests().length === 1);
  assert.deepEqual(await page.evaluate(() => window.managerFixture.requests().map(({ prompt, intent, workspaceId }) =>
    ({ prompt, intent, workspaceId }))), [{ prompt: "/init", intent: "initial", workspaceId }]);
  await page.getByText("An existing Manager conversation is still here.", { exact: true }).waitFor();
  await emit(page, "Workspace knowledge is ready.", { status: "completed" });
  await page.evaluate(() => window.managerFixture.finish());
  await page.getByText("Workspace /init complete.", { exact: false }).waitFor();
  await command(page, "/init");
  await page.waitForFunction(() => window.managerFixture.requests().length === 2);
  const refresh = await page.evaluate(() => window.managerFixture.requests()[1]);
  assert.equal(refresh.intent, "refresh");
  assert.equal(refresh.workspaceId, workspaceId);
  await emit(page, "The registered evidence is current.", { status: "completed" });
  await page.evaluate(() => window.managerFixture.finish());
  await screenshot(page, "manager-workspace-init");
});

test("device entry resumes the observed workspace turn and leaves skipped or uncertain work optional", async (t) => {
  const workspaceId = "workspace_manager_fixture";
  const page = await open(t, wide, "manager-workspace-init-resume", {
    deviceOperator: true,
    workspaceInit: { workspaceId, state: "running", canRefresh: false, intent: "initial", turnId: "saved-init-turn" },
  });
  await page.waitForFunction(() => window.managerFixture.requests().length === 1);
  assert.deepEqual(await page.evaluate(() => window.managerFixture.requests()[0]),
    { turnId: "saved-init-turn", prompt: "/init", intent: "initial", workspaceId });
  await emit(page, "The resumed run completed.", { status: "completed" });
  await page.evaluate(() => window.managerFixture.finish());
  for (const state of ["skipped", "uncertain"]) {
    const optional = await open(t, wide, "manager-workspace-init-" + state, {
      deviceOperator: true, workspaceInit: { workspaceId, state, canRefresh: false },
    });
    await optional.locator("#manager-context-toggle").waitFor();
    assert.equal(await optional.evaluate(() => window.managerFixture.requests().length), 0);
    await command(optional, "Ask an ordinary Manager question.");
    await optional.waitForFunction(() => window.managerFixture.requests().length === 1);
    assert.equal(await optional.evaluate(() => window.managerFixture.requests()[0].intent), undefined);
  }
});

test("a failed optional workspace skill leaves ordinary chat available and /init retries its original intent", async (t) => {
  const page = await open(t, wide, "manager-workspace-init-retry", {
    deviceOperator: true, workspaceInit: { workspaceId: "workspace_retry", state: "eligible", canRefresh: true },
    failFirstWorkspaceInit: true,
  });
  await page.getByText("The workspace skill could not start.", { exact: true }).waitFor();
  await command(page, "Continue with ordinary Manager chat.");
  await page.waitForFunction(() => window.managerFixture.requests().some(({ prompt }) => prompt === "Continue with ordinary Manager chat."));
  await emit(page, "Ordinary chat remains available.", { status: "completed" });
  await page.evaluate(() => window.managerFixture.finish());
  await command(page, "/init");
  await page.waitForFunction(() => window.managerFixture.initRequests().length === 2);
  const [initial, retried] = await page.evaluate(() => window.managerFixture.initRequests());
  assert.equal(retried.intent, "initial");
  assert.equal(retried.turnId, initial.turnId);
  await emit(page, "Workspace learning completed after retry.", { status: "completed" });
  await page.evaluate(() => window.managerFixture.finish());
});

test("returning to Manager hides prior workspace evidence while the current selection is verified", async (t) => {
  const page = await open(t, wide, "manager-workspace-selection", {
    deviceOperator: true,
    workspaceInit: { workspaceId: "workspace_old", state: "ready", canRefresh: true },
    workspaceHistory: [{ role: "assistant", text: "The previous workspace evidence." }],
    history: [{ role: "assistant", text: "The ordinary Manager history." }],
  });
  const previous = page.getByText("The previous workspace evidence.", { exact: true });
  await previous.waitFor();
  await command(page, "/overview");
  await previous.waitFor({ state: "hidden" });
  await page.evaluate(() => window.managerFixture.prepareWorkspace(
    { workspaceId: "workspace_new", state: "ready", canRefresh: true },
    [{ role: "assistant", text: "The current workspace evidence." }],
  ));
  await command(page, "/manager");
  await page.waitForFunction(() => window.managerFixture.awaitingWorkspace());
  assert.equal(await previous.count(), 0);
  await page.getByText("The ordinary Manager history.", { exact: true }).waitFor();
  await command(page, "Use ordinary chat while workspace verification is pending.");
  await page.waitForFunction(() => window.managerFixture.requests().length === 1);
  assert.equal(await page.evaluate(() => window.managerFixture.requests()[0].intent), undefined);
  await page.evaluate(() => window.managerFixture.finishWorkspace());
  await page.getByText("The current workspace evidence.", { exact: true }).waitFor();
  assert.equal(await previous.count(), 0);
});

test("overlapping Manager visits publish only the latest verified workspace", async (t) => {
  const page = await open(t, wide, "manager-overlapping-workspace-visits", {
    deviceOperator: true,
    workspaceInit: { workspaceId: "workspace_a", state: "ready", canRefresh: true },
    workspaceHistory: [{ role: "assistant", text: "Workspace A evidence." }],
    history: [{ role: "assistant", text: "Ordinary profile conversation." }],
  });
  const evidenceA = page.getByText("Workspace A evidence.", { exact: true });
  const evidenceB = page.getByText("Workspace B evidence.", { exact: true });
  const evidenceC = page.getByText("Workspace C evidence.", { exact: true });
  const prepare = (workspaceId, text) => page.evaluate(({ workspaceId, text }) => window.managerFixture.prepareWorkspace(
    { workspaceId, state: "ready", canRefresh: true }, [{ role: "assistant", text }],
  ), { workspaceId, text });
  await evidenceA.waitFor();
  await command(page, "/overview");
  await evidenceA.waitFor({ state: "hidden" });
  await prepare("workspace_b", "Workspace B evidence.");
  await command(page, "/manager");
  await page.waitForFunction(() => window.managerFixture.pendingWorkspaceId() === "workspace_b");
  await command(page, "/overview");
  await page.locator("praxis-manager").waitFor({ state: "hidden" });
  await prepare("workspace_c", "Workspace C evidence.");
  await command(page, "/manager");
  await page.locator("praxis-manager").waitFor();
  await page.evaluate(() => window.managerFixture.finishWorkspace());
  await page.waitForFunction(() => window.managerFixture.pendingWorkspaceId() === "workspace_c"
    || document.body.textContent.includes("Workspace B evidence."));
  assert.equal(await evidenceB.count(), 0, "The abandoned visit's response must not publish workspace B.");
  assert.equal(await evidenceA.count(), 0);
  await page.getByText("Ordinary profile conversation.", { exact: true }).waitFor();
  await command(page, "Ordinary chat while visiting workspace C.");
  await page.waitForFunction(() => window.managerFixture.requests().length === 1);
  assert.equal(await page.evaluate(() => window.managerFixture.requests()[0].intent), undefined);
  await page.evaluate(() => window.managerFixture.finishWorkspace());
  await evidenceC.waitFor();
  assert.equal(await evidenceB.count(), 0);
});

test("a dismissed resource stays dismissed when a later snapshot repeats it", async (t) => {
  const page = await open(t, wide, "manager-dismissal");
  await unlock(page);
  await page.locator("#manager-context-toggle").waitFor();
  await command(page, "Review fixture work");
  const card = page.getByRole("article", { name: task.task.title });
  await emit(page, "Here is the current fixture work.", { resources: [task, worker] });
  await card.getByRole("button", { name: "Dismiss" }).press("Enter");
  await card.waitFor({ state: "hidden" });
  const workerSelector = page.getByRole("button", { name: /Worker session session_fixture/ });
  assert.equal(await focused(workerSelector), true);
  assert.equal(await page.getByText(task.task.title, { exact: true }).count(), 0);
  await emit(page, "The fixture work was updated.", { resources: [worker, task] });
  assert.equal(await page.getByText(task.task.title, { exact: true }).count(), 0, "dismissed resource must stay hidden after republishing");
  await emit(page, "The fixture work is complete.", { status: "completed", resources: [worker, task] });
  await page.evaluate(() => window.managerFixture.finish());
  assert.equal(await page.getByText(task.task.title, { exact: true }).count(), 0);
  assert.equal(await workerSelector.getAttribute("aria-expanded"), "false");

  await command(page, "Review this task again in a new turn.");
  await emit(page, "The fixture task was referenced in this turn.", { resources: [task] });
  await card.waitFor();
  await card.getByRole("button", { name: "Dismiss" }).press("Enter");
  await card.waitFor({ state: "hidden" });
  assert.match(await page.evaluate(() => document.activeElement.textContent), /referenced in this turn/);
});

for (const viewport of [wide, narrow]) {
  test(`Manager start and long conversation fit ${viewport.width} × ${viewport.height}`, async (t) => {
    const page = await open(t, viewport, `manager-layout-${viewport.width}`);
    const form = page.getByRole("form", { name: "Open Manager" });
    const start = page.getByRole("region", { name: "What are we working on?" });
    const log = page.getByRole("log", { name: "Manager conversation" });
    const main = page.getByRole("main");
    const field = page.getByRole("textbox", { name: "Command", exact: true });
    await form.waitFor();
    assert.equal(await start.count(), 0);
    await unlock(page);
    await start.waitFor();
    const [workspace, hero] = await Promise.all([main.boundingBox(), start.boundingBox()]);
    assert.ok(workspace && hero);
    assert.ok(Math.abs(hero.x + hero.width / 2 - viewport.width / 2) < 8, "start state is centered horizontally");
    assert.ok(Math.abs(hero.y + hero.height / 2 - workspace.y - workspace.height / 2) < 60, "start state is centered in the workspace");
    await page.getByRole("button", { name: "Manager context", exact: true }).waitFor();
    assert.equal(await page.getByText("Context window and compaction unavailable").count(), 0);
    assert.equal(await log.count(), 0);
    await screenshot(page, `manager-empty-${viewport.width}`);

    await command(page, "Describe the fixture workload.");
    await page.getByText("Waiting for the manager…", { exact: true }).waitFor();
    const long = "Long fixture output " + "x".repeat(8_000);
    await emit(page, long);
    const message = log.getByText(long, { exact: true });
    const bounds = await message.boundingBox();
    assert.ok(bounds && bounds.width <= 784 && bounds.x + bounds.width <= viewport.width);
    assert.equal(await message.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await log.focus();
    assert.equal(await focused(log), true);
    await page.keyboard.press("End");
    await page.waitForFunction(() => document.querySelector("main").scrollTop > 0);
    await field.focus();
    assert.equal(await focused(field), true);
    const commandBounds = await field.boundingBox();
    assert.ok(commandBounds && commandBounds.y + commandBounds.height <= viewport.height);
    await screenshot(page, `manager-streamed-${viewport.width}`);
  });
}

test("Manager keeps setup-required distinct from the locked form", async (t) => {
  const page = await open(t, narrow, "manager-setup-required", { setupRequired: true });
  const form = page.getByRole("form", { name: "Open Manager" });
  await form.waitFor();
  assert.equal(await page.getByText("Configure the local operator and named Hermes manager.").count(), 0);
  await unlock(page);
  await page.getByText("Configure the local operator and named Hermes manager.", { exact: true }).waitFor();
  await form.waitFor();
  assert.equal(await page.getByRole("button", { name: "Lock manager" }).count(), 0);
});

test("related-work selectors open, switch and restore focus with the keyboard", async (t) => {
  const page = await open(t, narrow, "manager-card-keyboard");
  await unlock(page);
  await page.locator("#manager-context-toggle").waitFor();
  await command(page, "Find related fixture work.");
  const resources = [task, worker, { kind: "unavailable", resource: "task" }, { kind: "unavailable", resource: "session" }];
  await emit(page, "Four references came from the bridge.", { resources });
  const related = page.getByRole("complementary", { name: "Related work" });
  const taskSelector = related.getByRole("button", { name: task.task.title });
  const workerSelector = related.getByRole("button", { name: /Worker session session_fixture/ });
  const taskPanel = related.getByRole("article", { name: task.task.title });
  const workerPanel = related.getByRole("article", { name: "Worker session" });
  await taskPanel.waitFor();
  assert.equal(await taskSelector.getAttribute("aria-expanded"), "true");
  const panelId = await taskSelector.getAttribute("aria-controls");
  assert.equal(await taskPanel.evaluate((node) => node.parentElement.id), panelId);
  await taskSelector.press("Escape");
  await taskPanel.waitFor({ state: "hidden" });
  assert.equal(await focused(taskSelector), true);
  await emit(page, "The same four references came back.", { resources });
  assert.equal(await taskSelector.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("Enter");
  await taskPanel.waitFor();
  await page.keyboard.press("Tab");
  assert.equal(await focused(workerSelector), true);
  await page.keyboard.press("Space");
  await workerPanel.waitFor();
  await taskPanel.waitFor({ state: "hidden" });
  assert.equal(await workerSelector.getAttribute("aria-expanded"), "true");
  await workerPanel.getByText(worker.session.id, { exact: true }).waitFor();
  await workerPanel.getByText("running", { exact: true }).waitFor();
  const [workspace, detail] = await Promise.all([page.getByRole("main").boundingBox(), workerPanel.boundingBox()]);
  assert.ok(workspace && detail && detail.y + detail.height <= workspace.y + workspace.height);
  assert.equal(await focused(workerSelector), true);
  await screenshot(page, "manager-available-card");
  await workerPanel.getByRole("button", { name: "Close details" }).press("Enter");
  await workerPanel.waitFor({ state: "hidden" });
  assert.equal(await focused(workerSelector), true);

  const unavailable = related.getByRole("button", { name: "Task unavailable", exact: true });
  await unavailable.press("Enter");
  const missingPanel = related.getByRole("article", { name: "Task unavailable" });
  await missingPanel.getByText("The Manager connection could not resolve this reference.").waitFor();
  await screenshot(page, "manager-unavailable-card");
  const unavailableWorker = related.getByRole("button", { name: "Worker session unavailable" });
  await unavailableWorker.press("Enter");
  await related.getByRole("article", { name: "Worker session unavailable" }).waitFor();
  await missingPanel.waitFor({ state: "hidden" });
});

test("Manager retains history and the active turn across command navigation and reconnect", async (t) => {
  const history = [{ role: "user", text: "Earlier fixture prompt." }, { role: "assistant", text: "Earlier fixture answer." }];
  const page = await open(t, wide, "manager-reconnect", { history });
  await unlock(page);
  const log = page.getByRole("log");
  for (const { text } of history) await log.getByText(text, { exact: true }).waitFor();

  const prompt = "Continue the same fixture turn.";
  await command(page, prompt);
  await emit(page, "Partial fixture response.");
  assert.equal(await page.getByText(/Turn usage/).count(), 0);
  await command(page, "/o");
  await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
  await command(page, "/m");
  await page.getByRole("heading", { name: "Manager", level: 1 }).waitFor();
  await log.getByText("Partial fixture response.", { exact: true }).waitFor();
  await page.evaluate(() => window.managerFixture.disconnect());
  await page.getByText("The manager stream was interrupted. Reconnect to continue.").waitFor();
  const reconnect = page.getByRole("button", { name: "Reconnect", exact: true });
  await reconnect.press("Enter");
  await log.getByText("Reconnecting to the manager…", { exact: true }).waitFor();
  const requests = await page.evaluate(() => window.managerFixture.requests());
  assert.equal(requests.length, 2);
  assert.ok(requests[0].turnId);
  assert.equal(requests[0].prompt, prompt);
  assert.deepEqual(requests[1], requests[0]);
  await emit(page, "Final fixture response.", {
    status: "completed",
    resources: [],
    usage: { metering: "reported", inputTokens: 0, outputTokens: 12 },
  });
  await page.evaluate(() => window.managerFixture.finish());
  await page.getByRole("button", { name: "Manager context", exact: true }).click();
  await page.getByRole("region", { name: "Manager context" }).getByText("0 input · 12 output", { exact: true }).waitFor();
  assert.equal(await reconnect.count(), 0);
  assert.equal(await log.getByText(prompt, { exact: true }).count(), 1);
  assert.equal(await log.getByText("Partial fixture response.", { exact: true }).count(), 0);
  assert.equal(await log.getByRole("complementary", { name: "Related work" }).count(), 0);
});

test("Manager keeps workspace operations out of the conversation until requested", async t => {
  const page = await open(t, wide, "manager-on-demand-operations", { deviceOperator: true,
    workspaceInit: { workspaceId: "workspace_manager_fixture", state: "ready", canRefresh: true } });
  const context = page.getByRole("button", { name: /^Manager context/ });
  await context.waitFor();
  assert.equal(await page.getByRole("button", { name: "Delegate a task", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Lock manager", exact: true }).count(), 0);
  assert.equal(await page.getByText("Local Praxis host ready.", { exact: true }).count(), 0);
  await context.click();
  await page.getByRole("link", { name: "Manager operations" }).click();
  await page.getByRole("button", { name: "Workflow curation", exact: true }).waitFor();
  await page.getByRole("link", { name: "Close operations" }).click();
  await page.getByRole("button", { name: "Workflow curation", exact: true }).waitFor({ state: "hidden" });
});

test("an unavailable Manager briefing can be retried after a read failure", async t => {
  const workspaceId = "workspace_manager_fixture";
  const page = await open(t, wide, "manager-briefing-read-failure", {
    deviceOperator: true, workspaceInit: { workspaceId, state: "ready", canRefresh: true },
    briefing: { availability: "briefing", reason: "new_day", day: "2026-12-05", zone: "Europe/Mariehamn",
      handover: { workspaceId, repositoryCount: 1, initialization: "ready" }, proposal: null },
  });
  const title = page.getByRole("heading", { name: "New day briefing" });
  await title.waitFor();
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (command, args) => {
      if (command === "read_manager_briefing") {
        api.invoke = invoke;
        throw { code: "unavailable", message: "Briefing unavailable." };
      }
      return invoke(command, args);
    };
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.getByRole("button", { name: "Retry briefing" }).click();
  await title.waitFor();
});
