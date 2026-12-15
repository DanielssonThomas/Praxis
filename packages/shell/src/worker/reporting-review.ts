import { createHash } from "node:crypto";
import type { HermesKanban } from "@praxis/kanban";
import { workerDispatchScope, type ManagedDelegation, type OperationalStore } from "@praxis/state";
import type { WorkerProfileAuthority } from "../manager/models/delegation.model.js";
import { installedReporter } from "./scope.js";

export type ReportingApproval = { runId: string; reviewDigest: string };

export function reviewReporting(store: OperationalStore, board: HermesKanban, workers: WorkerProfileAuthority | undefined,
  managed: ManagedDelegation, verify: () => void, approval?: ReportingApproval) {
  const { workspaceId, requestId, profile, taskId, sessionId } = managed;
  store.workspaces.requireSelected(workspaceId);
  const lifecycle = store.workerWorktrees;
  void store.managerResumes;
  const current = lifecycle.findRequest(requestId);
  if (!current || managed.collaboration || managed.dailyPlan || managed.heldCard) return;
  const { record } = current;
  const runId = record.native?.runId;
  if (!runId || !record.native || record.native.status !== "blocked" || record.native.outcome !== "failed" ||
      record.source.workspaceId !== workspaceId || record.board !== board.worktreeBoard ||
      record.taskId !== taskId || record.sessionId !== sessionId || record.requestId !== requestId ||
      record.assignee !== profile.name || !record.staged || !record.preparedBrief || record.adoption ||
      record.preparation !== "ready" || record.dispatch !== "queued" || record.retention !== "active") return;
  const card = record.native.taskId;
  return board.withBlockedRun(workerDispatchScope(record), runId, boardIdentity => store.commitReportingReview(workspaceId, () => {
    verify();
    if (lifecycle.findRequest(requestId)?.revision !== current.revision) return;
    const selected = store.managerDelegations.profile(workspaceId);
    if (selected?.identity !== profile.identity || selected.name !== profile.name || !workers?.matches(profile) ||
        lifecycle.applications.preventsCleanup(record.id)) return;
    const resume = store.managerResumes.latest(record.id, Number(runId));
    if (resume && resume.phase !== "refused") return;
    const { digest } = installedReporter(profile, workers);
    const binding = lifecycle.reporting(digest);
    if (!binding || binding.identity !== profile.identity || binding.taskId !== taskId ||
        binding.sessionId !== sessionId || binding.requestId !== requestId || binding.dispatch !== "queued") return;
    const review = { workspaceId, requestId, taskId, sessionId, profile: profile.name,
      card, runId, outcome: "failed", effect: "release_reporting_only" };
    const reviewDigest = createHash("sha256").update(JSON.stringify([review, profile.identity, boardIdentity,
      record.board, record.id, record.scopeDigest, current.revision])).digest("hex");
    if (approval && (approval.runId !== runId || approval.reviewDigest !== reviewDigest ||
        !lifecycle.releaseReviewedReporting(current, profile.identity, runId, reviewDigest))) return;
    return { ...review, reviewDigest, released: Boolean(approval) };
  }));
}
