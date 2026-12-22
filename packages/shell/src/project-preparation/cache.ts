import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, opendir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { gitDirectoryAnchor, rejectRedirects } from "../git-layout.js";
import { PreparationInterrupted } from "./tools.js";
import type { Entry } from "./models/cache.model.js";

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const uuid = /^[a-f0-9-]{36}$/;

export function cacheKey(inputs: unknown): string {
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

async function ordinary(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || await realpath(path) !== path) throw new Error("The managed cache uses redirected metadata.");
    return info;
  } catch (error) { if (!absent(error)) throw error; }
}

async function inspectDirectory(path: string) {
  await rejectRedirects(path);
  if (await realpath(path) !== path) throw new Error("The managed cache directory changed.");
}

export async function removeManagedRegistration(parent: string, name: string) {
  const path = join(parent, name);
  if (dirname(path) !== parent) throw new Error("The preparation registration is outside its cache.");
  try {
    await inspectDirectory(parent);
    await inspectDirectory(path);
  }
  catch (error) {
    if (absent(error)) return;
    throw error;
  }
  await rm(path, { recursive: true, force: true });
}

async function managedDirectory(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  await inspectDirectory(path);
}

function ownerAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export async function validateCacheTree(path: string, budget: { entries: number; privateFiles?: boolean } = { entries: 0 },
  depth = 0): Promise<void> {
  if (depth > 24 || !(await lstat(path)).isDirectory()) throw new Error("The shared download store is not safe to reuse.");
  for await (const entry of await opendir(path)) {
    if (++budget.entries > 150_000 || (!entry.isDirectory() && !entry.isFile())) {
      throw new Error("The shared download store exceeds supported contents.");
    }
    if (entry.isDirectory()) await validateCacheTree(join(path, entry.name), budget, depth + 1);
    else if (budget.privateFiles) {
      const file = await lstat(join(path, entry.name));
      if (!file.isFile() || file.nlink !== 1) throw new Error("The private download store contains a linked file.");
    }
  }
}

async function completeEntry(root: string, key: string, name: string | null) {
  if (!name || !uuid.test(name)) return;
  const path = join(root, "complete-" + name);
  try {
    await inspectDirectory(path);
    const marker = join(path, "receipt.json");
    const receipt = await ordinary(marker);
    if (!receipt || receipt.size > 256 || await readFile(marker, "utf8") !== JSON.stringify({ schema: 1, key, name })) return;
    const downloads = join(path, "downloads");
    await validateCacheTree(downloads);
    return downloads;
  } catch { return; }
}

/** Read a published entry without creating a reservation, lease, or directory. */
export async function publishedDownloads(workspaceCache: string, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) return;
  const root = join(workspaceCache, "project-preparation-v1");
  try {
    await inspectDirectory(root);
    const database = join(root, "entries.sqlite");
    if (!await ordinary(database)) return;
    await Promise.all(["-journal", "-wal", "-shm"].map((suffix) => ordinary(database + suffix)));
    const db = new DatabaseSync(database, { readOnly: true, timeout: 1_000 });
    let row: Pick<Entry, "complete"> | undefined;
    try {
      row = db.prepare("SELECT complete FROM download_entry WHERE key=? AND owner IS NULL AND lease IS NULL").get(key) as Pick<Entry, "complete"> | undefined;
    } finally { db.close(); }
    return await completeEntry(root, key, row?.complete ?? null);
  } catch { return; }
}
function claim(db: DatabaseSync, key: string, observed: Entry | undefined, lease: string) {
  if (!observed) return db.prepare("INSERT INTO download_entry (key, owner, lease) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .run(key, process.pid, lease).changes === 1;
  return db.prepare("UPDATE download_entry SET owner=?,lease=?,complete=NULL WHERE key=? AND owner IS ? AND lease IS ? AND complete IS ?")
    .run(process.pid, lease, key, observed.owner, observed.lease, observed.complete).changes === 1;
}

export async function withDownloadStore<T>(workspaceCache: string, key: string,
  use: (downloads: string, privateDirectory: string, mode: "cold" | "warm") => Promise<T>,
  { waitMs = 95_000, publish = () => true }: { waitMs?: number; publish?: (result: T) => boolean } = {}): Promise<T> {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("The download cache key is invalid.");
  await inspectDirectory(workspaceCache);
  const root = join(workspaceCache, "project-preparation-v1");
  await managedDirectory(root);
  const anchor = await gitDirectoryAnchor(root);
  if (!anchor) throw new Error("The project cache identity could not be verified.");
  const currentRoot = async () => {
    await inspectDirectory(root);
    if (await gitDirectoryAnchor(root) !== anchor) throw new Error("The project cache directory changed.");
  };
  const database = join(root, "entries.sqlite");
  await Promise.all(["", "-journal", "-wal", "-shm"].map((suffix) => ordinary(database + suffix)));
  const db = new DatabaseSync(database, { timeout: 1_000 });
  const lease = randomUUID();
  let ownsKey = false;
  let staging: string | undefined;
  let stagingAnchor: string | null = null;
  let keepStaging = false;
  const currentStaging = async (path: string) => {
    await currentRoot();
    await inspectDirectory(path);
    if (!stagingAnchor || await gitDirectoryAnchor(path) !== stagingAnchor) {
      throw new Error("The private cache staging directory changed.");
    }
  };
  try {
    db.exec("CREATE TABLE IF NOT EXISTS download_entry (key TEXT PRIMARY KEY, owner INTEGER, lease TEXT, complete TEXT) STRICT");
    const read = db.prepare("SELECT owner,lease,complete FROM download_entry WHERE key=?");
    let ready: string | undefined;
    const deadline = performance.now() + waitMs;
    for (;;) {
      await currentRoot();
      const observed = read.get(key) as Entry | undefined;
      ready = await completeEntry(root, key, observed?.complete ?? null);
      if (ready) break;
      if ((!observed?.owner || !ownerAlive(observed.owner)) && claim(db, key, observed, lease)) {
        ownsKey = true;
        break;
      }
      if (performance.now() >= deadline) throw new Error("The compatible download cache is busy.");
      await delay(125);
    }
    staging = await mkdtemp(join(root, "private-"));
    stagingAnchor = await gitDirectoryAnchor(staging);
    // Keep compressed workspace roots and existing entries intact. This directory was
    // created empty by this invocation, before either the warm copy or a cold install.
    const windows = process.env.SystemRoot;
    if (process.platform === "win32" && windows && isAbsolute(windows)) {
      await currentStaging(staging);
      try {
        await promisify(execFile)(join(windows, "System32", "compact.exe"), ["/U", "/Q", staging], {
          windowsHide: true, timeout: 5_000, maxBuffer: 8_192, env: { SystemRoot: windows },
        });
      } catch { /* An unsupported filesystem can retain its default storage format. */ }
      await currentStaging(staging);
    }
    const downloads = join(staging, "downloads");
    if (ready) await cp(ready, downloads, { recursive: true, force: false, errorOnExist: true });
    else await mkdir(downloads, { mode: 0o700 });
    const result = await use(downloads, staging, ready ? "warm" : "cold");
    if (ownsKey && publish(result)) {
      await currentStaging(staging);
      await validateCacheTree(downloads);
      const assembly = join(staging, "publish");
      await mkdir(assembly);
      await rename(downloads, join(assembly, "downloads"));
      await writeFile(join(assembly, "receipt.json"), JSON.stringify({ schema: 1, key, name: lease }), { flag: "wx" });
      await rename(assembly, join(root, "complete-" + lease));
      db.prepare("UPDATE download_entry SET owner=NULL,lease=NULL,complete=? WHERE key=? AND lease=?")
        .run(lease, key, lease);
    }
    return result;
  } catch (error) {
    if (error instanceof PreparationInterrupted && staging) {
      keepStaging = true;
      const path = staging;
      await currentStaging(path).then(() =>
        writeFile(join(path, "interrupted.json"), JSON.stringify({ schema: 1, key, lease, pid: process.pid }),
          { flag: "wx" })).catch(() => {});
    }
    throw error;
  } finally {
    if (ownsKey) db.prepare("DELETE FROM download_entry WHERE key=? AND lease=?").run(key, lease);
    db.close();
    if (!keepStaging && staging && /^private-[a-zA-Z0-9]+$/.test(basename(staging))) {
      const path = staging;
      await currentStaging(path).then(() =>
        rm(path, { recursive: true, force: true, maxRetries: 2 })).catch(() => {});
    }
  }
}
