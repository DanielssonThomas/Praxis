import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { downloadHermes, findExecutable, findExecutables, hermesVersion, run } from "./desktop-setup-downloads.mjs";
import { readLocalFile, writeLocalFile } from "./desktop-setup-profiles.mjs";
import { hermesEnvironment, isPhysicalPath } from "./hermes-profile-setup.mjs";

const windows = process.platform === "win32";
const portablePaths = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
const windowsHermes = windows && process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "hermes", "bin");
const runtimeRecord = (root) => join(root, "hermes-runtime.json");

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

async function probeHermes(binary, home, portable = false) {
  const { stdout } = await run(binary, ["--version"], {
    env: hermesEnvironment(home), timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024,
  });
  const version = /^Hermes Agent v(\S+)/m.exec(stdout)?.[1];
  // The verified source archive omits Git metadata, which upstream uses for the display version.
  if (portable && version === "unknown") return hermesVersion;
  return reportedHermesVersion(version);
}

function reportedHermesVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:[+-][a-z0-9.-]{1,64})?$/i.test(value) ? value : null;
}

async function installedHermesVersion(binary) {
  const bin = dirname(binary);
  if (basename(bin).toLowerCase() !== "bin") return null;
  try {
    const { displayVersion, baseVersion } = JSON.parse(await readLocalFile(join(dirname(bin), "hermes-agent", "install-stamp.json")));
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

async function managedRuntime(root) {
  try {
    const { binary } = JSON.parse(await readLocalFile(runtimeRecord(root)));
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

export async function inspectHermes(root, state, home) {
  const { bundled, candidates } = await hermesLaunchers(root, state, home);
  if (!candidates.length) return { version: null, ready: false, candidates };

  const temp = await mkdtemp(join(await realpath(tmpdir()), "praxis-hermes-discovery-"));
  let detected;
  try {
    for (const binary of candidates) {
      const portable = binary === bundled || (state?.portableHermes && binary === state.binary);
      const version = await probeHermes(binary, temp, portable).catch(() => null);
      if (version === hermesVersion) return { binary, version, ready: true, portable: Boolean(portable), candidates };
      detected ??= version ?? await installedHermesVersion(binary);
    }
    return { version: detected ?? "unknown", ready: false, candidates };
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function prepareHermesRuntime(root) {
  const directory = await mkdtemp(join(root, "hermes-runtime-"));
  try {
    const binary = await downloadHermes(directory);
    if (await probeHermes(binary, join(directory, "probe-home"), true) !== hermesVersion) {
      throw new Error("The downloaded Hermes launcher could not be verified.");
    }
    await writeLocalFile(runtimeRecord(root), JSON.stringify({ binary }) + "\n");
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

async function packageManagerPython(home) {
  try {
    const project = await realpath(join(home, "hermes-agent"));
    // Hermes PM keys each committed environment by the canonical path of its checkout.
    const key = createHash("sha256").update(project).digest("hex").slice(0, 16);
    const install = join(home, "installs", key);
    const { packages } = JSON.parse(await readLocalFile(join(install, "facts.json")));
    const venv = packages?.venv?.environment;
    if (typeof venv === "string" && isAbsolute(venv) && inside(join(install, "environments"), await realpath(venv))) {
      return venvPython(venv);
    }
  } catch { /* Non-PM layouts use the interpreter next to their native launcher. */ }
}

export async function hermesPython(home, launchers) {
  const commands = await Promise.all(launchers.map((binary) => realpath(binary).catch(() => binary)));
  const candidates = [...commands.map((binary) => join(dirname(binary), pythonName)), await packageManagerPython(home),
    ...[".venv", "venv"].map((name) => venvPython(join(home, "hermes-agent", name)))];
  for (const python of new Set(candidates.filter(Boolean))) {
    if (await installed(python)) return python;
  }
}
