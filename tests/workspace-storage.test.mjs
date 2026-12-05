import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPraxisMcpServer } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { settledRetentionElapsed } from "../packages/shell/dist/workspace-storage.js";
import { startShell, stopProcess } from "./runtime/hermes-fixture.mjs";

test("workspace storage counts managed evidence and resumes a bounded observation after restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "praxis-storage-accounting-"));
  const authority = join(root, "authority.json");
  const database = join(root, "operations.sqlite");
  const operator = "disposable-storage-accounting-operator";
  const digest = createHash("sha256").update(operator).digest("hex");
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1, database,
    grants: [{ principalId: "principal_storage_fixture", tokenDigest: "a".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
  }));
  let host;
  const open = async () => {
    host = await startShell(root, { PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_OPERATOR_TOKEN_DIGEST: digest });
  };
  t.after(async () => {
    await stopProcess(host?.processHandle);
    await rm(root, { recursive: true, force: true });
  });
  const request = (path, body, credential = operator) => fetch(new URL(path, host.origin), {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + credential, Origin: new URL(host.origin).origin, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await open();
  const created = await request("/api/workspaces/create", {
    name: "Storage fixture", root: join(root, "workspace"), kind: "personal", mode: "new",
  });
  assert.equal(created.status, 200);
  const { selected } = await created.json();
  await request("/api/workspaces/onboarding", { id: selected.id, decision: "defer" });
  const policyFile = join(root, "workspace-storage-policy.json");
  await writeFile(policyFile, JSON.stringify({
    schemaVersion: 1, warningWorkspaceBytes: 1, minimumVolumeFreeBytes: Number.MAX_SAFE_INTEGER, minimumSettledDays: 3,
  }));
  const files = selected.locations;
  const unbound = join(files.checkouts, "worker_unknown");
  const failed = join(files.artifacts, "checks-failed");
  const legacy = join(files.artifacts, "checks-passed");
  const failureReceipt = JSON.stringify({ status: "failed" });
  const legacyReceipt = JSON.stringify({ status: "passed" });
  for (const directory of [unbound, failed, legacy]) await mkdir(directory);
  await writeFile(join(unbound, "keep.bin"), Buffer.alloc(1000));
  await writeFile(join(failed, "receipt.json"), failureReceipt);
  await writeFile(join(failed, "keep.log"), Buffer.alloc(100));
  await writeFile(join(legacy, "receipt.json"), legacyReceipt);
  await writeFile(join(legacy, "snapshot.bin"), Buffer.alloc(2000));
  await writeFile(join(files.cache, "shared.bin"), Buffer.alloc(300));
  const storage = (options = {}) => request("/api/workspaces/storage", { workspaceId: selected.id, ...options });
  async function advance(report) {
    for (let count = 0; report.current.status === "scanning"; count++) {
      assert.ok(count < 10, "A bounded segment advances after each call");
      const response = await storage();
      assert.equal(response.status, 200);
      report = await response.json();
    }
    return report;
  }
  const started = await storage();
  assert.equal(started.status, 200, "The authenticated workspace storage route records observations");
  const first = await started.json();
  assert.equal(first.current.measuredTargets, 1);
  assert.equal(first.current.totalTargets, 4);
  assert.equal(first.latest, null);
  await stopProcess(host.processHandle);
  await open();
  const resumed = await (await request("/api/workspaces/storage")).json();
  assert.equal(resumed.current.scanId, first.current.scanId);
  assert.equal(resumed.current.measuredTargets, first.current.measuredTargets);
  assert.equal((await request("/api/workspaces/storage", undefined, "wrong-local-token")).status, 401);

  const full = await advance(resumed);
  assert.equal(full.current.status, "complete");
  assert.equal(full.current.protectedBytes, Buffer.byteLength(failureReceipt) + 100 + 300);
  assert.equal(full.current.unknownBytes, Buffer.byteLength(legacyReceipt) + 2000 + 1000);
  assert.equal(full.current.verifiedReclaimableBytes, 0);
  assert.equal(full.current.workspaceWarning, true);
  assert.equal(full.current.freeSpaceWarning, true);
  assert.equal(full.current.minimumSettledDays, 3);

  const unrelated = join(root, "unrelated");
  await mkdir(unrelated);
  await writeFile(join(unrelated, "private.bin"), Buffer.alloc(9000));
  await symlink(unrelated, join(files.artifacts, "redirect"), process.platform === "win32" ? "junction" : "dir");
  const fresh = await (await storage({ refresh: true })).json();
  assert.notEqual(fresh.current.scanId, full.current.scanId);
  assert.equal(fresh.latest.scanId, full.current.scanId);
  const partial = await advance(fresh);
  assert.equal(partial.current.status, "partial");
  assert.equal(partial.current.incompleteTargets, 1);
  assert.equal(partial.current.unknownBytes, full.current.unknownBytes);
  assert.equal(partial.latest.scanId, full.current.scanId);

  const registry = new OperationalStore(database);
  const manager = "a".repeat(32);
  const worker = "b".repeat(32);
  const principal = (name, token, storageWorkspaces) => ({
    principalId: name, tokenDigest: createHash("sha256").update(token).digest("hex"),
    taskIds: [], sessions: [], actionKinds: [], ...(storageWorkspaces && { storageWorkspaces }),
  });
  const mcp = createPraxisMcpServer({
    store: registry,
    grants: [principal("principal_storage_manager", manager, [selected.id]), principal("principal_storage_worker", worker)],
  });
  mcp.listen(0, "127.0.0.1");
  await once(mcp, "listening");
  try {
    const mcpCall = (token, method, params) => fetch("http://127.0.0.1:" + mcp.address().port + "/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }).then((response) => response.json());
    const granted = await mcpCall(manager, "tools/call", {
      name: "inspect_workspace_storage", arguments: { workspaceId: selected.id },
    });
    assert.equal(granted.result.structuredContent.current.scanId, partial.current.scanId);
    assert.ok(!JSON.stringify(granted).includes("private.bin"));
    assert.ok(!JSON.stringify(granted).includes("worker_unknown"));
    const denied = await mcpCall(manager, "tools/call", {
      name: "inspect_workspace_storage", arguments: { workspaceId: "workspace_12345678-2222-4333-8444-555555555555" },
    });
    assert.equal(denied.result.structuredContent.code, "forbidden");
    const menus = await mcpCall(worker, "tools/list", {});
    assert.ok(menus.result.tools.every(({ name }) => name !== "inspect_workspace_storage"));
  } finally {
    mcp.closeAllConnections();
    await new Promise((resolve) => mcp.close(resolve));
    registry.close();
  }
  await Promise.all(Array.from({ length: 260 }, (_value, index) => mkdir(join(files.checkouts, "bounded-" + index))));
  const capped = await (await storage({ refresh: true })).json();
  assert.equal(capped.current.status, "scanning");
  assert.equal(capped.current.totalTargets, 256);
  assert.equal(capped.current.measuredTargets, 1);
  assert.ok(capped.current.incompleteTargets > 0);
});

test("the settled retention interval requires a qualified native completion time", () => {
  const now = Date.parse("2026-12-05T00:00:00Z");
  assert.equal(settledRetentionElapsed(0, undefined, now), true);
  assert.equal(settledRetentionElapsed(3, undefined, now), false);
  assert.equal(settledRetentionElapsed(3, "2026-12-06T00:00:00Z", now), false);
  assert.equal(settledRetentionElapsed(3, "2026-12-03T00:00:00Z", now), false);
  assert.equal(settledRetentionElapsed(3, "2026-12-02T00:00:00Z", now), true);
});