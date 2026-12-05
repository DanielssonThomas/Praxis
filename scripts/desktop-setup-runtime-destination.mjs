import { createHmac, timingSafeEqual } from "node:crypto";
import { lstatSync, realpathSync, statfsSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { windowsWorkerArchivePins, withVerifiedSetupArchive, WorkerRuntimeStageError } from "./desktop-setup-downloads.mjs";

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

function runtimeReview(root, state, destination, archiveSource) {
  installation(root, state);
  const available = freeSpace(destination);
  const content = Buffer.from(JSON.stringify({ destination, archiveSource, expiresAt: Date.now() + reviewLifetime }), "utf8").toString("base64url");
  return {
    directory: destination.directory,
    ...(archiveSource && { archiveDirectory: archiveSource.folder.directory, archiveFiles: Object.keys(windowsWorkerArchivePins) }),
    availableBytes: String(available),
    requiredBytes: String(requiredBytes),
    temporaryPeakBytes: String(temporaryPeakBytes),
    approval: available >= temporaryPeakBytes ? content + "." + sign(root, state, "review", content) : null,
  };
}

export async function reviewWorkerRuntimeDestination(root, state, path) {
  return runtimeReview(root, state, directoryIdentity(path));
}

function containsDirectory(parent, child) {
  const path = relative(parent.directory, child.directory);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

function archiveIdentity(folder, name) {
  const path = join(folder.directory, name);
  try {
    const file = lstatSync(path, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || !file.ino || String(file.dev) !== folder.identity[0] ||
        realpathSync.native(path) !== path) throw new Error();
    return [name, file.dev, file.ino, file.size, file.birthtimeNs, file.mtimeNs, file.ctimeNs].map(String);
  } catch (error) {
    if (error?.code === "ENOENT") throw new WorkerRuntimeStageError("The reviewed archive folder is missing " + name + ".", "missingArchive");
    throw new WorkerRuntimeStageError("The reviewed archive folder does not contain a verified physical " + name + " file.");
  }
}

function verifyArchiveSource(source) {
  matchingDirectory(source.folder);
  const current = Object.keys(windowsWorkerArchivePins).map(name => archiveIdentity(source.folder, name));
  if (JSON.stringify(current) !== JSON.stringify(source.entries)) {
    throw new WorkerRuntimeStageError("The reviewed archive files changed. Select the local archive folder again.");
  }
}

export async function reviewWorkerRuntimeArchiveSource(root, state, targetApproval, path) {
  const { archiveSource: ignored, ...destination } = await approveWorkerRuntimeDestination(root, state, targetApproval);
  const folder = directoryIdentity(path);
  if (containsDirectory(folder, destination) || containsDirectory(destination, folder)) {
    throw new WorkerRuntimeStageError("Choose separate folders for the local archives and runtime destination.", "overlappingFolders");
  }
  const archiveSource = { folder, entries: Object.keys(windowsWorkerArchivePins).map(name => archiveIdentity(folder, name)) };
  const verify = () => verifyArchiveSource(archiveSource);
  for (const [name, pin] of Object.entries(windowsWorkerArchivePins)) {
    if (!await withVerifiedSetupArchive(join(folder.directory, name), pin.limit, pin.sha256, verify)) {
      throw new WorkerRuntimeStageError("The reviewed " + name + " archive did not match its pinned checksum.", "invalidArchive");
    }
  }
  verify();
  return runtimeReview(root, state, destination, archiveSource);
}

export function reviewedRuntimeArchives(source) {
  if (!source) return;
  verifyArchiveSource(source);
  return (name) => {
    if (!Object.hasOwn(windowsWorkerArchivePins, name)) return;
    return { archive: join(source.folder.directory, name), verifyOwner: () => verifyArchiveSource(source) };
  };
}

export async function approveWorkerRuntimeDestination(root, state, token) {
  if (typeof token !== "string" || token.length > 12_288) throw new Error("Choose the runtime folder again before approving.");
  const [content, proof, extra] = token.split(".");
  if (extra !== undefined || !hasSignature(root, state, "review", content, proof)) {
    throw new Error("The runtime destination approval does not match this installation.");
  }
  const { destination, archiveSource, expiresAt } = JSON.parse(Buffer.from(content, "base64url").toString("utf8"));
  if (Date.now() > expiresAt) throw new Error("The runtime destination review expired. Choose the folder again.");
  if (freeSpace(destination) < temporaryPeakBytes) throw new Error("The selected runtime volume no longer has enough installation space.");
  if (archiveSource) verifyArchiveSource(archiveSource);
  return archiveSource ? { ...destination, archiveSource } : destination;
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
