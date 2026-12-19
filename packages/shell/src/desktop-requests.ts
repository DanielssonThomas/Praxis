import type { IncomingMessage, ServerResponse } from "node:http";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import type { workspaceRoutesFromEnv } from "./workspace/index.js";

export function desktopRequestRoutes(workspaces: ReturnType<typeof workspaceRoutesFromEnv>,
  digest = process.env.PRAXIS_OPERATOR_TOKEN_DIGEST) {
  if (!digest || !workspaces) return;
  const guard = localOperatorGuard(digest);
  return async (request: IncomingMessage, response: ServerResponse) => {
    const native = request.url === "/api/desktop/requests/native";
    if (!native && request.url !== "/api/desktop/requests") return false;
    const send = (code: number, data: object) => {
      response.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(data));
      return true;
    };
    const refusal = guard(request);
    if (refusal) return send(refusal.status, { error: refusal.error });
    if (request.method !== "POST") return send(405, { error: "Send a desktop review request." });
    try {
      const input = await readOperatorJson(request, 2048).catch(() => undefined);
      const scope = await workspaces.nativeScope();
      scope.verify();
      const result = scope.store.desktopRequests.exchange(input, scope.workspaceId, "operator", native);
      if (result.kind === "ok") return send(200, result.value);
      if (result.kind === "full") return send(429, { error: "Review existing desktop requests before adding another." });
      if (result.kind === "invalid") return send(400, { error: "Check the desktop action and identifiers. Keep private choices on the desktop." });
      return send(409, { error: "The workspace, review or outcome changed. Inspect the original desktop request." });
    } catch {
      return send(503, { error: "Desktop review unavailable. Open System health and reconnect before checking the request." });
    }
  };
}
