import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { TaskDelegation } from "@praxis/approvals";
import type { WorkspaceId } from "@praxis/contracts";
import type { HermesKanban } from "@praxis/kanban";
import { canRequestWorkerReview, mcpAuthoritySchema, workerReviewGrantDigest } from "@praxis/mcp";
import type { McpGrant } from "@praxis/mcp";
import type { OperationalStore, WorkerReviewManager, WorkerStopRequest } from "@praxis/state";
import { taskActionRequest } from "./task-approval.js";

type Request = Parameters<TaskDelegation["preview"]>[0];
type Scope = Pick<WorkerStopRequest, "workspaceId" | "workerId" | "board" | "card">;
export type ManagerReviewSubmission = { manager: WorkerReviewManager; authorize: () => void };
type ReviewKind = "message" | "stop" | "question";
type ReviewGuard = () => boolean;
export type ProveSharedManagerReview = (tokenDigest: string) => Promise<ReviewGuard | undefined>;
export type ManagerReviewFence = {
  current(manager: WorkerReviewManager, workspace: WorkspaceId, kind: ReviewKind): boolean;
  prepare(manager: WorkerReviewManager, workspace: WorkspaceId, kind: ReviewKind): Promise<ReviewGuard | undefined>;
};
export const workerReviewDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function workerReviewBoardIdentity(path: string) {
  try {
    const file = lstatSync(path, { bigint: true });
    if (file.isFile() && file.nlink === 1n) return workerReviewDigest([file.dev, file.ino, file.birthtimeNs].map(String));
  } catch { /* Missing or replaced board cannot match the reviewed identity. */ }
}

export function selectedWorkerReview<T extends Scope & { manager?: WorkerReviewManager }>(store: OperationalStore, board: HermesKanban,
  request: Request, actor: Request["actorId"], action: "task.stop" | "task.message", saved?: T) {
  if (!saved || request.actorId !== (saved.manager?.principalId ?? actor) || request.action.kind !== action || request.action.target.kind !== "task" ||
      saved.board !== board.intakeBoard || store.workspaces.snapshot().selected?.id !== saved.workspaceId) return;
  const event = taskActionRequest(store, request.requestId, action);
  if (!event || workerReviewDigest(event) !== workerReviewDigest(request)) return;
  const record = store.workerWorktrees.find(saved.workerId)?.record;
  const adoption = record && store.ticketIntake.confirmedAdoption(saved.board, saved.card, saved.workspaceId);
  if (record && adoption && record.adoption?.intakeKey === adoption.intakeKey && record.adoption.card === saved.card &&
      record.taskId === request.action.target.id && record.native?.taskId === saved.card &&
      record.source.workspaceId === saved.workspaceId && record.board === board.worktreeBoard) return { saved, record };
}

function readOwnedReviewFile(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_048_576 || realpathSync.native(path) !== path) throw new Error("Unqualified Manager authority.");
  return JSON.parse(readFileSync(path, "utf8"));
}

function readPublishedManager(authorityFile: string, database: string, operatorDigest: string) {
  const root = process.env.PRAXIS_MANAGED_HOME;
  const principal = process.env.PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID;
  const origin = process.env.PRAXIS_HERMES_ORIGIN;
  return (manager: WorkerReviewManager): { grant: McpGrant; shared: boolean } | undefined => {
    if (!root || !isAbsolute(root) || authorityFile !== resolve(root, "authority.json") ||
        database !== resolve(root, "operations.sqlite") || manager.principalId !== principal) return;
    try {
      const activation = resolve(root, "manager-activation.json");
      let completed = false;
      try {
        const journal = readOwnedReviewFile(activation);
        if (journal.schemaVersion !== 1 || journal.phase !== "complete") return;
        completed = true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return;
      }
      const connection = readOwnedReviewFile(resolve(root, "connection.json"));
      const shared = connection.sharedCodexHome !== undefined;
      if (connection.schemaVersion !== 1 || connection.prepared !== true || connection.managerModelReady !== true ||
          (shared && !completed) || !/^[A-Za-z0-9_-]{43}$/.test(connection.operatorToken) ||
          !/^[A-Za-z0-9_-]{43}$/.test(connection.manager?.mcp) ||
          origin !== `http://127.0.0.1:${connection.manager?.port}/p/${connection.managerProfile}` ||
          createHash("sha256").update(connection.operatorToken).digest("hex") !== operatorDigest) return;
      const authority = mcpAuthoritySchema.parse(readOwnedReviewFile(authorityFile));
      const grant = authority.grants.find(candidate => candidate.principalId === manager.principalId);
      if (resolve(authority.database) === database && grant !== undefined &&
          grant.tokenDigest === createHash("sha256").update(connection.manager.mcp).digest("hex") &&
          workerReviewGrantDigest(grant) === manager.grantDigest) return { grant, shared };
    } catch { /* Missing or changed managed connection is ineligible. */ }
  };
}

export function publishedManagerGrant(authorityFile: string, database: string, operatorDigest: string) {
  const read = readPublishedManager(authorityFile, database, operatorDigest);
  return (manager: WorkerReviewManager) => {
    const current = read(manager);
    if (current && !current.shared) return current.grant;
  };
}

export function managerReviewFence(authorityFile: string, database: string, operatorDigest: string,
  proveShared?: ProveSharedManagerReview): ManagerReviewFence {
  const read = readPublishedManager(authorityFile, database, operatorDigest);
  const scoped = (manager: WorkerReviewManager, workspace: WorkspaceId, kind: ReviewKind) => {
    const current = read(manager);
    if (!current || (current.shared && !proveShared)) return;
    if (canRequestWorkerReview(current.grant.workerControl, workspace, kind === "question" ? "message" : kind) ||
        (kind === "question" && current.grant.presentation?.some(scope =>
          scope.workspaceId === workspace && scope.targets.includes("worker_question")))) return current;
  };
  return {
    current: (manager, workspace, kind) => Boolean(scoped(manager, workspace, kind)),
    async prepare(manager, workspace, kind) {
      const initial = scoped(manager, workspace, kind);
      if (!initial) return;
      const native = initial.shared ? await proveShared?.(initial.grant.tokenDigest) : undefined;
      if (initial.shared && !native) return;
      const current = () => {
        const live = scoped(manager, workspace, kind);
        return live?.shared === initial.shared && live.grant.tokenDigest === initial.grant.tokenDigest && (!native || native());
      };
      if (current()) return current;
    },
  };
}
