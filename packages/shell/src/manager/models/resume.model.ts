import type { TaskDelegation } from "@praxis/approvals";
import type { ManagerResume, OperationalStore } from "@praxis/state";

export type Request = Parameters<TaskDelegation["preview"]>[0];

export type Worker = NonNullable<ReturnType<OperationalStore["workerWorktrees"]["find"]>>["record"];

export type OwnerScope = ManagerResume["admission"]["scope"];
