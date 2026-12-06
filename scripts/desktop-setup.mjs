import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readSettings, settingsPath, setWorkerRuntime } from "@praxis/settings";
import { minimumHermesVersion, WorkerRuntimeStageError } from "./desktop-setup-downloads.mjs";
import {
  hermesLaunchers, hermesPackageReleaseRoot, hermesPython, inspectHermes, inspectHermesWorkerRuntime, prepareHermesRuntime,
  stageHermesWorkerRuntime, systemNode,
} from "./desktop-setup-hermes.mjs";
import { activeDispatcherWorkerRuntime, approvedDispatcherWorkerRuntime } from "./desktop-setup-dispatcher-transfer.mjs";
import { reviewWorkerRuntimeDestination, reviewWorkerRuntimeArchiveSource } from "./desktop-setup-runtime-destination.mjs";
import {
  bundledPolicy, DesktopPolicyError, managedPolicyProblem, packagedPolicyProblem, policyInstalled,
} from "./desktop-setup-policy.mjs";
import { isPhysicalPath, present } from "./hermes-profile-setup.mjs";
import { hermesCodexModelCatalog, hermesCodexSignInStatus } from "./desktop-setup-models.mjs";
import {
  profileConnectionReceipt, providerReady, provisionProfile, readLocalFile, recoverOwnedProfileConnections, updateOwnedProfileConnections,
  workerProfile, writeLocalFile,
} from "./desktop-setup-profiles.mjs";
import {
  detectHermesCodexSignIn, existingHermesHomes, hermesRoots, hostedModelCatalog, installedAgentTools, likelyWorkspaceProjects, selectedSetupProfiles,
  setupProviderOptions, SetupProviderError, testSetupProviderConnection,
} from "./desktop-setup-providers.mjs";
import {
  connectionFile, externalWorkspace, inspectManagedMcpStartup, managedPolicyReady, managerHome, mcpEndpoint, newConnection, prepareManagerAccess,
  readConnection, workerHome, writeAuthority,
} from "./desktop-setup-runtime.mjs";
import {
  checkSharedCodexTargets, ownsSharedCodexProfile, provisionSharedCodexProfile, sharedCodexProfileDirectory, sharedCodexProfileReady,
} from "./desktop-setup-shared-codex.mjs";
import { prepareManagerRoot } from "./install-hermes-manager.mjs";
import { desktopRecovery } from "./desktop-setup-recovery.mjs";
import { AgentImportError, approveAgentImport, inspectAgentImport } from "./desktop-setup-import.mjs";
import { GuidedWorkerError, inspectGuidedWorker, prepareGuidedWorker } from "./desktop-setup-guided-worker.mjs";
import {
  applySetupAgentImport, readAgentImportReceipt,
} from "./desktop-setup-agent-import-apply.mjs";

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

async function verifyProviders(state, binary) {
  const profiles = [[state.managerProfile, managerHome(root)], [workerProfile, workerHome(root)]];
  return Promise.all(profiles.map(([profile, home]) => state.sharedCodexHome
    ? sharedCodexProfileReady(state, binary, profile)
    : providerReady(binary, home, profile)));
}

function validManagerProfile(profile) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile) && !["default", workerProfile].includes(profile) && profile.length <= 64;
}

function providerHomes(state) {
  const existing = existingHermesHomes();
  if (!state?.prepared || state.sharedCodexHome) return { homes: existing };
  const prepared = { manager: join(managerHome(root), "profiles", state.managerProfile),
    worker: join(workerHome(root), "profiles", workerProfile) };
  return { homes: [prepared.manager, ...existing], prepared };
}

async function qualifiedConnectionProfiles(state) {
  const dedicated = providerHomes(state).prepared;
  return Promise.all([["manager", state.managerProfile], ["worker", workerProfile]].map(async ([role, name]) => {
    const directory = state.sharedCodexHome ? sharedCodexProfileDirectory(state, name) : dedicated[role];
    const owned = state.sharedCodexHome ? await ownsSharedCodexProfile(state, name)
      : await isPhysicalPath(directory) && await readLocalFile(join(directory, `.praxis-${role}-seeded`)) === "1\n";
    if (!owned) throw new SetupProviderError("Praxis could not verify ownership of both managed profiles.");
    return { role, directory };
  }));
}
function agentImportTargets(profile, sharedHome) {
  if (!validManagerProfile(profile)) return [];
  const paths = sharedHome ? [sharedHome, sharedHome] : [managerHome(root), workerHome(root)];
  return [
    { role: "manager", name: profile, path: join(paths[0], "profiles", profile) },
    { role: "worker", name: workerProfile, path: join(paths[1], "profiles", workerProfile) },
  ];
}

async function inspect(problem = null, verifiedProviders = false, guidedProblem = null) {
  const settings = await readSettings(settingsPath());
  const manual = externalWorkspace();
  const state = manual ? undefined : await readConnection(root);
  const codex = manual ? Promise.resolve({ found: false }) : detectCodex(state);
  const [hermes, systemNodeVersion, axiomReady, installedTools, providers, hermesCodex, likelyProjects, managedMcp] = await Promise.all([
    nativeHermesHome().then((home) => inspectHermes(root, state, home)), systemNode(), policyInstalled(bundledPolicy),
    installedAgentTools(), manual ? [] : codex.then(({ sharedHome }) =>
      setupProviderOptions(fetch, !state?.prepared || state.sharedCodexHome === sharedHome ? sharedHome : undefined,
        providerHomes(state))), codex, likelyWorkspaceProjects(), inspectManagedMcpStartup(root, state),
  ]);
  const mcpProblem = ["legacy", "stale", "blocked"].includes(managedMcp)
    ? "Praxis could not verify the current managed Manager service. Review the existing service and retry." : null;
  const installed = Boolean(state?.prepared);
  const selectedRuntime = !installed || hermes.launcher === state.binary ? hermes : null;
  const hermesWorkerRuntime = manual ? null : await inspectWorkerRuntime(state, selectedRuntime);
  const repairPolicy = installed && settings.policy.axiomEnabled && !await managedPolicyReady(root, state);
  const policyProblem = settings.policy.axiomEnabled && !axiomReady ? packagedPolicyProblem
    : repairPolicy ? managedPolicyProblem : null;
  const managerProfile = state?.managerProfile ?? settings.manager.profile;
  const [managerModelReady, workerModelReady] = verifiedProviders ? [true, true]
    : state && hermes.ready && (state.managerModelReady || state.workerModelReady)
      ? await verifyProviders(state, hermes.binary) : [false, false];
  const profilesReady = managerModelReady && workerModelReady;
  const provider = profilesReady ? "ready" : "choose";
  const sharedHome = state?.sharedCodexHome ?? (!state?.prepared ? hermesCodex.sharedHome : undefined);
  const guidedWorker = installed && profilesReady
    ? await inspectGuidedWorker(root, state, settings.policy.axiomEnabled) : null;
  const [agentImport, linkedAgentImport, agentImportReceipt] = manual ? [null, null, null] : await Promise.all([
    inspectAgentImport({ root, targets: agentImportTargets(managerProfile) }),
    sharedHome ? inspectAgentImport({ root, targets: agentImportTargets(managerProfile, sharedHome) }) : null,
    readAgentImportReceipt(root),
  ]);
  return {
    nodeVersion: process.versions.node, systemNodeVersion, hermesVersion: hermes.version, hermesMinimumVersion: minimumHermesVersion,
    hermesReady: hermes.ready, hermesUpdateRequired: hermes.updateRequired, hermesWorkerRuntime,
    hermesCodexSignIn: hermesCodex.found,
    axiomRequired: settings.policy.axiomEnabled, axiomReady, managerProfile, managerReady: installed,
    workerProfile, workerReady: installed && state.installWorker, localAccessReady: installed && !repairPolicy && !mcpProblem,
    managerModelReady, workerModelReady, likelyProjects,
    provider, installedTools, providers, agentImport, linkedAgentImport,
    useLinkedAgentImport: Boolean(state?.sharedCodexHome), agentImportReceipt, manual,
    guidedWorker: guidedWorker && guidedProblem ? { ...guidedWorker, problem: guidedProblem } : guidedWorker,
    problem: problem ?? (!guidedWorker ? guidedProblem : null) ?? policyProblem ?? mcpProblem ?? (state && await readLocalFile(profileConnectionReceipt(root))
      ? "The previous connection update was interrupted. Approve Setup or a connection update to restore it." : null),
  };
}

async function inspectWorkerRuntime(state, runtime) {
  if (state?.prepared && runtime?.binary) {
    try {
      const active = approvedDispatcherWorkerRuntime(root, state);
      if (active && await activeDispatcherWorkerRuntime({ root, boardHome: managerHome(root), state, binary: runtime.binary,
        releaseRoot: await hermesPackageReleaseRoot(state.binary, runtime.binary) }, active)) return { status: "active" };
    } catch { /* Treat an unverifiable dispatcher receipt as unavailable for reviewed controls. */ }
  }
  return inspectHermesWorkerRuntime(root, runtime, state);
}

async function claimSetup(path) {
  const candidate = path + "." + randomUUID();
  async function create() {
    await link(candidate, path);
  }
  try {
    // Publish the PID and the exclusive claim together. A crash before publication leaves no busy marker.
    await writeFile(candidate, String(process.pid), { flag: "wx", mode: 0o600 });
    try { return await create(); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      const previous = await lstat(path);
      if (!previous.isFile()) throw error;
      const owner = Number(await readLocalFile(path));
      const incomplete = previous.size === 0 && Date.now() - previous.mtimeMs >= 30_000;
      if (!incomplete) {
        if (!Number.isSafeInteger(owner) || owner <= 0) throw error;
        try { process.kill(owner, 0); }
        catch (probe) {
          if (probe.code !== "ESRCH") throw error;
          return await reclaimSetup(error, previous);
        }
        throw error;
      }
      return await reclaimSetup(error, previous);
    }
  } finally {
    await rm(candidate, { force: true });
  }

  async function reclaimSetup(error, previous) {
    const current = await lstat(path);
    if (previous.ino !== current.ino || previous.mtimeMs !== current.mtimeMs || previous.size !== current.size) throw error;
    await rm(path, { force: true });
    await create();
  }
}

async function withSetupLock(work) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!await isPhysicalPath(root)) throw new Error("The setup directory is redirected.");
  if (!windows) await chmod(root, 0o700);
  const lockPath = join(root, ".setup.lock");
  const guardPath = join(root, "setup-lock.sqlite");
  if (await present(guardPath) && !(await lstat(guardPath)).isFile()) {
    throw new Error("The local setup lock is redirected.");
  }
  // SQLite releases the file lock if the helper exits. Serialize legacy marker checks and claims
  // in this transaction so another helper cannot remove a live claim while reclaiming an old one.
  const guard = new DatabaseSync(guardPath, { timeout: 0 });
  try {
    try {
      guard.exec("BEGIN IMMEDIATE");
      await claimSetup(lockPath);
    } catch (error) {
      if (error.errcode === 5 || error.code === "EEXIST") {
        throw new SetupProviderError("Setup is already running. Close any other Praxis window and try again.");
      }
      throw error;
    }
    try { return await work(); }
    finally { await rm(lockPath, { force: true }); }
  } finally {
    guard.close();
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
    const state = await readConnection(root);
    return { models: await hostedModelCatalog(selection?.kind, selection?.apiKey, fetch, providerHomes(state).homes), live: true, problem: null };
  } catch (error) {
    return { models: [], live: false, problem: error instanceof SetupProviderError ? error.message
      : "The model catalog is temporarily unavailable. Try refreshing the models." };
  }
}

async function testConnection(selection) {
  const state = await readConnection(root);
  const checkCodex = async () => {
    const { sharedHome } = await detectCodex(state);
    const home = state?.prepared ? state.sharedCodexHome === sharedHome && sharedHome : sharedHome;
    if (!home) return;
    return await readCodexModels(home, state) ?? { models: [], live: false };
  };
  return testSetupProviderConnection(selection, fetch, checkCodex, providerHomes(state));
}

async function prepareCodexLogin(install, progress, repair = false) {
  try {
    progress("checkingHermes");
    const state = await readConnection(root);
    if (externalWorkspace() || (!repair && state?.prepared)) {
      throw new SetupProviderError("This workspace already has a configured connection.");
    }
    if (repair && (!state?.prepared || !state.sharedCodexHome ||
        !(await Promise.all([state.managerProfile, workerProfile].map((profile) => ownsSharedCodexProfile(state, profile)))).every(Boolean))) {
      throw new SetupProviderError("The existing Praxis connection does not own both linked Hermes Codex profiles.");
    }
    if (!repair && (await detectCodex()).sharedHome) return { signedIn: true };
    const home = repair ? state.sharedCodexHome : await nativeHermesHome();
    if (!home || home === dirname(home)) throw new Error("Invalid Hermes home.");
    const hermes = await inspectHermes(root, repair ? state : undefined, home);
    const candidates = hermes.binary ? [hermes.binary, ...hermes.candidates] : hermes.candidates;
    let python = await hermesPython(home, candidates);
    if (install && (!python || !hermes.ready)) {
      const binary = await withSetupLock(async () => {
        const current = await inspectHermes(root, undefined, home);
        return current.ready ? current.binary : prepareHermesRuntime(root, progress);
      });
      python = await hermesPython(home, [binary]);
    }
    if (!python) throw new SetupProviderError("Praxis could not start sign-in with the existing Hermes tools. Approve installation of a compatible Hermes runtime to continue.");
    progress("preparingSignIn");
    if (!repair && await present(join(home, "auth.json")) && await hermesCodexSignInStatus(python, home)) return { signedIn: true };
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (!await isPhysicalPath(home)) throw new Error("The Hermes home is redirected.");
    return { python, home };
  } catch (error) {
    return { problem: error instanceof SetupProviderError ? error.message : "Praxis could not prepare Hermes for ChatGPT sign-in. Check the installation and try again." };
  }
}

async function apply(selection, agentImport, progress, connectionUpdate, hermesWorkerRuntime) {
  progress("checkingRequirements");
  if (externalWorkspace()) return inspect("This desktop already uses a manually configured connection.");
  let problem = "Praxis could not prepare the local setup folder.";
  try {
    return await withSetupLock(async () => {
      problem = "Review the Manager profile name and Axiom selection in Advanced setup.";
      const settings = await readSettings(settingsPath());
      const profile = settings.manager.profile;
      if (!validManagerProfile(profile) ||
          (settings.policy.axiomEnabled && settings.policy.profiles.length > 0)) throw new Error("Unsupported setup selection.");

      if (settings.policy.axiomEnabled && !await policyInstalled(bundledPolicy)) {
        throw new DesktopPolicyError(packagedPolicyProblem);
      }
      let state = await readConnection(root);
      if (hermesWorkerRuntime === "use" && state?.prepared) {
        throw new SetupProviderError("The current connection needs a separate runtime activation review.");
      }
      if (connectionUpdate && (!state?.prepared || !selection || agentImport)) {
        throw new SetupProviderError("Choose a provider for the existing managed profiles before approving a connection update.");
      }
      if (state && state.managerProfile !== profile) {
        problem = "Restore the Manager profile name originally prepared for this device before retrying.";
        throw new Error("Managed profile name changed.");
      }
      let profiles;
      if (connectionUpdate || await readLocalFile(profileConnectionReceipt(root))) {
        problem = "Praxis could not recover the previous managed connection update.";
        if (!state?.prepared) throw new Error("The recorded update has no prepared profiles.");
        profiles = await qualifiedConnectionProfiles(state);
        await recoverOwnedProfileConnections(root, profiles);
      }
      const codex = selection?.kind === "hermesCodex" ? await detectCodex(state) : undefined;
      const importTargets = agentImportTargets(profile, state?.sharedCodexHome ?? codex?.sharedHome);
      const importApproval = connectionUpdate ? null : await approveAgentImport({ root, targets: importTargets, choice: agentImport });
      progress("checkingProvider");
      if (!selection && !(state?.managerModelReady && state.workerModelReady)) {
        throw new SetupProviderError("Choose a model provider for the Manager and Worker.");
      }
      const models = selection ? await selectedSetupProfiles(selection, fetch, codex && {
        sharedHome: codex.sharedHome, models: () => readCodexModels(codex.sharedHome, state),
      }, { ...providerHomes(state), requireLive: connectionUpdate }) : undefined;
      const selectedCodexHome = models?.sharedCodexHome;
      if (selection && state?.sharedCodexHome && state.sharedCodexHome !== selectedCodexHome) {
        throw new SetupProviderError("This setup already uses profiles in the linked Hermes home. Restore its saved Codex sign-in to continue.");
      }
      if (selectedCodexHome && state?.prepared && !state.sharedCodexHome) {
        throw new SetupProviderError("Using the existing Hermes sign-in requires preparing new Praxis profiles.");
      }
      progress("checkingHermes");
      const hermes = await inspectHermes(root, state, selectedCodexHome ?? await nativeHermesHome());
      let { launcher, binary } = hermes;
      let portableHermes = hermes.portable ?? false;
      if (connectionUpdate) {
        if (!hermes.ready || launcher !== state.binary) {
          throw new SetupProviderError("Restore the Hermes runtime used by these profiles before updating their connection.");
        }
        problem = "Praxis could not update both managed model profiles. Check the connection and try again.";
        await updateOwnedProfileConnections(root, profiles.map(({ role, directory }) => ({ directory, provider: models[role] })), async () => {
          progress("verifyingProfiles");
          if (!(await verifyProviders(state, binary)).every(Boolean)) {
            throw new SetupProviderError("Hermes could not verify both updated profiles. The previous connections were restored.");
          }
        });
        return inspect(null, true);
      }
      if (hermesWorkerRuntime === "use") {
        problem = "Praxis could not prepare the reviewed Hermes worker runtime. Check the network connection and try again.";
        binary = await stageHermesWorkerRuntime(root, progress);
        launcher = binary;
        portableHermes = true;
      } else if (!hermes.ready) {
        problem = "Praxis could not download or prepare Hermes Agent. Check the network connection and try again.";
        binary = await prepareHermesRuntime(root, progress);
        launcher = binary;
        portableHermes = true;
      }
      if (!selection && !(await verifyProviders(state, binary)).every(Boolean)) {
        throw new SetupProviderError("Choose a model provider again. Hermes could not verify both saved profiles.");
      }

      const profileProblem = "Praxis could not prepare the selected Hermes profiles and their local credentials.";
      problem = profileProblem;
      if (!state) state = await newConnection(launcher, profile, portableHermes);
      state.binary = launcher;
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
        progress("preparingManager");
        await prepareManagerRoot(managerHome(root));
        await provisionSharedCodexProfile(root, state, binary, profile, "manager", mcpEndpoint(state), settings.policy.axiomEnabled, models?.manager);
        progress("preparingWorker");
        await provisionSharedCodexProfile(root, state, binary, workerProfile, "worker", mcpEndpoint(state), settings.policy.axiomEnabled, models?.worker);
      } else {
        for (const [role, name, home, stage] of [["manager", profile, managerHome(root), "preparingManager"],
          ["worker", workerProfile, workerHome(root), "preparingWorker"]]) {
          progress(stage);
          await provisionProfile(binary, home, name, role, mcpEndpoint(state), state[role],
            settings.policy.axiomEnabled, models?.[role], state.prepared);
        }
      }
      progress("verifyingProfiles");
      [state.managerModelReady, state.workerModelReady] = await verifyProviders(state, binary);
      // Keep verified profile work even if the subsequent policy, local access, or settings step is interrupted.
      await writeLocalFile(stateFile, JSON.stringify(state));
      if (!state.managerModelReady || !state.workerModelReady) {
        if (state.sharedCodexHome) {
          throw new SetupProviderError("Hermes could not verify the shared Codex sign-in. Check Codex authentication in the existing Hermes home and retry.");
        }
        throw new Error("The selected profile models are incomplete.");
      }
      const addWorker = !state.installWorker;
      state.installWorker = true;
      await prepareManagerAccess(root, state, binary);
      if (settings.policy.axiomEnabled && !await managedPolicyReady(root, state)) {
        throw new DesktopPolicyError(managedPolicyProblem);
      }
      if (importApproval?.enabled && importApproval.selectedIds.length) {
        problem = "Praxis could not finish the selected agent import. Check the Hermes profiles and retry Setup.";
        const targets = agentImportTargets(profile, state.sharedCodexHome);
        if (state.sharedCodexHome) {
          for (const { name } of targets) {
            if (!await ownsSharedCodexProfile(state, name)) {
              throw new AgentImportError("The linked Hermes profile changed. Review the current selection and approve Setup again.");
            }
          }
        }
        await applySetupAgentImport({ root, targets, approval: importApproval });
        problem = profileProblem;
      }
      progress("savingLocalAccess");
      await writeAuthority(root, state, addWorker);
      if (settings.worker.runtime !== "hermes") {
        await setWorkerRuntime(settingsPath(), "hermes");
      }
      if (!state.prepared) state.enrollWorkspace = true;
      state.prepared = true;
      await writeLocalFile(stateFile, JSON.stringify(state));
      return inspect(null, true);
    });
  } catch (error) {
    return inspect(error instanceof SetupProviderError || error instanceof DesktopPolicyError || error instanceof AgentImportError ? error.message : problem);
  }
}

async function applyWorkerRuntimeStage(progress, destination) {
  if (externalWorkspace()) return inspect("This desktop already uses a manually configured connection.");
  try {
    await withSetupLock(async () => {
      const state = await readConnection(root);
      await stageHermesWorkerRuntime(root, progress, { state, approval: destination });
    });
    return inspect();
  } catch (error) {
    const reason = error instanceof WorkerRuntimeStageError || (destination && error?.message?.startsWith("The runtime destination")) ? error.message
      : "Praxis could not stage the reviewed Hermes worker runtime. Check the selected folder and network connection, then try again.";
    return inspect(reason);
  }
}

async function inspectWorkerRuntimeDestination() {
  const directory = await readSelection(false, true);
  if (externalWorkspace()) throw new SetupProviderError("Open the prepared local connection before choosing runtime storage.");
  return reviewWorkerRuntimeDestination(root, await readConnection(root), directory);
}

async function inspectWorkerRuntimeArchiveSource() {
  try {
    const { directory, approval } = await readSelection(false, "archives");
    if (externalWorkspace()) throw new SetupProviderError("Open the prepared local connection before choosing runtime archives.");
    return { review: await reviewWorkerRuntimeArchiveSource(root, await readConnection(root), approval, directory) };
  } catch (error) {
    return { problem: error instanceof WorkerRuntimeStageError && error.category ? error.category : "unavailable" };
  }
}

async function applyGuidedWorker(reviewId, progress) {
  try {
    await withSetupLock(async () => {
      if (externalWorkspace() || await readLocalFile(profileConnectionReceipt(root))) {
        throw new GuidedWorkerError("Finish the managed connection Setup and review the Worker again.");
      }
      const state = await readConnection(root);
      const { policy } = await readSettings(settingsPath());
      progress("preparingWorker");
      await prepareGuidedWorker(root, state, policy.axiomEnabled, reviewId, () => readCodexModels(state.sharedCodexHome, state));
    });
    return inspect();
  } catch (error) {
    return inspect(null, false, error instanceof GuidedWorkerError || error instanceof SetupProviderError
      ? error.message : "Praxis could not prepare the dedicated Worker. Retry Setup.");
  }
}

async function readSelection(allowImport = false, directory = false) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > (allowImport || directory === "archives" ? 32_768 : directory ? 8192 : 4096)) throw new Error("The approved setup request is too large.");
    chunks.push(chunk);
  }
  const selection = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (directory === "archives") {
    if (!selection || typeof selection.directory !== "string" || !isAbsolute(selection.directory) ||
        typeof selection.approval !== "string" || selection.approval.length > 12_288) {
      throw new Error("Choose and review the runtime destination before choosing local archives.");
    }
    return selection;
  }
  if (directory) {
    if (typeof selection !== "string" || !isAbsolute(selection)) throw new Error("Choose an absolute local runtime folder.");
    return selection;
  }
  if (allowImport && selection && Object.hasOwn(selection, "provider")) {
    if (selection.provider !== null && typeof selection.provider?.kind !== "string") {
      throw new Error("The approved setup selection is invalid.");
    }
    if (selection.guidedWorker != null && (selection.provider !== null || selection.agentImport != null ||
        selection.connectionUpdate || selection.hermesWorkerRuntime != null)) {
      throw new Error("The dedicated Worker approval must be separate from connection and import changes.");
    }
    if (selection.hermesWorkerRuntime != null && !["stage", "use"].includes(selection.hermesWorkerRuntime)) {
      throw new Error("The reviewed worker runtime selection is invalid.");
    }
    if (selection.hermesWorkerDestination != null &&
        (selection.hermesWorkerRuntime !== "stage" || typeof selection.hermesWorkerDestination !== "string")) {
      throw new Error("Choose and review the runtime destination before approving staging.");
    }
    if ((selection.hermesWorkerRuntime === "stage" && (selection.provider !== null || selection.agentImport != null || selection.connectionUpdate)) ||
        (selection.hermesWorkerRuntime === "use" && selection.connectionUpdate)) {
      throw new Error("The reviewed worker runtime requires separate approval.");
    }
    return { provider: selection.provider, agentImport: selection.agentImport, connectionUpdate: selection.connectionUpdate === true,
      guidedWorker: selection.guidedWorker, hermesWorkerRuntime: selection.hermesWorkerRuntime,
      hermesWorkerDestination: selection.hermesWorkerDestination };
  }
  if (selection !== null && (typeof selection !== "object" || typeof selection.kind !== "string")) {
    throw new Error("The approved setup selection is invalid.");
  }
  return allowImport ? { provider: selection, agentImport: null } : selection;
}

try {
  const [action, ...flags] = process.argv.slice(2);
  const stream = flags.at(-1) === "--progress";
  const options = stream ? flags.slice(0, -1) : flags;
  const progress = stream ? (stage) => console.log(JSON.stringify({ setupProgress: stage })) : () => {};
  if (action === "inspect" && !flags.length) console.log(JSON.stringify(await inspect()));
  else if (action === "review-worker-runtime-destination" && !flags.length) console.log(JSON.stringify(await inspectWorkerRuntimeDestination()));
  else if (action === "review-worker-runtime-archives" && !flags.length) console.log(JSON.stringify(await inspectWorkerRuntimeArchiveSource()));
  else if (action === "models" && !flags.length) console.log(JSON.stringify(await readModels(await readSelection())));
  else if (action === "test-connection" && !flags.length) console.log(JSON.stringify(await testConnection(await readSelection())));
  else if (action === "recovery" && (!flags.length || (flags.length === 1 && flags[0] === "--approved"))) {
    console.log(JSON.stringify(await desktopRecovery(root, flags.length === 1, qualifiedConnectionProfiles)));
  }
  else if (action === "prepare-codex" && options[0] === "--approved" &&
    (options.length === 1 || (options.length === 2 && ["--install", "--repair"].includes(options[1])))) {
    console.log(JSON.stringify(await prepareCodexLogin(options.includes("--install"), progress, options.includes("--repair"))));
  }
  else if (action === "apply" && options.length === 1 && options[0] === "--approved") {
    const { provider, agentImport, connectionUpdate, guidedWorker, hermesWorkerRuntime, hermesWorkerDestination } = await readSelection(true);
    console.log(JSON.stringify(await (guidedWorker != null
      ? applyGuidedWorker(guidedWorker, progress)
      : hermesWorkerRuntime === "stage" ? applyWorkerRuntimeStage(progress, hermesWorkerDestination)
      : apply(provider, agentImport, progress, connectionUpdate, hermesWorkerRuntime))));
  } else {
    console.error("Praxis setup requires explicit approval before it can install or configure anything.");
    process.exitCode = 1;
  }
} catch {
  console.error("Praxis could not inspect the local setup.");
  process.exitCode = 1;
}
