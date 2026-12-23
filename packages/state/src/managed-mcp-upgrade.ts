import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventSchema, type Event } from "@praxis/contracts";
import type { ManagedDelegation } from "./models/manager-delegations.model.js";
import type { WorkerWorktreeRecord } from "./models/worker-worktrees.model.js";
import type {
  WorktreeScope,
  HandoffCandidate,
  Handoff,
  WorkerRow,
} from "./models/managed-mcp-upgrade.model.js";

// Bound the complete proof by bytes and elapsed time. Never retire on a prefix of history.
const candidateBytes = 2 * 1024 * 1024;
const digest = /^[a-f0-9]{64}$/;
const hash = (value: string[]) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const pendingControls = `
  SELECT 1 WHERE EXISTS (
    SELECT 1 FROM session_controls
    WHERE json_extract(payload, '$.mode') = 'automated_write' OR json_type(payload, '$.pending') IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM management_work WHERE state IN ('queued', 'active')
  )`;

const pendingDecisions = `SELECT decision.id, decision.subject_id, decision.payload FROM operational_records decision
    WHERE decision.subject_id IS NOT NULL AND json_extract(decision.payload, '$.kind') = 'action.decision'
      AND json_extract(decision.payload, '$.details.transition.value.kind') IN ('approve', 'routine')
      AND NOT EXISTS (
        SELECT 1 FROM operational_records settlement
        WHERE settlement.subject_id = decision.subject_id
          AND json_extract(settlement.payload, '$.kind') = 'action.settlement'
          AND settlement.sequence > decision.sequence
          AND json_extract(settlement.payload, '$.subject.id') = decision.subject_id
          AND json_extract(settlement.payload, '$.details.actionId') = decision.subject_id
          AND json_extract(settlement.payload, '$.details.requestId') = json_extract(decision.payload, '$.details.requestId')
          AND json_extract(settlement.payload, '$.details.transition.stage') = 'settlement'
          AND json_extract(settlement.payload, '$.details.transition.value.outcome') IN ('resolved', 'invalidated')
      )
  ORDER BY decision.sequence`;

function hasTable(database: DatabaseSync, name: string) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(name));
}

function independentlyOwnedCards(database: DatabaseSync): string[] | undefined {
  // Keep old native bindings protected even if the current Worker row references a different card.
  const journals = [
    ["worker_worktree", "json_extract(payload,'$.native.taskId')"],
    ["worker_worktree", "json_extract(payload,'$.adoption.card')"],
    ["manager_delegation", "json_extract(payload,'$.heldCard.card')"],
    ["ticket_intakes", "native_id"],
    ["manager_worktree_resume", "json_extract(payload,'$.admission.scope.card')"],
    ["manager_collaboration_attempt", "json_extract(handoff,'$.nativeTaskId')"],
    ["daily_plan_native_result", "json_extract(receipt,'$.card')"],
    ["worker_archive_request", "json_extract(payload,'$.card')"],
    ["worker_stop_request", "json_extract(payload,'$.card')"],
    ["worker_message_request", "json_extract(payload,'$.card')"],
    ["completion_attempts", "card"],
  ];
  try {
    const sources = journals.filter(([table]) => hasTable(database, table))
      .map(([table, card]) => `SELECT ${card} AS card FROM ${table}`);
    const cards = database.prepare(`SELECT card FROM (${sources.join(" UNION ")}) WHERE card IS NOT NULL LIMIT 20001`).all()
      .map(row => row.card);
    if (cards.length <= 20_000 && cards.every((card): card is string => typeof card === "string" && /^t_[a-f0-9]{8,64}$/.test(card))) return cards;
  } catch { /* Missing ownership evidence leaves a shared checkout fenced. */ }
}

function readEvent(row: Record<string, unknown> | undefined): Event | undefined {
  if (typeof row?.payload !== "string") return;
  const event = eventSchema.parse(JSON.parse(row.payload));
  if (event.id === row.id && event.subject.id === row.subject_id) return event;
}

// An interruption in worktree creation leaves the original reservation without
// staging anchors. Only the approved, settled pre-submit path may present it to
// the native owner for a dead-PID and zero-matching-card check. No path is used
// here as proof of checkout ownership or authority to clean up the directory.
function interruptedReservation(worker: WorkerWorktreeRecord) {
  const cause: unknown = worker.admissionFailure;
  return worker.staged === undefined && worker.dispatch === "unsubmitted" && worker.preparation === "interrupted" &&
    worker.retention === "unverified" && worker.projectReadiness === undefined && worker.preparedBrief === undefined &&
    worker.adoption === undefined && worker.native === undefined && worker.result === undefined &&
    worker.resumeReview === undefined && worker.mergedRelease === undefined && (cause === undefined || cause === "checkout");
}

function scopedWorker(database: DatabaseSync, row: WorkerRow, { board, intakeBoard }: Handoff, preSubmit = false): WorkerWorktreeRecord | undefined {
  const worker = JSON.parse(row.payload) as WorkerWorktreeRecord;
  const { source } = worker;
  if (worker.schemaVersion !== 1 || worker.id !== `worker_${hash([row.request_id, row.session_id])}` || worker.id !== row.id ||
      worker.requestId !== row.request_id || worker.taskId !== row.task_id || worker.sessionId !== row.session_id ||
      worker.path !== row.path || worker.path !== join(source.worktreeRoot, worker.id) ||
      source.worktreeRoot !== join(source.workspaceRoot, "praxis", "worktrees") ||
      worker.branch !== `praxis/worker/${worker.id.slice(7)}` || worker.board !== board ||
      !isAbsolute(source.workspaceRoot) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(worker.assignee) ||
      !digest.test(worker.scopeDigest) || (!(worker.staged?.rootAnchor && worker.staged.gitAnchor) &&
        !(preSubmit && interruptedReservation(worker))) ||
      !["active", "review", "unpublished", "modified", "unverified"].includes(worker.retention)) return;
  if (!database.prepare(`SELECT 1 FROM workspace_checkout c JOIN workspace_registry w ON w.id=c.workspace_id
    WHERE c.workspace_id=? AND c.repository_id=? AND c.id=? AND c.path=? AND c.repository_anchor=?
    AND c.checkout_anchor=? AND c.checkout_root_anchor=? AND json_extract(w.payload,'$.id')=w.id
    AND json_extract(w.payload,'$.root')=?`).get(source.workspaceId, source.repositoryId, source.checkoutId,
      source.path, source.repositoryAnchor, source.checkoutAnchor, source.checkoutRootAnchor, source.workspaceRoot) ||
      !database.prepare(`SELECT 1 FROM operational_records WHERE id=? AND parent_id=?
        AND json_extract(payload,'$.id')=id AND json_extract(payload,'$.taskId')=parent_id`).get(worker.sessionId, worker.taskId)) return;
  const managed = database.prepare(`SELECT task_id,workspace_id,payload FROM manager_delegation WHERE request_id=?`).get(worker.requestId);
  if (!managed || managed.task_id !== worker.taskId || managed.workspace_id !== source.workspaceId) return;
  const request = JSON.parse(String(managed.payload)) as ManagedDelegation;
  if (request.requestId !== worker.requestId || request.workspaceId !== source.workspaceId || request.taskId !== worker.taskId ||
      request.sessionId !== worker.sessionId || request.repositoryId !== source.repositoryId || request.checkoutId !== source.checkoutId ||
      request.base !== source.base || request.revision !== source.revision || request.profile?.name !== worker.assignee ||
      request.dailyPlan !== undefined || request.collaboration !== undefined) return;
  if (request.heldCard || worker.adoption) {
    const adoption = worker.adoption, held = request.heldCard;
    if (!adoption || !held || worker.dispatch !== "queued" || !intakeBoard || intakeBoard !== held.board ||
        adoption.operation !== worker.id || !digest.test(adoption.digest) || adoption.approval !== worker.scopeDigest ||
        adoption.card !== held.card || adoption.card !== worker.native?.taskId || adoption.intakeKey !== held.intakeKey ||
        !/^intake_[a-f0-9-]{36}$/.test(adoption.intakeKey) || adoption.branch !== worker.branch ||
        !/^[a-f0-9]{16}:[a-f0-9]{32}$/.test(adoption.checkoutIdentity) || adoption.checkoutIdentity !== worker.staged?.ownerIdentity) return;
    const receipts = database.prepare(`SELECT id,workspace,confirmed,json_extract(payload,'$.workspaceId') AS source_workspace
      FROM ticket_intakes WHERE board=? AND native_id=? LIMIT 2`).all(intakeBoard, adoption.card);
    if (receipts.length !== 1 || receipts[0].id !== adoption.intakeKey || receipts[0].workspace !== source.workspaceId ||
        receipts[0].source_workspace !== source.workspaceId || receipts[0].confirmed !== 1) return;
  }
  return worker;
}

function candidateScope(worker: WorkerWorktreeRecord): WorktreeScope {
  return { key: worker.id, path: worker.path, branch: worker.branch, assignee: worker.assignee };
}

function preSubmitCandidate(database: DatabaseSync, row: Record<string, unknown>, handoff: Handoff): HandoffCandidate | undefined {
  const decision = readEvent(row)?.details;
  if (decision?.type !== "action_lifecycle" || decision.transition.stage !== "decision" || decision.transition.value.kind !== "approve" ||
      row.id !== `event_${hash([decision.actionId, "decision"])}`) return;
  const request = readEvent(database.prepare("SELECT id,subject_id,payload FROM operational_records WHERE id=?").get(decision.requestId));
  if (request?.details?.type !== "action_request" || request.details.action.kind !== "task.delegate" ||
      request.details.action.id !== decision.actionId || request.details.action.target.kind !== "task") return;
  const rows = database.prepare(`SELECT id,subject_id,payload FROM operational_records
    WHERE (subject_id=? OR json_extract(payload,'$.details.requestId')=?)
    AND json_extract(payload,'$.kind') IN ('action.evaluation','action.decision','action.settlement') ORDER BY sequence LIMIT 4`)
    .all(decision.actionId, decision.requestId);
  if (rows.length !== 3 || rows[1].id !== row.id) return;
  const lifecycle = rows.map(readEvent);
  const [evaluation, , settlement] = lifecycle.map(event => event?.details);
  if (lifecycle.some(event => event?.details?.type !== "action_lifecycle" || event.details.actionId !== decision.actionId ||
      event.details.requestId !== decision.requestId || event.id !== `event_${hash([decision.actionId, event.details.transition.stage])}`) ||
      evaluation?.type !== "action_lifecycle" || evaluation.transition.stage !== "evaluation" || evaluation.transition.value.mode !== "approval" ||
      evaluation.transition.value.approval.id !== decision.transition.value.approvalId ||
      evaluation.transition.value.approval.actionId !== decision.actionId ||
      evaluation.transition.value.scopeDigest !== decision.transition.value.scopeDigest ||
      settlement?.type !== "action_lifecycle" || settlement.transition.stage !== "settlement" ||
      settlement.transition.value.outcome !== "uncertain") return;
  const workerRow = database.prepare("SELECT * FROM worker_worktree WHERE request_id=?").get(decision.requestId) as WorkerRow | undefined;
  const worker = workerRow && scopedWorker(database, workerRow, handoff, true);
  if (!worker || worker.taskId !== request.details.action.target.id ||
      (evaluation.transition.value.sessionId !== undefined && evaluation.transition.value.sessionId !== worker.sessionId) ||
      worker.scopeDigest !== decision.transition.value.scopeDigest || worker.dispatch !== "unsubmitted" ||
      worker.preparation !== "interrupted" || worker.retention !== "unverified" || worker.native !== undefined ||
      worker.result !== undefined || worker.preparedBrief !== undefined || !Number.isSafeInteger(worker.ownerPid) || worker.ownerPid <= 0 ||
      database.prepare("SELECT 1 FROM worker_reporting WHERE request_id=?").get(worker.requestId)) return;
  // A durable decision cannot be claimed again by ApprovalsService. The ordinary Worker must persist
  // submitting before any native call and cannot return to unsubmitted. Native absence is still required.
  return { ...candidateScope(worker), kind: "pre-submit", ownerPid: worker.ownerPid };
}

function pendingWork(database: DatabaseSync, handoff?: Handoff): HandoffCandidate[] | undefined {
  function unfinished(): undefined {
    handoff?.onPendingWork?.();
    return undefined;
  }
  if (database.prepare(pendingControls).get()) return unfinished();
  const deadline = performance.now() + 6_000;
  const decisions = database.prepare(pendingDecisions).iterate();
  const workers = hasTable(database, "worker_worktree") ? database.prepare(`SELECT * FROM worker_worktree WHERE
    json_extract(payload, '$.dispatch') IN ('submitting', 'queued', 'uncertain')
    OR json_extract(payload, '$.preparation') = 'preparing' OR json_extract(payload, '$.result.status') = 'verifying'
    OR json_extract(payload, '$.retention') = 'removing'`).iterate() as Iterable<WorkerRow> : [];
  if (hasTable(database, "worker_application_lease") && database.prepare(
    "SELECT 1 FROM worker_application_lease WHERE status IN ('active','releasing') LIMIT 1").get()) return unfinished();
  if (hasTable(database, "worker_npm_install") && database.prepare(
    "SELECT 1 FROM worker_npm_install WHERE phase='deleting' LIMIT 1").get()) return unfinished();
  const eligible = handoff && digest.test(handoff.board) && hasTable(database, "worker_application_lease") &&
    hasTable(database, "worker_npm_install");
  const candidates: HandoffCandidate[] = [];
  const keys = new Set<string>();
  let bytes = 2;
  function collect(candidate: HandoffCandidate) {
    bytes += Buffer.byteLength(JSON.stringify(candidate)) + 1;
    if (bytes > candidateBytes || keys.has(candidate.key) || performance.now() > deadline) return false;
    keys.add(candidate.key);
    candidates.push(candidate);
    return true;
  }
  for (const decision of decisions) {
    if (!handoff || !eligible) return;
    const candidate = preSubmitCandidate(database, decision, handoff);
    if (!candidate || !collect(candidate)) return;
  }
  for (const row of workers) {
    if (!handoff || !eligible) return;
    const worker = scopedWorker(database, row, handoff);
    const run = worker?.native?.runId;
    if (!worker || worker.dispatch !== "queued" || worker.preparation !== "ready" || worker.result?.status === "verifying" ||
        worker.native?.outcome !== "failed" || !/^t_[a-f0-9]{8,64}$/.test(worker.native.taskId) ||
        !run || !/^[1-9][0-9]{0,15}$/.test(run) || !Number.isSafeInteger(Number(run))) return;
    const candidate: HandoffCandidate = { ...candidateScope(worker), kind: "ended-worker", card: worker.native.taskId, run };
    if (worker.adoption) {
      const { operation, digest, approval, intakeKey } = worker.adoption;
      candidate.adoption = { operation, digest, approval, intakeKey };
    }
    if (!collect(candidate)) return;
  }
  if (performance.now() <= deadline) return candidates;
}

// Exceptions remain pending in the store. Only the exact native owner can corroborate them during
// retirement, while this function excludes changes to the operations, approval and application journals.
export function fenceIdleManagedMcpOperations(path: string): (() => void) | undefined;
export function fenceIdleManagedMcpOperations(path: string, handoff: Handoff): Promise<boolean>;
export function fenceIdleManagedMcpOperations(path: string, handoff?: Handoff): (() => void) | undefined | Promise<boolean> {
  const fenced = openOperationsFence(path, handoff);
  if (handoff) return completeHandoff(fenced, handoff);
  return fenced && (() => fenced.database.close());
}

function openOperationsFence(path: string, handoff?: Handoff) {
  let database: DatabaseSync | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || !before.ino || realpathSync.native(path) !== path) return;
    // Only the startup handoff can wait for a brief journal write. Probes must remain nonblocking.
    database = new DatabaseSync(path, { timeout: handoff ? 750 : 0 });
    database.exec("BEGIN IMMEDIATE");
    if (handoff) database.exec("PRAGMA busy_timeout = 0");
    const after = lstatSync(path, { bigint: true });
    const version = database.prepare("PRAGMA user_version").get()?.user_version;
    if (after.dev !== before.dev || after.ino !== before.ino || version !== 1) return;
    const candidates = pendingWork(database, handoff);
    if (!candidates) return;
    const fenced = { database, candidates };
    database = undefined;
    return fenced;
  } catch { /* Missing, unsupported or busy stores cannot prove idle authority. */ }
  finally { database?.close(); }
}

async function completeHandoff(fenced: ReturnType<typeof openOperationsFence>, handoff: Handoff) {
  if (!fenced) return false;
  try {
    const cards = fenced.candidates.length ? independentlyOwnedCards(fenced.database) : undefined;
    return await handoff.proveAndRetire(fenced.candidates, cards) === true;
  }
  finally { fenced.database.close(); }
}
