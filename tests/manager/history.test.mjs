import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { managerForegroundFromEnv } from "../../packages/shell/dist/manager/foreground.js";
import { ManagerConversation } from "../../packages/shell/dist/manager/conversation.js";

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function fixture(t, scenario) {
  const root = await mkdtemp(join(tmpdir(), "praxis-history-"));
  const operator = "disposable-manager-history-operator";
  const calls = [];
  let credential = "disposable-native-manager-key";
  let workspace = "first";
  let host;
  const reset = () => {
    const conversation = new ManagerConversation(join(root, "settings.json.manager.sqlite"), "praxis-manager");
    const scope = { binding: "fixture", verify() {} };
    const generation = conversation.resetGeneration(scope.binding, conversation.current().id);
    assert.equal(conversation.reset({ key: "history-fixture", generation }, scope).kind, "completed");
  };
  const gateway = await listen(async (request, response) => {
    const path = request.url;
    calls.push({ path, method: request.method });
    const match = /^\/p\/praxis-manager\/api\/sessions\/([^/]+)\/messages\?/.exec(path);
    if (!match || request.method !== "GET") return response.writeHead(405).end();
    const status = (code, value) => response.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    const drop = () => {
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": "4096" });
      response.write('{"private":"incomplete');
      setImmediate(() => response.destroy());
    };
    if (scenario === "denied") return status(403, { reason: "private token" });
    if (scenario === "refused") return status(503, { reason: "private refusal" });
    if (scenario === "missing") return status(404, {});
    if (scenario === "bad-json") return response.writeHead(200).end("{");
    if (scenario === "redirect") return response.writeHead(302, { Location: "/other" }).end();
    if (scenario === "bad-encoding") return response.writeHead(200, { "Content-Encoding": "gzip" }).end("private invalid gzip");
    if (scenario === "throttled") return status(429, { reason: "private limits" });
    if (scenario === "malformed") return status(200, { private: "invalid" });
    if (scenario === "timeout") return;
    if (scenario === "changed-session" || scenario === "fresh-session") reset();
    if (scenario === "changed-owner") credential = "rotated";
    if (scenario === "changed-workspace") workspace = "other";
    if (scenario === "lost" || (calls.length === 1 && !["mismatch", "fresh-session", "repair"].includes(scenario))) return drop();
    if (scenario === "late-session") reset();
    if (scenario === "late-owner") credential = "rotated";
    if (scenario === "late-workspace") workspace = "other";
    const session_id = scenario === "mismatch" ? "unrelated" : match[1];
    return status(200, { session_id, pagination: { offset: 0, limit: 24, order: "latest", returned: 1 },
      data: [{ id: 1, role: "assistant", content: "Confirmed history " + calls.length }] });
  });
  const env = {
    PRAXIS_HERMES_ORIGIN: gateway.origin + "/p/praxis-manager",
    PRAXIS_HERMES_API_KEY: credential,
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
    PRAXIS_DESKTOP_HOST: "1",
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(async () => {
    try { await host?.close(); await gateway.close(); }
    finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  Object.assign(process.env, env);
  const scope = async () => {
    if (scenario.startsWith("repair")) throw new Error("private repair");
    const binding = workspace;
    return { binding, verify() { if (workspace !== binding) throw new Error("private scope"); } };
  };
  const activation = { binding: "fixture", apiKey: () => credential, eligible: async () => false,
    activate: async () => assert.fail("history cannot activate another Manager") };
  const routes = managerForegroundFromEnv(join(root, "settings.json"), undefined, undefined, undefined, undefined,
    undefined, scope, activation);
  host = await listen(async (request, response) => {
    if (!await routes.serve(request, response)) response.writeHead(404).end();
  });
  const read = async () => {
    const response = await fetch(host.origin + "/api/manager/turn", {
      headers: { Authorization: "Bearer " + operator, Origin: host.origin },
    });
    const body = await response.json();
    assert.doesNotMatch(JSON.stringify(body), /private|disposable|rotated/);
    assert.ok(calls.every(call => call.method === "GET" && call.path === calls[0].path));
    return { status: response.status, generation: response.headers.get("praxis-manager-generation"), body };
  };
  return { read, calls };
}

test("a dropped history body gets one fresh read of the same named session and no submission", async t => {
  const { read, calls } = await fixture(t, "once");
  const result = await read();
  assert.equal(result.status, 200);
  assert.match(result.generation, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.body.messages, [{ role: "assistant", text: "Confirmed history 2" }]);
  assert.equal(calls.length, 2);
  assert.deepEqual((await read()).body.messages, [{ role: "assistant", text: "Confirmed history 3" }]);
  assert.equal(calls.length, 3);
});

for (const [scenario, count, reason, status = 503] of [
  ["lost", 2, /history.*reconnect.*without resending/i],
  ["denied", 1, /access.*System health/i],
  ["refused", 1, /history.*reconnect.*without resending/i],
  ["malformed", 1, /verify.*history.*System health/i],
  ["bad-json", 1, /verify.*history.*System health/i],
  ["redirect", 1, /history.*reconnect.*without resending/i],
  ["bad-encoding", 1, /verify.*history.*System health/i],
  ["throttled", 1, /history.*reconnect.*without resending/i],
  ["repair-lost", 1, /changed.*reopen/i, 409],
  ["mismatch", 1, /verify.*history.*System health/i],
  ["changed-owner", 1, /changed.*reopen/i, 409], ["changed-workspace", 1, /changed.*reopen/i, 409],
  ["changed-session", 1, /changed.*reopen/i, 409], ["late-session", 2, /changed.*reopen/i, 409],
  ["fresh-session", 1, /changed.*reopen/i, 409],
  ["late-owner", 2, /changed.*reopen/i, 409], ["late-workspace", 2, /changed.*reopen/i, 409],
]) {
  test("history refuses stale content and gives safe recovery on " + scenario, async t => {
    const { read, calls } = await fixture(t, scenario);
    const result = await read();
    assert.equal(result.status, status);
    assert.equal(result.generation, null);
    assert.equal(result.body.messages, undefined);
    assert.equal(calls.length, count);
    assert.match(result.body.error, reason);
  });
}

test("history stays readable without reset authority while repairing a workspace", async t => {
  const { read, calls } = await fixture(t, "repair");
  const result = await read();
  assert.equal(result.status, 200);
  assert.equal(result.generation, null);
  assert.equal(result.body.messages[0].text, "Confirmed history 1");
  assert.equal(calls.length, 1);
});

test("no existing history remains an empty conversation without retry", async t => {
  const { read, calls } = await fixture(t, "missing");
  const result = await read();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.messages, []);
  assert.equal(calls.length, 1);
});

test("persistent history timeouts share one ten second request budget", { timeout: 18000 }, async t => {
  const { read, calls } = await fixture(t, "timeout");
  const start = performance.now();
  const result = await read();
  assert.ok(performance.now() - start < 13000);
  assert.equal(result.status, 503);
  assert.equal(calls.length, 2);
  assert.match(result.body.error, /reconnect.*without resending/i);
});
