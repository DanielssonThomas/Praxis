import type { OperationalStore } from "@praxis/state";

export type Ledger = OperationalStore["workspaces"]["storage"];

export type Target = Parameters<Ledger["begin"]>[2][number];

export type Owner = ReturnType<OperationalStore["workerWorktrees"]["list"]>[number]["record"];

export type Measurement = NonNullable<NonNullable<ReturnType<Ledger["next"]>>["measurement"]>;

export type Frame = Measurement["frames"][number];

export type MeasurementResult = Parameters<Ledger["record"]>[5];

export type MeasurementIssue = NonNullable<Measurement["issue"]>;
