import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HermesKanban } from "@praxis/kanban";
import { createPraxisMcpServer } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { desktopSystemHealth } from "../../packages/shell/dist/system-health.js";
import { workspaceRoutesFromEnv } from "../../packages/shell/dist/workspace/index.js";

const tool = "inspect_workspace_health";
const managerToken = "manager-token-for-workspace-health-fixture";
const visitorToken = "visitor-token-for-workspace-health-fixture";
const digest = value => createHash("sha256").update(value).digest("hex");
const grant = (principalId, token) => ({ principalId, tokenDigest: digest(token), taskIds: [], sessions: [], actionKinds: [] });

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

async function workspaceProofFixture(t, boardEnabled = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-health-scope-")));
  const before = process.env.PRAXIS_KANBAN_HERMES_HOME;
  process.env.PRAXIS_KANBAN_HERMES_HOME = root;
  const stats = { id: null, revision: "0", established: false, saved: 0 };
  const registry = { repositoriesFor: () => [], selectionRevision: () => stats.revision };
  const workspaces = {
    async nativeScope() {
      const workspaceId = stats.id;
      return { workspaceId, store: { workspaces: registry }, verify() { assert.equal(workspaceId, stats.id); } };
    },
    async desktopSelectedForManager() {
      if (!stats.id || !stats.established) return;
      return { ready: true, selected: { id: stats.id }, registry, verify() {},
        workerProfile: () => ({ name: "test" }), checkActivityHistory: () => true };
    },
    prepareHealthObservation() { return () => { stats.saved++; }; },
  };
  const health = desktopSystemHealth({
    async managerStatus() { await stats.wait?.(); return "connected"; },
    workspaces, workers: { matches: () => true },
    worktreesEnabled: true, approvalsEnabled: true, boardEnabled, reportsEnabled: false,
    settingsFile: join(root, "settings.json"),
  });
  const host = createServer((request, response) => void health(request, response));
  const origin = await listen(host);
  t.after(async () => {
    host.closeAllConnections();
    await new Promise(resolve => host.close(resolve));
    if (before === undefined) delete process.env.PRAXIS_KANBAN_HERMES_HOME;
    else process.env.PRAXIS_KANBAN_HERMES_HOME = before;
    await rm(root, { recursive: true, force: true });
  });
  return { stats, read: async () => {
    const response = await fetch(origin + "/api/desktop/system-health");
    assert.equal(response.status, 200);
    const { checks } = await response.json();
    return Object.fromEntries(checks.map(check => [check.id, check.state]));
  } };
}

test("one board observation informs both System health rows and refreshes on the next read", async t => {
  const { read, stats } = await workspaceProofFixture(t, true);
  stats.id = "workspace_health";
  stats.established = true;
  const results = [false, true, new Error("private board failure"), true];
  let probes = 0;
  t.mock.method(HermesKanban.prototype, "canReadBoard", () => {
    const next = results[probes++];
    if (next instanceof Error) throw next;
    return next;
  });
  const first = await read();
  assert.equal(first.board, "unavailable");
  assert.equal(first.worktrees, "unavailable");
  assert.equal(probes, 1);
  const ready = await read();
  assert.equal(ready.board, "ready");
  assert.equal(ready.worktrees, "unverified");
  assert.equal(probes, 2);
  const interrupted = await read();
  assert.equal(interrupted.board, "unavailable");
  assert.equal(interrupted.worktrees, "unavailable");
  stats.established = false;
  const changed = await read();
  assert.equal(changed.board, "ready");
  assert.equal(changed.worktrees, "unavailable");
  assert.equal(probes, 4);
});

test("one board observation never probes a disabled board on behalf of worktree health", async t => {
  const { read, stats } = await workspaceProofFixture(t);
  stats.id = "workspace_health";
  stats.established = true;
  const probe = t.mock.method(HermesKanban.prototype, "canReadBoard", () => true);
  const observed = await read();
  assert.equal(observed.board, "unconfigured");
  assert.equal(observed.worktrees, "unconfigured");
  assert.equal(probe.mock.callCount(), 0);
});

test("missing workspace proof is unavailable only for a selected workspace and recovers on refresh", async t => {
  const { read, stats } = await workspaceProofFixture(t);
  const dependent = ["workers", "repositories", "approvals", "worktrees"];
  const empty = await read();
  for (const id of dependent) assert.equal(empty[id], "unconfigured", id);
  stats.id = "workspace_health";
  const failed = await read();
  for (const id of dependent) assert.equal(failed[id], "unavailable", id);
  assert.equal(stats.saved, 0);
  stats.established = true;
  const recovered = await read();
  assert.equal(recovered.workers, "ready");
  assert.equal(recovered.approvals, "ready");
  assert.equal(recovered.repositories, "unconfigured", "An empty repository registry stays unconfigured.");
  assert.equal(stats.saved, 1);
});

test("an expired workspace proof cannot report ready or be saved for another health check", async t => {
  const { read, stats } = await workspaceProofFixture(t);
  stats.id = "workspace_health";
  stats.established = true;
  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  const expired = await read();
  timeout.mock.restore();
  assert.equal(expired.manager, "ready");
  for (const id of ["workers", "repositories", "approvals", "worktrees"]) {
    assert.equal(expired[id], "unavailable", id);
  }
  assert.equal(stats.saved, 0);
  const fresh = await read();
  assert.equal(fresh.workers, "ready");
  assert.equal(fresh.approvals, "ready");
  assert.equal(stats.saved, 1);
});

test("System health discards workspace evidence after switching away and back during another check", async t => {
  const { read, stats } = await workspaceProofFixture(t);
  stats.id = "workspace_health";
  stats.established = true;
  stats.wait = async () => {
    await new Promise(resolve => setImmediate(resolve));
    stats.revision = "2";
  };
  const changed = await read();
  assert.equal(changed.manager, "ready");
  assert.equal(changed.workers, "unavailable");
  assert.equal(changed.approvals, "unavailable");
  assert.equal(stats.saved, 0);
});

test("the configured Manager reads only current, granted desktop health evidence", { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-workspace-health-")));
  const database = join(root, "operations.sqlite"), authority = join(root, "authority.json");
  const manager = grant("principal_health_manager", managerToken);
  const visitor = grant("principal_health_visitor", visitorToken);
  let grants = [manager, visitor];
  const publishAuthority = next => {
    grants = next;
    return writeFile(authority, JSON.stringify({ schemaVersion: 1, database, grants }));
  };
  await publishAuthority(grants);
  const restore = new Map();
  for (const [name, value] of Object.entries({ PRAXIS_MANAGED_HOME: root, PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_OPERATOR_TOKEN_DIGEST: digest("separate local operator credential") })) {
    restore.set(name, process.env[name]);
    process.env[name] = value;
  }
  const store = new OperationalStore(database);
  const evidenceDb = new DatabaseSync(database);
  const workspaces = workspaceRoutesFromEnv();
  const register = async name => {
    const path = join(root, name);
    for (const child of ["worktrees", "cache", "knowledge", "state", "artifacts"]) await mkdir(join(path, "praxis", child), { recursive: true });
    const requested = { name, root: path, kind: "work", mode: "new" };
    const id = "workspace_" + name;
    store.workspaces.register(store.workspaces.beginPreparation(requested), { ...requested, schemaVersion: 1, id,
      onboarding: { discovery: "waiting", managerInit: "waiting" } });
    store.workspaces.registerRepositories(id, []);
    return { id, path };
  };
  const primary = await register("health_primary");
  const other = await register("health_other");
  store.workspaces.select(primary.id);
  let healthRuns = 0;
  let clock = Math.floor(Date.now() / 1000);
  t.mock.method(Date, "now", () => clock * 1000);
  await writeFile(join(root, "jira-mirror-status.json"), JSON.stringify({
    checkedAt: new Date((clock - 240) * 1000).toISOString(),
    privateDetail: "https://provider.invalid/private-token",
  }));
  const health = desktopSystemHealth({
    async managerStatus() { healthRuns++; return "unavailable"; }, workspaces,
    worktreesEnabled: false, approvalsEnabled: false, boardEnabled: false, reportsEnabled: false,
    settingsFile: join(root, "settings.json"),
  });
  const host = createServer((request, response) => void health(request, response));
  const mcp = createPraxisMcpServer({ store, grants, loadGrants: () => grants,
    workspaceManager: manager.principalId, ownerHandoff: { binding: digest("local profile"), secret: digest("local challenge") },
  });
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    for (const server of [mcp, host]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    workspaces.close();
    store.close();
    evidenceDb.close();
    for (const [name, old] of restore) {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const [mcpOrigin, hostOrigin] = await Promise.all([listen(mcp), listen(host)]);
  const connect = async token => {
    const client = new Client({ name: "workspace-health-fixture", version: "1.0" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", mcpOrigin), {
      requestInit: { headers: { authorization: "Bearer " + token } },
    }));
    return client;
  };
  const reader = await connect(managerToken);
  const outside = await connect(visitorToken);
  const read = (client = reader, workspaceId = primary.id) => client.callTool({ name: tool, arguments: { workspaceId } });
  const hasTool = async client => (await client.listTools()).tools.some(({ name }) => name === tool);
  assert.equal(await hasTool(reader), false);
  assert.equal((await read()).isError, true);

  const allowed = ["manager", "provider", "repositories", "sync"];
  const scope = [{ workspaceId: primary.id, checks: allowed }];
  await publishAuthority([{ ...manager, healthWorkspaces: scope }, { ...visitor, healthWorkspaces: scope }]);
  assert.equal(await hasTool(reader), true, "The configured Manager must have the explicitly scoped health tool");
  assert.equal(await hasTool(outside), false, "Another principal does not inherit the configured Manager's position");
  assert.equal((await read(outside)).isError, true);
  assert.equal((await read(reader, other.id)).isError, true);

  const never = (await read()).structuredContent;
  assert.equal(never.observation.status, "never_observed");
  assert.ok(never.checks.every(check => check.state === "unknown"));
  assert.equal(healthRuns, 0, "A Manager read cannot run System Health checks");
  assert.equal(evidenceDb.prepare("SELECT name FROM sqlite_schema WHERE name='workspace_health_observation'").get(), undefined,
    "Passive reads do not create an observation table");
  const response = await fetch(new URL("/api/desktop/system-health", hostOrigin));
  assert.equal(response.status, 200);
  const canonical = (await response.json()).checks;
  const report = (await read()).structuredContent;
  assert.equal(report.workspaceId, primary.id);
  assert.deepEqual(report.observation, { status: "observed", capturedAt: clock, ageSeconds: 0 });
  assert.deepEqual(report.checks, canonical.filter(check => allowed.includes(check.id)).map(check => ({
    ...check, observedAt: check.observedAt ?? null, checkAgeSeconds: 0,
    observationAgeSeconds: check.observedAt ? clock - check.observedAt : null,
  })));
  assert.equal(report.checks.find(check => check.id === "manager").state, "unavailable");
  assert.equal(report.checks.find(check => check.id === "sync").state, "stale");
  assert.equal(report.checks.find(check => check.id === "sync").observationAgeSeconds, 240);
  assert.doesNotMatch(JSON.stringify(report), /provider\.invalid|private-token|operations\.sqlite|health_primary[\\/]/);
  assert.equal(healthRuns, 1);

  clock += 301;
  const stale = (await read()).structuredContent;
  assert.equal(stale.observation.status, "stale");
  assert.equal(stale.observation.ageSeconds, 301);
  assert.ok(stale.checks.every(check => check.state === "unknown"));
  clock -= 301;
  const entry = evidenceDb.prepare("SELECT checks FROM workspace_health_observation WHERE workspace_id=?").get(primary.id);
  const writeFixtureState = evidenceDb.prepare("UPDATE workspace_health_observation SET checks=? WHERE workspace_id=?");
  writeFixtureState.run("unreadable fixture receipt", primary.id);
  const unavailable = (await read()).structuredContent;
  assert.equal(unavailable.observation.status, "unavailable");
  assert.ok(unavailable.checks.every(check => check.state === "unknown"));
  writeFixtureState.run(entry.checks, primary.id);
  store.workspaces.select(other.id);
  assert.equal((await read()).isError, true);
  store.workspaces.select(primary.id);
  const parked = join(root, "retained-primary");
  await rename(primary.path, parked);
  await mkdir(primary.path);
  assert.equal((await read()).isError, true);
  await rename(primary.path, join(root, "substitute-primary"));
  await rename(parked, primary.path);

  const owner = store.workspaces.health;
  const inspect = owner.inspect.bind(owner);
  t.mock.method(owner, "inspect", (...args) => {
    const evidence = inspect(...args);
    grants = [manager, visitor];
    return evidence;
  });
  assert.equal((await read()).isError, true, "A revoked grant cannot return evidence already read from the owner");
  assert.equal(await hasTool(reader), false);
  assert.equal((await read()).isError, true);
  assert.equal(healthRuns, 1, "MCP reads, scope changes and revocation never activated the owner");
});
