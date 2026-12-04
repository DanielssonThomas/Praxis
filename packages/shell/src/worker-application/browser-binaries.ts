import { createHash } from "node:crypto";
import { constants, createReadStream, type BigIntStats } from "node:fs";
import { copyFile, link, lstat, mkdir, opendir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { rejectRedirects } from "../git-layout.js";

type Directory = { source: string; target: string; original: BigIntStats; owned: BigIntStats };
type Binary = { source: string; target: string; original: BigIntStats; owned: BigIntStats };

function sameFile(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function unchanged(file: BigIntStats, original: BigIntStats) {
  return file.isFile() && sameFile(file, original) &&
    file.size === original.size && file.mtimeNs === original.mtimeNs;
}

async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Chromium needs a physically short path for its subprocesses. The source belongs to this worker only. */
export class WorkerBrowserBinaries {
  private readonly directories: Directory[] = [];
  private readonly files: Binary[] = [];
  private remaining = 24_000;

  constructor(private readonly source: string, readonly path: string, private readonly independent = false) {}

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
        await this.addFile(from, to);
      }
    }
  }

  private async addFile(source: string, target: string) {
    const original = await lstat(source, { bigint: true });
    if (!original.isFile()) throw new Error("The worker browser directory contains a redirected file.");
    const independent = this.independent || original.nlink > 1n;
    if (independent) {
      // An earlier run can retain its links after interruption. Keep them and use a verified independent copy.
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    } else {
      await link(source, target);
    }
    const owned = await lstat(target, { bigint: true });
    this.files.push({ source, target, original, owned });
    const expectedLinks = independent ? 1n : 2n;
    const correctFileIdentity = independent ? !sameFile(owned, original) : sameFile(owned, original);
    if (!owned.isFile() || owned.size !== original.size || owned.nlink !== expectedLinks || !correctFileIdentity) {
      throw new Error("The worker browser binary changed during staging.");
    }
    if (independent) {
      const [sourceDigest, targetDigest] = await Promise.all([digest(source), digest(target)]);
      if (sourceDigest !== targetDigest) throw new Error("The independent browser copy does not match the qualified binary.");
    }
    if (!unchanged(await lstat(source, { bigint: true }), original) ||
        !unchanged(await lstat(target, { bigint: true }), owned)) throw new Error("The worker browser binary changed during staging.");
  }

  async check() {
    await rejectRedirects(this.path);
    await rejectRedirects(this.source);
    const expected = new Map(this.directories.map(({ target }) => [target, new Set<string>()]));
    for (const directory of this.directories) {
      expected.get(dirname(directory.target))?.add(basename(directory.target));
      const [source, target] = await Promise.all([lstat(directory.source, { bigint: true }), lstat(directory.target, { bigint: true })]);
      if (!source.isDirectory() || !target.isDirectory() || !sameFile(source, directory.original) || !sameFile(target, directory.owned)) {
        throw new Error("The qualified browser directory changed.");
      }
    }
    for (const file of this.files) {
      expected.get(dirname(file.target))?.add(basename(file.target));
      const [source, target] = await Promise.all([lstat(file.source, { bigint: true }), lstat(file.target, { bigint: true })]);
      if (!unchanged(source, file.original) || !unchanged(target, file.owned) || target.nlink !== file.owned.nlink) {
        throw new Error("The qualified browser binary changed.");
      }
    }
    for (const [directory, names] of expected) {
      for await (const entry of await opendir(directory)) {
        if (!names.has(entry.name)) throw new Error("The staged browser directory contains unexplained entries.");
      }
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
        if (entry.isFile() && sameFile(entry, file.owned)) await unlink(file.target);
      } catch { /* Preserve entries that cannot be tied to this staging operation. */ }
    }
    for (const directory of [...this.directories].reverse()) {
      await rmdir(directory.target).catch(() => {});
    }
  }
}
