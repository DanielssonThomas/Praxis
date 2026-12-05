import { lstat, realpath, rmdir, statfs, unlink } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { gitDirectoryAnchor, isWithin, rejectRedirects } from "../git-layout.js";
import { absentNpmInstall, captureNpmInventory, identifyNpmEntry, npmInstallDirectory } from "./npm-inventory.js";

type Inventory = Awaited<ReturnType<typeof captureNpmInventory>>;
type Entry = Inventory["entries"][number];

function sameEntry(current: Entry, expected: Entry) {
  return current.kind === expected.kind && current.identity === expected.identity && current.logicalBytes === expected.logicalBytes;
}

async function availableBytes(path: string) {
  try {
    const info = await statfs(path, { bigint: true });
    const bytes = Number(info.bavail * info.bsize);
    return Number.isSafeInteger(bytes) ? bytes : undefined;
  } catch { return undefined; }
}

export async function planNpmCleanup(checkout: string, lockfile: unknown, original: Inventory, phase: "ready" | "deleting") {
  const root = join(checkout, npmInstallDirectory);
  const volume = parse(checkout).root;
  if (phase === "deleting" && await absentNpmInstall(checkout)) {
    return { async apply(authorize: () => Promise<void>, currentScope?: () => void) {
      await authorize();
      currentScope?.();
      if (!await absentNpmInstall(checkout)) throw new Error("A dependency root was created after cleanup.");
      return { removedLogicalBytes: 0, volume };
    } };
  }
  const current = await captureNpmInventory(checkout, lockfile, 18_000);
  const expected = new Map(original.entries.map((entry) => [entry.path, entry]));
  if (original.version !== 1 || current.rootIdentity !== original.rootIdentity || expected.size !== original.entries.length ||
      (phase === "ready" && current.entries.length !== expected.size) ||
      current.entries.some((entry) => {
        const prior = expected.get(entry.path);
        return !prior || !sameEntry(entry, prior);
      })) throw new Error("The npm inventory changed after approved preparation.");
  const { dev } = await lstat(root, { bigint: true });

  return { async apply(authorize: () => Promise<void>, currentScope?: () => void) {
    await authorize();
    if (original.rootIdentity !== await gitDirectoryAnchor(root) || await realpath(root) !== root) {
      throw new Error("The npm install root changed before cleanup.");
    }
    const before = await availableBytes(checkout);
    const deadline = performance.now() + 22_000;
    let activeParent = "";
    let checked = 0;
    const verify = async (entry: Entry) => {
      if (performance.now() >= deadline) throw new Error("The npm cleanup reached its time limit.");
      if (checked++ % 128 === 0) currentScope?.();
      const path = join(root, entry.path);
      if (path === root || !isWithin(root, path)) throw new Error("An npm cleanup entry left its root.");
      const parent = dirname(path);
      if (parent !== activeParent) {
        await rejectRedirects(parent);
        const parentEntry = parent === root ? undefined : expected.get(parent.slice(root.length + 1).replaceAll("\\", "/"));
        const anchor = parent === root ? original.rootIdentity : parentEntry?.kind === "directory" ? parentEntry.identity : undefined;
        if (!anchor || anchor !== await gitDirectoryAnchor(parent)) throw new Error("A parent npm directory changed before cleanup.");
        activeParent = parent;
      }
      const fresh = await identifyNpmEntry(checkout, root, entry.path, dev, lockfile);
      if (!sameEntry(fresh, entry)) throw new Error("An npm file or link changed before cleanup.");
      return path;
    };

    // The local npm command links can point to files inside the install. Unlink them while their targets still exist.
    for (const entry of current.entries) if (entry.kind === "link") await unlink(await verify(entry));
    for (const entry of current.entries) if (entry.kind === "file") await unlink(await verify(entry));
    for (const entry of [...current.entries].reverse()) if (entry.kind === "directory") await rmdir(await verify(entry));
    currentScope?.();
    if (original.rootIdentity !== await gitDirectoryAnchor(root)) throw new Error("The remaining npm root changed during cleanup.");
    await rmdir(root);
    const after = await availableBytes(checkout);
    return { removedLogicalBytes: current.logicalBytes, removedAllocatedBytes: current.allocatedBytes, volume,
      ...(before !== undefined && after !== undefined && { beforeFreeBytes: before, afterFreeBytes: after }) };
  } };
}
