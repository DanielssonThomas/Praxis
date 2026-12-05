import { lstat, opendir, realpath, statfs } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { OperationalStore } from "@praxis/state";
import type { WorkspaceId } from "@praxis/contracts";
import { readGitMetadata, rejectRedirects } from "./git-layout.js";

type Ledger = OperationalStore["workspaces"]["storage"];
type Target = Parameters<Ledger["begin"]>[2][number];
type Owner = ReturnType<OperationalStore["workerWorktrees"]["list"]>[number]["record"];

const areas = ["worktrees", "artifacts", "cache"] as const;
const targetLimit = 256;
const measurementLimit = 80_000;
const msPerObservation = 10_000;

function safeName(name: string) {
  return /^[^\\/:\p{Cc}]+$/u.test(name) && name !== "." && name !== ".." && name.length <= 255;
}

export async function readWorkspaceStoragePolicy(ledger: Ledger, database: string) {
  const local = join(dirname(database), "workspace-storage-policy.json");
  const content = await readGitMetadata(local, 8_192);
  return ledger.policy(content === undefined ? { schemaVersion: 1 } : JSON.parse(content));
}

export function settledRetentionElapsed(days: number, endedAt: string | undefined, now = Date.now()) {
  if (days === 0) return true;
  const ended = endedAt === undefined ? Number.NaN : Date.parse(endedAt);
  return Number.isFinite(ended) && now - ended >= days * 86_400_000;
}

async function volumeAvailable(root: string) {
  try {
    const stat = await statfs(root, { bigint: true });
    const value = Number(stat.bavail * stat.bsize);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch { return null; }
}

async function validationProtection(entry: string): Promise<Target["protection"]> {
  try {
    await rejectRedirects(entry);
    const raw = await readGitMetadata(join(entry, "receipt.json"), 256_000);
    return raw && JSON.parse(raw)?.status === "failed" ? "protected" : "unknown";
  } catch { return "unknown"; }
}

async function inventory(root: string, workspaceId: WorkspaceId, owners: Owner[]) {
  const managed = join(root, "praxis");
  await rejectRedirects(managed);
  const knownWorkers = new Map(owners.filter(({ source }) => source.workspaceId === workspaceId)
    .map((owner) => [owner.path, owner]));
  const targets: Target[] = [];
  let incomplete = 0;
  const deadline = performance.now() + msPerObservation;

  for (const area of areas) {
    const directory = join(managed, area);
    try {
      await rejectRedirects(directory);
      for await (const entry of await opendir(directory)) {
        if (targets.length >= targetLimit || performance.now() >= deadline) {
          incomplete++;
          break;
        }
        if (!safeName(entry.name) || (!entry.isDirectory() && !entry.isFile())) { incomplete++; continue; }
        const path = join(directory, entry.name);
        let protection: Target["protection"] = "protected";
        if (area === "worktrees") {
          const owner = knownWorkers.get(path);
          if (!owner || owner.source.workspaceRoot !== root || owner.source.worktreeRoot !== directory ||
              !owner.staged || ["unverified", "removing", "removed"].includes(owner.retention)) protection = "unknown";
        } else if (area === "artifacts" && /^checks-[a-zA-Z0-9]+$/.test(entry.name)) {
          protection = await validationProtection(path);
        }
        targets.push({ area, name: entry.name, protection });
      }
    } catch { incomplete++; }
  }
  return { targets, incomplete };
}

async function measure(root: string, target: Target) {
  if (!safeName(target.name)) return { bytes: 0, complete: false };
  const directory = join(root, "praxis", target.area);
  const path = join(directory, target.name);
  if (relative(directory, path) !== target.name) return { bytes: 0, complete: false };
  let logicalBytes = 0;
  let entries = 0;
  const deadline = performance.now() + msPerObservation;
  async function visit(candidate: string, depth: number) {
    if (++entries > measurementLimit || performance.now() >= deadline || depth > 64) {
      throw new Error("The observation reached its collection limit.");
    }
    const info = await lstat(candidate);
    if (info.isSymbolicLink() && depth > 0) return;
    if (info.isFile()) {
      if (!Number.isSafeInteger(logicalBytes + info.size)) throw new Error("The byte count exceeds its supported range.");
      logicalBytes += info.size;
      return;
    }
    if (!info.isDirectory() || await realpath(candidate) !== candidate) {
      throw new Error("The managed observation contains an unsupported path.");
    }
    for await (const entry of await opendir(candidate)) {
      if (!safeName(entry.name)) throw new Error("The managed observation contains an unsupported name.");
      await visit(join(candidate, entry.name), depth + 1);
    }
  }
  try {
    await rejectRedirects(directory);
    if (await realpath(directory) !== directory) return { bytes: 0, complete: false };
    await visit(path, 0);
    return { bytes: logicalBytes, complete: true };
  } catch {
    return { bytes: logicalBytes, complete: false };
  }
}

export async function observeWorkspaceStorage(ledger: Ledger, database: string, workspaceId: WorkspaceId,
  listOwners: () => Owner[], verifyAuthority: () => Promise<unknown>, refresh: boolean) {
  const { root, binding } = ledger.scope(workspaceId);
  let progress = ledger.next(workspaceId, binding);
  if (!progress || (!progress.target && refresh)) {
    const policy = await readWorkspaceStoragePolicy(ledger, database);
    const { targets, incomplete } = await inventory(root, workspaceId, listOwners());
    const available = await volumeAvailable(root);
    await verifyAuthority();
    ledger.begin(workspaceId, binding, targets, incomplete, policy, available, refresh);
    progress = ledger.next(workspaceId, binding);
  }
  if (progress?.target) {
    const measured = await measure(root, progress.target);
    const available = await volumeAvailable(root);
    await verifyAuthority();
    ledger.record(workspaceId, binding, progress.id, progress.cursor, measured.bytes, measured.complete, available);
  }
  return ledger.inspect(workspaceId);
}
