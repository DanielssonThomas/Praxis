import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const SQLITE_BUSY = 5;
const WRITER_TIMEOUT_MS = 5_000;
const WRITER_RETRY_MS = 25;
const pendingWriters = new Map<string, Promise<unknown>>();

export class SettingsWriterError extends Error {}

async function writerFile(path: string): Promise<string> {
  const file = resolve(path);
  const directory = dirname(file);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return join(await realpath(directory), basename(file));
  } catch (cause) {
    throw new SettingsWriterError("The settings directory is unavailable.", { cause });
  }
}

export async function withSettingsWriter<T>(path: string, operation: (file: string) => Promise<T>): Promise<T> {
  const file = await writerFile(path);
  const key = process.platform === "win32" ? file.toLowerCase() : file;
  const next = Promise.resolve(pendingWriters.get(key)).catch(() => undefined)
    .then(async () => {
      const lock = await acquireWriter(file);
      try {
        return await operation(file);
      } finally {
        // Closing releases the lock even after validation or a failed replacement. SQLite releases it on process exit.
        lock.close();
      }
    });
  pendingWriters.set(key, next);
  try {
    return await next;
  } finally {
    if (pendingWriters.get(key) === next) pendingWriters.delete(key);
  }
}

async function acquireWriter(file: string): Promise<DatabaseSync> {
  const lockPath = join(dirname(file), `.${basename(file)}.writer-lock`);
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let lock: DatabaseSync | undefined;
  try {
    const descriptor = await open(lockPath, flags, 0o600);
    try {
      if (!(await descriptor.stat()).isFile()) throw new Error("The settings writer lock is unavailable.");
    } finally {
      await descriptor.close();
    }

    // The SQLite transaction coordinates the detached MCP and app processes. Its file contains no settings.
    lock = new DatabaseSync(lockPath, { timeout: 0 });
    const deadline = performance.now() + WRITER_TIMEOUT_MS;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        return lock;
      } catch (error) {
        if (!(error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY)) throw error;
        if (performance.now() >= deadline) throw new Error("Another Praxis process is saving settings.");
        await delay(WRITER_RETRY_MS);
      }
    }
  } catch (cause) {
    lock?.close();
    throw new SettingsWriterError("The settings writer is unavailable.", { cause });
  }
}
