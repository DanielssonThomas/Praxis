import { cp, lstat, open, realpath, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { gitDirectoryAnchor, isWithin, readGitMetadata, rejectRedirects } from "../git-layout.js";
import { cacheKey, removeManagedRegistration, validateCacheTree, withDownloadStore } from "./cache.js";
import { runTool, runtimeLibc } from "./tools.js";

export const workerBrowserDirectory = ".praxis-playwright";
export const browserReceipt = "praxis-browser-compatibility.json";
const launch = `
const [modulePath, ...browsers] = process.argv.slice(1);
const playwright = require(modulePath);
(async () => {
  for (const browser of browsers) {
    const instance = await playwright[browser].launch({ headless: true });
    await instance.close();
  }
})().catch(() => { process.exitCode = 1; });`;

async function browserPlan(checkout: string, browsers: string[], headlessChromium: boolean) {
  let cli: string, version: string, manifest: string;
  try {
    const project = createRequire(join(checkout, "package.json"));
    let installed: string;
    try { installed = project.resolve("playwright-core/package.json"); }
    catch {
      let publisher;
      try { publisher = project.resolve("playwright/package.json"); }
      catch {
        const tests = project.resolve("@playwright/test/package.json");
        publisher = createRequire(tests).resolve("playwright/package.json");
      }
      installed = createRequire(publisher).resolve("playwright-core/package.json");
    }
    cli = await realpath(join(dirname(installed), "cli.js"));
    if (!isWithin(checkout, cli) || !(await lstat(cli)).isFile()) return;
    const packagePath = dirname(cli);
    const data = JSON.parse(await readGitMetadata(join(packagePath, "package.json"), 64_000) ?? "{}");
    if (data.name !== "playwright-core" || !/^\d+\.\d+\.\d+$/.test(data.version)) return;
    version = data.version;
    manifest = await readGitMetadata(join(packagePath, "browsers.json"), 128_000) ?? "";
    if (!manifest) return;
  } catch { return; }
  const included = [...browsers].sort();
  const key = cacheKey(["playwright", 1, version, manifest, process.platform, process.arch, runtimeLibc ?? null, included,
    ...(headlessChromium ? ["headless-chromium"] : [])]);
  return { cli, key, included };
}

export async function qualifiedWorkerBrowsers(checkout: string, browsers: string[], headlessChromium = false,
  path = join(checkout, workerBrowserDirectory)) {
  const plan = await browserPlan(checkout, browsers, headlessChromium);
  if (!plan) return;
  try {
    await rejectRedirects(path);
    if (await realpath(path) !== path ||
        await readGitMetadata(join(path, browserReceipt), 128) !== plan.key) return;
    await validateCacheTree(path);
    return { path, key: plan.key };
  } catch { return; }
}

export async function prepareBrowsers(checkout: string, workspaceCache: string, browsers: string[],
  environment: NodeJS.ProcessEnv, authorize: () => Promise<void>, budget: (maximum?: number) => number, headlessChromium = false) {
  const plan = await browserPlan(checkout, browsers, headlessChromium);
  if (!plan) return false;
  const { cli, key, included } = plan;
  const target = join(checkout, workerBrowserDirectory);
  const installed = await withDownloadStore(workspaceCache, key, async (downloads, _staging, mode) => {
    const privateCopy = process.platform === "win32" && mode === "warm";
    const anchor = privateCopy ? await gitDirectoryAnchor(downloads) : null;
    if (privateCopy && !anchor) return false;
    const env = { ...environment, PLAYWRIGHT_BROWSERS_PATH: downloads, PLAYWRIGHT_SKIP_BROWSER_GC: "1" };
    await authorize();
    if (!(await runTool(cli, ["install", ...(headlessChromium ? ["--only-shell"] : []), ...included], checkout, env, budget())).ok) return false;
    await authorize();
    if (!(await runTool("-e", [launch, join(dirname(cli), "index.js"), ...included], checkout, env, budget(18_000))).ok) return false;
    // Playwright's link receipts contain the location of the local client package.
    if (anchor && await gitDirectoryAnchor(downloads) !== anchor) return false;
    await removeManagedRegistration(downloads, ".links");
    await authorize();
    if (anchor && await gitDirectoryAnchor(downloads) !== anchor) return false;
    await validateCacheTree(downloads, { entries: 0, privateFiles: privateCopy });
    try { await lstat(target); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    // The warm cache already produced an isolated copy. On Windows a directory
    // rename cannot replace an existing target. Cold publication still needs its own tree.
    budget();
    let moved = false;
    if (anchor) {
      await rejectRedirects(downloads);
      if (await realpath(downloads) !== downloads || await gitDirectoryAnchor(downloads) !== anchor) return false;
      try {
        await rename(downloads, target);
        moved = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      }
    }
    if (!moved) await cp(downloads, target, { recursive: true, force: false, errorOnExist: true });
    const identity = await gitDirectoryAnchor(target);
    if (!identity || await realpath(target) !== target || (moved && identity !== anchor)) return false;
    budget();
    return identity;
  }, { publish: Boolean, waitMs: budget(45_000) });
  if (!installed) return false;
  // Publishing a cold cache entry can take the rest of the preparation window.
  // Leave the checkout unqualified until publication and cleanup have finished.
  budget();
  await authorize();
  await rejectRedirects(target);
  if (await realpath(target) !== target || await gitDirectoryAnchor(target) !== installed) return false;
  budget();
  const receipt = await open(join(target, browserReceipt), "wx");
  try {
    await receipt.writeFile(key);
    budget();
  } catch (error) {
    // Invalidate only the file we just created, even if its path has since changed.
    await receipt.truncate(0);
    throw error;
  } finally { await receipt.close(); }
  return true;
}
