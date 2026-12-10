import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function installFixture(initial) {
  let tasks = initial.tasks;
  let unlocked = false;
  const forecastRequests = [];
  const executionRequests = [];
  window.isTauri = true;
  window.kanbanFixture = { forecastRequests, executionRequests, replaceTasks(replacement) { tasks = replacement; } };
  // The browser fixture supplies synthetic projections through the production Tauri entry points.
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      switch (command) {
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3" };
        case "kanban_list":
          if (initial.setupRequired) throw { kind: "setup_required" };
          if (!unlocked) throw { kind: "operator_required" };
          return { tasks, provider: { available: true } };
        case "kanban_save_forecast": {
          const request = args.request;
          forecastRequests.push(request);
          if (initial.failFirstForecast && forecastRequests.length === 1) throw new Error("Fixture response lost");
          tasks = tasks.map((task) => task.nativeId !== request.cardId ? task : {
            ...task, estimate: [
              ...task.estimate, { heading: "Revised estimate", rows: [
                { label: "Basis", value: request.basis }, { label: "Marginal cost", value: "Unavailable — no applicable tariff" },
              ] },
            ],
          });
          return { nativeId: request.cardId, revision: request.expectedRevision + 1 };
        }
        case "kanban_ticket_execution":
          executionRequests.push(args.request);
          if (args.request.kind === "preview") return { kind: "preview",
            pngBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==" };
          if (args.request.kind === "archive") return { kind: "archive", requestId: "event_archive_fixture" };
          if (args.request.kind === "release_merged") {
            const { submissionId: releaseId, mergeCommit, destinationRef, nativeId } = args.request;
            tasks = tasks.map((task) => task.nativeId !== nativeId ? task : { ...task, execution: { ...task.execution,
              worker: { ...task.execution.worker, mergedReleaseRunId: undefined, retention: "removed",
                mergedRelease: { releaseId, mergeCommit, destinationRef } } } });
            return { kind: "release_merged", releaseId, retention: "removed" };
          }
          if (args.request.kind === "stop") return { kind: "stop", requestId: "event_stop_fixture" };
          if (args.request.kind === "message") return { kind: "message", requestId: "event_message_fixture" };
          if (args.request.kind === "open_preview") return { kind: "open_preview", previewId: "01234567-89ab-cdef-0123-456789abcdef" };
          if (args.request.kind === "close_preview") return { kind: "close_preview" };
          return { kind: "retry" };
        case "kanban_unlock":
          unlocked = true;
          return { tasks, provider: { available: true } };
        default: throw new Error(`Unexpected fixture command: ${command}`);
      }
    },
  };
}

function openKanban(t, viewport, observation, fixture) {
  const initialize = `(${installFixture})(${JSON.stringify(fixture)})`;
  return open(t, viewport, observation, "#/kanban", { initialize });
}

async function unlock(page) {
  const form = page.getByRole("form", { name: "Open Kanban" });
  await form.getByLabel("Operator token").fill("fixture-operator");
  await form.getByRole("button", { name: "Open board", exact: true }).press("Enter");
}

const wide = { width: 1280, height: 800 };
const narrow = { width: 360, height: 620 };
const release = {
  nativeId: "t_ab01",
  task: { id: "task_fixture_release", title: "Plan the fixture release" },
  status: "ready",
  assignee: "fixture-worker",
  links: [],
};
const verifiedIssue = { provider: "github", repository: "fixture/project", number: 42 };

test("the original Kanban ticket opens the retained preview and keeps its retry history", async (t) => {
  const workspaceId = "workspace_" + "01234567-89ab-cdef-0123-456789abcdef";
  const board = "b".repeat(64), nativeId = "t_aabb1234";
  const execution = { workspaceId, board, canPrepare: false, admissionStatus: "Review the existing prepared request and result.",
    worker: { requestId: "event_held_fixture", runId: "22", stage: "done", branch: "praxis/example", interactivePreviewRunId: "22",
      retention: "review", retentionReason: "Retained for review.", retryRunId: "22",
      verification: [
        { attempt: 2, runId: "22", status: "review_required", detail: "Latest attempt needs review.", previewAvailable: false },
        { attempt: 1, runId: "22", status: "complete", detail: "Verified exact retained worker.",
          previewAvailable: true, sourceIdentity: "d".repeat(64), cleanup: "closed" },
      ],
    } };
  const ticket = { ...release, nativeId, status: "done", execution };
  const page = await openKanban(t, wide, "kanban-original-held-lifecycle", { tasks: [ticket] });
  await unlock(page);
  await page.getByRole("button", { name: ticket.task.title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: ticket.task.title });
  await dialog.getByText("Run 22 · Attempt 2 (latest)", { exact: true }).waitFor();
  await dialog.getByText("Run 22 · Attempt 1", { exact: true }).waitFor();
  await dialog.getByText("Open verification evidence", { exact: true }).last().click();
  await dialog.getByText("d".repeat(64), { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Open verification screenshot" }).click();
  const image = dialog.getByRole("img", { name: "Screenshot from the verified worker application" });
  await image.waitFor();
  await page.waitForFunction(() => document.querySelector("figure img")?.naturalWidth === 1);
  await dialog.getByRole("button", { name: "Retry verification" }).click();
  await dialog.getByText(/Checking the retained result again/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.kanbanFixture.executionRequests), [
    { kind: "preview", attempt: 1, runId: "22", workspaceId, board, nativeId },
    { kind: "retry", runId: "22", workspaceId, board, nativeId },
  ]);
  await capture(page, "kanban-original-held-lifecycle");
});

test("the verified ticket opens and closes an interactive application preview", async (t) => {
  const workspaceId = "workspace_" + "01234567-89ab-cdef-0123-456789abcdef";
  const board = "b".repeat(64), nativeId = "t_aabb1234";
  const ticket = { ...release, nativeId, status: "done", execution: {
    workspaceId, board, canPrepare: false, admissionStatus: "Original ticket verified.",
    worker: { requestId: "event_held_fixture", runId: "22", stage: "done", interactivePreviewRunId: "22", verification: [] },
  } };
  const page = await openKanban(t, wide, "kanban-interactive-preview", { tasks: [ticket] });
  await unlock(page);
  await page.getByRole("button", { name: ticket.task.title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: ticket.task.title });
  await dialog.getByRole("button", { name: "Open interactive preview" }).click({ timeout: 1_000 });
  await dialog.getByRole("button", { name: "Close interactive preview" }).click();
  await dialog.getByRole("button", { name: "Open interactive preview" }).waitFor();
  await dialog.getByRole("button", { name: "Open interactive preview" }).click();
  await dialog.getByRole("button", { name: "Close interactive preview" }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => window.kanbanFixture.executionRequests.length === 4);
  assert.deepEqual(await page.evaluate(() => window.kanbanFixture.executionRequests), [
    { kind: "open_preview", runId: "22", workspaceId, board, nativeId },
    { kind: "close_preview", runId: "22", workspaceId, board, nativeId, previewId: "01234567-89ab-cdef-0123-456789abcdef" },
    { kind: "open_preview", runId: "22", workspaceId, board, nativeId },
    { kind: "close_preview", runId: "22", workspaceId, board, nativeId, previewId: "01234567-89ab-cdef-0123-456789abcdef" },
  ]);
});

test("the verified original ticket requests a separate archive review", async (t) => {
  const workspaceId = "workspace_" + "01234567-89ab-cdef-0123-456789abcdef";
  const board = "b".repeat(64), nativeId = "t_aabb1234";
  const ticket = { ...release, nativeId, status: "done", execution: {
    workspaceId, board, canPrepare: false, admissionStatus: "Original ticket verified.",
    worker: { requestId: "event_held_fixture", runId: "22", stage: "done", branch: "praxis/example",
      retention: "review", retentionReason: "Retained for review.", archiveRunId: "22", verification: [] },
  } };
  const page = await openKanban(t, wide, "kanban-request-archive", { tasks: [ticket] });
  await unlock(page);
  await page.getByRole("button", { name: ticket.task.title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: ticket.task.title });
  await dialog.getByRole("button", { name: "Request archive review" }).click({ timeout: 1_000 });
  await dialog.getByText("Archive requested. Review the exact ticket and run in Activity.").waitFor();
  const [request] = await page.evaluate(() => window.kanbanFixture.executionRequests);
  assert.deepEqual({ ...request, submissionId: undefined }, { kind: "archive", runId: "22", workspaceId, board, nativeId, submissionId: undefined });
  assert.match(request.submissionId, /^[a-f0-9-]{36}$/);
});

test("the archived ticket releases only an explicitly confirmed checkout", async (t) => {
  const workspaceId = "workspace_01234567-89ab-cdef-0123-456789abcdef";
  const board = "b".repeat(64), nativeId = "t_aabb1234", runId = "22";
  const mergeCommit = "a".repeat(40), destinationRef = "refs/remotes/origin/main";
  const ticket = { ...release, nativeId, status: "archived", execution: {
    workspaceId, board, canPrepare: false, admissionStatus: "Original ticket archived.",
    worker: { requestId: "event_held_fixture", runId, stage: "archived", mergedReleaseRunId: runId, verification: [] },
  } };
  const page = await openKanban(t, wide, "kanban-release-merged", { tasks: [ticket] });
  await unlock(page);
  await page.getByRole("button", { name: ticket.task.title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: ticket.task.title });
  await dialog.getByText("Release the merged checkout", { exact: true }).click();
  await dialog.getByLabel("Full merge commit").fill(mergeCommit);
  await dialog.getByLabel("Full local destination ref").fill(destinationRef);
  const confirm = dialog.getByRole("button", { name: "Confirm checkout release" });
  await confirm.click();
  assert.deepEqual(await page.evaluate(() => window.kanbanFixture.executionRequests), []);
  await dialog.getByRole("checkbox", { name: /I reviewed this merge/ }).check();
  await confirm.click();
  await dialog.getByText("Released the exact Worker checkout.").waitFor();
  const [{ submissionId, ...request }] = await page.evaluate(() => window.kanbanFixture.executionRequests);
  assert.match(submissionId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(request, { kind: "release_merged", workspaceId, board, nativeId, runId, mergeCommit, destinationRef });
  await dialog.getByText("Open checkout release receipt", { exact: true }).click();
  await dialog.getByText(mergeCommit, { exact: true }).waitFor();
});

test("the original active ticket sends only the exact stop review request", async (t) => {
  const workspaceId = "workspace_01234567-89ab-cdef-0123-456789abcdef";
  const board = "b".repeat(64), nativeId = "t_aabb1234";
  const ticket = { ...release, nativeId, status: "running", execution: {
    workspaceId, board, canPrepare: false, admissionStatus: "The prepared worker is active.",
    worker: { requestId: "event_held_fixture", runId: "22", stage: "running", stopRunId: "22", verification: [] },
  } };
  const page = await openKanban(t, wide, "kanban-request-stop", { tasks: [ticket] });
  await unlock(page);
  await page.getByRole("button", { name: ticket.task.title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: ticket.task.title });
  await dialog.getByRole("button", { name: "Request stop review" }).click({ timeout: 1_000 });
  await dialog.getByText("Stop review requested. Approve the exact ticket and run in Activity.").waitFor();
  const requests = await page.evaluate(() => window.kanbanFixture.executionRequests);
  assert.equal(requests.length, 1);
  const [{ submissionId, ...request }] = requests;
  assert.deepEqual(request, { kind: "stop", runId: "22", workspaceId, board, nativeId });
  assert.match(submissionId, /^[a-f0-9-]{36}$/);
  assert.equal(await dialog.getByRole("button", { name: "Approve once" }).count(), 0);
});

test("the active ticket requests review of the exact worker message", async (t) => {
  const workspaceId = "workspace_01234567-89ab-cdef-0123-456789abcdef";
  const board = "b".repeat(64), nativeId = "t_aabb1234", runId = "24";
  const ticket = { ...release, nativeId, status: "running", execution: {
    workspaceId, board, canPrepare: false, admissionStatus: "The prepared worker is active.",
    worker: { requestId: "event_held_fixture", runId, stage: "running", messageRunId: runId, verification: [] },
  } };
  const page = await openKanban(t, wide, "kanban-request-message", { tasks: [ticket] });
  await unlock(page);
  await page.getByRole("button", { name: ticket.task.title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: ticket.task.title });
  const message = "Continue the approved work.\nUse the résumé.";
  await dialog.getByLabel("Worker message").fill(message, { timeout: 1_000 });
  await dialog.getByRole("button", { name: "Request message review", exact: true }).click();
  await dialog.getByText("Message review requested. Check the note in Activity.").waitFor();
  const commands = await page.evaluate(() => window.kanbanFixture.executionRequests);
  assert.equal(commands.length, 1);
  const [{ submissionId, ...request }] = commands;
  assert.deepEqual(request, { kind: "message", runId, workspaceId, board, nativeId, message });
  assert.match(submissionId, /^[a-f0-9-]{36}$/);
});

test('ticket detail keeps forecast revisions, configured caps and actual coverage separate', async t => {
  const estimate = [
    {heading:'Original estimate', rows:[{label:'Input tokens',value:'100–300'}]},
    {heading:'Revised estimate', rows:[{label:'Input tokens',value:'0–0 · actual within range'}, {label:'Marginal cost',value:'Unavailable — no applicable tariff'}]},
    {heading:'Configured per-task caps',rows:[{label:'Spending limit',value:'0 USD'}]},
    {heading:'Actual usage',rows:[{label:'Input tokens',value:'0 (1/1 attempts)'},{label:'Active time (minutes)',value:'Unavailable — not measured'}]},
  ];
  const page = await openKanban(t,wide,'kanban-ticket-estimates',{tasks:[{...release,estimate}]});
  await unlock(page);
  await page.getByRole('button',{name:release.task.title,exact:true}).click();
  const detail = page.getByRole('dialog',{name:release.task.title});
  for (const {heading,rows} of estimate) {
    const section = detail.getByRole('region',{name:heading,exact:true});
    for (const {value} of rows) await section.getByText(value,{exact:true}).waitFor();
  }
  await capture(page,'kanban-ticket-estimates');
});
const lanes = [release,
  { ...release, nativeId: "t_ab02", task: { id: "task_fixture_followup", title: "Review fixture follow-up" }, links: [verifiedIssue] },
  { ...release, nativeId: "t_ab03", task: { id: "task_fixture_running", title: "Compile fixture artifacts" }, status: "running" },
  { ...release, nativeId: "t_ab04", task: { id: "task_fixture_review", title: "Review fixture artifacts" }, status: "waiting_for_review" },
  { ...release, nativeId: "t_ab05", task: { id: "task_fixture_blocked", title: "Check " + "fixture".repeat(25) }, status: "blocked" },
  { ...release, nativeId: "t_ab06", task: { id: "task_fixture_done", title: "Publish fixture notes" }, status: "done", assignee: null },
];

function focused(locator) {
  return locator.evaluate((node) => node === document.activeElement);
}

test("a keyboard user can open a task detail and return to the same board card", async (t) => {
  const page = await openKanban(t, wide, "kanban-task-disclosure", { tasks: [release] });
  await unlock(page);
  const card = page.locator(`[data-native-id="${release.nativeId}"]`);
  await card.waitFor();
  const trigger = card.getByRole("button", { name: release.task.title, exact: true });
  assert.equal(await trigger.count(), 1, "the board task title must be a keyboard-operable disclosure");
  assert.equal(await card.getByRole("form").count(), 0);
  const detailId = await trigger.getAttribute("aria-controls");
  const detail = page.getByRole("dialog", { name: release.task.title });
  await trigger.press("Enter");
  await detail.waitFor();
  await detail.getByText(release.nativeId, { exact: true }).waitFor();
  await detail.getByText(release.task.id, { exact: true }).waitFor();
  await detail.getByText(release.assignee, { exact: true }).waitFor();
  assert.equal(await detail.getAttribute("id"), detailId);
  assert.equal(await focused(detail.getByRole("button", { name: "Close task details" })), true);
  await capture(page, "kanban-task-detail-1280");
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });
  assert.equal(await focused(trigger), true);
});

for (const viewport of [wide, narrow]) {
  test(`native lanes and counts fit ${viewport.width} × ${viewport.height}`, async (t) => {
    const page = await openKanban(t, viewport, `kanban-lanes-${viewport.width}`, { tasks: lanes });
    await unlock(page);
    const board = page.getByRole("region", { name: "Native Hermes board" });
    await board.waitFor();
    for (const [label, status, count] of [
      ["ready", "ready", 2], ["running", "running", 1], ["waiting for review", "waiting_for_review", 1],
      ["blocked", "blocked", 1], ["done", "done", 1],
    ]) {
      const lane = board.getByRole("region", { name: label, exact: true });
      assert.equal(await lane.getAttribute("data-status"), status);
      await lane.getByText(String(count), { exact: true }).waitFor();
      assert.equal(await lane.getByRole("article").count(), count);
    }
    await board.getByText(lanes[1].nativeId, { exact: true }).waitFor();
    await board.getByText("fixture/project#42", { exact: true }).waitFor();
    await board.getByText("Unassigned", { exact: true }).waitFor();
    assert.equal(await board.getByRole("button", { name: lanes[4].task.title }).locator(".title").evaluate((node) =>
      node.clientHeight <= Math.ceil(parseFloat(getComputedStyle(node).lineHeight) * 3)), true);
    assert.equal(await page.getByRole("main").evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await board.evaluate((node) => node.scrollWidth > node.clientWidth), viewport.width === narrow.width);
    await capture(page, `kanban-populated-${viewport.width}`);
    if (viewport.width === narrow.width) {
      await board.focus();
      await page.keyboard.press("ArrowRight");
      await page.waitForFunction(() => document.querySelector(".board").scrollLeft > 0);
      for (let index = 0; index < lanes.length; index++) await page.keyboard.press("Tab");
      const last = board.getByRole("button", { name: lanes.at(-1).task.title });
      assert.equal(await focused(last), true);
      await page.keyboard.press("Enter");
      const detail = page.getByRole("dialog", { name: lanes.at(-1).task.title });
      await detail.waitFor();
      assert.equal(await detail.getByText("Assignee", { exact: true }).count(), 0);
      const bounds = await detail.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width);
      await capture(page, "kanban-task-detail-360");
      await detail.getByRole("button", { name: "Close task details" }).press("Enter");
      await detail.waitFor({ state: "hidden" });
      assert.equal(await focused(last), true);
    }
  });

  test(`empty and unconfigured boards give useful guidance at ${viewport.width} × ${viewport.height}`, async (t) => {
    const empty = await openKanban(t, viewport, `kanban-empty-${viewport.width}`, { tasks: [] });
    await unlock(empty);
    await empty.getByText("No tasks on the selected Hermes board.", { exact: true }).waitFor();
    await empty.getByText("Create or dispatch tasks in Hermes.", { exact: true }).waitFor();
    assert.equal(await empty.getByRole("article").count(), 0);
    await capture(empty, `kanban-empty-${viewport.width}`);

    const setup = await openKanban(t, viewport, `kanban-setup-${viewport.width}`, { tasks: [], setupRequired: true });
    await setup.getByText("Configure the local Hermes board to view its tasks.", { exact: true }).waitFor();
    assert.equal(await setup.getByRole("region", { name: "Native Hermes board" }).count(), 0);
    await capture(setup, `kanban-setup-${viewport.width}`);
  });
}

test("refresh follows the same task across lanes and removal returns focus to the board", async (t) => {
  const page = await openKanban(t, narrow, "kanban-refresh-focus", { tasks: lanes });
  await unlock(page);
  const board = page.getByRole("region", { name: "Native Hermes board" });
  const trigger = board.getByRole("button", { name: release.task.title });
  const detail = page.getByRole("dialog", { name: release.task.title });
  const refresh = detail.getByRole("button", { name: "Refresh board", exact: true });
  await trigger.press("Enter");
  await detail.getByText("ready", { exact: true }).waitFor();
  const moved = [{ ...release, status: "blocked" }, ...lanes.slice(1)];
  await page.evaluate((tasks) => window.kanbanFixture.replaceTasks(tasks), moved);
  await refresh.press("Enter");
  await detail.getByText("blocked", { exact: true }).waitFor();
  assert.equal(await focused(refresh), true);
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });
  assert.equal(await trigger.locator('xpath=ancestor::section[@data-status="blocked"]').count(), 1);
  await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());

  await trigger.press("Enter");
  await detail.waitFor();
  await page.evaluate((tasks) => window.kanbanFixture.replaceTasks(tasks), lanes.slice(1));
  await refresh.press("Enter");
  await detail.waitFor({ state: "hidden" });
  await page.getByText("The selected task is no longer on the board.", { exact: true }).waitFor();
  assert.equal(await focused(board), true);
  assert.equal(await trigger.count(), 0);
});

test("the forecast form sends the same approved operation after a lost response", async (t) => {
  const estimate = [{ heading: "Original estimate", rows: [{ label: "Basis", value: "No comparable measurements" }] }];
  const forecastEdit = { workspaceId: "workspace_fixture", board: "default", expectedRevision: 1 };
  const page = await openKanban(t, wide, "kanban-operator-forecast", { tasks: [{ ...release, estimate, forecastEdit }], failFirstForecast: true });
  await unlock(page);
  await page.getByRole("button", { name: release.task.title, exact: true }).click();
  const detail = page.getByRole("dialog", { name: release.task.title });
  const form = detail.getByRole("form", { name: "Supply a provisional forecast" });
  for (const [label, low, high] of [["Active time (minutes)", "15", "30"], ["Elapsed time (minutes)", "30", "60"], ["Input tokens (optional)", "0", "100"]]) {
    const group = form.getByRole("group", { name: label, exact: true });
    await group.getByLabel("Low").fill(low);
    await group.getByLabel("High").fill(high);
  }
  await form.getByLabel("Forecast basis").fill("Operator estimate from the handoff");
  await form.getByRole("button", { name: "Save forecast" }).click();
  await detail.getByRole("status").getByText(/Retry or refresh/).waitFor();
  await form.getByRole("button", { name: "Save forecast" }).click();
  await detail.getByRole("status").getByText("Forecast revision 2 saved.").waitFor();
  const requests = await page.evaluate(() => window.kanbanFixture.forecastRequests);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[0].ranges, { activeMinutes: { low: 15, high: 30 }, elapsedMinutes: { low: 30, high: 60 }, inputTokens: { low: 0, high: 100 } });
  assert.equal(requests[0].cardId, release.nativeId);
  await detail.getByRole("region", { name: "Original estimate" }).getByText("No comparable measurements").waitFor();
  await detail.getByRole("region", { name: "Revised estimate" }).getByText("Unavailable — no applicable tariff").waitFor();
  await capture(page, "kanban-operator-forecast");
});

test("failed automatic preview cleanup offers a retry for the same preview", async (t) => {
  const workspaceId = "workspace_" + "01234567-89ab-cdef-0123-456789abcdef";
  const board = "b".repeat(64), nativeId = "t_aabb1234";
  const ticket = { ...release, nativeId, status: "done", execution: {
    workspaceId, board, canPrepare: false, admissionStatus: "Original ticket verified.",
    worker: { requestId: "event_held_fixture", runId: "22", stage: "done", interactivePreviewRunId: "22", verification: [] },
  } };
  const page = await openKanban(t, wide, "kanban-interactive-preview", { tasks: [ticket] });
  await unlock(page);
  await page.getByRole("button", { name: ticket.task.title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: ticket.task.title });
  await dialog.getByRole("button", { name: "Open interactive preview" }).click({ timeout: 1_000 });
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (command, args) => {
      if (command === "kanban_ticket_execution" && args.request.kind === "close_preview") {
        api.invoke = invoke;
        window.failedPreviewClose = args.request;
        throw { kind: "unavailable" };
      }
      return invoke(command, args);
    };
  });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Retry closing preview" }).click();
  assert.deepEqual(await page.evaluate(() => window.kanbanFixture.executionRequests.at(-1)),
    await page.evaluate(() => window.failedPreviewClose));
});
