import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { OperationalStore } from "@praxis/state";
import { gitDirectoryAnchor, isWithin, rejectRedirects } from "../git-layout.js";

type Inventory = Parameters<OperationalStore["workerWorktrees"]["npmInstalls"]["record"]>[2];
type Entry = Inventory["entries"][number];
const limits = { entries: 49_000, depth: 32, names: 1_536_000, logicalBytes: 2 * 1_024 ** 3 };
export const npmInstallDirectory = "node_modules";

function identity(values: (string | bigint)[]) {
  return createHash("sha256").update(JSON.stringify(values.map(String))).digest("hex");
}

function fileIdentity(info: BigIntStats, extra?: string) {
  return identity([info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size, extra ?? ""]);
}

function approvedWorkspaceLink(lockfile: unknown, path: string): string | undefined {
  const { packages } = (lockfile ?? {}) as { packages?: Record<string, { link?: boolean; resolved?: unknown }> };
  const entry = packages?.[`${npmInstallDirectory}/${path}`];
  if (entry?.link === true && typeof entry.resolved === "string") return entry.resolved;
}

export async function absentNpmInstall(checkout: string) {
  const root = join(checkout, npmInstallDirectory);
  try { await lstat(root); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

export async function identifyNpmEntry(checkout: string, root: string, path: string, device: bigint, lockfile: unknown): Promise<Entry> {
  const absolute = join(root, path);
  if (absolute === root || !isWithin(root, absolute)) throw new Error("An npm inventory entry left its physical root.");
  const info = await lstat(absolute, { bigint: true });
  if (info.ino === 0n || info.dev !== device) throw new Error("An npm inventory entry has an unverified physical identity.");
  if (info.isDirectory()) {
    if (await realpath(absolute) !== absolute) throw new Error("The npm directory redirects outside its recorded identity.");
    const anchor = await gitDirectoryAnchor(absolute);
    if (!anchor) throw new Error("The npm directory has no physical identity.");
    return { path, kind: "directory", identity: anchor };
  }
  // Shared hardlinks always retain both names. npm copy mode here has sole file ownership.
  if (info.nlink !== 1n) throw new Error("An npm file or link is shared.");
  if (info.isSymbolicLink()) {
    const target = await realpath(absolute);
    const expected = approvedWorkspaceLink(lockfile, path);
    const localPackage = expected && target === resolve(checkout, expected) && target !== checkout && isWithin(checkout, target)
      && !isWithin(root, target) && (await lstat(target)).isDirectory();
    const localCommand = path.startsWith(".bin/") && path.split("/").length === 2 && target !== root && isWithin(root, target)
      && (await lstat(target)).isFile();
    if (!localPackage && !localCommand) throw new Error("The npm install contains an unapproved link.");
    const link = await readlink(absolute);
    return { path, kind: "link", identity: fileIdentity(info, link) };
  }
  if (!info.isFile() || info.size > BigInt(limits.logicalBytes)) throw new Error("An npm entry is not a bounded regular file.");
  const logicalBytes = Number(info.size);
  const allocatedBytes = Number(info.blocks * 512n);
  return { path, kind: "file", identity: fileIdentity(info), logicalBytes,
    ...(Number.isSafeInteger(allocatedBytes) && (logicalBytes === 0 || allocatedBytes > 0) && { allocatedBytes }) };
}

export async function captureNpmInventory(checkout: string, lockfile: unknown, budgetMs: number): Promise<Inventory> {
  const root = join(checkout, npmInstallDirectory);
  await rejectRedirects(root);
  const rootIdentity = await gitDirectoryAnchor(root);
  if (!rootIdentity || await realpath(root) !== root) throw new Error("The npm install is not a physical worker directory.");
  const { dev } = await lstat(root, { bigint: true });
  const deadline = performance.now() + budgetMs;
  const entries: Entry[] = [];
  let names = 0;
  let logicalBytes = 0;
  let allocatedBytes: number | undefined = 0;

  async function visit(parent: string, depth: number) {
    if (depth > limits.depth) throw new Error("The npm install exceeds the inventory depth.");
    for await (const entry of await opendir(join(root, parent))) {
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (entries.length >= limits.entries || performance.now() >= deadline ||
          (names += Buffer.byteLength(path)) > limits.names || /[\\:\u0000-\u001f]/u.test(entry.name)) {
        throw new Error("The npm install exceeds the inventory limits.");
      }
      const identified = await identifyNpmEntry(checkout, root, path, dev, lockfile);
      entries.push(identified);
      if (identified.kind === "directory") await visit(path, depth + 1);
      if (identified.kind !== "file") continue;
      const size = identified.logicalBytes ?? 0;
      logicalBytes += size;
      if (logicalBytes > limits.logicalBytes) throw new Error("The npm install exceeds the inventory byte limit.");
      if (allocatedBytes !== undefined && identified.allocatedBytes !== undefined) allocatedBytes += identified.allocatedBytes;
      else allocatedBytes = undefined;
    }
  }

  await visit("", 0);
  if (rootIdentity !== await gitDirectoryAnchor(root)) throw new Error("The npm install identity changed during inventory.");
  return { version: 1, rootIdentity, logicalBytes, allocatedBytes, entries };
}
