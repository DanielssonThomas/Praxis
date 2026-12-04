import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstat, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { hermesPackageReleaseRoot, resolveHermesExecutable } from "./desktop-setup-hermes.mjs";
import {
  activatePolicy, cleanModel, configureProfileModel, readLocalFile, workerProfile, writeLocalFile,
} from "./desktop-setup-profiles.mjs";
import { probeExistingHermes, savedWorkerModel } from "./desktop-setup-providers.mjs";
import { managedWorkerAuthority, managerHome, mcpEndpoint, workerHome } from "./desktop-setup-runtime.mjs";
import {
  markSharedCodexProfile, ownsSharedCodexProfile, sharedCodexProfileDirectory, sharedCodexProfileReady,
} from "./desktop-setup-shared-codex.mjs";
import { hermesCommand, isPhysicalPath, present } from "./hermes-profile-setup.mjs";
import { installWorkerProfile } from "./install-hermes-worker.mjs";

const receiptName = ".praxis-guided-worker.json";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const seal = (state, value) => createHmac("sha256", state.operatorToken).update(JSON.stringify(value)).digest("hex");
const repairedConnection = "Check the saved Worker connection and retry the review.";
const changedProfile = "The dedicated Worker changed. Restore its reviewed files before verifying it again.";
export class GuidedWorkerError extends Error {}

async function workerTarget(root, state) {
  if (!state?.prepared || !state.workerModelReady || !state.installWorker) return;
  const runtimeHome = state.sharedCodexHome ?? managerHome(root);
  const profiles = join(runtimeHome, "profiles");
  if (!await isPhysicalPath(profiles)) return;
  const name = `praxis-guided-${seal(state, ["name"]).slice(0, 12)}`;
  if (name === state.managerProfile) return;
  const destination = join(profiles, name);
  const binary = await resolveHermesExecutable(state.binary);
  const releaseRoot = await hermesPackageReleaseRoot(state.binary, binary);
  const authority = managedWorkerAuthority(root, state, binary, releaseRoot);
  return { name, binary, runtimeHome, profiles, destination, authority };
}

async function sourceChoice(root, state, target, useAxiom) {
  const directory = state.sharedCodexHome ? sharedCodexProfileDirectory(state, workerProfile)
    : join(workerHome(root), "profiles", workerProfile);
  const owned = state.sharedCodexHome ? await ownsSharedCodexProfile(state, workerProfile)
    : await isPhysicalPath(directory) && await readLocalFile(join(directory, ".praxis-worker-seeded")) === "1\n";
  if (!owned) return;
  const config = await readLocalFile(join(directory, "config.yaml"));
  const env = await readLocalFile(join(directory, ".env"));
  let choice;
  if (state.sharedCodexHome) {
    const saved = parse(config ?? "", { maxAliasCount: 0, logLevel: "silent" });
    const model = cleanModel(saved?.model);
    if (model?.provider === "openai-codex") choice = { model, effort: saved?.agent?.reasoning_effort ?? null };
  } else {
    choice = await savedWorkerModel(directory);
  }
  if (!choice || await readLocalFile(join(directory, "config.yaml")) !== config ||
      await readLocalFile(join(directory, ".env")) !== env) return;
  const reviewId = seal(state, ["review-v1", target.name, target.binary, directory, mcpEndpoint(state), config, env, useAxiom]);
  return { choice, reviewId };
}

async function receiptScope(directory) {
  if (!await isPhysicalPath(directory)) throw new GuidedWorkerError(changedProfile);
  const { dev, ino } = await lstat(directory, { bigint: true });
  if (ino === 0n) throw new GuidedWorkerError("Hermes could not identify the dedicated Worker directory. Use local app storage and retry.");
  const [config, env] = await Promise.all(["config.yaml", ".env"].map(async (name) => {
    const content = await readLocalFile(join(directory, name));
    if (content === undefined) throw new GuidedWorkerError(changedProfile);
    return hash(content);
  }));
  return [String(dev), String(ino), config, env];
}

function summary(target, { reviewId, model, provider }, status, problem = null, identity = null) {
  return { name: target.name, reviewId, model, provider, status, problem, identity };
}

async function readPublished(state, target) {
  const blocked = () => summary(target, { reviewId: null, model: null, provider: null }, "unavailable", changedProfile);
  try {
    if (!await isPhysicalPath(target.destination)) return blocked();
    const receipt = JSON.parse(await readLocalFile(join(target.destination, receiptName)));
    if (!receipt || !/^[a-f0-9]{64}$/.test(receipt.reviewId)) return blocked();
    const matchesReceipt = async () => seal(state, [target.name, target.destination, receipt.reviewId,
      receipt.model, receipt.provider, await receiptScope(target.destination)]) === receipt.seal;
    if (!await matchesReceipt()) return blocked();
    const qualified = await target.authority.qualify(target.name);
    const connected = !state.sharedCodexHome || await sharedCodexProfileReady(state, target.binary, target.name);
    if (!await matchesReceipt()) return blocked();
    return connected && qualified?.model === receipt.model && qualified.provider === receipt.provider && target.authority.reporting(qualified)
      ? summary(target, receipt, "ready", null, qualified.identity)
      : summary(target, receipt, "unavailable", "Hermes could not verify the dedicated Worker. Check the managed runtime and retry.");
  } catch {
    return blocked();
  }
}

export async function inspectGuidedWorker(root, state, useAxiom) {
  try {
    const target = await workerTarget(root, state);
    if (!target) return null;
    if (await present(target.destination)) return readPublished(state, target);
    const source = await sourceChoice(root, state, target, useAxiom);
    return source ? summary(target, { reviewId: source.reviewId,
      model: source.choice.model.default, provider: source.choice.model.provider }, "available") : null;
  } catch {
    return null;
  }
}

export async function prepareGuidedWorker(root, state, useAxiom, reviewId, codexModels) {
  const target = await workerTarget(root, state);
  if (!target || typeof reviewId !== "string" || !/^[a-f0-9]{64}$/.test(reviewId)) {
    throw new GuidedWorkerError("The Worker review changed. Refresh Setup and review it again.");
  }
  if (await present(target.destination)) {
    const observed = await readPublished(state, target);
    if (observed.reviewId === reviewId && observed.status === "ready") return observed;
    throw new GuidedWorkerError(observed.problem ?? "The Worker review changed. Refresh Setup and review it again.");
  }
  const source = await sourceChoice(root, state, target, useAxiom);
  if (source?.reviewId !== reviewId) throw new GuidedWorkerError("The Worker review changed. Refresh Setup and review it again.");
  const { choice } = source;
  if (state.sharedCodexHome) {
    const catalog = await codexModels();
    if (!catalog?.live || !catalog.models.some(({ id }) => id === choice.model.default) ||
        !await sharedCodexProfileReady(state, target.binary, workerProfile)) throw new GuidedWorkerError(repairedConnection);
  } else {
    const tested = await probeExistingHermes(choice, undefined, fetch).catch(() => undefined);
    if (tested?.status !== "usable") throw new GuidedWorkerError(repairedConnection);
  }

  const stage = await mkdtemp(join(target.runtimeHome, ".praxis-guided-"));
  try {
    const endpoint = mcpEndpoint(state);
    await installWorkerProfile(stage, target.name, target.binary, endpoint, undefined, false, { prepared: true });
    const directory = join(stage, "profiles", target.name);
    const native = hermesCommand(target.binary, stage);
    const model = { ...choice.model, ...(choice.key && { api_key: "${PRAXIS_MODEL_KEY}" }) };
    const values = [`PRAXIS_MCP_TOKEN=${randomBytes(32).toString("base64url")}`];
    if (choice.key) values.push(`PRAXIS_MODEL_KEY=${JSON.stringify(choice.key)}`);
    const environment = join(directory, ".env");
    const template = await readLocalFile(environment);
    if (template && Object.keys(parseEnv(template)).length) throw new GuidedWorkerError("Hermes seeded unexpected Worker credentials. Retry Setup.");
    await writeLocalFile(environment, [template?.trimEnd(), ...values, ""].filter((value) => value !== undefined).join("\n"));
    await configureProfileModel(native, target.name, { model, effort: choice.effort });
    if (state.sharedCodexHome) {
      await native(["-p", target.name, "config", "set", "auth.adopt_external_logins", "false"]);
      await markSharedCodexProfile(state, directory);
    }
    if (useAxiom) await activatePolicy(native, directory, target.name);
    const receipt = { reviewId, model: model.default, provider: model.provider };
    const scope = await receiptScope(directory);
    await writeFile(join(directory, receiptName), JSON.stringify({ ...receipt,
      seal: seal(state, [target.name, target.destination, reviewId, receipt.model, receipt.provider, scope]),
    }), { flag: "wx", mode: 0o600 });
    if ((await sourceChoice(root, state, target, useAxiom))?.reviewId !== reviewId ||
        !await isPhysicalPath(target.profiles) || await present(target.destination)) {
      throw new GuidedWorkerError("The Worker review changed. Refresh Setup and review it again.");
    }
    // Both locations are on the same volume. Only publish the fully prepared profile and its ownership receipt.
    await rename(directory, target.destination);
  } finally {
    if (relative(target.runtimeHome, dirname(stage)) === "" && await isPhysicalPath(stage).catch(() => false)) {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return readPublished(state, target);
}
