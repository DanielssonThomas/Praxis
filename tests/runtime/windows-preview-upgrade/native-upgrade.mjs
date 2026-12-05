import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright';

const [action, input, previous, offered, evidence, marker] = process.argv.slice(2);
const origin = 'http://127.0.0.1:49374';
const key = 'praxis-release-upgrade-verification';
if (action === 'launch') {
  const runtimeEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:GITHUB_TOKEN|GH_TOKEN|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|TAURI_SIGNING_PRIVATE_KEY)$/i.test(name)));
  const child = spawn(input, [], {
    cwd: dirname(input), detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...runtimeEnvironment, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=49374' },
  });
  await once(child, 'spawn');
  child.unref();
  console.log(child.pid);
  process.exit(0);
}

let metadata;
for (let attempt = 0; attempt < 48 && !metadata; attempt++) {
  metadata = await fetch(`${origin}/json/version`, { signal: AbortSignal.timeout(600) })
    .then(response => response.ok ? response.json() : undefined).catch(() => undefined);
  if (!metadata) await pause(250);
}
if (!metadata?.Browser) {
  await writeFile(join(evidence, `cdp-${action}-unavailable.json`), JSON.stringify({
    action, endpoint: 'fixture-only Windows WebView2 localhost', connected: false, updateRequested: false,
  }));
  process.exit(42);
}

const browser = await chromium.connectOverCDP(origin);
const receipt = { installedBefore: previous, requested: offered, action, webview: metadata.Browser, progress: [] };
try {
  let page;
  for (let attempt = 0; attempt < 48 && !page; attempt++) {
    page = browser.contexts().flatMap(context => context.pages()).find(item =>
      item.url().startsWith('http://tauri.localhost'));
    if (!page) await pause(250);
  }
  assert.ok(page, 'The fixture CDP endpoint did not expose the native renderer');
  const installed = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:app|version'));
  assert.equal(installed, input);
  if (action === 'read') {
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), marker);
    receipt.storagePreserved = true;
    await page.getByRole('link', { name: 'System health', exact: true }).click();
    await page.getByText(`Praxis ${offered} · preview`, { exact: true }).waitFor();
    await page.getByRole('region', { name: 'Local host', exact: true }).getByText('Available', { exact: true }).waitFor();
    await page.screenshot({ path: join(evidence, 'updated-system-health.png') });
    await page.getByRole('button', { name: 'Close window', exact: true }).click();
  } else {
    assert.equal(action, 'update');
    await page.getByRole('heading', { level: 1, name: 'Setup', exact: true }).waitFor();
    await page.evaluate(({ key, marker }) => localStorage.setItem(key, marker), { key, marker });
    receipt.storageSeeded = true;
    await page.exposeBinding('recordPreviewProgress', (_source, event) => {
      if (event?.version === offered && ['downloading', 'installing'].includes(event.kind)) {
        receipt.progress.push({ stage: event.kind, version: event.version });
      }
    });
    await page.evaluate(() => {
      const internals = window.__TAURI_INTERNALS__;
      const channel = internals.transformCallback(({ message }) => {
        if (message) void window.recordPreviewProgress(message).catch(() => {});
      });
      window.fixtureUpdateOutcome = null;
      void internals.invoke('update_desktop', { progress: `__CHANNEL__:${channel}` }).then(
        () => { window.fixtureUpdateOutcome = 'returned before process exit'; },
        error => { window.fixtureUpdateOutcome = String(error?.message ?? 'refused'); },
      );
    });
    receipt.updateRequested = true;
    for (let attempt = 0; attempt < 300 && browser.isConnected(); attempt++) {
      if (!page.isClosed()) {
        const outcome = await page.evaluate(() => window.fixtureUpdateOutcome).catch(() => undefined);
        if (outcome) throw new Error(outcome);
      }
      await pause(500);
    }
    receipt.oldWindowExited = !browser.isConnected();
    assert.ok(receipt.oldWindowExited, 'The native updater did not close the old window');
    assert.ok(receipt.progress.some(({ stage }) => stage === 'installing'), 'The signed installer stage was not observed');
  }
} finally {
  await writeFile(join(evidence, `native-${action}.json`), JSON.stringify(receipt, null, 2));
  await browser.close().catch(() => {});
}
