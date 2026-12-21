import type { RuntimeSessionStatus, Session, SessionId, Task, TaskId } from "@praxis/contracts";
import type { inspectWorkspaceWorker } from "@praxis/mcp";
import type { McpGrant } from "@praxis/mcp";

export type ManagerReference = { kind: "task"; id: TaskId } | { kind: "session"; id: SessionId };

export type ManagerResource = { kind: "task"; task: Task }
  | { kind: "session"; session: Session; status?: RuntimeSessionStatus }
  | { kind: "unavailable"; resource: ManagerReference["kind"] };

export type ManagerWorkspaceAccess = {
  principalId: McpGrant["principalId"];
  board: Parameters<typeof inspectWorkspaceWorker>[1];
};

export type ReadManagerWorkerCatalog = (workspaceId: string | null) =>
  ReturnType<import("@praxis/hermes-runtime").HermesRuntime["readCatalog"]>;

export type ReadManagerResources = (references: ManagerReference[]) => Promise<ManagerResource[]>;
