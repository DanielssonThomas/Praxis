import type { DatabaseSync } from "node:sqlite";
import type { EventId, SessionId, TaskId, WorkspaceId, principalIdSchema } from "@praxis/contracts";
import { initializeWorkerApplications, WorkerApplications, type WorkerApplicationReceipt } from "./worker-applications.js";
import { initializeWorkerNpmInstalls, WorkerNpmInstalls } from "./worker-npm-installs.js";

type Source = {
  workspaceId: WorkspaceId; repositoryId: string; checkoutId: string;
  path: string; repositoryAnchor: string; checkoutAnchor: string; checkoutRootAnchor: string;
  workspaceRoot: string; worktreeRoot: string; worktreeRootAnchor: string; base: string; revision: string;
};
type Preparation = "preparing" | "ready" | "interrupted";
type Dispatch = "unsubmitted" | "submitting" | "queued" | "uncertain" | "settled";
type Retention = "active" | "review" | "unpublished" | "modified" | "unverified" | "removing" | "removed";

export type ProjectPreparationPhase = {
  id: "downloads" | "install" | "lifecycle" | "browser" | "verification";
  status: "running" | "completed" | "unavailable" | "failed" | "skipped" | "waiting";
  detail: string;
  durationMs?: number;
};

export type ProjectReadiness = {
  mode: "on_demand" | "compatible_downloads" | "evaluate_migration";
  status: "deferred" | "preparing" | "prepared" | "unavailable" | "failed" | "interrupted";
  detail: string;
  manager?: "npm" | "pnpm";
  managerVersion?: string;
  cache?: "cold" | "warm";
  application?: WorkerApplicationReceipt;
  phases: ProjectPreparationPhase[];
};

export type ManagedWorkerResult = {
  runId: string;
  attempt?: number;
  status: "verifying" | "complete" | "review_required" | "interrupted";
  detail: string;
  ownerPid: number;
  summary?: string;
  changedPaths?: string[];
  sourceIdentity?: string;
  application?: WorkerApplicationReceipt;
};

export type WorkerCardAdoption = {
  operation: string; digest: string; approval: string; card: string; intakeKey: string; branch: string; checkoutIdentity: string;
};

export type WorkerArchiveRequest = {
  requestId: EventId; workspaceId: WorkspaceId; workerId: string; card: string; run: number;
  board: string; boardIdentity: string; sourceIdentity: string; scopeDigest: string;
  admission: { operation: string; digest: string; scope: { approval: string; board: string; card: string; run: number } };
};

export type WorkerReviewManager = { principalId: ReturnType<typeof principalIdSchema.parse>; grantDigest: string };

export type WorkerStopRequest = {
  requestId: EventId; workspaceId: WorkspaceId; workerId: string; card: string; run: number;
  board: string; boardIdentity: string; scopeDigest: string;
  manager?: WorkerReviewManager;
  admission: { operation: string; digest: string; scope: {
    approval: string; board: string; card: string; claim: string; epoch: number; generation: number; identity: string; run: number;
  } };
  outcome?: "confirmed" | "superseded";
};

export type WorkerMessageRequest = {
  requestId: EventId; workspaceId: WorkspaceId; workerId: string; card: string; run: number;
  board: string; boardIdentity: string; scopeDigest: string;
  manager?: WorkerReviewManager;
  questionId?: EventId;
  admission: { operation: string; digest: string; scope: {
    approval: string; author: string; board: string; card: string; claim: string; run: number; text: string;
  } };
};

export type WorkerWorktreeRecord = {
  schemaVersion: 1; id: string; requestId: EventId; taskId: TaskId; sessionId: SessionId;
  source: Source; scopeDigest: string; board: string; assignee: string;
  path: string; branch: string; ownerPid: number;
  preparation: Preparation; dispatch: Dispatch; retention: Retention;
  staged?: { rootAnchor: string; gitAnchor: string; ownerIdentity?: string };
  projectReadiness?: ProjectReadiness;
  preparedBrief?: string;
  adoption?: WorkerCardAdoption;
  result?: ManagedWorkerResult;
  mergedRelease?: {
    id: string; confirmedAt: string; archiveRequestId: EventId; sourceIdentity: string;
    workerHead: string; mergeCommit: string; destinationRef: string;
  };
  resumeReview?: { role: string; runId: string; reason: string; unavailable?: string; blockingQuestion?: { id: EventId; text: string } };
  native?: { taskId: string; status: string; runId?: string; outcome?: "completed" | "failed" | "unknown" };
};
type Transition = Partial<Pick<WorkerWorktreeRecord,
  "preparation" | "dispatch" | "retention" | "staged" | "projectReadiness" | "preparedBrief" | "adoption" | "result" | "native" | "ownerPid" |
  "resumeReview" | "mergedRelease">>;

type WorkloadObservation = { taskId: string; runId?: string; status: string;
  outcome?: "completed" | "failed" | "unknown"; workerSettled: boolean };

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
  initializeWorkerApplications(database);
  initializeWorkerNpmInstalls(database);
}

type Stored = { payload: string; revision: number };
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
