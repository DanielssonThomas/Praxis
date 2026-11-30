import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { defaultSettings } from "@praxis/settings";

async function startOwnedHost(t, environment = {}, initialProfile) {
  const home = await mkdtemp(join(tmpdir(), "praxis-desktop-host-"));
  const settings = join(home, "settings.json");
  const authority = join(home, "authority.json");
  if (initialProfile) {
    const config = defaultSettings();
    config.manager.profile = initialProfile;
    await writeFile(settings, JSON.stringify(config));
    await writeFile(authority, JSON.stringify({
      schemaVersion: 1, database: join(home, "state.sqlite"),
      grants: [{ principalId: "principal_desktop_fixture", tokenDigest: "b".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
    }));
  }
  const host = spawn(process.execPath, ["packages/shell/dist/cli.js"], {
    env: {
      HOME: home, PRAXIS_CONFIG_FILE: settings, PRAXIS_MCP_CONFIG_FILE: authority,
      PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0", ...environment,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exit = once(host, "exit");
  t.after(async () => {
    host.kill();
    await exit;
    await rm(home, { recursive: true, force: true });
  });

  const ready = await Promise.race([
    once(host.stdout, "data").then(([chunk]) => chunk.toString()),
    exit.then(() => ""),
  ]);
  assert.match(ready, /^Praxis at http:\/\/127\.0\.0\.1:\d+\//);
  const origin = ready.trim().slice("Praxis at ".length);
  const probe = () => fetch(new URL("/api/desktop/status", origin), { signal: AbortSignal.timeout(2_000) });
  return { host, exit, probe, settings };
}

test("Manager delegation has a local operator entry and reports missing workspace prerequisites", { timeout: 10_000 }, async (t) => {
  const operator = "synthetic-manager-delegation-operator";
  const { probe } = await startOwnedHost(t, {
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
    PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:9/p/praxis-manager",
    PRAXIS_HERMES_API_KEY: "synthetic-manager-delegation",
  }, "praxis-manager");
  const status = await probe();
  const endpoint = new URL("/api/manager/delegation", status.url);
  const request = (authorization) => fetch(endpoint, {
    method: "POST", body: JSON.stringify({ kind: "list" }),
    headers: { "content-type": "application/json", origin: endpoint.origin, ...(authorization && { authorization }) },
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal((await request()).status, 401);
  const view = await request(`Bearer ${operator}`);
  assert.equal(view.status, 200);
  assert.deepEqual(await view.json(), {
    workspaceId: null, checkouts: [], profile: null, requests: [], availability: "workspace_required",
  });
});

test("the desktop-owned host closes when its private launch pipe ends", { timeout: 10_000 }, async (t) => {
  const { host, exit, probe } = await startOwnedHost(t);
  const status = await probe();
  assert.equal(status.status, 200);
  assert.equal(status.headers.get("cache-control"), "no-store");
  assert.deepEqual(await status.json(), {
    protocolVersion: 1, nodeVersion: process.versions.node, managerConnection: "unconfigured",
  });
  host.stdin.end();
  const result = await Promise.race([exit, delay(2_000, null, { ref: false })]);
  assert.deepEqual(result, [0, null], "the desktop-owned host must exit normally after its owner disconnects");
});

test("desktop readiness requires authenticated run capabilities for the selected Manager", { timeout: 10_000 }, async (t) => {
  let result = 401;
  let run_status = false;
  let requests = 0;
  const gateway = createServer((request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/p/praxis-manager/v1/capabilities");
    assert.equal(request.headers.authorization, "Bearer synthetic-desktop-connection");
    ++requests;
    response.writeHead(result, { "Content-Type": "application/json" }).end(JSON.stringify({
      platform: "hermes-agent", auth: { type: "bearer", required: true },
      features: { run_submission: true, run_status },
    }));
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(async () => {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
  });
  const { probe, settings } = await startOwnedHost(t, {
    PRAXIS_HERMES_ORIGIN: `http://127.0.0.1:${gateway.address().port}/p/praxis-manager`,
    PRAXIS_HERMES_API_KEY: "synthetic-desktop-connection",
    PRAXIS_OPERATOR_TOKEN_DIGEST: "a".repeat(64),
  }, "another-manager");
  async function connection() {
    const response = await probe();
    assert.equal(response.status, 200);
    return (await response.json()).managerConnection;
  }

  assert.equal(await connection(), "unconfigured");
  const config = defaultSettings();
  await writeFile(settings, JSON.stringify(config));
  assert.equal(await connection(), "unavailable");
  result = 200;
  assert.equal(await connection(), "unavailable");
  run_status = true;
  assert.equal(await connection(), "connected");
  result = 503;
  assert.equal(await connection(), "unavailable");
  config.manager.profile = "another-manager";
  await writeFile(settings, JSON.stringify(config));
  assert.equal(await connection(), "unconfigured");
  assert.equal(requests, 4);
});
