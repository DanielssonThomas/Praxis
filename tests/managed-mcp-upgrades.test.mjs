import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSettings } from "@praxis/settings";
import { newConnection, restoreDesktopConnection, writeAuthority } from "../scripts/desktop-setup-runtime.mjs";

async function listen(t, handler) {
  const server = createServer(handler);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test("desktop restoration refuses current Manager readiness from a legacy MCP listener", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-upgrade-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PRAXIS_")));
  for (const key of Object.keys(previous)) delete process.env[key];
  t.after(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith("PRAXIS_")) delete process.env[key];
    Object.assign(process.env, previous);
  });
  const settings = defaultSettings();
  settings.policy.axiomEnabled = false;
  const settingsFile = join(root, "settings.json");
  process.env.PRAXIS_CONFIG_FILE = settingsFile;
  await writeFile(settingsFile, JSON.stringify(settings));
  await mkdir(join(root, "hermes-manager"));
  await writeFile(join(root, "hermes-manager", "config.yaml"), "kanban:\n  auto_decompose: false\n");

  let state;
  const mcpPort = await listen(t, (request, response) => {
    if (request.headers.authorization !== "Bearer " + state.manager.mcp || request.url !== "/mcp") {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    request.resume();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "praxis", version: "1.0.0" } },
    }));
  });
  const managerPort = await listen(t, (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      platform: "hermes-agent", auth: { type: "bearer", required: true }, features: { run_submission: true },
    }));
  });
  state = { ...await newConnection(process.execPath, "praxis-manager", false), mcpPort, prepared: true, installWorker: false,
    managerModelReady: true };
  state.manager.port = managerPort;
  await writeFile(join(root, "connection.json"), JSON.stringify(state));
  await writeAuthority(root, state);
  const authorityPath = join(root, "authority.json");
  const authority = await readFile(authorityPath, "utf8");

  const restored = await restoreDesktopConnection(root);
  assert.ok(restored, "The fixture must reach the normal desktop restoration path.");
  assert.equal(await restored.ready(), false, "A legacy server name cannot attest the loaded managed package.");
  assert.equal(await readFile(authorityPath, "utf8"), authority);
});
