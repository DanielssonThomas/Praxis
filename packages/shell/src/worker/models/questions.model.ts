import type { HermesKanban } from "@praxis/kanban";
import type { OperationalStore } from "@praxis/state";

export type WorkerRecord = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];

export type MessageClaim = NonNullable<ReturnType<HermesKanban["reviewedMessageClaim"]>>;
