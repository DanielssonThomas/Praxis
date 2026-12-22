import type { WorkspaceId } from "@praxis/contracts";
import type { HermesKanban } from "../index.js";
import type { KanbanTask } from "./kanban.model.js";

export type EstimateSection = { heading: string; rows: { label: string; value: string }[] };

export type ExecutionReader = (workspaceId: WorkspaceId, tasks: KanbanTask[],
  page?: "counts" | { offset: number; limit: number }) => Promise<{ tasks: KanbanTask[]; views: Map<string, object> }>;

export type BoardKeys = Pick<HermesKanban, 'intakeBoard' | 'worktreeBoard' | 'forecastBoard'>;
