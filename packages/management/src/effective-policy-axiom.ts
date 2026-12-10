import { execFile } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { PolicyAxiom, AxiomModules } from "./models/effective-policy-axiom.model.js";
export type {
  SourceIdentity,
  VerificationReport,
  VerificationRun,
  VerifyOptions,
  PolicyAxiom,
} from "./models/effective-policy-axiom.model.js";

export const axiomRevision = "ef35e6f5fb881db878a9547f124f8c28a08b414e";

const execute = promisify(execFile);

export async function loadPolicyAxiom(axiomRoot: string, evidenceRoot: string): Promise<PolicyAxiom> {
  if (!isAbsolute(axiomRoot) || !isAbsolute(evidenceRoot)) throw new Error("Axiom and evidence roots must be absolute paths.");
  const root = await realpath(axiomRoot);
  const git = (args: string[]) => execute("git", ["-C", root, ...args], { timeout: 5_000 });
  if ((await git(["rev-parse", "HEAD"])).stdout.trim() !== axiomRevision || (await git(["status", "--porcelain"])).stdout) {
    throw new Error("Use the extracted Axiom v1 runtime from the qualified release.");
  }
  const load = <Key extends keyof AxiomModules>(name: Key): Promise<AxiomModules[Key]> =>
    import(pathToFileURL(join(root, "packages", name, "dist/index.js")).href);
  const [contracts, policy, evidence, verification, core] = await Promise.all([
    load("contracts"), load("policy"), load("evidence"), load("verification"), readFile(join(root, "core/AXIOMS.md"), "utf8"),
  ]);
  const resolved = policy.resolvePolicy({ core: { path: "core/AXIOMS.md", version: "1", text: core }, profiles: [], checks: {} }, []);
  if (resolved.policy === undefined || resolved.diagnostics.length) throw new Error("The pinned core policy did not resolve.");
  const identity = resolved.policy.identity;
  await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
  const archive = await realpath(evidenceRoot);
  const store = new evidence.EvidenceStore(archive);
  return {
    axiomRoot: root,
    evidenceRoot: archive,
    parseBrief: (value) => contracts.taskBriefSchema.parse(value),
    parseHost: (value) => contracts.hostIdentitySchema.parse(value),
    policy: () => identity,
    snapshot: evidence.snapshotSource,
    plan: verification.planVerification,
    verify: (plan, host, options) => verification.executeVerification({ ...options, plan, host, store }),
    assess: (run) => verification.assessVerification(run, store),
    evidenceStartedAt: async (id) => (await store.read("acceptance", id))?.startedAt,
  };
}
