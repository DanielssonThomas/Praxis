import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);
const manifestSha256 = "3e650f99be8419c95e5bb63342bf546fef79ae09f1b5c0d04e24f2c707e6816e";
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const capability = z.object({
  capability: z.literal("conditional-triage-v3"), revision: z.string().regex(/^[a-f0-9]{40}$/),
  packageRevision: z.string(), ownerSha256: checksum,
});
const unavailable = {
  available: false as const,
  reason: "The configured Hermes installation does not provide the reviewed Windows triage owner.",
};
const unresolved = { uncertain: "Reconcile the same operation before another admission." };
const resultSchema = z.union([
  z.strictObject({ operation: z.string(), digest: checksum, card: z.string(), prior: z.int().positive(), released: z.literal("todo") }),
  z.strictObject({ denied: z.string().regex(/^[a-z-]+$/).max(64) }),
  z.strictObject({ uncertain: z.string().max(256) }),
  z.strictObject({ unavailable: z.string().max(256) }),
]);

export interface HermesTriageAdmission {
  operation: string;
  digest: string;
  scope: {
    board: string;
    card: string;
    prior: number;
    title: string;
    body: string;
    receiver: string;
    checkout: string;
    checkoutIdentity: string;
    reason: string;
    guidance: string;
    blockKind?: "needs_input" | "transient";
  };
}

/** A local owner capability. Call only with the immutable descriptor from durable Activity admission. */
export class HermesTriageOwner {
  constructor(private readonly executable: string, private readonly env: NodeJS.ProcessEnv) {}

  async capability() {
    const owner = await this.#qualifiedPackage();
    if (!owner) return unavailable;
    try {
      const result = capability.safeParse(await this.#invoke(owner, ["--capability"]));
      if (result.success && result.data.revision === owner.pin.upstreamRevision &&
          result.data.packageRevision === owner.pin.packageRevision &&
          result.data.ownerSha256 === owner.pin.sourceSha256["kanban_db.py"]) {
        return { available: true as const, ...result.data };
      }
    } catch { /* Missing or unusable Windows owner. */ }
    return unavailable;
  }

  async checkoutIdentity(checkout: string) {
    const owner = await this.#qualifiedPackage();
    if (!owner || Buffer.byteLength(checkout, "utf8") > 32767) return;
    try {
      const schema = z.object({ checkoutIdentity: z.string().regex(/^[a-f0-9]{16}:[a-f0-9]{32}$/) });
      const result = schema.safeParse(await this.#invoke(owner, ["--checkout-identity"], JSON.stringify(checkout)));
      if (result.success) return result.data.checkoutIdentity;
    } catch { /* Missing or nonphysical checkout. */ }
  }

  async releaseAdmitted(admission: HermesTriageAdmission): Promise<z.infer<typeof resultSchema>> {
    const owner = await this.#qualifiedPackage();
    if (!owner) return { unavailable: unavailable.reason };
    const input = JSON.stringify(admission);
    if (Buffer.byteLength(input, "utf8") > 131_072) return { denied: "descriptor" };
    try {
      const result = resultSchema.parse(await this.#invoke(owner, [], input));
      if ("released" in result && (result.operation !== admission.operation || result.digest !== admission.digest ||
          result.card !== admission.scope.card || result.prior !== admission.scope.prior)) return unresolved;
      return result;
    } catch { return unresolved; }
  }

  async #qualifiedPackage() {
    if (process.platform !== "win32" || process.arch !== "x64" || !isAbsolute(this.executable)) return;
    try {
      const launcher = await realpath(this.executable);
      const scripts = dirname(launcher);
      const venv = dirname(scripts);
      if (basename(launcher).toLowerCase() !== "hermes.exe" || basename(scripts).toLowerCase() !== "scripts" ||
          basename(venv) !== ".venv") return;
      const source = dirname(venv);
      const manifest = (await readFile(join(source, "praxis-hermes-owner.json"), "utf8")).replace(/\r\n/g, "\n");
      if (sha256(manifest) !== manifestSha256) return;
      const pin = JSON.parse(manifest);
      if (basename(source) !== `hermes-agent-${pin.upstreamRevision}`) return;
      const helper = join(source, "praxis-hermes-triage-recovery.py");
      if (await realpath(helper) !== helper || sha256(await readFile(helper, "utf8")) !== pin.helperSha256) return;
      return { python: join(scripts, "python.exe"), helper, pin };
    } catch { /* Regular Hermes installs may lack the managed owner package. */ }
  }

  async #invoke(owner: { python: string; helper: string }, args: string[], input?: string) {
    const process = run(owner.python, ["-I", "-B", owner.helper, ...args], {
      env: this.env, cwd: dirname(owner.helper), timeout: 8_000, maxBuffer: 8 * 1024, windowsHide: true,
    });
    process.child.stdin?.on("error", () => {});
    process.child.stdin?.end(input);
    return JSON.parse((await process).stdout);
  }
}
