import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startShell, stopProcess } from "./runtime/hermes-fixture.mjs";

test("the authenticated Manager briefing is read-only and optional", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "praxis-manager-briefing-"));
  const token = "disposable-manager-briefing-operator";
  let host;
  t.after(async () => {
    await stopProcess(host?.processHandle);
    await rm(root, { recursive: true, force: true });
  });
  const authority = join(root, "authority.json");
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1, database: join(root, "operations.sqlite"),
    grants: [{ principalId: "principal_briefing_fixture", tokenDigest: "a".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
  }));
  host = await startShell(root, {
    PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(token).digest("hex"),
    PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:9/p/praxis-manager",
    PRAXIS_HERMES_API_KEY: "disposable-native-key",
  });

  const request = (method, credential = token) => fetch(new URL("/api/manager/briefing", host.origin), {
    method, headers: { Authorization: "Bearer " + credential, Origin: new URL(host.origin).origin },
  });
  const response = await request("GET");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { availability: "unconfigured" });
  assert.equal((await request("GET", "wrong-operator")).status, 401);
  assert.equal((await request("POST")).status, 405);
});
