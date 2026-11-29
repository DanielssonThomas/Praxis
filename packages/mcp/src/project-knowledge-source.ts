import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { WorkspaceId } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import type { KnowledgeSnapshot, ProjectFact } from "./project-knowledge.js";

type Registry = OperationalStore["workspaces"];
type RegisteredCheckout = NonNullable<ReturnType<Registry["registeredCheckout"]>>;
type Repositories = ReturnType<Registry["repositoriesFor"]>;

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
    return { root, parts };
  }
}

function verify(path: string, expected: string | null, roots: string[]) {
  const scoped = withinRoot(roots, path);
  if (!scoped || realpathSync(scoped.root) !== scoped.root) return false;
  if (scoped.parts.length !== 1 && !["HEAD", "commondir", "packed-refs"].includes(scoped.parts.at(-1)!)
    && !scoped.parts.includes("refs")) return false;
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

function directoryCurrent(path: string, anchor: string | null): boolean {
  const info = lstatSync(path, { bigint: true });
  return anchor !== null && info.isDirectory() && realpathSync(path) === path
    && hash([info.dev, info.ino, info.birthtimeNs].join("/")) === anchor;
}

function knowledgeSourceCurrent(snapshot: KnowledgeSnapshot, checkout: RegisteredCheckout, roots: string[]): boolean {
  try {
    const registryProof = snapshot.registryProof;
    if (!registryProof || !directoryCurrent(checkout.path, checkout.checkoutRootAnchor)
      || !withinRoot(roots, registryProof.checkoutDirectory) || !directoryCurrent(registryProof.checkoutDirectory, checkout.checkoutAnchor)
      || !withinRoot(roots, registryProof.repositoryDirectory) || !directoryCurrent(registryProof.repositoryDirectory, checkout.repositoryAnchor)) return false;
    return snapshot.gitProof.every(({ path, digest }) => verify(path, digest, roots));
  } catch { return false; }
}

export function currentKnowledgeEvidence(registry: Registry, workspaceId: WorkspaceId, repositories: Repositories,
  snapshots: readonly KnowledgeSnapshot[]) {
  const allCheckouts = repositories.flatMap(({ checkouts }) => checkouts);
  const registered = new Map(repositories.map((repository) => [repository.id, repository]));
  const sources = new Map<string, KnowledgeSnapshot>();
  for (const snapshot of snapshots) {
    if (snapshot.workspaceId !== workspaceId) continue;
    const repository = registered.get(snapshot.repositoryId);
    if (!repository) continue;
    const checkout = registry.registeredCheckout(workspaceId, snapshot.repositoryId, snapshot.checkoutId);
    if (checkout && knowledgeSourceCurrent(snapshot, checkout, registeredKnowledgeRoots(checkout.path, repository.checkouts, allCheckouts))) {
      sources.set(snapshot.repositoryId, snapshot);
    }
  }

  function factCurrent(snapshot: KnowledgeSnapshot, fact: ProjectFact): boolean {
    if (fact.category === "alias" && snapshot.registryProof?.alias !== registered.get(snapshot.repositoryId)?.alias) return false;
    const target = fact.targetSource;
    if (!target) return fact.targetRepositoryId === null;
    const peer = sources.get(target.repositoryId);
    if (!peer || fact.targetRepositoryId !== target.repositoryId || peer.checkoutId !== target.checkoutId
      || peer.commit !== target.source.commit) return false;
    const classification = fact.confirmation?.priorStatus ?? fact.status;
    return classification !== "inferred" || target.alias === registered.get(target.repositoryId)?.alias;
  }
  return { sources, factCurrent };
}

export function registeredKnowledgeRoots(checkout: string, ownCheckouts: { path: string }[], workspaceCheckouts: { path: string }[]) {
  const containing = workspaceCheckouts.filter(({ path }) => {
    const offset = relative(path, checkout);
    return offset !== "" && offset !== ".." && !isAbsolute(offset) && !offset.startsWith(".." + sep);
  });
  // Worktree metadata can be in a sibling checkout and submodule metadata in its registered parent.
  return [...new Set([checkout, ...ownCheckouts.map(({ path }) => path), ...containing.map(({ path }) => path)])].slice(0, 24);
}
