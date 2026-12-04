import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export type WorkerApplicationReceipt = {
  stage: "pre_assignment" | "post_work";
  status: "waiting_capacity" | "starting" | "verifying" | "passed" | "failed" | "unavailable" | "interrupted";
  detail: string;
  sourceIdentity?: string;
  inputDigest?: string;
  artifactDirectory?: string;
  verifiedPreview?: { anchor: string; sha256: string };
  endpoint?: string;
  cleanup?: "closed" | "unverified";
  durationMs?: number;
};

type Reservation = { id: string; workerId: string; revision: number; sourceIdentity: string; inputDigest: string };
type Closure = { path: string; nonce: string; anchor: string };
type Lease = { id: string; ownerPid: number; helperPid: number | null; status: "active" | "releasing" | "closed" | "interrupted";
  closurePath: string | null; closureNonce: string | null; closureAnchor: string | null };
const leaseFields = `id, owner_pid AS ownerPid, helper_pid AS helperPid, status,
  closure_path AS closurePath, closure_nonce AS closureNonce, closure_anchor AS closureAnchor`;

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function provedClosed(entry: Lease) {
  if (entry.helperPid === null) return true;
  const { closurePath, closureNonce, closureAnchor } = entry;
  if (!closurePath || !isAbsolute(closurePath) || !closureNonce || !closureAnchor) return false;
  try {
    const directory = dirname(closurePath);
    const info = lstatSync(directory, { bigint: true });
    if (!info.isDirectory() || realpathSync(directory) !== directory ||
      createHash("sha256").update([info.dev, info.ino, info.birthtimeNs].join("/")).digest("hex") !== closureAnchor) return false;
    const file = lstatSync(closurePath);
    if (!file.isFile() || file.size > 256 || realpathSync(closurePath) !== closurePath) return false;
    const result = JSON.parse(readFileSync(closurePath, "utf8"));
    return result.pid === entry.helperPid && result.nonce === closureNonce;
  } catch { return false; }
}

export function initializeWorkerApplications(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS worker_application_lease (
      id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL REFERENCES worker_worktree(id),
      owner_pid INTEGER NOT NULL,
      helper_pid INTEGER,
      closure_path TEXT,
      closure_nonce TEXT,
      closure_anchor TEXT,
      port INTEGER,
      source_identity TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      status TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS worker_application_active ON worker_application_lease(worker_id)
      WHERE status IN ('active', 'releasing');
    CREATE UNIQUE INDEX IF NOT EXISTS worker_application_port ON worker_application_lease(port)
      WHERE status IN ('active', 'releasing') AND port IS NOT NULL;
  `);
}

export class WorkerApplications {
  constructor(private readonly database: DatabaseSync) {}

  private recover() {
    const entries = this.database.prepare(`SELECT ${leaseFields} FROM worker_application_lease
      WHERE status IN ('active', 'releasing')`).all() as Lease[];
    for (const entry of entries) {
      if ((entry.status === "active" && alive(entry.ownerPid)) || !provedClosed(entry)) continue;
      this.database.prepare(`UPDATE worker_application_lease SET status='interrupted'
        WHERE id=? AND owner_pid=? AND helper_pid IS ? AND status=?`).run(entry.id, entry.ownerPid, entry.helperPid, entry.status);
    }
  }

  reserve(request: Reservation, limit: number) {
    this.recover();
    return this.database.prepare(`
      INSERT INTO worker_application_lease (id,worker_id,owner_pid,source_identity,input_digest,status)
      SELECT ?,?,?,?,?, 'active' WHERE
        EXISTS (SELECT 1 FROM worker_worktree WHERE id=? AND revision=?
          AND json_extract(payload, '$.staged') IS NOT NULL
          AND json_extract(payload, '$.retention') NOT IN ('removed', 'removing'))
        AND (SELECT count(*) FROM worker_application_lease WHERE status IN ('active', 'releasing')) < ?
      ON CONFLICT DO NOTHING
    `).run(request.id, request.workerId, process.pid, request.sourceIdentity, request.inputDigest,
      request.workerId, request.revision, limit).changes === 1;
  }

  bind(id: string, pid: number, closure: Closure) {
    // The helper receives no launch request until its identity is durably recorded.
    return this.database.prepare(`UPDATE worker_application_lease SET helper_pid=?, closure_path=?, closure_nonce=?, closure_anchor=?
      WHERE id=? AND owner_pid=? AND helper_pid IS NULL AND status='active'`)
      .run(pid, closure.path, closure.nonce, closure.anchor, id, process.pid).changes === 1;
  }

  claimPort(id: string, port: number) {
    return this.database.prepare(`UPDATE worker_application_lease SET port=?
      WHERE id=? AND owner_pid=? AND port IS NULL AND status='active' AND NOT EXISTS
        (SELECT 1 FROM worker_application_lease WHERE port=? AND status IN ('active', 'releasing'))`)
      .run(port, id, process.pid, port).changes === 1;
  }

  owns(id: string, workerId: string, pid: number) {
    return Boolean(this.database.prepare(`SELECT 1 FROM worker_application_lease
      WHERE id=? AND worker_id=? AND owner_pid=? AND helper_pid=? AND status='active'`)
      .get(id, workerId, process.pid, pid));
  }

  private lease(id: string) {
    return this.database.prepare(`SELECT ${leaseFields} FROM worker_application_lease WHERE id=? AND owner_pid=?`)
      .get(id, process.pid) as Lease | undefined;
  }

  closureConfirmed(id: string, acknowledged: boolean) {
    const entry = this.lease(id);
    return entry ? entry.helperPid === null ? acknowledged : provedClosed(entry) : false;
  }

  settle(id: string, acknowledged: boolean) {
    const entry = this.lease(id);
    if (!entry) return false;
    // A registered guardian can independently prove closure after its reply was lost.
    const closed = entry.helperPid === null ? acknowledged : provedClosed(entry);
    this.database.prepare(`UPDATE worker_application_lease SET status=?
      WHERE id=? AND owner_pid=? AND helper_pid IS ? AND status IN ('active','releasing','interrupted')`)
      .run(closed ? "closed" : "releasing", id, process.pid, entry.helperPid);
    return closed;
  }

  preventsCleanup(workerId: string) {
    this.recover();
    return Boolean(this.database.prepare(`SELECT 1 FROM worker_application_lease
      WHERE worker_id=? AND status IN ('active', 'releasing')`).get(workerId));
  }
}
