import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { WorkspaceId } from "@praxis/contracts";
import type { HermesKanban } from "@praxis/kanban";
import { canRequestWorkerReview, mcpAuthoritySchema, workerReviewGrantDigest } from "@praxis/mcp";
import type { McpGrant } from "@praxis/mcp";
import type { OperationalStore, WorkerReviewManager } from "@praxis/state";
import { taskActionRequest } from "../task-approval.js";
import type { WorkerRecord } from "./models/stop-review.model.js";
import type {
  Request,
  Scope,
  PairedReviewClient,
  ReviewKind,
  ProveSharedManagerReview,
  ManagerReviewFence,
} from "./models/review-scope.model.js";
export type {
  ManagerReviewSubmission,
  ProveSharedManagerReview,
  ManagerReviewFence,
} from "./models/review-scope.model.js";

export const workerReviewDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export { workerReviewBoardIdentity } from "@praxis/hermes-runtime";

// Operator recovery is bound to the admitted worker, independently of any later change to a client grant.
export function standaloneOperatorWorker(store: OperationalStore, record: WorkerRecord) {
  const { requestId, taskId, sessionId, source } = record;
  const managed = store.managerDelegations.request(requestId);
  const prepared = store.workerWorktrees.preparedSession(sessionId, taskId);
  return !!managed && !record.adoption && !managed.heldCard && !managed.dailyPlan && !managed.collaboration &&
    managed.workspaceId === source.workspaceId && managed.requestId === requestId && managed.taskId === taskId &&
    managed.sessionId === sessionId && managed.repositoryId === source.repositoryId && managed.checkoutId === source.checkoutId &&
    managed.revision === source.revision && managed.base === source.base && managed.profile.name === record.assignee &&
    store.getSession(sessionId)?.taskId === taskId && prepared?.key === record.id &&
    record.id === "worker_" + workerReviewDigest([requestId, sessionId]);
}

export function currentPairedReview(store: OperationalStore, workspace: WorkspaceId, client: PairedReviewClient) {
  const { id, version, delegationId } = client;
  const managed = store.managerDelegations.request(delegationId);
  return managed?.workspaceId === workspace && managed.clientRequest?.id === id && managed.clientRequest.version === version &&
    store.mcpClients.origin(workspace, delegationId) === id && store.mcpClients.permitted(workspace, id, version, "read") &&
    store.mcpClients.permitted(workspace, id, version, "execute");
}


export function selectedWorkerReview<T extends Scope & { manager?: WorkerReviewManager; client?: PairedReviewClient }>(store: OperationalStore, board: HermesKanban,
  request: Request, actor: Request["actorId"], action: "task.stop" | "task.message", saved?: T) {
  const applicant = saved?.client ? "principal_paired_" + saved.client.id : saved?.manager?.principalId ?? actor;
  if (!saved || request.actorId !== applicant || request.action.kind !== action || request.action.target.kind !== "task" ||
      saved.board !== board.intakeBoard || store.workspaces.snapshot().selected?.id !== saved.workspaceId) return;
  const event = taskActionRequest(store, request.requestId, action);
  if (!event || workerReviewDigest(event) !== workerReviewDigest(request)) return;
  const record = store.workerWorktrees.find(saved.workerId)?.record;
  if (!record || record.taskId !== request.action.target.id || record.native?.taskId !== saved.card ||
      record.source.workspaceId !== saved.workspaceId || record.board !== board.worktreeBoard) return;
  if ("operatorDelegation" in saved) {
    if (action === "task.stop" && !saved.manager && !saved.client && saved.operatorDelegation === record.requestId &&
        standaloneOperatorWorker(store, record)) return { saved, record };
    return;
  }
  if (saved.client && (saved.manager || saved.client.delegationId !== record.requestId ||
      store.mcpClients.origin(saved.workspaceId, request.requestId) !== saved.client.id)) return;
  if (record.adoption) {
    const adoption = store.ticketIntake.confirmedAdoption(saved.board, saved.card, saved.workspaceId);
    if (adoption?.intakeKey === record.adoption.intakeKey && record.adoption.card === saved.card) return { saved, record };
    return;
  }
  // Standalone work has no intake record. Bind it to the original delegation and session.
  if (action === "task.stop" ? !saved.client : !("questionId" in saved) || !saved.questionId) return;
  const managed = store.managerDelegations.request(record.requestId);
  if (saved.client && (managed?.clientRequest?.id !== saved.client.id || managed.clientRequest.version !== saved.client.version ||
      store.mcpClients.origin(saved.workspaceId, record.requestId) !== saved.client.id)) return;
  if (managed && !managed.heldCard && managed.workspaceId === saved.workspaceId && managed.taskId === record.taskId &&
      managed.sessionId === record.sessionId && managed.repositoryId === record.source.repositoryId &&
      managed.checkoutId === record.source.checkoutId) return { saved, record };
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

export function managerReviewFence(authorityFile: string, database: string, operatorDigest: string,
  proveShared?: ProveSharedManagerReview): ManagerReviewFence {
  const read = readPublishedManager(authorityFile, database, operatorDigest);
  const scoped = (manager: WorkerReviewManager, workspace: WorkspaceId, kind: ReviewKind) => {
    const current = read(manager);
    if (!current || (current.shared && !proveShared)) return;
    if (kind === "storage") return current.grant.storageReviewWorkspaces?.includes(workspace) ? current : undefined;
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
