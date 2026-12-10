import type { OperationalStore } from "@praxis/state";

export type Inventory = Parameters<OperationalStore["workerWorktrees"]["npmInstalls"]["record"]>[2];

export type Entry = Inventory["entries"][number];
