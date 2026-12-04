import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const [port, version, evidence, repository] = process.argv.slice(2);
const require = createRequire(join(repository, "package.json"));
const { chromium } = require("playwright");
const origin = `http://127.0.0.1:${port}`;
let metadata;
for (let attempt = 0; attempt < 120 && !metadata; attempt++) {
  metadata = await fetch(`${origin}/json/version`, { signal: AbortSignal.timeout(600) })
    .then(response => response.ok ? response.json() : undefined).catch(() => undefined);
  if (!metadata) await pause(250);
}
assert.ok(metadata?.Browser, "The installed Windows WebView2 did not open its fixture CDP port");
const browser = await chromium.connectOverCDP(origin);
try {
  let page;
  for (let attempt = 0; attempt < 120 && !page; attempt++) {
    page = browser.contexts().flatMap(context => context.pages()).find(item =>
      item.url().startsWith("http://tauri.localhost"));
    if (!page) await pause(250);
  }
  assert.ok(page, "The installed native renderer did not open");
  await page.getByRole("heading", { level: 1, name: "Setup", exact: true }).waitFor();
  await page.getByRole("banner").getByRole("link", { name: "System health", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "System health", exact: true }).waitFor();
  await page.getByText(`Praxis ${version} · preview`, { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Last Jira sync", exact: true }).waitFor();
  assert.equal(await page.locator(".checks section").count(), 10);
  const hostRow = page.getByRole("region", { name: "Local host", exact: true });
  for (let attempt = 0; attempt < 8 && !await hostRow.getByText("Available", { exact: true }).isVisible(); attempt++) {
    await page.getByRole("button", { name: "Run checks", exact: true }).click();
    await pause(500);
  }
  await hostRow.getByText("Available", { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, "installed-system-health.png") });
  const diagnostic = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("inspect_system_health"));
  assert.equal(diagnostic.version, version);
  assert.equal(diagnostic.channel, "preview");
  const { lastHostFailure } = diagnostic;
  const checks = diagnostic.checks.map(({ id, state, checkedAt, observedAt }) => ({ id, state, checkedAt, observedAt }));
  await writeFile(join(evidence, "native-diagnostics.json"), JSON.stringify({
    version, channel: "preview", checks,
    lastHostFailure: lastHostFailure && {
      unixSeconds: lastHostFailure.unixSeconds, phase: lastHostFailure.phase,
      cause: lastHostFailure.cause.kind === "exitCode" ? { kind: "exitCode", value: lastHostFailure.cause.value } : { kind: lastHostFailure.cause.kind },
    },
  }, null, 2));
  await writeFile(join(evidence, "native-ui.json"), JSON.stringify({
    applicationVersion: version, channel: "preview", webview: metadata.Browser,
    launchSurface: "installed Windows WebView2", setupWasVisible: true, checks: 10, host: "available",
  }, null, 2));
  await page.getByRole("button", { name: "Close window", exact: true }).click();
} finally { await browser.close().catch(() => {}); }
