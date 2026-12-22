import { preparationFailureReason } from "@praxis/mcp";
import type { Allocation, NativeEvidence } from "../models/hermes-worktrees.model.js";
import type { OverviewView } from "../models/overview-server.model.js";

/** Reuse the lifecycle owner's release and stop evidence. A removed checkout has no live reader. */
export function preparedView(record: Allocation, live: NativeEvidence,
  evidence: { retired: boolean; stopped: boolean; stopPending: boolean }): { view: OverviewView; reason: string } {
  const attention = (reason: string) => ({ view: "attention" as const, reason });
  if (evidence.stopPending) return attention("A stop review or request is unresolved.");
  if (evidence.stopped) return { view: "history", reason: "The exact worker stop was confirmed." };
  if (evidence.retired) return { view: "history", reason: record.retention === "removed"
    ? "The archived attempt was released." : "The completed attempt was verified." };
  const failure = preparationFailureReason(record);
  if (failure) return attention(failure);
  if (record.dispatch === "uncertain") return attention("Dispatch is uncertain. Check the original request before retrying.");
  if (record.preparation === "interrupted") return attention("Preparation was interrupted before dispatch.");
  if (record.preparation === "preparing" || record.dispatch === "submitting") return attention("Dispatch is awaiting confirmation.");
  if (!live || live.taskId !== record.native?.taskId || record.retention === "unverified") {
    return attention("The worker state is unverified. Reconnect and refresh this attempt.");
  }
  if (record.dispatch === "queued" && record.preparation === "ready") {
    if (live.status === "running" && live.activeRunId) return { view: "active", reason: "The worker is running." };
    if (live.status === "ready" && !live.activeRunId) return { view: "active", reason: "The worker is ready for dispatch." };
  }
  if (live.status === "todo") return attention("The worker is held in todo.");
  if (live.status === "triage") return attention("The worker needs a triage decision. Expand the session for details.");
  if (live.status === "blocked") return attention("The worker is blocked. Expand the session for details.");
  if (live.outcome === "failed") return attention("The worker attempt failed. Review its evidence before retrying.");
  if (live.status === "review" || record.result?.status === "review_required") return attention("The result requires review.");
  if (live.status === "done" || live.status === "archived") {
    return attention(live.workerSettled ? "The result is awaiting verification."
      : "Hermes closed the card. The worker may still be running.");
  }
  return attention("The worker state could not be verified. Refresh this attempt.");
}
