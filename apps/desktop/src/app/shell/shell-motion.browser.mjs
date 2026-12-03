import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { installManagerFixture } from "../features/manager/manager-browser-fixture.mjs";
import { desktopBrowserSuite } from "./desktop-browser-fixture.mjs";

const { open } = desktopBrowserSuite();
const ready = (page, name) => page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
const field = (page) => page.getByRole("textbox", { name: "Command", exact: true });

async function navigate(page, name) {
  await field(page).fill("/" + name.toLowerCase());
  await field(page).press("Enter");
  await ready(page, name);
}

async function unlockManager(page) {
  const form = page.getByRole("form", { name: "Open Manager" });
  await form.getByLabel("Operator token").fill("test-operator");
  await form.getByRole("button", { name: "Open manager", exact: true }).click();
  await page.getByRole("button", { name: "Lock manager" }).waitFor();
}

async function sample(page, selector, { event = "click", opening = 1 } = {}, action) {
  await page.evaluate(({ selector, event, opening }) => {
    window.panelMotion = new Promise((resolve) => {
      let observed = 0;
      function recordAfterEvent() {
        if (++observed !== opening) return;
        document.removeEventListener(event, recordAfterEvent, true);
        const start = performance.now();
        const frames = [];
        function frame(time) {
          const element = document.querySelector(selector);
          let opacity = null;
          let bounds = null;
          if (element && !element.closest("[hidden], [inert]")) {
            opacity = 1;
            for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
              opacity *= Number(getComputedStyle(ancestor).opacity);
            }
            const { x, y, width, height } = element.getBoundingClientRect();
            bounds = [x, y, width, height];
          }
          frames.push({ ms: Math.round(time - start), opacity, bounds });
          if (time - start < 300) requestAnimationFrame(frame);
          else resolve(frames);
        }
        requestAnimationFrame(frame);
      }
      document.addEventListener(event, recordAfterEvent, true);
    });
  }, { selector, event, opening });
  await action();
  return page.evaluate(() => window.panelMotion);
}

async function rapidToggle(button) {
  await button.evaluate(async (element) => {
    const frame = () => new Promise(requestAnimationFrame);
    element.click();
    for (let count = 0; count < 4; count++) await frame();
    element.click();
    for (let count = 0; count < 2; count++) await frame();
    element.click();
  });
}

function assertOpening(frames, name, reducedMotion) {
  const visible = frames.filter(({ opacity }) => opacity !== null);
  assert.equal(visible.at(-1)?.opacity, 1, name + " settles open");
  assert.ok(visible.at(-1)?.bounds[2] > 0 && visible.at(-1)?.bounds[3] > 0, name + " takes visible space");
  if (reducedMotion) {
    assert.ok(visible.every(({ opacity }) => opacity === 1), name + " opens immediately with reduced motion");
  } else {
    assert.ok(visible.some(({ opacity }) => opacity > 0 && opacity < 0.98), name + " renders a partially opened frame");
  }
}

function recorder(t, observation, viewport, reducedMotion) {
  const entries = {};
  const directory = process.env.PRAXIS_UI_EVIDENCE_DIR;
  if (directory) {
    t.after(() => writeFile(join(directory, observation + "-frames.json"), JSON.stringify({
      viewport, reducedMotion, revision: process.env.PRAXIS_TEST_REVISION, entries,
    }, null, 2) + "\n"));
  }
  return (name, frames) => {
    entries[name] = frames;
    assertOpening(frames, name, reducedMotion);
  };
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 360, height: 620 }]) {
  for (const reducedMotion of [false, true]) {
    const mode = reducedMotion ? "reduce" : "no-preference";
    for (const panel of [
      { name: "Menu", selector: "#main-navigation", role: "navigation", label: "Main navigation" },
      { name: "Activity", selector: "#desktop-activity", role: "complementary", label: "Activity" },
    ]) {
      test(`${panel.name} opening motion at ${viewport.width}px with ${mode}`, async (t) => {
        const observation = `${panel.name.toLowerCase()}-motion-${viewport.width}-${mode}`;
        const page = await open(t, viewport, observation, "#/kanban");
        await page.emulateMedia({ reducedMotion: mode });
        const record = recorder(t, observation, viewport, reducedMotion);
        const button = page.getByRole("button", { name: panel.name, exact: true });
        const content = page.getByRole(panel.role, { name: panel.label, exact: true });
        await ready(page, "Kanban");
        await content.waitFor({ state: "hidden" });
        record("first opening after direct-route launch", await sample(page, panel.selector, {}, () => button.press("Enter")));
        assert.equal(await button.getAttribute("aria-expanded"), "true");
        if (panel.name === "Menu") {
          await content.getByRole("link", { name: "Settings", exact: true }).click();
          await ready(page, "Settings");
        } else {
          await content.getByRole("heading", { name: "Activity", exact: true }).press("Escape");
          assert.ok(await button.evaluate((element) => element === document.activeElement));
          await navigate(page, "Settings");
        }
        await content.waitFor({ state: "hidden" });
        record("pointer opening after alternate navigation", await sample(page, panel.selector, {}, () => button.click()));
        if (panel.name === "Activity") {
          await content.getByRole("button", { name: "Close activity", exact: true }).click();
        } else {
          await button.press("Enter");
        }
        await content.waitFor({ state: "hidden" });
        record("rapid open close reopen", await sample(page, panel.selector, { opening: 3 }, () => rapidToggle(button)));
        assert.equal(await button.getAttribute("aria-expanded"), "true");
        await content.waitFor();
      });
    }

    test(`command suggestions opening motion at ${viewport.width}px with ${mode}`, async (t) => {
      const observation = `command-suggestions-motion-${viewport.width}-${mode}`;
      const page = await open(t, viewport, observation, "", { initialize: installManagerFixture });
      await page.emulateMedia({ reducedMotion: mode });
      const record = recorder(t, observation, viewport, reducedMotion);
      const input = field(page);
      const listbox = page.getByRole("listbox", { name: "Command suggestions" });
      const selector = ".suggestions";
      await ready(page, "Manager");
      record("typing slash after launch", await sample(page, selector, { event: "input" }, () => input.fill("/")));
      await input.press("Escape");
      await listbox.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Menu", exact: true }).focus();
      record("refocusing a slash draft", await sample(page, selector, { event: "focus" }, () => input.focus()));
      await navigate(page, "Reports");
      record("typing slash after command navigation", await sample(page, selector, { event: "input" }, () => input.fill("/k")));
      await input.press("Escape");
      await listbox.waitFor({ state: "hidden" });
      record("rapid clearing and retyping", await sample(page, selector, { event: "input", opening: 3 }, () =>
        input.evaluate(async (element) => {
          const frame = () => new Promise(requestAnimationFrame);
          for (const value of ["/", "", "/k"]) {
            element.value = value;
            element.dispatchEvent(new Event("input", { bubbles: true }));
            await frame();
          }
        })));
      await navigate(page, "Manager");
      await unlockManager(page);
      await page.evaluate(() => window.managerFixture.addSkill({
        name: "fixture-motion-skill", description: "Synthetic motion fixture", available: true,
      }));
      record("matching a fetched Manager skill", await sample(page, selector, { event: "input" },
        () => input.fill("/fixture-motion")));
      await listbox.getByRole("option", { name: /fixture-motion-skill/ }).waitFor();
    });

    test(`Manager context opening motion at ${viewport.width}px with ${mode}`, async (t) => {
      const observation = `manager-context-motion-${viewport.width}-${mode}`;
      const page = await open(t, viewport, observation, "#/manager", { initialize: installManagerFixture });
      await page.emulateMedia({ reducedMotion: mode });
      const record = recorder(t, observation, viewport, reducedMotion);
      const button = page.getByRole("button", { name: /^Manager context/ });
      const region = page.getByRole("region", { name: "Manager context" });
      const selector = "#manager-context-panel";
      await unlockManager(page);
      record("first keyboard opening after Manager unlock", await sample(page, selector, {}, () => button.press("Enter")));
      await button.press("Escape");
      await region.waitFor({ state: "hidden" });
      await navigate(page, "Overview");
      await navigate(page, "Manager");
      record("pointer opening after returning to Manager", await sample(page, selector, {}, () => button.click()));
      await page.getByRole("button", { name: "Menu", exact: true }).focus();
      await region.waitFor({ state: "hidden" });
      record("rapid open close reopen", await sample(page, selector, { opening: 3 }, () => rapidToggle(button)));
      assert.equal(await button.getAttribute("aria-expanded"), "true");
    });
  }
}
