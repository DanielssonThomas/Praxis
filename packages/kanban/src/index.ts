import { execFile, type ChildProcess } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  contractVersion, eventSchema, githubIssueReferenceSchema, githubRepositorySchema, taskSchema, ticketIntakeRequestSchema,
} from "@praxis/contracts";
import type { GitHubIssueReference, ImportTarget, TaskId, TicketIntakeReceipt, TicketIntakeRequest } from "@praxis/contracts";
import {
  archiveReceipt, digestArchiveAdmission, digestPreparedAdmission, hermesEnvironment, HermesTriageOwner, matchesArchiveReceipt,
  digestReviewedMessage, matchesMessageReceipt, workerMessageReceipt,
  type HermesArchiveAdmission, type HermesMessageAdmission, type HermesPreparedAdmission,
} from "@praxis/hermes-runtime";
import { OperationalStoreError } from "@praxis/state";
import type { OperationalStore } from "@praxis/state";
import { z } from "zod";
import { readClosedWorkerUsage, readWorkerTelemetry } from "@praxis/hermes-runtime";
import { inspectNativeWorktree, inspectNativeWorktrees, type NativeWorktreeScope } from "./worktree-observer.js";
import type {
  NativeTask,
  KanbanProjection,
  ErrorCode,
  ReviewedWorkerRuntime,
  VerifyJiraImport,
  GitHubIssueExample,
} from "./models/kanban.model.js";
export type {
  KanbanTask,
  KanbanProjection,
  ReviewedWorkerRuntime,
  VerifyJiraImport,
  GitHubIssueExample,
} from "./models/kanban.model.js";

export type { HermesArchiveAdmission, HermesPreparedAdmission } from "@praxis/hermes-runtime";

const execute = promisify(execFile);
const pendingLists = new Map<string, Promise<NativeTask[]>>();

// A signal does not release the child's working directory. Keep the shared read reserved
// through close, with a separate teardown bound if termination cannot be confirmed.
function closeTimedOutList(child: ChildProcess): Promise<boolean> {
  return new Promise(resolve => {
    const closed = () => { clearTimeout(limit); resolve(true); };
    const limit = setTimeout(() => { child.off("close", closed); resolve(false); }, 500);
    child.once("close", closed);
    try { child.kill("SIGKILL"); } catch { /* The close event is the only confirmation. */ }
    child.stdout?.destroy();
    child.stderr?.destroy();
  });
}

const nativeIdSchema = z.string().regex(/^t_[0-9a-f]{8,64}$/);
const boardSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const nativeRowSchema = z.object({
  id: nativeIdSchema,
  title: z.string().min(1),
  status: z.string().min(1).max(64),
  assignee: z.string().nullish(),
});
type NativeRow = z.infer<typeof nativeRowSchema>;

export class KanbanError extends Error {
  constructor(readonly code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "KanbanError";
  }
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class HermesKanban {
  readonly #executable: string;
  readonly #home: string;
  readonly #runtimeHome: string | undefined;
  readonly #board: string;
  readonly #releaseRoot: string | undefined;
  readonly #reviewedRuntime: (() => ReviewedWorkerRuntime | null | undefined) | undefined;

  constructor({ executable, home, runtimeHome, board = "default", releaseRoot, reviewedRuntime }: {
    executable: string; home: string; runtimeHome?: string; board?: string; releaseRoot?: string;
    reviewedRuntime?: () => ReviewedWorkerRuntime | null | undefined;
  }) {
    const parsed = boardSchema.safeParse(board);
    if (!executable || !home || !parsed.success) {
      throw new KanbanError("invalid_input", "Configure a native Hermes executable, home and board slug.");
    }
    this.#executable = executable;
    this.#home = resolve(home);
    this.#runtimeHome = runtimeHome === undefined ? undefined : resolve(runtimeHome);
    this.#board = parsed.data;
    this.#releaseRoot = releaseRoot === undefined ? undefined : resolve(releaseRoot);
    this.#reviewedRuntime = reviewedRuntime;
  }

  async list(): Promise<NativeTask[]> {
    const key = JSON.stringify([this.#home, this.#board, this.#runtimeHome, this.#executable]);
    let reading = pendingLists.get(key);
    if (!reading) {
      reading = this.#list().finally(() => pendingLists.delete(key));
      pendingLists.set(key, reading);
    }
    // Share only the in-flight native observation. Each caller owns its task projection.
    return structuredClone(await reading);
  }

  async #list(): Promise<NativeTask[]> {
    const deadline = performance.now() + 8_000;
    let value: unknown;
    for (let attempt = 0; ; attempt++) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new KanbanError("unavailable", "Hermes Kanban list timed out. Refresh the board when Hermes is responsive.");
      let stdout: string;
      try {
        const profile = this.#runtimeHome === undefined ? [] : ["-p", "default"];
        const invocation = execute(this.#executable, [...profile, "kanban", "--board", this.#board, "list", "--json"],
          { ...this.#options(), timeout: 0 });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([invocation, new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), remaining);
          })]);
          if (!result) {
            const closed = await closeTimedOutList(invocation.child);
            throw new KanbanError("unavailable", closed
              ? "Hermes Kanban list timed out. Refresh the board when Hermes is responsive."
              : "Hermes Kanban list timed out. Check that the process has stopped before refreshing the board.");
          }
          stdout = result.stdout;
        } finally { if (timer) clearTimeout(timer); }
      } catch (error) {
        if (error instanceof KanbanError) throw error;
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stderr?: string };
        if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          throw new KanbanError("unavailable", "Hermes Kanban list exceeded the output size limit. Review the board locally before refreshing.");
        }
        if (failure.code === "ENOENT") throw new KanbanError("unavailable", "Hermes executable was not found. Check the configured installation before refreshing the board.");
        if (failure.killed || performance.now() >= deadline) throw new KanbanError("unavailable", "Hermes Kanban list timed out. Refresh the board when Hermes is responsive.");
        const refusal = typeof failure.stderr === "string" && /\b(?:refus(?:ed|al)|denied|unauthori[sz]ed|forbidden)\b/i.test(failure.stderr);
        if (attempt === 0 && typeof failure.code === "number" && !refusal && !failure.signal) continue;
        throw new KanbanError("unavailable", "Hermes Kanban list process failed. Check the Hermes profile and refresh the board.");
      }
      try { value = JSON.parse(stdout); } catch {
        throw new KanbanError("unavailable", "Hermes returned an invalid Kanban list. Check the Hermes installation before refreshing the board.");
      }
      break;
    }
    const parsed = z.array(nativeRowSchema).safeParse(value);
    if (!parsed.success) throw new KanbanError("unavailable", "Hermes returned an invalid Kanban list. Check the Hermes installation before refreshing the board.");
    return parsed.data.map((row) => this.#task(row));
  }

  async inspect(id: string): Promise<NativeTask | undefined> {
    if (!nativeIdSchema.safeParse(id).success) throw new KanbanError("invalid_input", "Supply a valid native task ID.");
    const value = await this.#read(["show", id, "--json"], id);
    if (value === undefined) return;
    const parsed = z.object({ task: nativeRowSchema }).safeParse(value);
    if (!parsed.success || parsed.data.task.id !== id) {
      throw new KanbanError("unavailable", "Hermes did not provide the requested Kanban task.");
    }
    return this.#task(parsed.data.task);
  }

  get intakeBoard(): string { return hash([this.#home, this.#board]); }
  get forecastBoard(): string { return this.#board; }

  async createHeld(key: string, title: string, body: string): Promise<string> {
    const receipt = await this.#read(["create", "--initial-status", "blocked", "--idempotency-key", key,
      "--project", "", "--body-file", "-", "--json", "--", title], undefined, body);
    return nativeRowSchema.extend({ status: z.literal("blocked"), assignee: z.null() }).parse(receipt).id;
  }

  #boardDatabase(): string {
    return this.#board === "default"
      ? join(this.#home, "kanban.db") : join(this.#home, "kanban", "boards", this.#board, "kanban.db");
  }

  canReadBoard(): boolean {
    const path = this.#boardDatabase();
    try {
      if (!lstatSync(path).isFile()) return false;
      const header = Buffer.alloc(20);
      const file = openSync(path, "r");
      try {
        if (readSync(file, header, 0, header.length, 0) !== header.length) return false;
      } finally { closeSync(file); }
      // A WAL reader needs the existing shared index. Leave recovery and creation to Hermes.
      if ((header[18] === 2 || header[19] === 2)
        && (!lstatSync(`${path}-wal`).isFile() || !lstatSync(`${path}-shm`).isFile())) return false;
      const database = new DatabaseSync(path, { readOnly: true, timeout: 250 });
      try {
        if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='tasks' AND type='table'").get()) return false;
        database.prepare("SELECT 1 FROM (SELECT id, title, status, assignee FROM tasks LIMIT 1)").get();
        return true;
      } finally { database.close(); }
    } catch { return false; }
  }

  // The CLI's idempotent create excludes archived cards; never use create as a lookup.
  readIntake(key: string, expected?: { title: string; body: string }) {
    const path = this.#boardDatabase();
    const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
    try {
      const rows = db.prepare(`SELECT id,title,status,assignee,
        EXISTS(SELECT 1 FROM task_runs WHERE task_id=tasks.id) AS started,
        coalesce(title=? AND body=?,0) AS content_matches
        FROM tasks WHERE idempotency_key=? LIMIT 2`).all(expected?.title ?? null, expected?.body ?? null, key);
      if (rows.length !== 1) return;
      const row = nativeRowSchema.extend({ assignee: z.string().nullable(), started: z.int(), content_matches: z.int() }).parse(rows[0]);
      return { ...this.#task(row), started: row.started !== 0, contentMatches: row.content_matches === 1 };
    } finally { db.close(); }
  }

  get worktreeBoard(): string {
    return hash([this.#home, this.#board, this.#runtimeHome ?? null, this.#executable, this.#releaseRoot ?? null]);
  }

  get triageOwner() {
    const { env } = this.#options();
    env.HERMES_KANBAN_HOME = this.#home;
    env.HERMES_KANBAN_BOARD = this.#board;
    env.PRAXIS_KANBAN_HERMES_RECOVERY_ROOT = process.env.PRAXIS_KANBAN_HERMES_RECOVERY_ROOT;
    const reviewed = this.#reviewedRuntime?.();
    const releaseRoot = reviewed?.releaseRoot ?? this.#releaseRoot;
    if (releaseRoot) env.HERMES_INSTALL_ROOT = releaseRoot;
    const authorized = reviewed === null ? async () => false : reviewed?.current;
    return new HermesTriageOwner(reviewed?.executable ?? this.#executable, env, authorized);
  }

  async supportsPreparedWorktrees(): Promise<boolean> {
    try {
      const options = this.#options();
      if (this.#releaseRoot) options.env.HERMES_INSTALL_ROOT = this.#releaseRoot;
      const { stdout } = await execute(this.#executable, ["--version"], options);
      return /\bHermes Agent\s+v?0\.23\.5\b/i.test(stdout);
    } catch { return false; }
  }

  async submitPreparedWorktree(scope: NativeWorktreeScope, title: string, brief: string) {
    const receipt = nativeRowSchema.extend({ workspace_kind: z.literal("dir"), workspace_path: z.string() }).parse(
      await this.#read(["create", "--assignee", scope.assignee, "--workspace", "dir:" + scope.path,
        "--idempotency-key", scope.key, "--max-retries", "1", "--project", "", "--body-file", "-", "--json", "--", title],
      undefined, brief),
    );
    if (receipt.assignee !== scope.assignee || receipt.workspace_path !== scope.path) {
      throw new KanbanError("unavailable", "Hermes did not confirm the prepared worktree.");
    }
    return { taskId: receipt.id, status: receipt.status };
  }

  /** Bind the configured board to the staged checkout identity before consuming the approval. */
  async prepareHeldCardAdoption(operation: string, requested:
    Omit<HermesPreparedAdmission["scope"], "board" | "intakeDigest"> & { title: string; body: string }) {
    const owner = this.triageOwner;
    if (!(await owner.preparedCapability()).available) {
      throw new KanbanError("unsupported", "The configured Hermes installation does not provide reviewed held-card adoption.");
    }
    if (!/^[a-f0-9]{16}:[a-f0-9]{32}$/.test(requested.checkoutIdentity)) {
      throw new KanbanError("unavailable", "The approved prepared checkout has no qualified identity.");
    }
    const board = await realpath(this.#boardDatabase());
    const { title, body, ...inputs } = requested;
    const scope = { ...inputs, board, intakeDigest: hash([title, body]) };
    return { operation, scope, digest: digestPreparedAdmission(scope) };
  }

  /** Consume only the exact persisted descriptor. There is no create path for adoption. */
  adoptPreparedWorktree(admission: HermesPreparedAdmission) {
    return this.triageOwner.adoptPrepared(admission);
  }

  async prepareReviewedArchive(operation: string, requested: Omit<HermesArchiveAdmission["scope"], "board">) {
    if (!(await this.triageOwner.archiveCapability()).available) {
      throw new KanbanError("unsupported", "The configured Hermes installation does not provide reviewed settled-run archive.");
    }
    const scope = { ...requested, board: await realpath(this.#boardDatabase()) };
    return { operation, scope, digest: digestArchiveAdmission(scope) };
  }

  archiveReviewedRun(admission: HermesArchiveAdmission, authorize: () => void | Promise<void>) {
    return this.triageOwner.archiveSettled(admission, authorize);
  }

  observeReviewedArchive(admission: HermesArchiveAdmission) {
    try {
      const path = realpathSync(this.#boardDatabase());
      if (path !== admission.scope.board || digestArchiveAdmission(admission.scope) !== admission.digest) return;
      const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
      try {
        const rows = db.prepare(`SELECT e.payload,e.task_id,e.run_id,t.status,
          (SELECT max(id) FROM task_runs WHERE task_id=t.id) AS latest_run
          FROM task_events e JOIN tasks t ON e.task_id=t.id
          WHERE e.kind='admitted_settled_archive' AND json_valid(e.payload)
            AND json_extract(e.payload,'$.operation')=? LIMIT 2`).all(admission.operation);
        if (rows.length !== 1 || rows[0].task_id !== admission.scope.card || rows[0].status !== "archived" ||
            rows[0].run_id !== admission.scope.run || rows[0].latest_run !== admission.scope.run ||
            typeof rows[0].payload !== "string" || rows[0].payload.length > 1024) return;
        const parsed = archiveReceipt.safeParse(JSON.parse(rows[0].payload));
        if (parsed.success && matchesArchiveReceipt(parsed.data, admission)) return parsed.data;
      } finally { db.close(); }
    } catch { /* Missing, inaccessible or changed board cannot confirm an archive receipt. */ }
  }

  // Hold a SQLite writer reservation through the synchronous Praxis commit.
  // Never update a Hermes row. A concurrent claim or resume must wait or fail.
  withBlockedRun<T>(worker: NativeWorktreeScope, runId: string, commit: (identity: string) => T): T | undefined {
    const path = this.#boardDatabase();
    if (!worker.taskId || !/^[1-9]\d{0,15}$/.test(runId) || realpathSync.native(path) !== path) return;
    const identity = () => {
      const file = lstatSync(path, { bigint: true });
      if (!file.isFile() || !file.ino) throw new Error("Unverified board identity.");
      return hash([file.dev, file.ino, file.birthtimeNs].map(String));
    };
    const before = identity();
    const db = new DatabaseSync(path, { timeout: 500 });
    try {
      db.exec("BEGIN IMMEDIATE");
      const observed = this.observePreparedWorktrees([worker]).get(worker.key);
      if (!observed?.workerSettled || observed.activeRunId || observed.taskId !== worker.taskId ||
          observed.runId !== runId || observed.status !== "blocked" || observed.outcome !== "failed" ||
          !observed.attempts?.some(run => run.runId === runId && run.endedAt) ||
          observed.attempts.some(run => !run.endedAt) || identity() !== before) return;
      return commit(before);
    } finally { db.close(); }
  }

  reviewedMessageClaim(worker: NativeWorktreeScope, run: number) {
    try {
      const observed = this.observePreparedWorktrees([worker]).get(worker.key);
      if (!worker.taskId || observed?.taskId !== worker.taskId || observed.activeRunId !== String(run)) return;
      const board = realpathSync(this.#boardDatabase());
      const db = new DatabaseSync(board, { readOnly: true, timeout: 500 });
      try {
        const row = db.prepare(`SELECT t.claim_lock FROM tasks t JOIN task_runs r ON r.id=t.current_run_id AND r.task_id=t.id
          WHERE t.id=? AND t.current_run_id=? AND t.status='running' AND r.status='running' AND r.ended_at IS NULL
          AND t.assignee=? AND t.workspace_kind='dir' AND t.workspace_path=? AND t.claim_lock=r.claim_lock
          AND t.claim_expires>unixepoch() AND r.id=(SELECT max(id) FROM task_runs WHERE task_id=t.id)`)
          .get(worker.taskId, run, worker.assignee, worker.path);
        if (typeof row?.claim_lock === "string" && row.claim_lock) return { board, card: worker.taskId, run,
          claim: createHash("sha256").update(row.claim_lock).digest("hex") };
      } finally { db.close(); }
    } catch { /* Missing or changed native scope is ineligible for a message. */ }
  }

  observeReviewedMessage(admission: HermesMessageAdmission) {
    try {
      const path = realpathSync(this.#boardDatabase());
      const { scope } = admission;
      if (path !== scope.board || digestReviewedMessage(scope) !== admission.digest) return;
      const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
      try {
        const rows = db.prepare(`SELECT e.payload FROM task_events e JOIN task_comments m
          ON m.task_id=e.task_id AND m.id=json_extract(e.payload,'$.commentId')
          WHERE e.kind='admitted_worker_message' AND json_valid(e.payload) AND json_extract(e.payload,'$.operation')=?
            AND e.task_id=? AND e.run_id=? AND m.author=? AND m.body=? LIMIT 2`)
          .all(admission.operation, scope.card, scope.run, scope.author, scope.text);
        if (rows.length !== 1 || typeof rows[0].payload !== "string" || rows[0].payload.length > 1024) return;
        const parsed = workerMessageReceipt.safeParse(JSON.parse(rows[0].payload));
        if (parsed.success && matchesMessageReceipt(parsed.data, admission)) return parsed.data;
      } finally { db.close(); }
    } catch { /* Missing or changed native history cannot corroborate a queued receipt. */ }
  }

  observePreparedAdoption({ operation, digest, scope }: HermesPreparedAdmission) {
    const { approval, card, intakeKey, branch } = scope;
    return this.observePreparedWorktree({ key: scope.preparedKey, path: scope.checkout, assignee: scope.receiver,
      adoption: { operation, digest, approval, card, intakeKey, branch } });
  }

  workerUsage(scope: NativeWorktreeScope, run: { runId: string; startedAt: string; endedAt: string }) {
    const native = this.observePreparedWorktrees([scope]).get(scope.key);
    if (!scope.taskId || native?.taskId !== scope.taskId || !native.workerSettled || native.activeRunId) return;
    // Run boundaries are inclusive whole seconds. A session must not qualify for two retries.
    const overlapping = native.attempts?.filter(item => !item.endedAt ||
      (item.startedAt <= run.endedAt && item.endedAt >= run.startedAt));
    if (overlapping?.length !== 1 || overlapping[0].runId !== run.runId ||
        overlapping[0].startedAt !== run.startedAt || overlapping[0].endedAt !== run.endedAt) return;
    return readClosedWorkerUsage({ home: this.#runtimeHome ?? this.#home, profile: scope.assignee, cwd: scope.path,
      startedAt: run.startedAt, endedAt: run.endedAt });
  }

  workerTelemetry(scope: NativeWorktreeScope, after: number, limit: number, runId?: string) {
    const native = this.observePreparedWorktrees([scope]).get(scope.key);
    const run = native?.attempts?.find(item => item.runId === (runId ?? native.runId));
    if (!scope.taskId || native?.taskId !== scope.taskId || !run ||
        (!run.endedAt && native.activeRunId !== run.runId)) return;
    const { startedAt, endedAt, heartbeatAt } = run;
    return { runId: run.runId, startedAt, endedAt, heartbeatAt,
      nativeStage: run.runId === native.runId ? native.status : "historical",
      ...readWorkerTelemetry({ home: this.#runtimeHome ?? this.#home,
      profile: scope.assignee, cwd: scope.path, startedAt: run.startedAt,
      ...(run.endedAt && { endedAt: run.endedAt }), after, limit }) };
  }

  observePreparedWorktree(scope: NativeWorktreeScope) {
    return inspectNativeWorktree(this.#home, this.#board, scope);
  }

  observePreparedWorktrees(scopes: readonly NativeWorktreeScope[]) {
    return inspectNativeWorktrees(this.#home, this.#board, scopes);
  }

  #task(row: NativeRow): NativeTask {
    return {
      nativeId: row.id,
      task: taskSchema.parse({
        schemaVersion: contractVersion,
        id: `task_hermes_${hash([this.#home, this.#board, row.id])}`,
        title: row.title,
      }),
      status: row.status,
      assignee: row.assignee ?? null,
    };
  }

  #options() {
    const env = hermesEnvironment(this.#runtimeHome ?? this.#home);
    if (this.#runtimeHome !== undefined) env.HERMES_KANBAN_HOME = this.#home;
    return { env, windowsHide: true, timeout: 8_000, maxBuffer: 4 * 1024 * 1024 };
  }

  async #read(args: string[], taskId?: string, input?: string): Promise<unknown> {
    try {
      const profile = this.#runtimeHome === undefined ? [] : ["-p", "default"];
      const invocation = execute(this.#executable, [...profile, "kanban", "--board", this.#board, ...args], this.#options());
      if (input !== undefined && invocation.child.stdin) {
        invocation.child.stdin.on("error", () => {});
        invocation.child.stdin.end(input);
      }
      const { stdout } = await invocation;
      return JSON.parse(stdout);
    } catch (error) {
      if (taskId && error instanceof Error && "stderr" in error && typeof error.stderr === "string"
        && error.stderr.trim() === `no such task: ${taskId}`) return undefined;
      throw new KanbanError("unavailable", "Hermes Kanban could not be read from the configured profile.", { cause: error });
    }
  }
}

export function ticketIntakeBody({ requirements, source }: TicketIntakeRequest) {
  return source ? `${requirements}\n\nSource: ${JSON.stringify(source)}` : requirements;
}

function fromAtlassianSignIn(source: ImportTarget["source"] | undefined): source is Extract<ImportTarget["source"], { provider: "jira" }> {
  return source?.provider === "jira" && source.connection === "atlassian_mcp";
}

const missingJiraRequirements = "Add an Acceptance Criteria heading in the Jira description and put the requirements under it. " +
  "Read the issue again and refresh the import preview.";

export class TicketIntake {
  constructor(private ledger: OperationalStore["ticketIntake"], private native: Pick<HermesKanban, "intakeBoard" | "createHeld" | "readIntake">,
    private verifyJiraImport?: VerifyJiraImport) {}

  async preview(target: ImportTarget) {
    const proof = fromAtlassianSignIn(target.source) ? await this.verifyJiraImport?.(target, false) : undefined;
    const preview = this.ledger.preview(target, false, proof);
    if (target.source.provider !== "jira" || !preview || preview.explicit.length) return preview;
    // Keep instructions outside the provider evidence used for the immutable revision.
    return { ...preview, nextAction: missingJiraRequirements };
  }

  firstTicket(workspaceId: string) {
    const claim = this.ledger.firstTicket(this.native.intakeBoard, workspaceId);
    if (!claim) return;
    let nativeId: string | undefined;
    try {
      if (claim.confirmed && claim.nativeId && this.native.readIntake(claim.id)?.nativeId === claim.nativeId) nativeId = claim.nativeId;
    } catch { /* The guide retains the receipt when the original native card is unavailable. */ }
    return { workspaceId, board: this.native.intakeBoard, receiptId: claim.id, requestId: claim.original.requestId, nativeId };
  }

  async resumeFirstTicket(workspaceId: string): Promise<TicketIntakeReceipt> {
    const claim = this.ledger.firstTicket(this.native.intakeBoard, workspaceId);
    if (!claim) throw new KanbanError("unauthorized", "The first ticket cannot be verified in this workspace and board.");
    return this.confirm(claim);
  }

  async recover(input: { workspaceId: string; requestId: string; digest: string }): Promise<TicketIntakeReceipt> {
    const claim = this.ledger.recover(this.native.intakeBoard, input.workspaceId, input.requestId, input.digest);
    if (!claim) throw new KanbanError("unauthorized", "The pending request cannot be verified in this workspace and board.");
    const { workspaceId, source } = claim.original;
    if (fromAtlassianSignIn(source)) {
      const proof = await this.verifyJiraImport?.({ workspaceId, source }, true);
      if (!this.ledger.preview({ workspaceId, source }, false, proof)) {
        throw new KanbanError("unauthorized", "The Jira issue or its approval changed. Review it before resuming the held import.");
      }
    }
    return this.confirm(claim);
  }

  private confirm(claim: { id: string; nativeId: string | null; confirmed: boolean; original: TicketIntakeRequest }): TicketIntakeReceipt {
    const pending = {status:'pending',receiptId:claim.id} as const;
    try {
      const expected = claim.original.firstRun && !claim.confirmed
        ? { title: claim.original.title, body: ticketIntakeBody(claim.original) } : undefined;
      const card = this.native.readIntake(claim.id, expected);
      if (!card || (claim.nativeId && card.nativeId !== claim.nativeId)) return pending;
      if (expected && !card.contentMatches) return pending;
      if (!claim.confirmed && (card.status !== 'blocked' || card.assignee !== null || card.started)) return pending;
      if (!this.ledger.bind(claim.id,card.nativeId,true)) return pending;
      return {status:'saved',receiptId:claim.id,openTicket:{board:this.native.intakeBoard,nativeId:card.nativeId,taskId:card.task.id}};
    } catch { return pending; }
  }

  async submit(input: unknown): Promise<TicketIntakeReceipt> {
    const parsed = ticketIntakeRequestSchema.safeParse(input);
    if (!parsed.success) throw new KanbanError("invalid_input", "Supply a ticket request, not dispatch instructions.");
    const board = this.native.intakeBoard;
    const { workspaceId, source } = parsed.data;
    const proof = fromAtlassianSignIn(source) ? await this.verifyJiraImport?.({ workspaceId, source }, true) : undefined;
    const claim = this.ledger.reserve(board, parsed.data, proof);
    if (!claim && source?.provider === "jira" && parsed.data.revision) {
      const current = this.ledger.preview({ workspaceId, source }, false, proof);
      if (current?.revision === parsed.data.revision && current.title === parsed.data.title &&
          current.explicit.join("\n") !== parsed.data.requirements) {
        throw new KanbanError("unauthorized", current.explicit.length
          ? "Requirements must match the reviewed preview. Read the issue again and submit its exact explicit requirements."
          : missingJiraRequirements);
      }
    }
    if (!claim) throw new KanbanError("unauthorized", "The workspace, source or board is outside this intake scope.");
    const pending = { status: "pending", receiptId: claim.id } as const;
    const { title } = claim.original;
    const body = ticketIntakeBody(claim.original);
    let expected = claim.nativeId;
    try {
      if (claim.create) {
        expected = await this.native.createHeld(claim.id, title, body);
        if (!this.ledger.bind(claim.id, expected, false)) return pending;
      }
      return this.confirm({ ...claim, nativeId: expected });
    } catch { return pending; }
  }
}

const githubReceipt = z.object({
  number: z.int().positive(),
  html_url: z.string(),
  pull_request: z.unknown().optional(),
});
const githubOrigin = "https://api.github.com";
const maxProviderBytes = 2 * 1024 * 1024;
const sampleLimit = 5;

function issueExample(repository: string, value: unknown): GitHubIssueExample | undefined {
  const receipt = githubReceipt.safeParse(value);
  if (!receipt.success || receipt.data.pull_request !== undefined
    || receipt.data.html_url.toLowerCase() !== `https://github.com/${repository}/issues/${receipt.data.number}`) return;
  const details = value as { id?: unknown; title?: unknown; body?: unknown; labels?: unknown; state?: unknown };
  const labels: string[] = [];
  for (const label of (Array.isArray(details.labels) ? details.labels : []).slice(0, 12)) {
    const name = nameFromProvider(typeof label === "string" ? label : (label as { name?: unknown } | null)?.name);
    if (name) labels.push(name);
  }
  return {
    reference: { provider: "github", repository, number: receipt.data.number },
    ...(typeof details.id === "number" && Number.isSafeInteger(details.id) && details.id > 0 ? { issueId: String(details.id) } : {}),
    ...(typeof details.title === "string" && details.title.trim() && details.title.length <= 300 ? { title: details.title.trim() } : {}),
    body: typeof details.body === "string" ? details.body : undefined,
    labels: [...new Set(labels)],
    state: details.state === "open" || details.state === "closed" ? details.state : null,
  };
}

function nameFromProvider(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 50 && /^[^\p{Cc}\p{Cf}]+$/u.test(value) && value.trim()
    ? value.trim() : undefined;
}

async function readGitHubJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing provider response body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > maxProviderBytes) {
      await reader.cancel();
      throw new Error("Provider response exceeded the size limit.");
    }
    chunks.push(part.value);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

export class GitHubIssueProvider {
  readonly #token: string;
  readonly #origin: string;
  readonly connectionIdentity: string;

  constructor({ token, origin = githubOrigin }: { token: string; origin?: string }) {
    const address = URL.parse(origin);
    const allowed = address !== null && (address.origin === githubOrigin || (address.protocol === "http:" && address.hostname === "127.0.0.1"))
      && address.pathname === "/" && !address.username && !address.password && !address.search && !address.hash;
    if (!allowed || typeof token !== "string" || !/^[!-~]+$/.test(token)) {
      throw new KanbanError("invalid_input", "Configure a GitHub API credential and supported origin.");
    }
    this.#token = token;
    this.#origin = address.origin;
    // A change of credentials or origin requires new consent, without preserving the token.
    this.connectionIdentity = "v1:" + createHmac("sha256", token)
      .update("praxis-github-connection-v1\0").update(address.origin).digest("hex");
  }

  async verify(value: unknown): Promise<GitHubIssueReference> {
    return (await this.readIssue(value)).reference;
  }

  async readIssue(value: unknown): Promise<GitHubIssueExample> {
    const parsed = githubIssueReferenceSchema.safeParse(value);
    if (!parsed.success) throw new KanbanError("invalid_input", "Supply a GitHub repository and positive issue number.");
    const issue = parsed.data;
    const valueFromProvider = await this.#get(`/repos/${issue.repository}/issues/${issue.number}`);
    const example = issueExample(issue.repository, valueFromProvider);
    if (!example || example.reference.number !== issue.number) {
      throw new KanbanError("unavailable", "The GitHub receipt did not identify this issue.");
    }
    return example;
  }

  async sampleIssues(value: unknown): Promise<GitHubIssueExample[]> {
    const parsed = githubRepositorySchema.safeParse(value);
    if (!parsed.success) throw new KanbanError("invalid_input", "Supply a GitHub owner and repository.");
    const repository = parsed.data;
    const query = new URLSearchParams({ state: "all", sort: "updated", direction: "desc", per_page: String(sampleLimit), page: "1" });
    const payload = await this.#get(`/repos/${repository}/issues?${query}`);
    if (!Array.isArray(payload)) throw new KanbanError("unavailable", "GitHub did not return an issue sample.");
    return payload.slice(0, sampleLimit).flatMap((item) => {
      const example = issueExample(repository, item);
      return example ? [example] : [];
    });
  }

  async listIssueTypes(value: unknown): Promise<string[] | undefined> {
    const parsed = githubRepositorySchema.safeParse(value);
    if (!parsed.success) throw new KanbanError("invalid_input", "Supply a GitHub owner and repository.");
    const payload = await this.#get(`/repos/${parsed.data}/issue-types`);
    if (!Array.isArray(payload)) return;
    const names = new Set<string>();
    for (const item of payload.slice(0, 20)) {
      const type = item as { name?: unknown; is_enabled?: unknown } | null;
      const name = nameFromProvider(type?.name);
      if (!name || (type?.is_enabled !== undefined && typeof type.is_enabled !== "boolean")) return;
      if (type?.is_enabled !== false) names.add(name);
    }
    return [...names];
  }

  async #get(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.#origin), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.#token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      throw new KanbanError("unavailable", "The GitHub issue provider cannot be reached.", { cause: error });
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new KanbanError("unauthorized", "GitHub did not authorize access to this issue.");
      }
      if (response.status === 404) throw new KanbanError("not_found", "GitHub could not find this issue for the configured credential.");
      throw new KanbanError("unavailable", `GitHub could not verify this issue (HTTP ${response.status}).`);
    }

    try {
      return await readGitHubJson(response);
    } catch (error) {
      throw new KanbanError("unavailable", "GitHub did not return a readable issue receipt.", { cause: error });
    }
  }
}

export function githubIssueProviderFromEnv(): GitHubIssueProvider | undefined {
  const token = process.env.PRAXIS_GITHUB_TOKEN;
  if (!token) return;
  try {
    return new GitHubIssueProvider({ token, origin: process.env.PRAXIS_GITHUB_API_ORIGIN });
  } catch (error) {
    if (!(error instanceof KanbanError) || error.code !== "invalid_input") throw error;
  }
}

const linkInput = githubIssueReferenceSchema.omit({ provider: true }).extend({ nativeId: nativeIdSchema });

export class KanbanBoard {
  readonly #store: OperationalStore;
  readonly #reader: Pick<HermesKanban, "list" | "inspect">;
  readonly #provider?: Pick<GitHubIssueProvider, "verify">;
  readonly #now: () => number;

  constructor(options: {
    store: OperationalStore;
    reader: Pick<HermesKanban, "list" | "inspect">;
    provider?: Pick<GitHubIssueProvider, "verify">;
    now?: () => number;
  }) {
    this.#store = options.store;
    this.#reader = options.reader;
    this.#provider = options.provider;
    this.#now = options.now ?? Date.now;
  }

  async list(): Promise<KanbanProjection> {
    const tasks = await this.#reader.list();
    return {
      tasks: tasks.map((task) => ({
        ...task,
        links: this.#store.eventsFor(task.task.id).flatMap(({ details }) => details?.type === "issue_link" ? [details.issue] : []),
      })),
      provider: this.#provider === undefined
        ? { available: false, reason: "GitHub issue linking is unavailable until a provider credential is configured." }
        : { available: true },
    };
  }

  async linkIssue(input: unknown): Promise<{ taskId: TaskId; issue: GitHubIssueReference }> {
    const parsed = linkInput.safeParse(input);
    if (!parsed.success) throw new KanbanError("invalid_input", "Supply a native task ID, GitHub repository and positive issue number.");
    if (this.#provider === undefined) throw new KanbanError("unsupported", "GitHub issue linking is unavailable.");
    const { nativeId, repository, number } = parsed.data;
    const task = await this.#reader.inspect(nativeId);
    if (task === undefined || task.status === "archived") throw new KanbanError("not_found", "The task is unavailable on the configured board.");

    const intended = { provider: "github" as const, repository, number };
    const eventId = `event_${hash([task.task.id, intended])}`;
    if (this.#hasLink(eventId, task.task.id, intended)) return { taskId: task.task.id, issue: intended };
    const verified = await this.#provider.verify(intended);
    if (verified.provider !== intended.provider || verified.repository !== repository || verified.number !== number) {
      throw new KanbanError("unavailable", "The provider returned a different issue than requested.");
    }
    const next = await this.#reader.inspect(nativeId);
    if (next?.task.id !== task.task.id || next.status === "archived") {
      throw new KanbanError("not_found", "The task is no longer available on the configured board.");
    }

    const event = eventSchema.parse({
      schemaVersion: contractVersion,
      id: eventId,
      kind: "task.issue_linked",
      subject: { kind: "task", id: task.task.id },
      occurredAt: new Date(this.#now()).toISOString(),
      details: { type: "issue_link", issue: verified },
    });
    try {
      this.#store.appendEvent(event);
    } catch (error) {
      if (!(error instanceof OperationalStoreError && error.code === "identity_conflict"
        && this.#hasLink(eventId, task.task.id, verified))) throw error;
    }
    return { taskId: task.task.id, issue: verified };
  }

  #hasLink(eventId: string, taskId: TaskId, issue: GitHubIssueReference): boolean {
    const existing = this.#store.getEvent(eventId);
    if (existing === undefined) return false;
    if (existing.subject.id !== taskId || existing.details?.type !== "issue_link"
      || existing.details.issue.repository !== issue.repository || existing.details.issue.number !== issue.number) {
      throw new KanbanError("unavailable", "The saved link identity does not match this association.");
    }
    return true;
  }
}
