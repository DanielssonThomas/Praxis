import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import type { ReadManagerResetScope } from "./manager-reset.js";

const path = "/api/manager/dispatcher-transfer";
const approval = z.strictObject({
  approved: z.literal(true),
  id: z.string().regex(/^[a-f0-9]{64}$/),
  proof: z.string().regex(/^[a-f0-9]{64}$/),
});

export type DesktopDispatcherTransfer = (
  scope: Awaited<ReturnType<ReadManagerResetScope>>,
  request?: { id: string; proof: string },
) => Promise<({ status: "review" | "pending"; id: string; proof: string } | { status: "complete" }) & {
  verifiedWorkerRuntime?: true;
}>;

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

export function dispatcherTransferRoutes(digest?: string, readScope?: ReadManagerResetScope, transfer?: DesktopDispatcherTransfer) {
  const authorize = digest && localOperatorGuard(digest);
  return async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url !== path) return false;
    if (!authorize || !readScope || !transfer) {
      send(response, 404, { error: "This setup has no managed dispatcher transfer." });
      return true;
    }
    const denied = authorize(request);
    if (denied) {
      send(response, denied.status, { error: denied.error });
      return true;
    }
    if (request.method !== "GET" && request.method !== "POST") {
      response.writeHead(405, { Allow: "GET, POST" }).end();
      return true;
    }
    let approved: { id: string; proof: string } | undefined;
    if (request.method === "POST") {
      const result = approval.safeParse(await readOperatorJson(request, 1024).catch(() => undefined));
      if (!result.success) {
        send(response, 400, { error: "Review and explicitly approve this exact dispatcher transfer." });
        return true;
      }
      approved = { id: result.data.id, proof: result.data.proof };
    }
    try {
      const scope = await readScope();
      if (!scope.handover) throw new Error("No proved selected workspace.");
      scope.verify();
      send(response, 200, await transfer(scope, approved));
    } catch {
      send(response, 409, { error: "The dispatcher transfer could not proceed. Check the selected workspace and wait for both Hermes profiles and all prepared work to settle. Refresh the review before retrying." });
    }
    return true;
  };
}
