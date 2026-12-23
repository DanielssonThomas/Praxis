import type { WorkerWorktreeRecord } from "./worker-worktrees.model.js";

export type WorktreeScope = { key: string; path: string; branch: string; assignee: string };

export type AdoptionReceipt = Pick<NonNullable<WorkerWorktreeRecord["adoption"]>, "operation" | "digest" | "approval" | "intakeKey">;

export type HandoffCandidate = WorktreeScope & (
  { kind: "ended-worker"; card: string; run: string; adoption?: AdoptionReceipt } | { kind: "pre-submit"; ownerPid: number }
);

export type Handoff = { board: string; intakeBoard?: string;
  onPendingWork?(): void;
  proveAndRetire(candidates: HandoffCandidate[], independentlyOwnedCards: string[] | undefined): Promise<boolean> | boolean;
};

export type WorkerRow = { id: string; request_id: string; task_id: string; session_id: string; path: string; payload: string };
