import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../shell/desktop-browser-fixture.mjs";
import { installManagerFixture } from "./manager-browser-fixture.mjs";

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
    await page.getByText("Receiving manager output…", { exact: true }).waitFor();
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
