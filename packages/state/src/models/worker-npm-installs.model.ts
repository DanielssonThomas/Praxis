export type WorkerNpmEntry = {
  path: string;
  kind: "directory" | "file" | "link";
  identity: string;
  logicalBytes?: number;
  allocatedBytes?: number;
};

export type WorkerNpmInventory = {
  version: 1;
  rootIdentity: string;
  logicalBytes: number;
  allocatedBytes?: number;
  entries: WorkerNpmEntry[];
};

export type NpmCleanupOutcome = {
  volume: string;
  removedLogicalBytes: number;
  removedAllocatedBytes?: number;
  beforeFreeBytes?: number;
  afterFreeBytes?: number;
};
