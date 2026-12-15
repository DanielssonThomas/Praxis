import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OperationalStore } from "@praxis/state";

// Only fixed names go to disk. Never record URLs, query strings, bodies, headers or error text.
const services = new Set(["manager", "activity", "kanban", "overview", "workspaces", "desktop",
  "reports", "settings", "provider-investigation", "project-knowledge"]);
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export function hostEvents(store: OperationalStore) {
  const epoch = randomUUID();
  let lost = 0;
  function begin(service: string, method: string) {
    try {
      const workspace = store.workspaces.snapshot().selected?.id;
      if (!workspace) return;
      const operation = randomUUID();
      store.activityOperations.recordHostEvent(workspace, operation, epoch, service, method, "start");
      return (outcome: "success" | "failure" | "interrupted" | "unknown", status?: number) => {
        try { store.activityOperations.recordHostEvent(workspace, operation, epoch, service, method, outcome, status); }
        catch { lost++; }
      };
    } catch { lost++; return; }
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
    begin(service, "BACKGROUND"), health: () => ({ epoch, lost }) };
}
