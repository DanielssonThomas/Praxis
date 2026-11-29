import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../shell/desktop-browser-fixture.mjs";

const { open } = desktopBrowserSuite();

test("Manager keeps the displayed conversation when native reset fails", async (t) => {
  const page = await open(t, { width: 1280, height: 800 }, "manager-reset", "", {
    initialize: () => {
      let resetAttempts = 0;
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        async invoke(command) {
          switch (command) {
            case "host_status": return { stage: "ready", nodeVersion: "24.22.3" };
            case "unlock_manager": return [{ role: "assistant", text: "An earlier Manager reply." }];
            case "reset_manager":
              if (++resetAttempts === 1) {
                throw { code: "unavailable", message: "The Manager conversation could not be reset. Try again." };
              }
              return null;
            default: throw new Error("Unexpected fixture command " + command);
          }
        },
      };
    },
  });
  const form = page.getByRole("form", { name: "Open Manager" });
  await form.getByLabel("Operator token").fill("fixture-token");
  await form.getByRole("button", { name: "Open manager" }).click();

  const log = page.getByRole("log", { name: "Manager conversation" });
  const previousReply = log.getByText("An earlier Manager reply.");
  await previousReply.waitFor();
  const field = page.getByRole("textbox", { name: "Command", exact: true });
  await field.fill("/res");
  await page.getByRole("option", { name: /Start a fresh Manager conversation/ }).waitFor();
  await field.press("ArrowDown");
  await field.press("Enter");
  await page.getByText("The Manager conversation could not be reset. Try again.").waitFor();
  assert.equal(await previousReply.isVisible(), true);
  assert.equal(await field.inputValue(), "/res");

  await field.fill("/reset");
  await field.press("Enter");
  await page.getByText("Started a fresh Manager conversation.").waitFor();
  await log.waitFor({ state: "hidden" });
  assert.equal(await field.inputValue(), "");
});
