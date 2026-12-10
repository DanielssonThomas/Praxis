import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HermesKanban } from "@praxis/kanban";
import { managerOwnerBinding, managerOwnerProof } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { defaultReportPreferences, updateSettings } from "@praxis/settings";
import { startShell, stopProcess } from "../runtime/hermes/fixture.mjs";
import { populateReports } from "../fixtures/reports.mjs";

test("the detached managed layout scopes planner, installation reports and signed Manager worker reviews", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-managed-mcp-plan-")));
  const host = join(root, "host");
  const managed = join(root, "managed");
  const home = join(managed, "hermes-manager");
  const workspace = join(root, "workspace");
  for (const directory of [join(host, "app"), home, workspace]) await mkdir(directory, { recursive: true });
  for (const area of ["worktrees", "artifacts", "cache"]) await mkdir(join(workspace, "praxis", area), { recursive: true });
  const retained = join(workspace, "praxis", "cache", "retain.txt");
  await writeFile(retained, "preserve");
  const links = [[resolve("scripts"), join(host, "setup")], [resolve("node_modules"), join(host, "node_modules")]];
  let child;
  let localHost;
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await stopProcess(child);
    await stopProcess(localHost?.processHandle);
    for (const [, path] of links) {
      await unlink(path).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
    await rm(root, { force: true, recursive: true });
  });
  await cp(resolve("packages/shell/dist"), join(host, "app", "dist"), { recursive: true });
  await cp(resolve("packages/shell/package.json"), join(host, "app", "package.json"));
  for (const [source, path] of links) await symlink(source, path, process.platform === "win32" ? "junction" : "dir");

  const database = join(managed, "operations.sqlite");
  const authority = join(managed, "authority.json");
  const workspaceId = "workspace_12345678-2222-4333-8444-555555555555";
  const principalId = "principal_praxis_manager";
  const managerToken = "M".repeat(43);
  const observerToken = "W".repeat(43);
  const digest = (token) => createHash("sha256").update(token).digest("hex");
  const operatorToken = "P".repeat(43);
  const ownerSecret = digest(operatorToken);
  const manager = { port: 22410, gateway: "G".repeat(43), mcp: managerToken, defaultGateway: "D".repeat(43) };
  const origin = "http://127.0.0.1:" + manager.port + "/p/praxis-manager";
  const executable = process.execPath;
  const board = new HermesKanban({ home, executable, runtimeHome: home });
  await writeFile(join(managed, "connection.json"), JSON.stringify({
    schemaVersion: 1, binary: executable, managerProfile: "praxis-manager", operatorToken, portableHermes: false,
    prepared: true, managerModelReady: true, installWorker: false, workerModelReady: false, mcpPort: 22411,
    manager, worker: { port: 22412, gateway: "H".repeat(43), mcp: observerToken, defaultGateway: "E".repeat(43) },
  }));
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1, database, grants: [
      { principalId, tokenDigest: digest(managerToken), taskIds: [], sessions: [], actionKinds: [], dailyPlanWorkspaces: [workspaceId],
        workerControl: [{ workspaceId, actions: ["message"] }], storageWorkspaces: [workspaceId], storageReviewWorkspaces: [workspaceId] },
      { principalId: "principal_observer", tokenDigest: digest(observerToken), taskIds: [], sessions: [], actionKinds: [],
        workerControl: [{ workspaceId, actions: ["message", "stop"] }] },
    ],
  }));
  const store = new OperationalStore(database);
  const reportedDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  try {
    populateReports(store, reportedDay);
    const proposed = { name: "Managed plan fixture", root: workspace, kind: "personal", mode: "existing" };
    const preparation = store.workspaces.beginPreparation(proposed);
    store.workspaces.register(preparation, { ...proposed, schemaVersion: 1, id: workspaceId,
      onboarding: { discovery: "waiting", managerInit: "waiting" } });
  } finally { store.close(); }
  const now = Date.now();
  await writeFile(join(managed, "daily-plan-dispatch.json"), JSON.stringify({
    version: 1, workspaceId, zone: "Europe/Mariehamn", enabled: false, lane: "fixture-worker",
    opensAt: new Date(now - 60_000).toISOString(), closesAt: new Date(now + 3_600_000).toISOString(),
    budget: { period: "fixture-period", currency: "USD", allowanceMicros: 1_000_000 },
    tickets: [{ ticketId: "default:t_aabbccdd", repositoryId: "repository_12345678-2222-4333-8444-555555555555",
      checkoutId: "checkout_12345678-2222-4333-8444-555555555555", base: "refs/heads/main", revision: "a".repeat(40),
      paths: ["private-config-path"], acceptance: ["Private criterion"], priority: 1, minutes: 20, costMicros: 0 }],
  }));
  child = spawn(process.execPath, [join(host, "app", "dist", "managed-mcp.js")], {
    env: { ...process.env, PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_MCP_PORT: "0", PRAXIS_MANAGED_HOME: managed,
      PRAXIS_MANAGED_REPORTING: "1", PRAXIS_MANAGED_ACTIVATION_KEY: ownerSecret,
      PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: principalId, PRAXIS_HERMES_ORIGIN: origin, PRAXIS_HERMES_API_KEY: manager.gateway,
      PRAXIS_KANBAN_HERMES_BIN: executable, PRAXIS_KANBAN_HERMES_HOME: home,
      PRAXIS_KANBAN_HERMES_RUNTIME_HOME: home, PRAXIS_KANBAN_BOARD: "default", PRAXIS_KANBAN_WORKTREE_IDENTITY: board.worktreeBoard,
      PRAXIS_KANBAN_HERMES_RELEASE_ROOT: "", PRAXIS_CONFIG_FILE: join(managed, "settings.json") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const address = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => /^Praxis MCP at (\S+)/.exec(chunk.toString())?.[1]),
    once(child, "exit").then(() => undefined),
  ]);
  assert.ok(address, "The same packaged entrypoint starts a separate MCP process");
  const open = async (token) => {
    const client = new Client({ name: "managed-plan-smoke", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(address), {
      requestInit: { headers: { authorization: "Bearer " + token } },
    }));
    clients.push(client);
    return client;
  };
  const managerClient = await open(managerToken);
  const observer = await open(observerToken);
  const read = (client) => client.callTool({ name: "inspect_daily_plan", arguments: { workspaceId } });
  const result = await read(managerClient);
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
  const plan = result.structuredContent;
  assert.equal(plan.availability, "configured");
  assert.equal(plan.workspace, "Managed plan fixture");
  assert.equal(plan.tickets[0].id, "default:t_aabbccdd");
  assert.doesNotMatch(JSON.stringify(plan), /private-config-path|Private criterion|"dispatch"/);
  assert.equal((await read(observer)).isError, true);

  const requestedStorage = { workspaceId, submissionId: "event_storage_review_fixture" };
  const storageRequest = (client, args = requestedStorage) => client.callTool({ name: "request_workspace_storage_review", arguments: args });
  assert.equal((await storageRequest(observer)).isError, true);
  assert.equal((await storageRequest(managerClient, { ...requestedStorage, workspaceId: "workspace_foreign" })).structuredContent?.code, "forbidden");
  const storageReview = (await storageRequest(managerClient)).structuredContent;
  assert.equal(storageReview.state, "pending");
  assert.deepEqual((await storageRequest(managerClient)).structuredContent, storageReview);
  const observation = async () => (await managerClient.callTool({ name: "inspect_workspace_storage", arguments: { workspaceId } })).structuredContent;
  assert.equal((await observation()).current, null);
  const startLocal = () => startShell(root, { PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_OPERATOR_TOKEN_DIGEST: ownerSecret,
    PRAXIS_MANAGED_HOME: managed, PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: principalId, PRAXIS_HERMES_ORIGIN: origin,
    PRAXIS_HERMES_API_KEY: manager.gateway });
  localHost = await startLocal();
  const decideStorage = (body, credential = operatorToken) => fetch(new URL("/api/workspaces/storage/review", localHost.origin), {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + credential, Origin: new URL(localHost.origin).origin, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal((await decideStorage(undefined, managerToken)).status, 401);
  assert.deepEqual((await (await decideStorage()).json()).receipts, [storageReview]);
  await stopProcess(localHost.processHandle);
  localHost = await startLocal();
  assert.deepEqual((await (await decideStorage()).json()).receipts, [storageReview]);
  const approval = { workspaceId, receiptId: storageReview.receiptId, digest: storageReview.digest, choice: "approve" };
  const decision = await decideStorage(approval);
  assert.equal(decision.status, 200);
  assert.equal((await decision.json()).receipts[0].state, "observed");
  assert.equal((await decideStorage(approval)).status, 409);
  assert.equal((await observation()).current.protectedBytes, 8);
  assert.equal(await readFile(retained, "utf8"), "preserve");
  const secondReview = (await storageRequest(managerClient, { ...requestedStorage, submissionId: "event_storage_review_changed" })).structuredContent;
  assert.equal(secondReview.state, "pending");
  const refresh = await fetch(new URL("/api/workspaces/storage", localHost.origin), {
    method: "POST",
    headers: { Authorization: "Bearer " + operatorToken, Origin: new URL(localHost.origin).origin, "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId, refresh: true }),
  });
  assert.equal(refresh.status, 200);
  const newer = (await refresh.json()).current.scanId;
  const changedDecision = await decideStorage({ ...approval, receiptId: secondReview.receiptId, digest: secondReview.digest });
  assert.equal((await changedDecision.json()).receipts[0].state, "changed");
  assert.equal((await observation()).current.scanId, newer);
  const deniedReview = (await storageRequest(managerClient, { ...requestedStorage, submissionId: "event_storage_review_denied" })).structuredContent;
  assert.equal(deniedReview.state, "pending");
  const deniedDecision = await decideStorage({ ...approval, receiptId: deniedReview.receiptId, digest: deniedReview.digest, choice: "deny" });
  assert.equal((await deniedDecision.json()).receipts[0].state, "denied");
  assert.equal((await observation()).current.scanId, newer);

  const reviewTool = "request_prepared_worker_review";
  assert.ok((await managerClient.listTools()).tools.some(({ name }) => name === reviewTool));
  assert.equal((await observer.listTools()).tools.some(({ name }) => name === reviewTool), false);
  const requested = { workspaceId, sessionId: "session_unavailable", runId: "1", submissionId: "event_worker_review_fixture" };
  const stop = await managerClient.callTool({ name: reviewTool, arguments: { ...requested, kind: "stop" } });
  assert.equal(stop.structuredContent?.code, "forbidden");
  const foreign = await managerClient.callTool({ name: reviewTool, arguments: {
    ...requested, workspaceId: "workspace_12345678-2222-4333-8444-555555555556", kind: "message", message: "Review the test output.",
  } });
  assert.equal(foreign.structuredContent?.code, "forbidden");
  const unavailable = await managerClient.callTool({ name: reviewTool, arguments: { ...requested, kind: "message", message: "Review the test output." } });
  assert.equal(unavailable.structuredContent?.code, "forbidden");

  const challenge = "a".repeat(64);
  const proof = await fetch(address, { method: "HEAD", headers: {
    authorization: "Bearer " + managerToken, "x-praxis-owner-challenge": challenge,
  } });
  assert.equal(proof.status, 204);
  assert.equal(proof.headers.get("x-praxis-owner-proof"),
    managerOwnerProof(managerOwnerBinding(authority, database, board.worktreeBoard, principalId), ownerSecret, challenge));
  const deniedProof = await fetch(address, { method: "HEAD", headers: {
    authorization: "Bearer " + observerToken, "x-praxis-owner-challenge": challenge,
  } });
  assert.equal(deniedProof.headers.get("x-praxis-owner-proof"), null);

  const reportsTool = "inspect_installation_reports";
  assert.equal((await managerClient.listTools()).tools.some(({ name }) => name === reportsTool), false);
  const config = JSON.parse(await readFile(authority));
  config.grants[1].installationReportMetrics = ["tokens", "taskMinutes"];
  await writeFile(authority, JSON.stringify(config));
  const settings = join(managed, "settings.json");
  await updateSettings(settings, current => ({ ...current, reports: { ...defaultReportPreferences(),
    retentionDays: 7, visibleMetrics: ["tokens", "costUsd"] } }));
  const reports = () => observer.callTool({ name: reportsTool, arguments: { days: 30 } });
  const response = await reports();
  assert.notEqual(response.isError, true, "The separately granted principal can read Reports");
  const data = response.structuredContent;
  assert.equal(data.scope, "installation");
  assert.equal(data.days, 7);
  assert.equal(data.buckets.length, 7);
  assert.ok(data.buckets.some(bucket => bucket.day === reportedDay));
  for (const bucket of data.buckets) assert.deepEqual(bucket.metrics, { tokens: bucket.day === reportedDay ? 20 : null });
  await updateSettings(settings, current => ({ ...current, reports: { ...current.reports, collectionEnabled: false } }));
  assert.deepEqual((await reports()).structuredContent.buckets, []);
  delete config.grants[1].installationReportMetrics;
  await writeFile(authority, JSON.stringify(config));
  assert.equal((await reports()).isError, true);

  const revoked = (await storageRequest(managerClient, { ...requestedStorage, submissionId: "event_storage_review_revoked" })).structuredContent;
  assert.equal(revoked.state, "pending");
  const rotated = JSON.parse(await readFile(authority, "utf8"));
  const granted = rotated.grants.find(grant => grant.principalId === principalId);
  granted.storageReviewWorkspaces = [];
  await writeFile(authority, JSON.stringify(rotated));
  const revokedDecision = await decideStorage({ ...approval, receiptId: revoked.receiptId, digest: revoked.digest });
  assert.equal((await revokedDecision.json()).receipts[0].state, "changed");
  assert.equal((await observation()).current.scanId, newer);
});
