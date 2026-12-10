import type { OperationalStore } from '@praxis/state';

export type WorkerWorktreeRecord = Parameters<OperationalStore['workerWorktrees']['reserve']>[0];

export type Copy = (path: string, data: Buffer) => void;
