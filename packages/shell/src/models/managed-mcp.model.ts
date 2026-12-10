import type { ReviewedWorkerRuntime } from "@praxis/kanban";
import type { ProveSharedManagerReview } from "../worker/models/review-scope.model.js";
import type { WorkerProfileAuthority } from "../manager/models/delegation.model.js";

export type ManagedConnection = { prepared: boolean; managerModelReady: boolean };

export type DesktopRuntime = {
  readConnection(root: string): Promise<ManagedConnection | undefined>;
  managerOrigin(state: ManagedConnection): string;
  managedWorkerAuthority(root: string, state: ManagedConnection, executable: string, releaseRoot?: string): WorkerProfileAuthority;
  sharedWorkerReviewOwner(root: string, state: ManagedConnection, executable: string,
    boardIdentity: string, operatorDigest: string): Promise<{
      prove: ProveSharedManagerReview;
      runtime: () => ReviewedWorkerRuntime | null | undefined;
    } | undefined>;
};
