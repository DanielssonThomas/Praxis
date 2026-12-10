import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPraxisMcpServer } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { observeWorkspaceStorage, settledRetentionElapsed } from "../../packages/shell/dist/workspace/storage.js";
import { startShell, stopProcess } from "../runtime/hermes/fixture.mjs";

test("a workspace observation stays pending after restart and records one reviewed pass", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-storage-review-")));
  let store;
  t.after(async () => {
    try { store?.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const database = join(root, "operations.sqlite");
  const workspaceId = "workspace_12345678-2222-4333-8444-555555555555";
  const receiptId = "operation_storage_review_fixture";
  const manager = { principalId: "principal_review_fixture", grantDigest: "a".repeat(64) };
  for (const area of ["worktrees", "artifacts", "cache"]) await mkdir(join(root, "praxis", area), { recursive: true });
  const cache = join(root, "praxis", "cache", "keep.txt");
  await writeFile(cache, "retained evidence");
  store = new OperationalStore(database);
  const workspace = { root, name: "Storage review fixture", kind: "personal", mode: "new" };
  store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, schemaVersion: 1, id: workspaceId,
    onboarding: { discovery: "waiting", managerInit: "waiting" } });

  const reviews = () => store.workspaceStorageReviews;
  const submit = () => reviews().submit({ workspaceId, receiptId, manager }, () => true);
  const pending = submit();
  assert.equal(pending.state, "pending");
  assert.deepEqual(submit(), pending);
  assert.equal(store.workspaces.storage.inspect(workspaceId).current, null);
  store.close();
  store = undefined;
  store = new OperationalStore(database);
  assert.deepEqual(reviews().read(workspaceId, receiptId), pending);
  assert.equal(store.activityOperations.recent(workspaceId)[0].nextAction, "approve");

  const decision = { workspaceId, receiptId, digest: pending.digest, choice: "approve" };
  assert.equal(reviews().decide(decision, () => true).state, "observing");
  assert.equal(reviews().decide(decision, () => true), undefined);
  const report = await observeWorkspaceStorage(store.workspaces.storage, database, workspaceId,
    () => [], async () => {}, false);
  const observed = reviews().complete(workspaceId, receiptId, report.current);
  assert.equal(observed.state, "observed");
  assert.equal(observed.observation.status, "complete");
  assert.equal(store.activityOperations.recent(workspaceId)[0].kind, "success");
  assert.equal(await readFile(cache, "utf8"), "retained evidence");
});

test("one large storage target resumes across restart and concurrent observations without adding bytes twice", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-storage-resume-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const database = join(root, "operations.sqlite");
  const id = "workspace_12345678-2222-4333-8444-555555555555";
  const target = join(root, "praxis", "cache", "large");
  for (const area of ["worktrees", "artifacts", "cache"]) {
    await mkdir(join(root, "praxis", area), { recursive: true });
  }
  for (const directory of ["alpha", "beta"]) {
    await mkdir(join(target, directory), { recursive: true });
    for (let file = 0; file < 9; file++) await writeFile(join(target, directory, file + ".bin"), Buffer.alloc(file + 1));
  }
  const withStore = async (operation) => {
    const store = new OperationalStore(database);
    try { return await operation(store); }
    finally { store.close(); }
  };
  await withStore(({ workspaces }) => {
    const input = { root, name: "Storage resume", kind: "personal", mode: "new" };
    workspaces.register(workspaces.beginPreparation(input), {
      ...input, schemaVersion: 1, id, onboarding: { discovery: "waiting", managerInit: "waiting" },
    });
  });
  const advance = (refresh = false, verify = async () => {}) =>
    withStore(({ workspaces }) => observeWorkspaceStorage(workspaces.storage, database, id, () => [], verify, refresh,
      { entriesPerPass: 4 }));

  const first = await advance();
  assert.equal(first.current.status, "scanning", "A work budget does not settle a partially read target");
  assert.equal(first.current.measuredTargets, 0);
  assert.ok(first.current.inProgressBytes > 0);
  const reopened = await withStore(({ workspaces }) => workspaces.storage.inspect(id));
  assert.deepEqual(reopened, first);
  await assert.rejects(advance(false, async () => { throw new Error("Observation interrupted before commit."); }), /interrupted/);
  assert.deepEqual(await withStore(({ workspaces }) => workspaces.storage.inspect(id)), first);

  const gate = Promise.withResolvers();
  let arrived = 0;
  const verify = async () => {
    if (++arrived === 2) gate.resolve();
    await gate.promise;
  };
  const raced = await Promise.all([advance(false, verify), advance(false, verify)]);
  assert.equal(raced[0].current.inProgressBytes, raced[1].current.inProgressBytes, "A concurrent retry commits one checkpoint");
  let report = raced[1];
  for (let step = 0; report.current.status === "scanning"; step++) {
    assert.ok(step < 12, "Multilevel traversal progresses with a small per-request budget");
    report = await advance();
  }
  assert.equal(report.current.status, "complete");
  assert.equal(report.current.measuredTargets, 1);
  assert.equal(report.current.protectedBytes, 90);
  assert.equal(report.current.unknownBytes, 0);
  assert.equal(report.current.inProgressBytes, 0);
  assert.equal(report.latest.scanId, first.current.scanId);

  const changed = await advance(true);
  assert.equal(changed.current.status, "scanning");
  await writeFile(join(target, "new-file.bin"), Buffer.alloc(1000));
  const uncertain = await advance();
  assert.equal(uncertain.current.status, "partial");
  assert.equal(uncertain.current.incompleteTargets, 1);
  assert.deepEqual(uncertain.current.measurementIssues, { changed: 1, unavailable: 0, limit: 0 });
  assert.equal(uncertain.current.protectedBytes, 0);
  assert.equal(uncertain.current.unknownBytes, changed.current.inProgressBytes);
  assert.equal(uncertain.latest.scanId, report.latest.scanId);
});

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
