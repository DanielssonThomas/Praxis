import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OperationalStore } from "@praxis/state";
import { HostGaps, type HostGap } from "./host-gaps.js";

// Only fixed names go to disk. Never record URLs, query strings, bodies, headers or error text.
const services = new Set(["manager", "activity", "kanban", "overview", "workspaces", "desktop",
  "reports", "settings", "provider-investigation", "project-knowledge"]);
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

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
  function begin(service: string, method: string) {
    const operationId = randomUUID();
    let workspace;
    try {
      workspace = store.workspaces.snapshot().selected?.id;
    } catch {
      missed({ workspace: "", operationId, epoch, service, method, phase: "scope", outcome: "unknown", at: new Date().toISOString() });
      return;
    }
    if (!workspace) return;
    const identity = { workspace, operationId, epoch, service, method };
    function record(outcome: HostGap["outcome"], httpStatus?: number) {
      const at = new Date().toISOString();
      try { store.activityOperations.recordHostEvent(identity.workspace, operationId, epoch, service, method, outcome, httpStatus); }
      catch {
        missed({ ...identity, at, outcome, phase: outcome === "start" ? "begin" : "end",
          ...(httpStatus !== undefined && { httpStatus }) });
      }
    }
    record("start");
    return record;
  }
  function observe(request: IncomingMessage, response: ServerResponse) {
    const path = request.url?.split("?")[0];
    if (!path?.startsWith("/api/") || path === "/api/activity/operations") return;
    const route = path.split("/")[2] ?? "";
    const end = begin(services.has(route) ? route : "other", methods.has(request.method ?? "") ? request.method! : "other");
    if (!end) return;
    response.once("close", () => {
      if (!response.writableFinished) return end("interrupted");
      const streaming = String(response.getHeader("content-type")).match(/ndjson|event-stream/);
      end(response.statusCode >= 400 ? "failure" : streaming ? "unknown" : "success", response.statusCode);
    });
  }
  return { observe, background: (service: "hermes_usage" | "accounting" | "codex" | "worktrees" | "routine") =>
    begin(service, "BACKGROUND"), health, close: () => {
      try { flush(); } catch { console.warn("Host gap evidence could not be persisted before shutdown."); }
      close();
    } };
}
