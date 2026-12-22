import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { CollaborationChange } from "@praxis/state";
import { gitDirectoryAnchor, isWithin, readGitLayout, readGitMetadata, rejectRedirects, requireLocalGitConfig } from "../git-layout.js";
import type { Record, ExactCheckout, MergeProof } from "./models/worktree-git.model.js";

const run = promisify(execFile);
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const workerGitEnvironment = Object.freeze({
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  LC_ALL: "C",
});
const gitStorageTrees = new Set(["refs", "objects", "logs", "worktrees"]);

export class WorkerCheckoutError extends Error {
  constructor() {
    super("Git did not confirm worker checkout creation.");
  }
}

export class UntrackedWorkerFilesError extends Error {
  constructor() {
    super("Stage or commit new source files before verifying this worker's changes.");
  }
}

let gitProgram: Promise<string> | undefined;
async function locateGit() {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, process.platform === "win32" ? "git.exe" : "git");
    const physical = await realpath(candidate).catch(() => undefined);
    if (physical && (await lstat(physical)).isFile()) return physical;
  }
  throw new Error("Install Git in a trusted absolute PATH directory to prepare worker worktrees.");
}

async function git(directory: string, ...args: string[]) {
  const executable = await (gitProgram ??= locateGit().catch((error) => {
    gitProgram = undefined;
    throw error;
  }));
  return run(executable, ["--no-optional-locks", "-C", directory, "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "protocol.allow=never", ...args], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      ...workerGitEnvironment,
      GIT_GRAFT_FILE: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    // Populating a new worktree can take longer than a local metadata probe on Windows.
    windowsHide: true, timeout: args[0] === "worktree" && args[1] === "add" ? 60_000 : 10_000, maxBuffer: 1024 * 1024,
  }).then(({ stdout }) => stdout);
}

async function requireGitStorage(gitDirectory: string, commonDirectory: string) {
  let remaining = 100_000;
  async function inspect(directory: string, depth: number, objectInfo: string): Promise<void> {
    if (depth > 32) throw new Error("The local Git metadata exceeds the worker qualification limit.");
    if (!(await lstat(directory)).isDirectory()) throw new Error("The worker Git metadata directory changed.");
    for await (const entry of await opendir(directory)) {
      if (--remaining < 0) throw new Error("The local Git metadata exceeds the worker qualification limit.");
      if (!entry.isFile() && !entry.isDirectory()) throw new Error("Redirected Git metadata requires manual verification.");
      if (directory === objectInfo && ["alternates", "http-alternates"].includes(entry.name.toLowerCase())) {
        throw new Error("Git object alternates require a locally complete checkout.");
      }
      if (entry.isDirectory() && (depth > 0 || gitStorageTrees.has(entry.name.toLowerCase()))) {
        await inspect(join(directory, entry.name), depth + 1, objectInfo);
      }
    }
  }
  for (const directory of new Set([commonDirectory, gitDirectory])) {
    await inspect(directory, 0, join(directory, "objects", "info"));
  }
}

export async function verifyRegisteredCheckout(checkout: ExactCheckout) {
  const layout = await readGitLayout(checkout.path, ".git", [checkout.path], undefined, checkout);
  if (layout.repositoryAnchor !== checkout.repositoryAnchor || layout.checkoutAnchor !== checkout.checkoutAnchor) {
    throw new Error("The registered Git identity changed.");
  }
  await requireLocalGitConfig(layout.gitDirectory, layout.commonDirectory);
  await requireGitStorage(layout.gitDirectory, layout.commonDirectory);
  const prefix = (await git(checkout.path, "rev-parse", "--show-toplevel")).trimEnd();
  if (await realpath(prefix) !== checkout.path) throw new Error("The registered Git checkout root changed.");
  return layout;
}

export async function resolveWorkerBase(checkout: ExactCheckout, base: string) {
  await verifyRegisteredCheckout(checkout);
  if (!objectId.test(base)) {
    if (!/^refs\/(?:heads|tags|remotes)\/[A-Za-z0-9._/-]+$/.test(base)) throw new Error("Choose a full local Git ref or commit ID.");
    await git(checkout.path, "check-ref-format", base);
  }
  const revision = (await git(checkout.path, "rev-parse", "--verify", "--end-of-options", base + "^{commit}")).trim();
  if (!objectId.test(revision)) throw new Error("The approved Git base did not resolve to a commit.");
  return revision;
}

export async function workerInstructions(checkout: ExactCheckout, revision: string, ownedPaths: string[]) {
  if (!objectId.test(revision)) throw new Error("An approved Git revision is required for instructions.");
  await verifyRegisteredCheckout(checkout);
  const candidates = new Set(["AGENTS.md"]);
  for (const path of ownedPaths) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) candidates.add(parts.slice(0, depth).join("/") + "/AGENTS.md");
  }
  const entries = (await git(checkout.path, "ls-tree", "-z", revision, "--", ...[...candidates].slice(0, 96)))
    .split("\0").filter(Boolean);
  const sources: { path: string; text: string }[] = [];
  let omitted = candidates.size > 96;
  for (const entry of entries) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\r\n]+)$/.exec(entry);
    if (!match || !candidates.has(match[2]) || sources.length === 6) { omitted = true; continue; }
    const [, blob, path] = match;
    const text = (await git(checkout.path, "cat-file", "blob", blob)).trim();
    if (text.length > 1_300 || /(?:\p{Cf}|[\u0000-\u0008\u000b\u000c\u000e-\u001f]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_)[A-Za-z0-9_-]{16,}|\bBearer\s+[A-Za-z0-9._~-]{24,})/iu.test(text)) {
      omitted = true;
      continue;
    }
    if (text) sources.push({ path, text });
  }
  return { sources, omitted };
}

function requireOwnedTarget(record: Record): void {
  if (!/^worker_[a-f0-9]{64}$/.test(record.id) ||
      record.branch !== "praxis/worker/" + record.id.slice("worker_".length) ||
      record.path !== join(record.source.worktreeRoot, record.id) ||
      !isWithin(record.source.workspaceRoot, record.source.worktreeRoot)) {
    throw new Error("The allocated worktree path or branch is invalid.");
  }
}

async function worktreeParent(record: Record) {
  requireOwnedTarget(record);
  await rejectRedirects(record.source.worktreeRoot);
  if (await realpath(record.source.worktreeRoot) !== record.source.worktreeRoot ||
      await gitDirectoryAnchor(record.source.worktreeRoot) !== record.source.worktreeRootAnchor) {
    throw new Error("The managed worktree directory changed.");
  }
}

async function present(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function workerRootFor(workspaceRoot: string) {
  const requested = join(workspaceRoot, "praxis", "worktrees");
  await rejectRedirects(requested);
  const actual = await realpath(requested);
  const anchor = await gitDirectoryAnchor(actual);
  if (!anchor || !isWithin(workspaceRoot, actual) || actual === workspaceRoot) throw new Error("The managed worktree directory is invalid.");
  return { path: actual, anchor };
}

async function entries(record: Record): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const fields = (await git(record.source.path, "worktree", "list", "--porcelain", "-z")).split("\0");
  let path: string | undefined;
  for (const field of fields) {
    if (field.startsWith("worktree ")) {
      path = field.slice(9);
      // Git for Windows returns forward slashes in porcelain paths.
      if (process.platform === "win32") path = path.replaceAll("/", "\\");
      result.set(path, []);
    } else if (field && path) result.get(path)?.push(field);
    else path = undefined;
  }
  return result;
}

async function inspect(record: Record) {
  await worktreeParent(record);
  const source = await verifyRegisteredCheckout(record.source);
  const listed = (await entries(record)).get(record.path);
  if (!listed?.includes("branch refs/heads/" + record.branch) || listed.some((field) => /^(?:locked|prunable)\b/.test(field))) {
    throw new Error("The Git worktree registration changed.");
  }
  const layout = await readGitLayout(record.path, ".git", [record.path, source.commonDirectory]);
  if (layout.commonDirectory !== source.commonDirectory || layout.repositoryAnchor !== record.source.repositoryAnchor ||
      layout.gitDirectory === source.commonDirectory || !isWithin(join(source.commonDirectory, "worktrees"), layout.gitDirectory) ||
      !layout.checkoutAnchor) {
    throw new Error("This path is not the allocated Git worktree.");
  }
  await requireLocalGitConfig(layout.gitDirectory, layout.commonDirectory);
  await requireGitStorage(layout.gitDirectory, layout.commonDirectory);
  const prefix = (await git(record.path, "rev-parse", "--show-toplevel")).trimEnd();
  if (await realpath(prefix) !== record.path) throw new Error("The allocated Git checkout root changed.");
  if (record.staged && (record.staged.rootAnchor !== layout.checkoutRootAnchor || record.staged.gitAnchor !== layout.checkoutAnchor)) {
    throw new Error("The allocated worktree directory changed.");
  }
  return { rootAnchor: layout.checkoutRootAnchor, gitAnchor: layout.checkoutAnchor, gitDirectory: layout.gitDirectory };
}

export async function prepareWorkerWorktree(record: Record) {
  await worktreeParent(record);
  await verifyRegisteredCheckout(record.source);
  if (await present(record.path)) throw new Error("The worker worktree folder already exists.");
  try {
    await git(record.source.path, "worktree", "add", "--no-track", "-b", record.branch, "--", record.path, record.source.revision);
  } catch {
    // Even on timeout a Git child may still populate the allocated directory. Never adopt or retry it.
    throw new WorkerCheckoutError();
  }
  return verifyWorkerPreparation(record);
}

export async function verifyWorkerPreparation(record: Record) {
  const { rootAnchor, gitAnchor } = await inspect(record);
  if ((await git(record.path, "rev-parse", "--verify", "HEAD")).trim() !== record.source.revision) {
    throw new Error("The staged revision differs from the approved Git base.");
  }
  return { rootAnchor, gitAnchor };
}

async function materializedSource(checkout: string, staged: string) {
  const entries = staged.split("\0").filter(Boolean);
  if (entries.length > 8192) throw new Error("The tracked worker source exceeds the automatic verification limit.");
  const checksum = createHash("sha256");
  const qualified = new Set<string>();
  let remaining = 128 * 1024 * 1024;
  const chunk = Buffer.allocUnsafe(64 * 1024);
  for (const entry of entries) {
    const match = /^100(?:644|755) [0-9a-f]{40,64} 0\t([\s\S]+)$/.exec(entry);
    const name = match?.[1];
    if (!name || /[\\:\uFFFD]/.test(name) || name.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error("The worker has unqualified tracked source paths.");
    }
    const path = join(checkout, name);
    if (path === checkout || !isWithin(checkout, path)) throw new Error("The tracked source leaves the worker checkout.");
    const parent = dirname(path);
    if (!qualified.has(parent)) {
      await rejectRedirects(parent);
      qualified.add(parent);
    }
    const listed = await lstat(path, { bigint: true });
    if (!listed.isFile() || listed.nlink !== 1n || listed.size > BigInt(remaining)) {
      throw new Error("The materialized worker source is redirected or exceeds the automatic verification limit.");
    }
    const file = await open(path, "r");
    try {
      const first = await file.stat({ bigint: true });
      if (!first.isFile() || first.ino !== listed.ino || first.dev !== listed.dev || first.size !== listed.size) {
        throw new Error("The tracked worker source changed during inspection.");
      }
      checksum.update(entry).update("\0").update(String(first.size)).update("\0");
      for (let offset = 0, size = Number(first.size); offset < size;) {
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
        if (!bytesRead) throw new Error("The tracked worker source changed during inspection.");
        checksum.update(chunk.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (after.size !== first.size || after.mtimeNs !== first.mtimeNs || after.ctimeNs !== first.ctimeNs) {
        throw new Error("The tracked worker source changed during inspection.");
      }
      remaining -= Number(first.size);
    } finally {
      await file.close();
    }
  }
  return checksum.digest("hex");
}

export async function workerApplicationGitState(record: Record, stage: "pre_assignment" | "post_work", requireCommitted = false) {
  if (!record.staged) throw new Error("The worker checkout has no qualified physical identity.");
  await inspect(record);
  const head = (await git(record.path, "rev-parse", "--verify", "HEAD")).trim();
  if (!objectId.test(head)) throw new Error("The worker revision is unavailable.");
  const index = (await git(record.path, "ls-files", "-v", "-z")).split("\0").filter(Boolean);
  if (index.some((entry) => !entry.startsWith("H "))) {
    throw new Error("The worker has unqualified checkout state.");
  }
  if (await git(record.path, "ls-files", "--others", "-z", ...(stage === "pre_assignment" ? ["--exclude-standard"] : []),
    "--exclude=node_modules/", "--exclude=.praxis-playwright/")) {
    throw new UntrackedWorkerFilesError();
  }
  if (stage === "post_work") {
    if (!objectId.test(record.source.revision)) throw new Error("The approved Git base is unavailable.");
    await git(record.path, "merge-base", "--is-ancestor", record.source.revision, head).catch(() => {
      throw new Error("The worker revision is outside its approved Git base history.");
    });
  }
  const changed = await git(record.path, "diff", "--binary", "--no-ext-diff", "--no-textconv", head, "--");
  if (requireCommitted && (changed || await git(record.path, "diff", "--cached", "--name-only",
    "--no-ext-diff", "--no-textconv", head, "--") || (await git(record.path, "rev-parse", "--verify", "HEAD")).trim() !== head)) {
    throw new Error("Commit the exact collaboration changes before reporting a handoff.");
  }
  if (stage === "pre_assignment" && (head !== record.source.revision || changed)) {
    throw new Error("The prepared source has changed from the approved Git base.");
  }
  return { head, changed };
}

export async function workerApplicationSource(record: Record, stage: "pre_assignment" | "post_work", requireCommitted = false) {
  const { head, changed } = await workerApplicationGitState(record, stage, requireCommitted);
  const staged = await git(record.path, "ls-files", "--stage", "-z");
  const materialized = await materializedSource(record.path, staged);
  if ((await git(record.path, "rev-parse", "--verify", "HEAD")).trim() !== head ||
      await git(record.path, "ls-files", "--stage", "-z") !== staged) {
    throw new Error("The worker source changed during inspection.");
  }
  return { head, fingerprint: createHash("sha256").update(head).update("\0").update(changed).update("\0").update(materialized).digest("hex") };
}

function scopedChangedPaths(output: string, ownedPaths: string[]): string[] {
  const paths = output.split("\0").filter(Boolean);
  if (paths.length > 128 || paths.some((path) => !ownedPaths.some((owned) => path === owned || path.startsWith(owned + "/")))) {
    throw new Error("The worker changed a path outside its approved scope.");
  }
  return paths;
}

export async function workerChangedPaths(record: Record, ownedPaths: string[]): Promise<string[]> {
  return scopedChangedPaths(await git(record.path, "diff", "--name-only", "--no-ext-diff", "--no-textconv", "--no-renames", "-z",
    record.source.revision, "--"), ownedPaths);
}

export async function workerRecoverySource(record: Record, ownedPaths: string[]) {
  await inspect(record);
  const head = (await git(record.path, "rev-parse", "--verify", "HEAD")).trim();
  await git(record.path, "merge-base", "--is-ancestor", record.source.revision, head);
  const diff = (format: "--name-only" | "--binary", staged = false) => git(record.path, "diff", format, "-z",
    "--no-ext-diff", "--no-textconv", "--no-renames", ...(staged ? ["--cached"] : []), record.source.revision, "--");
  const [workingNames, stagedNames, newNames, working, staged] = await Promise.all([
    diff("--name-only"), diff("--name-only", true), git(record.path, "ls-files", "--others", "--exclude-standard", "-z"),
    diff("--binary"), diff("--binary", true),
  ]);
  scopedChangedPaths(workingNames, ownedPaths);
  scopedChangedPaths(stagedNames, ownedPaths);
  const newPaths = scopedChangedPaths(newNames, ownedPaths);
  const newSource = await materializedSource(record.path, newPaths.map((path) => `100644 ${"0".repeat(40)} 0\t${path}`).join("\0"));
  if ((await git(record.path, "rev-parse", "--verify", "HEAD")).trim() !== head ||
      await diff("--binary") !== working || await diff("--binary", true) !== staged ||
      await git(record.path, "ls-files", "--others", "--exclude-standard", "-z") !== newNames) {
    throw new Error("The retained worker source changed during recovery review.");
  }
  return createHash("sha256").update(JSON.stringify([head, working, staged, newSource])).digest("hex");
}

export async function collaborationWorkerChanges(record: Record, ownedPaths: string[], singleCommit: boolean) {
  const { head } = await workerApplicationGitState(record, "post_work", true);
  if (singleCommit && head !== record.source.revision &&
      (await git(record.path, "rev-list", "--parents", "-n", "1", head)).trim() !== head + " " + record.source.revision) {
    throw new Error("A worker handoff must be a single commit based on the approved revision.");
  }
  const paths = scopedChangedPaths(await git(record.path, "diff", "--name-only", "--no-ext-diff", "--no-textconv",
    "--no-renames", "-z", record.source.revision, head, "--"), ownedPaths);
  const entries = new Map<string, CollaborationChange>();
  if (paths.length) {
    const records = (await git(record.path, "ls-tree", "-z", head, "--", ...paths)).split("\0").filter(Boolean);
    for (const entry of records) {
      const match = /^(100644|100755) blob ([a-f0-9]+)\t([^\p{Cc}\p{Cf}]+)$/u.exec(entry);
      if (!match || !objectId.test(match[2]) || !paths.includes(match[3])) {
        throw new Error("A collaboration handoff contains an unsupported Git tree entry.");
      }
      entries.set(match[3], { path: match[3], mode: match[1], object: match[2] });
    }
  }
  if ((await git(record.path, "rev-parse", "--verify", "HEAD")).trim() !== head) throw new Error("The collaboration source changed during inspection.");
  return { head, changes: paths.sort().map((path) => entries.get(path) ?? { path, mode: null, object: null }) };
}

export async function hasTrackedWorkerPath(record: Record, path: string) {
  await inspect(record);
  return Boolean(await git(record.path, "ls-files", "-z", "--", ":(icase,literal)" + path));
}

async function assertReviewedMerge(record: Record, gitDirectory: string, head: string, proof: MergeProof) {
  const { mergeCommit, destinationRef, workerHead } = proof;
  if (head !== workerHead || head === record.source.revision || !objectId.test(head) || !objectId.test(mergeCommit) ||
      !/^refs\/(?:heads|remotes)\/[A-Za-z0-9._/-]+$/.test(destinationRef) ||
      destinationRef.startsWith("refs/heads/praxis/worker/")) throw new Error("The confirmed merge does not match this Worker.");
  await git(record.source.path, "check-ref-format", destinationRef);
  const destination = (await git(record.source.path, "rev-parse", "--verify", "--end-of-options", destinationRef + "^{commit}")).trim();
  if (!objectId.test(destination)) throw new Error("The reviewed destination could not be verified.");
  const [commit, firstParent, secondParent, ...others] = (await git(record.path, "rev-list", "--parents", "-n", "1", mergeCommit)).trim().split(" ");
  if (commit !== mergeCommit || !objectId.test(firstParent) || secondParent !== head || others.length) {
    throw new Error("Use a two-parent merge whose second parent is the exact verified Worker commit.");
  }
  await git(record.path, "merge-base", "--is-ancestor", mergeCommit, destination);
  const prior = await recordedWorkerHeads(gitDirectory, record.source.revision, head);
  if (await git(record.path, "rev-list", "--max-count=1", ...prior, "--not", mergeCommit)) {
    throw new Error("An earlier Worker revision was not preserved by the reviewed merge.");
  }
}

async function recordedWorkerHeads(gitDirectory: string, base: string, head: string) {
  const logs = join(gitDirectory, "logs");
  await rejectRedirects(logs);
  const path = join(logs, "HEAD");
  const before = await lstat(path, { bigint: true });
  const log = await readGitMetadata(path, 256 * 1024);
  const after = await lstat(path, { bigint: true });
  if (!log?.endsWith("\n") || before.nlink !== 1n || after.nlink !== 1n ||
      before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("The Worker HEAD history could not be verified.");
  }
  const entries = log.slice(0, -1).split(/\r?\n/);
  if (entries.length > 256) throw new Error("The Worker HEAD history exceeds the release limit.");
  const outsideHistory = "0".repeat(head.length);
  let previous = outsideHistory;
  const revisions = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    // Both sides must link back to creation. Git's reflog view can omit an old-side revision after an entry is dropped.
    const [, oldHead, newHead] = /^([a-f0-9]+) ([a-f0-9]+) [^\t\r\n]+(?:\t[^\r\n]*)?$/.exec(entry) ?? [];
    if (oldHead !== previous || !newHead || newHead.length !== head.length || newHead === outsideHistory ||
        (index === 0 && newHead !== base)) throw new Error("The Worker HEAD history is incomplete.");
    revisions.add(newHead);
    previous = newHead;
  }
  if (previous !== head) throw new Error("The Worker HEAD changed during release verification.");
  return [...revisions];
}

export async function qualifyWorkerMerge(record: Record, sourceIdentity: string, merge: Omit<MergeProof, "workerHead">) {
  const { head, fingerprint } = await workerApplicationSource(record, "post_work", true);
  const { gitDirectory } = await inspect(record);
  const current = (await git(record.path, "rev-parse", "--verify", "HEAD")).trim();
  if (fingerprint !== sourceIdentity || current !== head) throw new Error("The verified Worker source changed.");
  const proof = { ...merge, workerHead: head };
  await assertReviewedMerge(record, gitDirectory, head, proof);
  return proof;
}

async function inspectRetention(record: Record, excludeOwnedNpm: boolean): Promise<"modified" | "unpublished" | "clean"> {
  const { gitDirectory } = await inspect(record);
  const index = (await git(record.path, "ls-files", "-v", "-z")).split("\0").filter(Boolean);
  if (index.some((entry) => !entry.startsWith("H "))) return "modified";
  const staged = (await git(record.path, "ls-files", "--stage", "-z")).split("\0");
  if (staged.some((entry) => entry.startsWith("160000 "))) return "modified";
  if (excludeOwnedNpm && await git(record.path, "ls-files", "-z", "--", ":(icase,literal)node_modules")) return "modified";
  const head = (await git(record.path, "rev-parse", "--verify", "HEAD")).trim();
  const published = record.mergedRelease
    ? await assertReviewedMerge(record, gitDirectory, head, record.mergedRelease).then(() => true, () => false)
    : head === record.source.revision && (await git(record.path, "reflog", "show", "--format=%H", "HEAD"))
      .trim().split(/\r?\n/).every((revision) => revision === record.source.revision);
  // Git can remove ignored files without force. Make status the final filesystem check.
  const status = (await git(record.path, "status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind",
    "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none")).split("\0");
  if (!status.includes("# branch.oid " + head) || !status.includes("# branch.head " + record.branch)) return "modified";
  // Git's ignored-directory entries are still emitted when the folder is excluded with a pathspec.
  if (status.some((entry) => entry && !entry.startsWith("# ") && (!excludeOwnedNpm || !/^[!?] node_modules\//.test(entry)))) return "modified";
  return published ? "clean" : "unpublished";
}

export function inspectWorktreeRetention(record: Record) {
  return inspectRetention(record, false);
}

export function inspectWorktreeBeforeNpmCleanup(record: Record) {
  return inspectRetention(record, true);
}

export async function alreadyRemoved(record: Record) {
  await worktreeParent(record);
  await verifyRegisteredCheckout(record.source);
  return !await present(record.path) && !(await entries(record)).has(record.path);
}

export async function removeWorkerWorktree(record: Record, confirmRelease: () => Promise<boolean>, requireScope?: () => void) {
  if (!await confirmRelease()) throw new Error("The native worker has not released this worktree.");
  if (record.mergedRelease &&
      (await workerApplicationSource(record, "post_work", true)).fingerprint !== record.mergedRelease.sourceIdentity) {
    throw new Error("The verified Worker source changed before checkout release.");
  }
  if (await inspectWorktreeRetention(record) !== "clean") throw new Error("The checkout contains work.");
  requireScope?.();
  await git(record.source.path, "worktree", "remove", "--", record.path);
  if (!await alreadyRemoved(record)) throw new Error("Git removal could not be verified.");
}
