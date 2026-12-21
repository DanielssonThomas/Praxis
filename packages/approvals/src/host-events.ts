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
  const pending = new Map<string, { lost: number; gaps: HostGap[] }>();
  const open = () => ledger ??= new HostGaps(database);
  function close() {
    try { ledger?.close(); } catch { /* Reopen on the next read. */ }
    ledger = undefined;
  }
  let pendingRetry: ReturnType<typeof setTimeout> | undefined;
  function flush(target?: HostGaps) {
    for (const [workspace, { gaps, lost }] of pending) {
      (target ?? open()).recordBatch(gaps, lost);
      pending.delete(workspace);
    }
  }
  function retryGaps(pause = 50) {
    pendingRetry = undefined;
    if (stopping || !pending.size) return;
    try { flush(); } catch {
      close();
      pendingRetry = setTimeout(() => retryGaps(Math.min(5_000, pause * 2)), pause);
      pendingRetry.unref();
    }
  }
  function saveRemaining() {
    try { flush(); } catch {
      // The independent ledger can still be locked when the desktop must exit.
      // Keep just the same bounded, validated batch for the next host to import.
      try {
        const fallback = new HostGaps(database + ".pending");
        try { flush(fallback); } finally { fallback.close(); }
      } catch { console.warn("Host gap evidence could not be persisted before shutdown."); }
    }
  }
  function missed(gap: HostGap) {
    // Match the durable per-workspace window even when both writers are contended.
    const first = !pending.size;
    const batch = pending.get(gap.workspace) ?? { gaps: [], lost: 0 };
    if (batch.gaps.length === 100) batch.gaps.shift();
    batch.gaps.push(gap);
    batch.lost++;
    pending.set(gap.workspace, batch);
    if (first && !pendingRetry) retryGaps();
  }
  function health(workspace: string) {
    try {
      flush();
      const scoped = open().read(workspace);
      const unscoped = open().read("").lost;
      return { epoch, lost: scoped.lost + unscoped, gaps: scoped.gaps,
        unscoped, truncated: scoped.lost > scoped.gaps.length, durability: "available" };
    } catch {
      close();
      const scoped = pending.get(workspace);
      const gaps = scoped?.gaps.slice().reverse() ?? [];
      const unscoped = pending.get("")?.lost ?? 0;
      return { epoch, lost: (scoped?.lost ?? 0) + unscoped, gaps, unscoped, truncated: true,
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

  type Observation = HostGap & { workspace: Parameters<typeof store.activityOperations.recordHostEvent>[0] };
  // Capture the original workspace, time and outcome before releasing the HTTP callback.
  // A single queue also prevents a later response or job from overtaking a contended start.
  const queue: { event: Observation; until: number; done: () => void }[] = [];
  let retry: ReturnType<typeof setTimeout> | undefined;
  function persist(event: Observation): boolean {
    try {
      store.withoutBusyWait(() => store.activityOperations.recordHostEvent(event.workspace, event.operationId,
        event.epoch, event.service, event.method, event.outcome, event.httpStatus, event.at));
      return true;
    } catch (error) {
      event.category = category(error);
      return false;
    }
  }
  function contended(event: Observation) {
    return event.category === "busy" || event.category === "locked";
  }
  function resume(pause = 20) {
    clearTimeout(retry);
    retry = undefined;
    while (queue.length) {
      const { event, until, done } = queue[0];
      if (!persist(event)) {
        const remaining = until - performance.now();
        if (!stopping && contended(event) && remaining > 0) {
          retry = setTimeout(() => resume(Math.min(250, pause * 2)), Math.min(remaining, pause));
          return;
        }
        missed(event);
      }
      queue.shift();
      done();
    }
  }
  function append(event: Observation): void | Promise<void> {
    if (!queue.length) {
      if (persist(event)) return;
      if (stopping || !contended(event)) return missed(event);
    } else {
      event.category = queue[0].event.category;
    }
    if (queue.length >= 256) {
      // A newer overflow marker must never be recorded ahead of an older queued one.
      const oldest = queue.shift()!;
      missed(oldest.event);
      oldest.done();
    }
    return new Promise<void>(done => {
      queue.push({ event, until: performance.now() + 8_000, done });
      retry ??= setTimeout(() => resume(40), 20);
    });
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
      await append({ ...identity, workspace: scope, at: new Date().toISOString(), outcome,
        phase: outcome === "start" ? "begin" : "end" });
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
    clearTimeout(pendingRetry);
    // The server can close before the final response close callbacks run.
    // Record the last confirmed state while the original store is still open.
    for (const finish of pendingResponses) finish();
    resume();
    await Promise.allSettled(active.values());
    const until = performance.now() + 250;
    while (pending.size) {
      try { flush(); }
      catch (error) {
        close();
        if (!["busy", "locked"].includes(category(error)) || performance.now() >= until) break;
        await delay(20);
      }
    }
    if (pending.size) saveRemaining();
  }

  function begin(service: string, method: string) {
    const operationId = randomUUID();
    let workspace;
    try {
      workspace = store.withoutBusyWait(() => store.workspaces.snapshot().selected?.id);
    } catch (error) {
      missed({ category: category(error), workspace: "", operationId, epoch, service, method, phase: "scope", outcome: "unknown", at: new Date().toISOString() });
      return;
    }
    if (!workspace) return;
    const identity = { workspace, operationId, epoch, service, method };
    function record(outcome: HostGap["outcome"], httpStatus?: number) {
      void append({ ...identity, at: new Date().toISOString(), outcome, phase: outcome === "start" ? "begin" : "end",
        ...(httpStatus !== undefined && { httpStatus }) });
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
      stopping = true;
      clearTimeout(retry);
      clearTimeout(pendingRetry);
      // A caller closing without an asynchronous drain cannot guarantee another store write.
      for (const { event, done } of queue.splice(0)) {
        missed(event);
        done();
      }
      saveRemaining();
      close();
    } };
}
