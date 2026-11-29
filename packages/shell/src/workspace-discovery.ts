import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { readGitLayout } from "./git-layout.js";
import type { WorkspaceId } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import { startRepositoryScan } from "./repository-discovery.js";

type Registry = OperationalStore["workspaces"];
type ScanReport = ReturnType<ReturnType<typeof startRepositoryScan>["snapshot"]>;
type Draft = { id: WorkspaceId; scanId: string; expires: number; report: ScanReport };
const activeForMs = 5_000;
const draftForMs = 15 * 60_000;

export class DiscoveryRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class WorkspaceDiscovery {
  private active?: { id: WorkspaceId; scanId: string; cancellation: AbortController };
  private draft?: Draft;
  private cancelled = new Map<string, number>();
  private walking = 0;

  async scan(registry: Registry, id: WorkspaceId, scanId: string, roots: string[], disconnected: AbortSignal) {
    registry.requireSelected(id);
    for (const [key, expiry] of this.cancelled) if (expiry <= Date.now()) this.cancelled.delete(key);
    if (this.active || this.walking >= 3) throw new DiscoveryRequestError(409, "A repository scan is still running.");
    this.draft = undefined;
    const cancellation = new AbortController();
    const pending = this.cancelled.delete(id + ":" + scanId);
    this.active = { id, scanId, cancellation };
    try {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), activeForMs);
      if (pending) cancellation.abort();
      const signal = AbortSignal.any([cancellation.signal, disconnected, deadline.signal]);
      let scanner: ReturnType<typeof startRepositoryScan> | undefined;
      const run = async () => {
        // OS filesystem calls cannot always be interrupted. Limit abandoned walks while allowing a retry.
        this.walking += 1;
        try {
          const managed = await Promise.all(registry.snapshot().records.map(({ root }) => {
            const path = join(root, "praxis");
            return realpath(path).catch(() => path);
          }));
          if (!signal.aborted) {
            scanner = startRepositoryScan(roots, managed, signal);
            await scanner.completed;
          }
        } finally { this.walking -= 1; }
      };
      let stopped!: () => void;
      const interrupted = new Promise<void>((resolve) => { stopped = resolve; });
      let report;
      try {
        signal.addEventListener("abort", stopped, { once: true });
        if (!signal.aborted) await Promise.race([run(), interrupted]);
        report = (scanner ?? startRepositoryScan([], [], signal)).snapshot();
      } finally {
        signal.removeEventListener("abort", stopped);
        clearTimeout(timer);
      }
      registry.requireSelected(id);
      const cancelled = cancellation.signal.aborted || disconnected.aborted;
      const limited = report.limited || deadline.signal.aborted;
      if (!cancelled) this.draft = { id, scanId, expires: Date.now() + draftForMs, report };
      const { approvedRoots: _internalRoots, ...summary } = report;
      return {
        ...summary, cancelled, limited,
        candidates: cancelled ? [] : report.candidates.map((candidate) => {
          const { key, label, path, linked, parent, group, remoteLabel } = candidate;
          const identity = registry.knownRepository(id, candidate);
          return { key, label, path, linked, parent, group: identity?.id ?? group, remoteLabel, alias: identity?.alias ?? null };
        }),
      };
    } finally { this.active = undefined; }
  }

  cancel(id: WorkspaceId, scanId: string): void {
    if (this.active?.id === id && this.active.scanId === scanId) this.active.cancellation.abort();
    else if (this.draft?.id === id && this.draft.scanId === scanId) this.draft = undefined;
    else if (this.cancelled.size < 32) this.cancelled.set(id + ":" + scanId, Date.now() + activeForMs);
  }

  async register(registry: Registry, id: WorkspaceId, scanId: string, entries: { candidate: string; alias: string }[]) {
    const draft = this.draft;
    if (!draft || draft.id !== id || draft.scanId !== scanId || draft.expires <= Date.now()) {
      throw new DiscoveryRequestError(409, "This scan has expired. Scan the selected folders again.");
    }
    if (new Set(entries.map(({ candidate }) => candidate)).size !== entries.length) {
      throw new DiscoveryRequestError(400, "Choose each checkout once.");
    }
    const choices = entries.map(({ candidate, alias }) => {
      const repo = draft.report.candidates.find(({ key }) => key === candidate);
      if (!repo) throw new DiscoveryRequestError(400, "Choose checkouts from this scan.");
      return { ...repo, alias };
    });
    // Requalify only the approved Git paths before committing their registry records.
    await Promise.all(choices.map(async (choice) => {
      try {
        const current = await readGitLayout(choice.path, ".git", draft.report.approvedRoots);
        if (!choice.checkoutRootAnchor || current.checkoutRootAnchor !== choice.checkoutRootAnchor ||
            current.checkoutAnchor !== choice.checkoutAnchor || current.repositoryAnchor !== choice.repositoryAnchor ||
            current.remoteKey !== choice.remoteKey) throw Error();
      } catch { throw new DiscoveryRequestError(409, "A checkout changed after the scan. Scan those folders again."); }
    }));
    if (this.draft !== draft) throw new DiscoveryRequestError(409, "This scan was cancelled. Scan the selected folders again.");
    registry.registerRepositories(id, choices);
    this.draft = undefined;
    return { repositories: registry.repositoriesFor(id) };
  }
}
