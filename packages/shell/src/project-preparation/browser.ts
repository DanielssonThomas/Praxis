import { cp, lstat, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { isWithin, readGitMetadata } from "../git-layout.js";
import { cacheKey, removeManagedRegistration, validateCacheTree, withDownloadStore } from "./cache.js";
import { runTool, runtimeLibc } from "./tools.js";

export const workerBrowserDirectory = ".praxis-playwright";
const launch = `
const [modulePath, ...browsers] = process.argv.slice(1);
const playwright = require(modulePath);
(async () => {
  for (const browser of browsers) {
    const instance = await playwright[browser].launch({ headless: true });
    await instance.close();
  }
})().catch(() => { process.exitCode = 1; });`;

export async function prepareBrowsers(checkout: string, workspaceCache: string, browsers: string[],
  environment: NodeJS.ProcessEnv, authorize: () => Promise<void>, budget: (maximum: number) => number) {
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
    if (!isWithin(checkout, cli) || !(await lstat(cli)).isFile()) return false;
    const packagePath = dirname(cli);
    const data = JSON.parse(await readGitMetadata(join(packagePath, "package.json"), 64_000) ?? "{}");
    if (data.name !== "playwright-core" || !/^\d+\.\d+\.\d+$/.test(data.version)) return false;
    version = data.version;
    manifest = await readGitMetadata(join(packagePath, "browsers.json"), 128_000) ?? "";
    if (!manifest) return false;
  } catch { return false; }
  const included = [...browsers].sort();
  const key = cacheKey(["playwright", 1, version, manifest, process.platform, process.arch, runtimeLibc ?? null, included]);
  return withDownloadStore(workspaceCache, key, async (downloads) => {
    const env = { ...environment, PLAYWRIGHT_BROWSERS_PATH: downloads, PLAYWRIGHT_SKIP_BROWSER_GC: "1" };
    await authorize();
    if (!(await runTool(cli, ["install", ...included], checkout, env, budget(85_000))).ok) return false;
    await authorize();
    if (!(await runTool("-e", [launch, join(dirname(cli), "index.js"), ...included], checkout, env, budget(18_000))).ok) return false;
    // Playwright's link receipts contain the location of the local client package.
    await removeManagedRegistration(downloads, ".links");
    await validateCacheTree(downloads);
    await authorize();
    const target = join(checkout, workerBrowserDirectory);
    try { await lstat(target); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await cp(downloads, target, { recursive: true, force: false, errorOnExist: true });
    return true;
  }, { publish: (completed) => completed, waitMs: budget(45_000) });
}
