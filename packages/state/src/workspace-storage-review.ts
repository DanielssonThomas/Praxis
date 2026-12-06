import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { contractVersion, operationIdSchema } from "@praxis/contracts";
import type { WorkspaceId } from "@praxis/contracts";
import type { ActivityOperations } from "./activity-operations.js";
import type { WorkerReviewManager } from "./worker-worktrees.js";
import type { WorkspaceStorage } from "./workspace-storage.js";

type ReceiptId = ReturnType<typeof operationIdSchema.parse>;
type Observation = NonNullable<ReturnType<WorkspaceStorage["inspect"]>["current"]>;
type ReviewState = "pending" | "observing" | "denied" | "observed" | "changed" | "interrupted";
type Review = {
  workspaceId: WorkspaceId; receiptId: ReceiptId; manager: WorkerReviewManager;
  binding: string; basis: string; digest: string; requestedAt: string; state: ReviewState;
  observer?: { pid: number; lease: string };
  observation?: Pick<Observation, "scanId" | "status" | "measuredTargets" | "totalTargets">;
};
type Key = Pick<Review, "workspaceId" | "receiptId">;
type Submission = Key & { manager: WorkerReviewManager };
type Decision = Key & { digest: string; choice: "approve" | "deny" };
type Fence = (manager: WorkerReviewManager) => boolean;

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function initializeWorkspaceStorageReviews(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workspace_storage_review (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace_registry(id), payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workspace_storage_review_scope ON workspace_storage_review(workspace_id);
  `);
}

function project({ workspaceId, receiptId, manager, digest, requestedAt, state, observation }: Review) {
  return { workspaceId, receiptId, requestedBy: manager.principalId, digest, requestedAt, state, ...(observation && { observation }) };
}
export type StorageReviewReceipt = ReturnType<typeof project>;

export class WorkspaceStorageReviews {
  private readonly lease = randomUUID();

  constructor(private readonly database: DatabaseSync, private readonly transaction: <T>(write: () => T) => T,
    private readonly storage: WorkspaceStorage, private readonly activity: ActivityOperations,
    private readonly selected: (workspaceId: WorkspaceId) => boolean) {}

  private lookup({ workspaceId, receiptId }: Key): Review | undefined {
    const row = this.database.prepare("SELECT payload FROM workspace_storage_review WHERE workspace_id=? AND id=?").get(workspaceId, receiptId);
    return row && JSON.parse(String(row.payload)) as Review;
  }

  read(workspaceId: WorkspaceId, receiptId: ReceiptId) {
    if (!this.selected(workspaceId)) return;
    const review = this.lookup({ workspaceId, receiptId });
    if (review) return project(review);
  }

  recent(workspaceId: WorkspaceId) {
    if (!this.selected(workspaceId)) return [];
    return this.database.prepare("SELECT payload FROM workspace_storage_review WHERE workspace_id=? ORDER BY rowid DESC LIMIT 20")
      .all(workspaceId).map(row => project(JSON.parse(String(row.payload)) as Review));
  }

  private current(workspaceId: WorkspaceId) {
    const { binding } = this.storage.scope(workspaceId);
    const observation = this.storage.next(workspaceId, binding);
    return { binding, basis: hash([observation?.id, observation?.cursor, observation?.measurement?.revision]) };
  }

  submit(input: Submission, verified: Fence) {
    return this.transaction(() => {
      if (!this.selected(input.workspaceId) || !verified(input.manager)) return;
      const previous = this.lookup(input);
      if (previous) return hash(previous.manager) === hash(input.manager) ? project(previous) : undefined;
      const { binding, basis } = this.current(input.workspaceId);
      const open = this.database.prepare(`SELECT 1 FROM workspace_storage_review WHERE workspace_id=? AND
        json_extract(payload,'$.state') IN ('pending','observing') LIMIT 1`).get(input.workspaceId);
      if (open) return;
      const digest = hash([input, binding, basis]);
      const review: Review = { ...input, binding, basis, digest, requestedAt: new Date().toISOString(), state: "pending" };
      this.database.prepare("INSERT INTO workspace_storage_review VALUES (?,?,?)").run(input.receiptId, input.workspaceId, JSON.stringify(review));
      this.activity.appendInTransaction({ schemaVersion: contractVersion, workspaceId: input.workspaceId, operationId: input.receiptId,
        attempt: 1, stage: "approval", kind: "start", occurredAt: review.requestedAt,
        changedState: "queued", impact: "informational", nextAction: "approve" });
      return project(review);
    });
  }

  pendingManager(input: Decision) {
    if (!this.selected(input.workspaceId) || input.choice !== "approve") return;
    const review = this.lookup(input);
    if (review?.state === "pending" && review.digest === input.digest) return review.manager;
  }

  decide(input: Decision, currentManager: Fence) {
    return this.transaction(() => {
      if (!this.selected(input.workspaceId)) return;
      const review = this.lookup(input);
      if (!review || review.state !== "pending" || review.digest !== input.digest) return;
      if (input.choice === "deny") return this.advance(review, "denied");
      try {
        const current = this.current(input.workspaceId);
        if (current.binding === review.binding && current.basis === review.basis && currentManager(review.manager)) {
          return this.advance(review, "observing");
        }
      } catch { /* An unverifiable observation needs another review. */ }
      return this.advance(review, "changed");
    });
  }

  stillApproved(workspaceId: WorkspaceId, receiptId: ReceiptId, currentManager: Fence, checkBasis = false) {
    if (!this.selected(workspaceId)) return false;
    const review = this.lookup({ workspaceId, receiptId });
    if (review?.state !== "observing" || review.observer?.lease !== this.lease || !currentManager(review.manager)) return false;
    try {
      const current = this.current(workspaceId);
      return current.binding === review.binding && (!checkBasis || current.basis === review.basis);
    } catch { return false; }
  }

  complete(workspaceId: WorkspaceId, receiptId: ReceiptId, result: Observation) {
    return this.transaction(() => {
      const review = this.lookup({ workspaceId, receiptId });
      if (review?.state !== "observing" || review.observer?.lease !== this.lease) return;
      const { scanId, status, measuredTargets, totalTargets } = result;
      return this.advance(review, "observed", { scanId, status, measuredTargets, totalTargets });
    });
  }

  interrupt(workspaceId: WorkspaceId, receiptId: ReceiptId, changedScope = false) {
    return this.transaction(() => {
      const review = this.lookup({ workspaceId, receiptId });
      if (review?.state === "observing" && review.observer?.lease === this.lease) {
        return this.advance(review, changedScope ? "changed" : "interrupted");
      }
    });
  }

  recoverInterrupted(workspaceId: WorkspaceId) {
    if (!this.selected(workspaceId)) return;
    this.transaction(() => {
      const row = this.database.prepare(`SELECT payload FROM workspace_storage_review
        WHERE workspace_id=? AND json_extract(payload,'$.state')='observing'`).get(workspaceId);
      if (!row) return;
      const review = JSON.parse(String(row.payload)) as Review;
      if (!review.observer || !Number.isSafeInteger(review.observer.pid) || review.observer.pid < 1) return;
      try { process.kill(review.observer.pid, 0); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") this.advance(review, "interrupted");
      }
    });
  }

  private advance(review: Review, state: Exclude<ReviewState, "pending">, observation?: Review["observation"]) {
    const next = { ...review, state, ...(observation && { observation }),
      observer: state === "observing" ? { pid: process.pid, lease: this.lease } : undefined };
    const { workspaceId, receiptId } = review;
    this.database.prepare("UPDATE workspace_storage_review SET payload=? WHERE workspace_id=? AND id=?")
      .run(JSON.stringify(next), workspaceId, receiptId);
    this.activity.appendInTransaction({ schemaVersion: contractVersion, workspaceId, operationId: receiptId, attempt: 1,
      occurredAt: new Date().toISOString(), stage: state === "denied" || state === "observing" ? "approval" : "verification",
      kind: state === "observed" ? "success" : state === "denied" || state === "observing" ? "decision" : "failure",
      changedState: state === "observed" ? "completed" : state === "observing" ? "running" : "unchanged",
      impact: state === "observed" ? "result_available" : "informational", nextAction: "inspect",
      ...(state === "changed" && { details: { reason: "conflict" } }),
      ...(state === "interrupted" && { details: { reason: "unavailable" } }),
    });
    return project(next);
  }
}
