import type { Action, EventId, principalIdSchema } from "@praxis/contracts";

export type DelegationRequest = { requestId: EventId; action: Action; actorId: ReturnType<typeof principalIdSchema.parse> };

export type ReviewedTaskAction = "task.delegate" | "task.archive" | "task.resume" | "task.stop" | "task.message";
