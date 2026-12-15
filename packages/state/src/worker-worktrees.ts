import type { DatabaseSync } from "node:sqlite";
import type { EventId, SessionId, TaskId, WorkspaceId } from "@praxis/contracts";
import { initializeWorkerApplications, WorkerApplications } from "./worker-applications.js";
import { initializeWorkerNpmInstalls, WorkerNpmInstalls } from "./worker-npm-installs.js";
import type {
  Source,
  Dispatch,
  ManagedWorkerResult,
  WorkerArchiveRequest,
  WorkerStopRequest,
  WorkerMessageRequest,
  WorkerWorktreeRecord,
  Transition,
  WorkloadObservation,
  Stored,
} from "./models/worker-worktrees.model.js";
export type {
  ProjectPreparationPhase,
  ProjectReadiness,
  ManagedWorkerResult,
  WorkerCardAdoption,
  WorkerArchiveRequest,
  WorkerReviewManager,
  WorkerStopRequest,
  WorkerMessageRequest,
  WorkerWorktreeRecord,
} from "./models/worker-worktrees.model.js";

export function workerDispatchScope(record: WorkerWorktreeRecord) {
  return { key: record.id, path: record.path, assignee: record.assignee, taskId: record.native?.taskId,
    ...(record.adoption && { adoption: record.adoption }) };
}

export function initializeWorkerWorktrees(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS worker_worktree (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL DEFAULT 1,
      payload TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_reporting (
      token_digest TEXT PRIMARY KEY, profile_identity TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE
      REFERENCES worker_worktree(request_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_reviewed_reporting (
      request_id TEXT PRIMARY KEY REFERENCES worker_worktree(request_id),
      run_id TEXT NOT NULL, review_digest TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_checkpoint (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES worker_worktree(request_id), receipt TEXT NOT NULL
    ) STRICT
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS worker_verification_history (
      worker_id TEXT NOT NULL REFERENCES worker_worktree(id), run_id TEXT NOT NULL,
      attempt INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(worker_id, run_id, attempt)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_archive_request (
      request_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_worktree(id),
      run_id INTEGER NOT NULL, payload TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_stop_request (
      request_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_worktree(id),
      run_id INTEGER NOT NULL, payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS worker_stop_request_attempt ON worker_stop_request(worker_id, run_id);
    CREATE TABLE IF NOT EXISTS worker_message_request (
      request_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_worktree(id), payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS worker_message_question ON worker_message_request(json_extract(payload,'$.questionId'));
    CREATE INDEX IF NOT EXISTS worker_archive_run ON worker_archive_request(worker_id,run_id);
    CREATE TRIGGER IF NOT EXISTS worker_verification_settled AFTER UPDATE OF payload ON worker_worktree
    WHEN json_extract(NEW.payload,'$.result.status') IN ('complete','review_required','interrupted')
    BEGIN
      INSERT INTO worker_verification_history(worker_id,run_id,attempt,payload)
      VALUES(NEW.id,json_extract(NEW.payload,'$.result.runId'),
        coalesce(json_extract(NEW.payload,'$.result.attempt'),1),json_extract(NEW.payload,'$.result'))
      ON CONFLICT DO NOTHING;
    END;
    INSERT INTO worker_verification_history(worker_id,run_id,attempt,payload)
    SELECT id,json_extract(payload,'$.result.runId'),coalesce(json_extract(payload,'$.result.attempt'),1),
      json_extract(payload,'$.result') FROM worker_worktree
    WHERE json_extract(payload,'$.result.status') IN ('complete','review_required','interrupted')
    ON CONFLICT DO NOTHING;
  `);
  // Capture changes in the same transaction, including writes from other host processes.
  // Never persist the task brief, process data or native diagnostic text in this feed.
  const projection = (row: "NEW" | "OLD") => `json_object(
    'preparation',json_extract(${row}.payload,'$.preparation'),
    'readiness',json_extract(${row}.payload,'$.projectReadiness.status'),
    'application',json_extract(${row}.payload,'$.projectReadiness.application.status'),
    'dispatch',json_extract(${row}.payload,'$.dispatch'),
    'runId',json_extract(${row}.payload,'$.native.runId'),
    'stage',json_extract(${row}.payload,'$.native.status'),
    'verification',json_extract(${row}.payload,'$.result.status'),
    'verificationRun',json_extract(${row}.payload,'$.result.runId'),
    'attempt',json_extract(${row}.payload,'$.result.attempt'),
    'postWork',json_extract(${row}.payload,'$.result.application.status'))`;
  database.exec(`CREATE TABLE IF NOT EXISTS worker_transitions(
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT NOT NULL, workspace TEXT NOT NULL,
    at TEXT NOT NULL, observation TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS worker_transition_request ON worker_transitions(workspace,request,sequence);`);
  for (const action of ["INSERT", "UPDATE"] as const) {
    database.exec(`CREATE TRIGGER IF NOT EXISTS worker_transition_${action} AFTER ${action} ON worker_worktree
      WHEN json_type(NEW.payload,'$.source.workspaceId') = 'text'
      ${action === "UPDATE" ? "AND " + projection("NEW") + " IS NOT " + projection("OLD") : ""}
      BEGIN
        INSERT INTO worker_transitions(request,workspace,at,observation)
          VALUES(NEW.request_id,json_extract(NEW.payload,'$.source.workspaceId'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),${projection("NEW")});
        DELETE FROM worker_transitions WHERE workspace=json_extract(NEW.payload,'$.source.workspaceId')
          AND request=NEW.request_id AND sequence <= (SELECT sequence FROM worker_transitions
          WHERE workspace=json_extract(NEW.payload,'$.source.workspaceId') AND request=NEW.request_id
          ORDER BY sequence DESC LIMIT 1 OFFSET 101);
      END;`);
  }
  initializeWorkerApplications(database);
  initializeWorkerNpmInstalls(database);
}
function decode(row: Stored) {
  return { record: JSON.parse(row.payload) as WorkerWorktreeRecord, revision: row.revision };
}

export class WorkerWorktrees {
  readonly applications: WorkerApplications;
  readonly npmInstalls: WorkerNpmInstalls;
  constructor(private readonly database: DatabaseSync) {
    this.applications = new WorkerApplications(database);
    this.npmInstalls = new WorkerNpmInstalls(database);
  }

  reserve(entry: WorkerWorktreeRecord) {
    return this.database.prepare(`
      INSERT INTO worker_worktree (id, request_id, task_id, session_id, path, payload) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(entry.id, entry.requestId, entry.taskId, entry.sessionId, entry.path, JSON.stringify(entry)).changes === 1;
  }

  reserveReporting(request: EventId, identity: string, digest: string) {
    this.database.prepare(`INSERT INTO worker_reporting(token_digest, profile_identity, request_id)
      SELECT ?, ?, request_id FROM worker_worktree WHERE request_id = ? AND json_extract(payload,'$.preparation') = 'ready'
      AND json_extract(payload,'$.dispatch') = 'unsubmitted' ON CONFLICT DO NOTHING`).run(digest, identity, request);
    const binding = this.reporting(digest);
    return binding?.requestId === request && binding.identity === identity;
  }

  reporting(digest: string) {
    return this.database.prepare(`SELECT profile_identity AS identity, request_id AS requestId, task_id AS taskId,
      session_id AS sessionId, json_extract(payload,'$.dispatch') AS dispatch
      FROM worker_reporting JOIN worker_worktree USING(request_id) WHERE token_digest = ?`).get(digest) as
      { identity: string; requestId: EventId; taskId: TaskId; sessionId: SessionId; dispatch: Dispatch } | undefined;
  }

  reportingOwner(requestId: EventId) {
    const row = this.database.prepare("SELECT profile_identity FROM worker_reporting WHERE request_id=?").get(requestId);
    return typeof row?.profile_identity === "string" ? row.profile_identity : undefined;
  }

  releaseReporting(request: EventId) {
    this.database.prepare('DELETE FROM worker_reporting WHERE request_id = ?').run(request);
  }

  releaseStoppedReporting(current: ReturnType<typeof decode>, stop: WorkerStopRequest) {
    const { record, revision } = current;
    this.database.prepare(`DELETE FROM worker_reporting WHERE request_id=? AND EXISTS (
      SELECT 1 FROM worker_worktree w JOIN worker_stop_request s ON s.worker_id=w.id
      JOIN workspace_selection ws ON ws.singleton=1 AND ws.workspace_id=json_extract(w.payload,'$.source.workspaceId')
      WHERE w.request_id=worker_reporting.request_id AND w.id=? AND w.revision=?
        AND json_extract(w.payload,'$.dispatch')='queued'
        AND json_extract(w.payload,'$.native.taskId')=? AND json_extract(w.payload,'$.native.runId')=?
        AND json_extract(w.payload,'$.native.status')='blocked' AND json_extract(w.payload,'$.native.outcome')='failed'
        AND s.request_id=? AND s.run_id=? AND json_extract(s.payload,'$.scopeDigest')=?
        AND json_extract(s.payload,'$.outcome')='confirmed'
    )`).run(record.requestId, record.id, revision, stop.card, String(stop.run), stop.requestId, stop.run, stop.scopeDigest);
  }

  reviewedReporting(requestId: EventId): { runId: string; reviewDigest: string } | undefined {
    const row = this.database.prepare(`SELECT run_id AS runId, review_digest AS reviewDigest
      FROM worker_reviewed_reporting WHERE request_id=?`).get(requestId) as
      { runId: string; reviewDigest: string } | undefined;
    return row && { runId: row.runId, reviewDigest: row.reviewDigest };
  }

  releaseReviewedReporting(current: ReturnType<typeof decode>, profileIdentity: string, runId: string, reviewDigest: string): boolean {
    const { record, revision } = current;
    const card = record.native?.taskId;
    if (!profileIdentity || !runId || !card || record.native?.runId !== runId || !/^[a-f0-9]{64}$/.test(reviewDigest)) return false;
    this.database.exec("SAVEPOINT reviewed_reporting_release");
    try {
      const inserted = this.database.prepare(`INSERT INTO worker_reviewed_reporting(request_id,run_id,review_digest)
        SELECT w.request_id,?,? FROM worker_worktree w JOIN worker_reporting r ON r.request_id=w.request_id
        JOIN workspace_selection ws ON ws.singleton=1 AND ws.workspace_id=json_extract(w.payload,'$.source.workspaceId')
        WHERE w.id=? AND w.request_id=? AND w.revision=? AND r.profile_identity=?
          AND ws.workspace_id=? AND json_extract(w.payload,'$.dispatch')='queued'
          AND json_extract(w.payload,'$.native.taskId')=? AND json_extract(w.payload,'$.native.runId')=?
          AND json_extract(w.payload,'$.native.status')='blocked' AND json_extract(w.payload,'$.native.outcome')='failed'
        ON CONFLICT DO NOTHING`).run(runId, reviewDigest, record.id, record.requestId, revision, profileIdentity,
          record.source.workspaceId, card, runId).changes === 1;
      const deleted = inserted && this.database.prepare(`DELETE FROM worker_reporting WHERE request_id=? AND profile_identity=?`)
        .run(record.requestId, profileIdentity).changes === 1;
      if (!deleted) this.database.exec("ROLLBACK TO reviewed_reporting_release");
      this.database.exec("RELEASE reviewed_reporting_release");
      return deleted;
    } catch (error) {
      this.database.exec("ROLLBACK TO reviewed_reporting_release; RELEASE reviewed_reporting_release");
      throw error;
    }
  }

  find(id: string) {
    const row = this.database.prepare("SELECT revision, payload FROM worker_worktree WHERE id = ?").get(id) as Stored | undefined;
    return row && decode(row);
  }

  preparedSession(session: SessionId, task: TaskId) {
    // Session and request are unique. Match immutable payload linkage before exposing the lookup scope.
    const row = this.database.prepare(`SELECT payload FROM worker_worktree WHERE session_id=? AND task_id=?
      AND session_id=json_extract(payload,'$.sessionId') AND task_id=json_extract(payload,'$.taskId')
      AND request_id=json_extract(payload,'$.requestId') AND id=json_extract(payload,'$.id') AND path=json_extract(payload,'$.path')`).get(session, task) as
      { payload: string } | undefined;
    if (!row) return;
    const record = JSON.parse(row.payload) as WorkerWorktreeRecord;
    return { ...workerDispatchScope(record), dispatch: record.dispatch, status: record.native?.status };
  }

  findRequest(id: EventId) {
    const row = this.database.prepare("SELECT revision, payload FROM worker_worktree WHERE request_id = ?").get(id) as Stored | undefined;
    return row && decode(row);
  }

  // Preserve the original approval digest preimage for admission and later capture checks.
  scopeDigestInput(request: unknown, enrollment: unknown, task: unknown, session: unknown, source: Source, board: string, mode: string, capacity: number) {
    return ["hermes-worktree", request, enrollment, task, session, source, board, mode, capacity];
  }

  retainCheckpoint(id: string, request: EventId, receipt: string) {
    this.database.prepare('INSERT INTO worker_checkpoint VALUES (?,?,?) ON CONFLICT DO NOTHING').run(id, request, receipt);
    return this.database.prepare('SELECT 1 FROM worker_checkpoint WHERE id=? AND request_id=? AND receipt=?').get(id, request, receipt) !== undefined;
  }

  checkpoint(id: string, request: EventId) {
    const row = this.database.prepare("SELECT receipt FROM worker_checkpoint WHERE id=? AND request_id=? AND length(receipt)<=8192")
      .get(id, request);
    return typeof row?.receipt === "string" ? row.receipt : undefined;
  }

  transitions(workspace: string, request: string) {
    const rows = this.database.prepare(`SELECT sequence,at,observation FROM worker_transitions
      WHERE workspace=? AND request=? ORDER BY sequence DESC LIMIT 101`).all(workspace, request);
    return { truncated: rows.length > 100, transitions: rows.slice(0, 100).reverse().map(row =>
      ({ sequence: Number(row.sequence), at: String(row.at), ...JSON.parse(String(row.observation)) })) };
  }

  verificationHistory(workerId: string): ManagedWorkerResult[] {
    return this.database.prepare(`SELECT payload FROM worker_verification_history WHERE worker_id=?
      ORDER BY rowid DESC LIMIT 20`).all(workerId).map(({ payload }) => JSON.parse(String(payload)) as ManagedWorkerResult);
  }

  archiveRequest(requestId: EventId): WorkerArchiveRequest | undefined {
    const row = this.database.prepare("SELECT payload FROM worker_archive_request WHERE request_id=?").get(requestId);
    if (row) return JSON.parse(String(row.payload)) as WorkerArchiveRequest;
  }

  latestArchive(workerId: string, run: number): WorkerArchiveRequest | undefined {
    const row = this.database.prepare(`SELECT payload FROM worker_archive_request
      WHERE worker_id=? AND run_id=? ORDER BY rowid DESC LIMIT 1`).get(workerId, run);
    if (row) return JSON.parse(String(row.payload)) as WorkerArchiveRequest;
  }

  reviewedArchiveHistory(workspaceId: WorkspaceId): WorkerArchiveRequest[] {
    return this.database.prepare(`SELECT payload FROM worker_archive_request a WHERE
      json_extract(payload,'$.workspaceId')=? AND rowid = (SELECT max(rowid) FROM worker_archive_request
        WHERE worker_id=a.worker_id AND run_id=a.run_id)
      ORDER BY rowid DESC LIMIT 50`).all(workspaceId).map(({ payload }) => JSON.parse(String(payload)) as WorkerArchiveRequest);
  }

  reserveArchive(request: WorkerArchiveRequest): boolean {
    return this.database.prepare(`INSERT INTO worker_archive_request VALUES(?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(request.requestId, request.workerId, request.run, JSON.stringify(request)).changes === 1;
  }

  stopRequest(requestId: EventId): WorkerStopRequest | undefined {
    const row = this.database.prepare("SELECT payload FROM worker_stop_request WHERE request_id=?").get(requestId);
    if (row) return JSON.parse(String(row.payload)) as WorkerStopRequest;
  }

  latestStop(workerId: string, run: number): WorkerStopRequest | undefined {
    const row = this.database.prepare(`SELECT payload FROM worker_stop_request
      WHERE worker_id=? AND run_id=? ORDER BY rowid DESC LIMIT 1`).get(workerId, run);
    if (row) return JSON.parse(String(row.payload)) as WorkerStopRequest;
  }

  reserveStop(request: WorkerStopRequest): boolean {
    return this.database.prepare("INSERT INTO worker_stop_request VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
      .run(request.requestId, request.workerId, request.run, JSON.stringify(request)).changes === 1;
  }

  settleStop(request: WorkerStopRequest, outcome: NonNullable<WorkerStopRequest["outcome"]>) {
    this.database.prepare(`UPDATE worker_stop_request SET payload=json_set(payload, '$.outcome', ?)
      WHERE request_id=? AND json_extract(payload,'$.scopeDigest')=? AND json_extract(payload,'$.outcome') IS NULL`)
      .run(outcome, request.requestId, request.scopeDigest);
  }

  messageRequest(requestId: EventId): WorkerMessageRequest | undefined {
    const row = this.database.prepare("SELECT payload FROM worker_message_request WHERE request_id=?").get(requestId);
    if (row) return JSON.parse(String(row.payload)) as WorkerMessageRequest;
  }

  latestQuestionReply(questionId: EventId): WorkerMessageRequest | undefined {
    const row = this.database.prepare("SELECT payload FROM worker_message_request WHERE json_extract(payload,'$.questionId')=? ORDER BY rowid DESC LIMIT 1")
      .get(questionId);
    if (row) return JSON.parse(String(row.payload)) as WorkerMessageRequest;
  }

  reserveMessage(request: WorkerMessageRequest): boolean {
    return this.database.prepare("INSERT INTO worker_message_request VALUES(?,?,?) ON CONFLICT DO NOTHING")
      .run(request.requestId, request.workerId, JSON.stringify(request)).changes === 1;
  }

  list() {
    return (this.database.prepare("SELECT revision, payload FROM worker_worktree ORDER BY rowid").all() as Stored[]).map(decode);
  }

  workload(record: WorkerWorktreeRecord, observed?: WorkloadObservation): "active" | "history" {
    const { native, result } = record;
    if (record.dispatch !== "settled" || native?.outcome !== "completed" || !native.runId ||
        (native.status !== "done" && native.status !== "archived")) return "active";
    if (record.retention === "removed" && native.status === "archived") return "history";
    return record.retention !== "unverified" && result?.status === "complete" && result.runId === native.runId &&
      observed?.workerSettled && observed.outcome === "completed" &&
      (observed.status === "done" || observed.status === "archived") &&
      observed.taskId === native.taskId && observed.runId === native.runId ? "history" : "active";
  }

  advance(current: ReturnType<typeof decode>, change: Transition) {
    const next = { ...current.record, ...change };
    const updated = this.database.prepare(`
      UPDATE worker_worktree SET revision = revision + 1, payload = ? WHERE id = ? AND revision = ?
        AND (? = 0 OR NOT EXISTS (SELECT 1 FROM worker_application_lease
          WHERE worker_id = worker_worktree.id AND status IN ('active', 'releasing')))
    `).run(JSON.stringify(next), next.id, current.revision, change.retention === "removing" ? 1 : 0).changes === 1;
    return updated ? { record: next, revision: current.revision + 1 } : undefined;
  }
}
