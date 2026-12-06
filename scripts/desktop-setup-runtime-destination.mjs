import { createHmac, timingSafeEqual } from "node:crypto";
import { lstatSync, realpathSync, statfsSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

const requiredBytes = 1_100_000_000n;
const temporaryPeakBytes = 1_500_000_000n;
const reviewLifetime = 15 * 60_000;
const reviewedDirectory = /^hermes-runtime-[a-zA-Z0-9]{6}$/;
const signature = /^[a-f0-9]{64}$/;
const supported = process.platform === "win32" && process.arch === "x64";

function directoryIdentity(path) {
  if (!supported || typeof path !== "string" || path.length > 4096 || !/^[a-z]:[\\/]/i.test(path)) {
    throw new Error("Choose a local Windows drive folder for the runtime.");
  }
  const requested = resolve(path);
  const canonical = realpathSync.native(requested);
  const info = lstatSync(requested, { bigint: true });
  if (canonical.toLowerCase() !== requested.toLowerCase() || !info.isDirectory() || !info.ino || !info.dev) {
    throw new Error("Choose a physical folder without directory redirection.");
  }
  return { directory: canonical, identity: [String(info.dev), String(info.ino)] };
}

function installation(root, state) {
  if (!state?.prepared || !/^[A-Za-z0-9_-]{43}$/.test(state.operatorToken) || !state.managerProfile ||
      !Number.isSafeInteger(state.manager?.port) || typeof state.binary !== "string") {
    throw new Error("Open the prepared local connection before choosing runtime storage.");
  }
  return [hostname(), directoryIdentity(root), state.binary, state.managerProfile, state.manager.port];
}

function sign(root, state, purpose, content) {
  return createHmac("sha256", state.operatorToken).update(JSON.stringify([purpose, installation(root, state), content])).digest("hex");
}

function hasSignature(root, state, purpose, content, claimed) {
  return typeof claimed === "string" && signature.test(claimed) &&
    timingSafeEqual(Buffer.from(claimed, "hex"), Buffer.from(sign(root, state, purpose, content), "hex"));
}

function matchingDirectory(destination) {
  const current = directoryIdentity(destination.directory);
  if (JSON.stringify(current) !== JSON.stringify(destination)) {
    throw new Error("The runtime folder or its physical volume changed. Choose the folder again.");
  }
  return current;
}

function freeSpace(destination) {
  const info = statfsSync(destination.directory, { bigint: true });
  matchingDirectory(destination);
  if (info.bsize <= 0n || info.bavail < 0n) throw new Error("Praxis could not verify space on the selected runtime volume.");
  return info.bsize * info.bavail;
}

export async function reviewWorkerRuntimeDestination(root, state, path) {
  installation(root, state);
  const destination = directoryIdentity(path);
  const available = freeSpace(destination);
  const content = Buffer.from(JSON.stringify({ destination, expiresAt: Date.now() + reviewLifetime }), "utf8").toString("base64url");
  return {
    directory: destination.directory,
    availableBytes: String(available),
    requiredBytes: String(requiredBytes),
    temporaryPeakBytes: String(temporaryPeakBytes),
    approval: available >= temporaryPeakBytes ? content + "." + sign(root, state, "review", content) : null,
  };
}

export async function approveWorkerRuntimeDestination(root, state, token) {
  if (typeof token !== "string" || token.length > 12_288) throw new Error("Choose the runtime folder again before approving.");
  const [content, proof, extra] = token.split(".");
  if (extra !== undefined || !hasSignature(root, state, "review", content, proof)) {
    throw new Error("The runtime destination approval does not match this installation.");
  }
  const { destination, expiresAt } = JSON.parse(Buffer.from(content, "base64url").toString("utf8"));
  if (Date.now() > expiresAt) throw new Error("The runtime destination review expired. Choose the folder again.");
  if (freeSpace(destination) < temporaryPeakBytes) throw new Error("The selected runtime volume no longer has enough installation space.");
  return destination;
}

export function externalRuntimeStageRecord(root, state, destination, folder, binary = null) {
  const stage = { destination, folder: directoryIdentity(folder), binary };
  checkStageDirectory(stage);
  return { schemaVersion: 2, ...stage, proof: sign(root, state, "stage", stage) };
}

export function readExternalRuntimeStage(root, state, record) {
  const { destination, folder, binary } = record ?? {};
  const stage = { destination, folder, binary };
  if (record?.schemaVersion !== 2 || !hasSignature(root, state, "stage", stage, record.proof)) {
    throw new Error("The external runtime receipt could not be verified.");
  }
  checkStageDirectory(stage);
  return stage;
}

function checkStageDirectory({ destination, folder, binary }) {
  matchingDirectory(destination);
  matchingDirectory(folder);
  if (dirname(folder.directory) !== destination.directory || !reviewedDirectory.test(basename(folder.directory)) ||
      destination.identity[0] !== folder.identity[0]) throw new Error("The runtime candidate is outside its reviewed destination.");
  if (binary !== null) {
    const child = typeof binary === "string" && isAbsolute(binary) ? relative(folder.directory, binary) : "";
    if (!child || isAbsolute(child) || child === ".." || child.startsWith(".." + sep) ||
        realpathSync.native(binary) !== binary || !lstatSync(binary).isFile()) {
      throw new Error("The runtime launcher is outside its exact candidate folder.");
    }
  }
}
