import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { WorkspaceId } from "@praxis/contracts";
import type { KnowledgeGitProof, KnowledgeSnapshot, ProjectFact } from "@praxis/mcp";
import type { GitSource } from "./knowledge-git.js";

type Repository = { id: string; alias: string };
type Evidence = ProjectFact["source"];
type Target = NonNullable<ProjectFact["targetSource"]>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const manifestNames: Record<string, string> = {
  "package.json": "JavaScript or TypeScript", "pnpm-workspace.yaml": "JavaScript or TypeScript workspace",
  "cargo.toml": "Rust", "go.mod": "Go", "pyproject.toml": "Python", "requirements.txt": "Python", "pom.xml": "JVM",
  "build.gradle": "JVM", "build.gradle.kts": "JVM", "cmakelists.txt": "C or C++",
};
const packageName = /^[a-z0-9][a-z0-9._-]*$|^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;

function purpose(readme: string | undefined) {
  const text = (readme ?? "").replaceAll("\r\n", "\n").replace(/^---\n[\s\S]*?\n---\n/u, "");
  for (const paragraph of text.split(/\n\s*\n/u).slice(0, 12)) {
    const summary = paragraph.trim().replace(/\s+/gu, " ");
    if (summary.length < 12 || !/^\p{L}/u.test(summary) || /[<>`=]|https?:|\b(?:password|secret(?:[ _-]?key)?|api[ _-]?key|token|credential)s?\b|\b[a-z0-9_-]{32,}\b/iu.test(summary)) continue;
    return summary.slice(0, 210);
  }
}

function packageData(text: string | undefined) {
  try {
    const value = JSON.parse(text ?? "null");
    if (typeof value !== "object" || value === null) return;
    const name = typeof value.name === "string" && value.name.length <= 120 && packageName.test(value.name) ? value.name : null;
    const dependencies = [...new Set([value.dependencies, value.devDependencies, value.peerDependencies].flatMap((entry) =>
      entry && typeof entry === "object" && !Array.isArray(entry) ? Object.keys(entry).filter((item) => item.length <= 120 && packageName.test(item)) : []))]
      .sort().slice(0, 12);
    const checks = value.scripts && typeof value.scripts === "object"
      ? ["test", "lint", "typecheck", "check", "verify", "build"].filter((key) => typeof value.scripts[key] === "string") : [];
    return { name, dependencies, checks };
  } catch { return; }
}

function category(path: string): ProjectFact["category"] | undefined {
  const name = posix.basename(path).toLowerCase();
  const value = path.toLowerCase();
  if (/^readme(?:\.|$)/.test(name)) return "readme";
  if (["agents.md", "claude.md", "contributing.md"].includes(name) || /^docs\/(?:policy|architecture)\.md$/.test(value)) return "policy";
  if (name === "skill.md") return "skill";
  if (/^(?:\.githooks|\.husky|hooks)\/(?:pre-|post-|commit-msg|prepare-commit-msg)/.test(value)) return "hook";
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(value) || ["makefile", "justfile", "tox.ini"].includes(name)) return "verification";
}

export async function indexKnowledge(input: {
  workspaceId: WorkspaceId; repositoryId: KnowledgeSnapshot["repositoryId"]; checkoutId: KnowledgeSnapshot["checkoutId"];
  alias: string; commit: string; gitProof: KnowledgeGitProof[]; checkoutDirectory: string; repositoryDirectory: string;
  tree: GitSource[]; blob: (source: GitSource) => Promise<string | undefined>;
  log: { commit: string; subject: string }[]; previous: KnowledgeSnapshot[]; repositories: Repository[];
}): Promise<KnowledgeSnapshot> {
  const { workspaceId, repositoryId, checkoutId, alias, commit, gitProof, checkoutDirectory, repositoryDirectory, tree, blob,
    log, previous, repositories } = input;
  const files = [...tree].sort((a, b) => a.path.localeCompare(b.path));
  const facts: ProjectFact[] = [];
  const source = (file?: GitSource, history: string[] = []): Evidence => ({ commit, path: file?.path ?? null, blob: file?.blob ?? null, history });
  function add(category: ProjectFact["category"], status: ProjectFact["status"], summary: string, evidence = source(), target: Target | null = null) {
    facts.push({ id: `fact_${hash([workspaceId, repositoryId, checkoutId, category, status, summary, evidence, target])}`,
      category, status, summary, source: evidence, targetRepositoryId: target?.repositoryId ?? null,
      targetSource: target, confirmation: null });
  }

  add("alias", "observed", `Registered repository alias: ${alias}.`);
  const readme = files.find(({ path }) => /^readme(?:\.|$)/i.test(path));
  const manifest = files.find(({ path }) => path === "package.json");
  const [description, packageManifest] = await Promise.all([readme && blob(readme), manifest && blob(manifest)]);
  const declared = purpose(description);
  add("purpose", declared ? "declared" : "unknown", declared ?? "No concise purpose was found in the inspected root README.", source(readme));
  const manifestInfo = packageData(packageManifest);
  if (manifestInfo?.name) add("technology", "declared", `Package identity: ${manifestInfo.name}.`, source(manifest));
  if (manifestInfo?.checks.length) add("verification", "declared", `Package scripts declare ${manifestInfo.checks.join(", ")}.`, source(manifest));
  for (const file of files.filter(({ path }) => Object.hasOwn(manifestNames, path.toLowerCase())).slice(0, 5)) {
    add("technology", "observed", `Manifest indicates ${manifestNames[file.path.toLowerCase()]}.`, source(file));
  }
  const locations = files.flatMap((file) => {
    const kind = category(file.path);
    return kind ? [{ file, kind }] : [];
  });
  for (const kind of ["readme", "policy", "skill", "hook", "verification"] as const) {
    const entries = locations.filter((entry) => entry.kind === kind).slice(0, 3);
    for (const { file } of entries) add(kind, kind === "policy" ? "declared" : "observed", `Versioned ${kind} location: ${file.path}.`.slice(0, 240), source(file));
    if (!entries.length && (kind !== "verification" || !manifestInfo?.checks.length)) {
      add(kind, "unknown", `No ${kind} location was found in the inspected paths.`);
    }
  }

  const examples = log.filter(({ subject }) => /^(?:feat|fix|docs|test|build|ci|refactor|perf|chore)(?:\([^)]+\))?!?: /u.test(subject));
  add("convention", examples.length > 0 ? "observed" : "unknown", examples.length > 0
    ? `${examples.length} of ${log.length} inspected commits use a Conventional Commits-style prefix. Consult current policy before applying it.`
    : "No Conventional Commits-style prefix was observed in the bounded history sample.", source(undefined, log.map((entry) => entry.commit)));

  const peers = previous.filter((entry) => entry.repositoryId !== repositoryId);
  const target = (peer: KnowledgeSnapshot): Target | null => {
    const identity = peer.facts.find((fact) => fact.source.path === "package.json" && fact.summary.startsWith("Package identity:"));
    return identity ? { repositoryId: peer.repositoryId, checkoutId: peer.checkoutId, source: identity.source } : null;
  };
  const related = new Set<string>();
  for (const dependency of manifestInfo?.dependencies ?? []) {
    const matching = peers.filter((entry) => entry.packageName === dependency);
    const peer = matching.length === 1 ? target(matching[0]) : null;
    if (peer) related.add(peer.repositoryId);
    add("relationship", peer ? "declared" : "unknown", peer
      ? `Package manifest declares dependency on ${dependency}.`
      : `Package manifest declares ${dependency}. Its registered repository relationship is ${matching.length > 1 ? "ambiguous" : "unverified"}.`, source(manifest), peer);
  }
  const normalized = description?.toLowerCase() ?? "";
  const mentioned = repositories.filter((repository) => repository.id !== repositoryId && repository.alias.length >= 4
    && normalized.includes(repository.alias.toLowerCase()) && !related.has(repository.id)).slice(0, 4);
  for (const repository of mentioned) {
    const peer = peers.find((item) => item.repositoryId === repository.id);
    const evidence = peer && target(peer);
    if (evidence) add("relationship", "inferred", `The README mentions ${repository.alias}. The relationship is inferred from that mention.`,
      source(readme), { ...evidence, alias: repository.alias });
  }
  if (!facts.some((fact) => fact.category === "relationship")) {
    add("relationship", "unknown", "No relationship was established from the inspected sources.", source(manifest ?? readme));
  }
  const registryProof = { alias, checkoutDirectory, repositoryDirectory };
  return { workspaceId, repositoryId, checkoutId, commit, packageName: manifestInfo?.name ?? null,
    inspectedAt: new Date().toISOString(), fingerprint: hash([commit, facts, gitProof, registryProof]), gitProof, registryProof, facts };
}
