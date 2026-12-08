import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { companionCommand, installedRecoveryCommand, installRecoveryCompanion, matchesRecoveryPackage,
  answerOwnerManifest, answerOwnerRevision, checkpointOwnerManifest, checkpointOwnerRevision, messageOwnerManifest,
  recoveryManifest, stopOwnerManifest, triageAnswerOwnerManifest, triageAnswerOwnerRevision,
  type HermesRecoveryCommand, type HermesRecoveryPayload } from "./recovery-companion.js";
import { archiveAdmission, archiveReceipt, matchesArchiveReceipt, type HermesArchiveAdmission } from "./settled-archive.js";
import { matchesStopReceipt, workerStopAdmission, workerStopReceipt, workerStopScope, type HermesStopAdmission } from "./worker-stop.js";
import { matchesMessageReceipt, workerMessageAdmission, workerMessageReceipt, type HermesMessageAdmission } from "./worker-message.js";

const run = promisify(execFile);
const triageManifestSha256 = "3e650f99be8419c95e5bb63342bf546fef79ae09f1b5c0d04e24f2c707e6816e";
const preparedManifestSha256 = "b60eabee1addf23041d729d857cb6e285d0f7945b30716eb08aea86e54a08c9a";
const archiveManifestSha256 = "4e942db09246d829cc910e1ab461d8e00660bd2fbed949f64ecf3cf95382b7e3";
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const capabilityMetadata = z.object({
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  packageRevision: z.string(), ownerSha256: checksum,
});
const triageCapability = capabilityMetadata.extend({ capability: z.literal("conditional-triage-v2") });
const recoveryCapability = capabilityMetadata.extend({ capability: z.literal("conditional-triage-v3") });
const preparedCapability = capabilityMetadata.extend({ capability: z.literal("conditional-prepared-adoption-v1") });
const archiveCapability = capabilityMetadata.extend({ capability: z.literal("conditional-settled-archive-v1") });
const stopCapability = capabilityMetadata.extend({ capability: z.literal("conditional-worker-stop-v1") });
const messageCapability = capabilityMetadata.extend({ capability: z.literal("conditional-worker-message-v1") });
const unavailable = {
  available: false as const,
  reason: "The configured Hermes installation does not provide the reviewed Windows triage owner.",
};
const preparedUnavailable = "The configured Hermes installation does not provide reviewed held-card adoption.";
const archiveUnavailable = "The configured Hermes installation does not provide reviewed settled-run archive.";
const stopUnavailable = "The configured Hermes installation does not provide reviewed worker stop.";
const messageUnavailable = "The configured Hermes installation does not provide reviewed worker messages.";
const unresolved = { uncertain: "Reconcile the same operation before another admission." };
const unavailableResults = [
  z.strictObject({ denied: z.string().regex(/^[a-z-]+$/).max(64) }),
  z.strictObject({ uncertain: z.string().max(256) }),
  z.strictObject({ unavailable: z.string().max(256) }),
] as const;
const resultSchema = z.union([
  z.strictObject({ operation: z.string(), digest: checksum, card: z.string(), prior: z.int().positive(), released: z.literal("todo"),
    questionId: z.string().optional(), replyId: z.string().optional(), commentId: z.int().positive().optional() }),
  ...unavailableResults,
]);
const preparedReceipt = z.strictObject({
  operation: z.string(), digest: checksum, approval: checksum, card: z.string(), intakeKey: z.string(),
  preparedKey: z.string(), branch: z.string(), released: z.enum(["ready", "todo"]),
});
const preparedResult = z.union([preparedReceipt, ...unavailableResults]);
const archiveResult = z.union([archiveReceipt, ...unavailableResults]);
const stopResult = z.union([workerStopReceipt, ...unavailableResults]);
const messageResult = z.union([workerMessageReceipt, ...unavailableResults]);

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
    maxRetries?: 1 | null;
    priorClaim?: string; questionId?: string; replyId?: string; answer?: string; checkpoint?: string;
    blockLoop?: true; checkpointRun?: number; blockRecurrences?: number;
  };
}

export interface HermesPreparedAdmission {
  operation: string;
  digest: string;
  scope: {
    approval: string; board: string; branch: string; card: string;
    checkout: string; checkoutIdentity: string; intakeKey: string; intakeDigest: string;
    preparedKey: string; receiver: string; revision: string; instructions: string;
  };
}

export function digestPreparedAdmission(scope: HermesPreparedAdmission["scope"]): string {
  return sha256(JSON.stringify(scope, Object.keys(scope).sort()));
}

/** A local owner capability. Call only with the immutable descriptor from durable Activity admission. */
export class HermesTriageOwner {
  constructor(private readonly executable: string, private readonly env: NodeJS.ProcessEnv,
    private readonly runtimeCurrent?: () => Promise<boolean>) {}

  async capability() {
    const owner = await this.#qualifiedPackage();
    if (!owner) return unavailable;
    try {
      const result = triageCapability.safeParse(await this.#invoke(owner, ["--capability"]));
      if (result.success && result.data.revision === owner.pin.upstreamRevision &&
          result.data.packageRevision === owner.pin.packageRevision &&
          result.data.ownerSha256 === owner.pin.sourceSha256["kanban_db.py"]) {
        return { available: true as const, ...result.data };
      }
    } catch { /* Missing or unusable Windows owner. */ }
    return unavailable;
  }

  async #recoveryCommand(binding?: string) {
    const companion = await companionCommand(this.executable, this.env, binding);
    if (companion) return companion;
    const installed = await installedRecoveryCommand(this.executable, this.env);
    if (installed && (binding === undefined || installed.binding === binding)) return installed;
  }

  async #qualifyRecovery(owner: HermesRecoveryCommand) {
    const result = recoveryCapability.safeParse(await this.#run(owner, ["--capability"]));
    if (result.success && matchesRecoveryPackage(result.data)) return result.data;
  }

  async recoveryCapability(binding?: string) {
    try {
      const owner = await this.#recoveryCommand(binding);
      if (owner) {
        const result = await this.#qualifyRecovery(owner);
        if (result) return { available: true as const, ...result, binding: owner.binding, board: owner.board,
          answers: [answerOwnerRevision, checkpointOwnerRevision, triageAnswerOwnerRevision].includes(result.packageRevision),
          checkpointAnswers: [checkpointOwnerRevision, triageAnswerOwnerRevision].includes(result.packageRevision),
          triageAnswers: result.packageRevision === triageAnswerOwnerRevision };
      }
    } catch { /* Missing or unusable Windows recovery package. */ }
    return unavailable;
  }

  async installRecovery(payload: HermesRecoveryPayload, authorize: () => Promise<boolean>, answers = false) {
    try {
      if (this.runtimeCurrent && !await this.runtimeCurrent()) return this.recoveryCapability();
      const manifestHash = createHash("sha256").update(payload.manifest.replace(/\r\n/g, "\n")).digest("hex");
      const target = manifestHash === triageAnswerOwnerManifest ? triageAnswerOwnerRevision :
        manifestHash === checkpointOwnerManifest ? checkpointOwnerRevision :
          answers ? answerOwnerRevision : undefined;
      const available = await this.recoveryCapability();
      if (available.available && (target === triageAnswerOwnerRevision ? available.triageAnswers :
        target === checkpointOwnerRevision ? available.checkpointAnswers : !target || available.answers)) return available;
      if (await installRecoveryCompanion(this.executable, this.env, payload, authorize,
        async candidate => {
          const result = await this.#qualifyRecovery(candidate);
          return Boolean(result && (!target || result.packageRevision === target));
        })) return this.recoveryCapability();
    } catch { /* The original owner and its local state remain usable. */ }
    return unavailable;
  }

  async preparedCapability() {
    const owner = await this.#qualifiedPackage();
    if (owner?.prepared) {
      try {
        const result = preparedCapability.safeParse(await this.#invoke(owner, ["--prepared-capability"]));
        if (result.success && result.data.revision === owner.pin.upstreamRevision &&
            result.data.packageRevision === owner.pin.packageRevision &&
            result.data.ownerSha256 === owner.pin.sourceSha256["kanban_db.py"]) {
          return { available: true as const, ...result.data };
        }
      } catch { /* Missing or unusable Windows owner. */ }
    }
    return { available: false as const, reason: preparedUnavailable };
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

  async archiveCapability() {
    const owner = await this.#qualifiedPackage();
    if (owner?.archive) {
      try {
        const result = archiveCapability.safeParse(await this.#invoke(owner, ["--archive-capability"]));
        if (result.success && result.data.revision === owner.pin.upstreamRevision &&
            result.data.packageRevision === owner.pin.packageRevision &&
            result.data.ownerSha256 === owner.pin.sourceSha256["kanban_db.py"]) {
          return { available: true as const, ...result.data };
        }
      } catch { /* Missing or unusable Windows owner. */ }
    }
    return { available: false as const, reason: archiveUnavailable };
  }

  async archiveSettled(admission: HermesArchiveAdmission, authorize: () => void | Promise<void>): Promise<z.infer<typeof archiveResult>> {
    const owner = await this.#qualifiedPackage();
    if (!owner?.archive) return { unavailable: archiveUnavailable };
    const validated = archiveAdmission.safeParse(admission);
    if (!validated.success) return { denied: "descriptor" };
    const input = JSON.stringify(validated.data);
    if (Buffer.byteLength(input, "utf8") > 131_072) return { denied: "descriptor" };
    await authorize();
    try {
      const result = archiveResult.parse(await this.#invoke(owner, ["--archive-settled"], input));
      if ("archived" in result && !matchesArchiveReceipt(result, validated.data)) return unresolved;
      return result;
    } catch { return unresolved; }
  }

  async stopCapability() {
    const owner = await this.#qualifiedPackage();
    if (owner?.stop) {
      try {
        const result = stopCapability.parse(await this.#invoke(owner, ["--stop-capability"]));
        if (result.revision === owner.pin.upstreamRevision && result.packageRevision === owner.pin.packageRevision &&
            result.ownerSha256 === owner.pin.sourceSha256["kanban_db.py"]) return { available: true as const, ...result };
      } catch { /* Missing or unusable Windows stop owner. */ }
    }
    return { available: false as const, reason: stopUnavailable };
  }

  async messageCapability() {
    const owner = await this.#qualifiedPackage();
    if (owner?.message) {
      try {
        const result = messageCapability.parse(await this.#invoke(owner, ["--message-capability"]));
        if (result.revision === owner.pin.upstreamRevision && result.packageRevision === owner.pin.packageRevision &&
            result.ownerSha256 === owner.pin.sourceSha256["kanban_db.py"]) return { available: true as const, ...result };
      } catch { /* Missing or unusable Windows message owner. */ }
    }
    return { available: false as const, reason: messageUnavailable };
  }

  async appendMessage(input: HermesMessageAdmission, authorize: () => void) {
    const owner = await this.#qualifiedPackage();
    if (!owner?.message) return { unavailable: messageUnavailable };
    const parsed = workerMessageAdmission.safeParse(input);
    if (!parsed.success) return { denied: "descriptor" };
    authorize();
    try {
      const result = messageResult.parse(await this.#invoke(owner, ["--append-message"], JSON.stringify(parsed.data)));
      return "state" in result && !matchesMessageReceipt(result, parsed.data) ? unresolved : result;
    } catch { return unresolved; }
  }

  async stopScope(card: string, run: number) {
    const owner = await this.#qualifiedPackage();
    if (!owner?.stop) return { unavailable: stopUnavailable };
    try {
      const result = z.union([workerStopScope, ...unavailableResults]).parse(
        await this.#invoke(owner, ["--stop-scope"], JSON.stringify({ card, run })));
      return "card" in result && (result.card !== card || result.run !== run) ? unresolved : result;
    } catch { return unresolved; }
  }

  async requestStop(input: HermesStopAdmission, authorize: () => void) {
    return this.#stopOperation("--request-stop", input, authorize);
  }

  async observeStop(input: HermesStopAdmission, authorize: () => void) {
    return this.#stopOperation("--observe-stop", input, authorize);
  }

  async #stopOperation(flag: "--request-stop" | "--observe-stop", input: HermesStopAdmission, authorize: () => void) {
    const owner = await this.#qualifiedPackage();
    if (!owner?.stop) return { unavailable: stopUnavailable };
    const parsed = workerStopAdmission.safeParse(input);
    if (!parsed.success) return { denied: "descriptor" };
    authorize();
    try {
      const result = stopResult.parse(await this.#invoke(owner, [flag], JSON.stringify(parsed.data), 18_000));
      return "state" in result && !matchesStopReceipt(result, parsed.data) ? unresolved : result;
    } catch { return unresolved; }
  }

  async releaseAdmitted(admission: HermesTriageAdmission, recoveryBinding?: string): Promise<z.infer<typeof resultSchema>> {
    const owner = recoveryBinding === undefined ? await this.#qualifiedPackage() : await this.#recoveryCommand(recoveryBinding);
    if (!owner) return { unavailable: unavailable.reason };
    if ("binding" in owner ? owner.binding !== recoveryBinding : owner.recovery || admission.scope.blockKind !== undefined) {
      return { unavailable: unavailable.reason };
    }
    const input = JSON.stringify(admission);
    if (Buffer.byteLength(input, "utf8") > 131_072) return { denied: "descriptor" };
    try {
      const result = resultSchema.parse("args" in owner ? await this.#run(owner, [], input) : await this.#invoke(owner, [], input));
      if ("released" in result && (result.operation !== admission.operation || result.digest !== admission.digest ||
          result.card !== admission.scope.card || result.prior !== admission.scope.prior ||
          result.questionId !== admission.scope.questionId || result.replyId !== admission.scope.replyId ||
          (result.commentId !== undefined) !== (admission.scope.answer !== undefined))) return unresolved;
      return result;
    } catch { return unresolved; }
  }

  async adoptPrepared(admission: HermesPreparedAdmission): Promise<z.infer<typeof preparedResult>> {
    const owner = await this.#qualifiedPackage();
    if (!owner?.prepared) return { unavailable: preparedUnavailable };
    const input = JSON.stringify(admission);
    if (Buffer.byteLength(input, "utf8") > 131_072) return { denied: "descriptor" };
    try {
      const result = preparedResult.parse(await this.#invoke(owner, ["--adopt-prepared"], input));
      const { scope } = admission;
      if ("released" in result && (result.operation !== admission.operation || result.digest !== admission.digest ||
          result.card !== scope.card || result.intakeKey !== scope.intakeKey || result.preparedKey !== scope.preparedKey ||
          result.branch !== scope.branch || result.approval !== scope.approval)) return unresolved;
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
      const hash = sha256(manifest);
      const stop = [stopOwnerManifest, answerOwnerManifest, checkpointOwnerManifest, triageAnswerOwnerManifest].includes(hash);
      const message = stop || hash === messageOwnerManifest;
      const recovery = message || hash === recoveryManifest;
      const archive = hash === archiveManifestSha256 || recovery;
      const prepared = archive || hash === preparedManifestSha256;
      if (!prepared && hash !== triageManifestSha256) return;
      const pin = JSON.parse(manifest);
      if (basename(source) !== `hermes-agent-${pin.upstreamRevision}`) return;
      const helper = join(source, "praxis-hermes-triage-recovery.py");
      if (await realpath(helper) !== helper || sha256(await readFile(helper, "utf8")) !== pin.helperSha256) return;
      return { python: join(scripts, "python.exe"), helper, pin, prepared, archive, recovery, stop, message };
    } catch { /* Regular Hermes installs may lack the managed owner package. */ }
  }

  async #invoke(owner: { python: string; helper: string }, args: string[], input?: string, timeout?: number) {
    return this.#run({ python: owner.python, cwd: dirname(owner.helper), args: ["-I", "-B", owner.helper] }, args, input, timeout);
  }

  async #run(owner: { python: string; cwd: string; args: string[] }, args: string[], input?: string, timeout = 8_000) {
    if (this.runtimeCurrent && !await this.runtimeCurrent()) throw new Error("The verified native Worker runtime changed.");
    const process = run(owner.python, [...owner.args, ...args], {
      env: this.env, cwd: owner.cwd, timeout, maxBuffer: 8 * 1024, windowsHide: true,
    });
    process.child.stdin?.on("error", () => {});
    process.child.stdin?.end(input);
    return JSON.parse((await process).stdout);
  }
}
