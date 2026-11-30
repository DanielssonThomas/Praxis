import type { BigIntStats } from "node:fs";
import { link, lstat, mkdir, opendir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { rejectRedirects } from "../git-layout.js";

type Directory = { source: string; target: string; original: BigIntStats; owned: BigIntStats };
type Binary = { source: string; target: string; original: BigIntStats };

function sameFile(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function unchanged(file: BigIntStats, original: BigIntStats) {
  return file.isFile() && file.nlink === 2n && sameFile(file, original) &&
    file.size === original.size && file.mtimeNs === original.mtimeNs;
}

/** Chromium needs a physically short path for its subprocesses. The source belongs to this worker only. */
export class WorkerBrowserBinaries {
  private readonly directories: Directory[] = [];
  private readonly files: Binary[] = [];
  private remaining = 24_000;

  constructor(private readonly source: string, readonly path: string) {}

  async prepare() {
    await rejectRedirects(this.source);
    await this.addDirectory(this.source, this.path, 0);
  }

  private async addDirectory(source: string, target: string, depth: number): Promise<void> {
    const original = await lstat(source, { bigint: true });
    if (!original.isDirectory() || depth > 24) throw new Error("The browser directory cannot be qualified.");
    await mkdir(target, { mode: 0o700 });
    const owned = await lstat(target, { bigint: true });
    if (!owned.isDirectory()) throw new Error("The short browser directory changed during creation.");
    this.directories.push({ source, target, original, owned });
    if (owned.dev !== original.dev) throw new Error("The worker browser files require a local shared volume.");
    for await (const entry of await opendir(source)) {
      if (--this.remaining < 0) throw new Error("The worker browser directory exceeds supported contents.");
      const from = join(source, entry.name);
      const to = join(target, entry.name);
      if (entry.isDirectory()) {
        await this.addDirectory(from, to, depth + 1);
      } else {
        const file = await lstat(from, { bigint: true });
        if (!file.isFile() || file.nlink !== 1n) throw new Error("The worker browser directory contains shared or redirected files.");
        await link(from, to);
        this.files.push({ source: from, target: to, original: file });
        if (!unchanged(await lstat(to, { bigint: true }), file)) throw new Error("The worker browser binary changed during staging.");
      }
    }
  }

  async check() {
    await rejectRedirects(this.path);
    await rejectRedirects(this.source);
    for (const directory of this.directories) {
      const [source, target] = await Promise.all([lstat(directory.source, { bigint: true }), lstat(directory.target, { bigint: true })]);
      if (!source.isDirectory() || !target.isDirectory() || !sameFile(source, directory.original) || !sameFile(target, directory.owned)) {
        throw new Error("The qualified browser directory changed.");
      }
    }
    for (const file of this.files) {
      const [source, target] = await Promise.all([lstat(file.source, { bigint: true }), lstat(file.target, { bigint: true })]);
      if (!unchanged(source, file.original) || !unchanged(target, file.original)) throw new Error("The qualified browser binary changed.");
    }
  }

  async release() {
    if (!this.directories.length) return;
    try {
      await rejectRedirects(this.path);
      for (const directory of this.directories) {
        const entry = await lstat(directory.target, { bigint: true });
        if (!entry.isDirectory() || !sameFile(entry, directory.owned)) return;
      }
    } catch { return; }
    for (const file of this.files) {
      try {
        const entry = await lstat(file.target, { bigint: true });
        if (entry.isFile() && sameFile(entry, file.original)) await unlink(file.target);
      } catch { /* Preserve entries that cannot be tied to this staging operation. */ }
    }
    for (const directory of [...this.directories].reverse()) {
      await rmdir(directory.target).catch(() => {});
    }
  }
}
