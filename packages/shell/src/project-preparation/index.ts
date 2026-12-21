import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { preparationToolTimeout } from "@praxis/mcp";
import { gitDirectoryAnchor, rejectRedirects } from "../git-layout.js";
import { prepareBrowsers } from "./browser.js";
import { cacheKey, removeManagedRegistration, withDownloadStore } from "./cache.js";
import { absentNpmInstall, captureNpmInventory } from "./npm-inventory.js";
import { freshWindowsNpmDirectory, seedNpmDownloads } from "./npm-downloads.js";
import { inspectProject, PreparationDeadlineExceeded, PreparationUnavailable, projectInputsUnchanged, qualifyProject } from "./project.js";
import { preparationEnvironment, PreparationInterrupted, PreparationToolTimeout, runTool, runtimeLibc } from "./tools.js";
import type { Readiness, Phase, Input, Progress } from "./models/project-preparation.model.js";

const elapsed = (start: number) => Math.round(performance.now() - start);

export function stoppedReadiness(readiness: Readiness, status: "failed" | "interrupted", detail: string): Readiness {
  return { ...readiness, status, detail, phases: readiness.phases.map((phase) =>
    phase.status === "running" ? { ...phase, status: "failed", detail } : phase),
  ...(readiness.application && ["waiting_capacity", "starting", "verifying"].includes(readiness.application.status)
    ? { application: { ...readiness.application, status: "interrupted", detail } } : {}) };
}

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
  const budget = (cap = Infinity) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new PreparationDeadlineExceeded();
    return Math.min(remaining, cap);
  };
  let state: Readiness = { mode, status: "preparing", detail: "Checking the approved project.", phases: [] };
  progress(state);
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
  const dependencyKey = (commit: string) => cacheKey(["dependencies", 1, commit, manager, version, process.versions.node,
    process.versions.modules, process.platform, process.arch, runtimeLibc ?? null, project.inputs]);
  const key = dependencyKey(revision);
  const npmLock = project.inputs["npm-shrinkwrap.json"] ?? project.inputs["package-lock.json"];
  update({ manager, managerVersion: version });
  let scratch: string | undefined;
  let scratchAnchor: string | null = null;
  let keepScratch = false;
  let captureInstall = false;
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
    scratchAnchor = await gitDirectoryAnchor(scratch);
    if (!scratchAnchor) throw new Error("The preparation scratch directory identity could not be verified.");
    await Promise.all(["user.npmrc", "global.npmrc"].map((file) => writeFile(join(scratch!, file), "", { flag: "wx" })));
    const env = preparationEnvironment(checkout, workspace, scratch);
    const npmLogs = join(scratch, "npm-logs");
    await mkdir(npmLogs);
    phase("downloads", "running", "Checking for a complete compatible download cache.");
    const installed = await withDownloadStore(workspaceCache, key, async (downloads, _run, cache) => {
      update({ cache });
      await check();
      let seeded = 0;
      if (cache === "cold" && manager === "npm" && npmLock && input.previousNpmRevisions) {
        const keys = input.previousNpmRevisions().map(dependencyKey);
        if (keys.length) {
          seeded = await seedNpmDownloads(workspaceCache, downloads, npmLock, keys, budget());
          await check();
        }
      }
      phase("install", "running", "Running the declared manager in this worker checkout.");
      const start = performance.now();
      const fresh = manager === "npm" && await absentNpmInstall(checkout);
      captureInstall = fresh && Boolean(input.recordNpmInstall);
      if (fresh && process.platform === "win32") {
        await freshWindowsNpmDirectory(checkout, budget());
        await check();
      }
      const args = manager === "npm" ? ["ci", "--timing"] : ["install", "--frozen-lockfile", "--reporter=ndjson", "--store-dir", downloads];
      const result = await runTool(tool, args, checkout, {
        ...env, NPM_CONFIG_CACHE: manager === "npm" ? downloads : join(scratch!, "npm"),
        NPM_CONFIG_LOGS_DIR: npmLogs,
      }, budget());
      const intact = result.ok && await projectInputsUnchanged(project).catch(() => false);
      phase("install", intact ? "completed" : "failed", intact ? "Installed into this worker checkout."
        : !result.ok ? "The declared manager failed. The checkout was preserved."
        : "The installation changed a declared dependency input. The checkout was preserved.", elapsed(start));
      if (!intact) return false;
      budget();
      if (manager === "pnpm") {
        // pnpm records links back to each installing checkout. Only download content and its index are shared.
        await removeManagedRegistration(join(downloads, "v11"), "projects");
      }
      const observed = manager === "pnpm" ? pnpmEvidence(result.stdout) : undefined;
      const hooks = observed?.hooks ?? await npmLifecycle(npmLogs);
      phase("lifecycle", hooks ? "completed" : "unavailable", hooks
        ? `The manager reported ${hooks} successful lifecycle operations during installation.`
        : "The manager ran its normal lifecycle. Separate native and generated timings are unavailable.");
      phase("downloads", "completed", observed
        ? `Package reports show ${observed.downloads} fetched and ${observed.reused} reused.`
        : seeded ? `Copied ${seeded} verified npm archive(s) into the private store. Separate transfer measurements are unavailable.`
        : "The manager used the compatible download store. Separate transfer measurements are unavailable.");
      budget();
      return true;
    }, { publish: (result) => result, waitMs: budget(95_000) });
    if (!installed) {
      phase("downloads", "failed", "The failed installation did not publish a cache entry.");
      update({ status: "failed", detail: "The installation failed. Start a newly authorized worker session to prepare a fresh checkout." });
      return state;
    }
    if (captureInstall) {
      const inventory = npmLock && await captureNpmInventory(checkout, JSON.parse(npmLock), budget(15_000)).catch(() => undefined);
      if (inventory) {
        await check();
        input.recordNpmInstall?.(inventory);
      }
    }
    let readyBrowser = false;
    if (project.browsers.length) {
      const start = performance.now();
      phase("browser", "running", "Checking the declared Playwright browser binaries.");
      readyBrowser = await prepareBrowsers(checkout, workspaceCache, project.browsers, env, check, budget, project.headlessChromium);
      phase("browser", readyBrowser ? "completed" : "failed", readyBrowser
        ? "The declared Playwright browsers launched successfully."
        : "The project's Playwright version or browser prerequisites could not be verified.", elapsed(start));
    } else phase("browser", "skipped", "The project has no explicit Playwright preparation declaration.");
    const browsersReady = !project.browsers.length || readyBrowser;
    let applicationReady = true;
    if (browsersReady && project.application && input.runApplication) {
      const app = await input.runApplication(check, budget, (receipt) => {
        update({ application: receipt });
        const status = receipt.status === "waiting_capacity" ? "waiting"
          : receipt.status === "starting" || receipt.status === "verifying" ? "running"
          : receipt.status === "passed" ? "completed"
          : receipt.status === "unavailable" ? "unavailable" : "failed";
        phase("verification", status, receipt.detail, receipt.durationMs);
      });
      applicationReady = app.status === "passed" || app.status === "unavailable";
    } else if (project.verify) phase("verification", "waiting",
      "The declared " + project.verify + " script is waiting for the worker's application endpoint.");
    else phase("verification", "skipped", "The project has no declared application verification script.");
    const completed = browsersReady && applicationReady;
    if (completed) budget();
    update({ status: completed ? "prepared" : "failed", detail: completed
      ? "Project preparation completed in this worker checkout."
      : "A declared prerequisite failed. Start a newly authorized worker session for a fresh checkout." });
    return state;
  } catch (error) {
    if (!authorized) throw error;
    keepScratch = error instanceof PreparationInterrupted;
    if (error instanceof PreparationToolTimeout) {
      update(stoppedReadiness(state, "interrupted", preparationToolTimeout));
      return state;
    }
    const diskFull = !keepScratch && ((error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC" ||
      (await statfs(checkout, { bigint: true }).catch(() => undefined))?.bavail === 0n);
    const detail = error instanceof PreparationDeadlineExceeded ? error.message
      : keepScratch ? "Preparation stopped with process ownership unverified. The checkout and temporary files were retained."
      : diskFull ? "Worker preparation ran out of disk space. The checkout was retained. Free space on the workspace volume before retrying."
      : "A cache or preparation operation failed. The checkout was retained.";
    update(stoppedReadiness(state, keepScratch ? "interrupted" : "failed",
      error instanceof PreparationDeadlineExceeded ? detail : detail + " Start a newly authorized worker session for a fresh checkout."));
    return state;
  } finally {
    if (scratch && !keepScratch) {
      const path = scratch;
      await rejectRedirects(path).then(async () => {
        if (scratchAnchor && await gitDirectoryAnchor(path) === scratchAnchor) {
          await rm(path, { recursive: true, force: true, maxRetries: 2 });
        }
      }).catch(() => {});
    }
  }
}
