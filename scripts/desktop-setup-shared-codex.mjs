import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { activatePolicy, configureProfileModel, provisionProfile, readLocalFile, workerProfile } from "./desktop-setup-profiles.mjs";
import { hermesCommand, isPhysicalPath, present } from "./hermes-profile-setup.mjs";

const ownerFile = ".praxis-codex-owner";
const profileRoot = (state) => join(state.sharedCodexHome, "profiles");
const owner = (state) => createHash("sha256").update(state.operatorToken).digest("hex") + "\n";

export function sharedCodexProfileDirectory(state, profile) {
  return join(profileRoot(state), profile);
}

export async function markSharedCodexProfile(state, directory) {
  await writeFile(join(directory, ownerFile), owner(state), { flag: "wx", mode: 0o600 });
}

export async function ownsSharedCodexProfile(state, profile) {
  try {
    const directory = sharedCodexProfileDirectory(state, profile);
    if (!await isPhysicalPath(directory)) return false;
    if (await readLocalFile(join(directory, ownerFile)) !== owner(state)) return false;
    const configuration = parse(await readLocalFile(join(directory, "config.yaml")), { maxAliasCount: 0, logLevel: "silent" });
    return configuration?.gateway?.standalone === true;
  } catch { return false; }
}

export async function checkSharedCodexTargets(state) {
  if (!await isPhysicalPath(state.sharedCodexHome)) throw new Error("The Hermes home was redirected.");
  const profiles = profileRoot(state);
  if (!await present(profiles)) return;
  if (!await isPhysicalPath(profiles)) throw new Error("The Hermes profiles directory was redirected.");
  for (const profile of [state.managerProfile, workerProfile]) {
    if (await present(sharedCodexProfileDirectory(state, profile)) && !await ownsSharedCodexProfile(state, profile)) {
      return profile;
    }
  }
}

async function removeStage(path, parent) {
  if (dirname(path) === parent && await isPhysicalPath(path).catch(() => false)) {
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function provisionSharedCodexProfile(root, state, binary, profile, role, mcpOrigin, useAxiom, provider) {
  const profiles = profileRoot(state);
  const directory = sharedCodexProfileDirectory(state, profile);
  if (await present(directory)) {
    if (!await ownsSharedCodexProfile(state, profile)) throw new Error("The named Hermes profile already exists.");
    const native = hermesCommand(binary, directory);
    if (useAxiom) await activatePolicy(native, directory, profile);
    if (provider && !state.prepared) await configureProfileModel(native, profile, provider);
    return;
  }
  if (!provider) throw new Error("The shared Hermes profile is missing.");

  // Stage the profile with an empty Hermes home. The shared root's default settings and credentials never seed it.
  const staging = await mkdtemp(join(root, ".codex-profile-"));
  try {
    await provisionProfile(binary, staging, profile, role, mcpOrigin, state[role], useAxiom, provider, false);
    const native = hermesCommand(binary, staging);
    await native(["-p", profile, "config", "set", "gateway.standalone", "true"]);
    await native(["-p", profile, "config", "set", "auth.adopt_external_logins", "false"]);
    const stagedProfile = join(staging, "profiles", profile);
    await markSharedCodexProfile(state, stagedProfile);

    await mkdir(profiles, { recursive: true, mode: 0o700 });
    if (!await isPhysicalPath(profiles)) throw new Error("The Hermes profiles directory was redirected.");
    // The app data and Hermes home can be on different volumes, so publish on the destination volume.
    const publication = await mkdtemp(join(profiles, ".praxis-codex-"));
    try {
      const copy = join(publication, profile);
      await cp(stagedProfile, copy, { recursive: true, force: false, errorOnExist: true });
      if (await present(directory)) throw new Error("The named Hermes profile already exists.");
      await rename(copy, directory);
    } finally {
      await removeStage(publication, profiles);
    }
  } finally {
    await removeStage(staging, root);
  }
}

export async function sharedCodexProfileReady(state, binary, profile) {
  if (!await ownsSharedCodexProfile(state, profile)) return false;
  try {
    const native = hermesCommand(binary, sharedCodexProfileDirectory(state, profile));
    const { stdout } = await native(["-p", profile, "auth", "status", "openai-codex"]);
    return /^openai-codex: logged in\s*$/m.test(stdout);
  } catch { return false; }
}
