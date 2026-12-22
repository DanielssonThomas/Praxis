import { createHash } from "node:crypto";
export * from "./worktree-observer.js";
export { readClosedWorkerUsage, readWorkerTelemetry } from "./worker-telemetry.js";
export { digestPreparedAdmission, HermesTriageOwner } from "./triage-owner.js";
export type { HermesPreparedAdmission, HermesTriageAdmission } from "./models/triage-owner.model.js";
export { archiveReceipt, digestArchiveAdmission, matchesArchiveReceipt } from "./settled-archive.js";
export type { HermesArchiveAdmission, HermesArchiveReceipt } from "./settled-archive.js";
export { digestReviewedStop } from "./worker-stop.js";
export type { HermesStopAdmission, HermesStopReceipt, HermesStopScope } from "./worker-stop.js";
export { digestReviewedMessage, matchesMessageReceipt, reviewedWorkerMessageText, workerMessageReceipt } from "./worker-message.js";
export type { HermesMessageAdmission, HermesMessageReceipt } from "./worker-message.js";
export { differentWindowsProcessBirth } from "./windows-process-identity.js";
import { homedir } from "node:os";
import {
  contractVersion,
  runtimeOutputLimit,
  runtimeSessionStatusSchema,
  sessionIdSchema,
  sessionSchema,
  taskIdSchema,
  usageSchema,
} from "@praxis/contracts";
import type { RuntimeOutput, RuntimeSessionSnapshot, RuntimeSessionStatus, Usage } from "@praxis/contracts";
import { createParser } from "eventsource-parser";
import { z } from "zod";
import { RunActions } from "./run-actions.js";
import type { HermesRunAction } from "./run-actions.js";
import type {
  Capability,
  HermesCapabilities,
  HermesOutputCursor,
  ReadHermesTurnReceipt,
  RunInspection,
  RuntimeErrorCode,
} from "./models/hermes-runtime.model.js";
export type { HermesCapabilities, HermesOutputCursor, ReadHermesTurnReceipt } from "./models/hermes-runtime.model.js";

export function hermesEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: homedir(),
    HERMES_HOME: home,
    HERMES_DISABLE_LAZY_INSTALLS: "1",
    HERMES_NO_SYSTEMD: "1",
    TERM: "dumb",
  };
  for (const name of ["SystemRoot", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "HERMES_RUNTIME_DIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

const runId = z.string().regex(/^run_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const hermesAssignmentSchema = z.strictObject({
  schemaVersion: z.literal(contractVersion),
  taskId: taskIdSchema,
  sessionId: sessionIdSchema,
  runId,
});
export type HermesAssignment = z.infer<typeof hermesAssignmentSchema>;

const catalogEntry = z.object({ name: z.string().min(1).max(256), description: z.string().nullish() });
const skillCatalog = z.array(catalogEntry.extend({ disabled: z.boolean().optional() })).max(4096);
const toolCatalog = z.object({ data: z.array(catalogEntry.extend({
  enabled: z.boolean(), configured: z.boolean(),
})).max(4096) });

const nativeCapabilitiesSchema = z.object({
  platform: z.literal("hermes-agent"),
  auth: z.object({ type: z.literal("bearer"), required: z.literal(true) }),
  features: z.record(z.string(), z.unknown()),
});
const receiptSchema = z.object({
  run_id: runId,
  session_id: z.string(),
  status: z.string(),
  output: z.string().nullish(),
  usage: z.unknown().optional(),
});
const nativeUsageSchema = z.object({
  input_tokens: z.int().nonnegative().optional(),
  output_tokens: z.int().nonnegative().optional(),
});
const nativeStreamEvent = z.object({
  event: z.string(),
  run_id: runId,
  seq: z.int().nonnegative().optional(),
  delta: z.unknown().optional(),
  output: z.unknown().optional(),
  tool: z.unknown().optional(),
  tool_call_id: z.unknown().optional(),
});
const creationSchema = z.object({ run_id: runId });
const stopSchema = z.object({ run_id: runId.optional(), status: z.string() });
const promptSchema = z.string().refine((text) => text.trim().length > 0);
const turnIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const manualGuidanceSchema = z.string().trim().min(1).max(1_000);
const steerSchema = z.object({ run_id: runId, accepted: z.literal(true) });
const transcriptPageSize = 100;
const transcriptSchema = z.object({
  session_id: z.string(),
  pagination: z.object({
    limit: z.int().positive(), offset: z.int().nonnegative(), order: z.literal("latest"), returned: z.int().nonnegative(),
  }),
  data: z.array(z.object({
    id: z.int().positive(), role: z.string(), content: z.unknown(), display_kind: z.string().nullish(),
  })).max(transcriptPageSize),
});
const steerOpen = "[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\n";
const steerClose = "\n[/OUT-OF-BAND USER MESSAGE]";

export class HermesRuntimeError extends Error {
  constructor(readonly code: RuntimeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HermesRuntimeError";
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown, code: "invalid_input" | "invalid_response", message: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new HermesRuntimeError(code, message);
}

function loopbackEndpoint(value: string): { baseUrl: string; profile: string | undefined } {
  // Check the input before URL parsing can normalize escaped paths or dot segments.
  const match = /^https?:\/\/(?:[a-z0-9.]+|\[[0-9a-f:.]+\])(?::[0-9]+)?(\/[^\\?#\s]*)?$/i.exec(value);
  const path = match?.[1] ?? "/";
  const url = match?.[0] === value ? URL.parse(value) : null;
  const profile = /^\/p\/([a-z0-9][a-z0-9_-]{0,63})\/?$/.exec(path)?.[1];
  if (!url || !["127.0.0.1", "[::1]"].includes(url.hostname) || (path !== "/" && profile === undefined)) {
    throw new HermesRuntimeError("invalid_input", "Set Hermes to an explicit loopback HTTP(S) URL with an optional /p/<profile> path.");
  }
  return { baseUrl: url.origin + path.replace(/\/$/, ""), profile: profile === "default" ? undefined : profile };
}

function nativeSessionFor(taskId: string, sessionId: string, profile?: string): string {
  const identity = createHash("sha256").update(taskId).update("\0").update(sessionId);
  if (profile !== undefined) identity.update("\0").update(profile);
  return `praxis-${identity.digest("hex")}`;
}

function turnKey(nativeSession: string, turnId: string): string {
  return `praxis-turn-${createHash("sha256").update(nativeSession).update("\0").update(turnId).digest("hex")}`;
}

// Hermes fingerprints the sorted, compact request body plus the optional gateway session key.
function turnFingerprint(nativeSession: string, input: string): string {
  return createHash("sha256").update(JSON.stringify({
    body: { input, session_id: nativeSession }, gateway_session_key: "",
  })).digest("hex");
}

function nativeFeature(features: Record<string, unknown>, name: string): Capability {
  return features[name] === true
    ? { available: true }
    : { available: false, reason: `Hermes does not advertise ${name}.` };
}

function requireCapability(capability: Capability): void {
  if (!capability.available) throw new HermesRuntimeError("unsupported", capability.reason);
}

function normalizeStatus(status: string): RuntimeSessionStatus {
  if (status === "cancelled") return "stopped";
  if (status === "started") return "running";
  const normalized = runtimeSessionStatusSchema.safeParse(status);
  return normalized.success ? normalized.data : "unknown";
}

function normalizeOutput(text: string | null | undefined): RuntimeOutput {
  if (!text) {
    return { availability: "unavailable", reason: "The Hermes run receipt does not contain output." };
  }
  const truncated = text.length > runtimeOutputLimit;
  const tail = truncated ? text.slice(-runtimeOutputLimit).replace(/^[\uDC00-\uDFFF]/, "") : text;
  return { availability: "available", text: tail, truncated };
}

function normalizeUsage(value: unknown, assignment: HermesAssignment): Usage {
  const observed = nativeUsageSchema.safeParse(value);
  const identity = {
    schemaVersion: contractVersion,
    id: `usage_${createHash("sha256").update(assignment.sessionId).update("\0").update(assignment.runId).digest("hex")}`,
    sessionId: assignment.sessionId,
  };
  if (observed.success && (observed.data.input_tokens !== undefined || observed.data.output_tokens !== undefined)) {
    return usageSchema.parse({
      ...identity, metering: "reported",
      inputTokens: observed.data.input_tokens, outputTokens: observed.data.output_tokens,
    });
  }
  return usageSchema.parse({ ...identity, metering: "unknown", reason: "Hermes has not reported usage for this run." });
}

export class HermesRuntime {
  readonly #baseUrl: string;
  readonly #profile: string | undefined;
  readonly #apiKey: () => string;

  constructor(options: { origin: string; apiKey: string | (() => string) }) {
    const { baseUrl, profile } = loopbackEndpoint(options.origin);
    this.#baseUrl = baseUrl;
    this.#profile = profile;
    const apiKey = options.apiKey;
    if (typeof apiKey !== "function" && (typeof apiKey !== "string" || !/^[!-~]+$/.test(apiKey))) {
      throw new HermesRuntimeError("invalid_input", "Supply a Hermes bearer credential outside the Praxis settings file.");
    }
    this.#apiKey = typeof apiKey === "function" ? apiKey : () => apiKey;
  }

  async capabilities(signal?: AbortSignal): Promise<HermesCapabilities> {
    const response = await this.#request("/v1/capabilities", { signal });
    const { features } = parse(nativeCapabilitiesSchema, response, "invalid_response",
      "Hermes did not report an authenticated API capabilities document.");
    return {
      submission: nativeFeature(features, "run_submission"),
      inspection: nativeFeature(features, "run_status"),
      stop: nativeFeature(features, "run_stop"),
      liveOutput: nativeFeature(features, "run_events_sse"),
      manualGuidance: features.run_steer === true
        ? nativeFeature(features, "session_resources") : nativeFeature(features, "run_steer"),
      kanban: { available: false, reason: "The Runs API has no Kanban board control." },
    };
  }

  async readCatalog(kind: "skills" | "tools", managedSkills?: () => Promise<unknown>) {
    const options = () => ({ signal: AbortSignal.timeout(6000) });
    const toolsets = parse(toolCatalog, await this.#request("/v1/toolsets", options()), "invalid_response",
      "Hermes did not report its toolsets.").data;
    if (kind === "tools") {
      return toolsets.map(({ name, description, enabled, configured }) => ({
        name, description: description?.slice(0, 500) ?? "", available: enabled && configured,
      }));
    }
    const skills: unknown = managedSkills ? await managedSkills()
      : z.object({ data: skillCatalog }).parse(await this.#request("/v1/skills", options())).data;
    const enabled = toolsets.some(({ name, enabled }) => name === "skills" && enabled);
    return parse(skillCatalog, skills, "invalid_response", "Hermes did not report its skills.")
      .map(({ name, description, disabled }) => ({
        name, description: description?.slice(0, 500) ?? "", available: enabled && disabled !== true,
      }));
  }

  createAssignment(sessionValue: unknown, promptValue: unknown): Promise<HermesAssignment> {
    return this.#submitAssignment(sessionValue, promptValue);
  }

  async submitTurn(
    sessionValue: unknown, promptValue: unknown, turnIdValue: unknown, beforeSend?: (fingerprint: string) => void,
  ): Promise<HermesAssignment> {
    const turnId = parse(turnIdSchema, turnIdValue, "invalid_input", "Supply a valid Praxis turn identity.");
    return this.#submitAssignment(sessionValue, promptValue, turnId, beforeSend);
  }

  async #submitAssignment(
    sessionValue: unknown, promptValue: unknown, turnId?: string, beforeSend?: (fingerprint: string) => void,
  ): Promise<HermesAssignment> {
    const session = parse(sessionSchema, sessionValue, "invalid_input", "Supply a valid Praxis session.");
    const prompt = parse(promptSchema, promptValue, "invalid_input", "Supply a nonblank assignment prompt.");
    requireCapability((await this.capabilities()).submission);

    const nativeSession = nativeSessionFor(session.taskId, session.id, turnId === undefined ? undefined : this.#profile);
    const idempotencyKey = turnId === undefined ? nativeSession : turnKey(nativeSession, turnId);
    // Persist only the fingerprint of the final rendered request before it can leave the host.
    beforeSend?.(turnFingerprint(nativeSession, prompt));
    const receipt = await this.#request("/v1/runs", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ input: prompt, session_id: nativeSession }),
    });
    const { run_id } = parse(creationSchema, receipt, "invalid_response", "Hermes did not return a native run ID.");
    return { schemaVersion: contractVersion, taskId: session.taskId, sessionId: session.id, runId: run_id };
  }

  async recoverTurn(
    sessionValue: unknown, turnIdValue: unknown, proof: { promptDigest: string; fingerprint?: string },
    read: ReadHermesTurnReceipt,
  ) {
    const session = parse(sessionSchema, sessionValue, "invalid_input", "Supply a valid Praxis session.");
    const turnId = parse(turnIdSchema, turnIdValue, "invalid_input", "Supply a valid Praxis turn identity.");
    const profile = this.#profile;
    if (!profile) return;
    const signal = AbortSignal.timeout(6_000);
    const credential = this.#apiKey();
    const nativeSession = nativeSessionFor(session.taskId, session.id, profile);
    let fingerprint = proof.fingerprint;
    if (!fingerprint) {
      // Older ordinary turns retained only the input digest. History can reconstruct that
      // fingerprint, but never proves admission or identifies a run by itself.
      const rows = await this.#readTranscript(nativeSession, 24, 0, signal);
      const prompt = rows.find(row => row.role === "user" && typeof row.content === "string" &&
        createHash("sha256").update(row.content).digest("hex") === proof.promptDigest)?.content;
      if (typeof prompt !== "string") return;
      fingerprint = turnFingerprint(nativeSession, prompt);
    }
    const query = { profile, nativeSession, idempotencyKey: turnKey(nativeSession, turnId), fingerprint };
    const run = runId.safeParse(await read(query));
    if (!run.success) return;
    const assignment: HermesAssignment = {
      schemaVersion: contractVersion, taskId: session.taskId, sessionId: session.id, runId: run.data,
    };
    requireCapability((await this.capabilities(signal)).inspection);
    const inspection = await this.#readRun(assignment, signal);
    if (inspection.nativeSessionId !== nativeSession || (await read(query)) !== run.data ||
        signal.aborted || this.#apiKey() !== credential) return;
    return { assignment, snapshot: inspection.snapshot };
  }

  async inspectAssignment(value: unknown): Promise<RuntimeSessionSnapshot> {
    const assignment = parse(hermesAssignmentSchema, value, "invalid_input", "Supply a valid Hermes assignment reference.");
    requireCapability((await this.capabilities()).inspection);
    return (await this.#readRun(assignment)).snapshot;
  }

  async readTurnHistory(
    sessionValue: unknown, presentUserPrompt: (text: string) => string = (text) => text, signal?: AbortSignal,
  ): Promise<{ role: "user" | "assistant"; text: string }[]> {
    const session = parse(sessionSchema, sessionValue, "invalid_input", "Supply a valid Praxis session.");
    const nativeSession = nativeSessionFor(session.taskId, session.id, this.#profile);
    try {
      const rows = await this.#readTranscript(nativeSession, 24, 0, signal);
      return rows.flatMap(({ role, content }) => {
        if ((role !== "user" && role !== "assistant") || typeof content !== "string") return [];
        const output = normalizeOutput(role === "user" ? presentUserPrompt(content) : content);
        return output.availability === "available" ? [{ role, text: output.text }] : [];
      });
    } catch (error) {
      if (error instanceof HermesRuntimeError && error.code === "not_found") return [];
      throw error;
    }
  }

  readTurnSession<T>(sessionValue: unknown, read: (sessionId: string) => Promise<T>): Promise<T> {
    const session = parse(sessionSchema, sessionValue, "invalid_input", "Supply a valid Praxis session.");
    return read(nativeSessionFor(session.taskId, session.id, this.#profile));
  }

  async inspectLiveAssignment(value: unknown, previous?: HermesOutputCursor): Promise<RunInspection & {
    cursor?: HermesOutputCursor; actions?: HermesRunAction[];
  }> {
    const assignment = parse(hermesAssignmentSchema, value, "invalid_input", "Supply a valid Hermes assignment reference.");
    const capabilities = await this.capabilities();
    requireCapability(capabilities.inspection);
    const { snapshot, usage } = await this.#readRun(assignment);
    const inspected = { snapshot, usage };
    if (snapshot.status !== "queued" && snapshot.status !== "running" && snapshot.status !== "waiting_for_approval"
      && snapshot.status !== "stopping") {
      if (snapshot.output.availability === "unavailable" && previous?.runId === assignment.runId
        && previous.output.availability === "available") {
        return { ...inspected, snapshot: { ...snapshot, output: previous.output }, cursor: previous };
      }
      return inspected;
    }
    if (!capabilities.liveOutput.available) {
      return snapshot.output.availability === "available" ? inspected : {
        ...inspected,
        snapshot: { ...snapshot, output: { availability: "unavailable", reason: capabilities.liveOutput.reason } },
      };
    }
    const cursor = await this.#readLiveOutput(assignment, previous);
    return {
      ...inspected,
      snapshot: { ...snapshot, output: cursor.output.availability === "available" ? cursor.output
        : snapshot.output.availability === "available" ? snapshot.output : cursor.output },
      cursor,
      actions: cursor.tools?.labels(),
    };
  }

  async stopAssignment(value: unknown, authorize?: () => Promise<void>): Promise<RuntimeSessionSnapshot> {
    const assignment = parse(hermesAssignmentSchema, value, "invalid_input", "Supply a valid Hermes assignment reference.");
    const { inspection, stop } = await this.capabilities();
    requireCapability(stop);
    requireCapability(inspection);

    const { snapshot: state } = await this.#readRun(assignment);
    if (state.status === "unknown") {
      throw new HermesRuntimeError("unsupported", "Hermes did not report a controllable run state.");
    }
    if (state.status !== "queued" && state.status !== "running" && state.status !== "waiting_for_approval") return state;

    await authorize?.();
    const receipt = await this.#request(`/v1/runs/${assignment.runId}/stop`, { method: "POST" });
    const stopped = parse(stopSchema, receipt, "invalid_response", "Hermes did not acknowledge the stop request.");
    if (stopped.run_id !== undefined && stopped.run_id !== assignment.runId) {
      throw new HermesRuntimeError("assignment_mismatch", "Hermes acknowledged a different run.");
    }
    if (stopped.status === "stopping") return { ...state, status: "stopping" };
    return (await this.#readRun(assignment)).snapshot;
  }

  async guidanceReady(value: unknown): Promise<boolean> {
    const assignment = parse(hermesAssignmentSchema, value, "invalid_input", "Supply a valid Hermes assignment reference.");
    return (await this.#guidanceTarget(assignment)) !== undefined;
  }

  async guidanceBaseline(value: unknown): Promise<number> {
    const assignment = parse(hermesAssignmentSchema, value, "invalid_input", "Supply a valid Hermes assignment reference.");
    const nativeSessionId = await this.#guidanceTarget(assignment);
    if (nativeSessionId === undefined) {
      throw new HermesRuntimeError("unsupported", "Hermes is not accepting guidance for this run.");
    }
    return (await this.#readTranscript(nativeSessionId, 1)).at(-1)?.id ?? 0;
  }

  async #guidanceTarget(assignment: HermesAssignment): Promise<string | undefined> {
    const { inspection, manualGuidance } = await this.capabilities();
    if (!inspection.available || !manualGuidance.available) return;
    const { snapshot, nativeSessionId } = await this.#readRun(assignment);
    return snapshot.status === "running" ? nativeSessionId : undefined;
  }

  async steerAssignment(value: unknown, textValue: unknown, authorize: () => Promise<void>): Promise<void> {
    const assignment = parse(hermesAssignmentSchema, value, "invalid_input", "Supply a valid Hermes assignment reference.");
    const text = parse(manualGuidanceSchema, textValue, "invalid_input", "Supply nonblank operator guidance.");
    if (!await this.guidanceReady(assignment)) {
      throw new HermesRuntimeError("unsupported", "Hermes is not accepting guidance for this run.");
    }
    await authorize();
    const response = await this.#request(`/v1/runs/${assignment.runId}/steer`, {
      method: "POST", body: JSON.stringify({ input: text }),
    });
    const accepted = parse(steerSchema, response, "invalid_response", "Hermes did not identify an accepted guidance request.");
    if (accepted.run_id !== assignment.runId) {
      throw new HermesRuntimeError("assignment_mismatch", "Hermes acknowledged guidance on another run.");
    }
  }

  async reconcileGuidance(value: unknown, after: number, textDigest: string): Promise<"delivered" | "recorded" | undefined> {
    const assignment = parse(hermesAssignmentSchema, value, "invalid_input", "Supply a valid Hermes assignment reference.");
    const { snapshot, nativeSessionId } = await this.#readRun(assignment);
    const terminal = ["completed", "failed", "stopped", "interrupted"].includes(snapshot.status);
    const deadline = AbortSignal.timeout(20_000);
    let boundary: string | undefined;
    for (let offset = 0; ; offset += transcriptPageSize - 1) {
      const rows = await this.#readTranscript(nativeSessionId, transcriptPageSize, offset, deadline);
      if (boundary !== undefined && JSON.stringify(rows.at(-1)) !== boundary) {
        throw new HermesRuntimeError("unavailable", "The Hermes transcript changed during verification. Try again.");
      }
      for (const row of rows) {
        if (row.id <= after || row.role !== "user" || typeof row.content !== "string") continue;
        const delivered = row.display_kind === "steer" && row.content.startsWith(steerOpen) && row.content.endsWith(steerClose);
        if (!delivered && !terminal) continue;
        const text = delivered ? row.content.slice(steerOpen.length, -steerClose.length) : row.content;
        if (createHash("sha256").update(text).digest("hex") === textDigest) return delivered ? "delivered" : "recorded";
      }
      if (rows.length < transcriptPageSize || rows[0].id <= after) return;
      boundary = JSON.stringify(rows[0]);
    }
  }

  async #readTranscript(session: string, limit: number, offset = 0, signal?: AbortSignal) {
    const response = await this.#request(
      `/api/sessions/${session}/messages?limit=${limit}&offset=${offset}&order=latest&include_compacted=true`, { signal },
    );
    const transcript = parse(transcriptSchema, response, "invalid_response", "Hermes did not return a usable transcript.");
    if (transcript.session_id !== session) {
      throw new HermesRuntimeError("assignment_mismatch", "The Hermes transcript does not match the exact Praxis session.");
    }
    const { pagination, data } = transcript;
    if (pagination.limit !== limit || pagination.offset !== offset || pagination.returned !== data.length
      || data.length > limit || data.some(({ id }, index) => index > 0 && id <= data[index - 1].id)) {
      throw new HermesRuntimeError("invalid_response", "Hermes did not return a usable transcript page.");
    }
    return data;
  }

  async #readRun(assignment: HermesAssignment, signal?: AbortSignal): Promise<RunInspection & { nativeSessionId: string }> {
    const value = await this.#request(`/v1/runs/${assignment.runId}`, { signal });
    const receipt = parse(receiptSchema, value, "invalid_response", "Hermes returned an invalid run receipt.");
    const legacySession = nativeSessionFor(assignment.taskId, assignment.sessionId);
    const scopedSession = this.#profile === undefined ? legacySession
      : nativeSessionFor(assignment.taskId, assignment.sessionId, this.#profile);
    if (receipt.run_id !== assignment.runId || (receipt.session_id !== legacySession && receipt.session_id !== scopedSession)) {
      throw new HermesRuntimeError("assignment_mismatch", "The Hermes run does not match the Praxis assignment.");
    }
    return {
      nativeSessionId: receipt.session_id,
      snapshot: {
        schemaVersion: contractVersion,
        taskId: assignment.taskId,
        sessionId: assignment.sessionId,
        status: normalizeStatus(receipt.status),
        output: normalizeOutput(receipt.output),
      },
      usage: normalizeUsage(receipt.usage, assignment),
    };
  }

  async #readLiveOutput(assignment: HermesAssignment, previous?: HermesOutputCursor): Promise<HermesOutputCursor> {
    const cursor: HermesOutputCursor = previous?.runId === assignment.runId ? previous : {
      runId: assignment.runId,
      seq: -1,
      truncated: false,
      output: { availability: "unavailable", reason: "Hermes has not published live output." },
    };
    let seq = cursor.seq;
    let output = cursor.output;
    let truncated = cursor.truncated;
    const tools = new RunActions(cursor.tools);
    const parser = createParser({
      onEvent(frame) {
        let decoded: unknown;
        try {
          decoded = JSON.parse(frame.data);
        } catch {
          throw new HermesRuntimeError("invalid_response", "Hermes returned a malformed stream event.");
        }
        const event = parse(nativeStreamEvent, decoded, "invalid_response", "Hermes returned an invalid stream event.");
        if (event.run_id !== assignment.runId) {
          throw new HermesRuntimeError("assignment_mismatch", "A Hermes stream event belongs to another run.");
        }
        if (event.event === "replay.truncated") {
          truncated = true;
          tools.clear();
          if (output.availability === "available") output = { ...output, truncated: true };
          return;
        }
        if (event.seq === undefined || event.seq <= seq) return;
        seq = event.seq;
        tools.update({ ...event, seq });
        if (event.event === "message.delta" && typeof event.delta === "string") {
          const prefix = output.availability === "available" ? output.text : "";
          output = normalizeOutput(prefix + event.delta);
          if (output.availability === "available") {
            truncated ||= output.truncated;
            if (truncated) output = { ...output, truncated: true };
          }
        } else if (event.event === "run.completed" && typeof event.output === "string") {
          output = normalizeOutput(event.output);
          truncated = output.availability === "available" && output.truncated;
        }
        if (["run.completed", "run.failed", "run.cancelled", "run.interrupted"].includes(event.event)) tools.clear();
      },
    });
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (seq >= 0) headers["Last-Event-ID"] = String(seq);
    const signal = AbortSignal.timeout(350);
    try {
      const response = await this.#response(`/v1/runs/${assignment.runId}/events`, { headers, signal });
      if (!response.headers.get("content-type")?.startsWith("text/event-stream") || response.body === null) {
        await response.body?.cancel();
        throw new HermesRuntimeError("invalid_response", "Hermes did not provide a run event stream.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
        }
        parser.feed(decoder.decode());
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch (error) {
      if (error instanceof HermesRuntimeError && error.code === "not_found") {
        tools.clear();
        if (output.availability === "unavailable") {
          output = { availability: "unavailable", reason: "The native Hermes stream is unavailable or its replay buffer expired." };
        }
      } else if (!signal.aborted || (error instanceof HermesRuntimeError
        && (error.code === "assignment_mismatch" || error.code === "invalid_response"))) {
        throw error;
      }
    }
    return { runId: assignment.runId, seq, output, truncated, tools };
  }

  async #response(path: string, options: RequestInit = {}): Promise<Response> {
    const headers = new Headers(options.headers);
    try {
      const apiKey = this.#apiKey();
      if (typeof apiKey !== "string" || !/^[!-~]+$/.test(apiKey)) throw new Error("Unavailable bearer.");
      headers.set("Authorization", `Bearer ${apiKey}`);
    } catch (error) {
      throw new HermesRuntimeError("unauthorized", "The current Hermes credential could not be verified.", { cause: error });
    }
    if (options.body !== undefined) headers.set("Content-Type", "application/json");

    let response: Response;
    try {
      response = await fetch(this.#baseUrl + path, {
        ...options,
        headers,
        redirect: "error",
        signal: options.signal ?? AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new HermesRuntimeError("unavailable", "Could not reach the local Hermes API.", { cause: error });
    }

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new HermesRuntimeError("unauthorized", "Hermes refused the configured bearer credential or its scope.");
      }
      if (response.status === 404) {
        throw new HermesRuntimeError("not_found", "The requested Hermes run or API route is unavailable.");
      }
      const code = response.status >= 500 || response.status === 429 ? "unavailable" : "native_refused";
      throw new HermesRuntimeError(code, `Hermes refused the API request (HTTP ${response.status}).`);
    }
    return response;
  }

  async #request(path: string, options: RequestInit = {}): Promise<unknown> {
    const response = await this.#response(path, options);
    try {
      return await response.json();
    } catch (error) {
      throw new HermesRuntimeError("invalid_response", "Hermes did not return a JSON response.", { cause: error });
    }
  }
}
