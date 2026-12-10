import { createHash } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GitIssue } from "./models/git-layout.model.js";
export type { GitIssue } from "./models/git-layout.model.js";

export class GitLayoutError extends Error {
  constructor(readonly reason: GitIssue) { super(reason); }
}

export const isWithin = (root: string, target: string): boolean => {
  // realpath supplies physical spelling, so case-sensitive Windows folders stay distinct.
  for (let path = target; ; path = dirname(path)) {
    if (path === root) return true;
    if (dirname(path) === path) return false;
  }
};

export async function rejectRedirects(path: string, signal?: AbortSignal): Promise<void> {
  const ancestors = [];
  for (let current = path; ; current = dirname(current)) {
    ancestors.push(current);
    if (dirname(current) === current) break;
  }
  // Inspect ancestors before descendants so a redirect cannot grant access to its target.
  for (const directory of ancestors.reverse()) {
    signal?.throwIfAborted();
    const info = await lstat(directory);
    if (info.isSymbolicLink()) throw new GitLayoutError("redirected");
    if (!info.isDirectory()) throw new GitLayoutError("unavailable");
  }
}

export async function physicalDirectory(path: string, roots: readonly string[]): Promise<string> {
  if (!roots.some((root) => {
    const offset = relative(root, path);
    return !isAbsolute(offset) && offset !== ".." && !offset.startsWith(".." + sep);
  })) throw new GitLayoutError("outside_scope");
  const actual = await realpath(path);
  if (!roots.some((root) => isWithin(root, actual))) throw new GitLayoutError("outside_scope");
  if (!(await lstat(actual)).isDirectory()) throw new GitLayoutError("invalid_metadata");
  return actual;
}

async function fileInfo(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function readGitMetadata(path: string, limit: number): Promise<string | undefined> {
  const info = await fileInfo(path);
  if (!info) return;
  if (info.isSymbolicLink()) throw new GitLayoutError("redirected");
  if (!info.isFile() || info.size > limit) throw new GitLayoutError("invalid_metadata");
  const file = await open(path, "r");
  try {
    const opened = await file.stat({ bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino) throw new GitLayoutError("invalid_metadata");
    const data = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(data);
    if (bytesRead > limit || data.subarray(0, bytesRead).includes(0)) throw new GitLayoutError("invalid_metadata");
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, bytesRead));
  } finally { await file.close(); }
}

function pointer(value: string) {
  const path = value.replace(/\r?\n$/, "");
  if (!path || /[\u0000-\u001f\u007f]/.test(path) || (process.platform === "win32" &&
      (/^[a-z]:[^\\/]/i.test(path) || /^[\\/](?![\\/])/.test(path)))) throw new GitLayoutError("invalid_metadata");
  return path;
}

export async function requireLocalGitConfig(gitDirectory: string, commonDirectory: string): Promise<void> {
  for (const file of [join(commonDirectory, "config"), join(gitDirectory, "config.worktree")]) {
    const config = await readGitMetadata(file, 64 * 1024);
    if (config && /^\s*\[\s*(?:include(?:if)?|filter)(?:[\s.\]"])/im.test(config)) {
      throw new GitLayoutError("invalid_metadata");
    }
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function directoryAnchor(info: BigIntStats): string | null {
  return info.isDirectory() && info.ino !== 0n ? digest([info.dev, info.ino, info.birthtimeNs].join("/")) : null;
}

export async function gitDirectoryAnchor(path: string): Promise<string | null> {
  return directoryAnchor(await lstat(path, { bigint: true }));
}

export function gitDirectoryAnchorSync(path: string): string | null {
  return directoryAnchor(lstatSync(path, { bigint: true }));
}

async function registeredDirectory(path: string, roots: readonly string[], expected?: string): Promise<string> {
  if (expected === undefined) return physicalDirectory(path, roots);
  if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path)) throw new GitLayoutError("outside_scope");
  await rejectRedirects(path);
  const actual = await realpath(path);
  if (await gitDirectoryAnchor(actual) !== expected) throw new GitLayoutError("outside_scope");
  return actual;
}

function remoteIdentity(url: string): { key: string; label: string } | null {
  // Accept a conservative network endpoint. Credentials, fragments and query syntax are never identity input.
  const scp = /^git@([a-z0-9.-]+):([a-zA-Z0-9._/-]+)$/i.exec(url);
  const http = /^(https?:\/\/)([a-z0-9.-]+)(?::(\d{1,5}))?\/([a-zA-Z0-9._/-]+)$/i.exec(url);
  const ssh = /^ssh:\/\/git@([a-z0-9.-]+)(?::(\d{1,5}))?\/([a-zA-Z0-9._/-]+)$/i.exec(url);
  const endpoint = scp ? [scp[1], "", scp[2]]
    : ssh ? [ssh[1], ssh[2] === "22" ? "" : ssh[2], ssh[3]]
    : http ? [http[2], http[3] === (http[1].toLowerCase() === "https://" ? "443" : "80") ? "" : http[3], http[4]]
    : null;
  if (!endpoint) return null;
  const [host, port, path] = endpoint;
  if (port && (Number(port) < 1 || Number(port) > 65_535)) return null;
  const names = path.replace(/\.git$/, "").split("/");
  if (names.some((name) => !name || name === "." || name === "..")) return null;
  const authority = host.toLowerCase() + (port ? ":" + Number(port) : "");
  const service = !port && (authority === "github.com" || authority === "gitlab.com" || authority === "bitbucket.org")
    ? "forge" : http ? http[1].toLowerCase() : scp ? "scp" : "ssh";
  // Only hashes cross the storage boundary. Provider paths retain their case.
  const repositoryPath = names.join("/");
  return { key: digest(service + "/" + authority + "/" + (authority === "github.com" ? repositoryPath.toLowerCase() : repositoryPath)), label: authority };
}

function origin(config: string) {
  const urls: string[] = [];
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^[#;]/.test(trimmed)) continue;
    if (trimmed.startsWith("[")) inOrigin = /^\[\s*remote\s+(?:"origin"|\.origin)\s*\]\s*(?:[#;].*)?$/i.test(trimmed);
    else if (inOrigin) {
      const match = /^url\s*=\s*(?:"([^"\\]+)"|([^\s#;]+))\s*(?:[#;].*)?$/i.exec(trimmed);
      if (match) urls.push(match[1] ?? match[2]);
      else if (/^url\b/i.test(trimmed)) return null;
    }
  }
  return urls.length === 1 ? remoteIdentity(urls[0]) : null;
}

export async function readGitLayout(
  root: string, markerName: string, roots: readonly string[], signal?: AbortSignal,
  registered?: { checkoutAnchor: string; repositoryAnchor: string; checkoutRootAnchor: string },
) {
  signal?.throwIfAborted();
  await rejectRedirects(root, signal);
  if (await physicalDirectory(root, roots) !== root) throw new GitLayoutError("redirected");
  const checkoutRootAnchor = await gitDirectoryAnchor(root);
  if (registered && registered.checkoutRootAnchor !== checkoutRootAnchor) throw new GitLayoutError("outside_scope");
  signal?.throwIfAborted();
  const marker = join(root, markerName);
  const info = await fileInfo(marker);
  if (!info) throw new GitLayoutError("unavailable");
  if (info.isSymbolicLink()) throw new GitLayoutError("redirected");
  const gitfile = !info.isDirectory();
  const target = gitfile ? await readGitMetadata(marker, 4_096) : undefined;
  signal?.throwIfAborted();
  if (gitfile && !target?.startsWith("gitdir: ")) throw new GitLayoutError("invalid_metadata");
  const gitDirectory = await registeredDirectory(target ? resolve(root, pointer(target.slice(8))) : marker, roots, registered?.checkoutAnchor);
  signal?.throwIfAborted();
  const common = await readGitMetadata(join(gitDirectory, "commondir"), 4_096);
  const commonDirectory = common
    ? await registeredDirectory(resolve(gitDirectory, pointer(common)), roots, registered?.repositoryAnchor)
    : gitDirectory;
  const repositoryAnchor = await gitDirectoryAnchor(commonDirectory);
  if (registered && registered.repositoryAnchor !== repositoryAnchor) throw new GitLayoutError("outside_scope");
  signal?.throwIfAborted();
  const objects = await fileInfo(join(commonDirectory, "objects"));
  const head = await readGitMetadata(join(gitDirectory, "HEAD"), 4_096);
  signal?.throwIfAborted();
  if (!objects?.isDirectory() || !head || !/^(?:ref: refs\/[^\x00-\x20~^:?*\[\\\x7f]+|[a-f0-9]{40}|[a-f0-9]{64})\r?\n?$/i.test(head)) {
    throw new GitLayoutError("invalid_metadata");
  }
  let remote: ReturnType<typeof origin> = null;
  let configIssue: GitIssue | null = null;
  try { remote = origin(await readGitMetadata(join(commonDirectory, "config"), 64 * 1024) ?? ""); }
  catch (error) { configIssue = error instanceof GitLayoutError ? error.reason : "unavailable"; }
  signal?.throwIfAborted();
  if (!checkoutRootAnchor || checkoutRootAnchor !== await gitDirectoryAnchor(root)) throw new GitLayoutError("unavailable");
  return {
    label: basename(root), gitDirectory, commonDirectory, linked: gitDirectory !== commonDirectory, head: head.trimEnd(),
    repositoryAnchor, checkoutAnchor: await gitDirectoryAnchor(gitDirectory),
    checkoutRootAnchor,
    remoteKey: remote?.key ?? null, remoteLabel: remote?.label ?? null, configIssue,
  };
}
