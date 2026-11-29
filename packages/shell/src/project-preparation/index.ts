import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OperationalStore } from "@praxis/state";
import type { ProjectPreparationMode } from "@praxis/settings";
import { rejectRedirects } from "../git-layout.js";
import { prepareBrowsers, workerBrowserDirectory } from "./browser.js";
import { cacheKey, withDownloadStore } from "./cache.js";
import { inspectProject, PreparationUnavailable, projectInputsUnchanged, qualifyProject } from "./project.js";
import { preparationEnvironment, runTool } from "./tools.js";

type Worker = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];
type Readiness = NonNullable<Worker["projectReadiness"]>;
type Phase = Readiness["phases"][number];
type Input = { checkout: string; workspace: string; revision: string; mode: ProjectPreparationMode };
type Progress = (result: Readiness) => void;
const elapsed = (start: number) => Math.round(performance.now() - start);

function pnpmEvidence(output: string) {
  const downloads = new Set<string>();
  const reused = new Set<string>();
  let hooks = 0;
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith("{") || line.length > 16_384) continue;
    try {
      const event = JSON.parse(line);
      if (event.name === "pnpm:progress" && typeof event.packageId === "string") {
        if (event.status === "fetched") downloads.add(event.packageId);
        if (event.status === "found_in_store") reused.add(event.packageId);
      }
      if (event.name === "pnpm:lifecycle" && event.exitCode === 0) hooks++;
    } catch { /* Ignore nonstructured tool output. */ }
  }
  return { downloads: downloads.size, reused: reused.size, hooks };
}

async function npmLifecycle(logs: string) {
  try {
    const paths = (await readdir(logs)).filter((name) => name.endsWith("-timing.json"));
    if (paths.length !== 1) return;
    const path = join(logs, paths[0]);
    if ((await lstat(path)).size > 256_000) return;
    const data = JSON.parse(await readFile(path, "utf8"));
    if (!data.timers || typeof data.timers !== "object") return;
    const entries = Object.entries(data.timers).filter(([name, milliseconds]) =>
      /^build:run:(?:preinstall|install|postinstall):.+/.test(name) && typeof milliseconds === "number");
    return entries.length || undefined;
  } catch { return; }
}

export async function prepareProject(input: Input, authorize: () => Promise<void>, progress: Progress): Promise<Readiness> {
  const { checkout, workspace, revision, mode } = input;
  const deadline = performance.now() + 220_000;
  const budget = (cap: number) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("The project preparation reached its deadline.");
    return Math.min(remaining, cap);
  };
  let state: Readiness = { mode, status: "preparing", detail: "Checking the approved project.", phases: [] };
  const update = (change: Partial<Readiness>) => { state = { ...state, ...change }; progress(state); };
  const phase = (id: Phase["id"], status: Phase["status"], detail: string, durationMs?: number) =>
    update({ phases: [...state.phases.filter((entry) => entry.id !== id), { id, status, detail, durationMs }] });
  const deferred = mode !== "compatible_downloads";
  let inspected;
  try { inspected = await inspectProject(checkout, workspace); }
  catch (error) {
    update({ status: deferred ? "deferred" : "unavailable",
      detail: error instanceof PreparationUnavailable ? error.message : "The project inputs could not be inspected." });
    return state;
  }
  if (deferred) {
    update({ manager: inspected.manager, status: "deferred", detail: mode === "evaluate_migration"
      ? "Migration evaluation is separate. The declared manager and lockfile were preserved."
      : "Project preparation is on demand. The declared manager can be run inside this checkout." });
    return state;
  }
  let project;
  try { project = await qualifyProject(inspected); }
  catch (error) {
    update({ manager: inspected.manager, status: "unavailable",
      detail: error instanceof PreparationUnavailable ? error.message : "The project toolchain could not be qualified." });
    return state;
  }
  const { manager, version, tool } = project;
  const workspaceCache = join(workspace, "praxis", "cache");
  const diagnostic = process.platform === "linux"
    ? process.report.getReport() as { header: { glibcVersionRuntime?: string } } : undefined;
  const libc = diagnostic?.header.glibcVersionRuntime ?? null;
  const key = cacheKey(["dependencies", 1, revision, manager, version, process.versions.node,
    process.versions.modules, process.platform, process.arch, libc, project.inputs]);
  update({ manager, managerVersion: version });
  let scratch: string | undefined;
  let authorized = true;
  const check = async () => {
    if (!await projectInputsUnchanged(project)) throw new Error("The declared project inputs changed before preparation.");
    try { await authorize(); }
    catch (error) { authorized = false; throw error; }
  };
  try {
    await rejectRedirects(workspaceCache);
    if (await realpath(workspaceCache) !== workspaceCache) throw new Error("The workspace cache changed.");
    scratch = await mkdtemp(join(workspaceCache, "prepare-env-"));
    await Promise.all(["user.npmrc", "global.npmrc"].map((file) => writeFile(join(scratch!, file), "", { flag: "wx" })));
    const env = preparationEnvironment(checkout, workspace, scratch);
    const npmLogs = join(scratch, "npm-logs");
    await mkdir(npmLogs);
    phase("downloads", "running", "Checking for a complete compatible download cache.");
    const installed = await withDownloadStore(workspaceCache, key, async (downloads, _run, cache) => {
      update({ cache });
      await check();
      phase("install", "running", "Running the declared manager in this worker checkout.");
      const start = performance.now();
      const args = manager === "npm" ? ["ci", "--timing"] : ["install", "--frozen-lockfile", "--reporter=ndjson", "--store-dir", downloads];
      const result = await runTool(tool, args, checkout, {
        ...env, NPM_CONFIG_CACHE: manager === "npm" ? downloads : join(scratch!, "npm"),
        NPM_CONFIG_LOGS_DIR: npmLogs,
      }, budget(95_000));
      const intact = result.ok && await projectInputsUnchanged(project).catch(() => false);
      phase("install", intact ? "completed" : "failed", intact ? "Installed into this worker checkout."
        : !result.ok ? "The declared manager failed. The checkout was preserved."
        : "The installation changed a declared dependency input. The checkout was preserved.", elapsed(start));
      if (!intact) return false;
      if (manager === "pnpm") {
        const versionStore = join(downloads, "v11");
        await rejectRedirects(versionStore);
        // pnpm records links back to each installing checkout. Only download content and its index are shared.
        await rm(join(versionStore, "projects"), { recursive: true, force: true });
      }
      const observed = manager === "pnpm" ? pnpmEvidence(result.stdout) : undefined;
      const hooks = observed?.hooks ?? await npmLifecycle(npmLogs);
      phase("lifecycle", hooks ? "completed" : "unavailable", hooks
        ? `The manager reported ${hooks} successful lifecycle operations during installation.`
        : "The manager ran its normal lifecycle. Separate native and generated timings are unavailable.");
      phase("downloads", "completed", observed
        ? `Package reports show ${observed.downloads} fetched and ${observed.reused} reused.`
        : "The manager used the compatible download store. Separate transfer measurements are unavailable.");
      return true;
    }, { publish: (result) => result, waitMs: budget(95_000) });
    if (!installed) {
      phase("downloads", "failed", "The failed installation did not publish a cache entry.");
      update({ status: "failed", detail: "The declared project installation failed." });
      return state;
    }
    let readyBrowser = false;
    if (project.browsers.length) {
      const start = performance.now();
      phase("browser", "running", "Checking the declared Playwright browser binaries.");
      readyBrowser = await prepareBrowsers(checkout, workspaceCache, project.browsers, env, check, budget);
      phase("browser", readyBrowser ? "completed" : "failed", readyBrowser
        ? "The declared Playwright browsers launched successfully."
        : "The project's Playwright version or browser prerequisites could not be verified.", elapsed(start));
    } else phase("browser", "skipped", "The project has no explicit Playwright preparation declaration.");
    let verified = true;
    if (project.verify && (!project.browsers.length || readyBrowser)) {
      await check();
      const start = performance.now();
      phase("verification", "running", "Running the project's declared verification script.");
      const verificationEnv = readyBrowser ? { ...env, PLAYWRIGHT_BROWSERS_PATH: join(checkout, workerBrowserDirectory) } : env;
      verified = (await runTool(tool, ["run", project.verify], checkout, verificationEnv, budget(45_000))).ok;
      phase("verification", verified ? "completed" : "failed", verified
        ? "The declared application verification passed." : "The declared application verification failed.", elapsed(start));
    } else phase("verification", "skipped", "No verification script ran for this project.");
    const completed = verified && (!project.browsers.length || readyBrowser);
    update({ status: completed ? "prepared" : "failed", detail: completed
      ? "Project preparation completed in this worker checkout." : "Project prerequisites or verification failed." });
    return state;
  } catch (error) {
    if (!authorized) throw error;
    const running = state.phases.find((entry) => entry.status === "running");
    if (running) phase(running.id, "failed", "This preparation phase could not complete safely.");
    update({ status: "failed", detail: "The workspace cache or a preparation operation was unavailable." });
    return state;
  } finally {
    if (scratch) {
      const path = scratch;
      await rejectRedirects(path).then(() => rm(path, { recursive: true, force: true, maxRetries: 2 })).catch(() => {});
    }
  }
}
