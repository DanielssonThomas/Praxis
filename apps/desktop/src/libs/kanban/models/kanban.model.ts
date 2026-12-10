import type { KanbanExecutionRequest, KanbanTask } from "../../../generated/desktop-ipc";

export type ClosePreview = Extract<KanbanExecutionRequest, { kind: "close_preview" }>;

export type KanbanStage = "loading" | "setup" | "locked" | "ready" | "unavailable";

export interface KanbanColumn {
  status: string;
  tasks: KanbanTask[];
}

export interface KanbanTaskFeedback {
  readonly nativeId: string;
  readonly message: string;
}
