import type { ManagerHandover } from "./conversation.model.js";

export type WorkspaceScope = {
  binding: string;
  handover?: ManagerHandover;
  verify(): void;
};

export type ReadManagerResetScope = () => Promise<WorkspaceScope>;
