import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { RelocationDetails, RelocationPlan, WorkspaceId } from "@praxis/contracts";
import { WorkspaceRelocationConflict } from "@praxis/state";
import type { OperationalStore } from "@praxis/state";
import { isWithin, readGitLayout, readGitMetadata, rejectRedirects } from "./git-layout.js";
import { moveDirectory, relocationToolAvailable, repairWorktrees } from "./workspace-relocation-tools.js";

type Registry = OperationalStore["workspaces"];
type Checkout = NonNullable<ReturnType<Registry["registeredCheckout"]>>;
type Worktree = RelocationDetails["worktrees"][number];
const execute = promisify(execFile);
const gitTimeout = 6_000;

export class RelocationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function installedGit() {
  return process.env.PRAXIS_GIT_BIN ?? (process.platform === "win32" ? "git.exe" : "git");
}

function gitEnvironment() {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

function git(path: string, ...args: string[]) {
  return execute(installedGit(), ["-C", path, "-c", "core.fsmonitor=false", ...args], {
    env: gitEnvironment(),
    encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: gitTimeout, windowsHide: true,
  }).then(({ stdout }) => stdout);
}

async function gitConfig(directory: string, pattern: string): Promise<boolean> {
  try { return Boolean((await git(directory, "config", "--file", join(directory, "config"), "--no-includes", "--get-regexp", pattern)).trim()); }
  catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

async function entry(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function physical(path: string) {
  await rejectRedirects(path);
  if (await realpath(path) !== path) throw new RelocationError(409, "A folder changed or is redirected.");
  return lstat(path, { bigint: true });
}

function anchor(info: Awaited<ReturnType<typeof physical>>): string | null {
  return info.isDirectory() && info.ino ? createHash("sha256").update([info.dev, info.ino, info.birthtimeNs].join("/")).digest("hex") : null;
}

async function directoryAnchor(path: string): Promise<string | null> {
  return anchor(await physical(path));
}

async function destinationParent(root: string, kind: string, create: boolean) {
  let parent = root;
  let info = await physical(root);
  const rootAnchor = anchor(info);
  for (const name of ["repos", kind]) {
    const path = join(parent, name);
    if (!await entry(path)) {
      if (!create) return { parent, device: info.dev, complete: false, rootAnchor, parentAnchor: anchor(info) };
      try { await mkdir(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    info = await physical(path);
    parent = path;
  }
  return { parent, device: info.dev, complete: true, rootAnchor, parentAnchor: anchor(info) };
}

function checkoutFor(registry: Registry, id: WorkspaceId, repositoryId: string, checkoutId: string): Checkout {
  const checkout = registry.registeredCheckout(id, repositoryId, checkoutId);
  if (!checkout) throw new RelocationError(404, "Choose a checkout registered to this workspace.");
  return checkout;
}

function registeredPaths(registry: Registry, id: WorkspaceId, repositoryId: string) {
  return registry.repositoriesFor(id).find(({ id: entryId }) => entryId === repositoryId)?.checkouts ?? [];
}

async function absoluteGitfilePointer(marker: string): Promise<string> {
  const content = await readGitMetadata(marker, 4_096);
  const path = content?.startsWith("gitdir: ") ? content.slice(8).replace(/\r?\n$/u, "") : "";
  if (!isAbsolute(path) || /[\u0000-\u001f\u007f]/u.test(path)
      || (process.platform === "win32" && !/^[a-z]:[\\/]/iu.test(path))) {
    throw new RelocationError(409, "Relative or unsupported Git file references require a manual relocation plan.");
  }
  return path;
}

async function qualify(path: string, expected: Checkout, allowed: string[]) {
  const layout = await readGitLayout(path, ".git", allowed);
  if (!layout.checkoutAnchor || layout.checkoutAnchor !== expected.checkoutAnchor
      || layout.checkoutRootAnchor !== expected.checkoutRootAnchor || layout.repositoryAnchor !== expected.repositoryAnchor) {
    throw new RelocationError(409, "The physical checkout or its Git identity changed.");
  }
  if (await entry(join(layout.commonDirectory, "objects", "info", "alternates"))) {
    throw new RelocationError(409, "Git object alternates require a manual relocation plan.");
  }
  if (layout.configIssue || await entry(join(layout.gitDirectory, "config.worktree"))
      || await gitConfig(layout.commonDirectory, "^(include(if)?\\.|filter\\.|core\\.worktree$)")) {
    throw new RelocationError(409, "Custom Git configuration requires a manual relocation plan.");
  }
  const marker = join(path, ".git");
  const info = await entry(marker);
  if (info?.isFile()) {
    if (info.nlink !== 1n) throw new RelocationError(409, "Shared Git file references require a manual relocation plan.");
    await absoluteGitfilePointer(marker);
  }
  return layout;
}

async function worktreeList(path: string, registered: Set<string>, movedPath?: string): Promise<Worktree[]> {
  const output = await git(path, "worktree", "list", "--porcelain", "-z");
  return output.split("\0\0").filter(Boolean).map((record) => {
    const [location, ...fields] = record.split("\0");
    if (!location.startsWith("worktree ")) throw new Error("Invalid local Git worktree record.");
    const path = resolve(location.slice(9));
    const revision = fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? "";
    const branch = fields.find((field) => field.startsWith("branch "))?.slice(7) ?? null;
    return {
      path, revision, branch, registered: registered.has(path),
      locked: fields.some((field) => /^(locked|bare)( |$)/.test(field) || (path !== movedPath && /^prunable( |$)/.test(field))),
    };
  });
}

async function knownGitActivity(path: string, gitDirectory: string, label: string): Promise<string[]> {
  const activity: string[] = [];
  const status = await git(path, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=all");
  if (status.trim()) activity.push(label + " has uncommitted or untracked files.");
  for (const marker of ["index.lock", "HEAD.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "rebase-apply", "rebase-merge"]) {
    if (await entry(join(gitDirectory, marker))) activity.push(label + " has Git operation marker " + marker + ".");
  }
  return activity;
}

function fingerprint(details: Awaited<ReturnType<typeof inspect>>): string {
  return createHash("sha256").update(JSON.stringify(details)).digest("hex");
}

function destinationName(alias: string): string {
  return alias.replace(/ +/gu, "-").replace(/[. ]+$/u, "");
}

async function inspect(registry: Registry, id: WorkspaceId, repositoryId: string, checkoutId: string) {
  const workspace = registry.requireSelected(id);
  const checkout = checkoutFor(registry, id, repositoryId, checkoutId);
  const { name, alias, path: source } = checkout;
  const leaf = destinationName(alias);
  const destination = join(workspace.root, "repos", workspace.kind, leaf);
  const details: RelocationDetails = {
    repositoryId, checkoutId, name, alias, source, destination,
    revision: null, branch: null, linked: false, worktrees: [], submodules: [],
    references: ["Praxis tracks this checkout path under the repository alias " + alias + "."],
    activeWork: [], blockers: [],
  };
  let destinationBasis: { rootAnchor: string; parent: string; parentAnchor: string } | null = null;
  const block = (message: string) => details.blockers.push(message);
  if (process.platform === "win32" && [source, destination].some((path) => path.split(/[\\/]/).some((part) => /[ .]$/u.test(part)))) {
    block("Windows cannot relocate these exact folder names.");
  }
  if (!leaf || (process.platform === "win32" && /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(leaf))) {
    block("Choose a repository alias that can be used as a folder name.");
  }
  if (isWithin(source, destination) || isWithin(destination, source)) block("The proposed destination overlaps the source checkout.");
  try {
    const parent = await destinationParent(workspace.root, workspace.kind, false);
    if (!parent.rootAnchor || !parent.parentAnchor) throw new Error("Unverified folder identity.");
    destinationBasis = { rootAnchor: parent.rootAnchor, parent: parent.parent, parentAnchor: parent.parentAnchor };
    if (parent.complete && await entry(destination)) block("The destination is already occupied.");
    if ((await physical(source)).dev !== parent.device) block("Moving across filesystem volumes is unavailable.");
  } catch { block("A source or destination folder is unavailable or redirected."); }
  try {
    const registered = registeredPaths(registry, id, repositoryId);
    const roots = registered.map(({ path }) => path);
    const layout = await qualify(source, checkout, roots);
    details.linked = layout.linked;
    details.worktrees = await worktreeList(source, new Set(roots));
    const self = details.worktrees.find((item) => item.path === source);
    if (!self || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(self.revision)) {
      block("Git did not identify a committed revision at this checkout.");
    } else {
      details.revision = self.revision;
      details.branch = self.branch;
    }
    if (details.worktrees.some(({ registered }) => !registered)) {
      block("Register all related Git worktrees in this workspace before relocating this checkout.");
    }
    if (details.worktrees.some(({ locked }) => locked)) block("Git reports a locked or unavailable worktree.");
    if (details.worktrees.length > 1) details.references.push("Git stores shared metadata and paths for the related worktrees.");
    for (const peer of details.worktrees.filter(({ path }) => path !== source && roots.includes(path))) {
      const selected = registered.find(({ path }) => path === peer.path)!;
      const peerLayout = await qualify(peer.path, checkoutFor(registry, id, repositoryId, selected.id), roots);
      details.activeWork.push(...await knownGitActivity(peer.path, peerLayout.gitDirectory, peer.path));
    }
    details.submodules = (await git(source, "ls-files", "--stage", "-z")).split("\0").flatMap((line) => {
      const module = /^160000 [a-f0-9]+ [0-3]\t([\s\S]+)$/.exec(line);
      return module ? [module[1]] : [];
    });
    if (details.submodules.length || await entry(join(layout.commonDirectory, "modules"))) {
      block("Relocation of repositories with submodules is unavailable.");
    }
    details.activeWork.push(...await knownGitActivity(source, layout.gitDirectory, "The source checkout"));
    if (details.activeWork.length) block("Settle the active work before moving this checkout.");
  } catch (error) {
    block(error instanceof RelocationError ? error.message : "Praxis could not verify this checkout and its related Git metadata with local Git.");
  }
  if (!await relocationToolAvailable()) block("This host lacks a same-volume non-overwriting move operation.");
  return { details, destinationBasis };
}

function worktreesAt(plan: RelocationPlan, path: string): Worktree[] {
  return plan.worktrees.map((item) => item.path === plan.source ? { ...item, path } : item);
}

function sameWorktrees(actual: Worktree[], expected: Worktree[]): boolean {
  const key = ({ path, revision, branch, locked }: Worktree) => JSON.stringify([path, revision, branch, locked]);
  return JSON.stringify(actual.map(key).sort()) === JSON.stringify(expected.map(key).sort());
}

function registeredPeer(registry: Registry, id: WorkspaceId, repositoryId: string, path: string) {
  const record = registeredPaths(registry, id, repositoryId).find((item) => item.path === path);
  if (!record) throw new RelocationError(409, "An approved related checkout is no longer registered.");
  return checkoutFor(registry, id, repositoryId, record.id);
}

async function qualifyRepairPeer(peer: Checkout, plan: RelocationPlan, location: string, allowed: string[]) {
  if (await directoryAnchor(peer.path) !== peer.checkoutRootAnchor) {
    throw new RelocationError(409, "A related checkout changed.");
  }
  const marker = join(peer.path, ".git");
  const info = await entry(marker);
  let metadata = marker;
  if (info?.isFile() && info.nlink === 1n) {
    metadata = resolve(await absoluteGitfilePointer(marker));
    for (const earlier of [plan.source, plan.destination]) {
      if (isWithin(earlier, metadata)) {
        metadata = join(location, relative(earlier, metadata));
        break;
      }
    }
  }
  if (!allowed.some((root) => isWithin(root, metadata)) || await directoryAnchor(metadata) !== peer.checkoutAnchor) {
    throw new RelocationError(409, "A related checkout's Git metadata changed.");
  }
}

async function repair(registry: Registry, id: WorkspaceId, plan: RelocationPlan, location: string, indexedLocation: string,
  track: (pid: number) => void) {
  if (plan.worktrees.length < 2) return;
  const allowed = worktreesAt(plan, location).map(({ path }) => path);
  await qualify(location, checkoutFor(registry, id, plan.repositoryId, plan.checkoutId), allowed);
  for (const peer of plan.worktrees.filter(({ path }) => path !== plan.source)) {
    await qualifyRepairPeer(registeredPeer(registry, id, plan.repositoryId, peer.path), plan, location, allowed);
  }
  const owner = plan.linked ? plan.worktrees[0].path : location;
  // The old index can mark only the moved path prunable between the rename and repair.
  const before = await worktreeList(owner, new Set(), indexedLocation !== location ? indexedLocation : undefined);
  if (!sameWorktrees(before, worktreesAt(plan, indexedLocation)) && !sameWorktrees(before, worktreesAt(plan, location))) {
    throw new RelocationError(409, "Git worktree references changed while relocating.");
  }
  await repairWorktrees(installedGit(), owner, plan.linked ? location : undefined, gitEnvironment(), track);
}

async function verify(registry: Registry, id: WorkspaceId, plan: RelocationPlan, location: string) {
  const self = checkoutFor(registry, id, plan.repositoryId, plan.checkoutId);
  const expected = worktreesAt(plan, location);
  const allowed = expected.map(({ path }) => path);
  await qualify(location, self, allowed);
  const actual = await worktreeList(location, new Set());
  if (!sameWorktrees(actual, expected)) throw new RelocationError(409, "Git did not verify all approved worktree references.");
  for (const peer of expected) {
    if (peer.path !== location) await qualify(peer.path, registeredPeer(registry, id, plan.repositoryId, peer.path), allowed);
    const top = (await git(peer.path, "rev-parse", "--show-toplevel")).trim();
    if (resolve(top) !== peer.path || (await git(peer.path, "rev-parse", "HEAD")).trim() !== peer.revision) {
      throw new RelocationError(409, "Git did not verify the approved checkout paths and revisions.");
    }
  }
}

function guardedMove(registry: Registry, id: WorkspaceId, source: string, destination: string,
  sourceAnchor: string | null, parentAnchor: string | null, track: (pid: number) => void) {
  return moveDirectory(source, destination, async (pid) => {
    track(pid);
    // The native helper waits for permission. Recheck the exact folders after its launch.
    if (!sourceAnchor || !parentAnchor || await directoryAnchor(source) !== sourceAnchor
        || await directoryAnchor(dirname(destination)) !== parentAnchor) {
      throw new RelocationError(409, "A move location changed before relocation could start.");
    }
    registry.requireSelected(id);
  });
}

export async function proposeRelocation(registry: Registry, id: WorkspaceId, repositoryId: string, checkoutId: string) {
  const inspection = await inspect(registry, id, repositoryId, checkoutId);
  return registry.relocations.save(id, inspection.details, fingerprint(inspection));
}

export async function decideRelocation(registry: Registry, id: WorkspaceId, planId: string, digest: string,
  choice: "leave_in_place" | "move") {
  if (choice === "leave_in_place") return registry.relocations.skip(id, planId, digest);
  const plan = registry.relocations.read(id, planId, digest);
  if (plan.status === "completed") return plan;
  if (plan.blockers.length) throw new RelocationError(409, "Resolve the issues in this relocation plan before moving.");
  const { token } = registry.relocations.claim(id, planId, digest, false);
  const track = (pid: number) => registry.relocations.trackChild(id, planId, digest, token, pid);
  let mayHaveMoved = false;
  try {
    const now = await inspect(registry, id, plan.repositoryId, plan.checkoutId);
    if (fingerprint(now) !== digest || now.details.blockers.length || !now.destinationBasis) {
      throw new RelocationError(409, "The planned folders or Git state changed. Review a new plan.");
    }
    const workspace = registry.requireSelected(id);
    const parent = await destinationParent(workspace.root, workspace.kind, true);
    if (parent.rootAnchor !== now.destinationBasis.rootAnchor || parent.parent !== dirname(plan.destination)
        || await directoryAnchor(now.destinationBasis.parent) !== now.destinationBasis.parentAnchor || await entry(plan.destination)
        || (await physical(plan.source)).dev !== parent.device) {
      throw new RelocationError(409, "The destination or volume changed. Review a new plan.");
    }
    const expected = checkoutFor(registry, id, plan.repositoryId, plan.checkoutId);
    await qualify(plan.source, expected, plan.worktrees.map(({ path }) => path));
    registry.requireSelected(id);
    mayHaveMoved = true;
    await guardedMove(registry, id, plan.source, plan.destination, expected.checkoutRootAnchor, parent.parentAnchor, track);
    if (await entry(plan.source)) throw new Error("The original checkout still exists.");
    await repair(registry, id, plan, plan.destination, plan.source, track);
    await verify(registry, id, plan, plan.destination);
    return registry.relocations.settle(id, planId, digest, token, "completed", null);
  } catch (error) {
    const message = mayHaveMoved
      ? (error instanceof RelocationError ? error.message + " " : "") + "The original and proposed paths are recorded for recovery."
      : error instanceof RelocationError ? error.message : "Praxis could not revalidate this relocation.";
    registry.relocations.settle(id, planId, digest, token, mayHaveMoved ? "recovery" : "stale", message);
    throw new RelocationError(409, message);
  }
}

export async function recoverRelocation(registry: Registry, id: WorkspaceId, planId: string, digest: string,
  choice: "verify" | "restore") {
  const { plan, token } = registry.relocations.claim(id, planId, digest, true);
  const track = (pid: number) => registry.relocations.trackChild(id, planId, digest, token, pid);
  try {
    if (await entry(plan.source)) {
      if (await entry(plan.destination)) throw new Error("Both paths contain entries.");
      await repair(registry, id, plan, plan.source, plan.destination, track);
      await verify(registry, id, plan, plan.source);
      return registry.relocations.settle(id, planId, digest, token, "stale", "The checkout is verified at its original path.");
    }
    await repair(registry, id, plan, plan.destination, plan.source, track);
    await verify(registry, id, plan, plan.destination);
    if (choice === "verify") return registry.relocations.settle(id, planId, digest, token, "completed", null);
    const checkout = checkoutFor(registry, id, plan.repositoryId, plan.checkoutId);
    const from = await physical(plan.destination);
    const toParent = await physical(dirname(plan.source));
    if (anchor(from) !== checkout.checkoutRootAnchor || from.dev !== toParent.dev || await entry(plan.source)) {
      throw new Error("The exact original checkout cannot be restored to this folder.");
    }
    registry.requireSelected(id);
    await guardedMove(registry, id, plan.destination, plan.source, checkout.checkoutRootAnchor, anchor(toParent), track);
    if (await entry(plan.destination)) throw new Error("The proposed folder is still present.");
    await repair(registry, id, plan, plan.source, plan.destination, track);
    await verify(registry, id, plan, plan.source);
    return registry.relocations.settle(id, planId, digest, token, "stale", "The checkout was restored to the original path.");
  } catch {
    const message = "Praxis could not verify this relocation. Both recorded paths remain available for recovery.";
    registry.relocations.settle(id, planId, digest, token, "recovery", message);
    throw new RelocationError(409, message);
  }
}
