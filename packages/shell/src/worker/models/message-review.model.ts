import type { TaskDelegation } from "@praxis/approvals";
import type { OperationalStore } from "@praxis/state";

export type Request = Parameters<TaskDelegation["preview"]>[0];

export type WorkerRecord = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];
