import type { HermesKanban } from "@praxis/kanban";
import { workerDispatchScope, type OperationalStore } from "@praxis/state";
import { workerBrowserDirectory } from "./project-preparation/browser.js";
import { prepareBrowserCleanup } from "./project-preparation/browser-cleanup.js";
import { planNpmCleanup } from "./project-preparation/npm-cleanup.js";
import { inspectProject } from "./project-preparation/project.js";
import {
  alreadyRemoved, hasTrackedWorkerPath, inspectWorktreeBeforeNpmCleanup, inspectWorktreeRetention,
  removeWorkerWorktree, workerApplicationSource,
} from "./worker-worktree-git.js";
import { readWorkspaceStoragePolicy, settledRetentionElapsed } from "./workspace-storage.js";

type Lifecycle = OperationalStore["workerWorktrees"];
type Stored = NonNullable<ReturnType<Lifecycle["find"]>>;
type Owner = Pick<HermesKanban, "observePreparedWorktree">;
type NativeEvidence = NonNullable<Awaited<ReturnType<Owner["observePreparedWorktree"]>>>;
type Retention = Stored["record"]["retention"];

export class SettledWorktreeRetention {
  private readonly checkedBrowserCleanup = new Set<string>();
  private readonly checkedNpmCleanup = new Set<string>();

  constructor(private readonly store: OperationalStore, private readonly database: string, private readonly owner: Owner) {}

  async recoverRemoval(state: Stored, requireScope?: () => void): Promise<Stored> {
    const retention = await alreadyRemoved(state.record).catch(() => false) ? "removed" : "unverified";
    requireScope?.();
    return this.updateRetention(state, retention);
  }

  async apply(initial: Stored, observed: NativeEvidence, options: {
    retainedSource?: string; managed: boolean; requireScope?: () => void;
  }): Promise<Stored> {
    const { record } = initial;
    const lifecycle = this.store.workerWorktrees;
    if (!observed.release || observed.outcome !== "completed" || !record.staged ||
        lifecycle.applications.preventsCleanup(record.id)) return initial;

    let state = initial;
    const saveRetention = (retention: Retention) => {
      options.requireScope?.();
      if (state.record.retention !== retention) state = this.updateRetention(state, retention);
    };
    try {
      const { workspaceId, repositoryId, checkoutId } = record.source;
      const checkout = this.store.workspaces.registeredCheckout(workspaceId, repositoryId, checkoutId);
      if (checkout?.path !== record.source.path) throw new Error("The source checkout registration changed.");
      if (!await this.retentionElapsed(observed)) return state;

      let retention = await inspectWorktreeRetention(record);
      const cleanBrowsers = await this.browserCleanup(record, observed);
      const npm = this.npmCandidate(record, observed);
      if (retention !== "clean" && !cleanBrowsers && !npm) {
        saveRetention(retention);
        return state;
      }
      if (record.preparedBrief && (await workerApplicationSource(record, "post_work")).fingerprint !== options.retainedSource) {
        saveRetention("unverified");
        return state;
      }
      const stillReleased = async () => {
        const fresh = await this.owner.observePreparedWorktree(workerDispatchScope(state.record));
        options.requireScope?.();
        if (!fresh?.release || fresh.taskId !== observed.taskId || fresh.runId !== observed.runId) return;
        const oldEnough = await this.retentionElapsed(fresh);
        options.requireScope?.();
        return oldEnough ? fresh : undefined;
      };
      options.requireScope?.();
      const claimed = lifecycle.advance(state, { retention: "removing", ownerPid: process.pid });
      if (!claimed) return lifecycle.find(record.id) ?? state;
      state = claimed;
      if (cleanBrowsers) {
        await cleanBrowsers(async () => {
          if (await hasTrackedWorkerPath(record, workerBrowserDirectory) || (await stillReleased())?.status !== "archived") {
            throw new Error("The browser cleanup scope changed.");
          }
          if (options.managed) this.store.workspaces.requireSelected(workspaceId);
        });
        retention = await inspectWorktreeRetention(record);
      }
      if (npm) {
        retention = await inspectWorktreeBeforeNpmCleanup(record);
        if (retention !== "clean") { saveRetention(retention); return state; }
        await this.reclaimNpm(state, npm, async () => {
          const fresh = await stillReleased();
          this.store.workspaces.requireSelected(workspaceId);
          if (fresh?.status !== "archived" || fresh.outcome !== "completed" || !fresh.workerSettled ||
              lifecycle.applications.preventsCleanup(record.id) || await inspectWorktreeBeforeNpmCleanup(record) !== "clean") {
            throw new Error("The npm cleanup authorization changed.");
          }
          options.requireScope?.();
        });
        retention = await inspectWorktreeRetention(record);
      }
      if (retention !== "clean") { saveRetention(retention); return state; }
      await removeWorkerWorktree(state.record, async () => Boolean(await stillReleased()));
      return this.updateRetention(state, "removed");
    } catch {
      // An interrupted claim must keep its uncertainty even if authorization changed during cleanup.
      if (state.record.retention === "removing") return this.updateRetention(state, "unverified");
      saveRetention("unverified");
      return state;
    }
  }

  private updateRetention(state: Stored, retention: Retention): Stored {
    const lifecycle = this.store.workerWorktrees;
    return lifecycle.advance(state, { retention }) ?? lifecycle.find(state.record.id) ?? state;
  }

  private async retentionElapsed(observed: NativeEvidence) {
    const policy = await readWorkspaceStoragePolicy(this.store.workspaces.storage, this.database);
    const endedAt = observed.attempts?.find(({ runId }) => runId === observed.runId)?.endedAt;
    return settledRetentionElapsed(policy.minimumSettledDays, endedAt);
  }

  private async browserCleanup(record: Stored["record"], observed: NativeEvidence) {
    const attempt = record.id + ":" + observed.runId;
    if (observed.status !== "archived" || !observed.runId || this.checkedBrowserCleanup.has(attempt) ||
        !record.projectReadiness?.phases.some(({ id, status }) => id === "browser" && status === "completed")) return;
    this.checkedBrowserCleanup.add(attempt);
    if (await hasTrackedWorkerPath(record, workerBrowserDirectory)) return;
    return prepareBrowserCleanup(record.path, record.source.workspaceRoot).catch(() => undefined);
  }

  private npmCandidate(record: Stored["record"], observed: NativeEvidence) {
    const runId = observed.runId;
    if (observed.status !== "archived" || !observed.workerSettled || !runId || record.preparation !== "ready" ||
        record.result?.status !== "complete" || record.result.runId !== runId) return;
    const owned = this.store.workerWorktrees.npmInstalls.read(record.id);
    if (!owned || owned.rootAnchor !== record.staged?.rootAnchor || owned.gitAnchor !== record.staged.gitAnchor ||
        (owned.phase === "deleting" && owned.runId !== runId)) return;
    const attempt = `${record.id}:${runId}:${owned.phase}`;
    if (this.checkedNpmCleanup.has(attempt)) return;
    return { runId, owned, attempt };
  }

  private async reclaimNpm(state: Stored, candidate: NonNullable<ReturnType<SettledWorktreeRetention["npmCandidate"]>>,
    authorize: () => Promise<void>) {
    const { record, revision } = state;
    const { runId, owned, attempt } = candidate;
    if (this.checkedNpmCleanup.size >= 256) {
      const oldest = this.checkedNpmCleanup.values().next();
      if (!oldest.done) this.checkedNpmCleanup.delete(oldest.value);
    }
    this.checkedNpmCleanup.add(attempt);
    const { manager, inputs } = await inspectProject(record.path, record.source.workspaceRoot);
    const lockfile = inputs["npm-shrinkwrap.json"] ?? inputs["package-lock.json"];
    if (manager !== "npm" || !lockfile) throw new Error("The approved npm inputs are no longer available.");
    const plan = await planNpmCleanup(record.path, JSON.parse(lockfile), owned.inventory, owned.phase);
    const ledger = this.store.workerWorktrees.npmInstalls;
    const outcome = await plan.apply(async () => {
      await authorize();
      if (!ledger.claim(record.id, revision, runId)) throw new Error("The npm cleanup claim changed.");
    });
    if (!ledger.finish(record.id, revision, runId, outcome)) throw new Error("The npm cleanup result could not be recorded.");
  }
}
