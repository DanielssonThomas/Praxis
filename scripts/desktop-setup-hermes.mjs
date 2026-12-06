import { createHash } from "node:crypto";
import { lstat, mkdtemp, opendir, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  downloadHermes, findExecutable, findExecutables, minimumHermesVersion, portableHermesVersion, run,
  reviewedHermesWorkerLauncher, supportsReviewedHermesWorker, verifyReviewedHermesWorker, verifyRetainedWorkerOwner,
} from "./desktop-setup-downloads.mjs";
import {
  approveWorkerRuntimeDestination, externalRuntimeStageRecord, readExternalRuntimeStage, reviewedRuntimeArchives,
} from "./desktop-setup-runtime-destination.mjs";
import { readLocalFile, writeLocalFile } from "./desktop-setup-profiles.mjs";
import { hermesEnvironment, isPhysicalPath } from "./hermes-profile-setup.mjs";

const windows = process.platform === "win32";
const portablePaths = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
const windowsHermes = windows && process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "hermes", "bin");
const runtimeRecord = (root) => join(root, "hermes-runtime.json");
const workerRuntimeRecord = (root) => join(root, "hermes-worker-runtime.json");
const pendingWorkerRuntime = (root) => join(root, "hermes-worker-runtime-pending.json");
const maxSetupEntriesForArchiveLookup = 512;
const maxHistoricalArchiveReceipts = 16;
const minimumVersionParts = minimumHermesVersion.split(".").map(Number);

export async function systemNode() {
  const executable = await findExecutable("node", portablePaths);
  if (!executable || await realpath(executable) === await realpath(process.execPath)) return null;
  try {
    const { stdout } = await run(executable, ["--version"], {
      env: hermesEnvironment(tmpdir()), timeout: 4_000, windowsHide: true, maxBuffer: 8192,
    });
    return /^v(\d+\.\d+\.\d+)\s*$/.exec(stdout)?.[1] ?? null;
  } catch { return null; }
}

async function probeHermes(binary, home, { portable = false, installRoot } = {}) {
  const env = hermesEnvironment(home);
  if (installRoot) env.HERMES_INSTALL_ROOT = installRoot;
  const { stdout } = await run(binary, ["--version"], {
    env, timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024,
  });
  const version = /^Hermes Agent v(\S+)/m.exec(stdout)?.[1];
  // Portable installs keep the pinned source revision in their path and have no upstream version stamp.
  if (portable && version === "unknown") return portableHermesVersion(binary);
  return reportedHermesVersion(version);
}

function reportedHermesVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]{1,64})?(?:\+[a-z0-9.-]{1,64})?$/i.test(value) ? value : null;
}

function belowMinimum(version) {
  const [release] = version.split("+", 1);
  const [core, prerelease] = release.split("-", 2);
  const parts = core.split(".").map(Number);
  for (const [index, minimum] of minimumVersionParts.entries()) {
    if (parts[index] !== minimum) return parts[index] < minimum;
  }
  return prerelease !== undefined;
}

function launcherHome(binary) {
  const bin = dirname(binary);
  if (basename(bin).toLowerCase() === "bin") return dirname(bin);
}

async function installedHermesVersion(binary) {
  const home = launcherHome(binary);
  if (!home) return null;
  try {
    const { displayVersion, baseVersion } = JSON.parse(await readLocalFile(join(home, "hermes-agent", "install-stamp.json")));
    return reportedHermesVersion(displayVersion) ?? reportedHermesVersion(baseVersion);
  } catch { return null; }
}

function inside(parent, target) {
  const fromParent = relative(parent, target);
  return Boolean(fromParent) && !isAbsolute(fromParent) && fromParent !== ".." && !fromParent.startsWith(`..${sep}`);
}

async function installed(launcher) {
  return isAbsolute(launcher ?? "") && (await stat(launcher).catch(() => undefined))?.isFile();
}

async function managedRuntime(root, record = runtimeRecord) {
  try {
    const { binary, schemaVersion } = JSON.parse(await readLocalFile(record(root)));
    if (schemaVersion === 2) return;
    if (await installed(binary) && inside(root, binary) && await isPhysicalPath(binary)) return binary;
  } catch { /* The approved setup action can prepare a fresh runtime. */ }
}

export async function hermesLaunchers(root, state, home) {
  const dirs = [...portablePaths, home && join(home, "bin"), windowsHermes].filter(Boolean);
  const launchers = await findExecutables("hermes", dirs);
  const bundled = await managedRuntime(root);
  const configured = [...new Set([state?.binary, bundled, process.env.PRAXIS_HERMES_BIN, ...launchers])];
  const candidates = (await Promise.all(configured.map(async (binary) => await installed(binary) ? binary : null))).filter(Boolean);
  return { bundled, candidates };
}

async function withProbeHome(verify) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), "praxis-hermes-discovery-"));
  try {
    return await verify(temp);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function windowsPackageManagerExecutable(launcher) {
  if (!windows) return;
  const installation = await launcherInstallation(launcher);
  if (!installation) return;
  const { project, venv } = installation;
  const binary = join(venv, "Scripts", "hermes.exe");
  if (await installed(binary) && await isPhysicalPath(binary).catch(() => false)) return { project, binary };
}

async function probeWindowsPackageManager(launcher, probeHome) {
  const executable = await windowsPackageManagerExecutable(launcher);
  if (!executable) return;
  const { binary, project } = executable;
  // The PATH shim looks for PM dependencies under HERMES_HOME. Run the committed environment
  // directly and read its release stamp from the owning checkout while keeping the profile isolated.
  const version = await probeHermes(binary, probeHome, { installRoot: project }).catch(() => null);
  if (version) return { binary, version };
}

export async function resolveHermesExecutable(launcher) {
  return (await windowsPackageManagerExecutable(launcher))?.binary ?? launcher;
}

export async function hermesPackageReleaseRoot(launcher, binary) {
  const installation = await windowsPackageManagerExecutable(launcher);
  return installation?.binary === binary ? installation.project : undefined;
}

export async function inspectHermes(root, state, home) {
  const { bundled, candidates } = await hermesLaunchers(root, state, home);
  if (!candidates.length) return { version: null, ready: false, updateRequired: false, candidates };

  return withProbeHome(async (temp) => {
    let detected;
    for (const launcher of candidates) {
      const portable = launcher === bundled || (state?.portableHermes && launcher === state.binary);
      const selected = portable ? undefined : await probeWindowsPackageManager(launcher, temp);
      const binary = selected?.binary ?? launcher;
      const version = selected?.version ?? await probeHermes(launcher, temp, { portable }).catch(() => null);
      if (version && !belowMinimum(version)) {
        return { launcher, binary, version, ready: true, updateRequired: false, portable: Boolean(portable), candidates };
      }
      detected ??= version ?? await installedHermesVersion(launcher);
    }
    return { version: detected ?? "unknown", ready: false, updateRequired: Boolean(detected && belowMinimum(detected)), candidates };
  });
}

export async function prepareHermesRuntime(root, progress = () => {}) {
  return prepareRuntime(root, runtimeRecord, false, progress);
}

export async function inspectHermesWorkerRuntime(root, current, state) {
  if (!supportsReviewedHermesWorker) return null;
  if (current?.ready && await withProbeHome((temp) => verifyReviewedHermesWorker(current.binary, temp))) return { status: "active" };
  const staged = await stagedHermesWorkerOwner(root, state);
  if (staged) {
    const directory = staged.externalStage?.destination.directory;
    return { status: "staged", ...(directory && { directory }) };
  }
  const retained = await readExternalStage(root, state, workerRuntimeRecord(root));
  if (retained?.binary && await withProbeHome(temp => verifyRetainedWorkerOwner(retained.binary, temp))) {
    const current = await readExternalStage(root, state, workerRuntimeRecord(root));
    if (JSON.stringify(current) === JSON.stringify(retained)) {
      return { status: "retained", directory: retained.destination.directory };
    }
  }
  return { status: "unavailable" };
}

export async function stagedHermesWorkerOwner(root, state) {
  if (!supportsReviewedHermesWorker) return;
  const externalStage = await readExternalStage(root, state, workerRuntimeRecord(root));
  const binary = externalStage?.binary ?? await managedRuntime(root, workerRuntimeRecord);
  if (binary && await withProbeHome((temp) => verifyReviewedHermesWorker(binary, temp))) {
    return { binary, ...(externalStage && { externalStage }) };
  }
}

export async function stagedHermesWorkerRuntime(root, state) {
  return (await stagedHermesWorkerOwner(root, state))?.binary;
}

export async function stageHermesWorkerRuntime(root, progress = () => {}, externalReview) {
  if (!supportsReviewedHermesWorker) throw new Error("The reviewed worker runtime is unavailable on this platform.");
  if (externalReview?.approval) return stageExternalWorkerRuntime(root, externalReview, progress);
  return await stagedHermesWorkerRuntime(root, externalReview?.state) ?? await prepareRuntime(root, workerRuntimeRecord, true, progress);
}

async function readExternalStage(root, state, file) {
  try {
    const record = JSON.parse(await readLocalFile(file));
    if (record?.schemaVersion === 2) {
      const stage = readExternalRuntimeStage(root, state, record);
      if (stage.binary === null || stage.binary === reviewedHermesWorkerLauncher(stage.folder.directory)) return record;
    }
  } catch { /* An absent, changed or inaccessible candidate must be reviewed again. */ }
}

async function retainedArchiveReader(root, state, destination, previous) {
  const receiptName = (record) => "hermes-worker-" + basename(record.folder.directory) + ".json";
  const names = new Set(previous ? [receiptName(previous)] : []);
  const history = [];
  let scanned = 0;
  for await (const entry of await opendir(root)) {
    if (++scanned > maxSetupEntriesForArchiveLookup) {
      history.length = 0;
      break;
    }
    if (entry.isFile() && /^hermes-worker-hermes-runtime-[a-zA-Z0-9]{6}\.json$/.test(entry.name)) history.push(entry.name);
  }
  for (const name of history.sort().slice(0, maxHistoricalArchiveReceipts)) names.add(name);
  const candidates = [];
  for (const name of names) {
    const file = join(root, name);
    const record = await readExternalStage(root, state, file);
    if (!record || record.binary !== null || receiptName(record) !== name ||
        JSON.stringify(record.destination) !== JSON.stringify(destination)) continue;
    const verifyOwner = async () => {
      const current = await readExternalStage(root, state, file);
      if (current?.proof !== record.proof) throw new Error("The retained Setup attempt changed.");
      try { await lstat(reviewedHermesWorkerLauncher(record.folder.directory)); }
      catch (error) { if (error.code === "ENOENT") return; throw error; }
      throw new Error("The retained Setup attempt already has a launcher.");
    };
    candidates.push({ directory: record.folder.directory, verifyOwner });
  }
  return (name) => candidates.map(({ directory, verifyOwner }) => ({ archive: join(directory, name), verifyOwner }));
}

async function stageExternalWorkerRuntime(root, { approval, state }, progress) {
  const { archiveSource, ...destination } = await approveWorkerRuntimeDestination(root, state, approval);
  const offlineArchives = reviewedRuntimeArchives(archiveSource);
  const matches = (entry) => entry && JSON.stringify(entry.destination) === JSON.stringify(destination);
  const complete = await stagedHermesWorkerOwner(root, state);
  if (matches(complete?.externalStage)) return complete.binary;
  const previous = await readExternalStage(root, state, pendingWorkerRuntime(root));
  if (matches(previous)) {
    const binary = reviewedHermesWorkerLauncher(previous.folder.directory);
    if (await withProbeHome((temp) => verifyReviewedHermesWorker(binary, temp))) {
      const recovered = externalRuntimeStageRecord(root, state, destination, previous.folder.directory, binary);
      await publishExternalStage(root, state, recovered);
      return binary;
    }
  }
  const reuse = offlineArchives ? undefined : await retainedArchiveReader(root, state, destination, previous);
  // A new unique directory is the only external path the installer may populate.
  const directory = await mkdtemp(join(destination.directory, "hermes-runtime-"));
  const pending = externalRuntimeStageRecord(root, state, destination, directory);
  await writeLocalFile(join(root, "hermes-worker-" + basename(directory) + ".json"), JSON.stringify(pending) + "\n", { exclusive: true });
  const validate = () => readExternalRuntimeStage(root, state, pending);
  await writeLocalFile(pendingWorkerRuntime(root), JSON.stringify(pending) + "\n", { beforeCommit: validate });
  if ((await readdir(directory)).length) throw new Error("The new runtime folder contains unowned files.");
  const binary = await downloadHermes(directory, progress, validate, reuse, offlineArchives);
  progress("verifyingHermes");
  const record = externalRuntimeStageRecord(root, state, destination, directory, binary);
  await publishExternalStage(root, state, record);
  return binary;
}

async function publishExternalStage(root, state, record) {
  await writeLocalFile(workerRuntimeRecord(root), JSON.stringify(record) + "\n", {
    beforeCommit: () => readExternalRuntimeStage(root, state, record),
  });
}

async function prepareRuntime(root, record, reviewed, progress) {
  const directory = await mkdtemp(join(root, "hermes-runtime-"));
  try {
    const binary = await downloadHermes(directory, progress);
    progress("verifyingHermes");
    if (!reviewed && await probeHermes(binary, join(directory, "probe-home"), { portable: true }) !== minimumHermesVersion) {
      throw new Error("The downloaded Hermes launcher could not be verified.");
    }
    await writeLocalFile(record(root), JSON.stringify({ binary }) + "\n");
    return binary;
  } catch (error) {
    if (inside(root, directory) && await isPhysicalPath(directory).catch(() => false)) {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
    throw error;
  }
}

const pythonName = windows ? "python.exe" : "python";
const venvPython = (venv) => join(venv, windows ? "Scripts" : "bin", pythonName);

async function launcherInstallation(launcher) {
  if (basename(launcher).toLowerCase() !== (windows ? "hermes.exe" : "hermes")) return;
  const owner = launcherHome(launcher);
  if (owner) return packageManagerEnvironment(owner);
}

async function packageManagerEnvironment(home) {
  try {
    const project = await realpath(join(home, "hermes-agent"));
    // Hermes PM keys each committed environment by the canonical path of its checkout.
    const key = createHash("sha256").update(project).digest("hex").slice(0, 16);
    const install = join(home, "installs", key);
    const facts = await readLocalFile(join(install, "facts.json"));
    const { packages } = JSON.parse(facts?.replace(/^\uFEFF/, ""));
    const environment = packages?.venv?.environment;
    if (typeof environment === "string" && isAbsolute(environment)) {
      const venv = await realpath(environment);
      if (inside(join(install, "environments"), venv)) return { project, venv };
    }
  } catch { /* Non-PM layouts use the interpreter next to their native launcher. */ }
}

export async function hermesPython(home, launchers) {
  for (const launcher of new Set(launchers)) {
    const installation = await launcherInstallation(launcher);
    if (installation) {
      const python = venvPython(installation.venv);
      if (await installed(python)) return python;
    }
    const binary = await realpath(launcher).catch(() => launcher);
    const python = join(dirname(binary), pythonName);
    if (await installed(python)) return python;
  }
  const installation = await packageManagerEnvironment(home);
  const candidates = [installation && venvPython(installation.venv),
    ...[".venv", "venv"].map((name) => venvPython(join(home, "hermes-agent", name)))];
  for (const python of candidates.filter(Boolean)) {
    if (await installed(python)) return python;
  }
}
