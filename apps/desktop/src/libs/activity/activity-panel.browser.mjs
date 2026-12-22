import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const requestId = "event_fixture_stop";
const approvalId = "approval_fixture_stop";

function installActivityFixture() {
  window.isTauri = true;
  window.activityFixture = {
    unlocked: false,
    decisions: [],
    feed: [],
    operations: [],
  };
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      const fixture = window.activityFixture;
      switch (command) {
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3" };
        case "unlock_activity":
          fixture.unlocked = true;
          return structuredClone(fixture.feed);
        case "lock_activity":
          fixture.unlocked = false;
          return null;
        case "read_activity":
          if (fixture.unlocked) return structuredClone(fixture.feed);
          throw { code: "locked", message: "Unlock activity first." };
        case "read_activity_operations":
          if (!fixture.unlocked) throw { code: "locked", message: "Unlock activity first." };
          return {
            workspaceId: "workspace_fixture",
            operations: structuredClone((args.operationId
              ? fixture.operations.filter(({ operationId }) => operationId === args.operationId)
              : [...new Map(fixture.operations.map((entry) => [entry.operationId, entry])).values()]).toReversed()),
          };
        case "decide_activity": {
          const { request } = args;
          fixture.decisions.push(structuredClone(request));
          const card = fixture.feed.find((entry) => entry.requestId === request.requestId);
          if (card?.phase.state !== "attention" || card.phase.approval.id !== request.approvalId) {
            throw { code: "conflict", message: "This approval no longer matches the reviewed action." };
          }
          const outcomes = { "task.resume": "queued", "task.message": "queued", "task.delegate": "running" };
          const status = outcomes[card.action.kind] ?? "stopping";
          card.phase = request.decision === "deny" ? { state: "denied" }
            : { state: "resolved", native: { status } };
          return structuredClone(card);
        }
        default:
          throw new Error("Unexpected synthetic IPC command " + command);
      }
    },
  };
}

function pending(id = approvalId) {
  return {
    requestId,
    actorId: "principal_fixture_worker",
    action: { kind: "session.stop", target: { kind: "session", id: "session_fixture_worker" } },
    phase: { state: "attention", approval: { id }, expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() },
  };
}

async function setFeed(page, ...cards) {
  await page.evaluate((feed) => { window.activityFixture.feed = feed; }, cards);
}

async function decisions(page) {
  return page.evaluate(() => window.activityFixture.decisions);
}

function activity(page) {
  return page.getByRole("button", { name: "Activity", exact: true });
}

function inbox(page) {
  return page.getByRole("complementary", { name: "Activity", exact: true });
}

async function unlock(page) {
  await activity(page).press("Enter");
  const form = inbox(page).getByRole("form", { name: "Unlock activity" });
  await form.getByLabel("Operator token").fill("synthetic-browser-fixture");
  await form.getByRole("button", { name: "Unlock activity" }).click();
  await form.waitFor({ state: "hidden" });
}

async function assertFocus(locator) {
  assert.equal(await locator.evaluate((node) => node === document.activeElement), true);
}

async function openActivity(t, viewport, observation) {
  return open(t, viewport, observation, "#/manager", { initialize: installActivityFixture });
}

test("Activity identifies delegated Codex work in review and after approval", async (t) => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "activity-codex-delegation");
  const card = { ...pending(), delegationRuntime: "codex", targetName: "Restore catalog search", action: {
    kind: "task.delegate", target: { kind: "task", id: "task_fixture_codex" },
  } };
  await setFeed(page, card);
  await unlock(page);
  const review = inbox(page).getByRole("button", { name: "Review", exact: true });
  await review.waitFor();
  assert.equal(await inbox(page).getByText("Delegate task to Codex", { exact: true }).count(), 1);
  await review.click();
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  await dialog.getByText(card.targetName, { exact: true }).waitFor();
  await dialog.getByText(/Delegate task to Codex/).first().waitFor();
  await dialog.getByRole("button", { name: "Approve once" }).click();
  await dialog.getByText("Codex reported the run as running.", { exact: true }).waitFor();
  assert.deepEqual(await decisions(page), [{ requestId, approvalId, decision: "approve" }]);
});

test("an open Activity approval stops naming a worker after its current authorization changes", async t => {
  const page = await openActivity(t, { width: 390, height: 700 }, "activity-runtime-change");
  const card = { ...pending(), delegationRuntime: "hermes", targetName: "Process updates", action: {
    kind: "task.delegate", target: { kind: "task", id: "task_replaced" },
  }, scope: { workspace: "workspace_fixture", repository: "repository_fixture", checkout: "checkout_fixture",
    base: "main", revision: "a".repeat(40), profile: "reviewed-worker",
    provider: "custom", model: "fixture-model", ownedPaths: ["src/index.ts"] } };
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review request" });
  await dialog.getByText(/Delegate task to Hermes/).first().waitFor();
  await setFeed(page, { ...card, delegationRuntime: undefined });
  await dialog.getByText(/Approval details changed/).waitFor({ timeout: 5000 });
  assert.equal(await dialog.getByText(/Delegate task to Hermes/).count(), 0);
  await dialog.getByText(/worker unconfirmed/).first().waitFor();
  assert.ok(await dialog.getByRole("button", { name: "Approve once" }).isDisabled());
  assert.deepEqual(await decisions(page), []);
});

test("Activity keeps an unconfirmed worker explicit until a managed target is known", async t => {
  const page = await openActivity(t, { width: 390, height: 700 }, "activity-runtime");
  const card = { ...pending(), targetName: "Process updates", action: {
    kind: "task.delegate", target: { kind: "task", id: "task_unconfirmed" },
  } };
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByText("Delegate task (worker unconfirmed)", { exact: true }).waitFor();
  await inbox(page).getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review request" });
  await dialog.getByText(/worker unconfirmed/).first().waitFor();
  assert.equal(await dialog.getByText(/Codex|Hermes/).count(), 0);
  await dialog.getByText("Confirm which worker will receive this task before approving.", { exact: true }).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(await decisions(page), []);
});

test("Activity shows the standalone operator stop run, retained work and confirmed exit separately", async t => {
  const page = await openActivity(t, { width: 360, height: 640 }, "activity-standalone-stop");
  const stopReview = { nativeId: "t_11223344", runId: "41" };
  const card = { ...pending(), targetName: "Check the regression",
    action: { kind: "task.stop", target: { kind: "task", id: "task_fixture_worker" } }, stopReview };
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByRole("button", { name: "Review", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  await dialog.waitFor();
  assert.equal(await dialog.getByText("Active run to stop", { exact: true }).count(), 1);
  for (const text of Object.values(stopReview)) assert.equal(await dialog.getByText(text, { exact: true }).count(), 1);
  assert.match(await dialog.innerText(), /retain.*checkout/i);
  assert.deepEqual(await decisions(page), []);
  await capture(page, "activity-standalone-stop");
  const approve = dialog.getByRole("button", { name: "Approve once" });
  assert.equal(await approve.isEnabled(), true);
  await setFeed(page, { ...card, stopReview: { ...stopReview, runId: "42" } });
  await dialog.getByText(/Approval details changed/).waitFor({ timeout: 8000 });
  assert.equal(await approve.isDisabled(), true);
  await setFeed(page, card);
  await page.waitForFunction(() => document.querySelector("dialog [data-action=approve]")?.disabled === false);
  const settle = status => setFeed(page, { ...card, phase: { state: "resolved", native: { status } } });
  await settle("stopping");
  await dialog.getByText("Stop requested", { exact: true }).first().waitFor();
  assert.doesNotMatch(await dialog.innerText(), /Exit confirmed/);
  await settle("stopped");
  await dialog.getByText("Exit confirmed", { exact: true }).first().waitFor();
  assert.match(await dialog.innerText(), /retained checkout/i);
  assert.doesNotMatch(await dialog.innerText(), /Active run to stop|Wait for confirmed exit/i);
  assert.equal(await dialog.getByText("Worker run", { exact: true }).count(), 1);
  await capture(page, "activity-standalone-stop-confirmed");
  assert.deepEqual(await decisions(page), []);
});

test("Activity shows the standalone worker, question and reviewed answer through acknowledgement", async t => {
  const page = await openActivity(t, { width: 390, height: 700 }, "activity-worker-answer");
  const questionReview = { nativeId: "t_11223344", runId: "119", question: "Keep both test cases?",
    text: "Reply to worker question event_fixture.\n\nKeep both." };
  const card = { ...pending(), targetName: "Check the regression",
    action: { kind: "task.message", target: { kind: "task", id: "task_fixture_worker" } }, questionReview };
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  await dialog.waitFor();
  for (const text of Object.values(questionReview)) {
    assert.equal(await dialog.getByText(text, { exact: true }).count(), 1, text);
  }
  await capture(page, "activity-standalone-question");
  await dialog.getByRole("button", { name: "Approve once" }).click();
  await dialog.getByText("Message queued", { exact: true }).first().waitFor();
  await setFeed(page, { ...card, phase: { state: "resolved", native: { status: "queued" } },
    questionReview: { ...questionReview, acknowledgedRunId: questionReview.runId } });
  await dialog.getByText("Worker run 119 acknowledged the reviewed answer.", { exact: true }).waitFor();
  assert.deepEqual(await decisions(page), [{ requestId, approvalId, decision: "approve" }]);
});

test("Activity shows the exact message and distinguishes queueing from delivery", async (t) => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "activity-worker-message");
  const note = { runId: "24", text: "Continue the approved work.\nUse the résumé." };
  const card = { ...pending(), targetName: "Review the retained output",
    action: { kind: "task.message", target: { kind: "task", id: "task_fixture_worker" } },
    heldTicket: { board: "b".repeat(64), card: "t_aabb1234", messageReview: note },
  };
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  await dialog.getByText(note.runId, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(note.text, { exact: true }).textContent(), note.text);
  await dialog.getByRole("button", { name: "Approve once" }).click();
  await dialog.getByText("Message queued", { exact: true }).first().waitFor();
  await dialog.getByText("Hermes recorded the note. Worker delivery is unverified.", { exact: true }).waitFor();
  await setFeed(page, { ...card, phase: { state: "resolved", native: { status: "queued" } },
    heldTicket: { ...card.heldTicket, messageReview: { ...note, acknowledgedRunId: note.runId } },
  });
  await dialog.getByText("Worker acknowledged", { exact: true }).first().waitFor();
  await dialog.getByText("Worker run 24 acknowledged the reviewed answer.", { exact: true }).waitFor();
  assert.deepEqual(await decisions(page), [{ requestId, approvalId, decision: "approve" }]);
});

test("an uncertain receipt distinguishes confirmed pre-dispatch failure from missing evidence", async t => {
  const page = await openActivity(t, { width: 360, height: 620 }, "activity-before-dispatch");
  const card = pending();
  const phase = { state: "uncertain", reason: "The claim cannot be retried." };
  const attemptDetail = "The approved worker has not been submitted to Hermes. Check the listener and request a new approval.";
  const scope = { workspace: "workspace_fixture", repository: "repository_fixture", checkout: "checkout_fixture",
    base: "main", revision: "a".repeat(40), profile: "reviewed-worker",
    provider: "custom", model: "fixture-model", ownedPaths: ["src/index.ts"], attemptDetail };
  const request = { ...card, action: { ...card.action, kind: "task.delegate" }, phase };
  await setFeed(page, { ...request, scope: { ...scope, workerNotSubmitted: true } });
  await unlock(page);
  await inbox(page).getByText(/Check the listener/).first().waitFor({ timeout: 5000 });
  assert.match(await inbox(page).innerText(), /No worker started/);
  await capture(page, "activity-before-dispatch-360");
  await setFeed(page, { ...request, scope: { ...scope, attemptDetail: "Worker submission outcome unknown. Check the original request." } });
  await inbox(page).getByText("Execution unverified", { exact: true }).first().waitFor({ timeout: 5000 });
  assert.doesNotMatch(await inbox(page).innerText(), /No worker started/);
  assert.deepEqual(await decisions(page), []);
});

test("the latest worker blocker accompanies the original admission in Activity", async (t) => {
  const page = await openActivity(t, { width: 390, height: 700 }, "activity-worker-blocker");
  const attemptDetail = "Worker run 95 blocked. Cause unknown. Review the assigned steps before retrying.";
  const card = pending();
  await setFeed(page, { ...card, delegationRuntime: "hermes", action: { ...card.action, kind: "task.delegate" },
    phase: { state: "resolved", native: { status: "queued" } },
    scope: { workspace: "workspace_fixture", repository: "repository_fixture", checkout: "checkout_fixture",
      base: "main", revision: "a".repeat(40), profile: "reviewed-worker",
      provider: "custom", model: "fixture-model", ownedPaths: ["src/index.ts"], attemptDetail } });
  await unlock(page);
  await inbox(page).getByText(/Worker run 95 blocked/).first().waitFor({ timeout: 5000 });
  assert.equal(await inbox(page).getByText("Delegate task to Hermes", { exact: true }).count(), 1);
  assert.match(await inbox(page).innerText(), /original dispatch.*queued/i);
  assert.deepEqual(await decisions(page), []);
});

test("operation review shows the exact scope and who can decide when price is unknown", async (t) => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "operation-review-unknown-price");
  const card = { ...pending(), targetName: "Restore catalog search", scope: {
    workspace: "workspace_fixture", repository: "repository_fixture", checkout: "checkout_fixture",
    base: "main", revision: "a".repeat(40), profile: "reviewed-worker",
    provider: "custom", model: "fixture-model", ownedPaths: ["src/index.ts"],
  } };
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  await dialog.getByText("Estimated spend", { exact: true }).waitFor();
  await dialog.getByText("Unknown price", { exact: true }).waitFor();
  await dialog.getByText("Local operator", { exact: true }).waitFor();
  await dialog.getByText(card.action.target.id, { exact: true }).waitFor();
  await dialog.getByText(card.scope.revision, { exact: true }).waitFor();
  await dialog.getByText("Operation details", { exact: true }).click();
  await dialog.getByText(card.scope.checkout, { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Close review" }).focus();
  await setFeed(page, { ...card, ticket: {
    nativeId: "t_11223344", estimate: { currency: "USD", low: 0.1, high: 0.2, revision: 3 },
  } });
  await dialog.getByText(/Forecast revision 3/).waitFor();
  await assertFocus(dialog.getByRole("button", { name: "Close review" }));
  await dialog.getByRole("button", { name: "Deny", exact: true }).click();
  await dialog.getByText("Denied", { exact: true }).waitFor();
  assert.deepEqual(await decisions(page), [{ requestId, approvalId, decision: "deny" }]);
});

test("operation history retains the same identity and announces recovery without moving focus", async (t) => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "operation-history-recovery");
  const id = "operation_manager_skills_fixture";
  await page.evaluate((operationId) => {
    window.activityFixture.operations = [{
      operationId, sequence: "1", attempt: 1, occurredAt: "2026-12-04T10:00:00Z", kind: "failure", stage: "discovery",
      details: { reason: "unavailable" }, nextAction: "retry",
    }];
  }, id);
  await unlock(page);
  const history = inbox(page).getByRole("region", { name: "Operation history", exact: true });
  await history.getByText("Failed", { exact: true }).waitFor();
  await history.getByRole("button", { name: "Open operation history" }).press("Enter");
  const heading = history.getByRole("heading", { name: "Operation history", exact: true });
  await assertFocus(heading);
  const details = history.getByText("Operation details", { exact: true }).first();
  await details.click();
  await history.getByText(id, { exact: true }).waitFor();
  const button = history.getByRole("button", { name: "Show recent operations" });
  await details.focus();
  await page.evaluate(() => {
    const prior = window.activityFixture.operations[0];
    window.activityFixture.operations.push({ ...prior, sequence: "2", attempt: 2, kind: "recovery",
      occurredAt: "2026-12-04T10:00:01Z", nextAction: "wait", details: undefined });
  });
  await history.getByText("Retry started", { exact: true }).waitFor();
  const original = history.getByRole("article").filter({ hasText: "Failed" });
  await assertFocus(original.getByText("Operation details", { exact: true }));
  await original.getByText(id, { exact: true }).waitFor();
  await button.press("Enter");
  await history.getByRole("button", { name: "Open operation history" }).waitFor();
  await assertFocus(heading);
  const recent = history.getByRole("article").filter({ hasText: "Retry started" });
  await recent.getByText("Operation details", { exact: true }).click();
  await page.evaluate(() => {
    const [prior] = window.activityFixture.operations;
    window.activityFixture.operations.push({ ...prior, operationId: "operation_preparation_preference_other",
      sequence: "3", attempt: 1, kind: "success", nextAction: "none", details: undefined });
  });
  await history.getByText("Preparation preferences", { exact: true }).waitFor();
  await assertFocus(recent.getByText("Operation details", { exact: true }));
  await inbox(page).getByRole("button", { name: "Lock activity" }).click();
  await history.waitFor({ state: "hidden" });
});

test("closed Activity announces newly pending approvals across routes and clears them on lock", async (t) => {
  const page = await openActivity(t, { width: 360, height: 620 }, "activity-closed-feed-360");
  await unlock(page);
  await activity(page).press("Enter");
  await inbox(page).waitFor({ state: "hidden" });
  const field = page.getByRole("textbox", { name: "Command" });
  await field.fill("/o");
  await field.press("Enter");
  await page.getByRole("heading", { name: "Overview", exact: true }).waitFor();
  await setFeed(page, pending());
  await page.getByText("1 pending approval", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await activity(page).getAttribute("aria-expanded"), "false");
  assert.equal(await activity(page).evaluate((node) => (
    document.getElementById(node.getAttribute("aria-describedby"))?.textContent.trim()
  )), "1 pending approval");
  await capture(page, "activity-pending-360");

  await activity(page).press("Enter");
  await inbox(page).getByRole("heading", { name: "Activity", exact: true }).waitFor();
  await assertFocus(inbox(page).getByRole("heading", { name: "Activity", exact: true }));
  await page.keyboard.press("Escape");
  await inbox(page).waitFor({ state: "hidden" });
  await assertFocus(activity(page));

  await activity(page).press("Enter");
  await inbox(page).getByRole("button", { name: "Lock activity" }).click();
  await inbox(page).getByRole("form", { name: "Unlock activity" }).waitFor();
  assert.equal(await activity(page).getAttribute("aria-describedby"), null);
  assert.equal(await page.getByText("principal_fixture_worker", { exact: true }).count(), 0);
});

for (const [viewport, decision] of [[{ width: 1280, height: 800 }, "approve"], [{ width: 360, height: 620 }, "deny"]]) {
  test("exact Activity review and keyboard dismissal at " + viewport.width + " × " + viewport.height, async (t) => {
    const page = await openActivity(t, viewport, "activity-review-" + viewport.width);
    const card = pending();
    await setFeed(page, card);
    await unlock(page);
    const review = inbox(page).getByRole("button", { name: "Review", exact: true });
    assert.equal(await inbox(page).getByRole("button", { name: "Approve once" }).count(), 0);
    assert.equal(await inbox(page).getByRole("button", { name: "Deny" }).count(), 0);
    await review.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
    const close = dialog.getByRole("button", { name: "Close review" });
    const approve = dialog.getByRole("button", { name: "Approve once" });
    const deny = dialog.getByRole("button", { name: "Deny" });
    await dialog.waitFor();
    for (const text of ["session.stop", "session_fixture_worker", "principal_fixture_worker"]) {
      await dialog.getByText(text, { exact: true }).waitFor();
    }
    assert.equal(await dialog.locator("time").getAttribute("datetime"), card.phase.expiresAt);
    await assertFocus(close);
    assert.equal(await close.evaluate((node) => getComputedStyle(node).outlineStyle), "solid");
    await page.keyboard.press("Tab");
    await assertFocus(approve);
    await page.keyboard.press("Tab");
    await assertFocus(deny);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true);
    assert.equal(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    await capture(page, "activity-review-" + viewport.width);
    assert.deepEqual(await decisions(page), []);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await assertFocus(review);
    await inbox(page).getByText("Needs attention", { exact: true }).waitFor();
    assert.deepEqual(await decisions(page), []);

    await review.press("Enter");
    await (decision === "approve" ? approve : deny).press("Enter");
    const lifecycle = decision === "approve" ? "Stop requested. Hermes has yet to report a settled stop." : "Denied";
    await dialog.getByText(lifecycle, { exact: true }).waitFor();
    assert.deepEqual(await decisions(page), [{ requestId, approvalId, decision }]);
    assert.equal(await approve.isDisabled(), true);
    assert.equal(await deny.isDisabled(), true);
    await capture(page, "activity-decision-" + viewport.width);
    await close.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await assertFocus(inbox(page).locator("article"));
  });
}

test("Activity reopens a review in the same turn as dismissal", async (t) => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "activity-review-reopen");
  await setFeed(page, pending());
  await unlock(page);
  const review = inbox(page).getByRole("button", { name: "Review", exact: true });
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  const close = dialog.getByRole("button", { name: "Close review" });
  await review.press("Enter");
  await page.evaluate(([opener, dismiss]) => {
    dismiss.click();
    opener.click();
  }, [await review.elementHandle(), await close.elementHandle()]);
  await dialog.waitFor();
  await assertFocus(close);
  assert.equal(await dialog.getByRole("button", { name: "Approve once" }).isEnabled(), true);
  assert.deepEqual(await decisions(page), []);
});

test("a refreshed replacement and durable terminal states disable stale Activity decisions", async (t) => {
  const page = await openActivity(t, { width: 1280, height: 800 }, "activity-updated-review");
  const original = pending();
  await setFeed(page, original);
  await unlock(page);
  const review = inbox(page).getByRole("button", { name: "Review", exact: true });
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  await review.press("Enter");
  assert.equal(await dialog.getByRole("button", { name: "Approve once" }).isEnabled(), true);
  const replacement = pending("approval_fixture_replacement");
  await setFeed(page, replacement);
  await dialog.getByText("Approval details changed. Close this review and open the current request.").waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Approve once" }).isDisabled(), true);
  assert.deepEqual(await decisions(page), []);
  await dialog.getByRole("button", { name: "Close review" }).press("Enter");
  await review.press("Enter");
  assert.equal(await dialog.getByRole("button", { name: "Approve once" }).isEnabled(), true);

  const expired = { ...replacement, phase: { state: "expired", reason: "The approval expired." } };
  await setFeed(page, expired);
  await dialog.getByText("Expired", { exact: true }).waitFor();
  await dialog.getByText("The approval expired.", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Deny" }).isDisabled(), true);
  await capture(page, "activity-expired-review");
  await dialog.getByRole("button", { name: "Close review" }).press("Enter");

  await setFeed(page, expired,
    { ...original, requestId: "event_fixture_invalidated", phase: { state: "invalidated", reason: "The native assignment changed." } },
    { ...original, requestId: "event_fixture_uncertain", phase: { state: "uncertain", reason: "Hermes did not verify execution." } },
  );
  await inbox(page).getByText("Invalidated", { exact: true }).waitFor();
  await inbox(page).getByText("Execution unverified", { exact: true }).waitFor();
  assert.equal(await inbox(page).getByRole("button", { name: "Review", exact: true }).count(), 0);
  assert.deepEqual(await decisions(page), []);
});

test("the deadline disables both decisions before the authoritative phase catches up", async (t) => {
  const page = await openActivity(t, { width: 360, height: 620 }, "activity-review-deadline");
  const card = pending();
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByRole("button", { name: "Review", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  const approve = dialog.getByRole("button", { name: "Approve once" });
  const deny = dialog.getByRole("button", { name: "Deny" });
  assert.equal(await approve.isEnabled(), true);
  await page.clock.setFixedTime(new Date(Date.parse(card.phase.expiresAt) + 1));
  await dialog.getByText("The approval deadline passed.").waitFor();
  assert.equal(await approve.isDisabled(), true);
  assert.equal(await deny.isDisabled(), true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await assertFocus(inbox(page).getByRole("button", { name: "Review", exact: true }));
  assert.equal(await activity(page).getAttribute("aria-describedby"), null);
  assert.deepEqual(await decisions(page), []);
});

test("Activity shows the original transient attempt and exact guidance through resume approval", async (t) => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "activity-transient-resume");
  const card = { ...pending(), requestId: "event_transient_resume", targetName: "Complete the held fixture marker",
    action: { kind: "task.resume", target: { kind: "task", id: "task_fixture_marker" } },
    resumeReview: { role: "fixture-worker", nativeId: "t_12345678", runId: "46", blockKind: "transient",
      reason: "The marker needs an approved recovery value.", guidance: "Keep the original marker-only scope.", jiraIssueId: "12345" } };
  await setFeed(page, card);
  await unlock(page);
  await inbox(page).getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review request", exact: true });
  await dialog.getByText("Repeated transient block", { exact: true }).waitFor();
  await dialog.getByText("fixture-worker · Hermes card t_12345678 · attempt 46", { exact: true }).waitFor();
  await dialog.getByText(card.resumeReview.reason, { exact: true }).waitFor();
  await dialog.getByText(card.resumeReview.guidance, { exact: true }).waitFor();
  await dialog.getByText(card.resumeReview.jiraIssueId, { exact: true }).waitFor();
  await capture(page, "activity-transient-resume");
  const approval = dialog.getByRole("button", { name: "Approve once", exact: true });
  await setFeed(page, { ...card, resumeReview: { ...card.resumeReview, guidance: "Different recovery guidance." } });
  const staleNotice = dialog.getByText("Approval details changed. Close this review and open the current request.", { exact: true });
  await staleNotice.waitFor();
  assert.equal(await approval.isDisabled(), true);
  assert.deepEqual(await decisions(page), []);
  await setFeed(page, card);
  await staleNotice.waitFor({ state: "hidden" });
  await approval.click();
  await dialog.getByText("Hermes released the original card for its dispatcher.", { exact: true }).waitFor();
  assert.deepEqual(await decisions(page), [{ requestId: card.requestId, approvalId, decision: "approve" }]);
});

test("Activity shows the successor acknowledgement only on the approved Resume", async (t) => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "activity-resume-answer-acknowledgement");
  const target = { kind: "task", id: "task_fixture_held" };
  const original = { ...pending(), requestId: "event_message_fixture_refused", action: { kind: "task.message", target },
    phase: { state: "refused", reason: "The original run had already ended." } };
  const continuation = { ...pending(), requestId: "event_resume_fixture_approved", action: { kind: "task.resume", target },
    phase: { state: "resolved", native: { status: "queued" } },
    resumeReview: { role: "fixture-worker", nativeId: "t_12345678", runId: "85", blockKind: "needs_input",
      reason: "Awaiting the reviewed answer.", guidance: "Continue with the approved answer.", acknowledgedRunId: "86" } };
  await setFeed(page, original, continuation);
  await unlock(page);
  const resumeCard = inbox(page).locator(`[data-request-id="${continuation.requestId}"]`);
  await resumeCard.getByText("Worker acknowledged", { exact: true }).waitFor({ timeout: 5000 });
  await resumeCard.getByText("Successor run 86 acknowledged the reviewed answer.", { exact: true }).waitFor();
  await resumeCard.getByText(/held attempt 85/).waitFor();
  const originalCard = inbox(page).locator(`[data-request-id="${original.requestId}"]`);
  await originalCard.getByText("Refused", { exact: true }).waitFor();
  assert.equal(await originalCard.getByText("Worker acknowledged", { exact: true }).count(), 0);
  assert.deepEqual(await decisions(page), []);
});

test("operation history reports a failed read and recovers the original record", async t => {
  const page = await openActivity(t, { width: 1120, height: 760 }, "history-read-recovery");
  await page.evaluate(() => {
    window.activityFixture.operations = [{
      operationId: "operation_fixture", sequence: "1", attempt: 1, occurredAt: "2026-12-04T10:00:00Z",
      kind: "failure", stage: "discovery", details: { reason: "unavailable" }, nextAction: "retry",
    }];
  });
  await unlock(page);
  const history = inbox(page).getByRole("region", { name: "Operation history" });
  await history.getByRole("button", { name: "Open operation history" }).click();
  await history.getByText("Failed", { exact: true }).waitFor();
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (command, ...args) => {
      if (command === "read_activity_operations") {
        api.invoke = invoke;
        throw { code: "unavailable", message: "History unavailable." };
      }
      return invoke(command, ...args);
    };
  });
  await history.getByText(/could not load operation history/i).waitFor({ timeout: 5000 });
  await history.getByText("Failed", { exact: true }).waitFor({ timeout: 5000 });
});
