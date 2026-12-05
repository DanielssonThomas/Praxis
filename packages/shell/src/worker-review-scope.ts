import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { TaskDelegation } from "@praxis/approvals";
import type { HermesKanban } from "@praxis/kanban";
import type { OperationalStore, WorkerStopRequest } from "@praxis/state";
import { taskActionRequest } from "./task-approval.js";

type Request = Parameters<TaskDelegation["preview"]>[0];
type Scope = Pick<WorkerStopRequest, "workspaceId" | "workerId" | "board" | "card">;
export const workerReviewDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function workerReviewBoardIdentity(path: string) {
  try {
    const file = lstatSync(path, { bigint: true });
    if (file.isFile() && file.nlink === 1n) return workerReviewDigest([file.dev, file.ino, file.birthtimeNs].map(String));
  } catch { /* Missing or replaced board cannot match the reviewed identity. */ }
}

export function selectedWorkerReview<T extends Scope>(store: OperationalStore, board: HermesKanban,
  request: Request, actor: Request["actorId"], action: "task.stop" | "task.message", saved?: T) {
  if (!saved || request.actorId !== actor || request.action.kind !== action || request.action.target.kind !== "task" ||
      saved.board !== board.intakeBoard || store.workspaces.snapshot().selected?.id !== saved.workspaceId) return;
  const event = taskActionRequest(store, request.requestId, action);
  if (!event || workerReviewDigest(event) !== workerReviewDigest(request)) return;
  const record = store.workerWorktrees.find(saved.workerId)?.record;
  const adoption = record && store.ticketIntake.confirmedAdoption(saved.board, saved.card, saved.workspaceId);
  if (record && adoption && record.adoption?.intakeKey === adoption.intakeKey && record.adoption.card === saved.card &&
      record.taskId === request.action.target.id && record.native?.taskId === saved.card &&
      record.source.workspaceId === saved.workspaceId && record.board === board.worktreeBoard) return { saved, record };
}
