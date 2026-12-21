import { createHash } from "node:crypto";
import { ApprovalError } from "@praxis/approvals";
import { conflictsWithReporting, reportingProof, type McpGrant } from "@praxis/mcp";
import type { ManagedDelegation, OperationalStore } from "@praxis/state";
import type { WorkerProfileAuthority } from "../manager/models/delegation.model.js";

export class ReportingAdmissionError extends ApprovalError {}

const unavailable = () => new ReportingAdmissionError("invalidated", "Configure a unique reporting credential and the local Praxis MCP connector for the selected worker. Restart the managed MCP service if it cannot observe the grant, then request approval again.");

export function installedReporter(profile: ManagedDelegation["profile"], workers: WorkerProfileAuthority | undefined) {
  const credential = workers?.reporting?.(profile);
  if (!credential || !/^[A-Za-z0-9._~-]{32,256}$/.test(credential.token)) throw unavailable();
  const endpoint = new URL(credential.endpoint);
  if (endpoint.origin !== `http://127.0.0.1:${endpoint.port}` || endpoint.href !== `${endpoint.origin}/mcp`) throw unavailable();
  return { credential, endpoint, digest: createHash("sha256").update(credential.token).digest("hex") };
}

export function preflightWorkerScope(profile: ManagedDelegation["profile"], taskId: ManagedDelegation["taskId"],
  sessionId: ManagedDelegation["sessionId"], workers: WorkerProfileAuthority | undefined,
  lifecycle: OperationalStore["workerWorktrees"], readGrants: () => McpGrant[], operatorDigest: string | undefined) {
  try {
    if (!operatorDigest) throw unavailable();
    const { digest } = installedReporter(profile, workers);
    if (lifecycle.reporting(digest)) throw new ApprovalError("invalidated",
      "This reporting credential is reserved. Choose another qualified worker or retry after its current worker settles.");
    if (digest === operatorDigest || conflictsWithReporting(readGrants(), digest, profile.identity, taskId, sessionId)) throw unavailable();
  } catch (error) { throw error instanceof ApprovalError ? error : unavailable(); }
}

export async function observeWorkerScope(delegation: ManagedDelegation, workers: WorkerProfileAuthority | undefined,
  lifecycle: OperationalStore["workerWorktrees"], readGrants: () => McpGrant[], operatorDigest: string, recover: boolean) {
  const { profile, requestId, taskId, sessionId } = delegation;
  try {
    const { credential, endpoint, digest } = installedReporter(profile, workers);
    const available = () => digest !== operatorDigest && !conflictsWithReporting(readGrants(), digest, profile.identity, taskId, sessionId);
    if (!available()) throw unavailable();
    if (!recover && !lifecycle.reserveReporting(requestId, profile.identity, digest)) throw new ReportingAdmissionError("invalidated",
      "This reporting credential is reserved. Choose another qualified worker or retry after its current worker settles.");
    const confirm = () => {
      const current = workers?.reporting?.(profile);
      const binding = lifecycle.reporting(digest);
      if (current?.token !== credential.token || current.endpoint !== credential.endpoint || !available() ||
          binding?.requestId !== requestId || binding.identity !== profile.identity || binding.taskId !== taskId || binding.sessionId !== sessionId) throw unavailable();
    };
    confirm();
    const response = await fetch(endpoint, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(2000),
      headers: { authorization: `Bearer ${credential.token}` } });
    if (response.status !== 204 || response.headers.get("x-praxis-reporting-proof") !== reportingProof(profile.identity, taskId, sessionId)) throw unavailable();
    return confirm;
  } catch (error) { throw error instanceof ApprovalError ? error : unavailable(); }
}

// Only a reservation belonging to this selected profile and workspace can explain a busy worker.
export function reportingIssue(profile: ManagedDelegation["profile"], workers: WorkerProfileAuthority,
  store: OperationalStore, workspaceId: ManagedDelegation["workspaceId"]) {
  try {
    const reserved = store.workerWorktrees.reporting(installedReporter(profile, workers).digest);
    if (!reserved) return;
    const owner = store.managerDelegations.request(reserved.requestId);
    if (owner?.workspaceId === workspaceId && owner.profile.identity === profile.identity &&
        reserved.identity === profile.identity && owner.taskId === reserved.taskId && owner.sessionId === reserved.sessionId) {
      return { reason: "reporting_reserved", requestId: owner.requestId } as const;
    }
  } catch { /* Missing evidence does not establish a reservation. */ }
  return { reason: "reporter_unavailable" } as const;
}
