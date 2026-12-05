import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const SQLITE_BUSY = 5;
const WRITER_TIMEOUT_MS = 5_000;
const WRITER_RETRY_MS = 25;
const pendingWriters = new Map<string, Promise<unknown>>();

export async function withSettingsWriter<T>(path: string, operation: (file: string) => Promise<T>): Promise<T> {
  const file = resolve(path);
  const directory = dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  const resolvedFile = join(canonical, basename(file));
  const key = process.platform === "win32" ? resolvedFile.toLowerCase() : resolvedFile;
  const next = Promise.resolve(pendingWriters.get(key)).catch(() => undefined)
    .then(() => withFileLock(resolvedFile, operation));
  pendingWriters.set(key, next);
  try {
    return await next;
  } finally {
    if (pendingWriters.get(key) === next) pendingWriters.delete(key);
  }
}

async function withFileLock<T>(file: string, operation: (file: string) => Promise<T>): Promise<T> {
  const lockPath = join(dirname(file), `.${basename(file)}.writer-lock`);
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const descriptor = await open(lockPath, flags, 0o600);
  try {
    if (!(await descriptor.stat()).isFile()) throw new Error("The settings writer lock is unavailable.");
  } finally {
    await descriptor.close();
  }

  // The SQLite transaction coordinates the detached MCP and app processes. Its file contains no settings.
  const lock = new DatabaseSync(lockPath, { timeout: 0 });
  const deadline = performance.now() + WRITER_TIMEOUT_MS;
  try {
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (!(error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY)) throw error;
        if (performance.now() >= deadline) throw new Error("Another Praxis process is saving settings.");
        await delay(WRITER_RETRY_MS);
      }
    }
    return await operation(file);
  } finally {
    // Close releases the lock even after validation or a failed replacement. SQLite releases it on process exit.
    lock.close();
  }
}
