import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSettings } from "@praxis/settings";
import { managerForegroundFromEnv } from "../../packages/shell/dist/manager/foreground.js";
import * as setup from "../../scripts/desktop/setup-mcp.mjs";

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("worker diagnostics distinguish denial, selection, malformed replies, timeout and transport", { timeout: 15_000 }, async t => {
  const calls = [];
  let mode;
  const endpoint = (await listen(t, async (request, response) => {
    if (request.method !== "POST") return response.writeHead(405).end();
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) return response.writeHead(202).end();
    const send = result => response.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "initialize") return send({ protocolVersion: params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    if (method === "tools/list") return send({ tools: ["inspect_workspace_worker_access", "list_workspace_workers",
      "inspect_workspace_worker"].map(name => ({ name, inputSchema: { type: "object" } })) });
    calls.push([method, params.name]);
    if (mode === "transport") return response.writeHead(503).end("private gateway error");
    if (mode === "permission") return response.writeHead(403).end("private refusal");
    if (mode === "slow") return;
    if (mode === "malformed") return send({ content: [], structuredContent: { workspaceId: "workspace_one", questions: { access: "made_up" } } });
    if (mode === "select") return send({ content: [], structuredContent: { selectionRequired: true } });
    if (mode === "other") return send({ content: [], structuredContent: { workspaceId: "workspace_two", questions: { access: "read_only" } } });
    send({ isError: true, content: [{ type: "text", text: "private token" }],
      structuredContent: { code: mode, message: "private diagnostic" } });
  })) + "/mcp";
  const observe = async () => ({ state: "current", evidence: { build: "a".repeat(64), instance: "b".repeat(64), pid: 3 } });
  for (const [kind, expected] of Object.entries({
    forbidden: /denied.*permission/i, permission: /denied.*permission/i, select: /select a workspace/i,
    other: /workspace changed/i, malformed: /invalid.*version/i, transport: /connection.*System health/i,
    unavailable: /worker access.*unavailable/i, slow: /timed out.*wait.*one at a time/i,
  })) {
    mode = kind;
    const entries = await setup.readManagedWorkerCatalog({ endpoint, observe, credential: "unused", workspaceId: "workspace_one" });
    assert.match(entries[0].description, expected, kind);
    assert.ok(entries.every(entry => !entry.available));
    assert.doesNotMatch(JSON.stringify(entries), /private|token|127\.0\.0\.1|unused|workspace_two/i);
    assert.deepEqual(calls.splice(0), [["tools/call", "inspect_workspace_worker_access"]]);
  }
});

test("unobserved, occupied, replaced and incompatible service owners never receive a catalog credential", async t => {
  let sent = 0;
  const endpoint = (await listen(t, (_, response) => { sent++; response.writeHead(500).end(); })) + "/mcp";
  for (const state of ["absent", "blocked", "legacy", "stale", "starting", "current"]) {
    const tools = await setup.readManagedWorkerCatalog({ endpoint, credential: "unused", observe: async () => ({ state }) });
    assert.equal(tools.length, 2);
    assert.ok(tools.every(tool => !tool.available));
    assert.match(tools[0].description, /System health|reconnect/i);
    assert.doesNotMatch(JSON.stringify(tools), /unused|127\.0\.0\.1/);
  }
  assert.equal(sent, 0);
});

test("Manager tools include scoped discovery separately from the native toolsets, with no reset or launch", async t => {
  const root = await mkdtemp(join(tmpdir(), "praxis-manager-discovery-"));
  const settings = join(root, "settings.json");
  const config = defaultSettings();
  await writeFile(settings, JSON.stringify({ ...config, manager: { ...config.manager, profile: "praxis-manager" } }));
  const seen = [];
  let owner = "original";
  const gateway = await listen(t, (request, response) => {
    seen.push([request.method, request.url]);
    if (seen.length === 3) owner = "replacement";
    const entry = name => ({ name, enabled: true, configured: true, description: "native" });
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      data: [entry("hermes-cli"), entry("Praxis worker discovery")],
    }));
  });
  const operator = "local-operator-fixture-credential-32bytes";
  const env = { PRAXIS_HERMES_ORIGIN: gateway + "/p/praxis-manager", PRAXIS_HERMES_API_KEY: "fixture-local-key",
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex") };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  let checks = 0;
  let workspaceId = "workspace_original";
  const scope = async () => {
    const captured = workspaceId;
    return { binding: "fixture", handover: { workspaceId: captured },
      verify: () => { if (workspaceId !== captured) throw new Error("workspace changed"); } };
  };
  const read = async (expected) => {
    assert.equal(expected, "workspace_original");
    checks++;
    if (checks === 3) return [{ name: "Praxis worker questions", available: owner === "original", description: owner }];
    if (checks === 2) {
      workspaceId = "workspace_other";
      return [{ name: "Praxis worker questions", available: true, description: "Previous grant" }];
    }
    return [{ name: "Praxis worker discovery", available: false, description: "Reconnect and refresh." }];
  };
  const manager = managerForegroundFromEnv(settings, undefined, undefined, undefined, undefined, undefined,
    scope, undefined, undefined, read);
  const host = await listen(t, (req, res) => manager.serve(req, res));
  const tools = credential => fetch(host + "/api/manager/catalog/tools", {
    headers: { authorization: "Bearer " + credential, origin: host },
  });
  assert.equal((await tools("wrong")).status, 401);
  assert.equal(checks, 0);
  const result = await tools(operator);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), [
    { name: "Praxis worker discovery", available: false, description: "Reconnect and refresh." },
    { name: "hermes-cli", available: true, description: "native" },
  ]);
  assert.equal(checks, 1);
  assert.deepEqual(seen, [["GET", "/p/praxis-manager/v1/toolsets"]]);
  const switched = await tools(operator);
  assert.equal(switched.status, 200);
  const items = await switched.json();
  assert.ok(items.some(item => item.name === "Praxis worker questions" && !item.available && /workspace.*\/tools/i.test(item.description)));
  assert.doesNotMatch(JSON.stringify(items), /Previous grant/);
  workspaceId = "workspace_original";
  // During the next native catalog read, the previous owner retires before Hermes responds.
  const afterReplacement = await tools(operator);
  const questionEntry = (await afterReplacement.json()).find(item => item.name === "Praxis worker questions");
  assert.deepEqual(questionEntry, { name: "Praxis worker questions", available: false, description: "replacement" });
});
