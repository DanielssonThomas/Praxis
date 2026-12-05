import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contractVersion, sessionSchema } from "@praxis/contracts";
import type { RuntimeSessionStatus, WorkspaceId } from "@praxis/contracts";
import { hermesAssignmentSchema } from "@praxis/hermes-runtime";
import type { HermesAssignment } from "@praxis/hermes-runtime";

const initialSessionId = "session_foreground_manager";
const taskId = "task_foreground_manager";

function managerSession(id: string) {
  return sessionSchema.parse({ schemaVersion: contractVersion, taskId, id });
}

export function confirmedManagerTurn(status: RuntimeSessionStatus): status is NonNullable<WorkspaceInitReceipt["outcome"]> {
  return status === "completed" || status === "failed" || status === "stopped" || status === "interrupted";
}

interface TurnRow {
  turn_id: string;
  session_id: string;
  prompt_digest: string;
  run_id: string | null;
  settled: number;
}

export type WorkspaceInitIntent = "initial" | "refresh";
export type WorkspaceInitReceipt = {
  turn_id: string;
  intent: WorkspaceInitIntent;
  gateway: string;
  sent_at: number | null;
  preparation_failed: number;
  batch: number;
  outcome: "completed" | "failed" | "stopped" | "interrupted" | null;
  assignment?: HermesAssignment;
};

export type ManagerTurn =
  | { kind: "busy" | "stale" }
  | { kind: "ready"; assignment?: HermesAssignment; skillPrompt?: string };

export type BriefingActivityScope = { workspaceId: WorkspaceId; anchor: string };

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

  beginTurn(sessionId: string, turnId: string, prompt: string, briefing?: BriefingActivityScope): ManagerTurn {
    const digest = createHash("sha256").update(prompt).digest("hex");
    return this.write((db) => {
      if (this.sessionId(db) !== sessionId) return { kind: "stale" };
      const known = db.prepare("SELECT * FROM foreground_turns WHERE profile = ? AND turn_id = ?")
        .get(this.profile, turnId) as TurnRow | undefined;
      if (known && (known.session_id !== sessionId || known.prompt_digest !== digest)) return { kind: "stale" };
      if (known) {
        const assignment = assignmentFor(known);
        if (assignment) return { kind: "ready", assignment };
        if (known.settled) return { kind: "stale" };
        // Count each attempt before it can start so a refusal can release only its own reservation.
        db.prepare("UPDATE foreground_turns SET unanswered_attempts = unanswered_attempts + 1 WHERE profile = ? AND turn_id = ?")
          .run(this.profile, turnId);
        const staged = db.prepare("SELECT prompt FROM foreground_skill_prompts WHERE profile = ? AND turn_id = ?")
          .get(this.profile, turnId) as { prompt: string } | undefined;
        return { kind: "ready", skillPrompt: staged?.prompt };
      }
      if (this.unresolved(db)) return { kind: "busy" };
      db.prepare("INSERT INTO foreground_turns (profile, turn_id, session_id, prompt_digest) VALUES (?, ?, ?, ?)")
        .run(this.profile, turnId, sessionId, digest);
      if (briefing) db.prepare("INSERT INTO foreground_briefing_turns VALUES (?, ?, ?, ?)")
        .run(this.profile, turnId, briefing.workspaceId, briefing.anchor);
      return { kind: "ready" };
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

  recordRun(turnId: string, assignment: HermesAssignment, briefing?: BriefingActivityScope, now = Date.now()): void {
    this.write((db) => {
      const updated = db.prepare(
        "UPDATE foreground_turns SET run_id = ? WHERE profile = ? AND turn_id = ? AND session_id = ?",
      ).run(assignment.runId, this.profile, turnId, assignment.sessionId);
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
    return this.use((db) => (db.prepare(
      "SELECT last_at FROM foreground_briefing_activity WHERE profile = ? AND workspace_id = ? AND binding = ?",
    ).get(this.profile, scope.workspaceId, scope.anchor) as { last_at: number } | undefined)?.last_at);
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

  reset(sessionId: string): boolean {
    return this.write((db) => {
      if (this.sessionId(db) !== sessionId || this.unresolved(db)) return false;
      db.prepare("INSERT INTO foreground_sessions VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET session_id = excluded.session_id")
        .run(this.profile, initialSessionId + "_" + randomUUID());
      return true;
    });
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
        CREATE TABLE IF NOT EXISTS foreground_turns (
          profile TEXT NOT NULL, turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
          prompt_digest TEXT NOT NULL, run_id TEXT,
          settled INTEGER NOT NULL DEFAULT 0,
          unanswered_attempts INTEGER NOT NULL DEFAULT 1 CHECK (unanswered_attempts >= 0),
          PRIMARY KEY (profile, turn_id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS unresolved_foreground_turn
          ON foreground_turns(profile) WHERE settled = 0;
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
