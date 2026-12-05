import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";

const route = "/api/manager/dispatcher-transfer";
const token = "local-dispatcher-operator-testing-only";
const id = "b".repeat(64), proof = "c".repeat(64);

test("only the local operator can review and approve the selected workspace transfer", async () => {
  const { dispatcherTransferRoutes } = await import("../packages/shell/dist/manager-dispatcher-transfer.js");
  let scopeProved = true;
  const calls = [];
  const handle = dispatcherTransferRoutes(createHash("sha256").update(token).digest("hex"),
    async () => ({ binding: "a".repeat(64), handover: { workspaceId: "workspace_fixture" }, verify() {
      if (!scopeProved) throw Error("Scope changed");
    } }),
    async (scope, request) => {
      scope.verify();
      calls.push(request);
      return request ? { status: "complete" } : { status: "review", id, proof };
    });
  const server = createServer((request, response) => void handle(request, response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    assert.equal((await fetch(origin + route)).status, 401);
    const auth = { Authorization: "Bearer " + token };
    const approved = { method: "POST", headers: { ...auth, Origin: origin, "Content-Type": "application/json" } };
    assert.deepEqual(await (await fetch(origin + route, { headers: auth })).json(), { status: "review", id, proof });
    assert.equal((await fetch(origin + route, { ...approved, headers: { ...approved.headers, Origin: "http://127.0.0.1:1" },
      body: JSON.stringify({ approved: true, id, proof }) })).status, 403);
    assert.equal((await fetch(origin + route, { ...approved, body: JSON.stringify({ approved: false, id, proof }) })).status, 400);
    scopeProved = false;
    assert.equal((await fetch(origin + route, { ...approved, body: JSON.stringify({ approved: true, id, proof }) })).status, 409);
    scopeProved = true;
    assert.deepEqual(await (await fetch(origin + route, { ...approved, body: JSON.stringify({ approved: true, id, proof }) })).json(), { status: "complete" });
    assert.deepEqual(calls, [undefined, { id, proof }]);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
