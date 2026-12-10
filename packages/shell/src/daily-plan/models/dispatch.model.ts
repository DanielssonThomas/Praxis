import type { HermesKanban } from "@praxis/kanban";
import type { PreparedWorkerProfile } from "@praxis/state";
import type { previewDailyDispatch } from "../dispatch.js";

export type Board = Pick<HermesKanban, "intakeBoard" | "forecastBoard" | "worktreeBoard" | "readIntake" | "observePreparedWorktrees">;

export type PreviewOptions = { now?: number; excludeRequestId?: string; qualified?: readonly PreparedWorkerProfile[]; ticket?: string };

export type DailyDispatchDraft = NonNullable<ReturnType<typeof previewDailyDispatch>>["opportunities"][number];
