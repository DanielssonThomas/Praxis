import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { readSettings, saveSettings, settingsPath } from "@praxis/settings";
import { downloadHermes, findExecutable, findExecutables, hermesVersion, run } from "./desktop-setup-downloads.mjs";
import { hermesEnvironment, isPhysicalPath } from "./hermes-profile-setup.mjs";
import {
  bundledPolicy, policyInstalled, providerReady, provisionProfile, readLocalFile,
  workerProfile, writeLocalFile,
} from "./desktop-setup-profiles.mjs";
import {
  detectHermesCodexSignIn, installedAgentTools, selectedSetupProfiles, setupProviderOptions, SetupProviderError,
} from "./desktop-setup-providers.mjs";
import {
  connectionFile, externalWorkspace, managerHome, mcpEndpoint, newConnection, readConnection, workerHome, writeAuthority,
} from "./desktop-setup-runtime.mjs";
import { checkSharedCodexTargets, provisionSharedCodexProfile, sharedCodexProfileReady } from "./desktop-setup-shared-codex.mjs";
import { prepareManagerRoot } from "./install-hermes-manager.mjs";

const windows = process.platform === "win32";
const portablePaths = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
const windowsHermes = windows && process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "hermes", "bin");
const root = process.env.PRAXIS_MANAGED_HOME;
if (!root || !isAbsolute(root)) throw new Error("The local Praxis data folder is unavailable.");

async function systemNode() {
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
  // The verified source archive omits Git metadata, which upstream's version command uses for its display version.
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
    const contents = await readLocalFile(join(dirname(bin), "hermes-agent", "install-stamp.json"));
    if (!contents) return null;
    const { displayVersion, baseVersion } = JSON.parse(contents);
    // The published launcher's sibling checkout can identify the install even when its dependencies cannot load in an isolated home.
    return reportedHermesVersion(displayVersion) ?? reportedHermesVersion(baseVersion);
  } catch { return null; }
}

async function inspectHermes(state) {
  const system = await findExecutables("hermes", [...portablePaths, windowsHermes].filter(Boolean));
  const configured = new Set([state?.binary, process.env.PRAXIS_HERMES_BIN, ...system]);
  const candidates = [];
  for (const binary of configured) {
    if (binary && isAbsolute(binary) && (await stat(binary).catch(() => undefined))?.isFile()) candidates.push(binary);
  }
  if (!candidates.length) return { version: null, ready: false };
  const temp = await mkdtemp(join(await realpath(tmpdir()), "praxis-hermes-discovery-"));
  let detected;
  try {
    for (const binary of candidates) {
      const portable = state?.portableHermes && binary === state.binary;
      const version = await probeHermes(binary, temp, portable).catch(() => null);
      if (version === hermesVersion) return { binary, version, ready: true, portable: Boolean(portable) };
      detected ??= version ?? await installedHermesVersion(binary);
    }
    return { version: detected ?? "unknown", ready: false };
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function inspect(problem = null) {
  const settings = await readSettings(settingsPath());
  const manual = externalWorkspace();
  const state = manual ? undefined : await readConnection(root);
  const codex = manual ? Promise.resolve({ found: false }) : detectHermesCodexSignIn();
  const [hermes, systemNodeVersion, axiomReady, installedTools, providers, hermesCodex] = await Promise.all([
    inspectHermes(state), systemNode(), policyInstalled(bundledPolicy),
    installedAgentTools(), manual ? [] : codex.then(({ sharedHome }) =>
      setupProviderOptions(fetch, !state?.prepared || state.sharedCodexHome === sharedHome ? sharedHome : undefined)), codex,
  ]);
  const installed = Boolean(state?.prepared);
  const managerProfile = state?.managerProfile ?? settings.manager.profile;
  const provider = state?.managerModelReady && state.workerModelReady ? "ready" : "choose";
  return {
    nodeVersion: process.versions.node, systemNodeVersion, hermesVersion: hermes.version, hermesReady: hermes.ready,
    hermesCodexSignIn: hermesCodex.found,
    axiomRequired: settings.policy.axiomEnabled, axiomReady, managerProfile, managerReady: installed,
    workerProfile, workerReady: installed && state.installWorker, localAccessReady: installed,
    provider, installedTools, providers, manual, problem,
  };
}

async function claimSetup(path) {
  async function create() {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(String(process.pid));
      return handle;
    } catch (error) {
      await handle.close();
      await rm(path, { force: true });
      throw error;
    }
  }
  try { return await create(); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const previous = await lstat(path);
    const owner = Number(await readLocalFile(path));
    if (!Number.isSafeInteger(owner) || owner <= 0) throw error;
    try { process.kill(owner, 0); }
    catch (probe) {
      if (probe.code !== "ESRCH") throw error;
      const current = await lstat(path);
      if (previous.ino !== current.ino || previous.mtimeMs !== current.mtimeMs) throw error;
      await rm(path, { force: true });
      return await create();
    }
    throw error;
  }
}

async function apply(selection) {
  if (externalWorkspace()) return inspect("This desktop already uses a manually configured connection.");
  let problem = "Praxis could not prepare the local setup folder.";
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!await isPhysicalPath(root)) throw new Error("The setup directory is redirected.");
    if (!windows) await chmod(root, 0o700);
    const lockPath = join(root, ".setup.lock");
    const lock = await claimSetup(lockPath).catch((error) => {
      if (error.code === "EEXIST") problem = "Setup is already running. Close any other Praxis window and try again.";
      throw error;
    });
    try {
      problem = "Review the Manager profile name and Axiom selection in Advanced setup.";
      const settings = await readSettings(settingsPath());
      const profile = settings.manager.profile;
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile) || ["default", workerProfile].includes(profile) || profile.length > 64 ||
          (settings.policy.axiomEnabled && settings.policy.profiles.length > 0)) throw new Error("Unsupported setup selection.");

      problem = "The packaged Axiom policy is missing. Reinstall the Praxis app and try again.";
      if (settings.policy.axiomEnabled && !await policyInstalled(bundledPolicy)) throw new Error("Missing Axiom policy.");
      let state = await readConnection(root);
      if (state && state.managerProfile !== profile) {
        problem = "Restore the Manager profile name originally prepared for this device before retrying.";
        throw new Error("Managed profile name changed.");
      }
      if (!selection && !(state?.managerModelReady && state.workerModelReady)) {
        throw new SetupProviderError("Choose a model provider for the Manager and Worker.");
      }
      const models = selection ? await selectedSetupProfiles(selection) : undefined;
      const selectedCodexHome = models?.sharedCodexHome;
      if (selection && state?.sharedCodexHome && state.sharedCodexHome !== selectedCodexHome) {
        throw new SetupProviderError("This setup already uses profiles in the linked Hermes home. Restore its saved Codex sign-in to continue.");
      }
      if (selectedCodexHome && state?.prepared && !state.sharedCodexHome) {
        throw new SetupProviderError("Using the existing Hermes sign-in requires preparing new Praxis profiles.");
      }
      const hermes = await inspectHermes(state);
      let binary = hermes.binary;
      let portableHermes = hermes.portable ?? false;
      if (!hermes.ready) {
        problem = "Praxis could not download or prepare Hermes Agent. Check the network connection and try again.";
        const directory = await mkdtemp(join(root, "hermes-runtime-"));
        try {
          binary = await downloadHermes(directory);
          if (await probeHermes(binary, join(directory, "probe-home"), true) !== hermesVersion) {
            throw new Error("The downloaded Hermes launcher could not be verified.");
          }
          portableHermes = true;
        } catch (error) {
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
          throw error;
        }
      }

      problem = "Praxis could not prepare the selected Hermes profiles and their local credentials.";
      if (!state) state = await newConnection(binary, profile, portableHermes);
      state.binary = binary;
      state.portableHermes = portableHermes;
      if (selectedCodexHome) state.sharedCodexHome = selectedCodexHome;
      if (state.sharedCodexHome) {
        const occupied = await checkSharedCodexTargets(state);
        if (occupied) throw new SetupProviderError(`Hermes already has a profile named ${occupied}. Choose an unused profile name or use another provider.`);
      }
      const stateFile = connectionFile(root);
      await writeLocalFile(stateFile, JSON.stringify(state));
      if (state.sharedCodexHome) {
        // The task board remains in the app's data even though Hermes owns the sign-in and profile directory.
        await prepareManagerRoot(managerHome(root));
        for (const [role, name] of [["manager", profile], ["worker", workerProfile]]) {
          await provisionSharedCodexProfile(root, state, name, role, mcpEndpoint(state), settings.policy.axiomEnabled, models?.[role]);
        }
        [state.managerModelReady, state.workerModelReady] = await Promise.all([
          sharedCodexProfileReady(state, profile), sharedCodexProfileReady(state, workerProfile),
        ]);
        if (!state.managerModelReady || !state.workerModelReady) {
          throw new SetupProviderError("Hermes could not verify the shared Codex sign-in. Check Codex authentication in the existing Hermes home and retry.");
        }
      } else {
        for (const [role, name, home] of [["manager", profile, managerHome(root)], ["worker", workerProfile, workerHome(root)]]) {
          await provisionProfile(binary, home, name, role, mcpEndpoint(state), state[role],
            settings.policy.axiomEnabled, models?.[role], state.prepared);
        }
        [state.managerModelReady, state.workerModelReady] = await Promise.all([
          providerReady(binary, managerHome(root), profile), providerReady(binary, workerHome(root), workerProfile),
        ]);
      }
      if (!state.managerModelReady || !state.workerModelReady) throw new Error("The selected profile models are incomplete.");
      const addWorker = !state.installWorker;
      state.installWorker = true;
      await writeAuthority(root, state, addWorker);
      if (settings.worker.runtime !== "hermes") {
        await saveSettings(settingsPath(), { ...settings, worker: { ...settings.worker, runtime: "hermes" } });
      }
      state.prepared = true;
      await writeLocalFile(stateFile, JSON.stringify(state));
      return inspect();
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
    }
  } catch (error) {
    return inspect(error instanceof SetupProviderError ? error.message : problem);
  }
}

async function readSelection() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error("The approved setup request is too large.");
    chunks.push(chunk);
  }
  const selection = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (selection !== null && (typeof selection !== "object" || typeof selection.kind !== "string")) {
    throw new Error("The approved setup selection is invalid.");
  }
  return selection;
}

try {
  const [action, ...flags] = process.argv.slice(2);
  if (action === "inspect" && !flags.length) console.log(JSON.stringify(await inspect()));
  else if (action === "apply" && flags.length === 1 && flags[0] === "--approved") {
    console.log(JSON.stringify(await apply(await readSelection())));
  } else {
    console.error("Praxis setup requires explicit approval before it can install or configure anything.");
    process.exitCode = 1;
  }
} catch {
  console.error("Praxis could not inspect the local setup.");
  process.exitCode = 1;
}
