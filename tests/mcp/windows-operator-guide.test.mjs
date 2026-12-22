import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createWorkspaceSchema, operatorForecastEditSchema, ticketIntakeRequestSchema } from "@praxis/contracts";
import { knowledgeConfirmSchema, knowledgeRefreshSchema } from "@praxis/mcp";
import { displayThemeSchema } from "@praxis/settings";
import { createServer } from "../../scripts/desktop/codex-mcp.mjs";

const read = file => readFileSync(new URL("../../docs/mcp/" + file, import.meta.url), "utf8");

function examples() {
  const guide = read("windows-operator.md");
  const calls = [...guide.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(([, text]) => JSON.parse(text));
  const byName = new Map(calls.map(call => [call.operation, call]));
  assert.equal(byName.size, calls.length, "each operation needs an unambiguous example");
  return byName;
}

test("the operator inventory points to the Windows walkthrough and evidence", () => {
  const index = read("operations.md");
  assert.ok(!index.includes("### Remaining client work"), "installed trials are still described as future work");
  assert.ok(index.includes("](windows-operator.md)"));
  const guide = read("windows-operator.md");
  assert.ok(guide.includes("](coverage.md)"));
  assert.match(guide, /\/commit\/[a-f0-9]{40}\)/);
});

test("workspace selection checks the reviewed workspace before sending only the destination ID", async t => {
  const example = examples().get("workspaces/select");
  assert.notEqual(example.workspaceId, example.input.id);
  let selected = example.workspaceId;
  const sent = [];
  const server = createServer(createRequire(import.meta.url), async () => async (path, body) => {
    if (path === "workspaces") return { selected: { id: selected } };
    sent.push({ path, body });
    return { selected: { id: body.id } };
  });
  const client = new Client({ name: "operator-guide", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const select = () => client.callTool({ name: "operate", arguments: example });
  assert.ok(!(await select()).isError);
  selected = example.input.id;
  assert.equal((await select()).isError, true);
  assert.deepEqual(sent, [{ path: "workspaces/select", body: { id: selected } }]);
});

test("operator examples use the original discovery, knowledge, ticket and forecast identities", () => {
  const calls = examples();
  const input = name => calls.get(name).input;
  createWorkspaceSchema.parse(input("workspaces/create"));
  const workspaceId = input("workspaces/select").id;
  for (const [name, call] of calls) {
    if (name === "workspaces/select" || name === "workspaces/create") continue;
    assert.equal(call.workspaceId, workspaceId);
    if ("workspaceId" in call.input) assert.equal(call.input.workspaceId, workspaceId);
  }
  const scan = input("workspaces/discovery/scan");
  const register = input("workspaces/discovery/register");
  assert.equal(scan.id, workspaceId);
  assert.equal(register.id, scan.id);
  assert.equal(register.scanId, scan.scanId);
  const scope = knowledgeRefreshSchema.parse(input("project-knowledge/refresh"));
  const { factId, fingerprint, ...confirmation } = knowledgeConfirmSchema.parse(input("project-knowledge/confirm"));
  assert.deepEqual(confirmation, scope);
  const { requestId, title, requirements } = ticketIntakeRequestSchema.parse(input("kanban/intake"));
  const digest = createHash("sha256").update(JSON.stringify([workspaceId, requestId, title, requirements])).digest("hex");
  assert.deepEqual(input("kanban/intake-recovery"), { action: "recover", workspaceId, requestId, digest });
  assert.notEqual(operatorForecastEditSchema.parse(input("kanban/forecast")).requestId, requestId);
  displayThemeSchema.parse(input("settings/theme").theme);
});
