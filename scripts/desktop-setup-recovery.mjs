import { readFile } from "node:fs/promises";
import { HermesTriageOwner, hermesEnvironment } from "@praxis/hermes-runtime";
import { hermesPackageReleaseRoot, resolveHermesExecutable } from "./desktop-setup-hermes.mjs";
import { externalWorkspace, managerHome, readConnection } from "./desktop-setup-runtime.mjs";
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
  const env = {
    ...hermesEnvironment(workerHome), HERMES_KANBAN_HOME: home,
    HERMES_KANBAN_BOARD: process.env.PRAXIS_KANBAN_BOARD || "default", PRAXIS_KANBAN_HERMES_RECOVERY_ROOT: root,
    ...(releaseRoot ? { HERMES_INSTALL_ROOT: releaseRoot } : {}),
  };
  return { owner: new HermesTriageOwner(binary, env), connection: JSON.stringify([state, binary, releaseRoot]) };
}

export async function desktopRecovery(root, approved, verifyProfiles) {
  try {
    const existing = await existingOwner(root, verifyProfiles);
    if (!existing) return "unavailable";
    if ((await existing.owner.recoveryCapability()).available) return "ready";
    const legacy = await existing.owner.archiveCapability();
    if (!legacy.available || legacy.packageRevision !== "0.23.5+praxis.owner.4") return "unavailable";
    if (!approved) return "available";
    const files = ["./vendor/hermes-recovery-companion/pin.json", "./vendor/hermes-recovery-companion/helper.py",
      "./vendor/hermes-recovery-companion/owner-extension.py"];
    const [manifest, helper, recoveryExtension] = await Promise.all(files.map(file =>
      readFile(new URL(file, import.meta.url), "utf8")));
    const installed = await existing.owner.installRecovery({ manifest, helper, recoveryExtension },
      async () => (await existingOwner(root, verifyProfiles))?.connection === existing.connection);
    return installed.available ? "ready" : "failed";
  } catch { return approved ? "failed" : "unavailable"; }
}
