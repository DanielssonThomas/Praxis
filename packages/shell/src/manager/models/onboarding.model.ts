import type { WorkspaceId } from "@praxis/contracts";
import type { WorkspaceInitReceipt } from "./conversation.model.js";

export type ManagerInitScope = {
  workspaceId: WorkspaceId;
  available: boolean;
  initialAllowed: boolean;
  refreshAllowed: boolean;
  skipped: boolean;
  verify(): void;
  briefing(signal: AbortSignal, batch: number, verify: () => void): Promise<{ data: unknown; verify(): void }>;
  complete(outcome: NonNullable<WorkspaceInitReceipt["outcome"]>): void;
};

export type ManagerInitDependencies = { load(): Promise<ManagerInitScope | undefined> };
