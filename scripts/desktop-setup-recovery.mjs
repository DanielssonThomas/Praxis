import { readFile } from "node:fs/promises";
import { HermesTriageOwner, hermesEnvironment } from "@praxis/hermes-runtime";
import { hermesPackageReleaseRoot, resolveHermesExecutable } from "./desktop-setup-hermes.mjs";
import { externalWorkspace, managerHome, readConnection } from "./desktop-setup-runtime.mjs";
import { activeDispatcherWorkerRuntime, approvedDispatcherWorkerRuntime } from "./desktop-setup-dispatcher-transfer.mjs";
import { profileConnectionReceipt, readLocalFile } from "./desktop-setup-profiles.mjs";

async function existingOwner(root, verifyProfiles) {
  if (process.platform !== "win32" || process.arch !== "x64" || externalWorkspace() ||
      await readLocalFile(profileConnectionReceipt(root))) return;
  const state = await readConnection(root);
  if (!state?.prepared || !state.installWorker || !state.workerModelReady) return;
  await verifyProfiles(state);
  const binary = await resolveHermesExecutable(state.binary);
  const releaseRoot = await hermesPackageReleaseRoot(state.binary, binary);
  const home = managerHome(root);
  const workerHome = state.sharedCodexHome ?? home;
  const runtime = approvedDispatcherWorkerRuntime(root, state);
  if (runtime === null) return;
  const current = runtime && (() => activeDispatcherWorkerRuntime({ root, boardHome: home, state, binary, releaseRoot }, runtime));
  if (current && !await current()) return;
  const executable = runtime?.binary ?? binary;
  const ownerRoot = runtime?.source ?? releaseRoot;
  const env = {
    ...hermesEnvironment(workerHome), HERMES_KANBAN_HOME: home,
    HERMES_KANBAN_BOARD: process.env.PRAXIS_KANBAN_BOARD || "default", PRAXIS_KANBAN_HERMES_RECOVERY_ROOT: root,
    ...(ownerRoot ? { HERMES_INSTALL_ROOT: ownerRoot } : {}),
  };
  return { owner: new HermesTriageOwner(executable, env, current), connection: JSON.stringify([state, executable, ownerRoot, runtime?.identity]) };
}

export async function desktopRecovery(root, approved, verifyProfiles) {
  try {
    const existing = await existingOwner(root, verifyProfiles);
    if (!existing) return "unavailable";
    const recovery = await existing.owner.recoveryCapability();
    const triageAnswers = recovery.available && ["0.23.5+praxis.owner.7", "0.23.5+praxis.owner.8",
      "0.23.5+praxis.owner.9"].includes(recovery.packageRevision);
    if (recovery.available && !triageAnswers) return "ready";
    if (!triageAnswers) {
      const legacy = await existing.owner.archiveCapability();
      if (!legacy.available || legacy.packageRevision !== "0.23.5+praxis.owner.4") return "unavailable";
    }
    if (!approved) return "available";
    const files = triageAnswers
      ? ["./vendor/hermes-owner-recovery/pin.json", "./hermes-triage-recovery.py", "./vendor/hermes-owner-recovery/owner-extension.py"]
      : ["./vendor/hermes-recovery-companion/pin.json", "./vendor/hermes-recovery-companion/helper.py",
        "./vendor/hermes-recovery-companion/owner-extension.py"];
    const [manifest, helper, recoveryExtension] = await Promise.all(files.map(file =>
      readFile(new URL(file, import.meta.url), "utf8")));
    const installed = await existing.owner.installRecovery({ manifest, helper, recoveryExtension },
      async () => (await existingOwner(root, verifyProfiles))?.connection === existing.connection, triageAnswers);
    return installed.available && (!triageAnswers || installed.triageAnswers) ? "ready" : "failed";
  } catch { return approved ? "failed" : "unavailable"; }
}
