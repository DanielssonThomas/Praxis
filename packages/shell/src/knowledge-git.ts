import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { KnowledgeGitProof } from "@praxis/mcp";
import { readGitLayout, readGitMetadata, rejectRedirects } from "./git-layout.js";

const execute = promisify(execFile);
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const allowedPath = /^[a-z0-9._/-]+$/i;
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
type GitLayout = Awaited<ReturnType<typeof readGitLayout>>;

export type GitSource = { path: string; blob: string };
export type KnowledgeCheckoutIdentity = { path: string; roots: string[]; repositoryAnchor: string | null;
  checkoutAnchor: string | null; checkoutRootAnchor: string };

async function checkoutLayout(checkout: KnowledgeCheckoutIdentity, signal: AbortSignal) {
  const layout = await readGitLayout(checkout.path, ".git", checkout.roots, signal);
  if (layout.checkoutRootAnchor !== checkout.checkoutRootAnchor || layout.checkoutAnchor !== checkout.checkoutAnchor
    || layout.repositoryAnchor !== checkout.repositoryAnchor) throw new Error("The registered checkout identity changed.");
  return layout;
}

const proof = (path: string, value: string | undefined): KnowledgeGitProof => ({ path,
  digest: value === undefined ? null : createHash("sha256").update(value).digest("hex") });

async function commitPosition({ head, gitDirectory, commonDirectory }: GitLayout, checkoutPath: string, signal: AbortSignal) {
  const headPath = join(gitDirectory, "HEAD");
  const contents = await readGitMetadata(headPath, 4_096);
  if (contents?.trimEnd() !== head) throw new Error("The checkout HEAD changed during inspection.");
  const gitProof = [proof(headPath, contents)];
  const marker = join(checkoutPath, ".git");
  if ((await lstat(marker)).isFile()) gitProof.push(proof(marker, await readGitMetadata(marker, 4_096)));
  if (gitDirectory !== commonDirectory) {
    const commonPath = join(gitDirectory, "commondir");
    gitProof.push(proof(commonPath, await readGitMetadata(commonPath, 4_096)));
  }
  if (objectId.test(head)) return { commit: head, gitProof };
  const ref = head.slice(5);
  if (!ref.startsWith("refs/") || ref.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("The registered checkout reference is unavailable.");
  }
  const path = join(commonDirectory, ...ref.split("/"));
  let loose: string | undefined;
  try {
    await rejectRedirects(dirname(path), signal);
    loose = await readGitMetadata(path, 4_096);
  } catch (error) { if (!missing(error)) throw error; }
  if (loose !== undefined) {
    const value = loose.trimEnd();
    if (objectId.test(value)) return { commit: value, gitProof: [...gitProof, proof(path, loose)] };
    throw new Error("The registered checkout reference is unavailable.");
  }
  const packedPath = join(commonDirectory, "packed-refs");
  const packed = await readGitMetadata(packedPath, 2 * 1024 * 1024);
  for (const line of packed?.split(/\r?\n/u) ?? []) {
    const separator = line.indexOf(" ");
    if (separator !== -1 && line.slice(separator + 1) === ref) {
      const commit = line.slice(0, separator);
      if (objectId.test(commit)) return { commit, gitProof: [...gitProof, proof(path, undefined), proof(packedPath, packed)] };
    }
  }
  throw new Error("Commit a revision before refreshing project knowledge.");
}

// Git receives an isolated bare configuration and only this verified physical object store.
async function inspectObjectStore(objects: string, signal: AbortSignal) {
  if (await realpath(objects) !== objects || !(await lstat(objects)).isDirectory()) throw new Error("The Git object directory changed.");
  let entries = 0;
  for await (const folder of await opendir(objects)) {
    signal.throwIfAborted();
    if (++entries > 200_000 || folder.isSymbolicLink()) throw new Error("The Git object directory cannot be inspected safely.");
    if (!folder.isDirectory() || !/^(?:[a-f0-9]{2}|pack|info)$/.test(folder.name)) continue;
    const path = join(objects, folder.name);
    if (await realpath(path) !== path) throw new Error("The Git object directory changed.");
    for await (const item of await opendir(path)) {
      signal.throwIfAborted();
      if (++entries > 200_000 || item.isSymbolicLink() || item.isDirectory()
        || (folder.name === "info" && /^(?:http-)?alternates$/i.test(item.name))) {
        throw new Error("The Git object directory has unsupported redirects or exceeds its inspection limit.");
      }
    }
  }
}

const sourceDirectories = ["docs", ".github", ".githooks", ".husky", ".agents", "skills", "hooks"];

export async function inspectRegisteredGit<T>(checkout: KnowledgeCheckoutIdentity, use: (view: {
  commit: string; gitProof: KnowledgeGitProof[]; tree: GitSource[]; blob(source: GitSource): Promise<string | undefined>;
  checkoutDirectory: string; repositoryDirectory: string;
  log: { commit: string; subject: string }[];
}) => Promise<T>, signal: AbortSignal): Promise<T> {
  const layout = await checkoutLayout(checkout, signal);
  const position = await commitPosition(layout, checkout.path, signal);
  const { commit, gitProof } = position;
  const objects = join(layout.commonDirectory, "objects");
  await inspectObjectStore(objects, signal);
  const isolated = await mkdtemp(join(tmpdir(), "praxis-knowledge-git-"));
  try {
    const config = join(isolated, "global-config");
    await Promise.all([
      mkdir(join(isolated, "refs")), writeFile(join(isolated, "HEAD"), `${commit}\n`, { flag: "wx" }),
      writeFile(config, "", { flag: "wx" }),
      writeFile(join(isolated, "config"), `[core]\nrepositoryformatversion = ${commit.length === 40 ? "0" : "1"}\nbare = true\n`
        + (commit.length === 64 ? "[extensions]\nobjectFormat = sha256\n" : ""), { flag: "wx" }),
    ]);
    const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|pathext)$/i.test(key)));
    const git = async (...args: string[]) => (await execute("git", ["--no-pager", "--no-optional-locks", "--no-replace-objects", "--no-lazy-fetch",
      `--git-dir=${isolated}`, ...args], {
      cwd: isolated, signal, timeout: 4_000, windowsHide: true, maxBuffer: 768_000,
      env: { ...system, HOME: isolated, USERPROFILE: isolated, GIT_OBJECT_DIRECTORY: objects, GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: config, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C" },
    })).stdout;
    if ((await git("cat-file", "-t", commit)).trim() !== "commit") throw new Error("The registered revision is unavailable.");
    const [root, sourceLocations] = await Promise.all([
      git("ls-tree", "-z", commit), git("ls-tree", "-r", "-z", commit, "--", ...sourceDirectories),
    ]);
    const tree = (root + sourceLocations).split("\0").flatMap((entry) => {
      const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/u.exec(entry);
      return match && objectId.test(match[2]) && allowedPath.test(match[3]) && match[3].length <= 512
        ? [{ blob: match[2], path: match[3] }] : [];
    });
    const log = (await git("log", "--no-notes", "--max-count=12", "--format=%H%x00%s%x00", commit, "--"))
      .split("\0").flatMap((item, index, fields) => index % 2 === 0 && objectId.test(item.trim())
        ? [{ commit: item.trim(), subject: fields[index + 1] }] : []);
    const blob = async ({ blob }: GitSource) => {
      const bytes = Number((await git("cat-file", "-s", blob)).trim());
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 64 * 1024) return;
      const text = await git("cat-file", "blob", blob);
      return text.includes("\0") ? undefined : text;
    };
    const result = await use({ commit, gitProof, tree, blob, log,
      checkoutDirectory: layout.gitDirectory, repositoryDirectory: layout.commonDirectory });
    const observed = await commitPosition(await checkoutLayout(checkout, signal), checkout.path, signal);
    if (JSON.stringify(observed) !== JSON.stringify(position)) {
      throw new Error("The repository changed while project knowledge was being inspected.");
    }
    return result;
  } finally { await rm(isolated, { recursive: true, force: true, maxRetries: 3 }); }
}
