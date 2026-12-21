import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const desktop = new URL("../../apps/desktop/", import.meta.url);

test("the packaged Overview preference command is scoped to the main desktop", async () => {
  const capability = JSON.parse(await readFile(new URL("src-tauri/capabilities/main.json", desktop), "utf8"));
  const manifest = await readFile(new URL("src-tauri/build.rs", desktop), "utf8");
  assert.deepEqual(capability.windows, ["main"]);
  assert.ok(capability.permissions.includes("allow-change-overview-preference"));
  assert.match(manifest, /"change_overview_preference"/);
});
