import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, realpath, statfs } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { OperationalStore } from "@praxis/state";
import type { WorkspaceId } from "@praxis/contracts";
import { readGitMetadata, rejectRedirects } from "./git-layout.js";

type Ledger = OperationalStore["workspaces"]["storage"];
type Target = Parameters<Ledger["begin"]>[2][number];
type Owner = ReturnType<OperationalStore["workerWorktrees"]["list"]>[number]["record"];
type Measurement = NonNullable<NonNullable<ReturnType<Ledger["next"]>>["measurement"]>;
type Frame = Measurement["frames"][number];
type MeasurementResult = Parameters<Ledger["record"]>[5];
type MeasurementIssue = NonNullable<Measurement["issue"]>;

const areas = ["worktrees", "artifacts", "cache"] as const;
const targetLimit = 256;
const entriesPerObservation = 12_000;
const entriesPerDirectory = 8_192;
const cachedDirectories = 8;
const maxDepth = 64;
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

function directoryStamp(info: BigIntStats) {
  if (!info.isDirectory() || !info.ino) throw new Error("The observation directory could not be verified.");
  return createHash("sha256").update([info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs].join("/")).digest("hex");
}

async function verifyDirectory(path: string, expectedStamp: string) {
  if (await realpath(path) !== path || directoryStamp(await lstat(path, { bigint: true })) !== expectedStamp) {
    throw new MeasurementError("changed");
  }
}

class MeasurementError extends Error {
  constructor(readonly issue: MeasurementIssue) { super(issue); }
}

const timeBudgetReached = Symbol("workspace storage time budget");
async function directoryNames(path: string, expectedStamp: string, deadline: number) {
  await verifyDirectory(path, expectedStamp);
  const names: string[] = [];
  for await (const entry of await opendir(path, { bufferSize: 128 })) {
    if (performance.now() >= deadline) throw timeBudgetReached;
    if (names.length >= entriesPerDirectory || !safeName(entry.name)) {
      throw new MeasurementError("limit");
    }
    names.push(entry.name);
  }
  await verifyDirectory(path, expectedStamp);
  return names.sort();
}

async function measure(root: string, target: Target, previous: Measurement | undefined,
  entryBudget: number): Promise<MeasurementResult> {
  let bytes = previous?.bytes ?? 0;
  let issue = previous?.issue ?? null;
  const incomplete = (problem: MeasurementIssue = "unavailable") => ({ bytes: previous?.bytes ?? 0, issue: problem });
  if (!safeName(target.name)) return incomplete();
  const directory = join(root, "praxis", target.area);
  const path = join(directory, target.name);
  if (relative(directory, path) !== target.name) return incomplete();
  const deadline = performance.now() + msPerObservation;
  const frames: Frame[] = previous?.frames.map((frame) => ({ ...frame })) ?? [];
  const paths = [path];
  const listings = new Map<Frame, { names: string[]; next: number }>();
  async function checkpoint() {
    for (const [index, frame] of frames.entries()) await verifyDirectory(paths[index], frame.stamp);
    return { pending: { bytes, issue, frames } };
  }
  let visited = 0;
  function recordFile(size: bigint) {
    const total = bytes + Number(size);
    if (!Number.isSafeInteger(total)) throw new MeasurementError("limit");
    bytes = total;
  }
  async function listing(frame: Frame, current: string) {
    const cached = listings.get(frame);
    if (cached) return cached;
    const names = await directoryNames(current, frame.stamp, deadline);
    const after = frame.after;
    const position = after === null ? 0 : names.findIndex((name) => name > after);
    const read = { names, next: position === -1 ? names.length : position };
    if (listings.size >= cachedDirectories) {
      const oldest = listings.keys().next();
      if (!oldest.done) listings.delete(oldest.value);
    }
    listings.set(frame, read);
    return read;
  }
  try {
    await rejectRedirects(directory);
    if (await realpath(directory) !== directory) return incomplete();
    if (!previous) {
      const info = await lstat(path, { bigint: true });
      if (info.isFile()) {
        recordFile(info.size);
        return { bytes, issue: null };
      }
      frames.push({ name: null, stamp: directoryStamp(info), after: null });
    } else {
      let current = path;
      for (const frame of frames) {
        if (frame.name !== null) {
          current = join(current, frame.name);
          paths.push(current);
        }
        await verifyDirectory(current, frame.stamp);
      }
    }
    while (frames.length) {
      if (visited >= entryBudget || performance.now() >= deadline) return visited ? await checkpoint() : incomplete("limit");
      const frame = frames.at(-1)!;
      const current = paths.at(-1)!;
      const list = await listing(frame, current);
      const name = list.names[list.next++];
      if (name === undefined) {
        await verifyDirectory(current, frame.stamp);
        listings.delete(frame);
        frames.pop();
        paths.pop();
        continue;
      }
      frame.after = name;
      visited++;
      const child = join(current, name);
      const info = await lstat(child, { bigint: true }).catch(() => undefined);
      if (info?.isFile()) recordFile(info.size);
      else if (info?.isDirectory() && frames.length <= maxDepth) {
        frames.push({ name, stamp: directoryStamp(info), after: null });
        paths.push(child);
      } else if (!info?.isSymbolicLink()) issue ??= info?.isDirectory() ? "limit" : "unavailable";
    }
    return { bytes, issue };
  } catch (error) {
    const explain = (cause: unknown) => incomplete(cause instanceof MeasurementError ? cause.issue
      : cause === timeBudgetReached ? "limit" : "unavailable");
    return error === timeBudgetReached && visited > 0 ? checkpoint().catch(explain) : explain(error);
  }
}

export class WorkspaceObservationChanged extends Error {}

export async function observeWorkspaceStorage(ledger: Ledger, database: string, workspaceId: WorkspaceId,
  listOwners: () => Owner[], verifyAuthority: () => Promise<unknown>, refresh: boolean,
  { entriesPerPass = entriesPerObservation, requireAdvance = false }: { entriesPerPass?: number; requireAdvance?: boolean } = {}) {
  const { root, binding } = ledger.scope(workspaceId);
  let progress = ledger.next(workspaceId, binding);
  if (!progress || (!progress.target && refresh)) {
    const policy = await readWorkspaceStoragePolicy(ledger, database);
    const { targets, incomplete } = await inventory(root, workspaceId, listOwners());
    const available = await volumeAvailable(root);
    await verifyAuthority();
    const begun = ledger.begin(workspaceId, binding, targets, incomplete, policy, available, refresh,
      requireAdvance ? progress?.id ?? null : undefined);
    if (requireAdvance && !begun) throw new WorkspaceObservationChanged();
    progress = ledger.next(workspaceId, binding);
  }
  if (progress?.target) {
    const measured = await measure(root, progress.target, progress.measurement, entriesPerPass);
    const available = await volumeAvailable(root);
    await verifyAuthority();
    const recorded = ledger.record(workspaceId, binding, progress.id, progress.cursor, progress.measurement?.revision ?? 0, measured, available);
    if (requireAdvance && !recorded) throw new WorkspaceObservationChanged();
  }
  return ledger.inspect(workspaceId);
}
