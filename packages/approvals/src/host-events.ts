import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { OperationalStoreError, type OperationalStore } from "@praxis/state";
import { HostGaps, type HostGap } from "./host-gaps.js";

// Only fixed names go to disk. Never record URLs, query strings, bodies, headers or error text.
const services = new Set(["manager", "activity", "kanban", "overview", "workspaces", "desktop",
  "reports", "settings", "provider-investigation", "project-knowledge"]);
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

// Extended SQLite result codes carry the primary code in the low byte.
function category(error: unknown): NonNullable<HostGap["category"]> {
  const cause = error instanceof OperationalStoreError ? error.cause : error;
  if (!(cause instanceof Error) || !("errcode" in cause) || typeof cause.errcode !== "number") return "unknown";
  switch (cause.errcode & 255) {
    case 5: return "busy";
    case 6: return "locked";
    case 8: return "readonly";
    case 10: return "io";
    case 13: return "full";
    case 19: return "constraint";
    default: return "unknown";
  }
}

export function hostEvents(store: OperationalStore, database: string) {
  const epoch = randomUUID();
  let ledger: HostGaps | undefined;
  const pending: HostGap[] = [];
  const overflow = new Map<string, number>();
  const open = () => ledger ??= new HostGaps(database);
  function close() {
    try { ledger?.close(); } catch { /* Reopen on the next read. */ }
    ledger = undefined;
  }
  function flush() {
    while (pending.length) {
      open().record(pending[0]);
      pending.shift();
    }
  }
  function missed(gap: HostGap) {
    // Both stores may be unwritable. Never let diagnostics fail the original request.
    if (pending.length >= 100) {
      const dropped = pending.shift()!;
      overflow.set(dropped.workspace, (overflow.get(dropped.workspace) ?? 0) + 1);
    }
    pending.push(gap);
    try { flush(); } catch { close(); }
  }
  function health(workspace: string) {
    const dropped = (overflow.get(workspace) ?? 0) + (overflow.get("") ?? 0);
    try {
      flush();
      const scoped = open().read(workspace);
      const unscoped = open().read("").lost;
      return { epoch, lost: scoped.lost + unscoped + dropped, gaps: scoped.gaps,
        unscoped, truncated: scoped.lost > scoped.gaps.length || dropped > 0,
        durability: dropped ? "unavailable" : "available" };
    } catch {
      close();
      const gaps = pending.filter(g => g.workspace === workspace).reverse();
      const unscoped = pending.filter(g => !g.workspace).length;
      return { epoch, lost: gaps.length + unscoped + dropped, gaps, unscoped, truncated: true,
        durability: "unavailable" };
    }
  }
  // Retry only SQLite observations. The operation itself runs exactly once.
  async function attempt<T>(write: () => T): Promise<T> {
    const deadline = performance.now() + 8_000;
    let pause = 20;
    for (;;) {
      try { return store.withoutBusyWait(write); }
      catch (error) {
        const reason = category(error);
        const remaining = deadline - performance.now();
        if ((reason !== "busy" && reason !== "locked") || stopping || remaining <= 0) throw error;
        await delay(Math.min(pause, remaining));
        pause = Math.min(250, pause * 2);
      }
    }
  }

  async function background(service: Service) {
    const operationId = randomUUID();
    const identity = { operationId, epoch, service, method: "BACKGROUND" };
    const workspace = await attempt(() => store.workspaces.snapshot().selected?.id).catch(error => {
      missed({ ...identity, workspace: "", phase: "scope", outcome: "unknown",
        category: category(error), at: new Date().toISOString() });
    });
    if (!workspace) return;
    const scope = workspace;
    async function record(outcome: HostGap["outcome"]) {
      const at = new Date().toISOString();
      try {
        await attempt(() => store.activityOperations.recordHostEvent(scope, operationId, epoch,
          identity.service, identity.method, outcome, undefined, at));
      } catch (error) {
        missed({ ...identity, workspace: scope, at, outcome, phase: outcome === "start" ? "begin" : "end",
          category: category(error) });
      }
    }
    await record("start");
    return (outcome: "success" | "failure" | "interrupted") => record(outcome);
  }

  type Service = "routine" | "hermes_usage" | "accounting" | "codex" | "worktrees";
  const active = new Map<Service, Promise<void>>();
  const pendingResponses = new Set<() => void>();
  let stopping = false;

  async function observeJob(service: Service, run: () => unknown) {
    const finish = await background(service);
    if (stopping) return finish?.("interrupted");
    let outcome: "success" | "failure" = "success";
    try { await run(); }
    catch {
      outcome = "failure";
      console.warn(`Praxis background job unavailable: ${service}.`);
    }
    await finish?.(outcome);
  }

  function runBackground(service: Service, run: () => unknown) {
    if (stopping) return Promise.resolve();
    const previous = active.get(service);
    if (previous) return previous;
    const job = observeJob(service, run).finally(() => active.delete(service));
    active.set(service, job);
    return job;
  }

  async function drain() {
    // Desktop allows two seconds to close. Stop waiting on locks and save gaps.
    stopping = true;
    // The server can close before the final response close callbacks run.
    // Record the last confirmed state while the original store is still open.
    for (const finish of pendingResponses) finish();
    await Promise.allSettled(active.values());
  }

  function begin(service: string, method: string) {
    const operationId = randomUUID();
    let workspace;
    try {
      workspace = store.workspaces.snapshot().selected?.id;
    } catch (error) {
      missed({ category: category(error), workspace: "", operationId, epoch, service, method, phase: "scope", outcome: "unknown", at: new Date().toISOString() });
      return;
    }
    if (!workspace) return;
    const identity = { workspace, operationId, epoch, service, method };
    function record(outcome: HostGap["outcome"], httpStatus?: number) {
      const at = new Date().toISOString();
      const write = () => store.activityOperations.recordHostEvent(identity.workspace, operationId, epoch, service, method, outcome, httpStatus, at);
      try {
        if (stopping) store.withoutBusyWait(write);
        else write();
      }
      catch (error) {
        missed({ category: category(error), ...identity, at, outcome, phase: outcome === "start" ? "begin" : "end",
          ...(httpStatus !== undefined && { httpStatus }) });
      }
    }
    record("start");
    return record;
  }
  function observe(request: IncomingMessage, response: ServerResponse) {
    const path = request.url?.split("?")[0];
    if (stopping || !path?.startsWith("/api/") || path === "/api/activity/operations") return;
    const route = path.split("/")[2] ?? "";
    const end = begin(services.has(route) ? route : "other", methods.has(request.method ?? "") ? request.method! : "other");
    if (!end) return;
    const finish = () => {
      if (!pendingResponses.delete(finish)) return;
      response.off("close", finish);
      if (!response.writableFinished) return end("interrupted");
      const streaming = String(response.getHeader("content-type")).match(/ndjson|event-stream/);
      end(response.statusCode >= 400 ? "failure" : streaming ? "unknown" : "success", response.statusCode);
    };
    pendingResponses.add(finish);
    response.once("close", finish);
  }
  return { observe, runBackground, background, drain, health, close: () => {
      try { flush(); } catch { console.warn("Host gap evidence could not be persisted before shutdown."); }
      close();
    } };
}
