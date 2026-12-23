import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { WorkerQuestionScope } from "@praxis/contracts";
import { deniedWindowsProcessReused, differentWindowsProcessBirth } from "./windows-process-identity.js";
import type {
  NativeWorktreeScope,
  NativeRecovery,
  NativeBlockedQuestion,
} from "./models/worktree-observer.model.js";
export type { NativeWorktreeScope, NativeBlockedQuestion } from "./models/worktree-observer.model.js";

const nativeId = z.string().regex(/^t_[a-f0-9]{8,64}$/);
const taskShape = z.object({
  id: nativeId, status: z.string(), assignee: z.string().nullable(), workspace_kind: z.string(),
  workspace_path: z.string().nullable(), current_run_id: z.int().positive().nullable(),
  claim_lock: z.string().nullable(), claim_expires: z.int().nullable(), worker_pid: z.int().positive().nullable(),
});
const runShape = z.object({
  id: z.int().positive(), status: z.string(), outcome: z.string().nullable(), ended_at: z.int().nullable(),
  worker_pid: z.int().positive().nullable(), claim_lock: z.string().nullable(),
  summary: z.string().nullable(),
  metadata: z.string().nullable(),
});
const eventShape = z.object({ kind: z.string(), run_id: z.int().positive(), payload: z.string().nullable() });
const processShape = z.object({
  pid: z.int().positive(),
  started_at: z.string().regex(/^[^|]{0,256}\|[0-9]+(?:\.[0-9]+)?$/),
});
const boundShape = processShape.extend({ claim_lock: z.string().min(1) });
const claimedShape = z.object({ lock: z.string().min(1), run_id: z.int().positive() });
const resultShape = z.object({ pid: z.int().positive(), exit_code: z.int(), claim_lock: z.string().min(1) });
const worktreeReceiptLimit = 326;
export type NativeWorktreeObservation = {
  board?: string;
  activeRunId?: string;
  attempts?: { runId: string; startedAt: string; endedAt?: string; heartbeatAt?: string; provider?: string; model?: string }[];
  taskId: string; status: string; runId?: string; outcome?: "completed" | "failed" | "unknown";
  workerSettled: boolean; release: boolean; summary?: string;
  blockLoop?: true;
  triage?: NativeRecovery;
  triageQuestionUncertain?: true;
  blockedQuestion?: NativeBlockedQuestion;
  collaboration?: z.infer<typeof collaborationShape>;
};
// Keep proof private to the native observation. It must not be copied into a status or a transcript.
const reviewProofs = new WeakMap<NativeWorktreeObservation, { path: string; claim: string; boardIdentity: string }>();

export function workerReviewBoardIdentity(path: string) {
  try {
    const file = lstatSync(path, { bigint: true });
    if (file.isFile() && file.nlink === 1n) {
      return createHash("sha256").update(JSON.stringify([file.dev, file.ino, file.birthtimeNs].map(String))).digest("hex");
    }
  } catch { /* Missing or replaced board cannot match the reviewed identity. */ }
}

export function matchesSettledReview(observation: NativeWorktreeObservation, scope: WorkerQuestionScope) {
  const proof = reviewProofs.get(observation);
  return Boolean(proof && proof.claim === scope.claim && proof.boardIdentity === scope.boardIdentity &&
    scope.card === observation.taskId && String(scope.run) === observation.runId &&
    workerReviewBoardIdentity(proof.path) === scope.boardIdentity);
}

const handoffItems = z.array(z.string().trim().min(1).max(350).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))).max(8).optional();
const collaborationShape = z.strictObject({ facts: handoffItems, decisions: handoffItems, messages: handoffItems, evidence: handoffItems });
const collaborationMetadata = z.object({ praxisCollaboration: collaborationShape });
const recoveryReason = z.string().min(1).max(3000).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
const recoveryBlockKind = z.enum(["needs_input", "transient"]);
const questionTokens = (reason: string) => reason.match(/(?<![A-Za-z0-9_])event_[a-f0-9]{64}(?![A-Za-z0-9_])/g) ?? [];

function readRecoverySnapshot(database: DatabaseSync, card: string) {
  return z.object({ title: z.string().min(1).max(4000), body: z.string().max(64_000),
      block_kind: recoveryBlockKind, block_recurrences: z.int().positive(), max_retries: z.union([z.literal(1), z.null()]) })
      .safeParse(database.prepare(`SELECT title,body,block_kind,block_recurrences,max_retries FROM tasks WHERE id=?
        AND model_override IS NULL AND provider_override IS NULL AND reasoning_effort IS NULL AND skills IS NULL
        AND goal_mode=0 AND goal_max_turns IS NULL AND max_runtime_seconds IS NULL
        AND workflow_template_id IS NULL AND current_step_key IS NULL AND completion_contract='local-only'`).get(card));
}

function readTriage(database: DatabaseSync, card: string, run: z.infer<typeof runShape>, boardPath: string) {
  try {
    const snapshot = readRecoverySnapshot(database, card);
    const reported = database.prepare("SELECT CASE WHEN length(payload)<=16384 THEN payload END AS payload FROM task_events "
      + "WHERE task_id=? AND run_id=? AND kind='block_loop_detected' ORDER BY rowid DESC LIMIT 1").get(card, run.id);
    const event = z.object({ kind: recoveryBlockKind, reason: recoveryReason, source_status: z.enum(["ready", "review"]),
      recurrences: z.int().positive(), limit: z.int().min(2) })
      .safeParse(parseEvent(typeof reported?.payload === "string" ? reported.payload : null));
    if (snapshot.success && event.success && run.summary === event.data.reason && snapshot.data.block_kind === event.data.kind &&
        (event.data.kind !== "transient" || event.data.source_status === "ready") &&
        snapshot.data.block_recurrences === event.data.recurrences && event.data.recurrences >= event.data.limit) {
      return { boardPath, title: snapshot.data.title, body: snapshot.data.body, reason: event.data.reason,
        blockKind: event.data.kind, maxRetries: snapshot.data.max_retries, sourceStatus: event.data.source_status,
        blockRecurrences: event.data.recurrences };
    }
  } catch { /* Older native boards may have no recovery evidence. */ }
}

function readBlockedQuestion(database: DatabaseSync, card: string, run: z.infer<typeof runShape>, boardPath: string):
  NativeWorktreeObservation["blockedQuestion"] {
  try {
    const snapshot = readRecoverySnapshot(database, card);
    const rows = database.prepare(`SELECT CASE WHEN length(payload)<=16384 THEN payload END AS payload
      FROM task_events WHERE task_id=? AND run_id=? AND kind IN ('blocked','block_loop_detected') LIMIT 2`).all(card, run.id);
    const event = z.strictObject({ kind: z.literal("needs_input"), reason: recoveryReason,
      source_status: z.literal("ready"), recurrences: z.literal(1) })
      .safeParse(parseEvent(typeof rows[0]?.payload === "string" ? rows[0].payload : null));
    if (rows.length !== 1 || !snapshot.success || !event.success || !run.claim_lock || run.summary !== event.data.reason ||
        snapshot.data.block_kind !== "needs_input" || snapshot.data.block_recurrences !== 1) return;
    const reason = event.data.reason;
    const questions = questionTokens(reason);
    const recovery = { boardPath, title: snapshot.data.title, body: snapshot.data.body, reason,
      blockKind: event.data.kind, maxRetries: snapshot.data.max_retries,
      claim: createHash("sha256").update(run.claim_lock).digest("hex") };
    if (questions.length === 1) return { ...recovery, questionId: questions[0] };
    if (questions.length || /(?<![A-Za-z0-9_])event_/i.test(reason)) return;
    const checkpoints = [...reason.matchAll(/(?<![A-Za-z0-9_])checkpoint ([a-f0-9]{64})(?![A-Za-z0-9_])/g)];
    const runs = [...reason.matchAll(/(?<![A-Za-z0-9_])native run ([0-9]+)(?![A-Za-z0-9_])/g)];
    if (checkpoints.length === 1 && runs.length === 1 && runs[0][1] === String(run.id)) {
      return { ...recovery, checkpoint: checkpoints[0][1] };
    }
  } catch { /* Older native boards may have no recovery evidence. */ }
}
function mayBeAlive(pid: number, startedAt: string, deadline: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    return code !== "EPERM" || process.platform !== "win32" || performance.now() >= deadline ||
      !deniedWindowsProcessReused(pid, startedAt);
  }
  return process.platform !== "win32" || performance.now() >= deadline || !differentWindowsProcessBirth(pid, startedAt);
}

function parseEvent(value: string | null) {
  if (!value || value.length > 16_384) return;
  try { return JSON.parse(value) as unknown; } catch { return; }
}

function boundWorkerSettled(attempt: z.infer<typeof runShape>, events: z.infer<typeof eventShape>[], deadline: number) {
  const proof = events.filter(({ run_id }) => run_id === attempt.id);
  const bound = proof.filter(({ kind }) => kind === "worker_bound");
  const result = proof.filter(({ kind }) => kind === "worker_result");
  if (bound.length !== 1 || result.length !== 1) return false;
  const owner = boundShape.safeParse(parseEvent(bound[0].payload));
  const ended = resultShape.safeParse(parseEvent(result[0].payload));
  if (!owner.success || !ended.success || owner.data.pid !== ended.data.pid ||
    owner.data.claim_lock !== ended.data.claim_lock || owner.data.claim_lock !== attempt.claim_lock ||
    mayBeAlive(owner.data.pid, owner.data.started_at, deadline)) return false;
  const spawned = proof.filter(({ kind }) => kind === "spawned");
  if (spawned.length === 0) return attempt.worker_pid === null || attempt.worker_pid === owner.data.pid;
  if (spawned.length !== 1) return false;
  const launcher = processShape.safeParse(parseEvent(spawned[0].payload));
  if (!launcher.success || (attempt.worker_pid !== null && attempt.worker_pid !== owner.data.pid &&
    attempt.worker_pid !== launcher.data.pid)) return false;
  if (launcher.data.pid === owner.data.pid) return launcher.data.started_at === owner.data.started_at;
  // Managed Hermes uses a dispatcher process and a separate bound interpreter on the same claim.
  const claimed = proof.filter(({ kind }) => kind === "claimed");
  if (claimed.length !== 1) return false;
  const claim = claimedShape.safeParse(parseEvent(claimed[0].payload));
  return claim.success && claim.data.run_id === attempt.id && claim.data.lock === attempt.claim_lock &&
    !mayBeAlive(launcher.data.pid, launcher.data.started_at, deadline);
}

function readNativeWorktree(database: DatabaseSync, boardPath: string, scope: NativeWorktreeScope, columns: Set<unknown>,
  deadline: number, boardIdentity?: string): NativeWorktreeObservation | undefined {
  const taskFields = "id,status,assignee,workspace_kind,workspace_path,current_run_id,claim_lock,claim_expires,worker_pid";
  const tasks = z.array(taskShape).parse(scope.adoption
    ? database.prepare(`SELECT ${taskFields} FROM tasks WHERE id=? AND idempotency_key=? AND branch_name=?
        AND 1=(SELECT count(*) FROM task_events WHERE task_id=tasks.id AND kind='admitted_prepared_adoption'
          AND json_extract(payload,'$.operation')=? AND json_extract(payload,'$.digest')=? AND json_extract(payload,'$.approval')=?
          AND json_extract(payload,'$.card')=tasks.id AND json_extract(payload,'$.intakeKey')=tasks.idempotency_key
          AND json_extract(payload,'$.branch')=tasks.branch_name AND json_extract(payload,'$.preparedKey')=?
          AND json_extract(payload,'$.released') IN ('ready','todo'))`)
        .all(scope.adoption.card, scope.adoption.intakeKey, scope.adoption.branch, scope.adoption.operation,
          scope.adoption.digest, scope.adoption.approval, scope.key)
    : database.prepare(`SELECT ${taskFields} FROM tasks WHERE idempotency_key=? LIMIT 2`).all(scope.key));
  if (tasks.length !== 1) return;
  const [task] = tasks;
  if ((scope.taskId && task.id !== scope.taskId) || task.assignee !== scope.assignee || task.workspace_kind !== "dir" ||
      task.workspace_path !== scope.path) return;
  const runs = z.array(runShape).parse(database.prepare(
    "SELECT id,status,outcome,ended_at,worker_pid,claim_lock,"
    + (columns.has("summary") ? "substr(summary,1,3000)" : "NULL") + " AS summary,"
    + (columns.has("metadata") ? "CASE WHEN length(metadata)<=16384 THEN metadata ELSE NULL END" : "NULL")
    + " AS metadata FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT 65",
  ).all(task.id));
  const events = z.array(eventShape).parse(database.prepare(
    "SELECT kind,run_id,CASE WHEN length(payload)<=16384 THEN payload ELSE NULL END AS payload "
    + "FROM task_events WHERE task_id=? AND kind IN ('worker_bound','worker_result','owner_admitted','claimed','spawned') "
    + `AND run_id IS NOT NULL LIMIT ${worktreeReceiptLimit}`,
  ).all(task.id));
  const latest = runs[0];
  const overrides = new Map<number, { provider?: string; model?: string }>();
  if (columns.has("started_at")) {
    let selected: { provider?: string; model?: string } = {};
    const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);
    for (const event of database.prepare(`SELECT kind,run_id,CASE WHEN length(payload)<=16384 THEN payload END AS payload
      FROM task_events WHERE task_id=? AND kind IN ('created','model_override_set','claimed') ORDER BY rowid`).iterate(task.id)) {
      if (event.kind === 'claimed') { overrides.set(Number(event.run_id), selected); continue; }
      const data = z.record(z.string(),z.unknown()).safeParse(parseEvent(typeof event.payload === 'string' ? event.payload : null));
      const field = (name: string) => label.safeParse(data.success ? data.data[name] : null).data;
      const provider = field(event.kind === 'created' ? 'provider_override' : 'provider');
      const model = field(event.kind === 'created' ? 'model_override' : 'model');
      selected = { ...(provider && {provider}), ...(model && {model}) };
    }
  }
  // Historical receipts are scoped by the verified card, not the latest claim. Never
  // attribute today's task-level provider override to a previous run.
  const attempts = columns.has("started_at") ? database.prepare(`SELECT id,started_at,ended_at,
    ${columns.has("last_heartbeat_at") ? "last_heartbeat_at" : "NULL"} AS heartbeat
    FROM task_runs WHERE task_id=? ORDER BY id`).all(task.id).flatMap(row => {
    const iso = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 253402300799
      ? new Date(value * 1000).toISOString() : undefined;
    const startedAt = iso(row.started_at), endedAt = iso(row.ended_at);
    if (!startedAt || (row.ended_at !== null && (!endedAt || endedAt < startedAt))) return [];
    const heartbeatAt = iso(row.heartbeat);
    return [{ runId: String(row.id), startedAt, ...(endedAt && { endedAt }),
      ...(heartbeatAt && heartbeatAt >= startedAt && { heartbeatAt }), ...overrides.get(Number(row.id)) }];
  }) : undefined;
  const observation: NativeWorktreeObservation = {
    ...(attempts && { attempts }),
    ...(task.status === 'running' && latest && task.current_run_id === latest.id && latest.status === 'running' &&
      latest.ended_at === null && task.claim_lock && task.claim_lock === latest.claim_lock && { activeRunId: String(latest.id) }),
    taskId: task.id, status: task.status, runId: latest ? String(latest.id) : undefined,
    outcome: latest?.outcome === "completed" ? "completed" : latest?.ended_at ? "failed" : "unknown",
    workerSettled: false, release: false,
  };
  // The task status alone does not establish that the assigned interpreter and submitter stopped.
  // The gateway-bound worker has its own result/claim and can outlive the submitter.
  if (!["done", "archived", "blocked", "triage"].includes(task.status) || task.current_run_id !== null || task.claim_lock !== null ||
      task.claim_expires !== null || task.worker_pid !== null || !latest ||
      runs.length > 64 || events.length >= worktreeReceiptLimit) return observation;
  observation.workerSettled = runs.every((attempt) => attempt.status !== "running" && attempt.ended_at !== null &&
    boundWorkerSettled(attempt, events, deadline));
  observation.release = task.status === "archived" && observation.workerSettled;
  if (observation.workerSettled && latest.summary?.trim()) observation.summary = latest.summary.trim();
  if (task.status === "triage" && observation.workerSettled && latest.status === "blocked" && latest.outcome === "blocked") {
    const triage = readTriage(database, task.id, latest, boardPath);
    if (triage) {
      const { sourceStatus, blockRecurrences, ...snapshot } = triage;
      observation.blockLoop = true;
      observation.triage = snapshot;
      const questions = questionTokens(triage.reason);
      if (triage.blockKind === "needs_input" && questions.length > 0) {
        const receipts = database.prepare("SELECT kind FROM task_events WHERE task_id=? AND run_id=? "
          + "AND kind IN ('blocked','block_loop_detected') LIMIT 2").all(task.id, latest.id);
        const references = triage.reason.match(/(?<![A-Za-z0-9_])event_/gi);
        if (questions.length === 1 && references?.length === 1 && latest.claim_lock && sourceStatus === "ready" &&
            receipts.length === 1 && receipts[0].kind === "block_loop_detected") {
          const previous = runs[1];
          const previousRun = previous?.status === "blocked" && previous.outcome === "blocked" && previous.ended_at !== null
            ? previous.id : undefined;
          observation.blockedQuestion = { ...snapshot, questionId: questions[0], blockLoop: true, previousRun, blockRecurrences,
            claim: createHash("sha256").update(latest.claim_lock).digest("hex") };
        } else {
          observation.triageQuestionUncertain = true;
        }
      }
    }
  }
  if (task.status === "blocked" && observation.workerSettled && latest.status === "blocked" && latest.outcome === "blocked") {
    const question = readBlockedQuestion(database, task.id, latest, boardPath);
    if (question) observation.blockedQuestion = question;
  }
  if (observation.workerSettled && observation.outcome === "completed") {
    if (boardIdentity && latest.claim_lock && ["completed", "done"].includes(latest.status) &&
        ["done", "archived"].includes(task.status)) {
      reviewProofs.set(observation, { path: boardPath, boardIdentity, claim: createHash("sha256").update(latest.claim_lock).digest("hex") });
    }
    const metadata = collaborationMetadata.safeParse(parseEvent(latest.metadata));
    if (metadata.success) observation.collaboration = metadata.data.praxisCollaboration;
  }
  return observation;
}

export function inspectNativeWorktrees(home: string, board: string, scopes: readonly NativeWorktreeScope[]) {
  const observed = new Map<string, NativeWorktreeObservation>();
  if (!scopes.length || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board)) return observed;
  const path = board === "default" ? join(home, "kanban.db") : join(home, "kanban", "boards", board, "kanban.db");
  try {
    if (realpathSync.native(path) !== path || realpathSync.native(home) !== home || !lstatSync(path).isFile()) return observed;
    for (let parent = dirname(path); parent !== home; parent = dirname(parent)) {
      if (dirname(parent) === parent || !lstatSync(parent).isDirectory()) return observed;
    }
    const boardIdentity = workerReviewBoardIdentity(path);
    const database = new DatabaseSync(path, { readOnly: true, timeout: 500 });
    try {
      database.exec("BEGIN");
      const columns = new Set(database.prepare("PRAGMA table_info(task_runs)").all().map(({ name }) => name));
      const deadline = performance.now() + 500;
      for (const scope of scopes) {
        if (performance.now() >= deadline) break;
        const entry = readNativeWorktree(database, path, scope, columns, deadline, boardIdentity);
        if (entry?.attempts) entry.board = board;
        if (entry) observed.set(scope.key, entry);
      }
    } finally { database.close(); }
  } catch { /* An unread or stale card cannot prove settlement. */ }
  return observed;
}

export async function inspectNativeWorktree(home: string, board: string, scope: NativeWorktreeScope): Promise<NativeWorktreeObservation | undefined> {
  return inspectNativeWorktrees(home, board, [scope]).get(scope.key);
}
