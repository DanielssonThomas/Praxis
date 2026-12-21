import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const directory = new URL("../../apps/desktop/src-tauri/", import.meta.url);

async function config(file) {
  return JSON.parse(await readFile(new URL(file, directory), "utf8"));
}

test("the main window has both desktop update permissions", async () => {
  const [capability, manifest] = await Promise.all([
    config("capabilities/main.json"), readFile(new URL("build.rs", directory), "utf8"),
  ]);
  assert.deepEqual(capability.windows, ["main"]);
  for (const command of ["check_desktop_update", "update_desktop"]) {
    assert.ok(capability.permissions.includes("allow-" + command.replaceAll("_", "-")));
    assert.ok(manifest.includes('"' + command + '"'));
  }
});

test("only macOS opts into system window decorations", async () => {
  const [base, macos, windows] = await Promise.all([
    config("tauri.conf.json"),
    config("tauri.macos.conf.json"),
    config("tauri.windows.conf.json"),
  ]);
  assert.equal(base.app.windows[0].decorations, false);
  assert.equal(windows.app?.windows, undefined);
  assert.deepEqual(macos.app?.windows, base.app.windows.map((window) => ({
    ...window,
    decorations: true,
  })));
});

test("the local review queue has a main-window capability in the native build", async () => {
  const capability = await config("capabilities/main.json");
  const manifest = await readFile(new URL("build.rs", directory), "utf8");
  assert.deepEqual(capability.windows, ["main"]);
  assert.ok(capability.permissions.includes("allow-review-desktop-request"));
  assert.match(manifest, /"review_desktop_request"/);
});

test("the operator can review MCP client permissions only in the main window", async () => {
  const capability = await config("capabilities/main.json");
  const manifest = await readFile(new URL("build.rs", directory), "utf8");
  assert.deepEqual(capability.windows, ["main"]);
  assert.ok(capability.permissions.includes("allow-review-mcp-clients"));
  assert.match(manifest, /"review_mcp_clients"/);
});

test("the packaged Settings theme command has a main-window capability", async () => {
  const [capability, manifest] = await Promise.all([
    config("capabilities/main.json"),
    readFile(new URL("build.rs", directory), "utf8"),
  ]);
  assert.deepEqual(capability.windows, ["main"]);
  assert.ok(capability.permissions.includes("allow-save-display-theme"));
  assert.match(manifest, /"save_display_theme"/);
});
