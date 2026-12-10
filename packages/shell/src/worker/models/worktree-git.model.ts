import type { OperationalStore } from "@praxis/state";

export type Record = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];

export type Source = Record["source"];

export type ExactCheckout = Pick<Source, "path" | "repositoryAnchor" | "checkoutAnchor" | "checkoutRootAnchor">;

export type MergeProof = Pick<NonNullable<Record["mergedRelease"]>, "workerHead" | "mergeCommit" | "destinationRef">;
