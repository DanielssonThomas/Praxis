import { chmod, lstat, mkdir, open, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { readSettings, saveSettings, settingsPath } from "@praxis/settings";
import { hermesLaunchers, hermesPython, inspectHermes, prepareHermesRuntime, systemNode } from "./desktop-setup-hermes.mjs";
import {
  bundledPolicy, DesktopPolicyError, managedPolicyProblem, packagedPolicyProblem, policyInstalled,
} from "./desktop-setup-policy.mjs";
import { isPhysicalPath, present } from "./hermes-profile-setup.mjs";
import { hermesCodexModelCatalog, hermesCodexSignInStatus } from "./desktop-setup-models.mjs";
import {
  providerReady, provisionProfile, readLocalFile,
  workerProfile, writeLocalFile,
} from "./desktop-setup-profiles.mjs";
import {
  detectHermesCodexSignIn, hermesRoots, hostedModelCatalog, installedAgentTools, selectedSetupProfiles,
  setupProviderOptions, SetupProviderError,
} from "./desktop-setup-providers.mjs";
import {
  connectionFile, externalWorkspace, managedPolicyReady, managerHome, mcpEndpoint, newConnection, prepareManagerAccess,
  readConnection, workerHome, writeAuthority,
} from "./desktop-setup-runtime.mjs";
import { checkSharedCodexTargets, provisionSharedCodexProfile, sharedCodexProfileReady } from "./desktop-setup-shared-codex.mjs";
import { prepareManagerRoot } from "./install-hermes-manager.mjs";

const windows = process.platform === "win32";
const root = process.env.PRAXIS_MANAGED_HOME;
if (!root || !isAbsolute(root)) throw new Error("The local Praxis data folder is unavailable.");

async function nativeHermesHome() {
  const homes = hermesRoots();
  for (const home of homes) {
    if (await present(join(home, "config.yaml")) || await present(join(home, "bin")) || await present(join(home, "auth.json"))) return home;
  }
  return homes[0];
}

async function pythonFor(home, state) {
  const { candidates } = await hermesLaunchers(root, state, home);
  return hermesPython(home, candidates);
}

function detectCodex(state) {
  return detectHermesCodexSignIn(async (home, owner) => hermesCodexSignInStatus(await pythonFor(owner, state), home));
}

async function inspect(problem = null) {
  const settings = await readSettings(settingsPath());
  const manual = externalWorkspace();
  const state = manual ? undefined : await readConnection(root);
  const codex = manual ? Promise.resolve({ found: false }) : detectCodex(state);
  const [hermes, systemNodeVersion, axiomReady, installedTools, providers, hermesCodex] = await Promise.all([
    nativeHermesHome().then((home) => inspectHermes(root, state, home)), systemNode(), policyInstalled(bundledPolicy),
    installedAgentTools(), manual ? [] : codex.then(({ sharedHome }) =>
      setupProviderOptions(fetch, !state?.prepared || state.sharedCodexHome === sharedHome ? sharedHome : undefined)), codex,
  ]);
  const installed = Boolean(state?.prepared);
  const repairPolicy = installed && settings.policy.axiomEnabled && !await managedPolicyReady(root, state);
  const policyProblem = settings.policy.axiomEnabled && !axiomReady ? packagedPolicyProblem
    : repairPolicy ? managedPolicyProblem : null;
  const managerProfile = state?.managerProfile ?? settings.manager.profile;
  const provider = state?.managerModelReady && state.workerModelReady ? "ready" : "choose";
  return {
    nodeVersion: process.versions.node, systemNodeVersion, hermesVersion: hermes.version, hermesReady: hermes.ready,
    hermesCodexSignIn: hermesCodex.found,
    axiomRequired: settings.policy.axiomEnabled, axiomReady, managerProfile, managerReady: installed,
    workerProfile, workerReady: installed && state.installWorker, localAccessReady: installed && !repairPolicy,
    provider, installedTools, providers, manual, problem: problem ?? policyProblem,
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

async function withSetupLock(work) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!await isPhysicalPath(root)) throw new Error("The setup directory is redirected.");
  if (!windows) await chmod(root, 0o700);
  const lockPath = join(root, ".setup.lock");
  const lock = await claimSetup(lockPath).catch((error) => {
    if (error.code === "EEXIST") throw new SetupProviderError("Setup is already running. Close any other Praxis window and try again.");
    throw error;
  });
  try { return await work(); }
  finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

async function readCodexModels(home, state) {
  return hermesCodexModelCatalog(await pythonFor(home, state), home);
}

async function readModels(selection) {
  try {
    if (selection?.kind === "hermesCodex") {
      const state = await readConnection(root);
      const { sharedHome } = await detectCodex(state);
      if (!sharedHome) throw new SetupProviderError("Sign in to ChatGPT through Hermes to load your Codex models.");
      const catalog = await readCodexModels(sharedHome, state);
      if (catalog?.live) return { ...catalog, problem: null };
      return { models: catalog?.models ?? [], live: false,
        problem: "Hermes could not confirm your account’s model list. Refresh the models to try again." };
    }
    return { models: await hostedModelCatalog(selection?.kind, selection?.apiKey), live: true, problem: null };
  } catch (error) {
    return { models: [], live: false, problem: error instanceof SetupProviderError ? error.message
      : "The model catalog is temporarily unavailable. Try refreshing the models." };
  }
}

async function prepareCodexLogin(install) {
  try {
    if (externalWorkspace() || (await readConnection(root))?.prepared) {
      throw new SetupProviderError("This workspace already has a configured connection.");
    }
    if ((await detectCodex()).sharedHome) return { signedIn: true };
    const home = await nativeHermesHome();
    if (!home || home === dirname(home)) throw new Error("Invalid Hermes home.");
    const hermes = await inspectHermes(root, undefined, home);
    let python = await hermesPython(home, hermes.candidates);
    if (install && (!python || !hermes.ready)) {
      const binary = await withSetupLock(async () => {
        const current = await inspectHermes(root, undefined, home);
        return current.ready ? current.binary : prepareHermesRuntime(root);
      });
      python = await hermesPython(home, [binary]);
    }
    if (!python) throw new SetupProviderError("Praxis could not start sign-in with the existing Hermes tools. Approve installation of a compatible Hermes runtime to continue.");
    if (await present(join(home, "auth.json")) && await hermesCodexSignInStatus(python, home)) return { signedIn: true };
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (!await isPhysicalPath(home)) throw new Error("The Hermes home is redirected.");
    return { python, home };
  } catch (error) {
    return { problem: error instanceof SetupProviderError ? error.message : "Praxis could not prepare Hermes for ChatGPT sign-in. Check the installation and try again." };
  }
}

async function apply(selection) {
  if (externalWorkspace()) return inspect("This desktop already uses a manually configured connection.");
  let problem = "Praxis could not prepare the local setup folder.";
  try {
    return await withSetupLock(async () => {
      problem = "Review the Manager profile name and Axiom selection in Advanced setup.";
      const settings = await readSettings(settingsPath());
      const profile = settings.manager.profile;
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile) || ["default", workerProfile].includes(profile) || profile.length > 64 ||
          (settings.policy.axiomEnabled && settings.policy.profiles.length > 0)) throw new Error("Unsupported setup selection.");

      if (settings.policy.axiomEnabled && !await policyInstalled(bundledPolicy)) {
        throw new DesktopPolicyError(packagedPolicyProblem);
      }
      let state = await readConnection(root);
      if (state && state.managerProfile !== profile) {
        problem = "Restore the Manager profile name originally prepared for this device before retrying.";
        throw new Error("Managed profile name changed.");
      }
      if (!selection && !(state?.managerModelReady && state.workerModelReady)) {
        throw new SetupProviderError("Choose a model provider for the Manager and Worker.");
      }
      const codex = selection?.kind === "hermesCodex" ? await detectCodex(state) : undefined;
      const models = selection ? await selectedSetupProfiles(selection, fetch, codex && {
        sharedHome: codex.sharedHome, models: () => readCodexModels(codex.sharedHome, state),
      }) : undefined;
      const selectedCodexHome = models?.sharedCodexHome;
      if (selection && state?.sharedCodexHome && state.sharedCodexHome !== selectedCodexHome) {
        throw new SetupProviderError("This setup already uses profiles in the linked Hermes home. Restore its saved Codex sign-in to continue.");
      }
      if (selectedCodexHome && state?.prepared && !state.sharedCodexHome) {
        throw new SetupProviderError("Using the existing Hermes sign-in requires preparing new Praxis profiles.");
      }
      const hermes = await inspectHermes(root, state, selectedCodexHome ?? await nativeHermesHome());
      let binary = hermes.binary;
      let portableHermes = hermes.portable ?? false;
      if (!hermes.ready) {
        problem = "Praxis could not download or prepare Hermes Agent. Check the network connection and try again.";
        binary = await prepareHermesRuntime(root);
        portableHermes = true;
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
      await prepareManagerAccess(root, state);
      if (settings.policy.axiomEnabled && !await managedPolicyReady(root, state)) {
        throw new DesktopPolicyError(managedPolicyProblem);
      }
      const addWorker = !state.installWorker;
      state.installWorker = true;
      await writeAuthority(root, state, addWorker);
      if (settings.worker.runtime !== "hermes") {
        await saveSettings(settingsPath(), { ...settings, worker: { ...settings.worker, runtime: "hermes" } });
      }
      state.prepared = true;
      await writeLocalFile(stateFile, JSON.stringify(state));
      return inspect();
    });
  } catch (error) {
    return inspect(error instanceof SetupProviderError || error instanceof DesktopPolicyError ? error.message : problem);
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
  else if (action === "models" && !flags.length) console.log(JSON.stringify(await readModels(await readSelection())));
  else if (action === "prepare-codex" && flags[0] === "--approved" &&
    (flags.length === 1 || (flags.length === 2 && flags[1] === "--install"))) {
    console.log(JSON.stringify(await prepareCodexLogin(flags.includes("--install"))));
  }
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
