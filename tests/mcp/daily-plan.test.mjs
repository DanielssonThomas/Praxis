import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPraxisMcpServer } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { readAuthoritativeDailyPlan } from "../../packages/shell/dist/daily-plan/dispatch.js";
import { previewDay } from "../../packages/shell/dist/daily-plan/view.js";
import { startShell, stopProcess } from "../runtime/hermes/fixture.mjs";

const digest = (token) => createHash("sha256").update(token).digest("hex");
const workspaceId = "workspace_12345678-2222-4333-8444-555555555555";
const otherId = "workspace_22345678-2222-4333-8444-555555555555";
const tokens = {
  granted: "disposable-daily-plan-reader-credential",
  denied: "disposable-no-daily-plan-grant-credential",
  operator: "disposable-daily-plan-operator-credential",
};

test("MCP reads the selected workspace's authoritative Daily plan through an explicit minimized grant", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-mcp-plan-")));
  const database = join(root, "operations.sqlite");
  const store = new OperationalStore(database);
  const clients = [];
  const servers = [];
  let host;
  t.after(async () => {
    await stopProcess(host?.processHandle);
    await Promise.all(clients.map((client) => client.close()));
    await Promise.all(servers.map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }));
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const grants = ["granted", "denied"].map((access) => ({
    principalId: "principal_plan_" + access, tokenDigest: digest(tokens[access]), taskIds: [], sessions: [], actionKinds: [],
    ...(access === "granted" && { dailyPlanWorkspaces: [workspaceId] }),
  }));
  async function listen(readDailyPlan, loadGrants) {
    const server = createPraxisMcpServer({ store, grants, readDailyPlan, loadGrants });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.push(server);
    return new URL("http://127.0.0.1:" + server.address().port + "/mcp");
  }
  async function connect(endpoint, token) {
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: "Bearer " + token } } });
    const client = new Client({ name: "daily-plan-test", version: "1.0.0" });
    await client.connect(transport);
    clients.push(client);
    return client;
  }
  const call = (client, workspaceId) => client.callTool({ name: "inspect_daily_plan", arguments: { workspaceId } });
  const generic = await listen();
  const unsupported = await connect(generic, tokens.granted);
  assert.equal((await call(unsupported, workspaceId)).structuredContent.code, "unavailable");

  let liveGrants = grants;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fenced = await listen(async () => {
    entered.resolve();
    await release.promise;
    return { privatePlan: "withhold after revoked grant" };
  }, () => liveGrants);
  const waiting = call(await connect(fenced, tokens.granted), workspaceId);
  await entered.promise;
  liveGrants = grants.map((grant) => ({ ...grant, dailyPlanWorkspaces: [] }));
  release.resolve();
  assert.equal((await waiting).structuredContent.code, "forbidden", "Revocation wins during an awaited planner read");

  const { readDailyPlanInsight } = await import("../../packages/shell/dist/daily-plan/insight.js");
  const workspace = join(root, "workspace");
  const alternate = join(root, "alternate");
  for (const [id, folder] of [[otherId, alternate], [workspaceId, workspace]]) {
    await mkdir(folder);
    const input = { name: id === workspaceId ? "Dashboard workspace" : "Unrelated workspace", root: folder, kind: "personal", mode: "existing" };
    const preparation = store.workspaces.beginPreparation(input);
    store.workspaces.register(preparation, { ...input, schemaVersion: 1, id, onboarding: { discovery: "waiting", managerInit: "waiting" } });
  }

  let readCount = 0;
  let project = async () => undefined;
  const endpoint = await listen((id) => readDailyPlanInsight(store, id, () => {
    readCount++;
    return project();
  }));
  const denied = await connect(endpoint, tokens.denied);
  const qualified = await connect(endpoint, tokens.granted);
  const read = async (id) => (await call(qualified, id)).structuredContent;
  assert.equal((await denied.listTools()).tools.some(({ name }) => name === "inspect_daily_plan"), false);
  assert.equal((await call(denied, workspaceId)).isError, true);
  assert.equal((await read(otherId)).code, "forbidden");
  assert.equal(readCount, 0, "Unqualified requests do not inspect the plan");

  const authority = join(root, "authority.json");
  await writeFile(authority, JSON.stringify({ schemaVersion: 1, database, grants }));
  host = await startShell(root, {
    PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_OPERATOR_TOKEN_DIGEST: digest(tokens.operator),
    PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:9/p/praxis-manager", PRAXIS_HERMES_API_KEY: "disposable-daily-plan-gateway",
  });
  const response = await fetch(new URL("/api/overview/daily-plan", host.origin), {
    headers: { authorization: "Bearer " + tokens.operator, origin: new URL(host.origin).origin },
  });
  assert.equal(response.status, 200);
  const desktop = await response.json();
  const noPlan = await read(workspaceId);
  assert.equal(noPlan.availability, "no_plan");
  assert.equal(noPlan.workspace, desktop.workspace);
  assert.equal(noPlan.zone, desktop.zone);
  assert.deepEqual(noPlan.tickets, desktop.tickets);

  const now = Date.now();
  await writeFile(join(root, "daily-plan-dispatch.json"), JSON.stringify({
    version: 1, workspaceId, zone: "Europe/Mariehamn", enabled: false, lane: "fixture-worker",
    opensAt: new Date(now - 60_000).toISOString(), closesAt: new Date(now + 3_600_000).toISOString(),
    budget: { period: "fixture-period", currency: "USD", allowanceMicros: 1_000_000 },
    tickets: [{ ticketId: "fixture:t_aabbccdd", repositoryId: "repository_12345678-2222-4333-8444-555555555555",
      checkoutId: "checkout_12345678-2222-4333-8444-555555555555", base: "refs/heads/main", revision: "a".repeat(40),
      paths: ["private-config-path"], acceptance: ["Fixture criterion"], priority: 1, minutes: 20, costMicros: 0 }],
  }));
  const emptyBoard = { intakeBoard: "fixture", worktreeBoard: "fixture", observePreparedWorktrees: () => new Map() };
  project = () => readAuthoritativeDailyPlan(store, database, emptyBoard);
  const configured = await read(workspaceId);
  const ownerView = (await project()).view;
  assert.equal(configured.availability, "configured", "An advisory plan is visible with dispatch disabled");
  assert.equal(configured.zone, ownerView.zone);
  assert.deepEqual(configured.tickets.map(({ id, decision }) => ({ id, decision })),
    ownerView.tickets.map(({ id, decision }) => ({ id, decision })));
  assert.doesNotMatch(JSON.stringify(configured), /private-config-path|Fixture criterion/);

  const origin = Date.parse("2026-12-05T07:00:00Z");
  const scheduled = previewDay("Dashboard workspace", origin, "Europe/Mariehamn", {
    open: 0, close: 480, now: 0, budget: { currency: "USD", remaining: 10 },
    workers: [{ id: "worker", capabilities: [], available: 0 }], verified: [],
    tickets: [{ id: "fixture:card", repo: "repo", priority: 1, approved: true, requires: [],
      dependencies: [], scope: { paths: ["private-path"] },
      forecast: { ranges: { elapsedMinutes: { low: 10, high: 10 } }, cost: { kind: "local" } } }],
  });
  const [ticket] = scheduled.tickets;
  assert.ok(ticket.start && ticket.finish, "The fixture forecasts explicit planning times");
  ticket.reason = "private-path";
  ticket.dispatch = { previewId: "approval-capability" };
  ticket.dispatchReceipt = { requestId: "private-receipt", card: "private-card", state: "Completed" };
  scheduled.timeline = [{ id: "private-attempt", card: "private-card", runId: "private-run", title: ticket.title, lane: ticket.lane,
    startedAt: "2026-12-05T07:05:00Z", endedAt: "2026-12-05T07:19:00Z" }];
  scheduled.journal = [{ scopeDigest: "private-scope" }];
  project = async () => ({ workspaceId, view: scheduled });
  const shown = await read(workspaceId);
  assert.equal(shown.availability, "configured");
  assert.equal(shown.zone, scheduled.zone);
  assert.deepEqual(shown.tickets[0].forecast, { baseline: ticket.baseline, revised: ticket.revised, start: ticket.start, finish: ticket.finish });
  assert.deepEqual(shown.observedRuns, [{ title: ticket.title, lane: ticket.lane,
    startedAt: "2026-12-05T07:05:00Z", endedAt: "2026-12-05T07:19:00Z" }]);
  assert.doesNotMatch(JSON.stringify(shown), /private-|approval-capability|"dispatch"|"journal"/);
  project = async () => ({ workspaceId, view: { ...scheduled, tickets: [], timeline: [] } });
  assert.equal((await read(workspaceId)).availability, "configured");
  assert.deepEqual((await read(workspaceId)).tickets, []);
  project = async () => ({ workspaceId, view: { ...scheduled, tickets: Array(41).fill(ticket), timeline: Array(41).fill(scheduled.timeline[0]) } });
  const bounded = await read(workspaceId);
  assert.equal(bounded.tickets.length, 40);
  assert.equal(bounded.observedRuns.length, 40);
  assert.equal(bounded.truncated, true);
  project = async () => ({ workspaceId: otherId, view: scheduled });
  assert.equal((await read(workspaceId)).code, "forbidden", "The authoritative source cannot return another workspace");

  project = async () => {
    store.workspaces.select(otherId);
    return { workspaceId, view: scheduled };
  };
  assert.equal((await read(workspaceId)).code, "forbidden");
  assert.equal((await read(workspaceId)).code, "forbidden");
  store.workspaces.select(workspaceId);
  project = async () => {
    await rename(workspace, join(root, "original"));
    await mkdir(workspace);
    return { workspaceId, view: scheduled };
  };
  assert.equal((await read(workspaceId)).code, "forbidden");
});
