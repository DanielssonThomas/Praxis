import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { connectJira } from "./desktop-jira-codex.mjs";

/** Use the existing managed Jira connection without starting the mirror or reading its receipts. */
export async function readDesktopJiraImport(root) {
  const file = join(resolve(root), "jira-mirror.json");
  const observed = await lstat(file, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!observed || !observed.isFile() || observed.size > 64n * 1024n || await realpath(file) !== file) return;
  const handle = await open(file, "r");
  try {
    const current = await handle.stat({ bigint: true });
    if (current.dev !== observed.dev || current.ino !== observed.ino || current.size !== observed.size ||
      current.mtimeNs !== observed.mtimeNs || current.birthtimeNs !== observed.birthtimeNs) return;
    const buffer = Buffer.alloc(Number(current.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const final = await handle.stat({ bigint: true });
    if (bytesRead !== buffer.length || final.size !== current.size || final.mtimeNs !== current.mtimeNs) return;
    const config = JSON.parse(buffer.toString("utf8"));
    if (!config || typeof config.site !== "string" || typeof config.cloudId !== "string" ||
      typeof config.codex !== "string" || !isAbsolute(config.codex)) return;
    const { site, cloudId, codex } = config;
    const launcherIdentity = createHash("sha256").update(JSON.stringify([resolve(root), codex])).digest("hex");
    return { site, cloudId, launcherIdentity, open: signal => connectJira(codex, { signal, maxLineBytes: 2 * 1024 * 1024 }) };
  } finally { await handle.close(); }
}
