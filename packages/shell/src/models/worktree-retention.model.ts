import type { HermesKanban } from "@praxis/kanban";
import type { OperationalStore } from "@praxis/state";

export type Lifecycle = OperationalStore["workerWorktrees"];

export type Stored = NonNullable<ReturnType<Lifecycle["find"]>>;

export type Owner = Pick<HermesKanban, "observePreparedWorktree">;

export type NativeEvidence = NonNullable<Awaited<ReturnType<Owner["observePreparedWorktree"]>>>;

export type Retention = Stored["record"]["retention"];
