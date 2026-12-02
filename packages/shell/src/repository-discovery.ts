import { randomUUID } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { GitLayoutError, isWithin, readGitLayout, rejectRedirects, type GitIssue } from "./git-layout.js";

const maxDepth = 16;
const maxEntries = 20_000;
const maxCandidates = 160;
export const maxEvidencePaths = 100;
const maxPathBytes = 4_096;
const ignored = new Set(["node_modules", "bower_components", ".venv", "__pycache__", "target", ".next", "dist"]);

export type DiscoveryCandidate = {
  key: string; group: string; label: string; path: string; linked: boolean; parent: string | null;
  repositoryAnchor: string | null; checkoutAnchor: string | null; remoteKey: string | null; remoteLabel: string | null;
  checkoutRootAnchor: string;
};
type Issue = { path: string; reason: GitIssue | "limit" | "generated" | "managed" | "unsupported_path" };

export function startRepositoryScan(requested: readonly string[], managed: readonly string[], signal: AbortSignal,
  retained?: { scannedRoots: readonly string[]; candidates: readonly DiscoveryCandidate[] }) {
  const approvedRoots: string[] = [];
  const inspected = new Set<string>();
  const excluded: Issue[] = [];
  const failures: Issue[] = [];
  const candidates: DiscoveryCandidate[] = [];
  const repositories = new Map<string, Awaited<ReturnType<typeof readGitLayout>>>();
  const seen = new Set<string>(retained?.scannedRoots);
  let excludedCount = 0;
  let failureCount = 0;
  let inaccessibleCount = 0;
  const retryableRoots = new Set<string>();
  const requestedByPhysical = new Map<string, string>();
  let scannedDirectories = 0;
  let entries = 0;
  let limited = false;
  // Workspace records already contain canonical roots. Never probe an unselected workspace
  // merely to obtain the on-disk spelling of its reserved Praxis directory.
  const reserved = (path: string) => managed.some(root => process.platform === "win32"
    ? isWithin(root.toLowerCase(), path.toLowerCase()) : isWithin(root, path));

  const fail = (path: string, reason: Issue["reason"]) => {
    failureCount += 1;
    if (reason === "unavailable") inaccessibleCount += 1;
    if (failures.length < maxEvidencePaths) failures.push({ path, reason });
  };
  const exclude = (path: string, reason: Issue["reason"]) => {
    excludedCount += 1;
    if (excluded.length < maxEvidencePaths) excluded.push({ path, reason });
  };

  function beyondBudget(path: string) {
    if (limited || signal.aborted) return true;
    if (entries < maxEntries && candidates.length + (retained?.candidates.length ?? 0) < maxCandidates) return false;
    fail(path, "limit");
    limited = true;
    return true;
  }

  async function visit(path: string, depth: number, parent: DiscoveryCandidate | null) {
    if (beyondBudget(path) || seen.has(path)) return;
    if (depth > maxDepth) { fail(path, "limit"); return; }
    seen.add(path);
    try {
      const actual = await realpath(path);
      if (signal.aborted) return;
      if (actual !== path || !(await lstat(path)).isDirectory()) {
        exclude(path, "redirected");
        return;
      }
      // Check list access before collecting observations; a failed explicit root can then
      // be retried without replacing any completed candidate or subtree.
      const directory = await opendir(path).catch(error => {
        const requestedRoot = requestedByPhysical.get(path);
        if (requestedRoot !== undefined) {
          retryableRoots.add(requestedRoot);
          fail(requestedRoot, "unavailable");
          return null;
        }
        throw error;
      });
      if (!directory) return;
      // Discover the repository before descending so an initialized submodule can name its owner.
      let markerPresent = false;
      try {
        await lstat(join(path, ".git"));
        markerPresent = true;
        const git = await readGitLayout(path, ".git", approvedRoots, signal);
        if (signal.aborted) { await directory.close(); return; }
        const parentGit = parent && repositories.get(parent.key);
        const relation = parentGit && isWithin(join(parentGit.commonDirectory, "modules"), git.commonDirectory) ? parent : null;
        const candidate: DiscoveryCandidate = {
          key: randomUUID(), group: "", label: git.label, path, linked: git.linked, parent: relation?.key ?? null,
          repositoryAnchor: git.repositoryAnchor, checkoutAnchor: git.checkoutAnchor,
          checkoutRootAnchor: git.checkoutRootAnchor,
          remoteKey: git.remoteKey, remoteLabel: git.remoteLabel,
        };
        if (git.configIssue) fail(path, git.configIssue);
        candidates.push(candidate);
        repositories.set(candidate.key, git);
        parent = candidate;
      } catch (error) {
        if (markerPresent || (error as NodeJS.ErrnoException).code !== "ENOENT") {
          fail(path, error instanceof GitLayoutError ? error.reason : "unavailable");
        }
      }
      if (signal.aborted) { await directory.close(); return; }
      scannedDirectories += 1;
      inspected.add(path);
      for await (const entry of directory) {
        if (beyondBudget(path)) break;
        entries += 1;
        const child = join(path, entry.name);
        if (Buffer.byteLength(child) > maxPathBytes) { fail(path, "limit"); continue; }
        const name = process.platform === "win32" ? entry.name.toLowerCase() : entry.name;
        if (name === ".git") continue;
        if (entry.isSymbolicLink()) { exclude(child, "redirected"); continue; }
        if (!entry.isDirectory()) continue;
        if (ignored.has(name)) { exclude(child, "generated"); continue; }
        if (reserved(child)) { exclude(child, "managed"); continue; }
        await visit(child, depth + 1, parent);
      }
    } catch { fail(path, "unavailable"); }
  }
  async function walk() {
    for (const path of requested) {
      if (signal.aborted) break;
      if (!isAbsolute(path) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))) {
        fail(path, "unsupported_path");
        continue;
      }
      try {
        const requestedPath = resolve(path);
        if (requestedPath === dirname(requestedPath)) { fail(path, "unsupported_path"); continue; }
        await rejectRedirects(requestedPath, signal);
        const actual = await realpath(requestedPath);
        if (signal.aborted) break;
        if (Buffer.byteLength(actual) > maxPathBytes) { fail(path, "limit"); continue; }
        if (!(await lstat(actual)).isDirectory()) throw Error();
        if (reserved(actual)) exclude(path, "managed");
        else if (!approvedRoots.includes(actual)) {
          approvedRoots.push(actual);
          requestedByPhysical.set(actual, path);
        }
      } catch (error) {
        const reason = error instanceof GitLayoutError ? error.reason : "unavailable";
        fail(path, reason);
        if (reason === "unavailable") retryableRoots.add(path);
      }
    }
    // Visit an enclosing root first, then any explicitly chosen nested root excluded by that walk.
    for (const root of [...approvedRoots].sort((a, b) => a.length - b.length)) await visit(root, 0, null);
  }

  function snapshot() {
    const keys = new Map<string, string>();
    const grouped = candidates.map((candidate) => {
      const key = candidate.repositoryAnchor ?? repositories.get(candidate.key)!.commonDirectory;
      const remote = candidate.remoteKey;
      const group = keys.get(key) ?? (remote && keys.get(remote)) ?? randomUUID();
      keys.set(key, group);
      if (remote) keys.set(remote, group);
      return { ...candidate, group };
    });
    return {
      approvedRoots: [...approvedRoots],
      scannedRoots: approvedRoots.filter((root) => inspected.has(root)),
      scannedDirectories, excluded: [...excluded], excludedCount, failures: [...failures], failureCount, limited,
      skippedCount: failureCount - inaccessibleCount, inaccessibleCount, retryableRoots: [...retryableRoots],
      partial: failureCount > 0 || signal.aborted, cancelled: signal.aborted, candidates: grouped,
    };
  }
  return { completed: walk(), snapshot };
}
