import type { ReadManagerResetScope } from "./reset.model.js";

export type DesktopDispatcherTransfer = (
  scope: Awaited<ReturnType<ReadManagerResetScope>>,
  request?: { id: string; proof: string },
) => Promise<({ status: "review" | "pending"; id: string; proof: string } | { status: "complete" }) & {
  verifiedWorkerRuntime?: true;
}>;
