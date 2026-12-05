import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitDirectoryAnchor, readGitMetadata, rejectRedirects } from "../git-layout.js";
import { browserReceipt, qualifiedWorkerBrowsers, workerBrowserDirectory } from "./browser.js";
import { publishedDownloads } from "./cache.js";
import { inspectProject } from "./project.js";

const limit = { entries: 4_096, bytes: 1_024 ** 3, depth: 24 };

function singleFile(info: BigIntStats) {
  return info.isFile() && info.nlink === 1n && info.ino !== 0n;
}

function sameFile(current: BigIntStats, expected: BigIntStats) {
  return singleFile(current) && current.ino === expected.ino &&
    current.dev === expected.dev && current.size === expected.size && current.ctimeNs === expected.ctimeNs &&
    current.mtimeNs === expected.mtimeNs && current.birthtimeNs === expected.birthtimeNs;
}

async function hashFile(path: string, expected: BigIntStats) {
  const file = await open(path, "r");
  try {
    if (!sameFile(await file.stat({ bigint: true }), expected)) throw new Error("A browser download changed during cleanup.");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false, end: Number(expected.size) })) hash.update(chunk);
    if (!sameFile(await file.stat({ bigint: true }), expected)) throw new Error("A browser download changed during cleanup.");
    return hash.digest("hex");
  } finally { await file.close(); }
}

type Download = {
  source: string;
  sourceInfo: BigIntStats;
  target: string;
  targetInfo: BigIntStats;
};

async function directoryAnchor(path: string) {
  await rejectRedirects(path);
  const anchor = await gitDirectoryAnchor(path);
  if (!anchor || await realpath(path) !== path) throw new Error("The browser directory identity is unverified.");
  return anchor;
}

// A partial copy can remain after an interrupted cleanup. Verify every remaining file before removing anything.
export async function prepareBrowserCleanup(checkout: string, workspace: string) {
  const cache = join(workspace, "praxis", "cache");
  const target = join(checkout, workerBrowserDirectory);
  const marker = join(target, browserReceipt);
  const { parsed: { praxisPreparation } } = await inspectProject(checkout, workspace);
  const browsers = [...new Set(praxisPreparation?.browsers)];
  if (!browsers.length) return;
  const qualified = await qualifiedWorkerBrowsers(checkout, browsers, praxisPreparation?.headlessChromium === true);
  if (!qualified) return;
  const { key } = qualified;
  const source = await publishedDownloads(cache, key);
  if (!source) return;

  const downloads: Download[] = [];
  const directories: { path: string; anchor: string }[] = [];
  let entries = 0;
  let bytes = 0;
  async function inspect(local: string, shared: string, depth: number) {
    if (depth > limit.depth) throw new Error("The browser download directory exceeds the cleanup limit.");
    const anchor = await directoryAnchor(local);
    await directoryAnchor(shared);
    for await (const entry of await opendir(local)) {
      if (++entries > limit.entries) throw new Error("The browser download directory exceeds the cleanup limit.");
      if (local === target && entry.name === browserReceipt) continue;
      const child = join(local, entry.name);
      const counterpart = join(shared, entry.name);
      if (entry.isDirectory()) {
        await inspect(child, counterpart, depth + 1);
      } else {
        const [targetInfo, sourceInfo] = await Promise.all([
          lstat(child, { bigint: true }), lstat(counterpart, { bigint: true }),
        ]);
        if (!entry.isFile() || !singleFile(targetInfo) || !singleFile(sourceInfo) ||
            targetInfo.size !== sourceInfo.size || (bytes += Number(targetInfo.size)) > limit.bytes) {
          throw new Error("The worker browser download is unverified.");
        }
        const [localHash, sharedHash] = await Promise.all([hashFile(child, targetInfo), hashFile(counterpart, sourceInfo)]);
        if (localHash !== sharedHash) throw new Error("The worker browser download differs from its shared copy.");
        downloads.push({ target: child, targetInfo, source: counterpart, sourceInfo });
      }
    }
    directories.push({ path: local, anchor });
  }

  await inspect(target, source, 0);
  const markerInfo = await lstat(marker, { bigint: true });
  const root = directories.at(-1)!;
  if (!singleFile(markerInfo) || await readGitMetadata(marker, 128) !== key) return;

  return async (authorize: () => Promise<void>) => {
    if (await directoryAnchor(target) !== root.anchor || await publishedDownloads(cache, key) !== source) {
      throw new Error("The prepared browser ownership changed.");
    }
    await authorize();
    for (const download of downloads) {
      await rejectRedirects(dirname(download.target));
      await rejectRedirects(dirname(download.source));
      if (!sameFile(await lstat(download.target, { bigint: true }), download.targetInfo) ||
          !sameFile(await lstat(download.source, { bigint: true }), download.sourceInfo)) {
        throw new Error("The browser download changed during cleanup.");
      }
      await unlink(download.target);
    }
    for (const directory of directories.slice(0, -1)) {
      if (await directoryAnchor(directory.path) !== directory.anchor) throw new Error("The browser directory changed during cleanup.");
      await rmdir(directory.path);
    }
    if (await directoryAnchor(target) !== root.anchor || !sameFile(await lstat(marker, { bigint: true }), markerInfo)) {
      throw new Error("The browser receipt changed during cleanup.");
    }
    await unlink(marker);
    await rmdir(target);
  };
}
