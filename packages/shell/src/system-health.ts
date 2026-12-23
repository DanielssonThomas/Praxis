import { access, open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { HermesKanban } from "@praxis/kanban";
import { defaultReportPreferences, readSettings } from "@praxis/settings";
import type { SystemHealthCheck } from "@praxis/state";
import { readGitLayout } from "./git-layout.js";
import type { State, Observation, Dependencies } from "./models/system-health.model.js";

const path = "/api/desktop/system-health";
const now = () => Math.floor(Date.now() / 1000);
const observed = (state: State): Observation => ({ state });

async function check(id: SystemHealthCheck["id"], inspect: () => Observation | Promise<Observation>) {
  const checkedAt = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(inspect),
      new Promise<Observation>(resolve => { timer = setTimeout(() => resolve(observed("unavailable")), 8_500).unref(); }),
    ]);
    return { id, checkedAt, ...result };
  } catch {
    return { id, checkedAt, state: "unavailable" as const };
  } finally {
    clearTimeout(timer);
  }
}

async function lastSync(root: string | undefined): Promise<Observation> {
  if (!root) return observed("unconfigured");
  const file = await open(join(root, "jira-mirror-status.json"), "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) {
    const configured = await access(join(root, "jira-mirror.json")).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    return observed(configured ? "unavailable" : "unconfigured");
  }
  try {
    const buffer = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead >= buffer.length) return observed("unavailable");
    const receipt: unknown = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    if (typeof receipt !== "object" || !receipt || !("checkedAt" in receipt) || typeof receipt.checkedAt !== "string") {
      return observed("unavailable");
    }
    const observedAt = Math.floor(Date.parse(receipt.checkedAt) / 1000);
    if (!Number.isInteger(observedAt) || observedAt < 1 || observedAt > now()) return observed("unavailable");
    return { state: now() - observedAt > 180 ? "stale" : "ready", observedAt };
  } finally {
    await file.close();
  }
}

export function desktopSystemHealth(dependencies: Dependencies) {
  const {
    PRAXIS_KANBAN_HERMES_HOME: home,
    PRAXIS_KANBAN_HERMES_BIN: executable = "hermes",
    PRAXIS_KANBAN_HERMES_RUNTIME_HOME: runtimeHome,
    PRAXIS_KANBAN_HERMES_RELEASE_ROOT: releaseRoot,
    PRAXIS_KANBAN_BOARD: board,
    PRAXIS_MANAGED_HOME: managedHome,
  } = process.env;
  let current: ReturnType<typeof inspect> | undefined;

  function inspect() {
    const manager = Promise.resolve().then(dependencies.managerStatus);
    // Proving an existing checkout and inspecting repositories share one health budget.
    const workspaceDeadline = AbortSignal.timeout(8_000);
    let verifyScope: (() => void) | undefined;
    const workspace = Promise.resolve().then(async () => {
      const owner = dependencies.workspaces;
      if (!owner) return;
      const scope = await owner.nativeScope();
      const revision = scope.store.workspaces.selectionRevision();
      verifyScope = () => {
        scope.verify();
        if (revision !== scope.store.workspaces.selectionRevision()) throw new Error("Workspace selection changed.");
      };
      if (!scope.workspaceId) return;
      // Existing checkouts can time out during the enrollment proof. Only an absent selection means no workspace.
      const selection = await owner.desktopSelectedForManager(workspaceDeadline);
      workspaceDeadline.throwIfAborted();
      verifyScope();
      if (selection?.selected.id !== scope.workspaceId) throw new Error("Workspace proof unavailable.");
      const verifySelection = verifyScope;
      verifyScope = () => { verifySelection(); selection.verify(); };
      return selection;
    });
    let publish: ((checks: readonly SystemHealthCheck[]) => void) | undefined;
    void workspace.then(selection => {
      if (selection?.ready) publish = dependencies.workspaces?.prepareHealthObservation(selection.selected.id, selection.verify);
    }).catch(() => undefined);
    const boardHealth = check("board", () => {
      if (!home || !dependencies.boardEnabled) return observed("unconfigured");
      const readable = new HermesKanban({ home, executable, runtimeHome, releaseRoot, board }).canReadBoard();
      return observed(readable ? "ready" : "unavailable");
    });
    return Promise.all([
      check("manager", async () => {
        const status = await manager;
        return observed(status === "connected" ? "ready" : status);
      }),
      check("workers", async () => {
        const selection = await workspace;
        if (!selection || !dependencies.workers) return observed("unconfigured");
        if (!selection.ready) return observed("unavailable");
        const profile = selection.workerProfile();
        return observed(!profile ? "unconfigured" : dependencies.workers.matches(profile) ? "ready" : "unavailable");
      }),
      check("provider", async () => {
        const status = await manager;
        return observed(status === "unconfigured" ? "unconfigured" : "unverified");
      }),
      boardHealth,
      check("repositories", async () => {
        const selection = await workspace;
        if (!selection) return observed("unconfigured");
        if (!selection.ready) return observed("unavailable");
        const { registry, selected } = selection;
        const registered = registry.repositoriesFor(selected.id).flatMap(repository =>
          repository.checkouts.map(checkout => [repository.id, checkout.id] as const));
        if (!registered.length) return observed("unconfigured");
        if (registered.length > 24) return observed("unverified");
        const available = await Promise.all(registered.map(async ([repositoryId, checkoutId]) => {
          const checkout = registry.registeredCheckout(selected.id, repositoryId, checkoutId);
          if (!checkout?.checkoutAnchor || !checkout.repositoryAnchor) return false;
          const anchors = { ...checkout, checkoutAnchor: checkout.checkoutAnchor, repositoryAnchor: checkout.repositoryAnchor };
          const layout = await readGitLayout(checkout.path, ".git", [checkout.path], workspaceDeadline, anchors);
          return layout.checkoutAnchor === checkout.checkoutAnchor && layout.repositoryAnchor === checkout.repositoryAnchor;
        }));
        workspaceDeadline.throwIfAborted();
        selection.verify();
        return observed(available.every(Boolean) ? "ready" : "unavailable");
      }),
      check("worktrees", async () => {
        if (!dependencies.worktreesEnabled || !home) return observed("unconfigured");
        const selection = await workspace;
        if (!selection) return observed("unconfigured");
        if (!selection.ready) return observed("unavailable");
        const boardState = (await boardHealth).state;
        return observed(boardState === "ready" ? "unverified" : boardState);
      }),
      check("approvals", async () => {
        if (!dependencies.approvalsEnabled) return observed("unconfigured");
        const selection = await workspace;
        if (!selection) return observed("unconfigured");
        return observed(selection.ready && selection.checkActivityHistory() ? "ready" : "unavailable");
      }),
      check("metering", async () => {
        if (!dependencies.reportsEnabled) return observed("unconfigured");
        const preferences = (await readSettings(dependencies.settingsFile)).reports ?? defaultReportPreferences();
        return observed(preferences.collectionEnabled ? "ready" : "disabled");
      }),
      check("sync", () => lastSync(managedHome)),
    ]).then(checks => {
      try { verifyScope?.(); }
      catch {
        return checks.map(check => ["workers", "repositories", "worktrees", "approvals"].includes(check.id)
          ? { ...check, state: "unavailable" as const } : check);
      }
      try { publish?.(checks); }
      catch { /* The desktop still owns the live result when workspace evidence cannot be saved. */ }
      return checks;
    });
  }

  return async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url !== path) return false;
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" }).end();
      return true;
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      response.writeHead(403).end();
      return true;
    }
    current ??= inspect().finally(() => { current = undefined; });
    const checks = await current;
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify({ checks }));
    return true;
  };
}
