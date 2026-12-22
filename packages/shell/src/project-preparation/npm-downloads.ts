import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { gitDirectoryAnchor } from "../git-layout.js";
import { npmInstallDirectory } from "./npm-inventory.js";
import { publishedDownloads } from "./cache.js";
import type { Worker } from "./models/project-preparation.model.js";

// New dependency trees can contain tens of thousands of files. On compressed NTFS
// checkouts, choose uncompressed storage only for a new, empty private install root.
export async function freshWindowsNpmDirectory(checkout: string, budgetMs: number) {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !isAbsolute(root)) return;
  const target = join(checkout, npmInstallDirectory);
  if (await realpath(checkout) !== checkout) throw new Error("The worker checkout changed.");
  await mkdir(target, { mode: 0o700 });
  const anchor = await gitDirectoryAnchor(target);
  const verify = async () => {
    if (!anchor || await realpath(target) !== target || (await lstat(target)).isSymbolicLink() ||
        await gitDirectoryAnchor(target) !== anchor) throw new Error("The new dependency directory changed.");
  };
  await verify();
  try {
    await promisify(execFile)(join(root, "System32", "compact.exe"), ["/U", "/Q", target], {
      windowsHide: true, timeout: Math.min(budgetMs, 5_000), maxBuffer: 8_192, env: { SystemRoot: root },
    });
  } catch { /* Compression can be unsupported. npm still owns its normal frozen install. */ }
  await verify();
}

export function priorNpmRevisions(source: Worker["source"], records: Worker[]): string[] {
  const prior = new Set<string>();
  for (let i = records.length - 1; i >= 0 && prior.size < 8; i--) {
    const { source: old, preparation, projectReadiness } = records[i];
    if (preparation !== "ready" || projectReadiness?.status !== "prepared" || projectReadiness.manager !== "npm" ||
        old.workspaceId !== source.workspaceId || old.repositoryId !== source.repositoryId || old.checkoutId !== source.checkoutId ||
        old.repositoryAnchor !== source.repositoryAnchor || old.checkoutAnchor !== source.checkoutAnchor ||
        old.checkoutRootAnchor !== source.checkoutRootAnchor || old.revision === source.revision) continue;
    prior.add(old.revision);
  }
  return [...prior];
}

// npm 11.19.1 looks up locked archives by digest in cacache content-v2. Never carry over
// indexes, npm configuration, hook results or node_modules from another revision.
function lockedDigests(lock: string) {
  const digests = new Set<string>();
  for (const entry of Object.values(JSON.parse(lock).packages) as { resolved?: string; integrity?: string }[]) {
    if (typeof entry?.resolved !== "string" || !/^https?:\/\//i.test(entry.resolved) || typeof entry.integrity !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) continue;
    digests.add(Buffer.from(entry.integrity.slice(7), "base64").toString("hex"));
    if (digests.size === 2048) break;
  }
  return digests;
}

async function verifiedArchive(file: string, digest: string, remaining: number) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size === 0 || info.size > Math.min(64 * 1024 * 1024, remaining)
        || await realpath(file) !== file) return;
    const bytes = await readFile(file);
    if (bytes.length === info.size && createHash("sha512").update(bytes).digest("hex") === digest) return bytes;
  } catch { /* Missing or unusable input is an ordinary cache miss. */ }
}

export async function seedNpmDownloads(cache: string, downloads: string, lock: string, keys: string[], budgetMs: number) {
  // Leave at least four fifths of the remaining budget for the real install, hooks and browser checks.
  const deadline = performance.now() + Math.min(40_000, Math.floor(budgetMs / 5));
  let remaining = 256 * 1024 * 1024;
  let reused = 0;
  for (const key of keys) {
    if (performance.now() >= deadline) break;
    const source = await publishedDownloads(cache, key);
    if (!source) continue;
    for (const digest of lockedDigests(lock)) {
      if (remaining <= 0 || performance.now() >= deadline) break;
      const path = join("_cacache", "content-v2", "sha512", digest.slice(0, 2), digest.slice(2, 4), digest.slice(4));
      const bytes = await verifiedArchive(join(source, path), digest, remaining);
      if (!bytes) continue;
      const target = join(downloads, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      if (await realpath(dirname(target)) !== dirname(target)) throw new Error("The private download directory changed.");
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      remaining -= bytes.length;
      reused++;
    }
    break;
  }
  return reused;
}
