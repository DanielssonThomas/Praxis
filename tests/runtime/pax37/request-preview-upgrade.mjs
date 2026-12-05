import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const [port, previous, offered, evidence, repository] = process.argv.slice(2);
const require = createRequire(join(repository, "package.json"));
const { chromium } = require("playwright");
const origin = `http://127.0.0.1:${port}`;
let metadata;
for (let attempt = 0; attempt < 120 && !metadata; attempt++) {
  metadata = await fetch(`${origin}/json/version`, { signal: AbortSignal.timeout(600) })
    .then(response => response.ok ? response.json() : undefined).catch(() => undefined);
  if (!metadata) await pause(250);
}
assert.ok(metadata?.Browser, "The prior installed preview did not open its fixture CDP port");
const browser = await chromium.connectOverCDP(origin);
const receipt = {
  installedBefore: previous, requested: offered, webview: metadata.Browser,
  command: "update_desktop", progress: [], disconnected: false,
};
try {
  let page;
  for (let attempt = 0; attempt < 120 && !page; attempt++) {
    page = browser.contexts().flatMap(context => context.pages()).find(item =>
      item.url().startsWith("http://tauri.localhost"));
    if (!page) await pause(250);
  }
  assert.ok(page, "Prior preview did not expose a native renderer");
  await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  const installed = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:app|version"));
  assert.equal(installed, previous);
  await page.exposeBinding("recordPreviewProgress", (_source, event) => {
    if (event?.version === offered && ["downloading", "installing"].includes(event.kind)) {
      receipt.progress.push({ stage: event.kind, version: event.version });
    }
  });
  await page.evaluate(() => {
    const internals = window.__TAURI_INTERNALS__;
    const id = internals.transformCallback(({ message }) => {
      if (message) void window.recordPreviewProgress(message).catch(() => {});
    });
    window.fixtureUpdateOutcome = null;
    // Same typed Tauri Channel wire value used by the desktop Update command.
    void internals.invoke("update_desktop", { progress: `__CHANNEL__:${id}` }).then(
      () => { window.fixtureUpdateOutcome = "returned"; },
      () => { window.fixtureUpdateOutcome = "refused"; },
    );
  });
  for (let attempt = 0; attempt < 300 && browser.isConnected(); attempt++) {
    if (!page.isClosed()) {
      const outcome = await page.evaluate(() => window.fixtureUpdateOutcome).catch(() => undefined);
      if (outcome) throw new Error(`The updater ${outcome} before starting a replacement`);
    }
    await pause(500);
  }
  receipt.disconnected = !browser.isConnected();
  assert.ok(receipt.disconnected, "The prior preview did not exit after invoking the updater");
} finally {
  await writeFile(join(evidence, "native-updater-request.json"), JSON.stringify(receipt, null, 2));
  await browser.close().catch(() => {});
}
