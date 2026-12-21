import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startupFailures, startupTimeouts } from "@praxis/mcp";
import { gitDirectoryAnchor, isWithin, rejectRedirects } from "../git-layout.js";
import { qualifiedWorkerBrowsers } from "../project-preparation/browser.js";
import { cacheKey } from "../project-preparation/cache.js";
import { inspectProject, PreparationDeadlineExceeded, projectInputsUnchanged, qualifyProject } from "../project-preparation/project.js";
import { preparationEnvironment } from "../project-preparation/tools.js";
import { workerApplicationGitState, workerApplicationSource } from "../worker/worktree-git.js";
import { WorkerBrowserBinaries } from "./browser-binaries.js";
import { ApplicationOwner, installedOwner } from "./helper.js";
import { readOwnedPreview } from "./preview.js";
import type { Receipt, Options } from "./models/worker-application.model.js";

// This precise legacy receipt is emitted before reserving capacity or starting an owner.
export const missingPreparedBrowsers = "The current checkout needs its compatible prepared browser binaries.";

const messages: Record<string, string> = {
  bind_conflict: startupFailures.bind,
  listener_missing: startupFailures.missing,
  listener_outside_job: startupFailures.outside,
  listener_conflict: startupFailures.conflict,
  application_state_unverified: startupFailures.liveness,
  application_start_failed: startupFailures.launch,
  application_stopped: "The declared worker application stopped before verification settled.",
  listener_unverified: startupFailures.ownership,
  listener_changed: startupFailures.changed,
  verification_failed: "The declared verification script failed.",
};

class ReportedFailure extends Error {}

export function applicationBudget(deadline: number, phase: "preview" | "verification"): Options["budget"] {
  return maximum => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new ReportedFailure(phase === "preview"
      ? "The interactive preview reached its startup deadline. Reopen the preview after checking worker capacity."
      : "Post-work verification reached its deadline. Review the retained checkout and retry verification.");
    return Math.min(maximum, remaining);
  };
}

async function ownDirectory(root: string, name: string) {
  const path = join(root, name);
  if (!isWithin(root, path) || path === root) throw new Error("The artifact directory is outside the managed root.");
  await mkdir(path, { mode: 0o700 });
  await rejectRedirects(path);
  if (await realpath(path) !== path) throw new Error("The application artifact directory changed.");
  return path;
}

async function container(root: string, name: string) {
  const path = join(root, name);
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await rejectRedirects(path);
  if (await realpath(path) !== path) throw new Error("The application artifact directory changed.");
  return path;
}

async function candidatePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string" || address.port < 1024) throw new Error("No independent loopback port was available.");
  return address.port;
}

async function httpReady(url: string, path: string, remainingMs: number) {
  try {
    const timeout = Math.min(750, Math.ceil(remainingMs));
    const response = await fetch(url + path, { redirect: "error", signal: AbortSignal.timeout(timeout) });
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

function phaseFailure(reason: string) {
  return new ReportedFailure(Object.hasOwn(messages, reason)
    ? messages[reason] : "The managed application owner could not verify the requested operation.");
}

export async function awaitWorkerReadiness(owner: Pick<ApplicationOwner, "send">, endpoint: string,
    path: string, budget: Options["budget"], progress: (detail: string) => void) {
  // Cold Angular builds compete with other prepared checkouts. Never renew the outer deadline.
  const deadline = performance.now() + budget(60_000);
  let phase: keyof typeof startupTimeouts = "listener";
  progress("Waiting for the worker application's owned listener.");
  while (performance.now() < deadline) {
    const observed = await owner.send({ command: "observe" });
    if (observed.state === "failed" && observed.reason === "application_stopped") {
      throw new ReportedFailure(phase === "listener" ? startupFailures.build : startupFailures.http);
    }
    if (observed.state === "failed") throw phaseFailure(observed.reason);
    if (observed.state === "owned") {
      if (phase === "listener") {
        phase = "http";
        progress("Listener ownership confirmed. Waiting for the HTTP readiness check.");
      }
      const remaining = deadline - performance.now();
      if (remaining > 0 && await httpReady(endpoint, path, remaining) && performance.now() < deadline) return;
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(100, remaining));
  }
  // The parent can expire while a listener or HTTP probe is in flight.
  budget(60_000);
  throw new ReportedFailure(startupTimeouts[phase]);
}

export async function awaitWorkerVerification(owner: Pick<ApplicationOwner, "send">, budget: Options["budget"],
    progress: () => void) {
  const deadline = performance.now() + budget(60_000);
  const checkDeadline = () => {
    if (performance.now() >= deadline) {
      budget(60_000);
      throw new ReportedFailure("The declared verification script ran out of time.");
    }
  };
  checkDeadline();
  const launched = await owner.send({ command: "verify" });
  if (launched.state === "failed") throw phaseFailure(launched.reason);
  checkDeadline();
  if (launched.state !== "verifying") throw new Error("The native owner refused verification.");
  progress();
  for (;;) {
    checkDeadline();
    const observed = await owner.send({ command: "observe" });
    if (observed.state === "failed") throw phaseFailure(observed.reason);
    checkDeadline();
    if (observed.state === "verified") return checkDeadline;
    await delay(Math.min(125, Math.max(0, deadline - performance.now())));
  }
}

export async function settleWorkerApplication(owner: Pick<ApplicationOwner, "close"> | undefined,
    applications: Pick<Options["lifecycle"]["applications"], "closureConfirmed" | "settle">, lease: string,
    reserved: boolean, browserBinaries?: Pick<WorkerBrowserBinaries, "release">) {
  const acknowledged = owner === undefined || await owner.close().catch(() => false);
  const closureConfirmed = reserved ? applications.closureConfirmed(lease, acknowledged) : acknowledged;
  if (closureConfirmed) await browserBinaries?.release().catch(() => {});
  return reserved ? applications.settle(lease, acknowledged) : acknowledged;
}

/** Requalifies the worker's current source. Post-work callers supply their current approved source fingerprint. */
export async function verifyWorkerApplication(options: Options): Promise<Receipt> {
  const { lifecycle, workerId, capacity, stage, authorize, budget, progress } = options;
  const applications = lifecycle.applications;
  let state: Receipt = { stage, status: "unavailable", detail: "" };
  const update = (change: Partial<Receipt>) => { state = { ...state, ...change }; progress(state); };
  const unavailable = (detail: string) => { update({ status: "unavailable", detail }); return state; };
  const first = lifecycle.find(workerId);
  if (!first?.record.staged || !/^worker_[a-f0-9]{64}$/.test(workerId) ||
    !Number.isInteger(capacity) || capacity < 1 || capacity > 4) {
    return unavailable("The worker does not have an exact prepared checkout.");
  }
  const worktree = first.record;
  if (stage === "pre_assignment") {
    try { await workerApplicationGitState(worktree, stage); }
    catch {
      update({ status: "failed", detail: "The approved Git source changed or could not be confirmed after preparation. The checkout was preserved." });
      return state;
    }
  }
  const executable = await installedOwner();
  if (!executable) return unavailable("Native ownership for worker applications is unavailable on this host.");
  const release = stage === "post_work" ? worktree.native : undefined;
  if (stage === "post_work" && (worktree.dispatch !== "settled" || !release?.runId ||
      !["done", "archived"].includes(release.status))) {
    return unavailable("The exact native worker must settle before post-work application verification.");
  }
  const checkout = worktree.path;
  const workspace = worktree.source.workspaceRoot;
  if (isWithin(checkout, executable) || isWithin(workspace, executable) || !isAbsolute(checkout)) {
    return unavailable("The native application owner does not match the installed host.");
  }
  const sourceIdentity = options.sourceIdentity ??
    await workerApplicationSource(worktree, stage).then(({ fingerprint }) => fingerprint).catch(() => undefined);
  if (!sourceIdentity || !/^[a-f0-9]{64}$/.test(sourceIdentity)) {
    return unavailable("The materialized worker source could not be qualified for this verification.");
  }
  state = { ...state, sourceIdentity };
  let project;
  try { project = await qualifyProject(await inspectProject(checkout, workspace)); }
  catch { return unavailable("The current checkout's application prerequisites could not be qualified."); }
  if (!project.application || !project.verify) return unavailable("This project has no complete worker application declaration.");
  const browser = project.browsers.length ? await qualifiedWorkerBrowsers(checkout, project.browsers, project.headlessChromium) : undefined;
  if (project.browsers.length && !browser) return unavailable(missingPreparedBrowsers);
  const inputDigest = cacheKey([sourceIdentity, project.inputs, project.manager, project.version,
    process.versions.node, process.platform, process.arch, browser?.key ?? null, worktree.staged]);
  const exact = async () => {
    const current = lifecycle.find(workerId);
    if (!current?.record.staged || current.record.path !== checkout || current.record.scopeDigest !== worktree.scopeDigest ||
        current.record.staged.rootAnchor !== worktree.staged!.rootAnchor ||
        current.record.staged.gitAnchor !== worktree.staged!.gitAnchor ||
        ["removing", "removed"].includes(current.record.retention) ||
        (release && (current.record.dispatch !== "settled" || current.record.native?.taskId !== release.taskId ||
          current.record.native?.runId !== release.runId || current.record.native?.status !== release.status)) ||
        (await workerApplicationSource(current.record, stage)).fingerprint !== sourceIdentity ||
        !await projectInputsUnchanged(project)) {
      throw new ReportedFailure("The exact approved worker source changed during application verification.");
    }
    await authorize();
    return current;
  };
  const begun = performance.now();
  const lease = randomUUID();
  let reserved = false;
  let owner: ApplicationOwner | undefined;
  let browserBinaries: WorkerBrowserBinaries | undefined;
  let receiptPath: string | undefined;
  let evidenceAnchor: string | null = null;
  let authorizationError: unknown;
  const recheck = async () => {
    try { return await exact(); }
    catch (error) { authorizationError = error; throw error; }
  };
  try {
    const expires = performance.now() + budget(55_000);
    update({ status: "waiting_capacity", inputDigest, detail: "Waiting for an application and verification slot." });
    for (;;) {
      const current = await recheck();
      budget(55_000);
      reserved = applications.reserve({ id: lease, workerId, revision: current.revision, sourceIdentity, inputDigest }, capacity);
      if (reserved) break;
      if (performance.now() >= expires) throw new ReportedFailure("Application verification capacity stayed full.");
      await delay(200);
    }
    const root = join(workspace, "praxis", "artifacts");
    await rejectRedirects(root);
    // A second long worker identifier here exhausts the path budget of native npm and browsers.
    const host = await container(root, "worker-app");
    const artifacts = await ownDirectory(host, lease);
    evidenceAnchor = await gitDirectoryAnchor(artifacts);
    if (!evidenceAnchor) throw new Error("The application evidence location could not be qualified.");
    const [data, build, profile, downloads, traces, reports, temporary] = await Promise.all(
      ["app-data", "build", "browser-profile", "downloads", "traces", "reports", "temp"].map((name) => ownDirectory(artifacts, name)));
    receiptPath = join(artifacts, "verification.json");
    const privateRoot = join(workspace, "praxis", "state");
    await rejectRedirects(privateRoot);
    const control = await ownDirectory(await container(privateRoot, "worker-application"), lease);
    const closureAnchor = await gitDirectoryAnchor(control);
    if (!closureAnchor) throw new Error("The application closure receipt location could not be qualified.");
    const closure = { path: join(control, "closed.json"), nonce: randomUUID(), anchor: closureAnchor };
    await Promise.all(["user.npmrc", "global.npmrc"].map((name) => writeFile(join(temporary, name), "", { flag: "wx" })));
    const artifactDirectory = ["worker-app", lease].join("/");
    update({ status: "starting", artifactDirectory, detail: "Starting the declared worker application." });
    let port: number | undefined;
    for (let attempt = 0; attempt < 5 && port === undefined; attempt++) {
      const candidate = await candidatePort();
      if (applications.claimPort(lease, candidate)) port = candidate;
    }
    if (port === undefined) throw new ReportedFailure("No independent worker application port was available.");
    if (browser) {
      const current = await qualifiedWorkerBrowsers(checkout, project.browsers, project.headlessChromium);
      if (current?.key !== browser.key || current.path !== browser.path) {
        throw new ReportedFailure("The worker's qualified browser binaries changed.");
      }
      browserBinaries = new WorkerBrowserBinaries(browser.path, join(artifacts, "bin"));
      await browserBinaries.prepare();
      await browserBinaries.check();
    }
    await recheck();
    budget(60_000);
    const env = preparationEnvironment(checkout, workspace, temporary);
    owner = new ApplicationOwner(executable, checkout, {
      ...env, HOST: "127.0.0.1", PORT: String(port),
      PRAXIS_APP_DATA_DIR: data, PRAXIS_APP_BUILD_DIR: build, PRAXIS_BROWSER_PROFILE: profile,
      PRAXIS_VERIFICATION_ARTIFACTS: artifacts, PRAXIS_BROWSER_DOWNLOADS: downloads,
      PRAXIS_BROWSER_TRACES: traces, PRAXIS_BROWSER_REPORTS: reports,
      ...(browserBinaries ? { PLAYWRIGHT_BROWSERS_PATH: browserBinaries.path } : {}),
    });
    const pid = owner.pid;
    if (!pid || (await owner.send({ command: "register", closure: { path: closure.path, nonce: closure.nonce } })).state !== "registered" ||
        !applications.bind(lease, pid, closure)) {
      throw new Error("The native owner could not be bound to its durable lease.");
    }
    budget(60_000);
    const start = await owner.send({ command: "start", execution: {
      checkout, node: process.execPath, manager: project.tool, startScript: project.application.start, verifyScript: project.verify, port,
    } });
    if (start.state === "failed") throw phaseFailure(start.reason);
    if (start.state !== "started") throw new Error("The native owner did not acknowledge application startup.");
    const endpoint = `http://127.0.0.1:${port}`;
    await awaitWorkerReadiness(owner, endpoint, project.application.readyPath, budget, detail => update({ detail }));
    await recheck();
    await browserBinaries?.check();
    const currentOwner = owner;
    const requireLease = () => {
      if (!applications.owns(lease, workerId, pid)) throw new ReportedFailure("The application verification lease was replaced.");
    };
    const confirmOwner = async (expected: "owned" | "verified") => {
      requireLease();
      const observed = await currentOwner.send({ command: "observe" });
      if (observed.state === "failed") throw phaseFailure(observed.reason);
      if (observed.state !== expected) throw new ReportedFailure(expected === "owned"
        ? "The interactive preview lost its application owner."
        : "The completed result no longer matches the exact owned application.");
      requireLease();
    };
    requireLease();
    if (options.preview) {
      budget(60_000);
      const { signal, ready } = options.preview;
      if (!signal.aborted) {
        await confirmOwner("owned");
        budget(60_000);
        if (!signal.aborted) ready(endpoint);
      }
      while (!signal.aborted) {
        await delay(2_000, undefined, { signal }).catch(() => undefined);
        if (signal.aborted) break;
        await recheck();
        await confirmOwner("owned");
      }
    } else {
      const checkDeadline = await awaitWorkerVerification(owner, budget, () =>
        update({ status: "verifying", endpoint, detail: "Verifying the exact worker application at its owned endpoint." }));
      await recheck();
      await browserBinaries?.check();
      checkDeadline();
      await confirmOwner("verified");
      checkDeadline();
    }
    state = { ...state, status: "passed", detail: options.preview ? "The interactive preview closed." : stage === "pre_assignment"
      ? "Application readiness passed on the prepared source." : "Verification passed on the current worker source." };
  } catch (error) {
    update({ status: authorizationError ? "interrupted" : "failed",
      detail: error instanceof ReportedFailure || error instanceof PreparationDeadlineExceeded
        ? error.message : "The owned application could not be verified." });
  } finally {
    const closed = await settleWorkerApplication(owner, applications, lease, reserved, browserBinaries);
    if (!closed) update({ status: "interrupted", detail: "The native application owner could not be reaped. Its resources remain reserved." });
    if (closed && !options.preview && stage === "post_work" && state.status === "passed" && state.artifactDirectory && evidenceAnchor) {
      const preview = await readOwnedPreview(join(workspace, "praxis", "artifacts"), state.artifactDirectory, evidenceAnchor);
      if (preview) update({ verifiedPreview: { anchor: evidenceAnchor, sha256: preview.sha256 } });
    }
    update({ cleanup: closed ? "closed" : "unverified", durationMs: Math.round(performance.now() - begun) });
    if (receiptPath) {
      const path = receiptPath;
      const directory = join(path, "..");
      await rejectRedirects(directory).then(async () => {
        if (evidenceAnchor && await gitDirectoryAnchor(directory) === evidenceAnchor && !(await lstat(directory)).isSymbolicLink()) {
          await writeFile(path, JSON.stringify(state) + "\n", { flag: "wx" });
        }
      }).catch(() => {});
    }
  }
  if (authorizationError && !(authorizationError instanceof ReportedFailure)) throw authorizationError;
  return state;
}
