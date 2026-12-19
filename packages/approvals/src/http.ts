import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { eventIdSchema, operationIdSchema, workspaceIdSchema } from "@praxis/contracts";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { mcpAuthoritySchema } from "@praxis/mcp";
import { OperationalStore, OperationalStoreError } from "@praxis/state";
import { z } from "zod";
import { hostEvents } from "./host-events.js";
import { ApprovalError, ApprovalService } from "./index.js";
import type { TaskDelegation } from "./models/approvals.model.js";

const inspectInput = z.strictObject({ requestId: eventIdSchema });
const route = "/api/activity";
const readRoute = `${route}/observe-read`;
const operationsRoute = `${route}/operations`;
const routes = new Set([route, `${route}/inspect`, `${route}/decision`, readRoute, operationsRoute]);
const recentOperations = z.strictObject({ operationId: operationIdSchema.nullish() });
const operationsInput = z.union([recentOperations, recentOperations.extend({
  workspaceId: workspaceIdSchema, after: z.int().nonnegative(), limit: z.int().min(1).max(50), source: z.literal("host").optional(),
  latest: z.literal(true).optional(),
}).refine(value => !value.latest || (value.source === "host" && value.after === 0 && !value.operationId))]);
const readInput = z.strictObject({ feature: z.enum(["manager_skills", "preparation_preference"]),
  operationId: operationIdSchema, workspaceId: workspaceIdSchema.nullable(), attempt: z.int().positive(),
  phase: z.enum(["begin", "success", "unavailable"]) });

function observeRead(store: OperationalStore, value: unknown) {
  const parsed = readInput.safeParse(value);
  if (!parsed.success) throw new ApprovalError("invalid_input", "Invalid read observation.");
  const { feature, operationId, attempt, phase, workspaceId } = parsed.data;
  if (!operationId.startsWith(`operation_${feature}_`)) throw new ApprovalError("invalid_input", "Invalid read identity.");
  const selected = store.workspaces.snapshot().selected?.id ?? null;
  const first = phase === "begin" && attempt === 1;
  if (first ? workspaceId !== null : !workspaceId || workspaceId !== selected) {
    throw new ApprovalError("invalidated", "The workspace selection changed.");
  }
  if (selected === null) return null;
  const kind = phase === "begin" ? (first ? "start" : "recovery") : phase === "success" ? "success" : "failure";
  store.activityOperations.append({ schemaVersion: 1, workspaceId: selected, operationId, attempt,
    occurredAt: new Date().toISOString(), kind, stage: feature === "manager_skills" ? "discovery" : "preparation",
    changedState: kind === "success" ? "completed" : kind === "failure" ? "unchanged" : "running",
    impact: kind === "failure" ? "work_delayed" : kind === "success" ? "result_available" : "informational",
    nextAction: kind === "failure" ? "retry" : kind === "success" ? "none" : "wait",
    ...(kind === "failure" ? { details: { reason: "unavailable" } } : {}) });
  return selected;
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

export async function readOperatorJson(request: IncomingMessage, byteLimit = 4_096): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ApprovalError("invalid_input", "Send the request as JSON.");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > byteLimit) {
      request.resume();
      throw new ApprovalError("invalid_input", "The request is too large.");
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApprovalError("invalid_input", "The request must contain valid JSON.");
  }
}

export function localOperatorGuard(digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Configure a lowercase SHA-256 operator token digest.");
  const expected = Buffer.from(digest, "hex");
  return (request: IncomingMessage): { status: number; error: string } | undefined => {
    const local = new URL(`http://127.0.0.1:${request.socket.localPort}`);
    const sameOrigin = request.headers.origin === local.origin;
    if (request.socket.localAddress !== "127.0.0.1" || request.headers.host !== local.host
      || (!sameOrigin && (request.method === "POST" || request.headers.origin !== undefined))) {
      return { status: 403, error: "Use the local Praxis operator interface." };
    }
    const token = /^Bearer ([A-Za-z0-9._~-]{32,256})$/i.exec(request.headers.authorization ?? "")?.[1];
    if (!token || !timingSafeEqual(createHash("sha256").update(token).digest(), expected)) {
      return { status: 401, error: "An operator credential is required." };
    }
  };
}

export async function approvalRoutesFromEnv(taskDelegation?: TaskDelegation, managerApiKey?: () => string) {
  const digest = process.env.PRAXIS_OPERATOR_TOKEN_DIGEST;
  const authorityFile = process.env.PRAXIS_MCP_CONFIG_FILE;
  const origin = process.env.PRAXIS_HERMES_ORIGIN;
  const apiKey = process.env.PRAXIS_HERMES_API_KEY;
  if (digest === undefined || (!origin && !apiKey)) return;
  if (!authorityFile || !origin || !apiKey) {
    throw new Error("Configure the operator token digest, MCP authority file and local Hermes credentials for activity.");
  }

  const operator = localOperatorGuard(digest);
  const load = async () => mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile, "utf8")));
  const initial = await load();
  const runtime = new HermesRuntime({ origin, apiKey: managerApiKey ?? apiKey });
  const store = new OperationalStore(initial.database);
  const journal = hostEvents(store, initial.database);
  const loadGrants = async () => {
    const config = await load();
    if (config.database !== initial.database || config.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new Error("The approval authority configuration is unavailable.");
    }
    return config.grants;
  };
  const service = new ApprovalService({ store, runtime, loadGrants, taskDelegation });
  const routineTimer = setInterval(() => {
    void journal.runBackground("routine", () => service.advanceRoutine());
  }, 1_000);
  routineTimer.unref();

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const path = request.url ?? "";
    if (!routes.has(path)) return false;

    const denied = operator(request);
    if (denied !== undefined) {
      send(response, denied.status, { error: denied.error });
      return true;
    }

    try {
      if (path === route && request.method === "GET") {
        send(response, 200, await service.list());
      } else if (path === readRoute && request.method === "POST") {
        const value = await readOperatorJson(request);
        await loadGrants();
        send(response, 200, observeRead(store, value));
      } else if (path === operationsRoute && request.method === "POST") {
        const input = operationsInput.safeParse(await readOperatorJson(request));
        if (!input.success) throw new ApprovalError("invalid_input", "Supply a valid operation ID.");
        await loadGrants();
        const workspaceId = store.workspaces.snapshot().selected?.id ?? null;
        if ("after" in input.data) {
          if (workspaceId !== input.data.workspaceId) {
            send(response, 409, { error: "Workspace changed during replay." });
            return true;
          }
          const { after, limit, operationId } = input.data;
          if (input.data.source === "host") {
            send(response, 200, { workspaceId, ...journal.health(workspaceId),
              ...store.activityOperations.hostEvents(workspaceId, after, limit, input.data.latest) });
            return true;
          }
          const scope = { workspaceId, ...(operationId && { operationId }) };
          // Other workspaces can occupy intervening sequence numbers.
          const gap = after > 0 && store.activityOperations.replay({ ...scope, after: after - 1, limit: 1 })[0]?.sequence !== after;
          const rows = store.activityOperations.replay({ ...scope, after: gap ? 0 : after, limit: limit + 1 });
          send(response, 200, { workspaceId, gap, more: rows.length > limit,
            operations: rows.slice(0, limit).map(row => ({ ...row, sequence: String(row.sequence) })) });
          return true;
        }
        const operations = workspaceId
          ? store.activityOperations.recent(workspaceId, input.data.operationId ?? undefined)
            .map(({ sequence, ...record }) => ({ ...record, sequence: String(sequence) }))
          : [];
        send(response, 200, { workspaceId, operations });
      } else if (path === `${route}/inspect` && request.method === "POST") {
        const input = inspectInput.safeParse(await readOperatorJson(request));
        if (!input.success) throw new ApprovalError("invalid_input", "Supply an exact action request ID.");
        send(response, 200, await service.inspect(input.data.requestId));
      } else if (path === `${route}/decision` && request.method === "POST") {
        send(response, 200, await service.decide(await readOperatorJson(request)));
      } else {
        response.setHeader("Allow", path === route ? "GET" : "POST");
        send(response, 405, { error: "This activity route does not support that method." });
      }
    } catch (error) {
      if (path === readRoute && error instanceof OperationalStoreError && error.code === "identity_conflict") {
        send(response, 409, { error: "Read attempt no longer current." });
      } else if (error instanceof ApprovalError) {
        const status = error.code === "invalid_input" ? 400 : error.code === "not_found" ? 404 : 409;
        send(response, status, { error: error.message, code: error.code });
      } else {
        send(response, 503, { error: "The local activity service is unavailable." });
      }
    }
    return true;
  }

  return {
    async close() {
      clearInterval(routineTimer);
      await journal.drain();
      journal.close();
      store.close();
    },
    list: () => service.list(),
    inspect: (id: unknown) => service.inspect(id),
    decide: (input: unknown, authorize: () => void) => service.decide(input, authorize),
    observe: (request: IncomingMessage, response: ServerResponse) => {
      if (!operator(request)) journal.observe(request, response);
    },
    runBackground: journal.runBackground,
    serve,
  };
}
