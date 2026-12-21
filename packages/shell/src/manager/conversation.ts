import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contractVersion, sessionSchema } from "@praxis/contracts";
import type { RuntimeSessionStatus } from "@praxis/contracts";
import { hermesAssignmentSchema } from "@praxis/hermes-runtime";
import type { HermesAssignment } from "@praxis/hermes-runtime";
import type {
  TurnRow,
  WorkspaceInitIntent,
  WorkspaceInitReceipt,
  ManagerTurn,
  BriefingActivityScope,
  BriefingGeneration,
  ResetHandover,
  ManagerResetScope,
  ResetRequest,
  ResetResult,
  Replacement,
  ResetRow,
} from "./models/conversation.model.js";
export type {
  WorkspaceInitIntent,
  WorkspaceInitReceipt,
  ManagerTurn,
  BriefingActivityScope,
  BriefingGeneration,
  ManagerHandover,
  ManagerResetScope,
} from "./models/conversation.model.js";

const initialSessionId = "session_foreground_manager";
const taskId = "task_foreground_manager";
const nativeTurnReplayMs = 86_400_000;

function managerSession(id: string) {
  return sessionSchema.parse({ schemaVersion: contractVersion, taskId, id });
}

export function confirmedManagerTurn(status: RuntimeSessionStatus): status is NonNullable<WorkspaceInitReceipt["outcome"]> {
  return status === "completed" || status === "failed" || status === "stopped" || status === "interrupted";
}
function assignmentFor(turn: Pick<TurnRow, "run_id" | "session_id">): HermesAssignment | undefined {
  if (turn.run_id === null) return;
  return hermesAssignmentSchema.parse({
    schemaVersion: contractVersion, taskId, sessionId: turn.session_id, runId: turn.run_id,
  });
}

/** The local pointer and turn receipts keep Hermes history in the owning native profile. */
export class ManagerConversation {
  private readonly profile: string;
  private readonly initial: string;

  constructor(private readonly path: string, profile: string, workspaceId?: string) {
    this.profile = workspaceId ? profile + "\0" + workspaceId : profile;
    this.initial = workspaceId ? initialSessionId + "_" + createHash("sha256").update(workspaceId).digest("hex") : initialSessionId;
  }

  current() {
    return this.use((db) => managerSession(this.sessionId(db)));
  }

  inspectTurn(sessionId: string, turnId: string, generation: string) {
    return this.use(db => {
      if (this.sessionId(db) !== sessionId || this.pendingReplacement(db)) return;
      const row = db.prepare(`SELECT t.* FROM foreground_turns t
        JOIN foreground_turn_scopes s ON s.profile=t.profile AND s.turn_id=t.turn_id
        WHERE t.profile=? AND t.session_id=? AND t.turn_id=? AND s.generation=?`)
        .get(this.profile, sessionId, turnId, generation) as TurnRow | undefined;
      if (!row) return;
      const fingerprint = db.prepare("SELECT fingerprint FROM foreground_submissions WHERE profile=? AND turn_id=?")
        .get(this.profile, turnId)?.fingerprint as string | undefined;
      return { assignment: assignmentFor(row), settled: Boolean(row.settled), promptDigest: row.prompt_digest, fingerprint };
    });
  }

  beginTurn(
    sessionId: string, turnId: string, prompt: string, briefing?: BriefingActivityScope, generation?: string, requireReceipt = false,
  ): ManagerTurn {
    const digest = createHash("sha256").update(prompt).digest("hex");
    return this.write((db) => {
      if (this.pendingReplacement(db)) return { kind: "busy" };
      if (this.sessionId(db) !== sessionId) return { kind: "stale" };
      const known = db.prepare("SELECT * FROM foreground_turns WHERE profile = ? AND turn_id = ?")
        .get(this.profile, turnId) as TurnRow | undefined;
      if (known && (known.session_id !== sessionId || known.prompt_digest !== digest)) return { kind: "stale" };
      if (known) {
        const scope = db.prepare("SELECT generation FROM foreground_turn_scopes WHERE profile=? AND turn_id=?")
          .get(this.profile, turnId);
        if (scope && scope.generation !== generation) return { kind: "stale" };
        const assignment = assignmentFor(known);
        if (assignment) return { kind: "ready", assignment };
        if (known.settled) return { kind: "stale" };
        // A dropped foreground response is not proof that the original POST failed. Workspace
        // initialization has its own replay contract and does not carry a foreground generation.
        if (requireReceipt || db.prepare("SELECT 1 FROM foreground_submissions WHERE profile=? AND turn_id=?")
            .get(this.profile, turnId)) return { kind: "unconfirmed" };
        // Count each attempt before it can start so a refusal can release only its own reservation.
        db.prepare("UPDATE foreground_turns SET unanswered_attempts = unanswered_attempts + 1 WHERE profile = ? AND turn_id = ?")
          .run(this.profile, turnId);
        const staged = db.prepare("SELECT prompt FROM foreground_skill_prompts WHERE profile = ? AND turn_id = ?")
          .get(this.profile, turnId) as { prompt: string } | undefined;
        const handover = this.readResetHandover(db, sessionId, true);
        return { kind: "ready", skillPrompt: staged?.prompt, ...(handover && { handover }) };
      }
      if (this.unresolved(db)) return { kind: "busy" };
      db.prepare("INSERT INTO foreground_turns (profile, turn_id, session_id, prompt_digest) VALUES (?, ?, ?, ?)")
        .run(this.profile, turnId, sessionId, digest);
      if (generation) db.prepare("INSERT INTO foreground_turn_scopes (profile, turn_id, generation) VALUES (?, ?, ?)")
        .run(this.profile, turnId, generation);
      if (briefing) db.prepare("INSERT INTO foreground_briefing_turns VALUES (?, ?, ?, ?)")
        .run(this.profile, turnId, briefing.workspaceId, briefing.anchor);
      const handover = this.readResetHandover(db, sessionId, true);
      return { kind: "ready", ...(handover && { handover }) };
    });
  }

  refuseTurn(sessionId: string, turnId: string): boolean {
    return this.write((db) => {
      const refused = db.prepare(`
        UPDATE foreground_turns
        SET unanswered_attempts = unanswered_attempts - 1, settled = (unanswered_attempts = 1)
        WHERE profile = ? AND session_id = ? AND turn_id = ? AND run_id IS NULL AND settled = 0
        RETURNING settled
      `).get(this.profile, sessionId, turnId)?.settled === 1;
      if (refused) {
        this.dropSkillPrompt(db, turnId);
        this.dropBriefingTurn(db, turnId);
      }
      return refused;
    });
  }

  stageSkillPrompt(sessionId: string, turnId: string, prompt: string): string {
    return this.write((db) => {
      db.prepare(`
        INSERT INTO foreground_skill_prompts (profile, turn_id, prompt)
        SELECT profile, turn_id, ? FROM foreground_turns
        WHERE profile = ? AND session_id = ? AND turn_id = ? AND run_id IS NULL AND settled = 0
        ON CONFLICT(profile, turn_id) DO NOTHING
      `).run(prompt, this.profile, sessionId, turnId);
      const staged = db.prepare("SELECT prompt FROM foreground_skill_prompts WHERE profile = ? AND turn_id = ?")
        .get(this.profile, turnId) as { prompt: string } | undefined;
      if (!staged) throw new Error("The skill turn is no longer awaiting submission.");
      return staged.prompt;
    });
  }

  stageSubmission(sessionId: string, turnId: string, generation: string, fingerprint: string): void {
    this.write(db => {
      if (this.sessionId(db) !== sessionId || this.pendingReplacement(db) ||
          !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Cannot verify the Manager submission.");
      const inserted = db.prepare(`INSERT INTO foreground_submissions (profile, turn_id, fingerprint)
        SELECT t.profile, t.turn_id, ? FROM foreground_turns t
        JOIN foreground_turn_scopes s ON s.profile=t.profile AND s.turn_id=t.turn_id
        WHERE t.profile=? AND t.session_id=? AND t.turn_id=? AND s.generation=?
          AND t.run_id IS NULL AND t.settled=0`).run(fingerprint, this.profile, sessionId, turnId, generation);
      if (inserted.changes !== 1) throw new Error("This Manager turn cannot be submitted.");
    });
  }

  recordRun(turnId: string, assignment: HermesAssignment, briefing?: BriefingActivityScope, now = Date.now(), generation?: string): void {
    this.write((db) => {
      if (assignment.taskId !== taskId || this.sessionId(db) !== assignment.sessionId || this.pendingReplacement(db)) return;
      if (generation !== undefined && !db.prepare(
        "SELECT 1 FROM foreground_turn_scopes WHERE profile=? AND turn_id=? AND generation=?",
      ).get(this.profile, turnId, generation)) return;
      const updated = db.prepare(`UPDATE foreground_turns SET run_id = ?
        WHERE profile = ? AND turn_id = ? AND session_id = ? AND settled=0 AND run_id IS NULL`)
        .run(assignment.runId, this.profile, turnId, assignment.sessionId);
      if (!updated.changes) return;
      this.dropSkillPrompt(db, turnId);
      if (briefing) db.prepare(`
        INSERT INTO foreground_briefing_activity (profile, workspace_id, binding, last_at)
        SELECT profile, workspace_id, binding, ? FROM foreground_briefing_turns
        WHERE profile = ? AND turn_id = ? AND workspace_id = ? AND binding = ?
        ON CONFLICT (profile, workspace_id, binding) DO UPDATE SET last_at = MAX(last_at, excluded.last_at)
      `).run(now, this.profile, turnId, briefing.workspaceId, briefing.anchor);
      this.dropBriefingTurn(db, turnId);
    });
  }

  briefingActivity(scope: BriefingActivityScope): number | undefined {
    return this.use((db) => this.readBriefingActivity(db, scope));
  }

  verifyBriefingGeneration(expected: BriefingGeneration): void {
    this.use((db) => this.requireBriefingGeneration(db, expected));
  }

  withBriefingGeneration<T>(expected: BriefingGeneration, write: (verify: () => void) => T): T {
    return this.write((db) => {
      const verify = () => this.requireBriefingGeneration(db, expected);
      verify();
      return write(verify);
    });
  }

  private requireBriefingGeneration(db: DatabaseSync, expected: BriefingGeneration): void {
    if (this.resetGeneration(expected.binding, this.sessionId(db)) !== expected.generation ||
        this.readBriefingActivity(db, expected.activity) !== expected.lastActivity) {
      throw new Error("The Manager generation or its briefing activity changed.");
    }
  }

  private readBriefingActivity(db: DatabaseSync, scope: BriefingActivityScope): number | undefined {
    return (db.prepare("SELECT last_at FROM foreground_briefing_activity WHERE profile = ? AND workspace_id = ? AND binding = ?")
      .get(this.profile, scope.workspaceId, scope.anchor) as { last_at: number } | undefined)?.last_at;
  }
  settleRun(assignment: HermesAssignment): void {
    this.use((db) => db.prepare(
      "UPDATE foreground_turns SET settled = 1 WHERE profile = ? AND session_id = ? AND run_id = ?",
    ).run(this.profile, assignment.sessionId, assignment.runId));
  }

  pending() {
    return this.use((db) => {
      const turn = this.unresolved(db);
      return turn ? { assignment: assignmentFor(turn) } : undefined;
    });
  }

  workspaceInit(turnId?: string): WorkspaceInitReceipt | undefined {
    return this.use((db) => this.readWorkspaceInit(db, turnId));
  }

  hasCompletedWorkspaceInit(gateway: string): boolean {
    return this.use((db) => Boolean(db.prepare(
      "SELECT 1 FROM workspace_init_turns WHERE profile = ? AND gateway = ? AND outcome = 'completed' LIMIT 1",
    ).get(this.profile, gateway)));
  }

  beginWorkspaceInit(turnId: string, intent: WorkspaceInitIntent, gateway: string): WorkspaceInitReceipt | undefined {
    return this.write((db) => {
      if (this.pendingReplacement(db)) return;
      const existing = this.readWorkspaceInit(db, turnId);
      if (existing) return existing.intent === intent ? existing : undefined;
      const latest = this.readWorkspaceInit(db);
      if (latest && !latest.outcome) return;
      db.prepare("INSERT INTO workspace_init_turns (profile, turn_id, intent, gateway) VALUES (?, ?, ?, ?)")
        .run(this.profile, turnId, intent, gateway);
      return this.readWorkspaceInit(db, turnId);
    });
  }

  claimWorkspaceInitSend(turnId: string, gateway: string): boolean {
    return this.write((db) => db.prepare(`
      UPDATE workspace_init_turns SET sent_at = ?, preparation_failed = 0
      WHERE profile = ? AND turn_id = ? AND gateway = ? AND sent_at IS NULL AND outcome IS NULL
    `).run(Date.now(), this.profile, turnId, gateway).changes === 1);
  }

  failWorkspaceInitPreparation(turnId: string): boolean {
    return this.write((db) => db.prepare(`
      UPDATE workspace_init_turns SET preparation_failed = 1
      WHERE profile = ? AND turn_id = ? AND sent_at IS NULL AND outcome IS NULL
    `).run(this.profile, turnId).changes === 1);
  }

  finishWorkspaceInit(turnId: string, outcome: NonNullable<WorkspaceInitReceipt["outcome"]>): void {
    this.write((db) => {
      db.prepare("UPDATE workspace_init_turns SET outcome = ? WHERE profile = ? AND turn_id = ? AND outcome IS NULL")
        .run(outcome, this.profile, turnId);
      db.prepare("UPDATE foreground_turns SET settled = 1 WHERE profile = ? AND turn_id = ?")
        .run(this.profile, turnId);
      this.dropSkillPrompt(db, turnId);
    });
  }

  private readWorkspaceInit(db: DatabaseSync, turnId?: string): WorkspaceInitReceipt | undefined {
    const row = db.prepare(`
      SELECT a.turn_id, a.intent, a.gateway, a.sent_at, a.preparation_failed, a.outcome, t.run_id, t.session_id,
        (SELECT count(*) FROM workspace_init_turns prior WHERE prior.profile = a.profile AND prior.sequence < a.sequence) AS batch
      FROM workspace_init_turns a LEFT JOIN foreground_turns t
        ON t.profile = a.profile AND t.turn_id = a.turn_id
      WHERE a.profile = ? ${turnId === undefined ? "" : "AND a.turn_id = ?"}
      ORDER BY a.sequence DESC LIMIT 1
    `).get(this.profile, ...(turnId === undefined ? [] : [turnId])) as
      (Omit<WorkspaceInitReceipt, "assignment"> & Pick<TurnRow, "run_id" | "session_id">) | undefined;
    if (!row) return;
    const { run_id, session_id, ...receipt } = row;
    return { ...receipt, assignment: run_id === null ? undefined : assignmentFor({ run_id, session_id }) };
  }

  resetGeneration(binding: string, sessionId: string): string {
    return createHash("sha256").update(JSON.stringify([this.profile, binding, sessionId])).digest("hex");
  }

  resetReceipt(request: ResetRequest, scope: ManagerResetScope, replace = false): ResetResult | undefined {
    scope.verify();
    return this.use((db) => this.readResetReceipt(db, request, scope, replace));
  }

  prepareReplacement(request: ResetRequest, scope: ManagerResetScope): "reserved" | "busy" | "conflict" {
    return this.write(db => {
      scope.verify();
      const current = this.pendingReplacement(db);
      if (current) return this.matchesReplacement(current, request, scope) ? "reserved" : "conflict";
      if (this.readResetReceipt(db, request, scope, true) ||
          this.resetGeneration(scope.binding, this.sessionId(db)) !== request.generation) return "conflict";
      if (this.resetBusy(db, scope)) return "busy";
      db.prepare(`INSERT INTO foreground_replacements (reset_id, profile, binding, generation) VALUES (?, ?, ?, ?)`)
        .run(request.key, this.profile, scope.binding, request.generation);
      return "reserved";
    });
  }

  replacing(request: ResetRequest, scope: ManagerResetScope): boolean {
    scope.verify();
    return this.use(db => this.matchesReplacement(this.pendingReplacement(db), request, scope));
  }

  reset(request: ResetRequest, scope: ManagerResetScope, replace = false): ResetResult {
    return this.write((db) => {
      scope.verify();
      const receipt = this.readResetReceipt(db, request, scope, replace);
      if (receipt) return receipt;
      const previous = this.sessionId(db);
      if (this.resetGeneration(scope.binding, previous) !== request.generation) return { kind: "conflict" };
      const pending = this.pendingReplacement(db);
      if (replace ? !this.matchesReplacement(pending, request, scope) : Boolean(pending)) return { kind: "busy" };
      if (this.resetBusy(db, scope)) return { kind: "busy" };
      const handover = scope.handover;

      const next = initialSessionId + "_" + randomUUID();
      db.prepare(`
        INSERT INTO foreground_resets
          (reset_id, profile, binding, previous_generation, next_session, workspace_id, repositories, initialization)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(request.key, this.profile, scope.binding, request.generation, next,
        handover?.workspaceId ?? null, handover?.repositories ?? null, handover?.initialization ?? null);
      db.prepare("INSERT INTO foreground_sessions VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET session_id = excluded.session_id")
        .run(this.profile, next);
      if (replace) db.prepare("UPDATE foreground_replacements SET completed = 1 WHERE reset_id = ?").run(request.key);
      return { kind: "completed", generation: this.resetGeneration(scope.binding, next) };
    });
  }

  private resetBusy(db: DatabaseSync, scope: ManagerResetScope): boolean {
    const workspaceId = scope.handover?.workspaceId;
    return Boolean(this.unresolved(db) || (workspaceId && db.prepare(
      "SELECT 1 FROM workspace_init_turns WHERE profile = ? AND outcome IS NULL LIMIT 1",
    ).get(this.profile + "\0" + workspaceId)));
  }

  private pendingReplacement(db: DatabaseSync): Replacement | undefined {
    return db.prepare("SELECT * FROM foreground_replacements WHERE profile = ? AND completed = 0")
      .get(this.profile.split("\0", 1)[0]) as Replacement | undefined;
  }

  private matchesReplacement(row: Replacement | undefined, request: ResetRequest, scope: ManagerResetScope): boolean {
    return row?.reset_id === request.key && row.profile === this.profile && row.binding === scope.binding && row.generation === request.generation;
  }

  claimHandoverSend(sessionId: string, turnId: string): boolean {
    return this.write((db) => {
      const row = db.prepare(`
        SELECT first_turn_id, first_sent_at FROM foreground_resets WHERE profile = ? AND next_session = ?
      `).get(this.profile, sessionId) as { first_turn_id: string | null; first_sent_at: number | null } | undefined;
      if (!row) return false;
      const now = Date.now();
      if (row.first_turn_id === turnId && row.first_sent_at !== null) {
        const elapsed = now - row.first_sent_at;
        return elapsed >= 0 && elapsed < nativeTurnReplayMs;
      }
      if (row.first_turn_id && !db.prepare(`
        SELECT 1 FROM foreground_turns WHERE profile = ? AND session_id = ? AND turn_id = ?
          AND settled = 1 AND run_id IS NULL
      `).get(this.profile, sessionId, row.first_turn_id)) return false;
      return db.prepare(`
        UPDATE foreground_resets SET first_turn_id = ?, first_sent_at = ?
        WHERE profile = ? AND next_session = ? AND EXISTS (
          SELECT 1 FROM foreground_turns WHERE profile = ? AND session_id = ? AND turn_id = ? AND settled = 0
        )
      `).run(turnId, now, this.profile, sessionId, this.profile, sessionId, turnId).changes === 1;
    });
  }
  resetHandover(sessionId: string, awaitingFirstTurn = false) {
    return this.use((db) => this.readResetHandover(db, sessionId, awaitingFirstTurn));
  }

  private readResetHandover(db: DatabaseSync, sessionId: string, awaitingFirstTurn: boolean): ResetHandover | undefined {
    const row = db.prepare(`
      SELECT binding, workspace_id, repositories, initialization
      FROM foreground_resets WHERE profile = ? AND next_session = ?
    `).get(this.profile, sessionId) as Pick<ResetRow, "binding" | "workspace_id" | "repositories" | "initialization"> | undefined;
    if (!row?.workspace_id || row.repositories === null || !row.initialization) return;
    if (awaitingFirstTurn && db.prepare(
      "SELECT 1 FROM foreground_turns WHERE profile = ? AND session_id = ? AND run_id IS NOT NULL LIMIT 1",
    ).get(this.profile, sessionId)) return;
    return {
      binding: row.binding,
      handover: { workspaceId: row.workspace_id, repositories: row.repositories, initialization: row.initialization },
    };
  }
  private readResetReceipt(db: DatabaseSync, request: ResetRequest, scope: ManagerResetScope, replace: boolean): ResetResult | undefined {
    const row = db.prepare("SELECT profile, binding, previous_generation, next_session FROM foreground_resets WHERE reset_id = ?")
      .get(request.key) as Pick<ResetRow, "profile" | "binding" | "previous_generation" | "next_session"> | undefined;
    if (!row) return;
    const native = db.prepare("SELECT 1 FROM foreground_replacements WHERE reset_id = ? AND completed = 1").get(request.key);
    if (Boolean(native) !== replace || row.profile !== this.profile || row.binding !== scope.binding || row.previous_generation !== request.generation) {
      return { kind: "conflict" };
    }
    return { kind: "completed", generation: this.resetGeneration(row.binding, row.next_session) };
  }
  private sessionId(db: DatabaseSync): string {
    const current = db.prepare("SELECT session_id FROM foreground_sessions WHERE profile = ?")
      .get(this.profile) as { session_id: string } | undefined;
    return current?.session_id ?? this.initial;
  }

  private unresolved(db: DatabaseSync): TurnRow | undefined {
    return db.prepare("SELECT * FROM foreground_turns WHERE profile = ? AND settled = 0")
      .get(this.profile) as TurnRow | undefined;
  }

  private dropSkillPrompt(db: DatabaseSync, turnId: string): void {
    db.prepare("DELETE FROM foreground_skill_prompts WHERE profile = ? AND turn_id = ?").run(this.profile, turnId);
    db.prepare("DELETE FROM foreground_submissions WHERE profile = ? AND turn_id = ?").run(this.profile, turnId);
  }

  private dropBriefingTurn(db: DatabaseSync, turnId: string): void {
    db.prepare("DELETE FROM foreground_briefing_turns WHERE profile = ? AND turn_id = ?").run(this.profile, turnId);
  }

  private use<T>(operation: (db: DatabaseSync) => T): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    closeSync(openSync(this.path, "a", 0o600));
    const db = new DatabaseSync(this.path, { timeout: 1_000 });
    try {
      db.exec(`
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS foreground_sessions (
          profile TEXT PRIMARY KEY, session_id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS foreground_briefing_activity (
          profile TEXT NOT NULL, workspace_id TEXT NOT NULL, binding TEXT NOT NULL, last_at INTEGER NOT NULL,
          PRIMARY KEY (profile, workspace_id, binding)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS foreground_briefing_turns (
          profile TEXT NOT NULL, turn_id TEXT NOT NULL, workspace_id TEXT NOT NULL, binding TEXT NOT NULL,
          PRIMARY KEY (profile, turn_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS foreground_resets (
          reset_id TEXT PRIMARY KEY, profile TEXT NOT NULL, binding TEXT NOT NULL,
          previous_generation TEXT NOT NULL, next_session TEXT NOT NULL UNIQUE,
          workspace_id TEXT, repositories INTEGER CHECK (repositories BETWEEN 0 AND 1000),
          initialization TEXT CHECK (initialization IN ('waiting', 'ready', 'failed', 'skipped', 'preparing', 'unavailable')),
          first_turn_id TEXT, first_sent_at INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS foreground_replacements (
          reset_id TEXT PRIMARY KEY, profile TEXT NOT NULL, binding TEXT NOT NULL, generation TEXT NOT NULL,
          completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS unresolved_foreground_replacement
          ON foreground_replacements(profile) WHERE completed = 0;
        CREATE TABLE IF NOT EXISTS foreground_turns (
          profile TEXT NOT NULL, turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
          prompt_digest TEXT NOT NULL, run_id TEXT,
          settled INTEGER NOT NULL DEFAULT 0,
          unanswered_attempts INTEGER NOT NULL DEFAULT 1 CHECK (unanswered_attempts >= 0),
          PRIMARY KEY (profile, turn_id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS unresolved_foreground_turn
          ON foreground_turns(profile) WHERE settled = 0;
          CREATE TABLE IF NOT EXISTS foreground_turn_scopes (
            profile TEXT NOT NULL, turn_id TEXT NOT NULL, generation TEXT NOT NULL,
            PRIMARY KEY (profile, turn_id)
          ) STRICT;
        CREATE TABLE IF NOT EXISTS foreground_submissions (
          profile TEXT NOT NULL, turn_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
          PRIMARY KEY (profile, turn_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS foreground_skill_prompts (
          profile TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          prompt TEXT NOT NULL,
          PRIMARY KEY (profile, turn_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS workspace_init_turns (
          sequence INTEGER PRIMARY KEY,
          profile TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          intent TEXT NOT NULL CHECK (intent IN ('initial', 'refresh')),
          gateway TEXT NOT NULL,
          sent_at INTEGER,
          preparation_failed INTEGER NOT NULL DEFAULT 0 CHECK (preparation_failed IN (0, 1)),
          outcome TEXT CHECK (outcome IN ('completed', 'failed', 'stopped', 'interrupted')),
          UNIQUE (profile, turn_id)
        ) STRICT;
      `);
      return operation(db);
    } finally {
      db.close();
    }
  }

  private write<T>(operation: (db: DatabaseSync) => T): T {
    return this.use((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = operation(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }
}
