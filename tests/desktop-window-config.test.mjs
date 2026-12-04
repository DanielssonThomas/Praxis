import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const directory = new URL("../apps/desktop/src-tauri/", import.meta.url);

async function config(file) {
  return JSON.parse(await readFile(new URL(file, directory), "utf8"));
}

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
