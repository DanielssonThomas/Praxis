import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function desktopBrowserSelector(value) {
  return typeof value === 'string' && value.length <= 256 &&
    /^apps\/desktop\/src\/(?:app|libs)\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.browser\.mjs$/.test(value);
}

function focusedProfile(profile) {
  return profile?.headlessChromium === true && Array.isArray(profile.browsers) &&
    profile.browsers.length === 1 && profile.browsers[0] === 'chromium';
}

// Invoke only through the prepared-worktree runner, after it materializes approved source.
export async function runBrowser({ source, build, run, npm, childEnv, receipt, selector, directory, guard }) {
  receipt.mode = 'browser';
  receipt.selector = selector;
  function fail(cause, repair) {
    Object.assign(receipt, { cause, repair });
    throw new Error(`${cause}: ${repair}`);
  }

  const profileUnavailable = () =>
    fail('browser-profile-unavailable', 'Use the approved project declaration for headless Chromium.');
  const manifest = JSON.parse(readFileSync(join(build, 'package.json'), 'utf8'));
  if (!focusedProfile(manifest.praxisPreparation)) profileUnavailable();

  const cache = join(source, '.praxis-playwright');
  try { directory(cache); }
  catch { fail('browser-cache-unavailable', 'Prepare the approved Chromium cache for this worktree.'); }

  const selected = join(build, selector);
  let selectedFile;
  try { selectedFile = lstatSync(selected).isFile(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!selectedFile) fail('browser-test-unavailable', 'Select a desktop browser test from the approved snapshot.');

  function step(id, args, environment) {
    guard();
    const log = `browser-${id}.log`;
    const fd = openSync(join(run, log), 'wx');
    let result;
    try {
      result = spawnSync(process.execPath, args, { cwd: build, env: environment, stdio: ['ignore', fd, fd],
        windowsHide: true, timeout: 600_000 });
    } finally { closeSync(fd); }
    receipt.checks.push({ id, exitCode: result.status, log });
    if (result.status !== 0) fail(`browser-${id}-failed`, `Review ${log} before retrying this isolated check.`);
  }

  const env = { ...childEnv, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' };
  step('install', [npm, 'ci'], env);
  step('build', [npm, 'run', 'build'], env);

  const builtShell = join(build, 'packages/shell/dist');
  const load = path => import(pathToFileURL(join(builtShell, path)).href);
  const { qualifiedWorkerBrowsers } = await load('project-preparation/browser.js');
  const { inspectProject } = await load('project-preparation/project.js');
  const { WorkerBrowserBinaries } = await load('worker-application/browser-binaries.js');
  const project = await inspectProject(build, run).catch(profileUnavailable);
  const profile = project.parsed.praxisPreparation;
  if (!focusedProfile(profile)) profileUnavailable();
  const prepared = await qualifiedWorkerBrowsers(build, profile.browsers, profile.headlessChromium, cache);
  if (!prepared) fail('browser-cache-incompatible', 'Prepare Chromium for the snapshot’s exact Playwright release.');
  const binaries = new WorkerBrowserBinaries(prepared.path, join(run, 'bin'), true);
  const artifacts = join(run, 'browser-artifacts');
  try {
    guard();
    try { await binaries.prepare(); await binaries.check(); }
    catch { fail('browser-cache-unavailable', 'The qualified Chromium files could not be staged independently.'); }

    mkdirSync(artifacts);
    const browserEnv = { ...env, PLAYWRIGHT_BROWSERS_PATH: binaries.path, PLAYWRIGHT_SKIP_BROWSER_GC: '1',
      PRAXIS_UI_EVIDENCE_DIR: artifacts, PRAXIS_TEST_REVISION: receipt.revision };
    let version;
    try {
      version = execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { chromium } from 'playwright';
        const browser = await chromium.launch({ headless: true });
        try { process.stdout.write(browser.version()); }
        finally { await browser.close(); }
      `], { cwd: build, env: browserEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
      assert.match(version, /^\d+\.\d+\.\d+\.\d+$/);
    } catch { fail('browser-launch-unavailable', 'The qualified Chromium could not launch on this Windows host.'); }
    const playwright = JSON.parse(readFileSync(join(build, 'node_modules/playwright/package.json'), 'utf8')).version;
    receipt.browser = { engine: 'chromium', version, playwright, cacheKey: prepared.key, artifacts: 'browser-artifacts' };
    step('test', ['--test', '--test-concurrency=1', selected], browserEnv);
    await binaries.check();
  } finally { await binaries.release(); }
}
