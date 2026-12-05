import type { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";

export type WorkerNpmEntry = {
  path: string;
  kind: "directory" | "file" | "link";
  identity: string;
  logicalBytes?: number;
  allocatedBytes?: number;
};

export type WorkerNpmInventory = {
  version: 1;
  rootIdentity: string;
  logicalBytes: number;
  allocatedBytes?: number;
  entries: WorkerNpmEntry[];
};

type NpmCleanupOutcome = {
  volume: string;
  removedLogicalBytes: number;
  removedAllocatedBytes?: number;
  beforeFreeBytes?: number;
  afterFreeBytes?: number;
};

const removingWorker = `EXISTS (SELECT 1 FROM worker_worktree w WHERE w.id=worker_npm_install.worker_id AND w.revision=?
  AND json_extract(w.payload,'$.retention')='removing' AND json_extract(w.payload,'$.dispatch')='settled'
  AND json_extract(w.payload,'$.preparation')='ready'
  AND json_extract(w.payload,'$.native.status')='archived' AND json_extract(w.payload,'$.native.outcome')='completed'
  AND json_extract(w.payload,'$.native.runId')=? AND json_extract(w.payload,'$.result.runId')=?
  AND json_extract(w.payload,'$.result.status')='complete'
  AND json_extract(w.payload,'$.staged.rootAnchor')=worker_npm_install.root_anchor
  AND json_extract(w.payload,'$.staged.gitAnchor')=worker_npm_install.git_anchor
  AND NOT EXISTS (SELECT 1 FROM worker_application_lease a WHERE a.worker_id=w.id AND a.status IN ('active','releasing')))`;

export const workerNpmInventoryLimit = 12 * 1_024 ** 2;

export function initializeWorkerNpmInstalls(database: DatabaseSync) {
  database.exec(`CREATE TABLE IF NOT EXISTS worker_npm_install (
    worker_id TEXT PRIMARY KEY REFERENCES worker_worktree(id),
    root_anchor TEXT NOT NULL, git_anchor TEXT NOT NULL,
    inventory BLOB NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('ready', 'deleting', 'removed')),
    run_id TEXT, outcome TEXT
  ) STRICT`);
}

export class WorkerNpmInstalls {
  constructor(private readonly database: DatabaseSync) {}

  record(workerId: string, revision: number, inventory: WorkerNpmInventory): boolean {
    const input = JSON.stringify(inventory);
    if (Buffer.byteLength(input) > workerNpmInventoryLimit) return false;
    const receipt = gzipSync(input);
    return this.database.prepare(`INSERT INTO worker_npm_install(worker_id, root_anchor, git_anchor, inventory, phase)
      SELECT id, json_extract(payload,'$.staged.rootAnchor'), json_extract(payload,'$.staged.gitAnchor'), ?, 'ready'
      FROM worker_worktree WHERE id=? AND revision=?
        AND json_extract(payload,'$.preparation')='preparing' AND json_extract(payload,'$.dispatch')='unsubmitted'
        AND json_type(payload,'$.staged.rootAnchor')='text' AND json_type(payload,'$.staged.gitAnchor')='text'
      ON CONFLICT DO NOTHING`).run(receipt, workerId, revision).changes === 1;
  }

  read(workerId: string) {
    const row = this.database.prepare(`SELECT root_anchor AS rootAnchor, git_anchor AS gitAnchor, run_id AS runId,
      inventory, phase FROM worker_npm_install WHERE worker_id=? AND phase <> 'removed'`).get(workerId) as {
      rootAnchor: string; gitAnchor: string; inventory: Uint8Array; phase: "ready" | "deleting"; runId: string | null;
    } | undefined;
    if (!row) return;
    return { rootAnchor: row.rootAnchor, gitAnchor: row.gitAnchor, phase: row.phase, runId: row.runId,
      inventory: JSON.parse(gunzipSync(row.inventory, { maxOutputLength: workerNpmInventoryLimit }).toString("utf8")) as WorkerNpmInventory };
  }

  claim(workerId: string, revision: number, runId: string): boolean {
    return this.database.prepare(`UPDATE worker_npm_install SET phase='deleting', run_id=? WHERE worker_id=?
      AND (phase='ready' OR (phase='deleting' AND run_id=?)) AND ${removingWorker}`)
      .run(runId, workerId, runId, revision, runId, runId).changes === 1;
  }

  finish(workerId: string, revision: number, runId: string, outcome: NpmCleanupOutcome): boolean {
    return this.database.prepare(`UPDATE worker_npm_install SET phase='removed', inventory=X'', outcome=? WHERE worker_id=?
      AND phase='deleting' AND run_id=? AND ${removingWorker}`)
      .run(JSON.stringify(outcome), workerId, runId, revision, runId, runId).changes === 1;
  }
}
