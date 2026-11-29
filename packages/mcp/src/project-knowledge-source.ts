import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { KnowledgeSnapshot } from "./project-knowledge.js";

const limit = 2 * 1024 * 1024;
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function withinRoot(roots: string[], path: string) {
  if (!isAbsolute(path)) return;
  for (const root of roots) {
    const offset = relative(root, path);
    if (isAbsolute(offset) || offset.startsWith(".." + sep)) continue;
    const parts = offset.split(sep);
    if ((process.platform === "win32" ? parts[0].toLowerCase() : parts[0]) !== ".git"
      || parts.some((part) => !part || part === "..")) continue;
    if (parts.length === 1 || ["HEAD", "commondir", "packed-refs"].includes(parts.at(-1)!) || parts.includes("refs")) {
      return { root, parts };
    }
  }
}

function verify(path: string, expected: string | null, roots: string[]) {
  const scoped = withinRoot(roots, path);
  if (!scoped || realpathSync(scoped.root) !== scoped.root) return false;
  let current = scoped.root;
  try {
    for (const part of scoped.parts.slice(0, -1)) {
      current = join(current, part);
      if (!lstatSync(current).isDirectory()) return false;
    }
    const info = lstatSync(path, { bigint: true });
    if (expected === null || !info.isFile() || info.size > limit) return false;
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(descriptor, { bigint: true });
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size > limit) return false;
      const bytes = readFileSync(descriptor);
      return bytes.length <= limit && hash(new TextDecoder("utf8", { fatal: true }).decode(bytes)) === expected;
    } finally { closeSync(descriptor); }
  } catch (error) { return expected === null && missing(error); }
}

export function knowledgeSourceCurrent(snapshot: KnowledgeSnapshot, checkout: { path: string; checkoutRootAnchor: string }, roots: string[]): boolean {
  try {
    const info = lstatSync(checkout.path, { bigint: true });
    if (!info.isDirectory() || hash([info.dev, info.ino, info.birthtimeNs].join("/")) !== checkout.checkoutRootAnchor
      || realpathSync(checkout.path) !== checkout.path) return false;
    return snapshot.gitProof.every(({ path, digest }) => verify(path, digest, roots));
  } catch { return false; }
}

export function registeredKnowledgeRoots(checkout: string, ownCheckouts: { path: string }[], workspaceCheckouts: { path: string }[]) {
  const containing = workspaceCheckouts.filter(({ path }) => {
    const offset = relative(path, checkout);
    return offset !== "" && offset !== ".." && !isAbsolute(offset) && !offset.startsWith(".." + sep);
  });
  // Worktree metadata can be in a sibling checkout and submodule metadata in its registered parent.
  return [...new Set([checkout, ...ownCheckouts.map(({ path }) => path), ...containing.map(({ path }) => path)])].slice(0, 24);
}
