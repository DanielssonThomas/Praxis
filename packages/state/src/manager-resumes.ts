import type { DatabaseSync } from "node:sqlite";
import type { EventId, SessionId, TaskId, WorkspaceId } from "@praxis/contracts";

type ResumeScope = {
  board: string; card: string; prior: number; title: string; body: string;
  receiver: string; checkout: string; checkoutIdentity: string; reason: string; guidance: string;
  blockKind?: "needs_input" | "transient";
  maxRetries?: 1 | null;
  priorClaim?: string; questionId?: EventId; replyId?: EventId; answer?: string; checkpoint?: string;
  blockLoop?: true; checkpointRun?: number; blockRecurrences?: number;
};

export type ManagerResume = {
  requestId: EventId; originalRequestId: EventId; workerId: string; workspaceId: WorkspaceId;
  taskId: TaskId; sessionId: SessionId;
  jira?: { site: string; cloudId: string; issueId: string; project: string };
  scopeDigest: string;
  recoverySource: string;
  questionText?: string;
  localBlockingAnswer?: true;
  reviewerGuidance?: string;
  recoveryBinding?: string;
  recoveryBoard?: { device: string; file: string };
  admission: { operation: string; digest: string; scope: ResumeScope };
};

type Phase = "requested" | "admitted" | "released" | "refused";
type Row = { payload: string; phase: Phase };
const decode = ({ payload, phase }: Row) => ({ record: JSON.parse(payload) as ManagerResume, phase });

export function initializeManagerResumes(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS manager_worktree_resume (
      request_id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL,
      prior INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('requested','admitted','released','refused')),
      payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS manager_worktree_resume_worker
      ON manager_worktree_resume(worker_id, prior);
    CREATE UNIQUE INDEX IF NOT EXISTS manager_worktree_resume_claim
      ON manager_worktree_resume(worker_id, prior) WHERE phase IN ('admitted','released');
  `);
}

export class ManagerResumes {
  constructor(private readonly database: DatabaseSync) {}

  request(id: EventId) {
    const row = this.database.prepare("SELECT payload,phase FROM manager_worktree_resume WHERE request_id=?").get(id) as Row | undefined;
    return row && decode(row);
  }

  latest(workerId: string, prior: number) {
    const row = this.database.prepare(`SELECT payload,phase FROM manager_worktree_resume
      WHERE worker_id=? AND prior=? ORDER BY rowid DESC LIMIT 1`).get(workerId, prior) as Row | undefined;
    return row && decode(row);
  }

  record(record: ManagerResume) {
    return this.database.prepare(`INSERT INTO manager_worktree_resume(request_id,worker_id,prior,phase,payload)
      VALUES(?,?,?,'requested',?) ON CONFLICT DO NOTHING`)
      .run(record.requestId, record.workerId, record.admission.scope.prior, JSON.stringify(record)).changes === 1;
  }

  admit(requestId: EventId, scopeDigest: string) {
    return this.database.prepare(`UPDATE OR IGNORE manager_worktree_resume AS target SET phase='admitted'
      WHERE request_id=? AND phase='requested' AND json_extract(payload,'$.scopeDigest')=?
      AND NOT EXISTS(SELECT 1 FROM manager_worktree_resume AS existing
        WHERE existing.worker_id=target.worker_id AND existing.phase='admitted')`).run(requestId, scopeDigest).changes === 1;
  }

  settle(requestId: EventId, phase: "released" | "refused") {
    this.database.prepare("UPDATE manager_worktree_resume SET phase=? WHERE request_id=? AND phase='admitted'")
      .run(phase, requestId);
  }
}
