import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { installManagerFixture } from "../manager/manager-browser-fixture.mjs";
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
  await page.locator("#manager-context-toggle").waitFor();
}

async function sample(page, selector, { event = "click", activations = 1 } = {}, action) {
  await page.evaluate(({ selector, event, activations }) => {
    window.panelMotion = new Promise((resolve) => {
      const frames = [];
      const events = [];
      let start;
      let scheduled;

      function recordAfterEvent() {
        const now = performance.now();
        if (start === undefined) {
          start = now;
          scheduled = requestAnimationFrame(frame);
        }
        events.push(now - start);
      }

      function finish() {
        clearTimeout(timeout);
        cancelAnimationFrame(scheduled);
        document.removeEventListener(event, recordAfterEvent, true);
        resolve(frames);
      }

      function frame() {
        const ms = performance.now() - start;
        const element = document.querySelector(selector);
        const focused = document.activeElement;
        const focus = focused?.id || focused?.getAttribute("aria-label") || focused?.tagName;
        const bounds = element?.getBoundingClientRect();
        const inactive = !element || Boolean(element.closest("[hidden], [inert]"));
        let opacity = element ? 1 : 0;
        const visibility = element && getComputedStyle(element).visibility;
        let clip;
        if (bounds) {
          let { left, right, top, bottom } = bounds;
          for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
            const style = getComputedStyle(ancestor);
            opacity *= style.display === "none" ? 0 : Number(style.opacity);
            if (ancestor === element || (style.overflowX === "visible" && style.overflowY === "visible")) continue;
            const outside = ancestor.getBoundingClientRect();
            if (style.overflowX !== "visible") {
              left = Math.max(left, outside.left);
              right = Math.min(right, outside.right);
            }
            if (style.overflowY !== "visible") {
              top = Math.max(top, outside.top);
              bottom = Math.min(bottom, outside.bottom);
            }
          }
          clip = [Math.max(0, right - left), Math.max(0, bottom - top)];
        }
        frames.push({
          ms: Math.round(ms), activation: events.length, focus, inactive, opacity, visibility, clip,
          bounds: bounds && [bounds.x, bounds.y, bounds.width, bounds.height],
        });
        if (events.length === activations && ms - events.at(-1) >= 300) finish();
        else scheduled = requestAnimationFrame(frame);
      }

      const timeout = setTimeout(finish, 2000);
      document.addEventListener(event, recordAfterEvent, true);
    });
  }, { selector, event, activations });
  await action();
  return page.evaluate(() => window.panelMotion);
}

async function rapidToggle(button, animatedDock = false) {
  await button.evaluate(async (element, animatedDock) => {
    const frame = () => new Promise(requestAnimationFrame);
    const toggle = () => {
      element.focus();
      element.click();
    };
    if (animatedDock) {
      // Reversing very early shortens the fade enough to fit between two slow frames.
      // Drive each click by visible progress, independent of the display's refresh rate.
      const dock = document.getElementById(element.getAttribute("aria-controls")).parentElement;
      const waitForOpacity = async (reached) => {
        const start = performance.now();
        do {
          await frame();
          if (reached(Number(getComputedStyle(dock).opacity))) return;
        } while (performance.now() - start < 300);
        throw new Error("Dock opacity did not reach the reversal point");
      };
      toggle();
      await waitForOpacity((opacity) => opacity >= 0.75);
      toggle();
      await waitForOpacity((opacity) => opacity <= 0.3);
      toggle();
      return;
    }
    for (const frames of [4, 3, 0]) {
      toggle();
      for (let count = 0; count < frames; count++) await frame();
    }
  }, animatedDock);
}

const visibleFrame = ({ inactive, visibility }) => !inactive && visibility === "visible";

function assertOpening(frames, name, reducedMotion, dock) {
  const visible = frames.filter(visibleFrame);
  const final = visible.at(-1);
  assert.equal(final?.opacity, 1, name + " settles open");
  assert.ok(final.clip[0] > 0 && final.clip[1] > 0, name + " takes visible space");
  const delta = ({ clip, bounds }) => dock
    ? Math.max(...clip.map((value, dimension) => Math.abs(final.clip[dimension] - value)))
    : Math.abs(final.bounds[1] - bounds[1]);
  if (reducedMotion) {
    assert.ok(visible.every(({ opacity }) => opacity === 1), name + " opens immediately with reduced motion");
    assert.ok(visible.every((entry) => delta(entry) < 1), name + " has no geometric motion with reduced motion");
  } else {
    assert.ok(visible.some(({ opacity }) => opacity > 0 && opacity < 0.98), name + " renders a partially opened frame");
    assert.ok(visible.some((entry) => delta(entry) > 2), name + " moves through intermediate geometry");
  }
}

function assertReversal(frames, name, reducedMotion, focusOpen, focusClosed, dock) {
  const first = frames.filter((entry) => entry.activation === 1 && visibleFrame(entry));
  const closed = frames.filter((entry) => entry.activation === 2 && entry.inactive);
  const reopened = frames.filter((entry) => entry.activation === 3);
  assert.ok(first.some(({ focus }) => focusOpen.test(focus)), name + " gives focus to the expected control when open");
  assert.ok(closed.some(({ focus }) => focusClosed.test(focus)), name + " closes access and gives focus to the expected control");
  assert.ok(reopened.some((entry) => visibleFrame(entry) && focusOpen.test(entry.focus)), name + " preserves opening focus on reversal");
  if (reducedMotion) {
    assert.ok(first.every(({ opacity }) => opacity === 1), name + " starts fully visible with reduced motion");
    assert.ok(closed.every(({ opacity }) => opacity === 0), name + " closes immediately with reduced motion");
    if (dock) {
      assert.ok(first.every(({ clip }) => clip.every((size, dimension) => Math.abs(reopened.at(-1).clip[dimension] - size) < 1)),
        name + " reaches its fully open layout immediately with reduced motion");
      assert.ok(closed.every(({ clip }) => clip?.includes(0)), name + " closes its layout immediately with reduced motion");
    }
  } else {
    assert.ok(first.some(({ opacity }) => opacity > 0 && opacity < 0.98), name + " starts opening before reversal");
    if (dock) {
      const lastOpenFrame = first.at(-1);
      assert.ok(closed.some(({ opacity, clip }) => opacity > 0 && opacity < lastOpenFrame.opacity
        && clip.every((size) => size > 0) && clip.some((size, dimension) => lastOpenFrame.clip[dimension] - size > 2)),
      name + " fades and contracts while content is inert");
    }
  }
  assertOpening(reopened, name, reducedMotion, dock);
}

function recorder(t, observation, viewport, reducedMotion, dock = false) {
  const entries = {};
  const directory = process.env.PRAXIS_UI_EVIDENCE_DIR;
  if (directory) {
    t.after(() => writeFile(join(directory, observation + "-frames.json"), JSON.stringify({
      viewport, reducedMotion, revision: process.env.PRAXIS_TEST_REVISION, entries,
    }, null, 2) + "\n"));
  }
  return (name, frames, reversalFocus) => {
    entries[name] = frames;
    if (reversalFocus) assertReversal(frames, name, reducedMotion, ...reversalFocus, dock);
    else assertOpening(frames, name, reducedMotion, dock);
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
        const record = recorder(t, observation, viewport, reducedMotion, true);
        const button = page.getByRole("button", { name: panel.name, exact: true });
        const content = page.getByRole(panel.role, { name: panel.label, exact: true });
        const closed = () => page.locator(panel.selector).waitFor({ state: "hidden" });
        await ready(page, "Kanban");
        await closed();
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
        await closed();
        record("pointer opening after alternate navigation", await sample(page, panel.selector, {}, () => button.click()));
        if (panel.name === "Activity") {
          await content.getByRole("button", { name: "Close activity", exact: true }).press("Enter");
        } else {
          await button.press("Enter");
        }
        await closed();
        const triggerFocus = panel.name === "Menu" ? /^Menu$/ : /^activity-toggle$/;
        const openFocus = panel.name === "Menu" ? triggerFocus : /^activity-title$/;
        record("rapid open close reopen", await sample(page, panel.selector, { activations: 3 }, () => rapidToggle(button, !reducedMotion)),
          [openFocus, triggerFocus]);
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
      record("rapid clearing and retyping", await sample(page, selector, { event: "input", activations: 3 }, () =>
        input.evaluate(async (element) => {
          const frame = () => new Promise(requestAnimationFrame);
          for (const [value, frames] of [["/", 4], ["", 3], ["/k", 0]]) {
            element.value = value;
            element.dispatchEvent(new Event("input", { bubbles: true }));
            for (let count = 0; count < frames; count++) await frame();
          }
        })), [/^Command$/, /^Command$/]);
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
      record("rapid open close reopen", await sample(page, selector, { activations: 3 }, () => rapidToggle(button)),
        [/^manager-context-toggle$/, /^manager-context-toggle$/]);
      assert.equal(await button.getAttribute("aria-expanded"), "true");
    });
  }
}
