import type { DatabaseSync } from "node:sqlite";
import type { EventId, SessionId, TaskId, WorkspaceId } from "@praxis/contracts";
import { initializeWorkerApplications, WorkerApplications, type WorkerApplicationReceipt } from "./worker-applications.js";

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
  status: "verifying" | "complete" | "review_required" | "interrupted";
  detail: string;
  ownerPid: number;
  summary?: string;
  changedPaths?: string[];
  sourceIdentity?: string;
  application?: WorkerApplicationReceipt;
};

export type WorkerWorktreeRecord = {
  schemaVersion: 1; id: string; requestId: EventId; taskId: TaskId; sessionId: SessionId;
  source: Source; scopeDigest: string; board: string; assignee: string;
  path: string; branch: string; ownerPid: number;
  preparation: Preparation; dispatch: Dispatch; retention: Retention;
  staged?: { rootAnchor: string; gitAnchor: string };
  projectReadiness?: ProjectReadiness;
  preparedBrief?: string;
  result?: ManagedWorkerResult;
  native?: { taskId: string; status: string; runId?: string; outcome?: "completed" | "failed" | "unknown" };
};
type Transition = Partial<Pick<WorkerWorktreeRecord,
  "preparation" | "dispatch" | "retention" | "staged" | "projectReadiness" | "preparedBrief" | "result" | "native" | "ownerPid">>;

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
    ) STRICT
  `);
  initializeWorkerApplications(database);
}

type Stored = { payload: string; revision: number };
function decode(row: Stored) {
  return { record: JSON.parse(row.payload) as WorkerWorktreeRecord, revision: row.revision };
}

export class WorkerWorktrees {
  readonly applications: WorkerApplications;
  constructor(private readonly database: DatabaseSync) {
    this.applications = new WorkerApplications(database);
  }

  reserve(entry: WorkerWorktreeRecord) {
    return this.database.prepare(`
      INSERT INTO worker_worktree (id, request_id, task_id, session_id, path, payload) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(entry.id, entry.requestId, entry.taskId, entry.sessionId, entry.path, JSON.stringify(entry)).changes === 1;
  }

  find(id: string) {
    const row = this.database.prepare("SELECT revision, payload FROM worker_worktree WHERE id = ?").get(id) as Stored | undefined;
    return row && decode(row);
  }

  findRequest(id: EventId) {
    const row = this.database.prepare("SELECT revision, payload FROM worker_worktree WHERE request_id = ?").get(id) as Stored | undefined;
    return row && decode(row);
  }

  list() {
    return (this.database.prepare("SELECT revision, payload FROM worker_worktree ORDER BY rowid").all() as Stored[]).map(decode);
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
