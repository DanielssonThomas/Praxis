import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";
import { installManagerFixture } from "../../../libs/manager/manager-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function luminance(rgb) {
  const [red, green, blue] = rgb.match(/\d+/g).slice(0, 3).map((value) => {
    const channel = Number(value) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

async function messageCard(log, text, role, viewport) {
  const card = log.locator(":scope > li").filter({ hasText: text });
  await card.waitFor();
  const label = card.getByText(role, { exact: true });
  assert.ok(await label.isVisible());
  const layout = await card.evaluate((node) => {
    const styles = getComputedStyle(node);
    const { left, right } = node.getBoundingClientRect();
    const message = node.querySelector("p");
    const workspace = node.closest("main");
    return {
      background: styles.backgroundColor,
      radius: Number.parseFloat(styles.borderTopLeftRadius),
      labelColor: getComputedStyle(node.querySelector("strong")).color,
      workspaceColor: getComputedStyle(document.documentElement).backgroundColor,
      textFits: message.scrollWidth <= message.clientWidth,
      workspaceFits: workspace.scrollWidth <= workspace.clientWidth,
      left,
      right,
    };
  });
  assert.ok(layout.radius > 0, role + " has a rounded card");
  const background = luminance(layout.background);
  assert.ok(background > luminance(layout.workspaceColor), role + " card is lighter than the workspace");
  assert.ok((luminance(layout.labelColor) + 0.05) / (background + 0.05) >= 4.5, role + " label has readable contrast");
  assert.ok(layout.left >= 0 && layout.right <= viewport.width, role + " card fits the viewport");
  assert.ok(layout.textFits && layout.workspaceFits, role + " message wraps without horizontal overflow");
  return layout.background;
}

function isFocused(locator) {
  return locator.evaluate((element) => element === document.activeElement);
}

async function assertComposerFocus(field, row, idleBorder) {
  assert.equal(await isFocused(field), true);
  assert.notEqual(await row.evaluate((node) => getComputedStyle(node).borderTopColor), idleBorder,
    "input focus changes the outer border");
  const decoration = await field.evaluate((node) => {
    const style = getComputedStyle(node);
    return { outline: style.outlineStyle, border: style.borderTopWidth, shadow: style.boxShadow };
  });
  assert.deepEqual(decoration, { outline: "none", border: "0px", shadow: "none" }, "input has no inner focus indicator");
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 360, height: 620 }]) {
  const size = `${viewport.width} × ${viewport.height}`;

  test(`Manager shows live actions in the pending card at ${size}`, async (t) => {
    const page = await open(t, viewport, `manager-progress-${viewport.width}`, "", { initialize: installManagerFixture });
    const unlock = page.getByRole("form", { name: "Open Manager" });
    await unlock.getByLabel("Operator token").fill("fixture-token");
    await unlock.getByRole("button", { name: "Open manager" }).click();
    await page.locator("#manager-context-toggle").waitFor();
    const field = page.getByRole("textbox", { name: "Command", exact: true });
    await field.fill("Inspect the fixture task.");
    await field.press("Enter");
    const log = page.getByRole("log", { name: "Manager conversation" });
    const progress = log.getByRole("status");
    await progress.getByText("Waiting for the manager…").waitFor();
    assert.equal(await progress.locator(".spinner").isVisible(), true);
    await page.evaluate(() => window.managerFixture.emit({
      kind: "snapshot", snapshot: { status: "running", output: { availability: "unavailable", reason: "fixture" } },
      usage: { metering: "unknown", reason: "fixture" }, actions: ["inspect_task", "search_web"],
    }));
    await progress.getByText("Inspecting task").waitFor();
    await progress.getByText("Searching the web").waitFor();
    await capture(page, `manager-activity-${viewport.width}`);
    await page.evaluate(() => window.managerFixture.emit({
      kind: "snapshot", snapshot: { status: "running", output: { availability: "available", text: "I found the task." } },
      usage: { metering: "unknown", reason: "fixture" }, actions: [],
    }));
    await log.getByText("I found the task.").waitFor();
    await progress.waitFor({ state: "hidden" });
    assert.equal(await log.getAttribute("aria-busy"), "true");
    const composer = page.getByRole("form", { name: "Command bar" });
    const working = composer.getByText("Manager is still replying. Wait to send your next message.");
    await working.waitFor();
    const draft = "Check that task again.";
    await field.fill(draft);
    await field.press("Enter");
    await composer.getByText("Message not sent. Your draft is still here.").waitFor();
    assert.equal(await field.inputValue(), draft);
    assert.deepEqual(await page.evaluate(() => window.managerFixture.requests().map(x => x.prompt)), ["Inspect the fixture task."]);
    await capture(page, `manager-busy-${viewport.width}`);
    const box = await working.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height);
    await page.evaluate(() => {
      window.managerFixture.emit({
        kind: "snapshot", snapshot: { status: "completed", output: { availability: "available", text: "I found the task." } },
        usage: { metering: "unknown", reason: "fixture" }, actions: [],
      });
      window.managerFixture.finish();
    });
    await working.waitFor({ state: "hidden" });
    assert.equal(await log.getAttribute("aria-busy"), "false");
    assert.equal(await field.inputValue(), draft);
    await field.press("Enter");
    await page.waitForFunction(() => window.managerFixture.requests().length === 2);
    assert.deepEqual(await page.evaluate(() => window.managerFixture.requests().map(x => x.prompt)), ["Inspect the fixture task.", draft]);
    assert.equal(await field.inputValue(), "");
    await page.evaluate(() => window.managerFixture.disconnect());
    await page.getByRole("button", { name: "Reconnect", exact: true }).waitFor();
    assert.equal(await log.getAttribute("aria-busy"), "false");
    await working.waitFor({ state: "hidden" });
  });

  test(`composer context opens and reports capacity at ${size}`, async (t) => {
    const page = await open(t, viewport, `manager-context-${viewport.width}`, "", { initialize: installManagerFixture });
    const unlock = page.getByRole("form", { name: "Open Manager" });
    await unlock.getByLabel("Operator token").fill("fixture-token");
    await unlock.getByRole("button", { name: "Open manager" }).click();
    const button = page.getByRole("button", { name: /^Manager context/ });
    const panel = page.getByRole("region", { name: "Manager context" });
    await button.press("Enter");
    await panel.getByText("Waiting for the first context measurement.").waitFor();
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.equal(await isFocused(button), true);

    const field = page.getByRole("textbox", { name: "Command", exact: true });
    await field.fill("Measure this fixture context.");
    await field.press("Enter");
    await page.evaluate(() => window.managerFixture.emit({
      kind: "snapshot", snapshot: { status: "completed", output: { availability: "available", text: "Fixture measured." } },
      usage: { metering: "reported", inputTokens: 15000, outputTokens: 2000 },
      context: { usedTokens: 8000, capacityTokens: 10000, capacitySource: "configured", compacted: true },
    }));
    await page.evaluate(() => window.managerFixture.finish());
    await button.press("Space");
    await panel.getByText("80% used").waitFor();
    await panel.getByText("8,000 / 10,000 tokens").waitFor();
    await panel.getByText("15,000 input · 2,000 output").waitFor();
    await panel.getByText("Context compacted").waitFor();
    const bounds = await panel.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y >= 0);
    assert.equal(await button.getAttribute("data-level"), "near");
    const ring = button.locator(".context-ring");
    assert.match(await ring.evaluate((node) => getComputedStyle(node).backgroundImage), /80%/);
    const nearColor = await ring.evaluate((node) => getComputedStyle(node).getPropertyValue("--ring-color"));
    await capture(page, `manager-context-${viewport.width}`);
    await field.click();
    await panel.waitFor({ state: "hidden" });
    await field.fill("Fill the fixture context.");
    await field.press("Enter");
    await page.evaluate(() => window.managerFixture.emit({
      kind: "snapshot", snapshot: { status: "completed", output: { availability: "available", text: "Fixture full." } },
      usage: { metering: "unknown", reason: "fixture" },
      context: { usedTokens: 10100, capacityTokens: 10000, capacitySource: "estimated" },
    }));
    await page.evaluate(() => window.managerFixture.finish());
    await button.click();
    await panel.getByText("100% used").waitFor();
    assert.equal(await button.getAttribute("data-level"), "full");
    assert.notEqual(await ring.evaluate((node) => getComputedStyle(node).getPropertyValue("--ring-color")), nearColor);
    await panel.getByText(/Estimated capacity/).waitFor();
    await capture(page, `manager-context-full-${viewport.width}`);
    await field.fill("/o");
    await field.press("Enter");
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
    await panel.waitFor({ state: "hidden" });
  });

  test(`Manager history, streamed cards and related work at ${size}`, async (t) => {
    const earlierPrompt = "Earlier fixture prompt.";
    const earlierReply = "Earlier fixture reply.";
    const page = await open(t, viewport, `manager-message-cards-${viewport.width}`, "", {
      initialize: installManagerFixture,
      initializeArg: {
        history: [{ role: "user", text: earlierPrompt }, { role: "assistant", text: earlierReply }],
      },
    });
    const log = page.getByRole("log", { name: "Manager conversation" });
    const field = page.getByRole("textbox", { name: "Command", exact: true });
    const unlock = page.getByRole("form", { name: "Open Manager" });
    await unlock.getByLabel("Operator token").fill("fixture-token");
    await unlock.getByRole("button", { name: "Open manager" }).click();
    const userColor = await messageCard(log, earlierPrompt, "You", viewport);
    const managerColor = await messageCard(log, earlierReply, "Manager", viewport);
    assert.notEqual(userColor, managerColor, "the two role surfaces are distinguishable");
    await capture(page, `manager-history-cards-${viewport.width}`);

    const prompt = "Review fixture work " + "x".repeat(180);
    await field.fill(prompt);
    await field.press("Enter");
    await page.getByText("Waiting for the manager…", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.managerFixture.requests().map(({ prompt }) => prompt)), [prompt]);
    assert.equal(await messageCard(log, prompt, "You", viewport), userColor);

    const output = "The Manager is reviewing fixture work " + "x".repeat(300);
    const task = { kind: "task", task: { id: "task_fixture", title: "Fixture delivery" } };
    await page.evaluate(({ text, resource }) => window.managerFixture.emit({
      kind: "snapshot",
      snapshot: { status: "running", output: { availability: "available", text, truncated: false } },
      usage: { metering: "unknown", reason: "unsupported" },
      resources: [resource],
    }), { text: output, resource: task });
    assert.equal(await messageCard(log, output, "Manager", viewport), managerColor);

    const related = page.getByRole("complementary", { name: "Related work" });
    const selector = related.getByRole("button", { name: task.task.title });
    const panel = related.getByRole("article", { name: task.task.title });
    await panel.waitFor();
    await selector.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.equal(await isFocused(selector), true);
    await page.keyboard.press("Enter");
    await panel.waitFor();
    await capture(page, `manager-message-cards-${viewport.width}`);

    await field.fill("/o");
    await field.press("Enter");
    await page.getByRole("heading", { name: "Overview", exact: true, level: 1 }).waitFor();
    assert.equal(await page.evaluate(() => window.managerFixture.requests().length), 1, "slash command remains local");
  });

  test(`the composer displays one focus indicator at ${size}`, async (t) => {
    const page = await open(t, viewport, `manager-composer-focus-${viewport.width}`);
    const form = page.getByRole("form", { name: "Command bar" });
    const field = form.getByRole("textbox", { name: "Command", exact: true });
    const send = form.getByRole("button", { name: "Send" });
    const row = form.locator(".command-row");
    const borderColor = () => row.evaluate((node) => getComputedStyle(node).borderTopColor);
    const idleBorder = await borderColor();

    await field.click();
    await assertComposerFocus(field, row, idleBorder);
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(send), true);
    assert.equal(await send.evaluate((node) => getComputedStyle(node).outlineStyle), "solid");
    assert.equal(await borderColor(), idleBorder, "Send focus uses the button's outline");
    await page.keyboard.press("Shift+Tab");
    await assertComposerFocus(field, row, idleBorder);
    await capture(page, `manager-composer-focus-${viewport.width}`);

    await page.emulateMedia({ forcedColors: "active" });
    await page.keyboard.press("Tab");
    const forcedIdleBorder = await borderColor();
    await page.keyboard.press("Shift+Tab");
    await assertComposerFocus(field, row, forcedIdleBorder);
  });
}
