import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { ApprovalService, recordedAttemptActivity } from "@praxis/approvals";
import { investigationContext, investigationSource } from "@praxis/contracts";
import { GitHubIssueProvider, HermesKanban } from "@praxis/kanban";
import { digestArchiveAdmission, digestReviewedMessage, inspectNativeWorktree } from "@praxis/hermes-runtime";
import { OperationalStore } from "@praxis/state";
import { createPraxisMcpServer } from '@praxis/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { delegationRequest } from '../../packages/shell/dist/task-approval.js';
import { gitDirectoryAnchor, readGitLayout } from "../../packages/shell/dist/git-layout.js";
import { HermesWorktreeService, preparationFailure } from "../../packages/shell/dist/hermes-worktrees.js";
import { resolveManagerResource } from "../../packages/shell/dist/manager/resources.js";
import { OverviewService, overviewRoutesFromEnv } from "../../packages/shell/dist/overview-server.js";
import { workerApplicationSource } from "../../packages/shell/dist/worker/worktree-git.js";
import { createDailyPlanDelegation, localDelegationActor, managerDelegationRoutesFromEnv } from "../../packages/shell/dist/manager/delegation.js";
import { ManagerWorkflow } from "../../packages/shell/dist/manager/workflow.js";
import { ManagerBriefing } from "../../packages/shell/dist/manager/briefing.js";
import { ManagerConversation } from "../../packages/shell/dist/manager/conversation.js";
import { managerForegroundFromEnv } from "../../packages/shell/dist/manager/foreground.js";
import { foregroundResetScope } from "../../packages/shell/dist/manager/reset.js";
import { workerReviewBoardIdentity } from "../../packages/shell/dist/worker/review-scope.js";
import { workspaceRoutesFromEnv } from "../../packages/shell/dist/workspace/index.js";
import { managedKanbanEnvironment } from "../../scripts/desktop/setup-runtime.mjs";
import { observeGitHubWorkflow } from "../../packages/shell/dist/workflow-evidence.js";
import { until } from "../runtime/hermes/fixture.mjs";

const execute = promisify(execFile);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const discoveryToken = "workspace-manager-discovery-fixture";

async function fixture(t, { service = HermesWorktreeService, legacy = false, protectedWorkflow = false, application = false, workspaceChecks = false,
  routes = managerDelegationRoutesFromEnv, reporting = true, liveReader = true, jiraAdmission, heldJiraProof, workspaceDiscovery = false, managedQuestions = false,
  freshConnections = false } = {}) {
  // Leave room for the nested Windows prepared worktree under the isolated runner.
  const root = await realpath(await mkdtemp(join(tmpdir(), "pm-")));
  const database = join(root, "operations.sqlite");
  const authority = join(root, "authority.json");
  const enrollment = join(root, "workers.json");
  const repository = join(root, "repository");
  const store = new OperationalStore(database);
  const operator = managedQuestions ? "p".repeat(43) : "controlled-local-manager-delegation-token";
  const digest = hash(operator);
  const managedBoard = { home: join(root, "hermes-manager"), slug: "fixture-board" };
  const owner = new HermesKanban({ executable: "fixture-hermes", home: managedBoard.home,
    runtimeHome: managedBoard.home, board: managedBoard.slug });
  const managedKanban = managedKanbanEnvironment(root, {}, "fixture-hermes", undefined, managedBoard.slug);
  const board = {
    worktreeBoard: workspaceDiscovery ? owner.worktreeBoard : "fixture-board",
    supportsPreparedWorktrees: async () => true,
    submissions: [],
    async observePreparedWorktree(scope) { return this.observations?.get(scope.key) ?? this.observed; },
    observePreparedWorktrees(scopes) {
      return new Map(scopes.map(({ key }) => [key, this.observations?.get(key) ?? this.observed]));
    },
    async submitPreparedWorktree(scope, title, brief) {
      this.submissions.push({ scope, title, brief });
      return { taskId: "t_" + (0xabcdef00 + this.submissions.length).toString(16), status: "ready" };
    },
  };
  let identity = "a".repeat(64);
  let terminalGit = true;
  const profile = { name: "fixture-file-worker", provider: "custom", model: "fixture-model", identity };
  const second = { ...profile, name: 'another-file-worker', identity: 'c'.repeat(64) };
  const third = { ...profile, name: 'third-file-worker', identity: 'd'.repeat(64) };
  const selected = (name) => name === profile.name ? { ...profile, identity, terminalGit } : name === second.name ? { ...second, terminalGit }
    : name === third.name ? { ...third, terminalGit } : undefined;
  const tokenFor = (name) => hash('synthetic-reporting-fixture:' + name);
  const workers = { qualify: async (name) => selected(name), matches: (profile) => selected(profile.name)?.identity === profile.identity };
  const restore = new Map();
  const managerToken = "m".repeat(43);
  const managerPrincipal = "principal_workspace_manager";
  let sharedReviewOwner = true;
  const proveShared = managedQuestions ? async (tokenDigest) => {
    if (sharedReviewOwner && tokenDigest === hash(managerToken)) return () => sharedReviewOwner;
  } : undefined;
  if (managedQuestions) {
    await writeFile(join(root, "connection.json"), JSON.stringify({
      schemaVersion: 1, prepared: true, managerModelReady: true, operatorToken: operator,
      sharedCodexHome: join(root, "shared-codex"), managerProfile: "praxis-manager", manager: { port: 43219, mcp: managerToken },
    }));
    await writeFile(join(root, "manager-activation.json"), JSON.stringify({ schemaVersion: 1, phase: "complete" }));
  }
  for (const [key, value] of Object.entries({ PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_OPERATOR_TOKEN_DIGEST: digest,
    PRAXIS_CONFIG_FILE: join(root, "missing-settings.json"),
    ...(managedQuestions && { PRAXIS_MANAGED_HOME: root, PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: managerPrincipal,
      PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:43219/p/praxis-manager" }),
    ...(protectedWorkflow && { PRAXIS_AXIOM_ROOT: root, PRAXIS_GITHUB_TOKEN: "fixture-delegation-provider",
      PRAXIS_GITHUB_API_ORIGIN: "http://127.0.0.1:34127" }) })) {
    restore.set(key, process.env[key]);
    process.env[key] = value;
  }
  let grants = [];
  const configure = async (next = [{ principalId: "principal_reporting_fixture", tokenDigest: "e".repeat(64),
    taskIds: [], actionKinds: [], sessions: [] }]) => {
    grants = next;
    await writeFile(authority, JSON.stringify({ schemaVersion: 1, database, grants,
      ...(protectedWorkflow && { skills: { directory: join(root, "skills"), curatorPrincipalId: "principal_fixture_curator" } }) }));
  };
  const discoveryPrincipal = "principal_workspace_manager";
  await configure(workspaceDiscovery ? [{ principalId: discoveryPrincipal, tokenDigest: hash(discoveryToken),
    taskIds: [], actionKinds: [], sessions: [] }] : undefined);
  const mcp = createPraxisMcpServer({ store, grants, managedReporting: liveReader,
    ...(workspaceDiscovery && { workspaceManager: discoveryPrincipal, managedBoard,
      workspaceBoard: { ...managedBoard, identity: managedKanban.PRAXIS_KANBAN_WORKTREE_IDENTITY } }),
  });
  mcp.listen(0, '127.0.0.1');
  await once(mcp, 'listening');
  const mcpUrl = `http://127.0.0.1:${mcp.address().port}/mcp`;
  if (reporting) workers.reporting = (profile) => ({ token: tokenFor(profile.name), endpoint: mcpUrl });
  const workflows = protectedWorkflow ? new ManagerWorkflow(authority, digest, {
    loadValidator: async () => () => {}, refreshEvidence: async () => {},
  }) : undefined;
  const runtime = new service(legacy ? enrollment : undefined, authority, database, digest, board,
    legacy ? undefined : workers, workflows, jiraAdmission, proveShared, heldJiraProof);
  const manager = routes({ workers, workflows, reportingBoard: runtime.reportingBoard,
    refresh: (workspaceId, planId) => runtime.refreshManaged(workspaceId, planId),
    inspect: id => approvals.inspect(id), decide: (input, verify) => approvals.decide(input, verify),
    changingActiveProfile: (workspaceId, identity) => runtime.changingActiveProfile(workspaceId, identity),
    activity: () => approvals.list(), retryVerification: (requestId, workspaceId, runId) => runtime.retryVerification(requestId, workspaceId, runId),
    requestResume: (input, verify) => runtime.requestResume(input, verify),
    operatorStop: (input, verify) => runtime.requestOperatorStop(input, verify),
    pairedStop: (input, paired) => runtime.requestPairedStop(input, paired),
    pairedStopStatus: record => runtime.pairedStopStatus(record),
    questions: (input, verify, paired) => runtime.operatorQuestions(input, verify, paired),
    reviewHeldTicket: (workspaceId, selection) => runtime.reviewHeldTicket(workspaceId, selection) });
  const approvals = new ApprovalService({ store, loadGrants: async () => grants, runtime: {}, taskDelegation: runtime });
  const server = createServer(async (request, response) => {
    if (!await manager.serve(request, response)) response.writeHead(404).end();
  });
  if (freshConnections) server.maxRequestsPerSocket = 1;
  server.listen(0, "127.0.0.1");
  const listening = once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    mcp.closeAllConnections();
    await new Promise((resolve) => mcp.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    manager.close();
    workflows?.close();
    runtime.close();
    store.close();
    for (const [key, old] of restore) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await listening;
  const endpoint = new URL(`http://127.0.0.1:${server.address().port}/api/manager/delegation`);
  const request = async (body) => {
    const response = await fetch(endpoint, { method: "POST", headers: {
      authorization: `Bearer ${operator}`, origin: endpoint.origin, "content-type": "application/json",
    }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  await mkdir(repository);
  const git = (...args) => execute("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { windowsHide: true, timeout: 10_000, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty") } });
  await git("init", "--initial-branch=trunk");
  await writeFile(join(repository, "AGENTS.md"), "Keep the fixture marker one line.\n");
  await writeFile(join(repository, "marker.txt"), "Before\n");
  if (workspaceChecks) {
    await mkdir(join(repository, 'scripts'));
    await writeFile(join(repository, 'scripts/praxis-worker-checks.mjs'), '// Fixture capability marker');
    await writeFile(join(repository, '.gitignore'), 'dist/\n');
    await writeFile(join(repository, 'build.cjs'), "require('fs').mkdirSync('dist'); require('fs').writeFileSync('dist/out.js','fixture');");
  }
  if (application) {
    await writeFile(process.env.PRAXIS_CONFIG_FILE, JSON.stringify({
      schemaVersion: 1, policy: { axiomEnabled: true, profiles: [] },
      manager: { runtime: "hermes", profile: "praxis-manager", model: null },
      worker: { runtime: "hermes", model: null }, budgets: { maxTaskTokens: null, maxTaskUsd: null },
      memory: { enabled: true }, display: { autoPresent: true }, projectPreparation: "compatible_downloads",
    }));
    await writeFile(join(repository, "package.json"), JSON.stringify({
      name: workspaceChecks ? "praxis" : "prepared-handoff-fixture", version: "1.0.0", packageManager: "npm@11.19.1",
      scripts: { start: "node -e \"\"", verify: "node -e \"\"", ...(workspaceChecks && { build: 'node build.cjs' }) },
      praxisPreparation: { application: { start: "start", readyPath: "/health" }, verify: "verify" },
    }));
    await writeFile(join(repository, "package-lock.json"), JSON.stringify({
      name: "prepared-handoff-fixture", version: "1.0.0", lockfileVersion: 3,
      packages: { "": { name: "prepared-handoff-fixture", version: "1.0.0" } },
    }));
  }
  await git("add", "--all");
  await git("commit", "-m", "Fixture base");
  const addWorkspace = async (name) => {
    const selected = { name, root: join(root, name), kind: "personal", mode: "existing" };
    await mkdir(join(selected.root, "praxis", "worktrees"), { recursive: true });
    if (application) await mkdir(join(selected.root, "praxis", "cache"));
    if (workspaceChecks) await mkdir(join(selected.root, 'praxis', 'artifacts'));
    const id = "workspace_" + randomUUID();
    store.workspaces.register(store.workspaces.beginPreparation(selected), {
      ...selected, id, schemaVersion: 1, onboarding: { discovery: "ready", managerInit: "skipped" },
    });
    return id;
  };
  const workspaceId = await addWorkspace("Selected");
  const layout = await readGitLayout(repository, ".git", [repository]);
  store.workspaces.registerRepositories(workspaceId, [{
    path: repository, label: "Fixture", alias: "Fixture", remoteKey: null, repositoryAnchor: layout.repositoryAnchor,
    checkoutAnchor: layout.checkoutAnchor, checkoutRootAnchor: layout.checkoutRootAnchor,
  }]);
  const [{ id: repositoryId, checkouts: [{ id: checkoutId }] }] = store.workspaces.repositoriesFor(workspaceId);
  const payload = { kind: "create", workspaceId, submissionId: randomUUID(), repositoryId, checkoutId,
    base: "refs/heads/trunk", objective: "Change the fixture marker", acceptance: ["Keep the marker one line."],
    ownedPaths: ["marker.txt"], dependencies: ["Local fixture checkout."], uncertainties: [] };
  return { endpoint, store, request, approvals, board, workspaceId, addWorkspace, profile, second, third, tokenFor, mcpUrl, mcp, authority, workers, digest, operator, payload, configure, enrollment, runtime, database, workflows, git, managerToken, managerPrincipal,
    proveShared, setSharedReviewOwner: value => { sharedReviewOwner = value; },
    discoveryPrincipal, managedBoard, managedKanban, repository, layout,
    currentGrants: () => grants,
    excludeTerminal() { terminalGit = false; },
    changeProfile() { identity = "b".repeat(64); } };
}

test("background accounting yields between bounded board reads and retries missing entries independently", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 21; i++) {
    const id = "worker_" + i;
    assert.ok(f.store.workerWorktrees.reserve({ id, requestId: "event_" + i, sessionId: "session_" + i,
      taskId: "task_" + i, board: i === 20 ? "previous-board" : f.board.worktreeBoard,
      path: join(f.repository, id), assignee: f.profile.name, native: { taskId: "t_" + i } }));
  }
  const batches = [];
  f.board.observePreparedWorktrees = scopes => {
    batches.push(scopes.map(scope => scope.key));
    // A native read can stop before its deadline with just a partial batch.
    return new Map(scopes.filter(scope => scopes.length === 1 || scope.key !== "worker_6")
      .map(scope => [scope.key, { board: "fixture", taskId: scope.taskId, attempts: [] }]));
  };
  let observedDuringRead;
  const turn = new Promise(resolve => setImmediate(() => { observedDuringRead = batches.length; resolve(); }));
  await f.runtime.collectCompletionActuals();
  await turn;
  assert.ok(observedDuringRead < batches.length, "do not block pending I/O for the entire history");
  assert.ok(batches.every(batch => batch.length <= 8));
  assert.ok(batches.length <= 4);
  assert.equal(new Set(batches.flat()).size, 20);
  assert.ok(!batches.flat().includes("worker_20"));
  assert.ok(batches.some(batch => batch.length === 1 && batch[0] === "worker_6"));
  assert.equal(f.board.submissions.length, 0);
});

for (const view of ["Overview", "Workers"]) test(view + " history yields to a pending host check and respects an intervening change", async t => {
  const f = await fixture(t);
  const workspaceId = f.workspaceId;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  const saved = f.store.managerDelegations.request(created.requestId);
  const request = f.store.getEvent(created.requestId);
  const count = 22;
  const ids = [];
  for (let i = 0; i < count; i++) {
    const key = hash("observed history " + i);
    const taskId = "task_" + key, requestId = "event_" + key, sessionId = "session_" + key;
    const target = { kind: "task", id: taskId };
    f.store.recordTask({ schemaVersion: 1, id: taskId, title: "History " + i });
    f.store.appendEvent({ ...request, id: requestId, subject: target, details: { ...request.details,
      action: { ...request.details.action, id: "action_" + key, target } } });
    f.store.managerDelegations.insert({ ...saved, requestId, taskId, sessionId });
    const id = "worker_" + key;
    ids.push(id);
    assert.ok(f.store.workerWorktrees.reserve({ id, requestId, sessionId, taskId,
      source: { workspaceId, revision: saved.revision }, preparation: "ready", dispatch: "queued", retention: "retained",
      board: f.board.worktreeBoard, path: join(f.repository, id), assignee: f.profile.name,
      native: { taskId: "t_" + key.slice(0, 8), status: "ready" } }));
  }
  const calls = [];
  let during;
  const changed = ids[Math.floor(count / 2)];
  f.board.observePreparedWorktree = async scope => {
    calls.push(scope.key);
    if (calls.length === 1) setImmediate(() => {
      during = calls.length;
      const before = f.store.workerWorktrees.find(changed);
      assert.ok(f.store.workerWorktrees.advance(before, { retention: "removed" }));
    });
    return;
  };
  if (view === "Overview") await f.runtime.list();
  else await f.runtime.refreshManaged(workspaceId);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(during > 0 && during <= 8, "give the host a turn within eight records");
  assert.ok(!calls.includes(changed));
  assert.equal(new Set(calls).size, count - 1);
  assert.equal(f.store.workerWorktrees.find(changed).record.retention, "removed");
  assert.equal(f.board.submissions.length, 0);
});

test("dispatch proof excludes unknown submission, cleanup and interrupted application checks", async () => {
  const { confirmedPreDispatchFailure, preparationFailureReason, confirmedStartupTimeout } = await import("@praxis/mcp");
  const application = { stage: "pre_assignment", status: "failed", cleanup: "closed",
    detail: "The application listener changed after its native owner was verified." };
  const readiness = { status: "failed", application };
  const record = { dispatch: "unsubmitted", preparation: "interrupted", projectReadiness: readiness };
  assert.match(preparationFailureReason(record), /listener.*could not be confirmed.*new approval/i);
  assert.doesNotMatch(preparationFailureReason(record), /listener changed|timed out/i);
  assert.equal(confirmedStartupTimeout(readiness), false);
  assert.equal(confirmedPreDispatchFailure(record), true);
  for (const change of [{ dispatch: "uncertain" }, { dispatch: "submitted" }, { preparation: "preparing" },
    { native: {} }, { result: {} }, { adoption: {} }, { projectReadiness: undefined },
    { projectReadiness: { ...readiness, status: "interrupted" } },
    ...[{ stage: "post_work" }, { status: "interrupted" }, { cleanup: "unverified" }, { cleanup: undefined }]
      .map(delta => ({ projectReadiness: { ...readiness, application: { ...application, ...delta } } }))]) {
    assert.equal(confirmedPreDispatchFailure({ ...record, ...change }), false);
  }
  application.detail += " private exception";
  assert.doesNotMatch(preparationFailureReason(record), /private|listener changed/);
});

test("worker checkout accepts a slow creation once without increasing short Git probe budgets", async t => {
  const timing = await (await import("./worker-checkout.fixture.mjs")).checkoutDuration(13_000);
  const f = await fixture(t, timing);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  assert.equal(f.board.submissions.length, 1);
  assert.equal(timing.creations.length, 1);
  assert.ok(timing.creations[0] > 13_000 && timing.creations[0] <= 60_000);
  assert.ok(timing.probes.length > 1 && timing.probes.every(limit => limit === 10_000));
  const { record } = f.store.workerWorktrees.findRequest(requestId);
  assert.equal(record.dispatch, "queued");
  assert.equal((await execute("git", ["-C", record.path, "rev-parse", "HEAD"])).stdout.trim(), record.source.revision);
});

test("worker checkout leaves a late directory unverified and reports Git without reusing the claim", async t => {
  const timing = await (await import("./worker-checkout.fixture.mjs")).checkoutDuration(90_000);
  const f = await pairedAccess(await fixture(t, { ...timing, workspaceDiscovery: true }));
  const owner = await f.pair("Planner", ["read", "execute"]);
  const { requestId } = await owner.send(f.payload);
  const review = await f.approvals.inspect(requestId);
  const input = { requestId, approvalId: review.approval.id, decision: "approve" };
  assert.equal((await f.approvals.decide(input)).state, "uncertain");
  const { record } = f.store.workerWorktrees.findRequest(requestId);
  assert.equal(record.dispatch, "unsubmitted");
  assert.equal(record.preparation, "interrupted");
  assert.equal(record.retention, "unverified");
  assert.equal(record.staged, undefined);
  assert.ok((await lstat(record.path)).isDirectory());
  const activity = await f.approvals.inspect(requestId);
  assert.equal(activity.scope.workerNotSubmitted, true);
  assert.match(activity.reason, /Git.*checkout.*unverified.*new approval/i);
  assert.doesNotMatch(activity.reason, /private|unknown/i);
  const page = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(page.body.requests.find(r => r.requestId === requestId).attemptDetail, activity.reason);
  const follow = () => owner.send({ kind: "follow", requestId });
  assert.equal((await follow()).reason, activity.reason);
  const board = f.board.worktreeBoard;
  f.board.worktreeBoard = "a".repeat(64);
  assert.equal((await f.approvals.inspect(requestId)).scope.workerNotSubmitted, undefined);
  const foreign = await f.request({ kind: "list", workspaceId: f.workspaceId });
  const unknown = foreign.body.requests.find(r => r.requestId === requestId);
  const receipt = await follow();
  assert.doesNotMatch(JSON.stringify({ unknown, receipt }), /not been submitted|Git did not confirm|fresh approval/i);
  assert.equal(receipt.stage, "unverified");
  assert.match(receipt.nextAction, /reconnect|do not retry/i);
  f.board.worktreeBoard = board;
  const { confirmedPreDispatchFailure } = await import("@praxis/mcp");
  for (const change of [{ dispatch: "submitting" }, { native: {} }, { staged: {} }, { projectReadiness: {} }, { adoption: {} }]) {
    assert.equal(confirmedPreDispatchFailure({ ...record, ...change }), false);
  }
  await assert.rejects(f.approvals.decide(input), { code: "already_decided" });
  assert.equal(timing.creations.length, 1);
  assert.equal(f.board.submissions.length, 0);
});

test("worker checkout rechecks the independent reviewer if the grant changes during creation", async t => {
  const timing = await (await import("./worker-checkout.fixture.mjs")).checkoutDuration(13_000);
  const f = await pairedAccess(await fixture(t, timing));
  const owner = await f.pair("Planner", ["read", "execute"]);
  const reviewer = await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = await owner.send(f.payload);
  const { approvalId } = await reviewer.send({ kind: "inspect", requestId });
  let revoked = false;
  timing.afterCreation = async () => {
    revoked = (await f.admin({ ...reviewer.input, grant: null })).status === 200;
  };
  const result = await reviewer.send({ kind: "decide", requestId, approvalId, decision: "approve" });
  assert.ok(revoked);
  assert.equal(result.status, 403);
  const { record } = f.store.workerWorktrees.findRequest(requestId);
  assert.ok(record.staged);
  assert.equal(record.dispatch, "unsubmitted");
  assert.equal(f.board.submissions.length, 0);
});

test("an interrupted dependency install is unsubmitted only with exact current authority", { timeout: 30_000 }, async t => {
  const f = await fixture(t, { workspaceDiscovery: true, application: true });
  const workspaceId = f.workspaceId;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  const fault = new DatabaseSync(f.database);
  try {
    fault.exec("CREATE TRIGGER stop_fixture_install BEFORE UPDATE ON worker_worktree " +
      "WHEN json_extract(NEW.payload,'$.projectReadiness') IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture stop'); END");
    assert.equal((await approveFixtureRequest(f, requestId)).state, "uncertain");
  } finally {
    fault.exec("DROP TRIGGER stop_fixture_install");
    fault.close();
  }
  const record = () => f.store.workerWorktrees.findRequest(requestId);
  assert.ok(record().record.staged?.rootAnchor && record().record.staged?.gitAnchor);
  const readiness = { mode: "compatible_downloads", status: "interrupted", detail: "private details",
    phases: ["downloads", "install"].map(id => ({ id, status: "failed", detail: "private details" })) };
  assert.ok(f.store.workerWorktrees.advance(record(), { preparation: "interrupted", projectReadiness: readiness }));
  const original = record();
  const exact = await f.approvals.inspect(requestId);
  assert.equal(exact.state, "uncertain");
  assert.equal(exact.scope.workerNotSubmitted, true);
  assert.match(exact.reason, /not been submitted.*install.*new approval/i);
  const follow = async () => (await f.request({ kind: "list", workspaceId, taskId: original.record.taskId })).body.requests[0];
  assert.equal((await follow()).attemptDetail, exact.reason);
  assert.doesNotMatch(exact.reason, /private|cleanup finished|timed out/i);
  assert.deepEqual(record(), original);
  const { confirmedPreDispatchFailure } = await import("@praxis/mcp");
  for (const change of [{ staged: undefined }, { dispatch: "uncertain" }, { preparedBrief: "later" },
    { result: {} }, { native: {} }, { adoption: {} }, { projectReadiness: { ...readiness, phases: [] } },
    { projectReadiness: { ...readiness, phases: [...readiness.phases, { id: "verification", status: "running" }] } },
    { projectReadiness: { ...readiness, application: { cleanup: "unverified" } } }]) {
    assert.equal(confirmedPreDispatchFailure({ ...original.record, ...change }), false);
  }
  const board = f.board.worktreeBoard;
  f.board.worktreeBoard = "different-owner";
  const foreign = await f.approvals.inspect(requestId);
  assert.equal(foreign.scope.workerNotSubmitted, undefined);
  assert.doesNotMatch(foreign.reason, /not been submitted/i);
  assert.equal((await follow()).attemptDetail, undefined);
  f.board.worktreeBoard = board;
  assert.ok(f.store.workerWorktrees.applications.reserve({ id: "lease_attempt", workerId: original.record.id,
    revision: original.revision, sourceIdentity: "fixture", inputDigest: "fixture" }, 1));
  assert.equal((await f.approvals.inspect(requestId)).scope.workerNotSubmitted, undefined);
  assert.equal((await follow()).attemptDetail, undefined);
  assert.equal(f.board.submissions.length, 0);
});

test("targeted Manager requests keep their task beyond the latest thirty and exclude other scopes", async t => {
  const f = await fixture(t);
  const workspaceId = f.workspaceId;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  const saved = f.store.managerDelegations.request(created.requestId);
  for (let n = 0; n < 30; n++) {
    const key = hash("later fixture " + n);
    f.store.managerDelegations.insert({ ...saved, requestId: "event_" + key, taskId: "task_" + key, sessionId: "session_" + key });
  }
  const page = await f.request({ kind: "list", workspaceId });
  assert.equal(page.body.requests.length, 30);
  assert.ok(!page.body.requests.some(r => r.requestId === created.requestId));
  const target = { kind: "list", workspaceId, taskId: created.taskId };
  const exact = await f.request(target);
  assert.equal(exact.status, 200);
  assert.deepEqual(exact.body.requests.map(r => [r.requestId, r.taskId, r.sessionId]),
    [[created.requestId, created.taskId, created.sessionId]]);
  assert.deepEqual((await f.request({ ...target, taskId: "task_missing" })).body.requests, []);
  assert.notEqual((await f.request({ ...target, workspaceId: "workspace_other" })).status, 200);
  assert.equal(f.board.submissions.length, 0);
});

test("Activity explains a closed pre-dispatch failure without changing the claim or replaying it", { timeout: 30_000 }, async t => {
  const f = await fixture(t, { workspaceDiscovery: true });
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  const fault = new DatabaseSync(f.database);
  try {
    fault.exec("CREATE TRIGGER stop_fixture_preparation BEFORE UPDATE ON worker_worktree " +
      "WHEN json_extract(NEW.payload,'$.staged') IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture stop'); END");
    assert.equal((await approveFixtureRequest(f, requestId)).state, "uncertain");
  } finally {
    fault.exec("DROP TRIGGER stop_fixture_preparation");
    fault.close();
  }
  const original = await f.approvals.inspect(requestId);
  assert.equal(original.scope.workerNotSubmitted, undefined);
  const record = () => f.store.workerWorktrees.findRequest(requestId);
  const application = { stage: "pre_assignment", status: "failed", cleanup: "unverified",
    detail: "The application listener changed after its native owner was verified." };
  const set = () => assert.ok(f.store.workerWorktrees.advance(record(), { preparation: "interrupted",
    projectReadiness: { mode: "on_demand", status: "failed", phases: [], application, detail: "private details" } }));
  set();
  const unsafe = await f.approvals.inspect(requestId);
  assert.equal(unsafe.scope.workerNotSubmitted, undefined);
  assert.equal(unsafe.reason, original.reason);
  application.cleanup = "closed";
  set();
  const prior = record();
  const events = f.store.eventsFor(original.action.id);
  const exact = await f.approvals.inspect(requestId);
  assert.equal(exact.state, "uncertain");
  assert.equal(exact.scope.workerNotSubmitted, true);
  assert.match(exact.reason, /not been submitted.*listener.*new approval/i);
  assert.doesNotMatch(exact.reason, /private|listener changed/);
  const page = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(page.body.requests.find(r => r.requestId === requestId).attemptDetail, exact.scope.attemptDetail);
  assert.equal(exact.reason, exact.scope.attemptDetail);
  assert.deepEqual(f.store.eventsFor(original.action.id), events);
  assert.deepEqual(record(), prior);
  assert.equal(f.board.submissions.length, 0);
  const board = f.board.worktreeBoard;
  f.board.worktreeBoard = "different-owner";
  const foreign = await f.approvals.inspect(requestId);
  assert.equal(foreign.scope.workerNotSubmitted, undefined);
  assert.equal(foreign.reason, original.reason);
  f.board.worktreeBoard = board;
  const fresh = await f.request({ ...f.payload, submissionId: randomUUID() });
  assert.notEqual(fresh.body.created.requestId, requestId);
  assert.equal((await f.approvals.inspect(fresh.body.created.requestId)).state, "attention");
  assert.equal((await f.approvals.inspect(requestId)).scope.workerNotSubmitted, true);
  assert.equal(f.board.submissions.length, 0);
});

test("preparation diagnostics require proof of no submission and protect uncertain cleanup", async () => {
  const { preparationFailureReason } = await import("@praxis/mcp");
  const application = { stage: "pre_assignment", status: "failed", cleanup: "unverified",
    detail: "The exact worker application did not become ready in time." };
  const row = { dispatch: "unsubmitted", preparation: "interrupted", projectReadiness: { status: "failed", application } };
  assert.match(preparationFailureReason(row), /cleanup is unverified/);
  for (const change of [{ dispatch: "submitting" }, { dispatch: "uncertain" }, { native: {} }, { adoption: {} },
    { result: {} }, { preparation: "preparing" }]) {
    assert.equal(preparationFailureReason({ ...row, ...change }), undefined);
  }
  application.cleanup = "closed";
  application.detail = "private exception";
  assert.doesNotMatch(preparationFailureReason(row), /private|timed out/);
  assert.doesNotMatch(preparationFailureReason(row), /review preparation in overview/i);
  assert.match(preparationFailureReason(row), /unknown/i);
  row.projectReadiness.phases = [
    { id: "downloads", status: "completed", detail: "private input" },
    { id: "install", status: "failed", detail: "private exception" },
  ];
  assert.match(preparationFailureReason(row), /install.*downloads/i);
  assert.doesNotMatch(preparationFailureReason(row), /private/);
});

test("Manager checks an exact invalidated review without listing unapproved workers or revealing the action", async t => {
  const f = await fixture(t, { workspaceDiscovery: true });
  const workspaceId = f.workspaceId;
  const connect = async () => {
    const client = new Client({ name: "exact-approval-reader", version: "1" });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(f.mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${discoveryToken}` } },
    }));
    return (args, name = "inspect_workspace_worker") => client.callTool({ name, arguments: args });
  };
  const call = await connect();
  const select = profile => f.request({ kind: "select_profile", workspaceId, profile });
  await select(f.profile.name);
  const { body: { created } } = await f.request(f.payload);
  const { requestId, sessionId } = created;
  const args = { workspaceId, requestId };
  const access = async () => (await call({}, "inspect_workspace_worker_access")).structuredContent;
  const before = await access();
  assert.equal((await f.approvals.inspect(requestId)).state, "attention");
  assert.ok((await call(args)).isError, "a pending request must stay private");
  await select(f.second.name);
  const prior = await f.approvals.inspect(requestId);
  assert.equal(prior.state, "invalidated");
  const receipt = (await call(args)).structuredContent;
  assert.equal(receipt?.review?.state, "invalidated");
  assert.deepEqual(Object.keys(receipt), ["review"]);
  assert.deepEqual(Object.keys(receipt.review).sort(), ["dispatch", "nextAction", "requestId", "reusable", "state", "workspaceId"]);
  assert.equal(receipt.review.workspaceId, workspaceId);
  assert.equal(receipt.review.requestId, requestId);
  assert.equal(receipt.review.reusable, false);
  assert.equal(receipt.review.dispatch, "unsubmitted");
  assert.match(receipt.review.nextAction, /Activity.*new request/);
  assert.ok(!JSON.stringify(receipt).includes(prior.reason));
  assert.doesNotMatch(JSON.stringify(receipt), /marker|fixture|session_|action_|approval_|checkout_|worker_|tokenDigest/);
  assert.deepEqual((await (await connect())(args)).structuredContent, receipt);
  for (const view of ["active", "history"]) {
    const list = (await call({ view }, "list_workspace_workers")).structuredContent;
    assert.ok(!JSON.stringify(list).includes(requestId));
  }
  for (const invalid of [{ sessionId }, { requestId }, { workspaceId }, { ...args, sessionId },
    { ...args, workspaceId: "workspace_other" }, { ...args, requestId: "event_" + "1".repeat(64) }]) {
    const denied = await call(invalid);
    assert.ok(denied.isError);
    assert.ok(!JSON.stringify(denied).includes(prior.reason));
  }
  assert.deepEqual(await access(), before);
  const foreign = await f.addWorkspace("Other");
  assert.ok((await call(args)).isError);
  assert.ok((await call({ ...args, workspaceId: foreign })).isError);
  f.store.workspaces.select(workspaceId);
  assert.deepEqual((await call(args)).structuredContent, receipt);
  assert.deepEqual(await f.approvals.inspect(requestId), prior);
  assert.equal(f.store.workerWorktrees.findRequest(requestId), undefined);
  assert.equal(f.board.submissions.length, 0);
});

test("Manager checks an exact invalidated review only with unchanged admission evidence and no reservation", async t => {
  const f = await fixture(t, { workspaceDiscovery: true });
  const workspaceId = f.workspaceId;
  const manager = new Client({ name: "admission-evidence", version: "1" });
  t.after(() => manager.close());
  await manager.connect(new StreamableHTTPClientTransport(new URL(f.mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${discoveryToken}` } },
  }));
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId, taskId, sessionId } } } = await f.request(f.payload);
  const inspect = () => manager.callTool({ name: "inspect_workspace_worker", arguments: { requestId, workspaceId } });
  assert.equal((await f.approvals.inspect(requestId)).state, "attention");
  await f.request({ kind: "select_profile", workspaceId, profile: f.second.name });
  assert.equal((await f.approvals.inspect(requestId)).state, "invalidated");
  assert.equal((await inspect()).structuredContent?.review?.state, "invalidated");
  const enrollment = f.store.managerDelegations.request(requestId);
  const db = new DatabaseSync(f.database);
  try {
    const update = db.prepare("UPDATE manager_delegation SET payload=? WHERE request_id=?");
    for (const change of [{ checkoutIdentity: "f".repeat(64) }, { brief: "untrusted-changed-scope" },
      { sessionId: "session_other" }, { clientRequest: { id: "another" } }, { workspaceId: "workspace_other" }]) {
      assert.equal(update.run(JSON.stringify({ ...enrollment, ...change }), requestId).changes, 1);
      const denied = await inspect();
      assert.ok(denied.isError);
      assert.doesNotMatch(JSON.stringify(denied), /untrusted-changed-scope|fixture|private/);
    }
    assert.equal(update.run(JSON.stringify(enrollment), requestId).changes, 1);

    const request = f.store.getEvent(requestId);
    const [evaluation, decision] = f.store.eventsFor(request.details.action.id);
    const replace = db.prepare("UPDATE operational_records SET payload=? WHERE id=?");
    for (const [original, edit] of [
      [request, event => { event.details.actorId = "principal_other"; }],
      [evaluation, event => { event.details.transition.value.approval.id = "approval_other"; }],
      [decision, event => { event.details.transition.value.scopeDigest = "0".repeat(64); }],
      [decision, event => { event.id = "event_other"; }],
      [decision, event => { event.details.transition.value.kind = "expired"; }],
    ]) {
      const changed = structuredClone(original);
      edit(changed);
      assert.equal(replace.run(JSON.stringify(changed), original.id).changes, 1);
      const denied = await inspect();
      assert.equal(denied.structuredContent?.code, "forbidden");
      assert.doesNotMatch(JSON.stringify(denied), /principal_other|approval_other|expired|event_other/);
      assert.equal(replace.run(JSON.stringify(original), original.id).changes, 1);
    }
  } finally { db.close(); }
  assert.equal((await inspect()).structuredContent?.review?.state, "invalidated");
  assert.ok(f.store.workerWorktrees.reserve({ id: "worker_ambiguous", requestId, taskId, sessionId,
    board: f.board.worktreeBoard, path: join(f.repository, "ambiguous") }));
  assert.ok((await inspect()).isError);
  assert.equal(f.board.submissions.length, 0);
});

test("Manager discovery distinguishes an approved request awaiting reservation from an active worker", async t => {
  const f = await fixture(t, { workspaceDiscovery: true });
  const manager = new Client({ name: "approval-observer", version: "1" });
  t.after(() => manager.close());
  await manager.connect(new StreamableHTTPClientTransport(new URL(f.mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${discoveryToken}` } },
  }));
  const list = async (args = {}) => (await manager.callTool({ name: "list_workspace_workers", arguments: args })).structuredContent;
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  assert.ok(!JSON.stringify(await list()).includes(created.requestId));
  const execute = f.runtime.execute.bind(f.runtime);
  let observed, absent, history;
  f.runtime.execute = async (...args) => {
    absent = !f.store.workerWorktrees.findRequest(created.requestId);
    observed = await list();
    history = await list({ view: "history" });
    return execute(...args);
  };
  assert.equal((await approveFixtureRequest(f, created.requestId)).state, "resolved");
  assert.equal(absent, true);
  assert.deepEqual(observed.workers, []);
  assert.equal(observed.admissions?.[0]?.requestId, created.requestId);
  assert.deepEqual(observed.requestOrder, [created.requestId]);
  assert.equal(observed.admissions[0].stage, "approved");
  assert.match(observed.admissions[0].reason, /reservation.*unconfirmed/i);
  assert.doesNotMatch(JSON.stringify(observed.admissions), /marker\.txt|workLocation|profile|brief|sessionId|branch|checkoutId/);
  assert.equal(observed.questionAccess.availability, "unavailable");
  assert.match(observed.questionAccess.reason, /access.*unknown/i);
  assert.deepEqual(history.admissions, []);
  const after = await list();
  assert.deepEqual(after.admissions, []);
  assert.equal(after.workers[0].sessionId, created.sessionId);
  assert.equal(after.workers[0].requestId, created.requestId);
  assert.deepEqual(after.requestOrder, [created.requestId]);
  assert.notEqual(after.workers[0].stage, "approved");
  const other = await f.addWorkspace("Other");
  assert.notEqual(other, f.workspaceId);
  assert.ok(!JSON.stringify(await list()).includes(created.requestId));
});

test("Manager discovery pages enrollments newest first without the operator's 30-request limit", async t => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  const initial = f.store.managerDelegations.request(created.requestId);
  const ids = [created.requestId];
  for (let i = 1; i <= 42; i++) {
    const key = hash("discovery-page-" + i);
    const item = { ...initial, requestId: "event_" + key, taskId: "task_" + key, sessionId: "session_" + key };
    f.store.managerDelegations.insert(item);
    ids.unshift(item.requestId);
  }
  const page = offset => f.store.managerDelegations.discoveryPage(f.workspaceId, offset, 20);
  assert.deepEqual([0, 20, 40].flatMap(page), ids);
  assert.deepEqual(f.store.managerDelegations.discoveryPage("workspace_other", 0, 20), []);
  assert.equal(f.store.managerDelegations.forWorkspace(f.workspaceId).length, 30);
});

test("preparing checkout reports only the latest supported phase, never native text", async () => {
  const { attemptDetail } = await import("@praxis/mcp");
  const phase = (id, status = "running") => ({ id, status, detail: "private token /private" });
  const progress = (phases, application, changes = {}) => attemptDetail({
    dispatch: "unsubmitted", preparation: "preparing", retention: "active",
    projectReadiness: { status: "preparing", detail: "private token /private", phases,
      application: application && { stage: "pre_assignment", ...application } },
    ...changes,
  });
  const downloads = phase("downloads");
  const installed = phase("install", "completed");
  const browser = phase("browser", "completed");
  const works = [
    [[downloads], undefined, /checking.*download/i],
    [[downloads, phase("install")], undefined, /installing.*dependencies/i],
    [[installed, phase("downloads", "completed"), phase("browser")], undefined, /checking.*browser/i],
    [[installed, browser, phase("verification", "waiting")], { status: "waiting_capacity" }, /waiting.*application.*slot/i],
    [[browser, phase("verification")], { status: "starting" }, /starting.*application/i],
    [[browser, phase("verification")], { status: "verifying" }, /checking.*application/i],
  ];
  for (const [phases, application, match] of works) {
    const message = progress(phases, application);
    assert.match(message, match);
    assert.match(message, /no submission yet/i);
    assert.match(message, /wait/i);
    assert.doesNotMatch(message, /private|token|retry|resubmit/i);
    if (phases.includes(browser)) assert.match(message, /last completed.*browser/i);
  }
  for (const text of [
    progress([]),
    progress([installed, phase("unknown")]),
    progress([phase("install"), phase("browser")]),
    progress([phase("browser"), phase("browser")]),
    progress([phase("verification")], { status: "passed" }),
    progress([phase("verification")], { status: "starting", stage: "post_work" }),
    progress([phase("browser")], { status: "verifying" }),
    progress([phase("browser")], undefined, { retention: "unverified" }),
    progress([], undefined, { projectReadiness: { status: "failed", phases: [phase("install")] } }),
  ]) {
    assert.match(text, /step.*unconfirmed.*wait.*refresh/i);
    assert.doesNotMatch(text, /starting|checking|installing|private|retry|resubmit/i);
  }
  assert.match(progress([installed]), /last completed.*install/i);
  assert.match(progress([downloads], undefined, { dispatch: "uncertain" }), /submission.*unknown/i);
  assert.doesNotMatch(progress([downloads], undefined, { preparation: "interrupted" }), /checking.*download/i);
});

test("attempt diagnostics distinguish active preparation, submission uncertainty and missing native evidence", async () => {
  const { attemptDetail } = await import("@praxis/mcp");
  assert.match(attemptDetail({ dispatch: "unsubmitted", preparation: "preparing" }), /prepar.*wait/i);
  assert.match(attemptDetail({ dispatch: "uncertain", preparation: "ready" }), /submission.*unknown.*before/i);
  const native = { taskId: "t_abcdef01", status: "blocked", runId: "91" };
  assert.match(attemptDetail({ native, retention: "unverified" }), /unavailable.*refresh/i);
  assert.match(attemptDetail({ native, retention: "active" }), /91.*unknown/i);
});

async function pairedFixture(t) {
  return pairedAccess(await fixture(t));
}

async function pairedAccess(f) {
  const { workspaceId, endpoint, operator } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const access = async (token, body, owner = false, origin = endpoint.origin) => {
    const response = await fetch(new URL(owner ? "/api/mcp/clients" : "/api/mcp/client", endpoint), {
      method: "POST", headers: { origin, authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.text();
    assert.ok(!data.includes(f.repository) && !data.includes(token) && !data.includes(hash(token)));
    return { status: response.status, ...(data && JSON.parse(data)) };
  };
  const admin = body => access(operator, { workspaceId, ...body }, true);
  const pair = async (name, requested, maxRequests = 1) => {
    const token = "praxis_client_" + Buffer.from(hash(name + randomUUID()), "hex").toString("base64url");
    const connect = () => access(token, { kind: "pair", name, requested });
    const pending = await connect();
    assert.equal(pending.status, 200, "a new connection needs its own review");
    assert.equal(pending.client.status, "pending");
    const send = body => access(token, { workspaceId, ...body });
    assert.equal((await send({ kind: "discover" })).status, 403);
    const input = { kind: "update", clientId: pending.client.id, version: pending.client.version,
      grant: { permissions: requested, expiresAt: Date.now() + 300_000, maxRequests } };
    const review = await admin(input);
    assert.equal(review.status, 200);
    assert.equal((await admin(input)).status, 409);
    assert.deepEqual((await connect()).client, review.client);
    return { send, token, connect, client: review.client, input: { ...input, version: review.client.version } };
  };
  return { ...f, access, admin, pair };
}

test("only native desktop review names each current paired requester without exposing access data", async t => {
  const f = await pairedFixture(t);
  const permissions = ["read", "execute"];
  const a = await f.pair("Local operator", permissions);
  const b = await f.pair("Local operator", permissions);
  const c = await f.pair("Work agent", permissions);
  const external = { action: "pick_workspace_root", kind: "desktop_request", operation: "request" };
  const submit = { ...external, submissionId: randomUUID() };
  const first = await a.send(submit);
  assert.equal(first.status, 200);
  assert.equal((await b.send({ ...external, submissionId: randomUUID() })).status, 200);
  assert.equal((await c.send({ ...external, submissionId: randomUUID() })).status, 200);
  const exchange = (input, workspace = f.workspaceId, desktop = true) =>
    f.store.desktopRequests.exchange(input, workspace, "operator", desktop);
  const list = (workspace = f.workspaceId) => exchange({ kind: "list" }, workspace).value.items;
  assert.equal(exchange({ kind: "list" }, f.workspaceId, false).kind, "invalid");
  assert.deepEqual(list("workspace_other"), []);
  const local = { action: "pick_workspace_root", submissionId: randomUUID(), workspaceId: f.workspaceId, kind: "request" };
  assert.equal(exchange(local, f.workspaceId, false).kind, "ok");
  const items = list();
  assert.equal(items.length, 4);
  assert.equal(items.find(row => row.actor === "operator").requester, undefined);
  for (const { client } of [a, b, c]) {
    const row = items.find(row => row.actor === client.id);
    assert.deepEqual(row.requester, { name: client.name, reference: client.id.slice(0, 8) });
    assert.ok(!JSON.stringify(items).includes(JSON.stringify(client.code)));
  }
  assert.doesNotMatch(JSON.stringify(items), /grantVersion|claimId|permissions|requested|secret|digest/);
  const status = await a.send({ ...submit, operation: "status" });
  assert.deepEqual(status, first);
  assert.doesNotMatch(JSON.stringify(status), /requester|Local operator|Work agent/);
  assert.ok(!JSON.stringify(status).includes(b.client.id));
  assert.equal((await f.admin({ ...a.input, grant: null })).status, 200);
  assert.equal((await f.admin(b.input)).status, 200);
  assert.deepEqual(list().map(row => row.actor).sort(), ["operator", c.client.id].sort());

  // A second test-only identity shares the same eight-character prefix.
  const other = await f.pair("Work agent", permissions);
  const collided = c.client.id.slice(0, 8) + other.client.id.slice(8);
  const db = new DatabaseSync(f.database);
  try { db.prepare("UPDATE mcp_clients SET id=? WHERE id=?").run(collided, other.client.id); }
  finally { db.close(); }
  assert.equal(list().find(row => row.actor === c.client.id).requester.reference, c.client.id);
  assert.equal((await other.send({ ...external, submissionId: randomUUID() })).status, 200);
  assert.equal(list().find(row => row.actor === collided).requester.reference, collided);
});

async function pairedStop(t, allowance = 2, held = false) {
  const f = held ? await heldClientFixture(t, "Test only this card.", allowance) : await pairedFixture(t);
  const owner = f.planner ?? await f.pair("Planner", ["read", "execute", "approve"], allowance);
  const reviewer = f.reviewer ?? await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = f.response ?? await owner.send(f.payload);
  if (held) {
    f.board.triageOwner.checkoutIdentity = async () => "a".repeat(16) + ":" + "b".repeat(32);
    f.board.prepareHeldCardAdoption = async (operation, scope) => ({ operation, scope, digest: "d".repeat(64) });
    f.board.adoptPreparedWorktree = async ({ scope }) => ({ released: "todo", card: scope.card });
  }
  const initial = await reviewer.send({ kind: "inspect", requestId });
  assert.equal((await reviewer.send({ kind: "decide", requestId, approvalId: initial.approvalId, decision: "approve" })).state, "resolved");
  const { record } = f.store.workerWorktrees.findRequest(requestId);
  const card = record.native.taskId;
  if (!held) f.board.intakeBoard = "a".repeat(64);
  const board = join(record.source.workspaceRoot, "stop.fixture");
  await writeFile(board, "Native board");
  let activeRunId = "41", count = 0, receipt, generation = 2, finalStatus = "done";
  const scope = () => ({ board, card, claim: "a".repeat(64), epoch: 1, generation, identity: "c".repeat(64), run: 41 });
  f.board.observePreparedWorktrees = () => new Map([[record.id, {
    taskId: card, status: activeRunId ? "running" : finalStatus, runId: activeRunId ?? "41", activeRunId,
    ...(!activeRunId && finalStatus === "blocked" && { outcome: "failed", summary: "Stop confirmed. The worker exited." }),
    workerSettled: !activeRunId, release: false,
  }]]);
  f.board.triageOwner = {
    stopCapability: async () => ({ available: true }),
    stopScope: async (target, run) => target === card && run === 41 && activeRunId === "41" ? scope() : { denied: "active-run" },
    requestStop: async (admission, authorize) => {
      authorize();
      assert.deepEqual(admission.scope, { ...scope(), approval: admission.scope.approval });
      count++;
      receipt = { operation: admission.operation, digest: admission.digest, approval: admission.scope.approval,
        card, run: 41, state: "requested" };
      return { uncertain: "Response lost." };
    },
    observeStop: async (admission, authorize) => {
      authorize();
      return receipt?.operation === admission.operation ? receipt : { unavailable: true };
    },
  };
  f.board.observePreparedWorktree = async () => f.board.observePreparedWorktrees().get(record.id);
  const submit = { kind: "request_stop", requestId, runId: "41", submissionId: randomUUID() };
  const prepare = async () => {
    const receipt = await owner.send(submit);
    assert.equal(receipt.status, 200);
    const review = await reviewer.send({ kind: "inspect", requestId: receipt.requestId });
    assert.equal(review.state, "attention");
    return { kind: "decide", requestId: receipt.requestId, approvalId: review.approvalId, decision: "approve" };
  };
  return { f, owner, reviewer, submit, record, prepare, stops: () => count, replace: run => { activeRunId = run; },
    change: () => { generation++; }, settle: (state, status = "done") => { receipt.state = state; activeRunId = undefined; finalStatus = status; } };
}

test("paired assignment follow directs confirmed stops to the checkout after reconnect", async t => {
  const { f, owner, reviewer, submit, prepare, settle } = await pairedStop(t);
  const decision = await prepare();
  await reviewer.send(decision);
  settle("confirmed", "blocked");
  assert.equal((await owner.send({ kind: "follow", requestId: decision.requestId })).outcome, "confirmed");
  await owner.connect();
  const stopped = await owner.send({ kind: "follow", requestId: submit.requestId });
  assert.equal(stopped.runId, "41");
  assert.equal(stopped.stage, "blocked");
  assert.match(stopped.nextAction, /stop confirmed/i);
  assert.match(stopped.nextAction, /review.*checkout/i);
  assert.doesNotMatch(stopped.nextAction, /question|failure|retry/i);
  assert.ok(!JSON.stringify(stopped).includes(decision.requestId));
  f.board.intakeBoard = "b".repeat(64);
  const changed = await owner.send({ kind: "follow", requestId: submit.requestId });
  assert.doesNotMatch(changed.nextAction, /stop confirmed/i);
});

test("paired assignment follow distinguishes a reviewed stop from an ordinary blocker", async t => {
  const { owner, reviewer, submit, prepare, settle, replace, stops } = await pairedStop(t);
  const assignment = () => owner.send({ kind: "follow", requestId: submit.requestId });
  const decision = await prepare();
  await reviewer.send(decision);
  assert.equal((await owner.send({ kind: "follow", requestId: decision.requestId })).outcome, "stopping");
  const pending = await assignment();
  assert.equal(pending.stage, "running");
  assert.match(pending.nextAction, /stop review/i);
  assert.doesNotMatch(pending.nextAction, /exit confirmed|worker exited/i);
  settle("confirmed", "blocked");
  assert.equal((await owner.send({ kind: "follow", requestId: decision.requestId })).outcome, "confirmed");
  assert.match((await assignment()).nextAction, /stop confirmed/i);
  replace("42");
  const next = await assignment();
  assert.equal(next.runId, "42");
  assert.doesNotMatch(next.nextAction, /stop review|stop confirmed/i);
  assert.equal(stops(), 1);
});

test("paired assignment follow cannot turn worker text or a superseded stop into a confirmed exit", async t => {
  const { owner, reviewer, submit, prepare, settle, stops } = await pairedStop(t);
  const decision = await prepare();
  await reviewer.send(decision);
  settle("superseded", "blocked");
  assert.equal((await owner.send({ kind: "follow", requestId: decision.requestId })).outcome, "superseded");
  const blocked = await owner.send({ kind: "follow", requestId: submit.requestId });
  assert.equal(blocked.stage, "blocked");
  assert.match(blocked.nextAction, /question or failure/i);
  assert.doesNotMatch(blocked.nextAction, /stop confirmed/i);
  assert.equal(stops(), 1);
});

test("paired assignment follow drops denied stop guidance", async t => {
  const { owner, reviewer, submit, prepare, stops } = await pairedStop(t);
  const decision = await prepare();
  const follow = () => owner.send({ kind: "follow", requestId: submit.requestId });
  assert.match((await follow()).nextAction, /stop review/i);
  await reviewer.send({ ...decision, decision: "deny" });
  const result = await follow();
  assert.equal(result.stage, "running");
  assert.doesNotMatch(result.nextAction, /stop review|stop confirmed/i);
  assert.equal(stops(), 0);
});

test("paired live stop requires independent review and a confirmed receipt even after losing the response", async t => {
  const { f, owner, reviewer, submit, prepare, record, stops, settle } = await pairedStop(t);
  const other = await f.pair("Another", ["read", "execute"]);
  assert.equal((await other.send(submit)).status, 403);
  assert.equal((await reviewer.send(submit)).status, 403);
  assert.equal((await owner.send({ ...submit, workspaceId: "workspace_other" })).status, 403);
  assert.equal((await owner.send({ ...submit, runId: "42" })).status, 409);
  const decision = await prepare();
  const { requestId } = decision;
  assert.notEqual(requestId, submit.requestId);
  assert.equal((await owner.send(submit)).requestId, requestId);
  assert.equal((await owner.connect()).client.used, 2);
  assert.equal((await other.send({ kind: "follow", requestId })).status, 403);
  const review = await reviewer.send({ kind: "inspect", requestId });
  assert.equal(review.action, "request_stop");
  assert.equal(review.delegationId, submit.requestId);
  assert.equal(review.requestedBy, owner.client.id);
  assert.equal(review.runId, "41");
  assert.equal(review.sessionId, record.sessionId);
  assert.equal(review.nativeId, record.native.taskId);
  assert.match(review.guidance, /retain/i);
  assert.ok((await reviewer.send({ kind: "discover" })).requests.some(r => r.requestId === requestId));
  assert.equal((await owner.send(decision)).code, "independent_review");
  assert.equal((await reviewer.send({ ...decision, approvalId: "approval_not_this" })).status, 409);
  assert.equal(stops(), 0);
  await reviewer.send(decision);
  assert.equal(stops(), 1);
  await owner.connect();
  const follow = () => owner.send({ kind: "follow", requestId });
  assert.equal((await follow()).outcome, "stopping");
  assert.equal((await reviewer.send(decision)).status, 409);
  assert.equal((await owner.send(submit)).requestId, requestId);
  settle("confirmed");
  const confirmed = await follow();
  assert.equal(confirmed.outcome, "confirmed");
  assert.equal(confirmed.retained, true);
  assert.equal((await follow()).outcome, "confirmed");
  assert.equal(f.board.submissions.length, 1);
  assert.equal(stops(), 1);
  const { audit } = await f.admin({ kind: "list" });
  assert.equal(audit.filter(a => a.event === "bind" && a.requestId === requestId).length, 1);
  assert.doesNotMatch(JSON.stringify(audit), /stop.fixture/);
});

test("paired live stop covers an adopted ticket and yields an unapproved review to the owner after revocation", async t => {
  const { f, owner, reviewer, record, prepare, stops } = await pairedStop(t, 2, true);
  assert.equal(record.adoption.card, record.native.taskId);
  const decision = await prepare();
  assert.equal(f.runtime.stops.runForReview(record, "41"), undefined);
  assert.equal((await f.admin({ ...owner.input, grant: null })).status, 200);
  assert.equal(f.runtime.stops.runForReview(record, "41"), "41");
  assert.equal((await reviewer.send({ kind: "follow", requestId: decision.requestId })).status, 403);
  await assert.rejects(f.approvals.decide({ requestId: decision.requestId, approvalId: decision.approvalId, decision: "approve" }));
  assert.equal(stops(), 0);
});

test("paired live stop keeps a sent request reserved when a client loses access", async t => {
  const { f, owner, reviewer, record, prepare, stops, settle } = await pairedStop(t, 2, true);
  const decision = await prepare();
  await reviewer.send(decision);
  assert.equal(stops(), 1);
  assert.equal((await f.admin({ ...owner.input, grant: null })).status, 200);
  assert.equal(f.runtime.stops.runForReview(record, "41"), undefined);
  const follow = { kind: "follow", requestId: decision.requestId };
  assert.equal((await owner.send(follow)).status, 403);
  assert.equal((await reviewer.send(follow)).outcome, "stopping");
  assert.equal((await reviewer.send(decision)).status, 403);
  settle("confirmed");
  await reviewer.connect();
  const receipt = await reviewer.send(follow);
  assert.equal(receipt.outcome, "confirmed");
  assert.equal(receipt.retained, true);
  assert.equal(receipt.approvalId, undefined);
  assert.equal((await owner.send(follow)).status, 403);
  assert.equal(stops(), 1);
});

test("paired live stop separates a superseded request from a confirmed exit", async t => {
  const { owner, reviewer, prepare, settle, stops } = await pairedStop(t);
  const decision = await prepare();
  await reviewer.send(decision);
  settle("superseded");
  const result = await owner.send({ kind: "follow", requestId: decision.requestId });
  assert.equal(result.outcome, "superseded");
  assert.equal(result.retained, undefined);
  assert.equal(stops(), 1);
});

for (const mode of ["denied", "replaced", "terminal", "claim", "quota", "grant", "applicant", "reviewer"]) {
  test("paired live stop refuses " + mode + " without affecting any worker", async t => {
    const { f, owner, reviewer, prepare, submit, stops, change, replace } = await pairedStop(t, mode === "quota" ? 1 : 3);
    if (mode === "quota") {
      assert.equal((await owner.send(submit)).status, 429);
      assert.equal((await owner.connect()).client.used, 1);
      return;
    }
    const decision = await prepare();
    if (mode === "replaced") replace("42");
    if (mode === "terminal") replace(undefined);
    if (mode === "claim") change();
    if (mode === "grant") assert.equal((await f.admin(owner.input)).status, 200);
    if (mode === "denied") decision.decision = "deny";
    let entered = false;
    if (mode === "reviewer" || mode === "applicant") {
      const deliver = f.board.triageOwner.requestStop;
      f.board.triageOwner.requestStop = async (...args) => {
        entered = true;
        const grant = mode === "reviewer" ? reviewer : owner;
        assert.equal((await f.admin({ ...grant.input, grant: null })).status, 200);
        return deliver(...args);
      };
    }
    const result = await reviewer.send(decision);
    if (mode === "reviewer" || mode === "applicant") assert.ok(entered);
    if (mode === "denied") {
      assert.equal(result.state, "denied");
      assert.equal(result.outcome, "not_requested");
      const fresh = await owner.send({ ...submit, submissionId: randomUUID() });
      assert.equal(fresh.state, "review_requested");
      assert.notEqual(fresh.requestId, decision.requestId);
    } else assert.ok(result.status >= 400 || result.state === "invalidated");
    assert.equal(stops(), 0);
  });
}
test("paired desktop review ties each local action and readback to a grant and charges only a fresh request", async t => {
  const f = await pairedFixture(t);
  const a = await f.pair("Planner", ["read", "execute"]);
  const b = await f.pair("Independent", ["read", "execute", "admin"]);
  const read = await f.pair("Observer", ["read"]);
  const data = { submissionId: randomUUID(), action: "pick_workspace_root" };
  const submit = { ...data, kind: "desktop_request", operation: "request" };
  const native = input => f.store.desktopRequests.exchange({ ...data, workspaceId: f.workspaceId, ...input }, f.workspaceId, "operator", true);
  assert.equal((await read.send(submit)).status, 403);
  assert.equal((await a.send({ ...submit, action: "apply_setup" })).status, 403);
  for (const action of ["check_desktop_update", "update_desktop", "export_report"]) {
    assert.equal((await a.send({ ...submit, action })).status, 403);
  }
  assert.equal((await a.send({ ...submit, workspaceId: "workspace_other" })).status, 403);
  assert.equal((await a.send({ ...submit, path: "private" })).status, 400);
  assert.equal((await a.send({ ...submit, operation: "begin", claimId: randomUUID() })).status, 400);
  const receipt = await a.send(submit);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.receipt.actor, a.client.id);
  assert.equal(receipt.receipt.status, "pending");
  assert.deepEqual(await a.send(submit), receipt);
  assert.equal((await a.send({ ...submit, submissionId: randomUUID() })).status, 429);
  assert.equal((await b.send({ ...submit, operation: "status" })).status, 409);
  assert.equal((await b.send({ ...submit, operation: "cancel" })).status, 409);
  const claim = { kind: "begin", claimId: randomUUID() };
  assert.equal(native(claim).value.status, "running");
  assert.equal((await a.send({ ...submit, operation: "cancel" })).status, 409);
  assert.equal(native({ ...claim, kind: "finish", outcome: "selected" }).value.status, "completed");
  const result = await a.send({ ...submit, operation: "status" });
  assert.equal(result.receipt.outcome, "selected");
  assert.doesNotMatch(JSON.stringify(result), /private|claimId|grantVersion/);
  assert.equal((await a.connect()).client.used, 1);
  const audit = (await f.admin({ kind: "list" })).audit.filter(row => row.event === "desktop_request");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].clientId, a.client.id);
  assert.ok(!JSON.stringify(audit).includes(data.submissionId));
});

test("paired desktop review cannot survive revocation, changed grants or expiry before the owner acts", async t => {
  const f = await pairedFixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const mode of ["withdraw", "revoke", "edit", "expire"]) {
    const a = await f.pair("Desktop " + mode, ["read", "execute", "admin"]);
    const data = { submissionId: randomUUID(), action: "apply_setup" };
    const submit = { ...data, kind: "desktop_request", operation: "request" };
    const owner = input => f.store.desktopRequests.exchange(input, f.workspaceId, "operator", true);
    assert.equal((await a.send(submit)).status, 200);
    if (mode === "withdraw") assert.equal((await a.send({ ...submit, operation: "cancel" })).receipt.status, "cancelled");
    if (mode === "revoke") assert.equal((await f.admin({ ...a.input, grant: null })).status, 200);
    if (mode === "edit") assert.equal((await f.admin(a.input)).status, 200);
    if (mode === "expire") now += 301_000;
    const claim = { ...data, workspaceId: f.workspaceId, kind: "begin", claimId: randomUUID() };
    assert.equal(owner(claim).kind, "conflict");
    assert.deepEqual(owner({ kind: "list" }).value.items, []);
    if (mode !== "withdraw") assert.equal((await a.send({ ...submit, operation: "status" })).status, mode === "edit" ? 409 : 403);
  }
});

for (const sent of [false, true]) {
  test("standalone operator stop respects the revoked client's existing review, sent " + sent, async t => {
    const { f, owner, reviewer, submit, prepare, stops, settle } = await pairedStop(t);
    const decision = await prepare();
    const local = () => f.request({ ...submit, workspaceId: f.workspaceId, submissionId: randomUUID() });
    assert.equal((await local()).status, 409);
    if (sent) await reviewer.send(decision);
    assert.equal((await f.admin({ ...owner.input, grant: null })).status, 200);
    const next = await local();
    if (sent) {
      assert.equal(next.status, 409);
      const follow = { kind: "follow", requestId: decision.requestId };
      assert.equal((await reviewer.send(follow)).outcome, "stopping");
      settle("confirmed");
      assert.equal((await reviewer.send(follow)).outcome, "confirmed");
    } else {
      assert.equal(next.status, 200);
      assert.notEqual(next.body.requestId, decision.requestId);
      assert.equal((await reviewer.send(decision)).status, 403);
      await assert.rejects(f.approvals.decide(decision));
      const replacement = await f.approvals.inspect(next.body.requestId);
      assert.equal(replacement.state, "attention");
      assert.equal(stops(), 0);
      await f.approvals.decide({ requestId: replacement.requestId, approvalId: replacement.approval.id, decision: "approve" });
    }
    assert.equal(stops(), 1);
    assert.equal((await local()).status, 409);
  });
}

async function standaloneStop(t) {
  const { f, owner, submit: source, record, stops, replace, change, settle } = await pairedStop(t);
  const { requestId } = source;
  assert.equal((await f.admin({ ...owner.input, grant: null })).status, 200);
  assert.equal((await owner.send({ kind: "follow", requestId })).status, 403);
  const input = { kind: "request_stop", workspaceId: f.workspaceId, requestId, runId: "41", submissionId: randomUUID() };
  const submit = (changes = {}) => f.request({ ...input, ...changes });
  return { f, input, submit, owner, record, stops, replace, change, settle: () => settle("confirmed") };
}

test("standalone operator stop opens one review after revocation and reconciles a lost response without repeating it", async t => {
  const { f, input, submit, owner, record, stops, settle } = await standaloneStop(t);
  const review = await submit();
  assert.equal(review.status, 200);
  assert.equal(review.body.status, "review_requested");
  const { requestId } = review.body;
  assert.notEqual(requestId, input.requestId);
  assert.equal(review.body.delegationId, input.requestId);
  assert.equal(review.body.runId, input.runId);
  assert.equal(review.body.nativeId, record.native.taskId);
  assert.match(review.body.nextAction, /Activity.*retain/i);
  assert.equal((await submit()).body.requestId, requestId);
  assert.equal((await submit({ submissionId: randomUUID() })).status, 409);
  const action = await f.approvals.inspect(requestId);
  assert.equal(action.state, "attention");
  assert.equal(action.action.kind, "task.stop");
  assert.equal(action.actorId, "principal_local_worker_stop");
  assert.equal(action.heldTicket, undefined);
  assert.deepEqual(action.stopReview, { runId: "41", nativeId: record.native.taskId });
  const approve = { requestId, approvalId: action.approval.id, decision: "approve" };
  await assert.rejects(f.approvals.decide({ ...approve, approvalId: "approval_unrelated" }));
  assert.equal(stops(), 0);
  const stopping = await f.approvals.decide(approve);
  assert.equal(stopping.native.status, "stopping");
  assert.match(stopping.native.output.text, /Waiting.*exit/i);
  assert.equal((await submit()).body.requestId, requestId);
  assert.equal((await submit({ submissionId: randomUUID() })).status, 409);
  await assert.rejects(f.approvals.decide(approve), { code: "already_decided" });
  assert.equal((await owner.send({ kind: "inspect", requestId })).status, 403);
  settle();
  const stopped = await f.approvals.inspect(requestId);
  assert.equal(stopped.native.status, "stopped");
  assert.match(stopped.native.output.text, /retained checkout/i);
  assert.equal(f.store.workerWorktrees.stopRequest(requestId).outcome, "confirmed");
  assert.equal((await f.approvals.inspect(requestId)).native.status, "stopped");
  assert.equal((await submit({ submissionId: randomUUID() })).status, 409);
  assert.equal(stops(), 1);
  assert.equal(f.board.submissions.length, 1);
  assert.equal((await owner.connect()).status, 403);
  const admin = await f.admin({ kind: "list" });
  const revoked = admin.clients.find(client => client.id === owner.client.id);
  assert.equal(revoked.status, "revoked");
  assert.deepEqual(revoked.permissions, []);
});

test("standalone operator stop refuses a non-owner, stale run, wrong workspace or manual control", async t => {
  const { f, input, submit, owner, record, stops, replace } = await standaloneStop(t);
  const external = await fetch(f.endpoint, { method: "POST", headers: { origin: f.endpoint.origin,
    authorization: "Bearer " + owner.token, "content-type": "application/json" }, body: JSON.stringify(input) });
  assert.equal(external.status, 401);
  assert.equal((await submit({ workspaceId: "workspace_other" })).status, 409);
  assert.equal((await submit({ requestId: "event_unrelated" })).status, 409);
  assert.equal((await submit({ runId: "42" })).status, 409);
  assert.equal((await submit({ runId: "041" })).status, 400);
  assert.equal((await submit({ runId: "9007199254740992" })).status, 400);
  assert.equal((await submit({ extra: true })).status, 400);
  const control = { mode: "manual", revision: randomUUID(), assignmentDigest: "a".repeat(64) };
  assert.ok(f.store.compareSessionControl(record.sessionId, undefined, control));
  assert.equal((await submit()).status, 409);
  assert.ok(f.store.compareSessionControl(record.sessionId, control.revision, undefined));
  assert.equal(f.store.workerWorktrees.latestStop(record.id, 41), undefined);
  const result = await submit();
  assert.equal(result.status, 200);
  const review = await f.approvals.inspect(result.body.requestId);
  replace("42");
  await assert.rejects(f.approvals.decide({ requestId: review.requestId, approvalId: review.approval.id,
    decision: "approve" }), { code: "invalidated" });
  assert.equal((await submit()).status, 409);
  assert.equal(stops(), 0);
});

test("standalone operator stop refuses a switched workspace or manual takeover before delivery", async t => {
  const { f, submit, record, stops } = await standaloneStop(t);
  const review = await f.approvals.inspect((await submit()).body.requestId);
  const approval = { requestId: review.requestId, approvalId: review.approval.id, decision: "approve" };
  await f.addWorkspace("Other");
  await assert.rejects(f.approvals.decide(approval));
  assert.equal(stops(), 0);
  f.store.workspaces.select(f.workspaceId);
  const next = await f.approvals.inspect(review.requestId);
  const current = next.state === "attention" ? next :
    await f.approvals.inspect((await submit({ submissionId: randomUUID() })).body.requestId);
  assert.equal(current.state, "attention");
  const control = { mode: "manual", revision: randomUUID(), assignmentDigest: "a".repeat(64) };
  assert.ok(f.store.compareSessionControl(record.sessionId, undefined, control));
  await assert.rejects(f.approvals.decide({ requestId: current.requestId, approvalId: current.approval.id, decision: "approve" }));
  assert.equal(stops(), 0);
  assert.equal(f.store.sessionControl(record.sessionId).mode, "manual");
});

test("standalone operator stop preserves denial and rechecks the owner generation at approval", async t => {
  const { f, submit, change, stops } = await standaloneStop(t);
  const decide = (review, decision) => f.approvals.decide({ requestId: review.requestId, approvalId: review.approval.id, decision });
  const denied = await submit();
  assert.equal(denied.status, 200);
  const first = await f.approvals.inspect(denied.body.requestId);
  assert.equal((await decide(first, "deny")).state, "denied");
  const repeated = (await submit()).body;
  assert.equal(repeated.requestId, first.requestId);
  assert.equal(repeated.status, "existing_review");
  assert.match(repeated.nextAction, /original.*Activity/i);
  const second = await f.approvals.inspect((await submit({ submissionId: randomUUID() })).body.requestId);
  assert.notEqual(first.requestId, second.requestId);
  change();
  await assert.rejects(decide(second, "approve"), { code: "invalidated" });
  assert.equal(stops(), 0);
});

async function heldClientFixture(t, requirements, allowance = 1) {
  const f = await pairedFixture(t);
  const title = "Independent review of the original held task";
  const board = f.board.intakeBoard = "fixture-intake-board";
  const nativeId = "t_aabb1234";
  const { id } = f.store.ticketIntake.reserve(board,
    { workspaceId: f.workspaceId, requestId: "intake-paired", title, requirements });
  assert.ok(f.store.ticketIntake.bind(id, nativeId, true));
  f.board.readIntake = (_key, expected) => ({ nativeId, status: "blocked", started: false, assignee: null,
    task: { id: "task_original_held", title }, contentMatches: expected?.title === title && expected.body === requirements });
  f.board.triageOwner = { preparedCapability: async () => ({ available: true }) };
  const planner = await f.pair("Planner", ["read", "execute"], allowance);
  const reviewer = await f.pair("Reviewer", ["read", "approve"]);
  const response = await planner.send({ ...f.payload, heldTicket: { board, nativeId } });
  return { ...f, planner, reviewer, response, original: { title, body: requirements } };
}

test("paired held ticket lookup returns only the native selection for a confirmed Jira card", async t => {
  const f = await jiraHeldFixture(t, true);
  const a = await pairedAccess(f);
  const client = await a.pair("Planner", ["read", "execute"]);
  const { board, nativeId } = f.selection.heldTicket;
  const task = { nativeId, status: "blocked", assignee: null, task: { title: f.current.title } };
  f.board.list = async () => [task];
  const lookup = { kind: "held_tickets", offset: 0, limit: 1 };
  const page = await client.send(lookup);
  assert.equal(page.status, 200);
  assert.deepEqual(page.items, [{ board, nativeId, title: f.current.title, issueKey: "PAX-7", readiness: "jira_check_required" }]);
  assert.equal(page.nextOffset, null);
  assert.doesNotMatch(JSON.stringify(page), /jira_issue|site|requirements|Keep it held|token|intakeKey/);
  assert.equal((await client.connect()).client.used, 0);
  assert.equal(f.checks.length, 0);
  assert.deepEqual(f.board.submissions, []);
  const heldTicket = { board: page.items[0].board, nativeId: page.items[0].nativeId };
  const denied = await client.send({ ...f.payload, heldTicket });
  assert.equal(denied.status, 409);
  assert.equal(f.checks.length, 1, "Jira admission remains a separate mandatory decision");
  assert.deepEqual(f.board.submissions, []);
});

test("paired held ticket pages skip mismatched, private, started and unrelated cards without disclosing their contents", async t => {
  const f = await pairedFixture(t);
  const a = await f.pair("Planner", ["read", "execute"]);
  const board = f.board.intakeBoard = "fixture-intake-board";
  const records = new Map(), rows = [];
  for (const [index, title] of ["Another workspace", "Before edit", "token=private", "Already run", "Held ticket"].entries()) {
    const nativeId = "t_aabb123" + index;
    const task = { nativeId, status: "blocked", assignee: null, task: { title } };
    rows.push(task);
    if (!index) continue;
    const { id } = f.store.ticketIntake.reserve(board,
      { workspaceId: f.workspaceId, requestId: randomUUID(), title, requirements: "Local contents" });
    assert.ok(f.store.ticketIntake.bind(id, nativeId, true));
    records.set(id, { ...task, started: index === 3, contentMatches: index !== 1 });
  }
  f.board.list = async () => rows;
  f.board.readIntake = key => records.get(key);
  const lookup = { kind: "held_tickets", offset: 0, limit: 1 };
  const seen = [];
  let offset = 0;
  do {
    const page = await a.send({ ...lookup, offset });
    assert.equal(page.status, 200);
    assert.ok(page.items.length <= 1);
    assert.ok(page.nextOffset === null || (page.nextOffset > offset && page.nextOffset <= rows.length));
    offset = page.nextOffset;
    seen.push(...page.items);
  } while (offset !== null);
  assert.deepEqual(seen, [{ board, nativeId: "t_aabb1234", title: "Held ticket", readiness: "review_required" }]);
  assert.equal((await a.send({ ...lookup, limit: 26 })).status, 400);
  assert.equal((await a.send({ ...lookup, offset: -1 })).status, 400);
  assert.equal((await a.send({ ...lookup, workspaceId: "workspace_different" })).status, 403);
  const observer = await f.pair("Observer", ["read"]);
  assert.equal((await observer.send(lookup)).status, 403);
  f.board.list = async () => { throw Error("private board"); };
  const failure = await a.send(lookup);
  assert.equal(failure.status, 503);
  assert.ok(failure.nextAction && !JSON.stringify(failure).includes("private"));
  f.board.list = async () => {
    await f.admin({ ...a.input, grant: null });
    return rows;
  };
  assert.equal((await a.send(lookup)).status, 403);
  assert.deepEqual(f.board.submissions, []);
});

test("paired held ticket lookup stops on expiry even when the board was previously available", async t => {
  const f = await pairedFixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const client = await f.pair("Planner", ["read", "execute"]);
  f.board.intakeBoard = "fixture-intake-board";
  f.board.list = async () => { now += 301_000; return []; };
  assert.equal((await client.send({ kind: "held_tickets", limit: 10, offset: 0 })).status, 403);
  assert.equal((await client.send({ kind: "held_tickets", limit: 10, offset: 0 })).status, 403);
});

test("paired independent review includes the exact original held card outside the instructions", async t => {
  const f = await heldClientFixture(t, "Original requirements. Check the draft before dispatch.");
  assert.equal(f.response.status, 200);
  const inspect = { kind: "inspect", requestId: f.response.requestId };
  const reviewed = await f.reviewer.send(inspect);
  assert.deepEqual(reviewed.originalTicket, f.original);
  assert.equal((await f.planner.send(inspect)).originalTicket, undefined);
  assert.equal((await f.reviewer.send({ ...inspect, kind: "follow" })).originalTicket, undefined);
  assert.doesNotMatch(JSON.stringify(await f.reviewer.send({ kind: "discover" })), /Original requirements/);
  // The host and the fixture use separate connections to this ledger.
  const ledger = Object.getPrototypeOf(f.store.ticketIntake);
  const current = ledger.confirmedAdoption;
  t.mock.method(ledger, "confirmedAdoption", function (...args) {
    const record = current.apply(this, args);
    return { ...record, original: { ...record.original, requirements: "Changed after review." } };
  });
  const changed = await f.reviewer.send(inspect);
  assert.equal(changed.status, 409);
  assert.doesNotMatch(JSON.stringify(changed), /Changed after review/);
  assert.equal((await f.reviewer.send({ ...inspect, kind: "decide", approvalId: reviewed.approvalId, decision: "approve" })).status, 409);
  assert.equal(f.board.submissions.length, 0);
});

test("paired approval adopts only the reviewed ticket and exact instructions once after a lost response", async t => {
  const f = await heldClientFixture(t, "Original requirements. Check the draft before dispatch.");
  const requestId = f.response.requestId;
  const reviewed = await f.reviewer.send({ kind: "inspect", requestId });
  const input = { kind: "decide", requestId, decision: "approve", approvalId: reviewed.approvalId };
  f.board.triageOwner.checkoutIdentity = async () => "a".repeat(16) + ":" + "b".repeat(32);
  f.board.prepareHeldCardAdoption = async (operation, scope) => ({ operation, scope, digest: "d".repeat(64) });
  const sent = [];
  f.board.adoptPreparedWorktree = async ({ scope }) => {
    sent.push({ title: scope.title, body: scope.body, instructions: scope.instructions, card: scope.card });
    return { uncertain: "The test discarded the native response." };
  };
  assert.equal((await f.reviewer.send(input)).state, "uncertain");
  assert.equal((await f.reviewer.send(input)).status, 409);
  assert.deepEqual(sent, [{ ...reviewed.originalTicket, instructions: reviewed.workerBrief, card: reviewed.scope.nativeId }]);
  assert.deepEqual(f.board.submissions, []);
});

test("paired review preserves the original Jira description with a Manager command", async t => {
  const criteria = "Show the correct normal turn input and the distinct /init form.";
  const f = await heldClientFixture(t, criteria);
  assert.equal(f.response.status, 200);
  const review = await f.reviewer.send({ kind: "inspect", requestId: f.response.requestId });
  assert.deepEqual(review.originalTicket, f.original);
  assert.equal(review.originalTicket.body, criteria);
  assert.equal((await f.planner.send({ kind: "discover" })).remaining, 0);
  assert.equal(f.board.submissions.length, 0);
});

test("paired review refuses local path roots outside the usual home directories", async t => {
  const f = await heldClientFixture(t, "Read /data/private-fixture/message.txt.");
  assert.equal(f.response.status, 400);
  assert.equal(f.response.stage, "preflight");
  assert.match(f.response.reason, /original ticket/i);
  assert.match(f.response.nextAction, /ticket/i);
  assert.equal((await f.reviewer.send({ kind: "discover" })).requests.length, 0);
  assert.doesNotMatch(JSON.stringify(f.response), /private-fixture/);
  assert.equal((await f.planner.send({ kind: "discover" })).remaining, 1);
  assert.equal(f.board.submissions.length, 0);
});

test("paired delegation rejects hidden private held requirements before saving or charging", async t => {
  const f = await heldClientFixture(t, "Run this.\nAPI_KEY=private-fixture");
  assert.equal(f.response.status, 400);
  assert.equal(f.response.stage, "preflight");
  assert.doesNotMatch(JSON.stringify(f.response), /private-fixture/);
  assert.equal((await f.planner.send({ kind: "discover" })).remaining, 1);
  assert.equal(f.board.submissions.length, 0);
});

test("paired clients let only an independent reviewer inspect the exact bounded worker brief", async t => {
  const f = await pairedFixture(t);
  const planner = await f.pair("Planner", ["read", "execute", "approve"]);
  const reviewer = await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = await planner.send(f.payload);
  const inspect = { kind: "inspect", requestId };
  const expected = f.store.managerDelegations.request(requestId).brief;
  assert.match(expected, /AGENTS\.md.*\nKeep the fixture marker one line\./);
  assert.equal((await planner.send(inspect)).workerBrief, undefined);
  assert.equal((await reviewer.send({ ...inspect, kind: "follow" })).workerBrief, undefined);
  const card = await reviewer.send(inspect);
  assert.equal(card.workerBrief, expected);
  assert.match(expected, /Use the prepared checkout/);
  assert.match(expected, /scripts\/praxis-worker-checks\.mjs/);
  assert.match(expected, /PLAYWRIGHT_BROWSERS_PATH/);
  const blind = await f.pair("No read access", ["approve"]);
  assert.equal((await blind.send(inspect)).status, 403);
  assert.equal((await blind.send({ kind: "decide", requestId, decision: "approve", approvalId: card.approvalId })).status, 403);
  assert.equal(f.board.submissions.length, 0);
  assert.match(card.guidance, /untrusted/i);
  assert.doesNotMatch(JSON.stringify(await reviewer.send({ kind: "discover" })), /fixture marker one line/);
});

test("paired reviewers cannot receive local secrets in varied formats or path conventions", async () => {
  const { requireReviewableBrief, requireVisibleScope } = await import("../../packages/shell/dist/manager/client-access.js");
  for (const example of [
    "/data/private", "Config: /vol/private", "FILE=/media/system/config", "Read (/custom-root/hidden)",
    "Root /sensitive", "Inspect //host/private/file", "Read /組織/知識.txt", "Use /Volumes/Data/fixture",
    "file:///data/example", "file://local/share/name", "SERVICE_API_KEY=fixture", "export DB_PASSWORD='fake value'", "token: sample",
    '"accessToken": "example"', "Authorization: Basic Zml4dHVyZQ==", "X-Api-Key: sample",
    "postgres://user:fixture@localhost/db", "https://example.test/?access_token=sample",
    "-----BEGIN OPENSSH PRIVATE KEY-----", "Use ~/private/file", "See /root/private.txt",
    "Read /etc/private.conf", "Read \\\\server\\share\\file", "ssh-ed25519 AAAAfixture",
    "client_secret =\nfixture", "refresh-token: fixture", "AWS_SECRET_ACCESS_KEY=fixture",
  ]) {
    for (const check of [() => requireReviewableBrief("Heading\n" + example), () => requireVisibleScope([example])]) {
      assert.throws(check, e => e.status === 400 && e.stage === "preflight" && !e.message.includes(example));
    }
  }
  const policy = "Read [Axioms](https://github.com/org/policy/blob/main/core/AXIOMS.md).";
  assert.equal(requireReviewableBrief(policy), policy);
  assert.equal(requireReviewableBrief("Read docs/README.md\nDo not expose credentials."), "Read docs/README.md\nDo not expose credentials.");
});

test("paired worker briefs preserve the Manager initialization command in prose", async () => {
  const { requireReviewableBrief } = await import("../../packages/shell/dist/manager/client-access.js");
  const brief = "Show the correct normal turn input and the distinct /init form.";
  assert.equal(requireReviewableBrief(brief), brief);
});

test("paired worker briefs reject initialization command path suffixes and private paths", async () => {
  const { requireReviewableBrief } = await import("../../packages/shell/dist/manager/client-access.js");
  for (const example of [
    "/init/private", "/init/file.txt", "/init%2Fprivate", "/init.bak", "/init?path=/private",
    "/init\\local", "//init", "/init/../private", "/data/private", "~/private/file", "D:/Users/private-fixture",
  ]) {
    assert.throws(() => requireReviewableBrief("Heading\n" + example),
      e => e.status === 400 && e.stage === "preflight" && !e.message.includes(example));
  }
});

test("paired clients reject a private repository instruction before saving a delegation", async t => {
  const f = await pairedFixture(t);
  const planner = await f.pair("Planner", ["read", "execute"]);
  await writeFile(join(f.repository, "AGENTS.md"), "Use this private local path D:/Users/private-fixture.\n");
  await f.git("commit", "-am", "Private instruction");
  const reply = await planner.send(f.payload);
  assert.equal(reply.status, 400);
  assert.equal(reply.stage, "preflight");
  assert.match(reply.reason, /worker brief/i);
  assert.doesNotMatch(JSON.stringify(reply), /private-fixture/);
  assert.equal((await planner.send({ kind: "discover" })).remaining, 1);
  assert.equal(f.board.submissions.length, 0);
});

test("paired clients on separate SDK connections submit, review, dispatch and reconnect through the local host", async t => {
  const { createRequire } = await import("node:module");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { clientServer, clientTransport } = await import("../../scripts/desktop/praxis-client.mjs");
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  const bob = await f.pair("Reviewer", ["read", "approve"]);
  async function connect(account) {
    const profile = { credential: account.token, name: account.client.name, requested: account.client.requested };
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = clientServer(createRequire(import.meta.url), profile, clientTransport(profile, async () => Number(f.endpoint.port)));
    const client = new Client({ name: profile.name, version: "1" });
    await server.connect(b);
    await client.connect(a);
    t.after(() => client.close());
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), false, result.content[0].text);
      assert.ok(!result.content[0].text.includes(account.token));
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await call("connect", {})).client.id, account.client.id);
    return call;
  }
  const planner = await connect(alice), reviewer = await connect(bob);
  const { kind: _kind, ...payload } = f.payload;
  const { requestId } = await planner("delegate", payload);
  const { workspaceId } = f;
  const scope = { workspaceId, requestId };
  assert.equal((await reviewer("discover", { workspaceId })).requests[0].requestId, requestId);
  const review = await reviewer("inspect", scope);
  assert.equal(review.scope.requiresTerminalGit, true);
  assert.deepEqual(review.scope.acceptance, payload.acceptance);
  assert.equal(review.workerBrief, f.store.managerDelegations.request(requestId).brief);
  assert.equal((await reviewer("decide", { ...scope, approvalId: review.approvalId, decision: "approve" })).state, "resolved");
  const reconnect = await connect(alice);
  assert.equal((await reconnect("delegate", payload)).requestId, requestId);
  assert.equal((await reconnect("inspect", scope)).state, "resolved");
  assert.equal(f.board.submissions.length, 1);
  assert.equal(f.board.submissions[0].brief, review.workerBrief);
});

test("paired clients require independent approval, reconcile lost responses and fence quota and revoke", async t => {
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute", "approve", "admin"]);
  const bob = await f.pair("Reviewer", ["read", "approve"]);
  const guest = await f.pair("Guest", ["read"]);
  const discover = { kind: "discover" };
  assert.equal((await f.access(f.operator, discover)).status, 401);
  assert.equal((await f.access(alice.token, discover, true)).status, 401);
  assert.equal((await f.access(alice.token, discover, false, "https://example.invalid")).status, 403);
  assert.equal((await guest.send({ ...discover, workspaceId: "workspace_other" })).status, 403);
  const state = await alice.send(discover);
  assert.equal(state.availability, "ready");
  assert.equal(state.checkouts[0].checkoutId, f.payload.checkoutId);
  assert.equal(state.checkouts[0].path, undefined);
  assert.equal(state.profile.terminalGit, true);
  assert.equal((await guest.send(f.payload)).status, 403);
  const made = await alice.send(f.payload);
  assert.equal(made.status, 200);
  const requestId = made.requestId;
  assert.equal((await alice.send(f.payload)).requestId, requestId);
  assert.equal((await alice.send({ ...f.payload, objective: "Something else" })).status, 409);
  assert.equal((await alice.send({ ...f.payload, submissionId: randomUUID() })).code, "quota");
  assert.equal((await guest.send({ kind: "inspect", requestId })).status, 403);
  const card = await bob.send({ kind: "inspect", requestId });
  assert.equal(card.state, "attention");
  assert.equal(card.scope.repository, f.payload.repositoryId);
  assert.deepEqual(card.scope.ownedPaths, ["marker.txt"]);
  assert.equal(card.requestedBy, alice.client.id);
  const approve = { kind: "decide", requestId, approvalId: card.approvalId, decision: "approve" };
  assert.equal((await alice.send(approve)).code, "independent_review");
  assert.equal((await bob.send({ ...approve, approvalId: "approval_" + "a".repeat(64) })).status, 409);
  assert.equal(f.board.submissions.length, 0);
  await bob.send(approve); // Simulate losing the response and reconnect with the same credential.
  await bob.connect();
  const reconciled = await bob.send({ kind: "inspect", requestId });
  assert.equal(reconciled.state, "resolved");
  assert.equal((await bob.send(approve)).status, 409);
  assert.equal(f.board.submissions.length, 1);
  f.board.observed = { taskId: "t_abcdef01", status: "blocked", outcome: "failed", runId: "81",
    workerSettled: true, release: false, summary: "Verification requires input." };
  const tracked = await alice.send({ kind: "follow", requestId });
  assert.equal(tracked.stage, "blocked");
  assert.match(tracked.reason, /input/);
  assert.ok(tracked.nextAction);
  assert.equal((await f.admin({ ...alice.input, grant: null })).client.status, "revoked");
  assert.equal((await alice.send({ kind: "follow", requestId })).status, 403);
  assert.equal((await alice.connect()).status, 403);
  const { audit } = await f.admin({ kind: "list" });
  assert.equal(audit.filter(a => a.event === "approved" && a.clientId === bob.client.id && a.requestId === requestId).length, 1);
  assert.equal(audit.filter(a => a.event === "bind").length, 1);
  assert.doesNotMatch(JSON.stringify(audit), /Planner|Reviewer|Fixture|marker|bearer|digest|credential|token/i);
});

test("paired clients reject revoked requests and capability changes during approval without dispatch", async t => {
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  const bob = await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = await alice.send(f.payload);
  const { approvalId } = await bob.send({ kind: "inspect", requestId });
  const approve = { kind: "decide", requestId, approvalId, decision: "approve" };
  const preview = f.runtime.preview.bind(f.runtime);
  let intercepted = false;
  f.runtime.preview = async request => {
    const data = await preview(request);
    if (!intercepted) {
      intercepted = true;
      assert.equal((await f.admin({ ...bob.input, grant: null })).status, 200);
    }
    return data;
  };
  assert.equal((await bob.send(approve)).status, 403);
  assert.equal(intercepted, true);
  assert.equal((await f.approvals.inspect(requestId)).state, "attention");
  const carol = await f.pair("Second reviewer", ["read", "approve"]);
  assert.equal((await f.admin({ ...alice.input, grant: null })).status, 200);
  assert.equal((await carol.send(approve)).status, 403);
  assert.equal(f.board.submissions.length, 0);
});

test("paired clients cannot dispatch after a revocation between decision and native work", async t => {
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  const bob = await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = await alice.send(f.payload);
  const { approvalId } = await bob.send({ kind: "inspect", requestId });
  const execute = f.runtime.execute.bind(f.runtime);
  f.runtime.execute = async (...args) => {
    assert.equal((await f.admin({ ...bob.input, grant: null })).status, 200);
    return execute(...args);
  };
  const receipt = await bob.send({ kind: "decide", requestId, approvalId, decision: "approve" });
  assert.equal(receipt.status, 403);
  assert.equal(f.board.submissions.length, 0);
  const resolved = await f.approvals.inspect(requestId);
  assert.equal(resolved.state, "invalidated", "known pre-dispatch revocation must not report uncertain native execution");
  assert.match(resolved.reason, /grant|access/i);
});

test("paired clients cannot deny a review expiring during the final asynchronous grant check", async t => {
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  const bob = await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = await alice.send(f.payload);
  const { approvalId, expiresAt } = await bob.send({ kind: "inspect", requestId });
  const boundary = Date.parse(expiresAt);
  assert.ok(boundary > time);
  assert.equal((await f.admin({ ...bob.input, grant: { ...bob.input.grant, expiresAt: boundary + 60_000 } })).status, 200);
  const decide = f.approvals.decide.bind(f.approvals);
  f.approvals.decide = (input, authorize) => decide(input, () => {
    time = boundary;
    authorize();
  });
  const reply = await bob.send({ kind: "decide", requestId, approvalId, decision: "deny" });
  assert.equal(time, boundary);
  assert.equal(reply.status, 409);
  assert.equal((await f.approvals.inspect(requestId)).state, "expired");
  assert.equal(f.board.submissions.length, 0);
});

test("paired clients reject old grant versions, expired grants, stale denials and untrusted audit details", async t => {
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  const bob = await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = await alice.send(f.payload);
  const { approvalId } = await bob.send({ kind: "inspect", requestId });
  await bob.send({ kind: "inspect", requestId: "event_private_attacker_label" });
  assert.doesNotMatch(JSON.stringify((await f.admin({ kind: "list" })).audit), /private_attacker/);
  const updated = await f.admin({ ...alice.input, grant: { ...alice.input.grant, maxRequests: 2 } });
  assert.equal(updated.status, 200);
  assert.equal((await bob.send({ kind: "decide", requestId, approvalId, decision: "approve" })).status, 403);
  const deny = { kind: "decide", requestId, approvalId, decision: "deny" };
  assert.equal((await bob.send(deny)).state, "denied");
  assert.equal((await bob.send(deny)).status, 409);
  const long = await f.admin({ ...bob.input, grant: { ...bob.input.grant, expiresAt: Date.now() + 900_000 } });
  assert.equal(long.status, 200);
  const fresh = await alice.send({ ...f.payload, submissionId: randomUUID() });
  const latest = await bob.send({ kind: "inspect", requestId: fresh.requestId });
  time += 330_000;
  assert.equal((await alice.send({ kind: "discover" })).status, 403);
  const expired = await bob.send({ ...deny, requestId: fresh.requestId, approvalId: latest.approvalId });
  assert.equal(expired.status, 409, "an expired approval must not be decided");
  assert.equal(f.board.submissions.length, 0);
});

test("paired clients get a bounded preflight correction without using their grant", async t => {
  const f = await pairedFixture(t);
  const planner = await f.pair("Planner", ["read", "execute"]);
  for (const [invalid, hint] of [[{ acceptance: ["private-canary".padEnd(424, "x")] }, /acceptance.*420/i],
    [{ ownedPaths: ["private-canary/../elsewhere"] }, /ownedPaths.*relative|relative.*ownedPaths/i]]) {
    const reply = await planner.send({ ...f.payload, ...invalid });
    assert.equal(reply.status, 400);
    assert.equal(reply.stage, "preflight");
    assert.match(reply.nextAction, hint);
    assert.doesNotMatch(JSON.stringify(reply), /private-canary/);
  }
  assert.equal((await planner.send({ kind: "discover" })).remaining, 1);
  assert.equal(f.store.eventsOfKind("action.requested").length, 0);
  assert.equal((await planner.send({ ...f.payload, acceptance: ["a".repeat(420)] })).status, 200);
});

test("paired clients cannot send a task that would hide the reviewed scope", async t => {
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  for (const change of [
    { objective: "Inspect Bearer hidden" }, { acceptance: ["Review C:/Users/example/source"] },
    { ownedPaths: ["src/\u202esecret.ts"] }, { uncertainties: ["password=private_value"] },
    { dependencies: ["Inspect /home/example/file"] },
  ]) {
    const reply = await alice.send({ ...f.payload, ...change });
    assert.equal(reply.status, 400);
    assert.equal(reply.stage, "preflight");
    assert.doesNotMatch(JSON.stringify(reply), /private_value|example|hidden|secret/);
  }
  const view = await alice.send({ kind: "discover" });
  assert.equal(view.remaining, 1);
  assert.deepEqual(view.requests, []);
  assert.equal((await alice.send(f.payload)).status, 200);
});

test("paired clients explain unsupported workers and refuse data loss without an idle response", async t => {
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  f.excludeTerminal();
  const denied = await alice.send({ ...f.payload, requiresTerminalGit: true });
  assert.equal(denied.status, 409);
  assert.equal(denied.stage, "preflight");
  assert.match(denied.reason, /terminal/i);
  assert.ok(denied.nextAction);
  f.workers.qualify = async () => { throw new Error("private fixture data"); };
  const unavailable = await alice.send({ kind: "discover" });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.availability, "unavailable");
  assert.ok(unavailable.nextAction);
  assert.doesNotMatch(JSON.stringify(unavailable), /private fixture data/);
  assert.equal(f.board.submissions.length, 0);
});

test("paired in-flight follow denies a revoked grant without affecting another client", { timeout: 30_000 }, async t => {
  const f = await pairedFixture(t);
  const alice = await f.pair("Planner", ["read", "execute"]);
  const bob = await f.pair("Reviewer", ["read", "approve"]);
  const { requestId } = await alice.send(f.payload);
  const { approvalId } = await bob.send({ kind: "inspect", requestId });
  assert.equal((await bob.send({ kind: "decide", requestId, approvalId, decision: "approve" })).state, "resolved");
  f.board.observed = { taskId: "t_abcdef01", status: "blocked", outcome: "failed", runId: "81",
    workerSettled: true, release: false, summary: "Verification requires input." };
  const follow = { kind: "follow", requestId };
  const before = await bob.send(follow);
  assert.equal(before.status, 200);
  assert.equal(before.stage, "blocked");

  let entered, release;
  const paused = new Promise(resolve => { entered = resolve; });
  const latch = new Promise(resolve => { release = resolve; });
  const refresh = f.runtime.refreshManaged.bind(f.runtime);
  f.runtime.refreshManaged = async (...args) => {
    const result = await refresh(...args);
    entered();
    await latch;
    return result;
  };
  const pending = alice.send(follow);
  try {
    await paused;
    const revoked = await f.admin({ ...alice.input, grant: null });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.client.status, "revoked");
  } finally {
    release();
  }
  const denied = await pending;
  assert.equal(denied.status, 403);
  assert.doesNotMatch(JSON.stringify(denied), /Verification requires input|t_abcdef01|marker\.txt/);
  assert.equal(denied.stage, "authorization");
  assert.equal(denied.code, "access_required");
  for (const key of ["worker", "workerBrief", "scope", "sessionId", "requestId", "nativeId", "runId", "result"]) {
    assert.equal(denied[key], undefined);
  }
  const stillAllowed = await bob.send(follow);
  assert.equal(stillAllowed.status, 200);
  assert.equal(stillAllowed.stage, "blocked");
  assert.match(stillAllowed.reason, /input/);
  const { audit } = await f.admin({ kind: "list" });
  assert.doesNotMatch(JSON.stringify(audit), /Planner|Reviewer|Fixture|marker|bearer|digest|credential|token/i);
});

async function liveQuestions(t, paired = false, allowance = 2) {
  const f = await pairedFixture(t);
  const { workspaceId, board } = f;
  board.intakeBoard = "a".repeat(64);
  const owner = paired && await f.pair("Assistant", ["read", "execute", "approve"], allowance);
  const reviewer = paired && await f.pair("Reviewer", ["read", "approve"]);
  let requestId;
  if (owner) {
    requestId = (await owner.send(f.payload)).requestId;
    const review = await reviewer.send({ kind: "inspect", requestId });
    assert.equal((await reviewer.send({ kind: "decide", requestId, approvalId: review.approvalId, decision: "approve" })).state, "resolved");
  } else {
    requestId = (await f.request(f.payload)).body.created.requestId;
    assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  }
  const sessionId = f.store.managerDelegations.request(requestId).sessionId;
  const { record } = f.store.workerWorktrees.findRequest(requestId);
  assert.equal(record.adoption, undefined);
  const card = record.native.taskId;
  const file = join(record.source.workspaceRoot, "direct-question.fixture");
  await writeFile(file, "Native board fixture.");
  let claim = "e".repeat(64), receipt, sends = 0;
  board.observePreparedWorktrees = () => new Map([[record.id, {
    taskId: card, status: "running", runId: "41", activeRunId: "41", workerSettled: false, release: false,
  }]]);
  board.reviewedMessageClaim = (_target, run) => run === 41 ? { board: file, card, run, claim } : undefined;
  board.observeReviewedMessage = admission => receipt?.operation === admission.operation ? receipt : undefined;
  board.triageOwner = {
    messageCapability: async () => ({ available: true }),
    appendMessage: async (admission, authorize) => {
      authorize();
      sends++;
      return receipt = { operation: admission.operation, digest: admission.digest, approval: admission.scope.approval,
        card, run: 41, state: "queued", commentId: 1 };
    },
  };
  const server = createPraxisMcpServer({ store: f.store, grants: f.currentGrants(),
    managedReporting: true, managedQuestions: f.runtime.questions });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new Client({ name: "standalone-question", version: "1" });
  t.after(async () => { await client.close(); server.close(); });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + server.address().port + "/mcp"),
    { requestInit: { headers: { authorization: "Bearer " + f.tokenFor(f.profile.name) } } }));
  const report = async args => (await client.callTool({ name: "report_worker", arguments: {
    sessionId, occurredAt: new Date().toISOString(), submissionId: "event_" + randomUUID(), ...args,
  } })).structuredContent;
  return { f, owner, reviewer, requestId, sessionId, workspaceId, board, card, record, file, report,
    sends: () => sends, setClaim: value => { claim = value; } };
}

test("a standalone approved worker can receive exactly one reviewed answer to its own live question", async t => {
  const { f, workspaceId, requestId, card, report, sends, setClaim } = await liveQuestions(t);
  const { event } = await report({ phase: "question", message: "Proceed with the fixture?" });
  const target = { workspaceId, requestId, runId: "41" };
  const read = async () => (await f.request({ ...target, kind: "questions" })).body.questions;
  assert.equal((await read())[0].questionId, event.id);
  const input = { ...target, kind: "request_answer", submissionId: randomUUID(), questionId: event.id, message: "Use the fixture." };
  const reply = await f.request(input);
  assert.equal(reply.status, 200);
  assert.equal((await read())[0].reviewRequestId, reply.body.requestId);
  assert.equal((await read())[0].delivery, "unresolved");
  assert.equal((await f.request({ ...input, submissionId: randomUUID() })).status, 409);
  assert.equal(sends(), 0);
  const review = await f.approvals.inspect(reply.body.requestId);
  assert.equal(review.heldTicket, undefined);
  assert.equal(review.questionReview.nativeId, card);
  assert.equal(review.questionReview.runId, target.runId);
  assert.ok(review.questionReview.text.includes(event.id));
  assert.ok(review.questionReview.text.includes(input.message));
  const decision = { requestId: review.requestId, approvalId: review.approval.id, decision: "approve" };
  assert.equal((await f.approvals.decide(decision)).native.status, "queued");
  await assert.rejects(f.approvals.decide(decision), { code: "already_decided" });
  assert.equal((await read())[0].delivery, "queued");
  assert.equal((await f.request({ ...input, submissionId: randomUUID() })).status, 409);
  await report({ phase: "progress", message: "Read.", replyId: review.requestId });
  assert.equal((await read())[0].delivery, "worker_acknowledged");
  assert.equal((await f.request({ ...input, submissionId: randomUUID() })).status, 409);
  assert.equal((await f.approvals.inspect(review.requestId)).questionReview.acknowledgedRunId, target.runId);
  const second = await report({ phase: "question", message: "Add another field?" });
  const latest = (await f.request({ ...target, kind: "questions", limit: 1 })).body;
  assert.equal(latest.questions[0].questionId, second.event.id);
  const middle = (await f.request({ ...target, kind: "questions", limit: 1, before: latest.nextBefore })).body;
  assert.deepEqual(middle.questions, []);
  const older = (await f.request({ ...target, kind: "questions", limit: 1, before: middle.nextBefore })).body;
  assert.equal(older.questions[0].delivery, "worker_acknowledged");
  const pending = await f.request({ ...input, questionId: second.event.id, submissionId: randomUUID() });
  const pendingReview = await f.approvals.inspect(pending.body.requestId);
  setClaim("f".repeat(64));
  await assert.rejects(f.approvals.decide({ requestId: pendingReview.requestId,
    approvalId: pendingReview.approval.id, decision: "approve" }), { code: "invalidated" });
  assert.deepEqual(await read(), []);
  assert.equal((await f.request(input)).status, 409);
  setClaim("e".repeat(64));
  const replace = () => f.request({ ...input, questionId: second.event.id, submissionId: randomUUID() });
  const fresh = await replace();
  assert.equal(fresh.status, 200, "a known invalidation before dispatch permits a new review");
  const freshReview = await f.approvals.inspect(fresh.body.requestId);
  assert.equal(freshReview.state, "attention");
  const later = new ApprovalService({ store: f.store, loadGrants: async () => f.currentGrants(),
    runtime: {}, taskDelegation: f.runtime, now: () => Date.parse(freshReview.expiresAt) + 1 });
  assert.equal((await later.inspect(freshReview.requestId)).state, "expired");
  const afterExpiry = await replace();
  assert.equal(afterExpiry.status, 200, "an expired decision cannot strand a live question");
  assert.notEqual(afterExpiry.body.requestId, freshReview.requestId);
  assert.equal((await f.approvals.inspect(afterExpiry.body.requestId)).state, "attention");
  await assert.rejects(f.approvals.decide({ requestId: freshReview.requestId,
    approvalId: freshReview.approval.id, decision: "approve" }), { code: "expired" });
  assert.equal(sends(), 1);
});

async function pairedQuestion(t, allowance) {
  const live = await liveQuestions(t, true, allowance);
  const { event } = await live.report({ phase: "question", message: "Use the fixture?" });
  const target = { requestId: live.requestId, runId: "41" };
  const page = { ...target, kind: "questions" };
  const answer = { ...target, kind: "request_answer", submissionId: randomUUID(),
    questionId: event.id, message: "Use the isolated fixture." };
  return { ...live, event, page, answer };
}

test("paired live questions bind the exact worker and use one separately reviewed answer", async t => {
  const { f, owner, reviewer, requestId, page, answer, report, sends, event } = await pairedQuestion(t);
  const other = await f.pair("Other", ["read", "execute"]);
  assert.equal((await other.send(page)).status, 403);
  assert.equal((await reviewer.send(page)).status, 403);
  assert.equal((await owner.send({ ...page, workspaceId: "workspace_other" })).status, 403);
  assert.equal((await owner.send({ ...page, runId: "42" })).status, 409);
  const questions = await owner.send(page);
  assert.equal(questions.status, 200);
  assert.equal(questions.questions[0].text, "Use the fixture?");
  assert.equal(questions.questions[0].questionId, event.id);
  assert.equal((await owner.send({ ...answer, message: "Use C:/private/data" })).status, 400);
  assert.equal((await other.send(answer)).status, 403);
  const receipt = await owner.send(answer);
  assert.equal(receipt.status, 200);
  const reviewId = receipt.requestId;
  assert.notEqual(reviewId, requestId);
  assert.equal((await owner.send(answer)).requestId, reviewId);
  assert.equal((await owner.send({ ...answer, message: "Changed answer." })).status, 409);
  assert.equal((await owner.connect()).client.used, 2);
  assert.equal((await owner.send(page)).questions[0].reviewRequestId, reviewId);
  assert.equal((await other.send({ kind: "inspect", requestId: reviewId })).status, 403);
  const review = await reviewer.send({ kind: "inspect", requestId: reviewId });
  assert.equal(review.state, "attention");
  assert.equal(review.requestedBy, owner.client.id);
  assert.equal(review.delegationId, requestId);
  assert.equal(review.runId, "41");
  assert.equal(review.questionId, event.id);
  assert.equal(review.question, "Use the fixture?");
  assert.ok(review.text.includes(answer.message));
  assert.ok((await reviewer.send({ kind: "discover" })).requests.some(r => r.requestId === reviewId));
  const decide = { kind: "decide", requestId: reviewId, approvalId: review.approvalId, decision: "approve" };
  assert.equal((await owner.send(decide)).code, "independent_review");
  assert.equal((await reviewer.send({ ...decide, approvalId: "approval_not_this" })).status, 409);
  assert.equal(sends(), 0);
  assert.equal((await reviewer.send(decide)).state, "resolved");
  await owner.connect();
  assert.equal((await owner.send({ kind: "follow", requestId: reviewId })).delivery, "queued");
  assert.equal((await reviewer.send(decide)).status, 409);
  assert.equal(sends(), 1);
  await report({ phase: "progress", message: "Read.", replyId: reviewId });
  assert.equal((await owner.send({ kind: "follow", requestId: reviewId })).delivery, "worker_acknowledged");
  assert.equal((await owner.send(page)).questions[0].delivery, "worker_acknowledged");
  assert.equal(f.board.submissions.length, 1);
  const { audit } = await f.admin({ kind: "list" });
  assert.equal(audit.filter(a => a.event === "bind" && a.requestId === reviewId).length, 1);
  assert.doesNotMatch(JSON.stringify(audit), /isolated fixture/);
});

test("paired live questions release an undecided reply to the operator when the client loses access", async t => {
  const { f, owner, reviewer, answer, sends } = await pairedQuestion(t);
  const { requestId } = await owner.send(answer);
  const pending = await reviewer.send({ kind: "inspect", requestId });
  assert.equal(pending.state, "attention");
  const operator = { ...answer, workspaceId: f.workspaceId, submissionId: randomUUID(), message: "Use the operator fixture." };
  assert.equal((await f.request(operator)).status, 409);
  assert.equal((await f.admin({ ...owner.input, grant: null })).status, 200);
  const replacement = await f.request(operator);
  assert.equal(replacement.status, 200);
  assert.notEqual(replacement.body.requestId, requestId);
  await assert.rejects(f.approvals.decide({ requestId, approvalId: pending.approvalId, decision: "approve" }));
  assert.equal(sends(), 0);
  assert.equal((await approveFixtureRequest(f, replacement.body.requestId)).state, "resolved");
  assert.equal(sends(), 1);
});

test("paired live questions never retry an approved answer with a missing native receipt", async t => {
  const { f, owner, reviewer, answer, page } = await pairedQuestion(t, 3);
  let attempts = 0;
  f.board.triageOwner.appendMessage = async (_admission, authorize) => {
    authorize();
    attempts++;
    return { uncertain: "Reconcile the same operation before another admission." };
  };
  const { requestId } = await owner.send(answer);
  const review = await reviewer.send({ kind: "inspect", requestId });
  const approve = { kind: "decide", requestId, approvalId: review.approvalId, decision: "approve" };
  const result = await reviewer.send(approve);
  assert.notEqual(result.state, "resolved");
  assert.equal(attempts, 1);
  await owner.connect();
  assert.equal((await owner.send({ kind: "follow", requestId })).delivery, "unresolved");
  assert.equal((await owner.send(page)).questions[0].delivery, "unresolved");
  assert.equal((await owner.send(answer)).requestId, requestId);
  assert.equal((await owner.send({ ...answer, submissionId: randomUUID() })).status, 409);
  assert.equal((await reviewer.send(approve)).status, 409);
  assert.equal((await f.admin({ ...owner.input, grant: null })).status, 200);
  const replacement = { ...answer, workspaceId: f.workspaceId, submissionId: randomUUID() };
  assert.equal((await f.request(replacement)).status, 409);
  assert.equal(attempts, 1);
});

test("paired live questions keep a delivered reply reserved after losing access", async t => {
  const { f, owner, reviewer, answer, sends } = await pairedQuestion(t);
  const { requestId } = await owner.send(answer);
  const pending = await reviewer.send({ kind: "inspect", requestId });
  const result = await reviewer.send({ kind: "decide", requestId, approvalId: pending.approvalId, decision: "approve" });
  assert.equal(result.delivery, "queued");
  assert.equal((await f.admin({ ...owner.input, grant: null })).status, 200);
  const operator = { ...answer, workspaceId: f.workspaceId, submissionId: randomUUID(), message: "Duplicate reply." };
  assert.equal((await f.request(operator)).status, 409);
  assert.equal(sends(), 1);
});

test("paired live questions fence changes to the applicant grant and isolate denied answers", async t => {
  const { f, owner, reviewer, answer, page, sends } = await pairedQuestion(t, 3);
  const first = await owner.send(answer);
  const requestId = first.requestId;
  const review = await reviewer.send({ kind: "inspect", requestId });
  assert.equal((await reviewer.send({ kind: "decide", requestId, approvalId: review.approvalId, decision: "deny" })).state, "denied");
  assert.equal((await owner.send({ kind: "follow", requestId })).delivery, "unresolved");
  const second = await owner.send({ ...answer, submissionId: randomUUID(), message: "Use a different fixture." });
  assert.equal(second.state, "review_requested");
  assert.notEqual(second.requestId, requestId);
  const pending = await reviewer.send({ kind: "inspect", requestId: second.requestId });
  assert.equal(pending.state, "attention");
  assert.equal((await f.admin(owner.input)).status, 200);
  assert.equal((await owner.send(page)).status, 403);
  assert.equal((await reviewer.send({ kind: "decide", requestId: second.requestId,
    approvalId: pending.approvalId, decision: "approve" })).status, 403);
  assert.equal(sends(), 0);
});

for (const mode of ["applicant", "reviewer"]) test("paired live questions recheck " + mode + " at the final send", async t => {
  const { f, owner, reviewer, answer, sends } = await pairedQuestion(t);
  const { requestId } = await owner.send(answer);
  const review = await reviewer.send({ kind: "inspect", requestId });
  assert.equal(review.state, "attention");
  const deliver = f.board.triageOwner.appendMessage;
  let entered = false;
  f.board.triageOwner.appendMessage = async (...args) => {
    entered = true;
    const grant = mode === "reviewer" ? reviewer : owner;
    assert.equal((await f.admin({ ...grant.input, grant: null })).status, 200);
    return deliver(...args);
  };
  const decision = await reviewer.send({ kind: "decide", requestId, approvalId: review.approvalId, decision: "approve" });
  assert.ok(entered);
  assert.equal(sends(), 0);
  assert.ok(decision.status >= 400 || decision.state === "invalidated");
});

for (const mode of ["revoke", "claim", "quota", "private"]) test("paired live questions refuse " + mode, async t => {
  const { f, owner, reviewer, answer, sends, setClaim, report, page } = await pairedQuestion(t, mode === "quota" ? 1 : 2);
  if (mode === "private") {
    const { event } = await report({ phase: "question", message: "Use C:/private/file?" });
    const data = await owner.send(page);
    assert.ok(data.status >= 400);
    assert.ok((await owner.send({ ...answer, questionId: event.id })).status >= 400);
    assert.doesNotMatch(JSON.stringify(data), /private\/file/);
  } else if (mode === "quota") {
    assert.equal((await owner.send(answer)).status, 429);
    assert.equal(f.store.workerWorktrees.latestQuestionReply(answer.questionId), undefined);
  } else {
    const { requestId } = await owner.send(answer);
    const review = await reviewer.send({ kind: "inspect", requestId });
    assert.equal(review.state, "attention");
    if (mode === "revoke") await f.admin({ ...owner.input, grant: null });
    else setClaim("f".repeat(64));
    const decision = { requestId, approvalId: review.approvalId, decision: "approve" };
    assert.ok((await reviewer.send({ ...decision, kind: "decide" })).status >= 400);
    await assert.rejects(f.approvals.decide(decision));
  }
  assert.equal(sends(), 0);
});

test("worker discovery checks selected question grants without reading a worker or dispatching a reply", async t => {
  const f = await fixture(t, { workspaceDiscovery: true });
  const { readManagedWorkerCatalog } = await import("../../scripts/desktop/setup-mcp.mjs");
  const observe = async () => ({ state: "current", evidence: { build: "a".repeat(64), instance: "b".repeat(64), pid: 3 } });
  let calls = 0;
  const fail = async () => { calls++; throw new Error("Not a read-only discovery operation"); };
  for (const mode of ["missing_owner", "read_only", "request_review", "other_workspace"]) {
    const workspaceId = mode === "other_workspace" ? "workspace_elsewhere" : f.workspaceId;
    const grants = [{ ...f.currentGrants()[0], ...(mode === "read_only"
      ? { presentation: [{ workspaceId, targets: ["worker_question"] }] }
      : { workerControl: [{ workspaceId, actions: ["message"] }] }) }];
    const server = createPraxisMcpServer({ store: f.store, grants, loadGrants: () => grants,
      workspaceManager: f.discoveryPrincipal, managedBoard: f.managedBoard,
      workspaceBoard: { ...f.managedBoard, identity: f.managedKanban.PRAXIS_KANBAN_WORKTREE_IDENTITY },
      ownerHandoff: { binding: "c".repeat(64), secret: "d".repeat(64) },
      managedQuestions: mode === "missing_owner" ? undefined : { readScope: fail }, requestPreparedWorkerReview: fail });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const endpoint = "http://127.0.0.1:" + server.address().port + "/mcp";
      const [, questions] = await readManagedWorkerCatalog({ endpoint, credential: discoveryToken, observe, workspaceId: f.workspaceId });
      if (mode === "request_review") {
        const stale = await readManagedWorkerCatalog({ endpoint, credential: discoveryToken, observe, workspaceId: "workspace_changed" });
        assert.ok(stale.every(entry => !entry.available));
        assert.match(stale[1].description, /workspace.*\/tools/i);
      }
      assert.equal(questions.available, mode === "read_only" || mode === "request_review", mode);
      assert.match(questions.description, { missing_owner: /owner/i, read_only: /read.only/i,
        request_review: /request_prepared_worker_review/, other_workspace: /not granted/i }[mode]);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
  assert.equal(calls, 0);
});

test("worker discovery checks a real scoped MCP owner without reading jobs, resetting the Manager, or granting questions", async t => {
  const f = await fixture(t, { workspaceDiscovery: true });
  const manager = new Client({ name: "worker-access-check", version: "1" });
  t.after(() => manager.close());
  await manager.connect(new StreamableHTTPClientTransport(new URL(f.mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${discoveryToken}` } },
  }));
  const name = "inspect_workspace_worker_access";
  const catalog = (await manager.listTools()).tools;
  for (const tool of [name, "list_workspace_workers", "inspect_workspace_worker"]) {
    assert.match(catalog.find(item => item.name === tool).description, /one at a time.*pre_tool_call.*wait/i);
    const read = catalog.find(item => item.name === tool);
    assert.ok(read.annotations.readOnlyHint);
    assert.match(read.description, /Axiom's shared Hermes check is unavailable\..*same read once.*unchanged/i);
    assert.match(read.description, /never retry.*denial.*write/i);
  }
  const state = (await manager.callTool({ name, arguments: {} })).structuredContent;
  assert.equal(state.workspaceId, f.workspaceId);
  assert.equal(state.questions.access, "not_granted");
  assert.doesNotMatch(JSON.stringify(state), /taskId|sessionId|token|Bearer/);
  const { readManagedWorkerCatalog } = await import("../../scripts/desktop/setup-mcp.mjs");
  const owner = { state: "current", evidence: { build: "a".repeat(64), instance: "b".repeat(64), pid: 3 } };
  const discover = (observe, credential = discoveryToken) => readManagedWorkerCatalog({ endpoint: f.mcpUrl, credential, observe, workspaceId: f.workspaceId });
  const tools = await discover(async () => owner);
  assert.deepEqual(tools.map(item => [item.name, item.available]), [
    ["Praxis worker discovery", true], ["Praxis worker questions", false],
  ]);
  assert.match(tools[0].description, /pre_tool_call.*wait.*one at a time/i);
  assert.match(tools[0].description, /shared Hermes check.*same read once.*Activity/i);
  assert.match(tools[0].description, /inspect_workspace_worker_access/);
  assert.match(tools[0].description, /list_workspace_workers.*inspect_workspace_worker/);
  assert.match(tools[0].description, /session.*unconfirmed|does not confirm.*session/i);
  assert.match(tools[1].description, /not granted.*Activity/i);
  let observations = 0;
  const replaced = await discover(async () => ++observations === 1 ? owner :
    { ...owner, evidence: { ...owner.evidence, instance: "c".repeat(64) } });
  assert.equal(replaced[0].available, false);
  assert.match(replaced[0].description, /reconnect|refresh/i);
  assert.equal(f.board.submissions.length, 0);
});

for (const [verdict, testOutcome] of [
  ["request_changes"], ["approve"], [undefined],
  [undefined, { status: "fail", counts: { passed: 718, failed: 1, cancelled: 2, skipped: 21 } }],
  ["approve", { status: "pass", counts: { passed: 3, failed: 0, cancelled: 0, skipped: 1 } }],
  ["request_changes", { status: "incomplete" }],
]) {
  test("reported review verdict remains separate from verification and scoped to one completed run " + verdict + " tests " + testOutcome?.status,
    { timeout: 35_000 }, async t => {
    const f = await pairedAccess(await fixture(t, { workspaceDiscovery: true }));
    const requester = await f.pair("Planner", ["read", "execute"]);
    const reviewer = await f.pair("Reviewer", ["read", "approve"]);
    const { requestId } = await requester.send(f.payload);
    const { approvalId } = await reviewer.send({ kind: "inspect", requestId });
    assert.equal((await reviewer.send({ kind: "decide", requestId, approvalId, decision: "approve" })).state, "resolved");
    const { record } = f.store.workerWorktrees.findRequest(requestId);
    const { sessionId } = record;
    const card = record.native.taskId;
    const folder = join(f.managedBoard.home, "kanban", "boards", f.managedBoard.slug);
    await mkdir(folder, { recursive: true });
    const path = join(folder, "kanban.db");
    const native = new DatabaseSync(path);
    const clients = [];
    let server;
    try {
      native.exec(`CREATE TABLE tasks (id TEXT,status TEXT,assignee TEXT,workspace_kind TEXT,workspace_path TEXT,
        idempotency_key TEXT,current_run_id INTEGER,claim_lock TEXT,claim_expires INTEGER,worker_pid INTEGER);
        CREATE TABLE task_runs (id INTEGER,task_id TEXT,status TEXT,outcome TEXT,started_at INTEGER,ended_at INTEGER,worker_pid INTEGER,claim_lock TEXT,summary TEXT);
        CREATE TABLE task_events (task_id TEXT,kind TEXT,run_id INTEGER,payload TEXT);`);
      native.prepare("INSERT INTO tasks VALUES (?, 'running', ?, 'dir', ?, ?, 41, 'review-claim', 2147483647, NULL)")
        .run(card, record.assignee, record.path, record.id);
      native.prepare("INSERT INTO task_runs VALUES (41, ?, 'running', NULL, 1600000000, NULL, NULL, 'review-claim', NULL)").run(card);
      const { inspectNativeWorktrees } = await import("@praxis/hermes-runtime");
      f.board.observePreparedWorktrees = scopes => inspectNativeWorktrees(f.managedBoard.home, f.managedBoard.slug, scopes);
      f.board.observePreparedWorktree = async scope => f.board.observePreparedWorktrees([scope]).get(scope.key);
      f.board.reviewedMessageClaim = () => ({ card, board: path, run: 41, claim: hash("review-claim") });
      server = createPraxisMcpServer({ store: f.store, grants: f.currentGrants(),
        managedReporting: true, managedQuestions: f.runtime.questions });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const connect = async (token, url) => {
        const client = new Client({ name: "typed-review", version: "1" });
        clients.push(client);
        await client.connect(new StreamableHTTPClientTransport(new URL(url),
          { requestInit: { headers: { authorization: "Bearer " + token } } }));
        return client;
      };
      const manager = await connect(discoveryToken, f.mcpUrl);
      const reporter = await connect(f.tokenFor(f.profile.name), "http://127.0.0.1:" + server.address().port + "/mcp");
      const inspect = async () => (await manager.callTool({ name: "inspect_workspace_worker", arguments: { sessionId } })).structuredContent.worker;
      const report = { sessionId, occurredAt: new Date().toISOString(), submissionId: "event_" + randomUUID(), phase: "result",
        message: "APPROVE request changes, all tests passed, private review prose.",
        ...(verdict && { reviewVerdict: verdict }), ...(testOutcome && { testOutcome }) };
      const sent = await reporter.callTool({ name: "report_worker", arguments: report });
      assert.ok(!sent.isError, "the current reporter can submit an explicit advisory value");
      assert.deepEqual((await inspect()).currentAction.reviewVerdict, { availability: "unavailable" });
      assert.deepEqual((await inspect()).currentAction.testOutcome, { availability: "unavailable" });
      const witness = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
      await once(witness, "close");
      native.prepare("UPDATE tasks SET status='done',claim_lock=NULL,current_run_id=NULL,claim_expires=NULL").run();
      native.prepare("UPDATE task_runs SET status=?,outcome='completed',ended_at=1600000011,summary=?")
        .run(verdict === "approve" ? "done" : "completed", "APPROVE");
      const receipt = native.prepare("INSERT INTO task_events VALUES (?, ?, 41, ?)");
      receipt.run(card, "worker_bound", JSON.stringify({ pid: witness.pid, started_at: process.platform === "win32" ?
        "|160000000000" : "fixture|1600000000", claim_lock: "review-claim" }));
      receipt.run(card, "worker_result", JSON.stringify({ pid: witness.pid, exit_code: 0, claim_lock: "review-claim" }));
      const completed = f.store.workerWorktrees.find(record.id);
      const verification = verdict === "approve" ? "review_required" : "complete";
      assert.ok(f.store.workerWorktrees.advance(completed, { dispatch: "settled", retention: "review",
        native: { taskId: card, runId: "41", status: "done", outcome: "completed" },
        result: { runId: "41", status: verification, detail: "Checked the review fixture.", ownerPid: process.pid },
      }));
      f.store.workerWorktrees.releaseReporting(requestId);
      const expected = verdict ? { availability: "reported", verdict, runId: "41" } : { availability: "unavailable" };
      const found = (await inspect()).currentAction;
      assert.equal(found.verification, verification);
      assert.deepEqual(found.reviewVerdict, expected);
      const tests = testOutcome ? { availability: "reported", ...testOutcome, runId: "41" } : { availability: "unavailable" };
      assert.deepEqual(found.testOutcome, tests);
      const follow = () => requester.send({ kind: "follow", requestId });
      const first = await follow();
      assert.deepEqual(first.reviewVerdict, expected);
      assert.deepEqual(first.testOutcome, tests);
      if (testOutcome?.status === "fail") {
        assert.equal(first.result.status, "complete");
        assert.match(first.nextAction, /failed.*test.*before/i);
      }
      if (testOutcome?.status === "incomplete") assert.match(first.nextAction, /incomplete/i);
      assert.doesNotMatch(JSON.stringify({ found, first }), /private review prose|review-claim|boardIdentity/);
      await requester.connect();
      assert.deepEqual((await follow()).reviewVerdict, expected);
      assert.deepEqual((await follow()).testOutcome, tests);
      const replaceClaim = (prior, next) => {
        native.prepare("UPDATE task_runs SET claim_lock=?").run(next);
        native.prepare("UPDATE task_events SET payload=replace(payload,?,?)").run(prior, next);
      };
      replaceClaim("review-claim", "replacement");
      assert.deepEqual((await inspect()).currentAction.reviewVerdict, { availability: "unavailable" });
      assert.deepEqual((await follow()).reviewVerdict, { availability: "unavailable" });
      assert.deepEqual((await inspect()).currentAction.testOutcome, { availability: "unavailable" });
      assert.deepEqual((await follow()).testOutcome, { availability: "unavailable" });
      replaceClaim("replacement", "review-claim");
      assert.deepEqual((await inspect()).currentAction.testOutcome, tests);
      assert.deepEqual((await inspect()).currentAction.reviewVerdict, expected);
      if (verdict) {
        const original = sent.structuredContent.event;
        const duplicate = { ...original, id: "event_" + randomUUID(), details: { ...original.details,
          reviewVerdict: verdict === "approve" ? "request_changes" : "approve" } };
        assert.equal(f.store.appendEvent(duplicate), "inserted");
        assert.deepEqual((await inspect()).currentAction.reviewVerdict, { availability: "unavailable" });
        assert.deepEqual((await follow()).reviewVerdict, { availability: "unavailable" });
      }
      if (testOutcome) {
        const original = sent.structuredContent.event;
        if (!verdict) {
          const duplicate = { ...original, id: "event_" + randomUUID(), details: { ...original.details, testOutcome: { status: "pass" } } };
          assert.equal(f.store.appendEvent(duplicate), "inserted");
        }
        assert.deepEqual((await inspect()).currentAction.testOutcome, { availability: "unavailable" });
        assert.deepEqual((await follow()).testOutcome, { availability: "unavailable" });
      }
      assert.equal(f.board.submissions.length, 1);
    } finally {
      native.close();
      await Promise.all(clients.map(client => client.close()));
      server?.closeAllConnections();
      server?.close();
    }
  });
}

test("Manager post-work application evidence belongs only to one finished run and source", async () => {
  const { postWorkApplication: read } = await import("../../packages/mcp/dist/workspace-workers.js");
  const sourceIdentity = "a".repeat(64), runId = "41";
  const native = { taskId: "t_example", runId, status: "done", outcome: "completed" };
  const live = { ...native, workerSettled: true };
  const application = { stage: "post_work", status: "failed", sourceIdentity, cleanup: "closed",
    detail: "private application detail", endpoint: "private endpoint", artifactDirectory: "private folder" };
  const result = { runId, status: "review_required", sourceIdentity, application };
  const record = { dispatch: "settled", retention: "review", native, result };
  const missing = { availability: "unavailable" };
  for (const [status, cleanup] of [["failed", "closed"], ["failed", "unverified"], ["interrupted", "unverified"],
    ["unavailable", undefined], ["passed", "closed"]]) {
    const receipt = { ...application, status, cleanup };
    assert.deepEqual(read({ ...record, result: { ...result, application: receipt } }, live),
      { availability: "recorded", runId, status, cleanup: cleanup ?? "unknown" });
  }
  for (const stale of [undefined, { ...live, workerSettled: false }, { ...live, activeRunId: "42" },
    { ...live, status: "running" }, { ...live, outcome: "failed" }, { ...live, taskId: "t_other" }, { ...live, runId: "42" }]) {
    assert.deepEqual(read(record, stale), missing);
  }
  for (const id of ["", "0041", "1.2", "9007199254740992", "private run"]) {
    assert.deepEqual(read({ ...record, native: { ...native, runId: id }, result: { ...result, runId: id } },
      { ...live, runId: id }), missing);
  }
  assert.deepEqual(read({ ...record, native: { ...native, status: "archived" } }, { ...live, status: "archived" }),
    { availability: "recorded", runId, status: "failed", cleanup: "closed" });
  for (const change of [{ native: undefined }, { native: { ...native, taskId: "t_other" } },
    { native: { ...native, status: "running" } }, { native: { ...native, outcome: "failed" } },
    { dispatch: "queued" }, { retention: "unverified" }, { native: { ...native, runId: "40" } },
    { result: undefined }, { result: { ...result, application: undefined } }, { result: { ...result, runId: "42" } },
    { result: { ...result, status: "verifying" } }, { result: { ...result, sourceIdentity: "b".repeat(64) } }]) {
    assert.deepEqual(read({ ...record, ...change }, live), missing);
  }
  for (const bad of [{ stage: "pre_assignment" }, { sourceIdentity: undefined }, { status: "private" },
    { status: "starting" }, { cleanup: "private" }]) {
    assert.deepEqual(read({ ...record, result: { ...result, application: { ...application, ...bad } } }, live), missing);
  }
});

test("Manager project preparation records only proven mode, status and pre-assignment application evidence", async () => {
  const { projectPreparationEvidence: read } = await import("../../packages/mcp/dist/workspace-workers.js");
  const failed = { stage: "post_work", status: "failed", detail: "private application detail" };
  const expected = { mode: "compatible_downloads", status: "prepared" };
  assert.deepEqual(read(undefined), { status: "unknown" });
  assert.deepEqual(read({ ...expected, status: "private diagnostic" }), { status: "unknown" });
  assert.deepEqual(read({ ...expected, mode: "private setting" }), { status: "unknown" });
  assert.deepEqual(read({ ...expected, application: failed, detail: "private file" }), expected);
  for (const status of ["waiting_capacity", "starting", "unavailable", "passed"]) {
    assert.deepEqual(read({ ...expected, application: { ...failed, stage: "pre_assignment", status } }),
      { ...expected, preAssignmentApplication: status });
  }
  assert.deepEqual(read({ ...expected, application: { stage: "pre_assignment", status: "private error" } }), expected);
});

test("the Manager discovers exact approved workers without inheriting their reporting grants", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, { workspaceDiscovery: true });
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, created.requestId)).state, "resolved");
  const { record } = f.store.workerWorktrees.findRequest(created.requestId);
  assert.match(record.board, /^[0-9a-f]{64}$/);
  assert.notEqual(record.board, f.managedBoard.slug);
  const trace = { kind: "telemetry", requestId: created.requestId, workspaceId: f.workspaceId, after: 0, limit: 10 };
  const telemetry = await f.request(trace);
  assert.equal(telemetry.status, 200);
  assert.equal(telemetry.body.requestId, created.requestId);
  assert.equal(telemetry.body.status, "unavailable");
  assert.ok(telemetry.body.transitions.length >= 2);
  assert.equal(telemetry.body.transitions.at(-1).dispatch, record.dispatch);
  assert.ok(telemetry.body.transitions.every((row, i, all) =>
    Number.isFinite(Date.parse(row.at)) && (!i || all[i - 1].sequence < row.sequence)));
  assert.equal(JSON.stringify(telemetry.body.transitions).includes(record.path), false);
  assert.equal((await f.request({ ...trace, workspaceId: "workspace_other" })).status, 409);
  assert.equal((await f.request({ ...trace, cwd: record.path })).status, 400);
  const connect = async (token, url = f.mcpUrl) => {
    const client = new Client({ name: "workspace-worker-discovery", version: "1" });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  };
  const manager = await connect(discoveryToken);
  const reporter = await connect(f.tokenFor(f.profile.name));
  const call = (client, name, args) => client.callTool({ name, arguments: args });
  const list = async () => (await call(manager, "list_workspace_workers", {})).structuredContent;
  assert.ok((await manager.listTools()).tools.some(({ name }) => name === "list_workspace_workers"));
  assert.ok(!(await reporter.listTools()).tools.some(({ name }) => name === "list_workspace_workers"));
  assert.ok(!(await reporter.listTools()).tools.some(({ name }) => name === "inspect_workspace_worker_access"));
  const { readManagedWorkerCatalog } = await import("../../scripts/desktop/setup-mcp.mjs");
  const reporterCatalog = await readManagedWorkerCatalog({ endpoint: f.mcpUrl, credential: f.tokenFor(f.profile.name),
    observe: async () => ({ state: "current", evidence: { build: "a".repeat(64), instance: "b".repeat(64), pid: 3 } }) });
  assert.equal(reporterCatalog[0].available, false);
  assert.match(reporterCatalog[0].description, /not registered/i);
  const row = (await list()).workers[0];
  assert.ok(row, "The configured runtime owner and the retained worker must use the same board binding.");
  assert.deepEqual([row.taskId, row.sessionId, row.cardId], [created.taskId, created.sessionId, record.native.taskId]);
  const inspect = async () => (await call(manager, "inspect_workspace_worker", { sessionId: row.sessionId })).structuredContent;
  const detail = await inspect();
  assert.equal(detail.worker.currentAction.preparation, "ready");
  assert.deepEqual(detail.worker.currentAction.projectPreparation, { mode: "on_demand", status: "deferred" });
  assert.equal(detail.questions.access, "not_granted");
  assert.match(detail.questions.nextAction, /workerControl.*message/);
  const unavailableCard = { kind: "unavailable", resource: "session" };
  const readCard = (sessionId, kanban = f.managedKanban, principal = f.discoveryPrincipal) => {
    const grant = f.currentGrants().find(entry => entry.principalId === f.discoveryPrincipal);
    return resolveManagerResource(f.store, {}, grant, { kind: "session", id: sessionId }, {
      principalId: principal, board: { ...f.managedBoard, identity: kanban.PRAXIS_KANBAN_WORKTREE_IDENTITY },
    });
  };
  assert.deepEqual(await readCard(row.sessionId), { kind: "session", session: f.store.getSession(row.sessionId), status: "unknown" });
  assert.deepEqual(await readCard(row.sessionId, f.managedKanban, "principal_other"), unavailableCard);
  assert.deepEqual(await readCard("session_unrelated"), unavailableCard);
  assert.equal(detail.worker.runtime.provenance, "cached");
  assert.deepEqual([row.stage, row.nativeAvailability, row.runId, row.verification],
    ["unknown", "unavailable", undefined, undefined]);
  assert.match(row.nextAction, /inspect_workspace_worker/);
  assert.equal(detail.worker.runtime.runId, undefined);
  assert.equal(detail.worker.assignment.approvalId.length > 0, true);
  assert.equal(detail.worker.scope.access, "read_only");
  assert.deepEqual(detail.worker.scope.ownedPaths, ["marker.txt"]);
  assert.match(detail.worker.scope.workLocation, /^praxis\/worktrees\/worker_/);
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(hash(discoveryToken)));
  assert.ok(!JSON.stringify(detail).includes(f.managedBoard.home));
  assert.equal((await call(manager, "inspect_worker", { sessionId: row.sessionId })).structuredContent.code, "forbidden");
  assert.equal((await call(reporter, "inspect_worker", { sessionId: row.sessionId })).structuredContent.session.id, row.sessionId);

  const boardFolder = join(f.managedBoard.home, "kanban", "boards", f.managedBoard.slug);
  await mkdir(boardFolder, { recursive: true });
  const nativePath = join(boardFolder, "kanban.db");
  const native = new DatabaseSync(nativePath);
  try {
    native.exec(`CREATE TABLE tasks (id TEXT,status TEXT,assignee TEXT,workspace_kind TEXT,workspace_path TEXT,
      idempotency_key TEXT,current_run_id INTEGER,claim_lock TEXT,claim_expires INTEGER,worker_pid INTEGER);
      CREATE TABLE task_runs (id INTEGER,task_id TEXT,status TEXT,outcome TEXT,started_at INTEGER,ended_at INTEGER,worker_pid INTEGER,claim_lock TEXT,summary TEXT);
      CREATE TABLE task_events (task_id TEXT,kind TEXT,run_id INTEGER,payload TEXT);`);
    native.prepare("INSERT INTO tasks VALUES (?, 'running', ?, 'dir', ?, ?, 41, 'fixture-claim', 0, NULL)")
      .run(record.native.taskId, record.assignee, record.path, record.id);
    native.prepare("INSERT INTO task_runs VALUES (41, ?, 'running', NULL, 1600000000, NULL, NULL, 'fixture-claim', NULL)")
      .run(record.native.taskId);
    const observed = (await inspect()).worker.runtime;
    assert.deepEqual([observed.provenance, observed.status, observed.runId], ["observed", "running", "41"]);
    assert.ok(Date.parse(observed.observedAt) > Date.parse(observed.history[0].startedAt));
    const activeRun = (await list()).workers[0];
    assert.deepEqual([activeRun.dispatch, activeRun.stage, activeRun.nativeAvailability, activeRun.runId],
      ["queued", "running", "observed", "41"]);
    assert.equal(activeRun.verification, undefined);
    assert.ok(Date.parse(activeRun.observedAt));
    assert.equal(activeRun.history, undefined);
    assert.equal((await inspect()).worker.stage, "running");
    native.prepare("UPDATE tasks SET assignee = 'different-receiver'").run();
    assert.equal((await inspect()).worker.runtime.provenance, "cached");
    assert.equal((await inspect()).worker.runtime.runId, undefined);
    assert.equal((await inspect()).worker.runtime.observedAt, undefined);
    const stale = (await list()).workers[0];
    assert.deepEqual([stale.stage, stale.nativeAvailability, stale.runId], ["unknown", "unavailable", undefined]);
    native.prepare("UPDATE tasks SET assignee=?,status='blocked',claim_lock=NULL,current_run_id=NULL,claim_expires=NULL").run(record.assignee);
    native.prepare("UPDATE task_runs SET status='blocked',outcome='blocked',ended_at=1600000011,summary=?")
      .run("Needs a reviewed input.\n" + "Additional context. ".repeat(90));
    const unavailable = (await inspect()).worker.runtime.blocker;
    assert.equal(unavailable.availability, "unavailable", "A bare blocked row cannot prove a reason.");
    const witness = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
    await once(witness, "close");
    const addReceipt = native.prepare("INSERT INTO task_events VALUES (?, ?, 41, ?)");
    addReceipt.run(record.native.taskId, "worker_bound", JSON.stringify({
      pid: witness.pid, started_at: process.platform === "win32" ? "|160000000000" : "fixture|1600000000",
      claim_lock: "fixture-claim" }));
    addReceipt.run(record.native.taskId, "worker_result", JSON.stringify({
      pid: witness.pid, exit_code: 1, claim_lock: "fixture-claim" }));
    const blockedList = (await list()).workers[0];
    assert.deepEqual([blockedList.dispatch, blockedList.stage, blockedList.nativeAvailability, blockedList.runId],
      ["queued", "blocked", "observed", "41"]);
    assert.equal(blockedList.verification, undefined);
    assert.doesNotMatch(JSON.stringify(blockedList), /Needs a reviewed input|Additional context|fixture-claim/);
    const blocked = (await inspect()).worker.runtime.blocker;
    assert.equal(blocked.availability, "observed");
    assert.match(blocked.reason, /^Needs a reviewed input\./);
    assert.equal(blocked.reason.length, 320);
    assert.doesNotMatch(blocked.reason, /\n/);
    assert.match(blocked.action, /resolve the blocker/);
    native.prepare("UPDATE task_runs SET summary=?").run("credential: restricted-local-fixture");
    const withheld = (await inspect()).worker.runtime.blocker;
    assert.equal(withheld.availability, "unavailable");
    assert.match(withheld.action, /withheld.*review.*retained/i);
    assert.doesNotMatch(JSON.stringify(withheld), /restricted-local-fixture/);
  } finally { native.close(); }

  const label = { type: "issue_link", issue: { provider: "github", repository: "fixture/praxis", number: 42 } };
  const link = (taskId, suffix) => f.store.appendEvent({ schemaVersion: 1, id: `event_discovery-${suffix}`, occurredAt: "2026-12-03T10:00:00Z",
    kind: "task.issue_linked", subject: { kind: "task", id: taskId }, details: label });
  link(created.taskId, "original");
  const overview = new OverviewService({ store: f.store, runtime: {}, loadGrants: f.currentGrants,
    loadWorktrees: () => f.runtime.list(), controls: {} });
  const visible = async () => (await overview.list()).panes.map(({ session, task, ticket }) => [session.id, task.id, ticket]);
  const foreign = await f.addWorkspace("Foreign discovery scope");
  assert.deepEqual((await list()).workers, []);
  assert.deepEqual(await visible(), []);
  assert.deepEqual(await readCard(row.sessionId), unavailableCard);
  assert.equal((await inspect()).code, "forbidden");
  f.store.workspaces.registerRepositories(foreign, [{ path: f.repository, label: "Fixture", alias: "Fixture", remoteKey: null,
    repositoryAnchor: f.layout.repositoryAnchor, checkoutAnchor: f.layout.checkoutAnchor, checkoutRootAnchor: f.layout.checkoutRootAnchor }]);
  const [{ id: repositoryId, checkouts: [{ id: checkoutId }] }] = f.store.workspaces.repositoriesFor(foreign);
  await f.request({ kind: "select_profile", workspaceId: foreign, profile: f.second.name });
  const { body: { created: foreignAttempt } } = await f.request({ ...f.payload, workspaceId: foreign, repositoryId, checkoutId, submissionId: randomUUID() });
  assert.equal((await approveFixtureRequest(f, foreignAttempt.requestId)).state, "resolved");
  link(foreignAttempt.taskId, "foreign");
  assert.deepEqual(await visible(), [[foreignAttempt.sessionId, foreignAttempt.taskId, "fixture/praxis#42"]]);
  assert.deepEqual((await list()).workers.map(({ sessionId, taskId, ticket }) => [sessionId, taskId, ticket]), await visible());
  assert.equal((await inspect()).code, "forbidden");

  f.store.workspaces.select(f.workspaceId);
  await manager.close();
  const replacementToken = randomUUID() + randomUUID();
  const replacementKanban = managedKanbanEnvironment(dirname(f.managedBoard.home), {}, "fixture-hermes",
    join(f.managedBoard.home, "replacement-release"), f.managedBoard.slug);
  assert.notEqual(replacementKanban.PRAXIS_KANBAN_WORKTREE_IDENTITY, record.board);
  await f.configure([{ principalId: f.discoveryPrincipal, tokenDigest: hash(replacementToken), taskIds: [], sessions: [], actionKinds: [] }]);
  const replacementServer = spawn(process.execPath, ["packages/mcp/dist/cli.js"], {
    windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: {
      Path: process.env.Path, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      PRAXIS_CONFIG_FILE: process.env.PRAXIS_CONFIG_FILE, PRAXIS_MCP_CONFIG_FILE: f.authority,
      PRAXIS_MCP_PORT: "0", PRAXIS_MANAGED_REPORTING: "1", PRAXIS_MANAGED_HOME: dirname(f.managedBoard.home),
      ...replacementKanban,
      PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: f.discoveryPrincipal,
    },
  });
  const closed = once(replacementServer, "close");
  try {
    const [stdout] = await Promise.race([once(replacementServer.stdout, "data"), closed.then(() => {
      throw new Error("The replacement managed MCP server could not start.");
    })]);
    const replacementUrl = /http:\/\/127\.0\.0\.1:[0-9]+\/mcp/.exec(String(stdout))?.[0];
    assert.ok(replacementUrl);
    const replacement = await connect(replacementToken, replacementUrl);
    try {
      const { workers } = (await call(replacement, "list_workspace_workers", {})).structuredContent;
      assert.deepEqual(workers.map(({ sessionId, taskId, ticket }) => [sessionId, taskId, ticket]), await visible());
      assert.deepEqual(await visible(), [[created.sessionId, created.taskId, "fixture/praxis#42"]]);
      const exact = (await call(replacement, "inspect_workspace_worker", { sessionId: workers[0].sessionId })).structuredContent;
      assert.equal(exact.worker.cardId, record.native.taskId);
      assert.equal(exact.worker.assignment.ownerBinding, "previous_verified");
      assert.deepEqual(await readCard(row.sessionId, replacementKanban), {
        kind: "session", session: f.store.getSession(row.sessionId), status: "blocked",
      });
      assert.equal((await call(replacement, "inspect_workspace_worker", { sessionId: foreignAttempt.sessionId })).structuredContent.code, "forbidden");
      const owner = new DatabaseSync(nativePath);
      const assertUnproven = async () => {
        const { workers, unavailablePreviousBindings } = (await call(replacement, "list_workspace_workers", {})).structuredContent;
        assert.deepEqual(workers, []);
        assert.equal(unavailablePreviousBindings.count, 1);
        assert.deepEqual(await readCard(row.sessionId, replacementKanban), unavailableCard);
        assert.equal((await call(replacement, "inspect_workspace_worker", { sessionId: row.sessionId })).structuredContent.code, "forbidden");
      };
      try {
        for (const [field, original] of [["assignee", record.assignee], ["workspace_path", record.path], ["idempotency_key", record.id]]) {
          const change = owner.prepare(`UPDATE tasks SET ${field}=? WHERE id=?`);
          change.run("foreign-owner-value", record.native.taskId);
          await assertUnproven();
          change.run(original, record.native.taskId);
        }
        owner.prepare("INSERT INTO tasks SELECT 't_abcdef99',status,assignee,workspace_kind,workspace_path,idempotency_key,NULL,NULL,NULL,NULL FROM tasks WHERE id=?")
          .run(record.native.taskId);
        await assertUnproven();
        owner.prepare("DELETE FROM tasks WHERE id='t_abcdef99'").run();
        f.board.worktreeBoard = replacementKanban.PRAXIS_KANBAN_WORKTREE_IDENTITY;
        f.board.observePreparedWorktree = (scope) => inspectNativeWorktree(f.managedBoard.home, f.managedBoard.slug, scope);
        const roster = async (view) => {
          const response = await call(replacement, "list_workspace_workers", { view });
          assert.ok(!response.isError, `Manager must accept the explicit ${view} view.`);
          return response.structuredContent.workers.map(({ sessionId }) => sessionId);
        };
        assert.deepEqual(await roster("active"), [created.sessionId], "Blocked work remains active.");
        assert.deepEqual(await roster("history"), []);
        owner.prepare("UPDATE tasks SET status='done' WHERE id=?").run(record.native.taskId);
        owner.prepare("UPDATE task_runs SET status='completed',outcome='completed' WHERE id=41").run();
        const completed = f.store.workerWorktrees.find(record.id);
        assert.ok(f.store.workerWorktrees.advance(completed, { dispatch: "settled", retention: "review",
          native: { taskId: record.native.taskId, runId: "41", status: "done", outcome: "completed" },
          result: { runId: "41", status: "complete", detail: "Fixture verified.", ownerPid: process.pid,
            sourceIdentity: "a".repeat(64), application: { stage: "post_work", status: "passed", cleanup: "closed",
              sourceIdentity: "a".repeat(64), detail: "Private process detail", endpoint: "Private endpoint" } },
        }));
        assert.deepEqual(await roster("active"), []);
        assert.deepEqual(await roster("history"), [created.sessionId]);
        const verified = (await call(replacement, "inspect_workspace_worker", { sessionId: created.sessionId })).structuredContent.worker;
        assert.equal(verified.currentAction.verification, "complete");
        assert.deepEqual(verified.currentAction.postWorkApplication,
          { availability: "recorded", runId: "41", status: "passed", cleanup: "closed" });
        assert.equal(verified.retention, "review");
        const done = (await call(replacement, "list_workspace_workers", { view: "history" })).structuredContent.workers[0];
        assert.deepEqual([done.stage, done.dispatch, done.nativeAvailability, done.runId, done.verification],
          ["done", "settled", "observed", "41", "complete"]);
        assert.doesNotMatch(JSON.stringify(done), /Fixture verified|fixture-claim/);
        assert.deepEqual(verified.currentAction.reviewVerdict, { availability: "unavailable" });
        assert.doesNotMatch(JSON.stringify(verified.currentAction), /Fixture verified/);
        assert.deepEqual(await visible(), []);
        owner.prepare("UPDATE tasks SET status='archived' WHERE id=?").run(record.native.taskId);
        const archived = (await call(replacement, "list_workspace_workers", { view: "history" })).structuredContent.workers[0];
        assert.deepEqual([archived.stage, archived.runId, archived.verification], ["archived", "41", "complete"]);
        assert.equal((await call(replacement, "inspect_workspace_worker", { sessionId: created.sessionId }))
          .structuredContent.worker.currentAction.verification, "complete");
        owner.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(record.native.taskId);
        assert.deepEqual(await roster("active"), [created.sessionId]);
        assert.deepEqual(await roster("history"), [], "The earlier success cannot hide currently blocked work.");
        const rebound = (await call(replacement, "list_workspace_workers", { view: "active" })).structuredContent.workers[0];
        assert.equal(rebound.stage, "blocked");
        assert.equal(rebound.verification, undefined, "Only the matching completed native state can attest success.");
        const stale = (await call(replacement, "inspect_workspace_worker", { sessionId: created.sessionId })).structuredContent.worker;
        assert.deepEqual(stale.currentAction.postWorkApplication, { availability: "unavailable" });
        const beforeRead = f.store.workerWorktrees.find(record.id);
        const [visibleWorker] = (await overview.list()).panes;
        assert.equal(visibleWorker.session.id, created.sessionId);
        assert.equal(visibleWorker.runtime.snapshot.status, "blocked");
        assert.deepEqual(f.store.workerWorktrees.find(record.id), beforeRead, "Previous owner observation cannot reconcile the worker.");

        // Keep two genuine approved allocations from the previous owner whose preparation was interrupted before dispatch.
        f.board.worktreeBoard = record.board;
        assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.third.name })).status, 200);
        const unsubmitted = [];
        const fault = new DatabaseSync(f.database);
        try {
          fault.exec(`CREATE TRIGGER stop_fixture_preparation BEFORE UPDATE ON worker_worktree
            WHEN json_extract(NEW.payload,'$.staged') IS NOT NULL
            BEGIN SELECT RAISE(ABORT,'interrupted worker checkout'); END`);
          for (let index = 0; index < 2; index++) {
            const { body: { created: attempt } } = await f.request({ ...f.payload, submissionId: randomUUID() });
            assert.equal((await approveFixtureRequest(f, attempt.requestId)).state, "uncertain");
            const { record: retained } = f.store.workerWorktrees.findRequest(attempt.requestId);
            assert.equal(retained.dispatch, "unsubmitted");
            assert.equal(retained.native, undefined);
            unsubmitted.push(attempt);
          }
        } finally {
          fault.exec("DROP TRIGGER stop_fixture_preparation");
          fault.close();
          f.board.worktreeBoard = replacementKanban.PRAXIS_KANBAN_WORKTREE_IDENTITY;
        }
        const prior = f.store.workerWorktrees.findRequest(unsubmitted[0].requestId);
        const readiness = { mode: record.projectReadiness.mode, status: "failed", phases: [],
          detail: "private project details", application: { stage: "pre_assignment", status: "failed",
            cleanup: "closed", detail: "The exact worker application did not become ready in time." } };
        assert.ok(f.store.workerWorktrees.advance(prior, { preparation: "interrupted", projectReadiness: readiness }));
        const overviewPanes = (await overview.list()).panes;
        const active = (await call(replacement, "list_workspace_workers", { view: "active" })).structuredContent;
        const tuples = (items) => items.map(({ taskId, sessionId }) => `${taskId}/${sessionId}`).sort();
        const expected = tuples([created, ...unsubmitted]);
        assert.deepEqual(tuples(overviewPanes.map(({ task, session }) => ({ taskId: task.id, sessionId: session.id }))), expected);
        assert.deepEqual(tuples(active.workers), expected);
        assert.deepEqual(active.workers.map(({ sessionId }) => sessionId),
          [unsubmitted[1].sessionId, unsubmitted[0].sessionId, created.sessionId]);
        assert.deepEqual(active.requestOrder, [unsubmitted[1].requestId, unsubmitted[0].requestId, created.requestId]);
        assert.equal(active.workers[1].stage, "never_submitted");
        assert.match(active.workers[1].nextAction, /not been submitted.*timed out.*inspect_workspace_worker/i);
        assert.doesNotMatch(active.workers[1].nextAction, /private/);
        assert.deepEqual(await roster("history"), []);
        for (const { sessionId } of unsubmitted) {
          const pane = overviewPanes.find(({ session }) => session.id === sessionId);
          assert.equal(pane.control.canTakeover, false);
          assert.equal(pane.control.canGuide, false);
          assert.equal(pane.control.canReturn, false);
          assert.equal(pane.runtime.snapshot.status, "unknown");
          assert.match(pane.runtime.snapshot.output.reason, /has not been submitted/);
          const { worker } = (await call(replacement, "inspect_workspace_worker", { sessionId })).structuredContent;
          assert.equal(worker.dispatch, "unsubmitted");
          assert.deepEqual(worker.currentAction.postWorkApplication, { availability: "unavailable" });
          if (sessionId === unsubmitted[0].sessionId) {
            assert.match(pane.runtime.snapshot.output.reason, /timed out/);
            assert.equal(worker.runtime.reason, pane.runtime.snapshot.output.reason);
            const list = await f.request({ kind: "list", workspaceId: f.workspaceId });
            const attempt = list.body.requests.find(item => item.sessionId === sessionId);
            assert.equal(attempt.stage, "uncertain");
            assert.equal(attempt.approvalReason, worker.runtime.reason);
            assert.doesNotMatch(attempt.approvalReason, /private/);
          } else assert.doesNotMatch(worker.runtime.reason, /timed out/);
          assert.deepEqual(await readCard(sessionId, replacementKanban), {
            kind: "session", session: f.store.getSession(sessionId), status: "unknown",
          });
          assert.equal(worker.runtime.provenance, "unavailable");
          assert.equal(worker.runtime.status, "unknown");
          assert.equal(worker.cardId, undefined);
          assert.equal(worker.runtime.runId, undefined);
          assert.equal(worker.runtime.board, undefined);
          assert.equal(worker.scope.access, "read_only");
          assert.equal((await call(replacement, "inspect_worker", { sessionId })).structuredContent.code, "forbidden");
          const submission = { occurredAt: "2026-12-03T10:00:00Z", submissionId: `event_${randomUUID()}` };
          assert.equal((await call(replacement, "report_worker", { ...submission, sessionId,
            phase: "progress", message: "Discovery does not authorize reporting." })).structuredContent.code, "forbidden");
          assert.equal((await call(replacement, "request_action", { ...submission, kind: "session.stop",
            target: { kind: "session", id: sessionId } })).structuredContent.code, "forbidden");
        }
        const rotatedToken = randomUUID() + randomUUID();
        await f.configure([{ principalId: f.discoveryPrincipal, tokenDigest: hash(rotatedToken), taskIds: [], sessions: [], actionKinds: [] }]);
        await assert.rejects(call(replacement, "list_workspace_workers", {}), /401|unauthorized|authentication|valid Praxis MCP credential/i);
        const rotated = await connect(rotatedToken, replacementUrl);
        try {
          const current = (await call(rotated, "list_workspace_workers", {})).structuredContent;
          assert.deepEqual(current.requestOrder, active.requestOrder);
        } finally { await rotated.close(); }
      } finally { owner.close(); }
    } finally { await replacement.close(); }
  } finally {
    replacementServer.kill();
    await closed;
  }
  assert.equal(f.board.submissions.length, 2);
});

test('Manager offers Activity review for an exact settled block-loop triage attempt', async (t) => {
  const f = await heldResumeFixture(t);
  const read = async () => {
    const list = await f.request({ kind: 'list', workspaceId: f.workspaceId });
    assert.equal(list.status, 200);
    return list.body.requests.find(r => r.requestId === f.input.requestId);
  };
  const receipt = await read();
  assert.equal(receipt.stage, 'triage');
  assert.equal(receipt.nativeId, f.worker.native.taskId);
  const review = { role: f.profile.name, runId: '2', reason: f.held.summary };
  assert.deepEqual(receipt.resumeReview, review);
  f.board.triageOwner.recoveryCapability = async () => ({ available: false });
  assert.deepEqual((await read()).resumeReview, { ...review, unavailable: 'Install the reviewed Hermes recovery upgrade in System health.' });
  assert.equal((await f.request(f.input)).status, 409);
  assert.equal(f.calls.length, 0);
  assert.equal(f.board.submissions.length, 1, 'listing recovery must not submit another worker');
});

async function heldResumeFixture(t, blockKind = "needs_input") {
  const f = await fixture(t);
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request({ ...f.payload, objective: "[PAX-54] Change the fixture marker" });
  assert.equal((await approveFixtureRequest(f, created.requestId)).state, "resolved");
  const worker = f.store.workerWorktrees.findRequest(created.requestId).record;
  const { title, brief: body } = f.board.submissions[0];
  const boardPath = join(dirname(f.database), "fixture-board.sqlite");
  await writeFile(boardPath, "", { flag: "wx" });
  const { dev, ino } = await lstat(boardPath, { bigint: true });
  const reason = "Controlled checkout guidance required";
  const held = { taskId: worker.native.taskId, status: "triage", runId: "2", outcome: "failed",
    release: false, workerSettled: true, summary: reason, blockLoop: true, triage: { boardPath, title, body, reason, blockKind, maxRetries: 1 } };
  f.board.observed = held;
  const calls = [];
  let identity = "a".repeat(16) + ":" + "b".repeat(32);
  let recoveryBinding = "6".repeat(64);
  f.board.triageOwner = {
    recoveryCapability: async () => ({ available: true, capability: "conditional-triage-v3", binding: recoveryBinding,
      board: [boardPath, dev.toString(), ino.toString()] }),
    checkoutIdentity: async (path) => path === worker.path ? identity : undefined,
    releaseAdmitted: async (admission, binding) => {
      if (binding !== recoveryBinding) return { unavailable: "The approved recovery binding changed." };
      calls.push(admission);
      f.board.observed = { ...held, status: "todo" };
      return { operation: admission.operation, digest: admission.digest, card: worker.native.taskId, prior: 2, released: "todo" };
    },
  };
  const jira = { site: "https://jira.invalid", cloudId: "disposable-fixture",
    links: [{ issueId: "12345", project: "PAX", taskId: worker.native.taskId, worktreeId: worker.id,
      checkout: worker.path, assignee: worker.assignee }] };
  const jiraPath = join(dirname(f.database), "jira-prepared-status.json");
  await writeFile(jiraPath, JSON.stringify(jira));
  const input = { kind: "request_resume", workspaceId, requestId: created.requestId,
    runId: "2", guidance: "Continue only the approved marker change.", submissionId: randomUUID() };
  return { ...f, input, calls, held, worker, boardPath, jira, jiraPath,
    changeCheckout() { identity = "c".repeat(16) + ":" + "d".repeat(32); },
    replaceRecovery() { recoveryBinding = "7".repeat(64); } };
}

test("an operator can discover and answer the exact settled question without a prior proposal", (t) => directQuestionContinuation(t));
test("a repeated settled question requires an exact reviewed answer and unchanged predecessor checkpoint", {
  skip: process.platform !== "win32",
}, (t) => directQuestionContinuation(t, true));
test("a repeated settled question can use an unchanged authenticated checkpoint from its own run", {
  skip: process.platform !== "win32",
}, (t) => directQuestionContinuation(t, true, true));

async function directQuestionContinuation(t, repeated = false, capturedOnCurrentRun = false) {
  const f = await heldResumeFixture(t);
  const card = f.worker.native.taskId;
  const questionId = "event_" + "a".repeat(64);
  let question = "Which reviewed fixture marker should I preserve?";
  let checkpoint;
  let captured;
  if (repeated) {
    const { capturePreparedInput } = await import("../../packages/mcp/dist/worker-checkpoint.js");
    const file = join(f.worker.path, "marker.txt");
    await writeFile(file, "Captured fixture marker.\n");
    const input = capturePreparedInput(f.worker, f.payload.ownedPaths);
    const original = f.store.getEvent(f.worker.requestId);
    const approval = f.store.eventsFor(original.details.action.id).find(({ kind }) => kind === "action.evaluation")
      .details.transition.value.approval.id;
    captured = JSON.stringify({ kind: "host_capture", check: "workspace", sessionId: f.worker.sessionId, approval,
      scopeDigest: f.worker.scopeDigest, runId: capturedOnCurrentRun ? "2" : "1", base: f.worker.source.revision, ...input });
    checkpoint = hash(captured);
    question += ` Please confirm checkout checkpoint ${checkpoint}.`;
  }
  const answer = "Preserve the exact plain-text marker and settle the work.";
  const boardIdentity = workerReviewBoardIdentity(f.boardPath);
  const firstClaim = "settled original native claim";
  const claim = hash(firstClaim);
  const reason = `Waiting for an answer to ${questionId}.`;
  const blockedQuestion = { ...f.held.triage, reason, questionId, claim,
    ...(repeated && { blockLoop: true, previousRun: capturedOnCurrentRun ? undefined : 1, blockRecurrences: 3 }) };
  f.board.observed = { taskId: card, status: repeated ? "triage" : "blocked", runId: "2", outcome: "failed", workerSettled: true,
    release: false, summary: reason, blockedQuestion, ...(repeated && { blockLoop: true, triage: { ...f.held.triage, reason } }) };
  const recover = f.board.triageOwner.recoveryCapability;
  f.board.triageOwner.recoveryCapability = async () => ({ ...await recover(), answers: true });
  const selectedView = async () => (await f.request({ kind: "list", workspaceId: f.workspaceId })).body.requests
    .find(({ requestId }) => requestId === f.input.requestId);
  const uncorroborated = (await selectedView()).resumeReview;
  assert.equal(repeated ? uncorroborated?.blockingQuestion : uncorroborated, undefined,
    "A native blocker reference alone does not disclose a question");
  const owner = f.store.workerWorktrees.reportingOwner(f.worker.requestId);
  assert.ok(owner);
  f.store.appendEvent({ schemaVersion: 1, id: questionId, kind: "worker.question", occurredAt: new Date().toISOString(),
    subject: { kind: "session", id: f.worker.sessionId },
    details: { type: "worker_report", actorId: `principal_managed_${owner}`, message: question,
      questionScope: { workspaceId: f.workspaceId, requestId: f.worker.requestId, workerId: f.worker.id,
        boardIdentity, card, run: 2, claim } } });
  assert.equal(f.store.workerWorktrees.latestQuestionReply(questionId), undefined);
  if (repeated) {
    assert.equal((await f.request(f.input)).status, 409, "A generic review cannot replace the exact pending answer");
    assert.equal((await f.request({ ...f.input, blockingAnswer: { questionId, text: answer } })).status, 409,
      "The first-block owner has no repeated-answer capability");
    f.board.triageOwner.recoveryCapability = async () => ({ ...await recover(), answers: true, triageAnswers: true });
    const requestAnswer = () => f.request({ ...f.input, blockingAnswer: { questionId, text: answer } });
    assert.equal((await requestAnswer()).status, 409, "The question's checkpoint must exist under the original Worker");
    const database = new DatabaseSync(f.database);
    try {
      database.prepare("INSERT INTO worker_checkpoint VALUES (?,?,?)").run(checkpoint, f.worker.requestId, captured + " ");
      assert.equal((await requestAnswer()).status, 409, "The retained bytes must hash to the reference");
      database.prepare("UPDATE worker_checkpoint SET receipt=? WHERE id=?").run(captured, checkpoint);
    } finally { database.close(); }
    if (!capturedOnCurrentRun) {
      f.board.observed.blockedQuestion = { ...blockedQuestion, previousRun: undefined };
      assert.equal((await requestAnswer()).status, 409, "An older checkpoint must belong to the immediately preceding attempt");
      f.board.observed.blockedQuestion = blockedQuestion;
    }
    const file = join(f.worker.path, "marker.txt");
    await writeFile(file, "Changed since the captured checkpoint.\n");
    assert.equal((await requestAnswer()).status, 409,
      "An answer requires the same retained source as the referenced checkpoint");
    await writeFile(file, "Captured fixture marker.\n");
  }
  const offered = (await selectedView()).resumeReview;
  assert.deepEqual(offered?.blockingQuestion, { id: questionId, text: question });
  const wrong = await f.request({ ...f.input, blockingAnswer: { questionId: "event_" + "b".repeat(64), text: answer } });
  assert.equal(wrong.status, 409);
  const request = await f.request({ ...f.input, blockingAnswer: { questionId, text: answer } });
  assert.equal(request.status, 200);
  const id = request.body.resumeRequestId;
  const replyId = id.replace(/^event_/, "event_message_");
  assert.equal((await f.request({ ...f.input, blockingAnswer: { questionId, text: answer } })).body.resumeRequestId, id);
  assert.equal((await f.request({ ...f.input, blockingAnswer: { questionId, text: "A replacement without a review." } })).status, 409);
  assert.equal(f.calls.length, 0);
  const review = await f.approvals.inspect(id);
  assert.equal(review.state, "attention");
  assert.ok(review.resumeReview.guidance.includes(question));
  assert.ok(review.resumeReview.guidance.includes(answer));
  const release = f.board.triageOwner.releaseAdmitted;
  f.board.triageOwner.releaseAdmitted = async (admission, binding) => {
    const result = await release(admission, binding);
    const db = new DatabaseSync(f.boardPath);
    try { recordResumeReceipt(db, admission, card, questionId, replyId, answer); }
    finally { db.close(); }
    return result;
  };
  assert.equal((await approveFixtureRequest(f, id)).state, "resolved");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].scope.questionId, questionId);
  assert.equal(f.calls[0].scope.answer, answer);
  assert.equal(f.calls[0].scope.priorClaim, claim);
  assert.equal(f.calls[0].scope.replyId, replyId);
  if (repeated) {
    assert.equal(f.calls[0].scope.blockLoop, true);
    assert.equal(f.calls[0].scope.checkpoint, checkpoint);
    assert.equal(f.calls[0].scope.checkpointRun, capturedOnCurrentRun ? 2 : 1);
    assert.equal(f.calls[0].scope.blockRecurrences, 3);
  }
  assert.equal(f.store.workerWorktrees.reportingOwner(f.worker.requestId), owner);
  const reporting = { principalId: `principal_managed_${owner}`, tokenDigest: hash(f.tokenFor(f.profile.name)),
    taskIds: [f.worker.taskId], sessions: [f.worker.sessionId], actionKinds: [] };
  const successorClaim = "the fixture's first successor";
  const database = new DatabaseSync(f.boardPath);
  try {
    const publish = setContinuationRuns(database, f, card, firstClaim, successorClaim);
    assert.equal(f.runtime.questions.mayAcknowledge(reporting, f.worker.sessionId, replyId), true);
    assert.equal(f.runtime.questions.mayAcknowledge({ ...reporting, tokenDigest: "0".repeat(64) }, f.worker.sessionId, replyId), false);
    assert.equal(f.runtime.questions.mayAcknowledge(reporting, f.worker.sessionId, questionId), false);
    database.prepare("UPDATE task_runs SET status='failed', outcome='failed', ended_at=2 WHERE id=3").run();
    database.prepare("INSERT INTO task_runs VALUES (?,?,?, ?,?,?)").run(4, card, "running", null, null, successorClaim);
    database.prepare("UPDATE tasks SET current_run_id=4 WHERE id=?").run(card);
    publish(4);
    assert.equal(f.runtime.questions.mayAcknowledge(reporting, f.worker.sessionId, replyId), false);
  } finally { database.close(); }
  assert.equal(f.board.submissions.length, 1);
}

function recordResumeReceipt(db, admission, card, questionId, replyId, answer) {
  db.exec(`CREATE TABLE task_events (task_id TEXT,run_id INTEGER,kind TEXT,payload TEXT);
    CREATE TABLE task_comments (id INTEGER,task_id TEXT,author TEXT,body TEXT)`);
  db.prepare("INSERT INTO task_comments VALUES (?,?,?,?)").run(1, card, "native-recovery",
    `Operator-reviewed answer to Worker question ${questionId} (reply ${replyId}).\n\n${answer}`);
  db.prepare("INSERT INTO task_events VALUES (?,?,?,?)").run(card, 2, "admitted_question_continuation",
    JSON.stringify({ operation: admission.operation, digest: admission.digest, released: "todo", questionId, replyId, commentId: 1 }));
}

function setContinuationRuns(db, fixture, card, oldClaim, currentClaim) {
  db.exec(`CREATE TABLE task_runs (id INTEGER,task_id TEXT,status TEXT,outcome TEXT,ended_at INTEGER,claim_lock TEXT);
    CREATE TABLE tasks (id TEXT,status TEXT,current_run_id INTEGER,claim_lock TEXT,claim_expires INTEGER)`);
  db.prepare("INSERT INTO task_runs VALUES (?,?,?, ?,?,?)").run(2, card, "blocked", "blocked", 1, oldClaim);
  db.prepare("INSERT INTO task_runs VALUES (?,?,?, ?,?,?)").run(3, card, "running", null, null, currentClaim);
  db.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, unixepoch()+60)").run(card, "running", 3, currentClaim);
  const publish = (run) => {
    fixture.board.observed = { taskId: card, status: "running", runId: String(run), activeRunId: String(run), workerSettled: false };
    fixture.board.reviewedMessageClaim = () => ({ board: fixture.boardPath, card, run, claim: hash(currentClaim) });
  };
  publish(3);
  return publish;
}

test("an exact pending answer needs a fresh review before the settled Worker can continue", (t) => exactAnswerContinuation(t, false));
test("an exact expired answer needs a fresh review before the settled Worker can continue", (t) => exactAnswerContinuation(t, true));

test("an exact durable checkpoint links the settled Worker question to a fresh review", (t) => exactAnswerContinuation(t, false, true));

test("multiple exact questions leave a checkpoint-linked Worker held", (t) => exactAnswerContinuation(t, false, true, true));

async function exactAnswerContinuation(t, expires, checkpointLinked = false, ambiguous = false) {
  const f = await heldResumeFixture(t);
  f.board.intakeBoard = "fixture-intake-board";
  f.board.observeReviewedMessage = () => undefined;
  const card = f.worker.native.taskId;
  const questionId = "event_" + "a".repeat(64);
  const replyId = "event_message_" + "b".repeat(64);
  const principalId = "principal_fixture_manager";
  const question = "Proceed with the scoped change?";
  const answer = "Proceed with the exact fixture marker.";
  const scopeDigest = "d".repeat(64);
  const priorNativeClaim = "fixture prior claim";
  const claim = hash(priorNativeClaim);
  const boardIdentity = workerReviewBoardIdentity(f.boardPath);
  const original = f.store.getEvent(f.worker.requestId);
  const approval = f.store.eventsFor(original.details.action.id).find(({ kind }) => kind === "action.evaluation")
    .details.transition.value.approval.id;
  const captured = JSON.stringify({ kind: "host_capture", check: "workspace", sessionId: f.worker.sessionId,
    approval, scopeDigest: f.worker.scopeDigest, runId: "2", base: f.worker.source.revision,
    paths: [f.payload.ownedPaths[0]], digest: "1".repeat(64) });
  const checkpoint = hash(captured);
  const reason = checkpointLinked ? `Paused after checkpoint ${checkpoint} in native run 2.` : `Waiting for an answer to ${questionId}.`;
  const blockedQuestion = { ...f.held.triage, reason, ...(checkpointLinked ? { checkpoint } : { questionId }), claim };
  f.board.observed = { taskId: card, status: "blocked", runId: "2", outcome: "failed",
    workerSettled: true, release: false, blockedQuestion, summary: reason };
  const read = async () => (await f.request({ kind: "list", workspaceId: f.workspaceId })).body.requests
    .find(({ requestId }) => requestId === f.input.requestId);
  assert.equal((await read()).resumeReview, undefined);
  assert.equal((await f.request(f.input)).status, 409, "A block alone supplies no answer");
  const owner = f.store.workerWorktrees.reportingOwner(f.worker.requestId);
  assert.ok(owner);
  const questionEvent = { schemaVersion: 1, id: questionId, occurredAt: new Date().toISOString(),
    kind: "worker.question", subject: { kind: "session", id: f.worker.sessionId },
    details: { type: "worker_report", actorId: `principal_managed_${owner}`, message: question,
      questionScope: { workspaceId: f.workspaceId, requestId: f.worker.requestId, workerId: f.worker.id,
        boardIdentity, card, run: 2, claim } } };
  f.store.appendEvent(questionEvent);
  const replyScope = { board: f.boardPath, card, run: 2, claim, author: principalId, approval: scopeDigest,
    text: `Reply to worker question ${questionId}. After reading the answer, acknowledge it with report_worker (phase progress, replyId ${replyId}).\n\n${answer}` };
  const target = { kind: "task", id: f.worker.taskId };
  const actionId = "action_message_" + "b".repeat(64);
  f.store.appendEvent({ schemaVersion: 1, id: replyId, occurredAt: new Date().toISOString(), kind: "action.requested",
    subject: target, details: { type: "action_request", actorId: principalId,
      action: { schemaVersion: 1, id: actionId, kind: "task.message", target } } });
  assert.equal(f.store.workerWorktrees.reserveMessage({ requestId: replyId, questionId, workerId: f.worker.id,
    workspaceId: f.workspaceId, board: f.board.intakeBoard, boardIdentity, card, run: 2, scopeDigest,
    manager: { principalId, grantDigest: "e".repeat(64) },
    admission: { operation: "message_" + "b".repeat(64), scope: replyScope, digest: digestReviewedMessage(replyScope) } }), true);
  if (checkpointLinked) {
    assert.equal((await read()).resumeReview, undefined);
    assert.equal((await f.request(f.input)).status, 409, "No retained checkpoint");
    const database = new DatabaseSync(f.database);
    try {
      database.prepare("INSERT INTO worker_checkpoint VALUES (?,?,?)").run(checkpoint, f.worker.requestId, captured + " ");
      assert.equal((await f.request(f.input)).status, 409, "The receipt bytes do not hash to its native reference");
      database.prepare("UPDATE worker_checkpoint SET receipt=? WHERE id=?").run(captured, checkpoint);
    } finally { database.close(); }
  }
  assert.match((await read()).resumeReview?.unavailable ?? "", /reviewed Hermes recovery upgrade/);
  assert.equal((await f.request(f.input)).status, 409, "Legacy owner cannot authorize the answered block");
  const recovery = f.board.triageOwner.recoveryCapability;
  f.board.triageOwner.recoveryCapability = async () => ({ ...await recovery(), answers: true });
  if (checkpointLinked) {
    assert.match((await read()).resumeReview.unavailable, /reviewed Hermes recovery upgrade/);
    assert.equal((await f.request(f.input)).status, 409, "Owner.8 cannot authorize a checkpoint-linked answer");
    f.board.triageOwner.recoveryCapability = async () => ({ ...await recovery(), answers: true, checkpointAnswers: true });
  }
  if (ambiguous) {
    f.store.appendEvent({ ...questionEvent, id: "event_" + "e".repeat(64) });
    assert.equal((await read()).resumeReview, undefined);
    assert.equal((await f.request(f.input)).status, 409);
    assert.equal(f.calls.length, 0);
    return;
  }
  if (expires) {
    f.store.appendEvent({ schemaVersion: 1, id: `event_${hash(JSON.stringify([actionId, "evaluation"]))}`,
      occurredAt: new Date(Date.now() - 600_000).toISOString(), kind: "action.evaluation",
      subject: { kind: "action", id: actionId }, details: { type: "action_lifecycle", requestId: replyId, actionId,
        transition: { stage: "evaluation", value: { mode: "approval", scopeDigest,
          approval: { schemaVersion: 1, id: "approval_fixture_answer", actionId },
          expiresAt: new Date(Date.now() - 300_000).toISOString(), sessionId: f.worker.sessionId } } } });
    const previousApproval = new ApprovalService({ store: f.store, loadGrants: async () => f.currentGrants(),
      runtime: {}, taskDelegation: { localVisibility: ({ requestId }) => requestId === replyId } });
    assert.equal((await previousApproval.inspect(replyId)).state, "expired");
    const outcome = f.store.eventsFor(actionId).find(({ kind }) => kind === "action.decision");
    assert.equal(outcome.details.transition.value.kind, "expired");
  }
  const priorLifecycle = f.store.eventsFor(actionId);
  assert.deepEqual((await read()).resumeReview, { role: f.worker.assignee, runId: "2", reason });
  assert.equal((await f.request({ ...f.input, blockingAnswer: { questionId, text: "Replace the pending reply." } })).status, 409);
  assert.equal((await f.request({ ...f.input, runId: "3" })).status, 409);
  f.board.observed.blockedQuestion = { ...blockedQuestion, claim: "0".repeat(64) };
  assert.equal((await f.request(f.input)).status, 409);
  f.board.observed.blockedQuestion = blockedQuestion;
  const { status, body } = await f.request(f.input);
  assert.equal(status, 200, JSON.stringify(body));
  const id = body.resumeRequestId;
  assert.equal(f.calls.length, 0);
  assert.equal((await f.request(f.input)).body.resumeRequestId, id);
  const review = await f.approvals.inspect(id);
  assert.equal(review.state, "attention");
  assert.equal(review.action.kind, "task.resume");
  assert.ok(review.resumeReview.guidance.includes(question));
  assert.ok(review.resumeReview.guidance.includes(answer));
  f.board.triageOwner.releaseAdmitted = async (admission) => {
    f.calls.push(admission);
    const database = new DatabaseSync(f.boardPath);
    try { recordResumeReceipt(database, admission, card, questionId, replyId, answer); }
    finally { database.close(); }
    f.board.observed = { taskId: card, status: "todo", runId: "2", workerSettled: false, release: false };
    return { uncertain: "The test discarded the owner's response after commit." };
  };
  const decision = { requestId: id, approvalId: review.approval.id, decision: "approve" };
  assert.equal((await f.approvals.decide(decision)).state, "resolved");
  const restartedStore = new OperationalStore(f.database);
  const restarted = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers);
  try {
    const activity = new ApprovalService({ store: restartedStore, loadGrants: async () => f.currentGrants(),
      runtime: {}, taskDelegation: restarted });
    assert.equal((await activity.inspect(id)).state, "resolved");
    await assert.rejects(() => activity.decide(decision), { code: "already_decided" });
  } finally { restarted.close(); restartedStore.close(); }
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].scope.guidance.includes(`phase progress, replyId ${replyId}`));
  const { boardPath: _path, ...heldScope } = f.held.triage;
  assert.deepEqual({ ...f.calls[0].scope, guidance: undefined }, {
    ...heldScope, board: f.boardPath, reason, card, prior: 2,
    receiver: f.worker.assignee, checkout: f.worker.path, checkoutIdentity: "a".repeat(16) + ":" + "b".repeat(32),
    priorClaim: claim, questionId, replyId, answer, ...(checkpointLinked && { checkpoint }), guidance: undefined,
  });
  assert.equal(f.store.workerWorktrees.reportingOwner(f.worker.requestId), owner);
  const grant = { principalId: `principal_managed_${owner}`, tokenDigest: hash(f.tokenFor(f.profile.name)),
    taskIds: [f.worker.taskId], sessions: [f.worker.sessionId], actionKinds: [] };
  const successorNativeClaim = "fixture successor claim";
  const next = new DatabaseSync(f.boardPath);
  try {
    const publishSuccessor = setContinuationRuns(next, f, card, priorNativeClaim, successorNativeClaim);
    assert.equal(f.runtime.questions.mayAcknowledge(grant, f.worker.sessionId, replyId), true);
    assert.equal(f.runtime.questions.mayAcknowledge({ ...grant, principalId: "principal_foreign_fixture" }, f.worker.sessionId, replyId), false);
    const mcp = createPraxisMcpServer({ store: f.store, managedReporting: true, grants: f.currentGrants(), managedQuestions: f.runtime.questions });
    mcp.listen(0, "127.0.0.1");
    await once(mcp, "listening");
    const client = new Client({ name: "exact-continuation-ack", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcp.address().port}/mcp`),
        { requestInit: { headers: { authorization: `Bearer ${f.tokenFor(f.profile.name)}` } } }));
      const params = { sessionId: f.worker.sessionId, phase: "progress", replyId, message: "I read the answer.",
        occurredAt: new Date().toISOString(), submissionId: "event_ack_continuation_fixture" };
      const send = () => client.callTool({ name: "report_worker", arguments: params });
      assert.equal(f.runtime.questions.delivery(questionId), "queued");
      const { event, write } = (await send()).structuredContent;
      assert.equal(write, "inserted");
      assert.equal(event.details.acknowledgesReply, replyId);
      assert.equal(event.details.acknowledgementScope.run, 3);
      assert.equal(event.details.acknowledgementScope.claim, hash(successorNativeClaim));
      assert.equal(f.runtime.questions.delivery(questionId), "worker_acknowledged");
      assert.equal((await send()).structuredContent.event.id, event.id);
      next.prepare("UPDATE task_runs SET status='failed', outcome='failed', ended_at=2 WHERE id=3").run();
      next.prepare("INSERT INTO task_runs VALUES (?,?,?, ?,?,?)").run(4, card, "running", null, null, successorNativeClaim);
      next.prepare("UPDATE tasks SET current_run_id=4 WHERE id=?").run(card);
      publishSuccessor(4);
      assert.equal((await send()).isError, true, "A later claim cannot acknowledge the first successor's answer");
      assert.equal(f.store.getEvent(event.id).details.acknowledgementScope.run, 3);
    } finally {
      await client.close();
      mcp.closeAllConnections();
      await new Promise(resolve => mcp.close(resolve));
    }
  } finally { next.close(); }
  assert.equal(f.store.workerWorktrees.latestQuestionReply(questionId).requestId, replyId);
  assert.deepEqual(f.store.eventsFor(actionId), priorLifecycle);
  assert.equal(f.board.submissions.length, 1);
  f.board.observed = { taskId: card, status: "blocked", runId: "2", outcome: "failed",
    workerSettled: true, release: false, blockedQuestion, summary: reason };
  if (expires) {
    const original = f.store.workerWorktrees.latestQuestionReply(questionId);
    const newerId = "event_message_" + "c".repeat(64);
    assert.equal(f.store.workerWorktrees.reserveMessage({ ...original, requestId: newerId, boardIdentity: "0".repeat(64) }), true);
    assert.equal(f.store.workerWorktrees.latestQuestionReply(questionId).requestId, newerId);
    assert.equal((await read()).resumeReview, undefined, "A superseding reply with the wrong binding must not revive the older proposal");
  } else {
    f.store.appendEvent({ schemaVersion: 1, id: "event_prior_answer_decided", occurredAt: new Date().toISOString(),
      kind: "action.decision", subject: { kind: "action", id: actionId }, details: { type: "action_lifecycle", requestId: replyId, actionId,
        transition: { stage: "decision", value: { kind: "deny", scopeDigest, approvalId: "approval_fixture_answer" } } } });
    assert.equal((await read()).resumeReview, undefined, "An explicitly denied answer cannot be carried forward");
  }
  assert.equal((await f.request({ ...f.input, submissionId: randomUUID() })).status, 409);
  assert.equal((await f.request({ ...f.input, submissionId: randomUUID(), blockingAnswer: { questionId, text: "Replace the decided reply." } })).status, 409);
  assert.equal(f.calls.length, 1);
}
test("exact resume review opens fresh Activity and repeats the original approved Hermes card only once", async (t) => {
  const f = await heldResumeFixture(t, "transient");
  const start = await f.request(f.input);
  assert.equal(start.status, 200);
  const requestId = start.body.resumeRequestId;
  assert.ok(requestId && requestId !== f.input.requestId);
  assert.equal((await f.request({ ...f.input, submissionId: randomUUID() })).body.resumeRequestId, requestId);
  assert.equal(f.calls.length, 0);
  const review = await f.approvals.inspect(requestId);
  assert.equal(review.state, "attention");
  assert.equal(review.action.kind, "task.resume");
  assert.equal(review.action.target.id, f.worker.taskId);
  assert.deepEqual(review.resumeReview, { role: f.worker.assignee, runId: "2", nativeId: f.worker.native.taskId,
    reason: f.held.summary, blockKind: "transient", guidance: f.input.guidance, jiraIssueId: "12345" });
  const decision = { requestId, approvalId: review.approval.id, decision: "approve" };
  await assert.rejects(() => f.approvals.decide({ ...decision, requestId: f.input.requestId }), { code: "already_decided" });
  assert.equal((await f.approvals.decide(decision)).state, "resolved");
  await assert.rejects(() => f.approvals.decide(decision), { code: "already_decided" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.board.submissions.length, 1);
  assert.deepEqual(f.calls[0].scope, { board: f.boardPath, card: f.worker.native.taskId, prior: 2,
    title: f.held.triage.title, body: f.worker.preparedBrief, receiver: f.worker.assignee, checkout: f.worker.path,
    checkoutIdentity: "a".repeat(16) + ":" + "b".repeat(32), reason: f.held.summary, blockKind: "transient", maxRetries: 1, guidance: f.input.guidance });
});

test("resume refuses wrong, active, changed, denied and expired scope before the owner can mutate", async (t) => {
  const f = await heldResumeFixture(t);
  assert.equal((await f.request({ ...f.input, runId: "4" })).status, 409);
  f.board.observed = { ...f.held, status: "running" };
  assert.equal((await f.request(f.input)).status, 409);
  f.board.observed = { ...f.held, triage: { ...f.held.triage, body: "Changed original scope" } };
  assert.equal((await f.request(f.input)).status, 409);
  f.board.observed = f.held;
  const create = async () => {
    const result = await f.request({ ...f.input, submissionId: randomUUID() });
    assert.equal(result.status, 200);
    const requestId = result.body.resumeRequestId;
    const review = await f.approvals.inspect(requestId);
    assert.equal(review.state, "attention");
    return { requestId, approvalId: review.approval.id, expiresAt: review.expiresAt };
  };
  const denial = await create();
  assert.equal((await f.approvals.decide({ requestId: denial.requestId, approvalId: denial.approvalId, decision: "deny" })).state, "denied");
  const expired = await create();
  const restarted = new ApprovalService({ store: f.store, loadGrants: async () => f.currentGrants(),
    runtime: {}, taskDelegation: f.runtime, now: () => Date.parse(expired.expiresAt) + 1 });
  await assert.rejects(() => restarted.decide({ requestId: expired.requestId, approvalId: expired.approvalId, decision: "approve" }), { code: "expired" });
  const changed = await create();
  f.changeCheckout();
  await assert.rejects(() => f.approvals.decide({ requestId: changed.requestId, approvalId: changed.approvalId, decision: "approve" }), { code: "invalidated" });
  const changedSource = await create();
  await writeFile(join(f.worker.path, "marker.txt"), "A different retained patch\n");
  await assert.rejects(() => f.approvals.decide({ requestId: changedSource.requestId, approvalId: changedSource.approvalId, decision: "approve" }), { code: "invalidated" });
  await writeFile(join(f.worker.path, "out-of-scope.txt"), "An unapproved new path\n");
  const outOfScope = await f.request({ ...f.input, submissionId: randomUUID() });
  assert.equal(outOfScope.status, 409);
  await rm(join(f.worker.path, "out-of-scope.txt"));
  const changedJira = await create();
  await writeFile(f.jiraPath, JSON.stringify({ ...f.jira, links: [{ ...f.jira.links[0], issueId: "77777" }] }));
  await assert.rejects(() => f.approvals.decide({ requestId: changedJira.requestId, approvalId: changedJira.approvalId, decision: "approve" }), { code: "invalidated" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.board.submissions.length, 1);
});

test("restart reads a committed matching native resume receipt without repeating its owner release", async (t) => {
  const f = await heldResumeFixture(t);
  f.board.triageOwner.releaseAdmitted = async (admission) => {
    f.calls.push(admission);
    const database = new DatabaseSync(f.boardPath);
    try {
      database.exec("CREATE TABLE task_events (task_id TEXT,run_id INTEGER,kind TEXT,payload TEXT)");
      database.prepare("INSERT INTO task_events VALUES (?,?,?,?)").run(admission.scope.card, admission.scope.prior,
        "admitted_triage_release", JSON.stringify({ operation: admission.operation, digest: admission.digest, released: "todo" }));
    } finally { database.close(); }
    f.board.observed = { ...f.held, status: "todo" };
    return { uncertain: "Simulated loss of the owner response after commit." };
  };
  const { body: { resumeRequestId } } = await f.request(f.input);
  const review = await f.approvals.inspect(resumeRequestId);
  const restartedStore = new OperationalStore(f.database);
  const runtime = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers);
  try {
    const service = new ApprovalService({ store: restartedStore, loadGrants: async () => f.currentGrants(),
      runtime: {}, taskDelegation: runtime });
    const decision = { requestId: resumeRequestId, approvalId: review.approval.id, decision: "approve" };
    assert.equal((await service.decide(decision)).state, "resolved");
    assert.equal((await service.inspect(resumeRequestId)).state, "resolved");
    await assert.rejects(() => service.decide(decision), { code: "already_decided" });
    assert.equal(f.calls.length, 1);
    assert.equal(f.board.submissions.length, 1);
  } finally { runtime.close(); restartedStore.close(); }
});

test("the approved resume cannot move to another qualified recovery binding", async (t) => {
  const f = await heldResumeFixture(t, "transient");
  const { body: { resumeRequestId } } = await f.request(f.input);
  const review = await f.approvals.inspect(resumeRequestId);
  assert.equal(review.state, "attention");
  f.replaceRecovery();
  await assert.rejects(() => f.approvals.decide({ requestId: resumeRequestId, approvalId: review.approval.id, decision: "approve" }),
    { code: "invalidated" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.board.observed.status, "triage");
});

test("publishing a newer companion preserves a review when its original binding is still qualified", async (t) => {
  const f = await heldResumeFixture(t, "transient");
  const { body: { resumeRequestId } } = await f.request(f.input);
  const review = await f.approvals.inspect(resumeRequestId);
  assert.equal(review.state, "attention");
  const original = await f.board.triageOwner.recoveryCapability();
  f.board.triageOwner.recoveryCapability = async binding => binding === original.binding ? original
    : { ...original, binding: "7".repeat(64), answers: true, checkpointAnswers: true };
  assert.equal((await f.approvals.decide({ requestId: resumeRequestId, approvalId: review.approval.id, decision: "approve" })).state,
    "resolved");
  assert.equal(f.calls.length, 1);
});

test("a lost resume acknowledgement cannot reconcile a replaced physical board", async (t) => {
  const f = await heldResumeFixture(t);
  f.board.triageOwner.releaseAdmitted = async (admission) => {
    f.calls.push(admission);
    const database = new DatabaseSync(f.boardPath);
    try {
      database.exec("CREATE TABLE task_events (task_id TEXT,run_id INTEGER,kind TEXT,payload TEXT)");
      database.prepare("INSERT INTO task_events VALUES (?,?,?,?)").run(admission.scope.card, admission.scope.prior,
        "admitted_triage_release", JSON.stringify({ operation: admission.operation, digest: admission.digest, released: "todo" }));
    } finally { database.close(); }
    const original = f.boardPath + ".original";
    await rename(f.boardPath, original);
    await copyFile(original, f.boardPath);
    return { uncertain: "The original native owner acknowledgement was lost." };
  };
  const { body: { resumeRequestId } } = await f.request(f.input);
  const review = await f.approvals.inspect(resumeRequestId);
  const decision = { requestId: resumeRequestId, approvalId: review.approval.id, decision: "approve" };
  assert.equal((await f.approvals.decide(decision)).state, "uncertain");
  assert.equal((await f.approvals.inspect(resumeRequestId)).state, "uncertain");
  assert.equal(f.store.managerResumes.request(resumeRequestId).phase, "admitted");
  assert.equal(f.calls.length, 1);
});

test("the final resume admission refuses a retained edit made after the approval claim", async (t) => {
  const f = await heldResumeFixture(t, "transient");
  const { body: { resumeRequestId } } = await f.request(f.input);
  const review = await f.approvals.inspect(resumeRequestId);
  assert.equal(review.state, "attention");
  const owner = f.board.triageOwner;
  f.board.observed = f.held;
  let edited = false;
  Object.defineProperty(f.board, "triageOwner", { get() {
    if (!edited && f.store.managerResumes.request(resumeRequestId)?.phase === "admitted") {
      writeFileSync(join(f.worker.path, "marker.txt"), "Edited after Activity claimed approval\n");
      edited = true;
    }
    return owner;
  } });
  const after = await f.approvals.decide({ requestId: resumeRequestId, approvalId: review.approval.id, decision: "approve" });
  assert.equal(edited, true);
  assert.equal(after.state, "invalidated");
  assert.equal(f.calls.length, 0);
  assert.equal(f.board.observed.status, "triage");
  assert.equal(await readFile(join(f.worker.path, "marker.txt"), "utf8"), "Edited after Activity claimed approval\n");
});

async function interruptedBase(t, failures) {
  const { workerBaseProbe } = await import("./worker-base.fixture.mjs");
  const probe = await workerBaseProbe(failures);
  const f = await fixture(t, { routes: probe.routes });
  const workspaceId = f.workspaceId;
  assert.equal((await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name })).status, 200);
  assert.equal((await f.request({ kind: "select_collaboration", workspaceId, enabled: true, capacity: 2 })).status, 200);
  return { f, probe };
}

for (const plan of [false, true]) test("bounded Git base checks distinguish an unavailable " + (plan ? "plan" : "assignment") + " from a missing ref", async t => {
  const { f, probe } = await interruptedBase(t, [1, 2]);
  const input = plan ? collaborationPlan(f) : f.payload;
  const failed = await f.request(input);
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, "git_check_unavailable");
  assert.match(failed.body.error, /Git.*interrupted.*no.*(review|plan).*refresh/i);
  assert.doesNotMatch(JSON.stringify(failed.body), /private|diagnostic|command|SIGTERM/);
  assert.deepEqual(probe.timeouts, [10000, 10000]);
  const missing = await f.request({ ...input, base: "refs/heads/not-present" });
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, /local Git ref/i);
  assert.equal(probe.timeouts.length, 3, "missing refs get only one read");
  const current = (await f.request({ kind: "list", workspaceId: f.workspaceId })).body;
  assert.deepEqual(current.requests, []);
  assert.deepEqual(current.collaborations, []);
  assert.equal(f.board.submissions.length, 0);
});

for (const fail of [1, 2]) test("bounded Git base checks recover one interruption on read " + fail + " without repeating creation", async t => {
  const { f, probe } = await interruptedBase(t, [fail]);
  const { status, body } = await f.request(f.payload);
  assert.equal(status, 200);
  assert.ok(body.created.requestId);
  assert.deepEqual(probe.timeouts, [10000, 10000, 10000]);
  const list = (await f.request({ kind: "list", workspaceId: f.workspaceId })).body;
  assert.equal(list.requests.length, 1);
  assert.equal(list.requests[0].requestId, body.created.requestId);
  assert.equal(f.board.submissions.length, 0);
});

test("bounded Git base checks refuse a workspace switch before recovery", async t => {
  const { f, probe } = await interruptedBase(t, [1]);
  probe.onFailure = async () => { await f.addWorkspace("Replacement"); };
  const failed = await f.request(f.payload);
  assert.equal(failed.status, 409);
  assert.equal(failed.body.created, undefined);
  assert.deepEqual(probe.timeouts, [10000]);
  assert.equal(f.board.submissions.length, 0);
});

function collaborationPlan(f) {
  const { workspaceId, repositoryId, checkoutId, base } = f.payload;
  return {
    kind: "create_collaboration", workspaceId, submissionId: randomUUID(), repositoryId, checkoutId, base,
    objective: "Deliver both fixture markers", acceptance: ["The left and right markers appear together."],
    coordinator: "Integration owner",
    workers: [
      { name: "Left", objective: "Write the left marker", ownedPaths: ["left/marker.txt"] },
      { name: "Right", objective: "Write the right marker", ownedPaths: ["right/marker.txt"] },
    ],
  };
}

test("invalid delegation scope explains the field without persisting or consuming the submission", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.repository, "valid-directory"));
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name })).status, 200);
  assert.equal((await f.request({ kind: "select_collaboration", workspaceId: f.workspaceId, enabled: true, capacity: 2 })).status, 200);
  const plan = collaborationPlan(f);
  const cases = [
    ["create ownedPaths", { ...f.payload, ownedPaths: ["valid-directory/"] }, [/ownedPaths/i, /trailing|ending/i, /slash|\//i]],
    ["create base", { ...f.payload, submissionId: randomUUID(), base: "trunk" }, [/base/i, /refs\/heads/i]],
    ["create objective", { ...f.payload, submissionId: randomUUID(), objective: "private-fixture-" + "x".repeat(451) }, [/objective/i, /450/i]],
    ["create workspace", { ...f.payload, submissionId: randomUUID(), workspaceId: undefined }, [/workspace/i]],
    ["no paths", { ...f.payload, submissionId: randomUUID(), ownedPaths: [] }, [/ownedPaths/i, /24/]],
    ["repeated path", { ...f.payload, submissionId: randomUUID(), ownedPaths: ["same", "same"] }, [/distinct/i, /ownedPaths/i]],
    ["reserved path", { ...f.payload, submissionId: randomUUID(), ownedPaths: ["private-fixture/.git/config"] }, [/ownedPaths/i, /\.git/]],
    ["unknown field", { ...f.payload, submissionId: randomUUID(), "private-fixture": "unknown" }, [/unsupported/i]],
    ["collaboration ownedPaths", { ...plan, workers: [{ ...plan.workers[0], ownedPaths: ["valid-directory/"] }, plan.workers[1]] }, [/ownedPaths/i, /trailing|ending/i, /slash|\//i]],
    ["collaboration base", { ...plan, submissionId: randomUUID(), base: "trunk" }, [/base/i, /refs\/heads/i]],
    ["collaboration second worker", { ...plan, workers: [plan.workers[0], { ...plan.workers[1], ownedPaths: [] }] },
      [/worker 2/i, /ownedPaths/i, /6/]],
    ["collaboration objective", { ...plan, submissionId: randomUUID(), objective: "private-fixture-" + "x".repeat(451) }, [/objective/i, /450/i]],
    ["collaboration workspace", { ...plan, submissionId: randomUUID(), workspaceId: undefined }, [/workspace/i]],
  ];
  const db = new DatabaseSync(f.database);
  const counts = () => Object.fromEntries(["operational_records", "manager_delegation", "manager_collaboration", "worker_worktree"]
    .map(table => [table, db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count]));
  try {
    const before = counts();
    const worktrees = (await f.git("worktree", "list", "--porcelain")).stdout;
    const responses = [];
    for (const [name, input, patterns] of cases) {
      const response = await f.request(input);
      responses.push({ name, patterns, response });
      assert.equal(response.status, 400, name);
      assert.deepEqual(counts(), before, `${name} must not persist a task, approval, plan, or checkout`);
      assert.deepEqual(await f.approvals.list(), []);
      assert.equal(f.board.submissions.length, 0);
      assert.equal((await f.git("worktree", "list", "--porcelain")).stdout, worktrees);
    }
    const corrected = { ...cases[0][1], ownedPaths: ["valid-directory"] };
    const first = await f.request(corrected);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const replay = await f.request(corrected);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.created, first.body.created);
    assert.equal((await f.approvals.list()).length, 1);
    assert.equal((await f.approvals.inspect(first.body.created.requestId)).state, "attention");
    assert.equal(f.store.eventsOfKind("action.requested").length, 1);
    assert.equal(f.board.submissions.length, 0);

    for (const { name, patterns, response } of responses) {
      await t.test(name, () => {
        assert.doesNotMatch(response.body.error, /private-fixture/i);
        for (const pattern of patterns) assert.match(response.body.error, pattern);
      });
    }
  } finally { db.close(); }
});

test("ordinary delegation identifies bounded invalid items without side effects", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  for (const length of [421, 424]) {
    const response = await f.request({ ...f.payload, acceptance: ["valid", "private-fixture-" + "x".repeat(length - 16)] });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /acceptance (?:item|criterion) 2\b/i);
    assert.match(response.body.error, /420/);
    assert.doesNotMatch(response.body.error, /private-fixture/);
    assert.deepEqual(await f.approvals.list(), []);
    assert.equal(f.store.eventsOfKind("action.requested").length, 0);
    assert.equal(f.board.submissions.length, 0);
    assert.equal(f.store.workerWorktrees.findRequest("event_" + hash(JSON.stringify([f.workspaceId, f.payload.submissionId]))), undefined);
  }
  const nested = await f.request({ ...f.payload, workflow: { findingKey: "private-fixture", revision: 1, skillDigest: "a".repeat(64) } });
  assert.equal(nested.status, 400);
  assert.match(nested.body.error, /workflow.*findingKey/i);
  assert.doesNotMatch(nested.body.error, /private-fixture/);
  assert.deepEqual(await f.approvals.list(), []);
  const corrected = await f.request({ ...f.payload, acceptance: ["x".repeat(420)] });
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
  assert.equal((await f.approvals.list()).length, 1);
  assert.equal(f.board.submissions.length, 0);
});

test("Manager collaboration defaults off and admits only explicitly scoped plans", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name })).status, 200);
  const { workspaceId } = f;
  const plan = collaborationPlan(f);
  const preferences = { kind: "select_collaboration", workspaceId, enabled: true, capacity: 2 };
  const list = { kind: "list", workspaceId };
  const disabled = await f.request(plan);
  assert.equal(disabled.status, 409, JSON.stringify(disabled.body));
  assert.equal(disabled.body.code, "collaboration_disabled");
  assert.deepEqual((await f.request(list)).body.collaboration, { enabled: false, capacity: 2 });
  assert.equal((await f.request(preferences)).status, 200);
  const overlapping = await f.request({
    ...plan, submissionId: randomUUID(),
    workers: [plan.workers[0], { ...plan.workers[1], ownedPaths: ["LEFT"] }],
  });
  assert.equal(overlapping.status, 409, JSON.stringify(overlapping.body));
  const created = await f.request(plan);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const [saved] = created.body.collaborations;
  assert.equal(saved.coordinator.name, "Integration owner");
  assert.deepEqual(saved.workers.map(({ name, ownedPaths }) => ({ name, ownedPaths })),
    plan.workers.map(({ name, ownedPaths }) => ({ name, ownedPaths })));
  assert.deepEqual((await f.request(plan)).body.collaborations, created.body.collaborations);
  assert.equal(f.store.eventsOfKind("action.requested").length, 0, "planning alone must not grant dispatch authority");
  assert.equal(f.board.submissions.length, 0);
});

async function selectCollaboration(f, capacity = 2) {
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  await f.request({ kind: "select_collaboration", workspaceId: f.workspaceId, enabled: true, capacity });
  const { body: { collaborations: [plan] } } = await f.request(collaborationPlan(f));
  return plan;
}

function requestRole(f, plan, role = plan.workers[0]) {
  return f.request({ kind: "request_collaboration_attempt", workspaceId: f.workspaceId, planId: plan.id,
    roleId: role.id, submissionId: randomUUID() });
}

async function approveFixtureRequest(f, requestId) {
  const review = await f.approvals.inspect(requestId);
  return f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
}

test("headless accounting retains a missing measurement through partial observations and delay", async t => {
  const f = await fixture(t);
  const { workspaceId, board, store, runtime } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const { record } = store.workerWorktrees.findRequest(requestId);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const reads = [];
  board.workerUsage = (_scope, run) => { reads.push(run.runId); };
  // Present one interval at a time to model a sparse scan. No real timer or native database.
  const scan = i => {
    const runId = String(i);
    board.observed = { board: "fixture", taskId: record.native.taskId, runId, status: "archived",
      workerSettled: true, release: true, attempts: [{ runId, startedAt: new Date(i * 5000).toISOString(),
        endedAt: new Date(i * 5000 + 3000).toISOString() }] };
    return runtime.collectCompletionActuals();
  };
  for (let i = 1; i <= 1025; ++i) await scan(i);
  assert.equal(reads.length, 1025);
  await scan(1);
  assert.equal(reads.length, 1025, "a large history cannot end a delay early");
  now += 60_000;
  await scan(1);
  assert.equal(reads.length, 1026);
  assert.equal(reads.at(-1), "1");
});

test("a partial scan after expiry preserves the retry order of missing measurements", async t => {
  const f = await fixture(t);
  const { workspaceId, board, store, runtime } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const { record } = store.workerWorktrees.findRequest(requestId);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const reads = [];
  board.workerUsage = (_scope, run) => { reads.push(run.runId); };
  const scan = async (...ids) => {
    board.observed = { board: "fixture", taskId: record.native.taskId, runId: String(ids.at(-1)), status: "archived",
      workerSettled: true, release: true, attempts: ids.map(i => ({ runId: String(i),
        startedAt: new Date(i * 5000).toISOString(), endedAt: new Date(i * 5000 + 3000).toISOString() })) };
    await runtime.collectCompletionActuals();
    now += 5000;
  };
  await scan(1);
  await scan(2);
  now += 60_000;
  await scan(3);
  await scan(1, 2, 3);
  assert.deepEqual(reads, ["1", "2", "3", "1"], "a brief omission cannot make the most recent miss look new");
  await scan(1, 2, 3);
  assert.equal(reads.at(-1), "2");
});

test("headless accounting yields within a long retry history and defers missing counters", async t => {
  const f = await fixture(t);
  const { workspaceId, board, store, runtime } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const { record } = store.workerWorktrees.findRequest(requestId);
  const time = i => new Date(i * 1000).toISOString();
  const attempts = Array.from({ length: 24 }, (_, i) => ({
    runId: String(i + 1), startedAt: time(i * 10), endedAt: time(i * 10 + 5),
  }));
  board.observed = { board: "fixture", taskId: record.native.taskId, runId: "24", status: "archived",
    workerSettled: true, release: true, attempts };
  const reads = [];
  board.workerUsage = (_scope, run) => { reads.push(run.runId); };
  const history = () => store.completionActuals.history(record.taskId);
  const turn = new Promise(resolve => setImmediate(() => resolve(history().length)));
  await runtime.collectCompletionActuals();
  assert.ok(await turn <= 8, "give pending host requests a turn within eight attempts");
  assert.equal(history().length, attempts.length);
  assert.equal(reads.length, 1, "at most one extra native read per card in one pass");
  await runtime.collectCompletionActuals();
  assert.equal(new Set(reads).size, 2, "try a different receipt while the first is unavailable");
  assert.equal(reads.length, 2);
  for (let i = 2; i < attempts.length; i++) await runtime.collectCompletionActuals();
  assert.equal(new Set(reads).size, attempts.length, "an older attempt must not starve");
  await runtime.collectCompletionActuals();
  assert.equal(reads.length, attempts.length, "do not immediately retry unavailable counters");
  assert.ok(history().every(row => !row.usage));
});

test("headless accounting meters closed worker attempts once and Overview displays only this run", async t => {
  const f = await fixture(t);
  const { workspaceId, board, store, runtime } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const { record } = store.workerWorktrees.findRequest(requestId);
  const ticket = { board: "fixture", cardId: record.native.taskId };
  const base = Math.floor(Date.now() / 1000) - 300;
  const time = seconds => new Date((base + seconds) * 1000).toISOString();
  const first = { runId: "78", startedAt: time(100), endedAt: time(110) };
  const retry = { runId: "79", startedAt: time(130), endedAt: time(150) };
  board.observed = { board: ticket.board, taskId: ticket.cardId, runId: "79", status: "blocked", outcome: "failed",
    workerSettled: false, release: false, attempts: [first, retry] };
  const reads = [];
  board.workerUsage = (scope, run) => {
    assert.equal(scope.path, record.path);
    assert.equal(scope.assignee, f.profile.name);
    reads.push(run.runId);
    return { inputTokens: run.runId === "78" ? 11 : 29, outputTokens: 0 };
  };
  const history = () => store.completionActuals.history(ticket);
  await runtime.collectCompletionActuals();
  assert.equal(history().length, 2);
  assert.deepEqual(reads, []);
  board.observed.workerSettled = true;
  const matches = f.workers.matches;
  f.workers.matches = () => false;
  await runtime.collectCompletionActuals();
  assert.deepEqual(reads, []);
  f.workers.matches = matches;
  await runtime.collectCompletionActuals();
  assert.deepEqual(reads, ["79"], "the newest completed retry is checked first");
  await runtime.collectCompletionActuals();
  const [a, b] = history().map(item => item.usage);
  assert.deepEqual([a?.inputTokens, b?.inputTokens], [11, 29]);
  assert.notEqual(a.id, b.id);
  for (const usage of [a, b]) {
    assert.equal(usage.sessionId, record.sessionId);
    assert.equal(usage.cost, undefined);
    assert.equal(usage.outputTokens, 0);
    assert.equal(store.eventsFor(usage.id).length, 1);
  }
  const restart = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, board, f.workers);
  try {
    await restart.collectCompletionActuals();
    assert.deepEqual(reads, ["79", "78"]);
    const view = new OverviewService({ store, runtime: {}, loadGrants: f.currentGrants,
      loadWorktrees: () => restart.list(), loadActivity: () => f.approvals.list(), controls: {} });
    const pane = async () => (await view.list(1, "attention")).panes[0].runtime;
    assert.deepEqual((await pane()).usage, b);
    board.observed.runId = "80";
    assert.equal((await pane()).usage.metering, "unknown");
    assert.equal(store.eventsFor(b.id).length, 1);
    const { projectCompletionActuals, projectReports } = await import('../../packages/shell/dist/report-projection.js');
    assert.deepEqual(projectCompletionActuals(store, ticket).actual.inputTokens, { observed: 40, covered: 2, attempts: 2 });
    const report = projectReports(store, { collectionEnabled: true, retentionDays: 7 }, 7, new Date());
    assert.equal(report.buckets.reduce((n, d) => n + (d.metrics.tokens ?? 0), 0), 40);
    assert.ok(report.buckets.every(d => d.metrics.costUsd == null));
    const cleared = projectReports(store, { collectionEnabled: true, retentionDays: 7, clearedBefore: retry.endedAt }, 7, new Date());
    assert.ok(cleared.buckets.every(d => d.metrics.tokens === null));
    const stored = store.workerWorktrees.findRequest(requestId);
    assert.ok(store.workerWorktrees.advance(stored, { retention: "removed", dispatch: "settled",
      native: { ...stored.record.native, runId: "79", status: "archived", outcome: "completed" } }));
    board.observed = undefined;
    assert.deepEqual((await restart.list()).find(row => row.sessionId === record.sessionId)?.usage, b,
      "the exact verified measurement survives normal checkout cleanup");
  } finally { restart.close(); }
});

test("Overview preference rechecks a reviewed block without mutating native work or active approval", async t => {
  const f = await fixture(t);
  const { workspaceId, board } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  board.observed = { taskId: "t_abcdef01", runId: "78", status: "blocked", outcome: "failed",
    workerSettled: true, release: false, summary: "Stopped with a prior failure." };
  const view = new OverviewService({ store: f.store, runtime: {}, loadGrants: f.currentGrants,
    loadWorktrees: () => f.runtime.list(), loadActivity: () => f.approvals.list(), controls: {},
    preferenceActivity: recordedAttemptActivity,
    observeAttempt: (...args) => f.runtime.observeAttempt(...args) });
  const attention = () => view.list(1, "attention");
  assert.equal((await attention()).panes[0].preference, undefined);
  const lifecycle = f.store.workerWorktrees;
  const stored = lifecycle.findRequest(requestId);
  assert.ok(lifecycle.releaseReviewedReporting(stored, f.profile.identity, "78", "a".repeat(64)));
  const [pane] = (await attention()).panes;
  assert.equal(pane.preference?.requestId, requestId);
  const change = { ...pane.preference, dismissed: true };
  const before = lifecycle.findRequest(requestId);
  board.observed.activeRunId = "79";
  assert.equal(await view.changeAttempt(change), false);
  delete board.observed.activeRunId;
  assert.equal(await view.changeAttempt(change), true);
  assert.deepEqual(lifecycle.findRequest(requestId), before);
  assert.equal(board.submissions.length, 1);
  assert.equal((await view.list(1, "history")).panes[0].preference.dismissed, true);
  board.observed = { ...board.observed, status: "running", activeRunId: "79", workerSettled: false };
  assert.equal((await view.list(1, "active")).panes[0].preference, undefined);
});

test("profile switching waits only for the approved checkout being prepared in this workspace", async t => {
  const f = await fixture(t);
  const select = profile => f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile });
  assert.equal((await select(f.profile.name)).status, 200);
  const { body: { created: { requestId } } } = await f.request(f.payload);
  const waiting = Promise.withResolvers(), proceed = Promise.withResolvers();
  f.board.supportsPreparedWorktrees = async () => {
    const record = f.store.workerWorktrees.findRequest(requestId)?.record;
    if (record?.dispatch === "unsubmitted") {
      waiting.resolve();
      await proceed.promise;
    }
    return true;
  };
  const approval = approveFixtureRequest(f, requestId);
  let blocked, clear, same;
  try {
    await Promise.race([waiting.promise, approval.then(() => { throw Error("No in-flight approval"); })]);
    assert.equal(f.runtime.changingActiveProfile("workspace_unrelated", f.second.identity), false);
    same = await select(f.profile.name);
    blocked = await select(f.second.name);
    clear = await select(null);
  } finally { proceed.resolve(); }
  const result = await approval;
  assert.equal(same.status, 200);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "profile_in_use");
  assert.match(blocked.body.error, /prepar.*retry.*dispatch/i);
  assert.equal(clear.status, 409);
  assert.equal(result.state, "resolved");
  assert.equal(f.board.submissions.length, 1);
  assert.equal(f.runtime.changingActiveProfile(f.workspaceId, f.second.identity), false);
  assert.equal((await select(f.second.name)).status, 200);
  assert.equal(f.store.managerDelegations.profile(f.workspaceId).name, f.second.name);
});

test("blocked run guidance withholds short private paths even next to punctuation", async () => {
  const { settledBlock } = await import("../../packages/mcp/dist/workspace-workers.js");
  for (const summary of ["Review /vault", "Blocked (/vault)", "Look in ~/private", "source=/folder/file",
    "Read ../archive", "Location: \\private", "Review src/private", "Monitor https://private.test"]) {
    assert.deepEqual(settledBlock({ taskId: "t_11223344", runId: "81", status: "blocked", summary,
      workerSettled: true }), { reasonWithheld: true });
  }
});

test("blocked run guidance distinguishes hidden reports without asserting a live exit or a retained checkout", async () => {
  const { settledBlock, attemptDetail } = await import("../../packages/mcp/dist/workspace-workers.js");
  const live = { taskId: "t_11223344", runId: "81", status: "blocked", summary: "authorization: restricted-local-fixture",
    workerSettled: true, release: false, attempts: [{ runId: "81", endedAt: "2026-12-02T09:00:00Z" }] };
  const block = settledBlock(live);
  assert.deepEqual(block, { reasonWithheld: true, endedAt: "2026-12-02T09:00:00Z" });
  assert.equal(settledBlock({ ...live, workerSettled: false }), undefined);
  assert.equal(settledBlock({ ...live, runId: undefined }), undefined);
  assert.deepEqual(settledBlock({ ...live, summary: "  " }), { endedAt: block.endedAt });
  const native = { runId: live.runId, status: live.status, blocked: block };
  const record = { dispatch: "queued", staged: { rootAnchor: "private" }, retention: "active", native };
  const detail = attemptDetail(record);
  assert.match(detail, /run 81 blocked.*exit confirmed.*withheld.*review.*retained.*before/i);
  assert.doesNotMatch(detail, /authorization|restricted-local-fixture|private|success/i);
  assert.match(detail, /check whether.*matches this run.*review any retained changes/i);
  assert.doesNotMatch(detail, /the retained checkout/i);
  assert.match(attemptDetail({ ...record, native: { ...native, blocked: {} } }), /no report|no safe report/i);
  assert.doesNotMatch(attemptDetail({ ...record, retention: "removed" }), /retained/i);
  assert.doesNotMatch(attemptDetail({ ...record, retention: "removing" }), /retained/i);
  const stale = attemptDetail({ ...record, retention: "unverified" });
  assert.match(stale, /unavailable.*refresh.*last confirmed/i);
  assert.doesNotMatch(stale, /review.*retained/i);
  const active = attemptDetail({ ...record, native: { runId: "82", status: live.status } });
  assert.match(active, /run 82.*unconfirmed.*refresh/i);
  assert.doesNotMatch(active, /withheld|81|retained/i);
});

test("settled blocked attempt evidence is consistent across Manager Activity and Overview", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, created.requestId)).state, "resolved");
  const worker = f.store.workerWorktrees.findRequest(created.requestId).record;
  const cause = "Fixture checkout requires reviewed guidance.";
  f.board.observations = new Map();
  const capture = async (runId, summary) => {
    f.board.observations.set(worker.id, { taskId: worker.native.taskId, status: "blocked", runId,
      outcome: "failed", release: false, workerSettled: true, ...(summary && { summary }) });
    await f.runtime.list();
    const response = await f.request({ kind: "list", workspaceId: f.workspaceId });
    assert.equal(response.status, 200);
    const item = response.body.requests.find(({ requestId }) => requestId === created.requestId);
    const review = await f.approvals.inspect(created.requestId);
    const overview = new OverviewService({ store: f.store, runtime: {}, loadGrants: f.currentGrants,
      loadWorktrees: () => f.runtime.list(), controls: {} });
    const pane = (await overview.list()).panes.find(({ session }) => session.id === created.sessionId);
    assert.ok(item);
    assert.ok(pane);
    return { item, review, output: pane.runtime.snapshot.output };
  };
  const first = await capture("41", cause + "\n" + "Additional fixture context. ".repeat(90));
  const second = await capture("42");
  const hidden = await capture("43", "Review the checkout at C:\\Users\\private-fixture\\repo");
  assert.doesNotMatch(JSON.stringify(hidden), /private-fixture/);
  assert.equal(f.store.workerWorktrees.findRequest(created.requestId).record.native.blocked.reasonWithheld, true);
  for (const [label, captured, runId, expected] of [
    ["withheld cause", hidden, "43", /withheld.*review.*retained/i],
    ["observed cause", first, "41", /Fixture checkout requires reviewed guidance\./],
    ["missing cause", second, "42", /(?:unknown|unavailable|not (?:available|known|provided))/i],
  ]) {
    const detail = captured.item.attemptDetail;
    const output = captured.output.text ?? captured.output.reason;
    await t.test(`${label}: Manager request has safe actionable exact-run detail`, () => {
      assert.equal(typeof detail, "string");
      assert.match(detail, expected);
      assert.match(detail, new RegExp(`\\b${runId}\\b`));
      assert.match(detail, /(?:request|review|inspect|open|check)/i);
      assert.ok(detail.length <= 500);
      assert.doesNotMatch(detail, /[\r\n]/);
      if (runId === "42") assert.doesNotMatch(detail, /Fixture checkout requires reviewed guidance|\b41\b/);
    });
    await t.test(`${label}: Activity exposes the same attempt detail`, () => {
      assert.equal(typeof captured.review.scope?.attemptDetail, "string");
      assert.equal(captured.review.scope.attemptDetail, detail);
    });
    await t.test(`${label}: Overview exposes the same attempt detail`, () => {
      assert.equal(typeof output, "string");
      assert.match(output, expected);
      assert.equal(output, detail);
      if (runId === "42") assert.doesNotMatch(output, /Fixture checkout requires reviewed guidance|\b41\b/);
    });
  }
});

test("a confirmed block survives restart and disconnection without accepting secrets or another run", async t => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  await approveFixtureRequest(f, requestId);
  const read = async () => (await f.runtime.list())[0].snapshot;
  const observed = { taskId: "t_abcdef01", runId: "55", status: "blocked", outcome: "failed", workerSettled: true, release: false,
    attempts: [{ runId: "54", endedAt: "2026-02-11T12:00:00Z" }, { runId: "55", endedAt: "2026-02-12T12:00:00Z" }],
    summary: "Review the failing fixture." };
  f.board.observed = observed;
  const detail = (await read()).output.text;
  assert.match(detail, /55.*2026-02-12.*failing fixture/);
  assert.doesNotMatch(detail, /2026-02-11/);
  const reopened = new OperationalStore(f.database);
  const runtime = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers);
  try {
    const activity = new ApprovalService({ store: reopened, loadGrants: async () => f.currentGrants(),
      runtime: {}, taskDelegation: runtime });
    assert.equal((await activity.inspect(requestId)).scope.attemptDetail, detail);
    f.board.observed = undefined;
    const unavailable = (await runtime.list())[0].snapshot;
    assert.equal(unavailable.status, "unknown");
    assert.match(unavailable.output.reason, /unavailable.*last confirmed.*55.*failing fixture/i);
  } finally { runtime.close(); reopened.close(); }
  for (const summary of ["Authorization: Bearer private", "C:\\Users\\private\\cache", "https://private.invalid",
    "API_KEY=private", "secret=private", "password: private", "Use /home/private/checkout"]) {
    f.board.observed = { ...observed, runId: "56", summary };
    const next = await read();
    assert.match(next.output.reason, /56.*unknown/i);
    const retained = f.store.workerWorktrees.findRequest(requestId).record.native;
    assert.doesNotMatch(JSON.stringify({ retained, next }), /private|failing fixture|2026-02-12/);
  }
});

test("guided Worker selection preserves a previously selected profile", async (t) => {
  const f = await fixture(t);
  const select = (profile, preserveExisting) => f.request({ kind: "select_profile", workspaceId: f.workspaceId,
    profile, ...(preserveExisting && { preserveExisting }) });
  const stale = await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name,
    preserveExisting: true, expectedIdentity: "f".repeat(64) });
  assert.equal(stale.status, 409, "a different physical profile cannot take the reviewed selection");
  assert.equal((await select(f.profile.name, true)).status, 200);
  assert.equal((await select(f.profile.name, true)).status, 200, "replay recognizes the same qualified selection");
  assert.equal((await select(f.second.name, true)).status, 409);
  const saved = await f.request({ kind: "read_profile", workspaceId: f.workspaceId });
  assert.equal(saved.body.profile.name, f.profile.name);
  assert.equal((await select(f.second.name, false)).status, 200, "ordinary Settings retains explicit profile replacement");
});

test("reporting preflight rejects new individual and collaborative requests without side effects and preserves replay", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const plan = await selectCollaboration(f);
  const original = await f.request(f.payload);
  assert.equal(original.status, 200);
  const rolePayload = { kind: "request_collaboration_attempt", workspaceId: f.workspaceId, planId: plan.id,
    roleId: plan.workers[0].id, submissionId: randomUUID() };
  const role = await f.request(rolePayload);
  assert.equal(role.status, 200);
  assert.equal(f.store.workerWorktrees.reporting(hash(f.tokenFor(f.profile.name))), undefined);
  const valid = f.workers.reporting;
  for (const reporter of [undefined, () => ({ token: "", endpoint: f.mcpUrl }),
    () => ({ token: f.tokenFor(f.profile.name), endpoint: "https://example.invalid/mcp" }),
    () => ({ token: f.operator, endpoint: f.mcpUrl })]) {
    f.workers.reporting = reporter;
    for (const input of [{ ...f.payload, submissionId: randomUUID() }, { ...rolePayload, roleId: plan.workers[1].id, submissionId: randomUUID() }]) {
      const denied = await f.request(input);
      assert.equal(denied.status, 409);
      assert.match(denied.body.error, /reporting credential/i);
    }
    assert.equal((await f.request(f.payload)).body.created.requestId, original.body.created.requestId);
    assert.equal((await f.request(rolePayload)).body.created.requestId, role.body.created.requestId);
  }
  f.workers.reporting = valid;
  await f.configure([{ principalId: "principal_conflicting_fixture", tokenDigest: hash(f.tokenFor(f.profile.name)),
    taskIds: [], actionKinds: [], sessions: [] }]);
  const conflicting = await f.request({ ...f.payload, submissionId: randomUUID() });
  assert.equal(conflicting.status, 409);
  assert.match(conflicting.body.error, /reporting credential/i);
  await f.configure();
  assert.equal((await approveFixtureRequest(f, original.body.created.requestId)).state, "resolved");
  const binding = f.store.workerWorktrees.reporting(hash(f.tokenFor(f.profile.name)));
  for (const input of [{ ...f.payload, submissionId: randomUUID() }, { ...rolePayload, roleId: plan.workers[1].id, submissionId: randomUUID() }]) {
    const denied = await f.request(input);
    assert.equal(denied.status, 409);
    assert.match(denied.body.error, /reserved/i);
  }
  assert.deepEqual(f.store.workerWorktrees.reporting(hash(f.tokenFor(f.profile.name))), binding);
  assert.equal((await f.request(f.payload)).body.created.requestId, original.body.created.requestId);
  assert.equal((await f.request(rolePayload)).body.created.requestId, role.body.created.requestId);
  assert.equal(f.store.eventsOfKind("action.requested").length, 2);
  assert.equal(f.board.submissions.length, 1);
});

test('a static MCP server cannot acknowledge pending publication', async (t) => {
  const f = await fixture(t, { liveReader: false });
  await f.request({ kind: 'select_profile', workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  const result = await approveFixtureRequest(f, created.requestId);
  assert.equal(result.state, 'invalidated');
  assert.match(result.reason, /MCP/);
  assert.equal(f.store.workerWorktrees.reporting(hash(f.tokenFor(f.profile.name))), undefined);
  assert.equal(f.board.submissions.length, 0);
});

test('approval expiry during preparation is visible without dispatch, extending the grant or inspecting private logs', async t => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  const review = await f.approvals.inspect(requestId);
  f.board.supportsPreparedWorktrees = async () => {
    if (f.store.workerWorktrees.findRequest(requestId)?.record.preparation === "ready") {
      t.mock.method(Date, "now", () => Date.parse(review.expiresAt) + 1);
    }
    return true;
  };
  const result = await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  assert.equal(result.state, "invalidated");
  assert.match(result.reason, /approval expired.*before dispatch/i);
  assert.equal(f.board.submissions.length, 0);
  assert.match((await f.runtime.list())[0].snapshot.output.reason, /approval expired.*new approval/i);
});

test('a changed installed credential after live observation invalidates the final claim and releases only its reservation', async (t) => {
  const f = await fixture(t);
  await f.request({ kind: 'select_profile', workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created } } = await f.request(f.payload);
  f.mcp.once('request', () => { f.workers.reporting = () => undefined; });
  const result = await approveFixtureRequest(f, created.requestId);
  assert.equal(result.state, 'invalidated');
  assert.match(result.reason, /reporting credential/);
  assert.equal(f.store.workerWorktrees.reporting(hash(f.tokenFor(f.profile.name))), undefined);
  assert.equal(f.board.submissions.length, 0);
  const pane = (await f.runtime.list())[0].snapshot;
  assert.match(pane.output.reason, /not been submitted.*reporting.*connector/i);
  const card = await f.approvals.inspect(created.requestId);
  assert.equal(card.scope.attemptDetail, pane.output.reason);
  const list = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(list.body.requests.find(r => r.requestId === created.requestId).attemptDetail, pane.output.reason);
  assert.doesNotMatch(pane.output.reason, /127\.0\.0\.1|[A-F0-9]{32}|https?:/i);
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.second.name })).status, 200);
});

test('competing approvals reserve one bearer; restarted managed service observes the original exact pair and card', { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: 'select_profile', workspaceId: f.workspaceId, profile: f.profile.name });
  const attempts = await Promise.all([f.payload, { ...f.payload, submissionId: randomUUID() }].map(async (input) => (await f.request(input)).body.created));
  const decisions = await Promise.all(attempts.map(({ requestId }) => approveFixtureRequest(f, requestId)));
  assert.deepEqual(decisions.map(d => d.state).sort(), ['invalidated', 'resolved']);
  assert.match(decisions.find(d => d.state === 'invalidated').reason, /another qualified worker/);
  const approved = attempts[decisions.findIndex(d => d.state === 'resolved')];
  const other = attempts.find(a => a !== approved);
  const record = f.store.workerWorktrees.findRequest(approved.requestId).record;
  f.board.observed = record.native;
  f.mcp.closeAllConnections();
  await new Promise(resolve => f.mcp.close(resolve));
  const child = spawn(process.execPath, ['packages/mcp/dist/cli.js'], { windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      PRAXIS_MCP_CONFIG_FILE: f.authority, PRAXIS_MANAGED_REPORTING: '1', PRAXIS_MCP_PORT: new URL(f.mcpUrl).port } });
  try {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('MCP failed to start'); })]);
    const restarted = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers);
    const reopenedStore = new OperationalStore(f.database);
    try {
      const activity = new ApprovalService({ store: reopenedStore, loadGrants: async () => JSON.parse(await readFile(f.authority, 'utf8')).grants, runtime: {}, taskDelegation: restarted });
      assert.equal((await activity.inspect(approved.requestId)).state, 'resolved');
      const decision = reopenedStore.eventsOfKind('action.decision').find(({ details }) => details.requestId === approved.requestId);
      await assert.rejects(activity.decide({ requestId: approved.requestId, approvalId: decision.details.transition.value.approvalId,
        decision: 'approve' }), { code: 'already_decided' });
      const request = delegationRequest(f.store, approved.requestId);
      assert.equal((await restarted.execute(request, record.scopeDigest)).sessionId, approved.sessionId);
      assert.equal(f.board.submissions.length, 1);
    } finally { restarted.close(); reopenedStore.close(); }
    const connect = (client, profile) => client.connect(new StreamableHTTPClientTransport(new URL(f.mcpUrl), {
      requestInit: { headers: { authorization: 'Bearer ' + f.tokenFor(profile.name) } } }));
    const client = new Client({ name: 'worker-fixture', version: '1' });
    const outsider = new Client({ name: 'other-fixture', version: '1' });
    try {
      await connect(client, f.profile);
      await assert.rejects(connect(outsider, f.second), /valid Praxis MCP credential is required/);
      const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
      assert.equal((await call('inspect_task', { taskId: approved.taskId })).task.id, approved.taskId);
      assert.equal((await call('inspect_worker', { sessionId: approved.sessionId })).session.taskId, approved.taskId);
      const report = { submissionId: 'event_proof', occurredAt: '2026-07-28T10:30:00Z', phase: 'progress', message: 'Fixture progress.' };
      assert.equal((await call('report_worker', { ...report, sessionId: approved.sessionId })).write, 'inserted');
      assert.equal((await call('inspect_task', { taskId: other.taskId })).code, 'forbidden');
      assert.equal((await call('report_worker', { ...report, sessionId: other.sessionId })).code, 'forbidden');
    } finally { await client.close(); await outsider.close(); }
  } finally { const closed = once(child, 'close'); child.kill(); await closed; }
});

test("pre-submit readiness timeout is a safe refusal only after confirmed cleanup", () => {
  const application = { stage: "pre_assignment", status: "failed", cleanup: "closed",
    detail: "The exact worker application did not become ready in time." };
  const readiness = { status: "failed", application };
  const error = preparationFailure(readiness);
  assert.equal(error.code, "invalidated");
  assert.match(error.message, /application.*not become ready in time/i);
  assert.match(error.message, /newly authorized worker session/i);
  for (const other of [
    { ...readiness, status: "interrupted" },
    { ...readiness, application: { ...application, cleanup: "unverified" } },
    { ...readiness, application: { ...application, status: "interrupted" } },
    { ...readiness, application: { ...application, stage: "post_work" } },
    { ...readiness, application: { ...application, detail: "secret external output" } },
    { ...readiness, application: undefined },
  ]) {
    const refusal = preparationFailure(other);
    assert.notEqual(refusal.code, "invalidated");
    assert.doesNotMatch(refusal.message, /secret external output/);
  }
});

test("the worker hands off before Praxis starts owned application verification", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, { application: true });
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name })).status, 200);
  const created = await f.request(f.payload);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const requestId = created.body.created.requestId;
  const approval = await approveFixtureRequest(f, requestId);
  const record = f.store.workerWorktrees.findRequest(requestId).record;
  assert.equal(approval.state, "resolved", JSON.stringify(record.projectReadiness));
  assert.ok(record.projectReadiness.application, record.projectReadiness.detail);
  const [{ brief }] = f.board.submissions;
  assert.match(brief, /complete the Hermes handoff first/i);
  assert.doesNotMatch(brief, /praxis-worker-checks/);
  assert.match(brief, /after the worker exits, Praxis can start/i);
  assert.doesNotMatch(brief, /use the verification URL/i);
  assert.doesNotMatch(brief, /https?:\/\/127\.0\.0\.1/);
});

test('prepared Praxis guidance returns workspace check command and evidence paths', {skip: process.platform !== 'win32'}, async t => {
  const f = await fixture(t, { application: true, workspaceChecks: true });
  await f.request({ kind: 'select_profile', workspaceId: f.workspaceId, profile: f.profile.name });
  const created = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, created.body.created.requestId)).state, 'resolved');
  assert.match(f.board.submissions[0].brief, /node scripts\/praxis-worker-checks\.mjs <full-local-HEAD>.*receipt path and check log paths/);
  assert.match(f.board.submissions[0].brief, /For Rust-backed work.*--native.*cause and repair action/);
  const record = f.store.workerWorktrees.findRequest(created.body.created.requestId).record;
  await workerApplicationSource(record, 'post_work');
  await execute(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), 'run', 'build'], {cwd:record.path});
  await assert.rejects(workerApplicationSource(record, 'post_work'), /stage or commit/i);
  assert.equal(await readFile(join(record.path, 'dist/out.js'), 'utf8'), 'fixture');
});

test("Manager readiness follows the selected reporter reservation without releasing it", async t => {
  const f = await fixture(t);
  const select = profile => f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile });
  assert.equal((await select(f.profile.name)).body.availability, "ready");
  const { body: { created } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, created.requestId)).state, "resolved");
  const list = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(list.body.availability, "profile_required");
  assert.equal(list.body.profileIssue, "reporting_reserved");
  assert.equal(list.body.reporting.requestId, created.requestId);
  const { reportingIssue } = await import("../../packages/shell/dist/worker/scope.js");
  const selected = f.store.managerDelegations.profile(f.workspaceId);
  assert.deepEqual(reportingIssue(selected, f.workers, f.store, "workspace_other"), { reason: "reporter_unavailable" });
  assert.deepEqual(reportingIssue({ ...selected, identity: "0".repeat(64) }, f.workers, f.store, f.workspaceId),
    { reason: "reporter_unavailable" });
  const changed = await select(f.second.name);
  assert.equal(changed.body.availability, "ready");
  assert.equal(changed.body.profileIssue, undefined);
  assert.equal(changed.body.reporting, undefined);
  assert.equal(f.store.workerWorktrees.reporting(hash(f.tokenFor(f.profile.name))).requestId, created.requestId);
  f.workers.reporting = () => ({ token: f.tokenFor(f.second.name), endpoint: "https://example.invalid/mcp" });
  assert.equal((await select(f.second.name)).body.availability, "profile_required");
  f.workers.reporting = () => undefined;
  const missing = await select(f.second.name);
  assert.equal(missing.body.availability, "profile_required");
  assert.equal(missing.body.profileIssue, "reporter_unavailable");
  assert.equal(missing.body.reporting, undefined);
});

test("paired discovery distinguishes a busy worker without disclosing the other client's request", async t => {
  const f = await pairedFixture(t);
  const observer = await f.pair("Observer", ["read"]);
  const { body: { created } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, created.requestId)).state, "resolved");
  const check = () => observer.send({ kind: "discover" });
  const held = await check();
  assert.equal(held.availability, "profile_required");
  assert.equal(held.profileIssue, "reporting_reserved");
  assert.match(held.nextAction, /wait.*another/i);
  assert.ok(!JSON.stringify(held).includes(created.requestId));
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.second.name })).status, 200);
  assert.equal((await check()).profileIssue, undefined);
  f.workers.reporting = () => undefined;
  assert.equal((await check()).profileIssue, "reporter_unavailable");
  assert.equal(f.store.workerWorktrees.reporting(hash(f.tokenFor(f.profile.name))).requestId, created.requestId);
});

test("a prepared approval identifies Hermes only while its current enrollment and authority agree", async t => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const result = await f.request(f.payload);
  const id = result.body.created.requestId;
  const review = await f.approvals.inspect(id);
  assert.equal(review.state, "attention");
  assert.equal(review.delegationRuntime, "hermes");
  const conflict = new ApprovalService({ store: f.store, loadGrants: async () => f.currentGrants(),
    runtime: {}, taskDelegation: {
      managedForDisplay: request => f.runtime.managedForDisplay(request),
      authorizesLocal: request => f.runtime.authorizesLocal(request),
      localVisibility: request => f.runtime.localVisibility(request),
      hermesSessionForDisplay: async () => undefined,
      codexSessionForDisplay: async () => f.store.managerDelegations.request(id).sessionId,
    } });
  const ambiguous = await conflict.inspect(id);
  assert.ok(ambiguous.scope);
  assert.equal(ambiguous.delegationRuntime, undefined);
  f.changeProfile();
  const changed = (await f.approvals.list()).find(item => item.requestId === id);
  assert.equal(changed.delegationRuntime, undefined);
  assert.equal(f.board.submissions.length, 0);
});

test("explicit Git tasks refuse a file-only profile before approval and recheck before checkout", async t => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const task = { ...f.payload, requiresTerminalGit: true };
  const accepted = await f.request(task);
  assert.equal(accepted.status, 200);
  const id = accepted.body.created.requestId;
  assert.equal(f.store.managerDelegations.request(id).requiresTerminalGit, true);
  const review = await f.approvals.inspect(id);
  f.excludeTerminal();
  const refused = await f.request({ ...task, submissionId: randomUUID() });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /terminal.+Git/);
  assert.equal((await f.request(task)).body.created.requestId, id);
  await assert.rejects(f.approvals.decide({ requestId: id, approvalId: review.approval.id, decision: "approve" }),
    { code: "invalidated" });
  assert.equal(f.store.workerWorktrees.findRequest(id), undefined);
  assert.equal(f.board.submissions.length, 0);
});

for (const path of ["Activity", "Workers", "decision", "unverified"]) {
  test("changing the selected worker before a decision explains " + path + " invalidation without dispatch", async t => {
    const f = await fixture(t);
    const workspaceId = f.workspaceId;
    const select = async profile => assert.equal((await f.request({ kind: "select_profile", workspaceId, profile })).status, 200);
    await select(f.profile.name);
    const { body: { created: { requestId } } } = await f.request(f.payload);
    const open = await f.approvals.inspect(requestId);
    assert.equal(open.state, "attention");
    const decide = () => f.approvals.decide({ requestId, approvalId: open.approval.id, decision: "approve" });
    const row = async () => (await f.request({ kind: "list", workspaceId })).body.requests.find(item => item.requestId === requestId);

    await select(f.second.name);
    if (path === "unverified") f.changeProfile();
    if (path === "decision") await assert.rejects(decide(), { code: "invalidated" });
    if (path === "Workers") assert.equal((await row()).stage, "invalidated");
    const result = await f.approvals.inspect(requestId);
    assert.equal(result.state, "invalidated");
    if (path === "unverified") assert.doesNotMatch(result.reason, /selected worker/i);
    else assert.match(result.reason, /selected worker changed.*review.*new request/i);
    assert.doesNotMatch(result.reason, /fixture|worker_|identity|private/i);
    if (path !== "unverified") await select(f.profile.name);
    const saved = await row();
    assert.equal(saved.stage, "invalidated");
    assert.equal(saved.approvalReason, result.reason);
    assert.equal(saved.nativeId, null);
    await assert.rejects(decide(), { code: "invalidated", message: result.reason });
    assert.equal(f.store.workerWorktrees.findRequest(requestId), undefined);
    assert.equal(f.board.submissions.length, 0);
  });
}

for (const fault of ["board", "worker", "changed", "terminal", "authorization", "revision", "missing"]) {
  test("approval evidence distinguishes missing verification from changed scope: " + fault, async t => {
    const f = await fixture(t);
    const { workspaceId, board, workers, approvals } = f;
    await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
    const input = { ...f.payload, requiresTerminalGit: true };
    const { requestId } = (await f.request(input)).body.created;
    const review = await approvals.inspect(requestId);
    const qualify = workers.qualify;
    const failed = async () => { throw Error("private secret /home/private/fixture"); };
    if (fault === "board") board.supportsPreparedWorktrees = failed;
    if (fault === "worker") workers.qualify = failed;
    if (fault === "changed") workers.qualify = async () => f.second;
    if (fault === "terminal") f.excludeTerminal();
    if (fault === "authorization") f.changeProfile();
    if (fault === "revision") await f.git("commit", "--allow-empty", "-m", "New revision");
    if (fault === "missing") await f.git("branch", "-m", "other");
    await assert.rejects(approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" }),
      { code: "invalidated" });
    board.supportsPreparedWorktrees = async () => true;
    workers.qualify = qualify;
    const result = await approvals.inspect(requestId);
    assert.equal(result.state, "invalidated");
    assert.doesNotMatch(result.reason, /private|secret|fixture|home/);
    const messages = {
      board: /could not verify.+board.+new request/i,
      worker: /could not verify.+worker profile.+new request/i,
      changed: /worker profile changed.+new request/i,
      terminal: /terminal.+Git.+new request/i,
      authorization: /could not confirm.+authorization.+new request/i,
      revision: /repository revision changed.+new request/i,
      missing: /could not verify.+repository revision.+new request/i,
    };
    assert.match(result.reason, messages[fault]);
    const list = (await f.request({ kind: "list", workspaceId })).body.requests;
    const receipt = list.find(entry => entry.requestId === requestId);
    assert.equal(receipt.approvalReason, result.reason);
    assert.equal(receipt.nativeId, null);
    assert.equal(f.store.workerWorktrees.findRequest(requestId), undefined);
    assert.equal(board.submissions.length, 0);
    if (fault === "board") {
      const replacement = (await f.request({ ...input, submissionId: randomUUID() })).body.created;
      assert.equal((await approveFixtureRequest(f, replacement.requestId)).state, "resolved");
      assert.equal(board.submissions.length, 1);
      assert.deepEqual(await approvals.inspect(requestId), result);
    }
  });
}

for (const observationsAllowed of [1, 2]) test("a missing board after preview before dispatch retains safe evidence " + observationsAllowed, async t => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { requestId } = (await f.request(f.payload)).body.created;
  const review = await f.approvals.inspect(requestId);
  let observations = 0;
  f.board.supportsPreparedWorktrees = async () => ++observations <= observationsAllowed;
  const result = await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  assert.equal(result.state, "invalidated");
  assert.match(result.reason, /could not verify.+board.+new request/i);
  assert.equal(f.board.submissions.length, 0);
  assert.equal(f.store.workerWorktrees.findRequest(requestId), undefined);
});

test("collaboration requires an effective local Git terminal and preserves an ordinary file-only worker", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  f.excludeTerminal();
  const plan = await selectCollaboration(f);
  const role = await requestRole(f, plan);
  assert.equal(role.status, 409);
  assert.match(role.body.error, /terminal.+Git/);
  const ordinary = await f.request(f.payload);
  assert.equal(ordinary.status, 200);
  assert.equal((await approveFixtureRequest(f, ordinary.body.created.requestId)).state, "resolved");
  assert.equal(f.board.submissions.length, 1);
});

test("a reopened native role fences a replacement approval even when it resumes after preparation", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const plan = await selectCollaboration(f, 1);
  const first = await requestRole(f, plan);
  const requestId = first.body.created.requestId;
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const allocation = f.store.workerWorktrees.findRequest(requestId).record;
  f.board.observations = new Map([[allocation.id, { taskId: allocation.native.taskId, status: "blocked", runId: "11",
    outcome: "failed", release: false, workerSettled: true }]]);
  await f.request({ kind: "list", workspaceId: f.workspaceId });
  const next = await requestRole(f, plan);
  assert.equal(next.status, 200);
  const nextId = next.body.created.requestId;
  const preparing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.board.supportsPreparedWorktrees = async () => {
    if (f.store.workerWorktrees.findRequest(nextId)?.record.preparation === "ready") {
      preparing.resolve();
      await resume.promise;
    }
    return true;
  };
  const approval = approveFixtureRequest(f, nextId);
  try {
    await Promise.race([preparing.promise, approval.then(() => { throw new Error("Replacement did not wait in prepared state"); })]);
    f.board.observations.set(allocation.id, { taskId: allocation.native.taskId, status: "running",
      runId: "12", release: false, workerSettled: false });
  } finally {
    resume.resolve();
  }
  assert.equal((await approval).state, "invalidated");
  assert.equal(f.board.submissions.length, 1);
  assert.equal((await requestRole(f, plan)).status, 409, "the reopened older card also fences a future replacement");
});

test("the final board snapshot refuses a coordinator's changed input even when the new run settled", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const plan = await selectCollaboration(f, 3);
  const allocations = [];
  for (const role of plan.workers) {
    if (allocations.length) await f.request({ kind: 'select_profile', workspaceId: f.workspaceId, profile: f.second.name });
    const attempt = await requestRole(f, plan, role);
    const { requestId } = attempt.body.created;
    assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
    allocations.push(f.store.workerWorktrees.findRequest(requestId).record);
  }
  const [earlier, later] = allocations;
  f.board.observations = new Map(allocations.map(({ id, native }, index) => [id, {
    taskId: native.taskId, status: "done", runId: String(31 + index), outcome: "completed",
    release: false, workerSettled: true,
  }]));
  await f.request({ kind: "list", workspaceId: f.workspaceId });
  const coordinator = await requestRole(f, plan, plan.coordinator);
  assert.equal(coordinator.status, 200);
  const { requestId } = coordinator.body.created;
  const review = await f.approvals.inspect(requestId);
  const nativeObserve = f.board.observePreparedWorktree.bind(f.board);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let readyHandoffReads = 0;
  f.board.observePreparedWorktree = async (scope) => {
    const captured = await nativeObserve(scope);
    if (scope.key === later.id && f.store.workerWorktrees.findRequest(requestId)?.record.preparation === "ready" && ++readyHandoffReads === 2) {
      entered.resolve();
      await resume.promise;
    }
    return captured;
  };
  const approval = f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  try {
    await Promise.race([entered.promise, approval.then(() => { throw new Error("The final handoff read was not reached"); })]);
    f.board.observations.set(earlier.id, { ...f.board.observations.get(earlier.id), runId: "33" });
  } finally {
    resume.resolve();
    f.board.observePreparedWorktree = nativeObserve;
  }
  assert.equal((await approval).state, "invalidated", "a different terminal run cannot satisfy the approved coordinator input");
  assert.equal(f.board.submissions.length, 2);
});

test("Overview cannot publish or reconcile a collaborative role after the workspace changes", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const plan = await selectCollaboration(f);
  const role = await requestRole(f, plan);
  const { requestId } = role.body.created;
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const original = f.store.workerWorktrees.findRequest(requestId).record;
  const checking = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.board.observePreparedWorktree = async () => {
    checking.resolve();
    await resume.promise;
    return { taskId: original.native.taskId, status: "running", runId: "42", release: false, workerSettled: false };
  };
  const overview = f.runtime.list();
  await checking.promise;
  try { await f.addWorkspace("Another selected scope during Overview"); }
  finally { resume.resolve(); }
  assert.deepEqual(await overview, []);
  assert.equal(f.store.workerWorktrees.findRequest(requestId).record.native.status, "ready");
});

test("Overview keeps ordinary managed verification in its selected workspace", async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const state = f.store.workerWorktrees.findRequest(requestId);
  const runId = "42";
  const native = { taskId: state.record.native.taskId, status: "done", runId, outcome: "completed" };
  const verification = { runId, status: "review_required", detail: "Review the prepared application prerequisites." };
  assert.ok(f.store.workerWorktrees.advance(state, {
    native, dispatch: "settled", retention: "review",
    result: { ...verification, ownerPid: process.pid, attempt: 1 },
  }));
  const visible = { ...native, release: false, workerSettled: true };
  f.board.observed = visible;
  assert.deepEqual((await f.runtime.list())[0].worktree.verification, verification);
  const checking = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.board.observePreparedWorktree = async () => {
    checking.resolve();
    await resume.promise;
    return visible;
  };
  const overview = f.runtime.list();
  await checking.promise;
  try { await f.addWorkspace("Another selected scope during ordinary Overview"); }
  finally { resume.resolve(); }
  assert.deepEqual(await overview, []);
  f.store.workspaces.select(workspaceId);
  assert.deepEqual((await f.runtime.list())[0].worktree.verification, verification);
});

test("Manager bounds UTF-8 collaboration projection while keeping ordinary requests and active older plans", { timeout: 30_000 }, async (t) => {
  // Synchronous history writes can outlast an idle socket while both ends share the event loop.
  const f = await fixture(t, { freshConnections: true });
  const active = await selectCollaboration(f);
  assert.equal((await requestRole(f, active)).status, 200);
  const ordinary = await f.request(f.payload);
  assert.equal(ordinary.status, 200);
  const history = new Set();
  for (let index = 0; index < 20; index++) {
    const plan = collaborationPlan(f);
    const created = await f.request({ ...plan, objective: "Historical plan " + index });
    assert.equal(created.status, 200);
    const [newest] = created.body.collaborations;
    history.add(newest.id);
    for (let count = 0; count < 40; count++) {
      f.store.managerCollaborations.addEntry(newest.id, { kind: "message", recordedAt: new Date().toISOString(), text: "界".repeat(500) });
    }
  }
  assert.equal(history.size, 20);
  const stored = [...history].flatMap(id => f.store.managerCollaborations.entries(id));
  assert.equal(stored.length, 800);
  const limit = 1024 * 1024;
  assert.ok(Buffer.byteLength(JSON.stringify(stored), "utf8") > limit);
  const response = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(response.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(response.body), "utf8") <= limit);
  assert.ok(response.body.requests.some(({ requestId }) => requestId === ordinary.body.created.requestId));
  assert.ok(response.body.collaborations.some(({ id }) => id === active.id));
});

// The first plan goes through real role admission. Populate the rest through
// the same durable transaction without running 28 more Git preflights.
function recordPlannedRole(f, plan, role, template) {
  const key = hash(randomUUID());
  const taskId = "task_" + key, sessionId = "session_" + key, requestId = "event_" + key;
  const target = { kind: "task", id: taskId };
  const collaboration = { planId: plan.id, roleId: role.id, number: 1, shared: [] };
  return f.store.recordManagerDelegation({
    ...template, requestId, sessionId, taskId, title: role.objective, brief: role.objective,
    ownedPaths: role.ownedPaths, inputDigest: hash(JSON.stringify([key, collaboration])), collaboration,
  }, { schemaVersion: 1, id: taskId, title: role.objective },
  { schemaVersion: 1, id: sessionId, taskId, name: role.name },
  { schemaVersion: 1, id: requestId, occurredAt: new Date().toISOString(), subject: target, kind: "action.requested",
    details: { type: "action_request", actorId: localDelegationActor,
      action: { schemaVersion: 1, id: "action_" + key, kind: "task.delegate", target } } });
}

test("planned collaboration history cannot starve an ordinary worker from Manager refreshments", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  await f.request({ kind: "select_collaboration", workspaceId, enabled: true, capacity: 2 });
  const ordinary = await f.request(f.payload);
  const { requestId } = ordinary.body.created;
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  assert.equal((await f.request({ kind: "select_profile", workspaceId, profile: f.second.name })).status, 200);
  const plans = new Set(), pending = new Set();
  let template;
  for (let index = 0; index < 8; index++) {
    const input = collaborationPlan(f);
    const { body: { collaborations: [plan] } } = await f.request({
      ...input, objective: "Planned collaboration " + index, workers: [...input.workers,
        { name: "Third", objective: "Write the third marker", ownedPaths: ["third.txt"] },
        { name: "Fourth", objective: "Write the fourth marker", ownedPaths: ["fourth.txt"] }],
    });
    plans.add(plan.id);
    for (const role of plan.workers) {
      if (index === 0) {
        const result = await requestRole(f, plan, role);
        assert.equal(result.status, 200);
        template = f.store.managerDelegations.request(result.body.created.requestId);
      } else recordPlannedRole(f, plan, role, template);
    }
    const attempts = f.store.managerCollaborations.attempts(plan.id);
    assert.equal(attempts.length, 4);
    for (const attempt of attempts) {
      assert.equal(attempt.phase, "requested");
      pending.add(attempt.requestId);
    }
  }
  assert.equal(plans.size, 8);
  assert.equal(pending.size, 32);
  const latest = f.store.managerDelegations.forWorkspace(workspaceId);
  assert.equal(latest.length, 30);
  assert.ok(latest.every(item => pending.has(item.requestId)), "the ordinary request must be older than the first page");
  const record = f.store.workerWorktrees.findRequest(requestId).record;
  f.board.observations = new Map([[record.id, {
    taskId: record.native.taskId, status: "done", runId: "46", outcome: "completed",
    workerSettled: true, release: false, summary: "The prior ordinary worker finished.",
  }]]);
  const progress = await f.request({ kind: "list", workspaceId });
  const ordinaryRow = progress.body.requests.find((request) => request.requestId === requestId);
  assert.equal(ordinaryRow.stage, "done");
  assert.equal(ordinaryRow.result?.runId, "46");
  // This fixture has no declared application. Wait for the real post-work
  // check to finish, then confirm that Manager reports the missing verifier.
  await until(() => f.store.workerWorktrees.findRequest(requestId).record.result?.status === "review_required",
    "The older ordinary worker never finished verification", 10_000);
  const updated = await f.request({ kind: "list", workspaceId });
  const checked = updated.body.requests.find(item => item.requestId === requestId);
  assert.equal(checked.result.runId, "46");
  assert.equal(checked.result.status, "review_required");
  assert.equal(checked.result.application.status, "unavailable");
});

// These journeys deliberately retain the same real checkout, board and receipts across
// several independent operations. Charge each operation for its own wall time on a busy host.
function measurePhases(t, limit, phase) {
  let started = performance.now();
  t.diagnostic("Starting " + phase);
  return next => {
    const elapsed = performance.now() - started;
    t.diagnostic(phase + " completed in " + Math.ceil(elapsed) + " ms");
    assert.ok(elapsed < limit, phase + " exceeded its " + limit + " ms budget");
    if (next) t.diagnostic("Starting " + next);
    phase = next;
    started = performance.now();
  };
}

test("collaborative Activity approvals reserve capacity and allow a fresh approved attempt after exact worker failure", { timeout: 2 * 25_000 }, async (t) => {
  const phase = measurePhases(t, 25_000, "competing reservations and lost dispatch");
  const f = await fixture(t);
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  await f.request({ kind: "select_collaboration", workspaceId, enabled: true, capacity: 1 });
  const { body: { collaborations: [plan] } } = await f.request(collaborationPlan(f));
  const request = (role) => f.request({ kind: "request_collaboration_attempt", workspaceId,
    planId: plan.id, roleId: role.id, submissionId: randomUUID() });
  const [left, right] = plan.workers;
  const leftAttempt = await request(left);
  assert.equal(leftAttempt.status, 200, JSON.stringify(leftAttempt.body));
  const rightAttempt = await request(right);
  assert.equal(rightAttempt.status, 200, JSON.stringify(rightAttempt.body));
  assert.equal((await request(plan.coordinator)).status, 409, "integration requires exact successful worker handoffs");
  const leftId = leftAttempt.body.created.requestId;
  const rightId = rightAttempt.body.created.requestId;
  const [leftReview, rightReview] = await Promise.all([f.approvals.inspect(leftId), f.approvals.inspect(rightId)]);
  const anotherPlan = await f.request({ ...collaborationPlan(f), objective: "A distinct coordinated task" });
  assert.equal(anotherPlan.status, 200);
  const [other] = anotherPlan.body.collaborations;
  const competing = await f.request({ kind: "request_collaboration_attempt", workspaceId, planId: other.id,
    roleId: other.workers[0].id, submissionId: randomUUID() });
  assert.equal(competing.status, 200);
  const competingReview = await f.approvals.inspect(competing.body.created.requestId);
  const approve = (review) => f.approvals.decide({ requestId: review.requestId, approvalId: review.approval.id, decision: "approve" });
  const submit = f.board.submitPreparedWorktree.bind(f.board);
  const submitted = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.board.submitPreparedWorktree = async (...args) => {
    await submit(...args);
    submitted.resolve();
    await finish.promise;
    throw new Error("The native dispatch response was lost.");
  };
  const pending = approve(leftReview);
  try {
    await submitted.promise;
    const capacity = await approve(rightReview);
    assert.equal(capacity.state, "invalidated");
    assert.match(capacity.reason, /slots/);
    assert.equal(f.store.workerWorktrees.findRequest(rightId), undefined, "capacity blocks before checkout allocation");
    const aggregate = await approve(competingReview);
    assert.equal(aggregate.state, "invalidated");
    assert.match(aggregate.reason, /slots/, "the configured bound also covers other plans in the selected workspace");
    assert.equal(f.board.submissions.length, 1);
  } finally {
    finish.resolve();
    f.board.submitPreparedWorktree = submit;
  }
  assert.equal((await pending).state, "uncertain");
  assert.equal((await request(left)).status, 409, "uncertain dispatch cannot be replayed");
  phase("confirmed failure, fresh approval and interrupted owner");
  f.board.observations = new Map([[f.board.submissions[0].scope.key, {
    taskId: "t_abcdef01", status: "blocked", runId: "11", outcome: "failed", release: false, workerSettled: true,
  }]]);
  await f.request({ kind: "list", workspaceId });
  const retry = await request(left);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.notEqual(retry.body.created.requestId, leftId);
  assert.equal((await approve(await f.approvals.inspect(retry.body.created.requestId))).state, "resolved");
  assert.equal(f.board.submissions.length, 2);
  assert.notEqual(f.board.submissions[0].scope.path, f.board.submissions[1].scope.path);
  const exited = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  const priorOwner = exited.pid;
  await once(exited, "exit");
  const interrupted = f.store.workerWorktrees.findRequest(retry.body.created.requestId);
  assert.ok(f.store.workerWorktrees.advance(interrupted, {
    ownerPid: priorOwner, native: undefined, preparedBrief: undefined, dispatch: "unsubmitted", preparation: "interrupted",
    projectReadiness: { mode: "compatible_downloads", status: "interrupted", detail: "Fixture preparation owner unverified.", phases: [] },
  }));
  const refresh = await f.request({ kind: "list", workspaceId });
  assert.equal((await request(left)).status, 409, "an unverified preparation owner keeps its slot after host restart");
  const recoveredPlan = refresh.body.collaborations.find(({ id }) => id === plan.id);
  assert.match(recoveredPlan.workers[0].attempts[0].detail, /ownership/);
  phase();
});

test("a clean working diff cannot hide staged content in a collaborative handoff", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  await f.request({ kind: "select_collaboration", workspaceId, enabled: true, capacity: 2 });
  const { body: { collaborations: [plan] } } = await f.request(collaborationPlan(f));
  const response = await f.request({ kind: "request_collaboration_attempt", workspaceId, planId: plan.id,
    roleId: plan.workers[0].id, submissionId: randomUUID() });
  assert.equal(response.status, 200);
  const { requestId } = response.body.created;
  const review = await f.approvals.inspect(requestId);
  assert.equal((await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" })).state, "resolved");
  const allocation = f.store.workerWorktrees.findRequest(requestId).record;
  await writeFile(join(allocation.path, "marker.txt"), "Staged content outside the approved role\n");
  await f.git("-C", allocation.path, "add", "--", "marker.txt");
  await writeFile(join(allocation.path, "marker.txt"), "Before\n");
  const staged = () => f.git("-C", allocation.path, "diff", "--cached", "--name-only", "HEAD").then(({ stdout }) => stdout.trim());
  assert.equal(await staged(), "marker.txt");
  assert.equal((await f.git("-C", allocation.path, "diff", "--name-only", "HEAD")).stdout, "");
  f.board.observed = { taskId: allocation.native.taskId, status: "done", runId: "18", outcome: "completed",
    workerSettled: true, release: false };
  const listed = await f.request({ kind: "list", workspaceId });
  const [attempt] = listed.body.collaborations[0].workers[0].attempts;
  assert.equal(attempt.phase, "failed", "staged changes require a clean committed handoff");
  assert.equal(attempt.handoff, undefined);
  assert.equal(await staged(), "marker.txt", "rejected staged work stays in the retained checkout");
});

test("Manager records two isolated handoffs and verifies only the coordinator's combined source", { timeout: 35_000 }, async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  await f.request({ kind: "select_collaboration", workspaceId, enabled: true, capacity: 2 });
  const { body: { collaborations: [plan] } } = await f.request(collaborationPlan(f));
  const list = { kind: "list", workspaceId };
  const scope = { workspaceId, planId: plan.id };
  const note = await f.request({ kind: "record_collaboration_entry", ...scope, entryKind: "decision", text: "Review both exact role commits." });
  assert.equal(note.status, 200);
  const start = async ({ id: roleId }) => {
    const response = await f.request({ kind: "request_collaboration_attempt", ...scope, roleId, submissionId: randomUUID() });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const { requestId } = response.body.created;
    const review = await f.approvals.inspect(requestId);
    const approved = await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
    assert.equal(approved.state, "resolved", JSON.stringify(approved));
    return f.store.workerWorktrees.findRequest(requestId).record;
  };
  const left = await start(plan.workers[0]);
  await f.request({ kind: 'select_profile', workspaceId, profile: f.second.name });
  const right = await start(plan.workers[1]);
  const gitEnvironment = [
    "Git command environment",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    "GIT_TERMINAL_PROMPT=0",
    "GIT_NO_REPLACE_OBJECTS=1",
    "LC_ALL=C",
  ].join("\n");
  assert.ok(left.preparedBrief.includes(gitEnvironment), "the approved role receives Praxis's qualified Git environment");
  assert.ok(right.preparedBrief.includes(gitEnvironment), "each worker uses the same Git policy");
  for (const [name, record] of [["left", left], ["right", right]]) {
    await mkdir(join(record.path, name));
    await writeFile(join(record.path, name, "marker.txt"), name + " canary\n");
    await f.git("-C", record.path, "add", "--", name + "/marker.txt");
    await f.git("-C", record.path, "commit", "-m", "Scoped fixture " + name);
  }
  assert.notEqual(left.path, right.path);
  assert.notEqual(left.branch, right.branch);
  await assert.rejects(readFile(join(left.path, "right", "marker.txt")), { code: "ENOENT" });
  await assert.rejects(readFile(join(right.path, "left", "marker.txt")), { code: "ENOENT" });
  f.board.observations = new Map([[left.id, left], [right.id, right]].map(([id, record], index) => [id, {
    taskId: record.native.taskId, status: "done", runId: String(20 + index), outcome: "completed",
    workerSettled: true, release: false, collaboration: { facts: ["Observed scoped marker " + index] },
  }]));
  const receipt = await f.request(list);
  const [settled] = receipt.body.collaborations;
  assert.equal(settled.entries[0].kind, "decision");
  assert.equal(settled.workers[0].attempts[0].handoff.commit.length, 40);
  assert.deepEqual(settled.workers[0].attempts[0].handoff.entries.map(({ kind }) => kind), ["fact"]);
  assert.deepEqual(settled.workers[1].attempts[0].handoff.changedPaths, ["right/marker.txt"]);
  assert.equal(f.store.workerWorktrees.findRequest(left.requestId).record.result, undefined, "partial worker output never launches the combined application");
  const leftHandoff = f.board.observations.get(left.id);
  f.board.observations.set(left.id, { ...leftHandoff, status: "running", runId: "24", workerSettled: false });
  await f.request(list);
  const unavailable = await f.request({ kind: "request_collaboration_attempt", ...scope, roleId: plan.coordinator.id, submissionId: randomUUID() });
  assert.equal(unavailable.status, 409, "a prior handoff cannot authorize integration during a newer native run");
  f.board.observations.set(left.id, leftHandoff);
  await f.request(list);
  const disrupted = await f.request({ kind: "request_collaboration_attempt", ...scope, roleId: plan.coordinator.id, submissionId: randomUUID() });
  assert.equal(disrupted.status, 200);
  const disruptedId = disrupted.body.created.requestId;
  const review = await f.approvals.inspect(disruptedId);
  const nativeObserve = f.board.observePreparedWorktree.bind(f.board);
  const enteredFinalHandoffs = Promise.withResolvers();
  const resumeFinalHandoffs = Promise.withResolvers();
  let readyHandoffReads = 0;
  f.board.observePreparedWorktree = async (nativeScope) => {
    const allocated = f.store.workerWorktrees.findRequest(disruptedId)?.record;
    if (nativeScope.key === right.id && allocated?.preparation === "ready" && ++readyHandoffReads === 2) {
      enteredFinalHandoffs.resolve(allocated);
      await resumeFinalHandoffs.promise;
    }
    return nativeObserve(nativeScope);
  };
  const approval = f.approvals.decide({ requestId: disruptedId, approvalId: review.approval.id, decision: "approve" });
  try {
    const allocated = await Promise.race([enteredFinalHandoffs.promise,
      approval.then(() => { throw new Error("Coordinator dispatch did not wait for the final handoffs"); })]);
    await writeFile(join(allocated.path, "marker.txt"), "Edit during final handoff observation\n");
  } finally {
    resumeFinalHandoffs.resolve();
    f.board.observePreparedWorktree = nativeObserve;
  }
  const rejected = await approval;
  assert.equal(rejected.state, "invalidated", "final qualification rejects changed tracked bytes before dispatch");
  assert.equal(f.board.submissions.length, 2, "the disputed coordinator never reaches the native board");
  assert.equal(f.store.workerWorktrees.findRequest(disruptedId).record.retention, "unverified");

  const incomplete = await start(plan.coordinator);
  await f.git("-C", incomplete.path, "cherry-pick", settled.workers[0].attempts[0].handoff.commit);
  f.board.observations.set(incomplete.id, { taskId: incomplete.native.taskId, status: "done", runId: "29", outcome: "completed",
    workerSettled: true, release: false });
  await f.request(list);
  await until(() => f.store.workerWorktrees.findRequest(incomplete.requestId).record.result?.status === "review_required",
    "An incomplete combined checkout reached application verification", 7_000);
  assert.equal(f.store.workerWorktrees.findRequest(incomplete.requestId).record.result.application, undefined);

  const coordinator = await start(plan.coordinator);
  assert.ok(coordinator.preparedBrief.includes(gitEnvironment), "the coordinator gets the same command environment as Git verification");
  assert.notEqual(coordinator.path, left.path);
  assert.notEqual(coordinator.path, right.path);
  for (const role of settled.workers) {
    const { commit } = role.attempts[0].handoff;
    assert.match(coordinator.preparedBrief, new RegExp(commit));
    await f.git("-C", coordinator.path, "cherry-pick", commit);
  }
  f.board.observations.set(coordinator.id, { taskId: coordinator.native.taskId, status: "done", runId: "30", outcome: "completed",
    workerSettled: true, release: false });
  await f.request(list);
  await until(() => f.store.workerWorktrees.findRequest(coordinator.requestId).record.result?.application?.status === "unavailable",
    "The exact combined source did not reach the application verifier", 7_000);
  const integrated = f.store.workerWorktrees.findRequest(coordinator.requestId).record.result;
  assert.deepEqual(integrated.changedPaths, ["left/marker.txt", "right/marker.txt"]);
  assert.equal(f.board.submissions.length, 4);
  const otherWorkspace = await f.addWorkspace("Other collaboration scope");
  const unrelated = await f.request({ ...list, workspaceId: otherWorkspace });
  assert.deepEqual(unrelated.body.collaborations, []);
  assert.equal((await f.request({ kind: "record_collaboration_entry", workspaceId: otherWorkspace,
    planId: plan.id, entryKind: "fact", text: "Foreign plan write" })).status, 409);
});

test("collaboration session names distinguish roles with the same objective", async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  assert.equal((await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name })).status, 200);
  assert.equal((await f.request({ kind: "select_collaboration", workspaceId, enabled: true, capacity: 2 })).status, 200);
  const request = collaborationPlan(f);
  const objective = "Verify the shared release checklist";
  request.workers = request.workers.map((worker) => ({ ...worker, objective }));
  const started = await f.request(request);
  assert.equal(started.status, 200);
  const [plan] = started.body.collaborations;
  for (const role of plan.workers) {
    const result = await requestRole(f, plan, role);
    assert.equal(result.status, 200);
    const { requestId, sessionId } = result.body.created;
    const name = `${role.name} · ${objective}`;
    assert.equal(f.store.getSession(sessionId).name, name);
    const review = await f.approvals.inspect(requestId);
    assert.equal(review.state, "attention");
    assert.equal(review.targetName, name);
  }
});

test("Manager delegation persists the readable session name and exposes it on the pending approval after reopen", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name })).status, 200);
  const result = await f.request(f.payload);
  assert.equal(result.status, 200);
  const { requestId, taskId, sessionId } = result.body.created;
  const reopened = new OperationalStore(f.database);
  try {
    assert.deepEqual(reopened.getSession(sessionId), {
      schemaVersion: 1, id: sessionId, taskId, name: f.payload.objective,
    });
    assert.ok(reopened.managerDelegations.request(requestId).brief.includes(`Prepared session ${f.payload.objective} (${sessionId})`));
    const approvals = new ApprovalService({
      store: reopened, loadGrants: async () => JSON.parse(await readFile(f.authority, "utf8")).grants,
      runtime: {}, taskDelegation: f.runtime,
    });
    const review = await approvals.inspect(requestId);
    assert.equal(review.state, "attention");
    assert.equal(review.targetName, f.payload.objective);
    assert.deepEqual(review.action.target, { kind: "task", id: taskId });
    assert.equal((await approvals.list()).find((item) => item.requestId === requestId).targetName, f.payload.objective);
  } finally {
    reopened.close();
  }
});

test("Manager intake is durable and uses one scoped Activity approval across workspace visits", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request(f.payload)).status, 409);
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name })).status, 200);
  const first = await f.request(f.payload);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const { requestId, taskId, sessionId } = first.body.created;
  assert.deepEqual((await f.request(f.payload)).body.created, first.body.created);
  assert.equal((await f.request({ ...f.payload, objective: "Changed submission" })).status, 409);
  assert.equal(f.store.getSession(sessionId).taskId, taskId);
  assert.equal(f.store.eventsOfKind("action.requested").length, 1);
  const review = await f.approvals.inspect(requestId);
  assert.equal(review.state, "attention");
  const second = await f.request({ ...f.payload, submissionId: randomUUID(), objective: "Another fixture task" });
  assert.equal(second.status, 200);
  const other = await f.addWorkspace("Other");
  assert.equal(f.store.workspaces.snapshot().selected.id, other);
  assert.deepEqual(await f.approvals.list(), []);
  await assert.rejects(f.approvals.inspect(second.body.created.requestId), { code: "not_found" });
  const approval = { requestId, approvalId: review.approval.id, decision: "approve" };
  await assert.rejects(f.approvals.decide(approval), { code: "not_found" });
  assert.equal(f.store.eventsOfKind("action.evaluation").length, 1);
  assert.equal(f.store.eventsOfKind("action.decision").length, 0);
  f.store.workspaces.select(f.workspaceId);
  assert.equal((await f.approvals.inspect(requestId)).approval.id, review.approval.id);
  assert.equal((await f.approvals.decide(approval)).state, "resolved");
  assert.equal(f.board.submissions.length, 1);
  const [{ scope, brief }] = f.board.submissions;
  assert.match(brief, /Keep the fixture marker one line/);
  assert.match(brief, /Prepared branch: praxis\/worker\//);
  assert.match(brief, /refs\/heads\/trunk/);
  assert.doesNotMatch(brief, /Git command environment/);
  assert.match(scope.path, /praxis[\\/]worktrees[\\/]worker_/);
  assert.equal(f.store.workerWorktrees.findRequest(requestId).record.preparedBrief, brief);
});

test("Manager shows the Activity decision and accepts a deliberately new submission of the same brief", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const first = await f.request(f.payload);
  assert.equal(first.status, 200);
  const { requestId } = first.body.created;
  const review = await f.approvals.inspect(requestId);
  assert.equal((await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "deny" })).state, "denied");
  const history = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(history.body.requests.find((item) => item.requestId === requestId).stage, "denied");
  const second = await f.request({ ...f.payload, submissionId: randomUUID() });
  assert.equal(second.status, 200);
  assert.notEqual(second.body.created.requestId, requestId);
  assert.equal(f.board.submissions.length, 0);
});

test("Manager shows the confirmed native result after a dispatch response is lost", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  const review = await f.approvals.inspect(requestId);
  const submit = f.board.submitPreparedWorktree.bind(f.board);
  f.board.submitPreparedWorktree = async (...args) => {
    await submit(...args);
    throw new Error("The test discarded the successful native response.");
  };
  const approval = await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  assert.equal(approval.state, "uncertain");
  const list = { kind: "list", workspaceId: f.workspaceId };
  assert.equal((await f.request(list)).body.requests[0].stage, "uncertain");
  f.board.observed = { taskId: "t_abcdef01", status: "done", runId: "13", outcome: "completed",
    release: false, workerSettled: true, summary: "The recovered worker finished." };
  const confirmed = await f.request(list);
  assert.equal(confirmed.body.requests[0].stage, "done");
  assert.match(confirmed.body.requests[0].approvalReason, /original dispatch response/);
  await until(() => {
    const result = f.store.workerWorktrees.findRequest(requestId)?.record.result;
    return result?.status === "review_required";
  }, "The confirmed native run did not finish its verification check", 5_000);
  const recovered = (await f.request(list)).body.requests[0];
  assert.equal(recovered.result.runId, "13");
  assert.equal(recovered.result.summary, "The recovered worker finished.");
  assert.equal((await f.approvals.list()).find((item) => item.requestId === requestId).state, "uncertain");
  assert.equal(f.board.submissions.length, 1);
});

test("the approved held-card dispatch retains its exact adoption when the native reply is lost", { timeout: 4 * 45_000 }, async (t) => {
  const phase = measurePhases(t, 45_000, "lost adoption and reviewed resume");
  const f = await fixture(t, { managedQuestions: true });
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  const board = f.board.intakeBoard = "fixture-intake-board";
  const title = "Original held fixture";
  const requirements = "Exact original body";
  const { id: intakeKey } = f.store.ticketIntake.reserve(board, { workspaceId, requestId: "intake-fixture", title, requirements });
  const card = "t_aabb1234";
  assert.ok(f.store.ticketIntake.bind(intakeKey, card, true));
  f.board.readIntake = (_key, expected) => ({ nativeId: card, status: "blocked", started: false, assignee: null,
    task: { id: "task_original_held", title }, contentMatches: expected?.title === title && expected.body === requirements });

  // Seed the server-owned binding that the separate held-card admission route will record.
  const existing = f.store.managerDelegations.request(requestId);
  const writer = new DatabaseSync(f.database);
  try {
    writer.prepare("UPDATE manager_delegation SET payload=? WHERE request_id=?")
      .run(JSON.stringify({ ...existing, heldCard: { board, card, intakeKey } }), requestId);
  } finally { writer.close(); }
  const checkoutIdentity = "a".repeat(16) + ":" + "b".repeat(32);
  let recordedIdentities = 0;
  f.board.triageOwner = { preparedCapability: async () => ({ available: true }), checkoutIdentity: async (path) => {
    recordedIdentities += 1;
    assert.equal(f.store.workerWorktrees.findRequest(requestId).record.preparation, "preparing");
    assert.match(await readFile(join(path, "marker.txt"), "utf8"), /Before/);
    return checkoutIdentity;
  } };
  const digest = "d".repeat(64);
  f.board.prepareHeldCardAdoption = async (operation, scope) => {
    assert.deepEqual({ card: scope.card, intakeKey: scope.intakeKey, title: scope.title, body: scope.body },
      { card, intakeKey, title, body: requirements });
    assert.equal(scope.checkoutIdentity, checkoutIdentity);
    assert.equal(f.store.workerWorktrees.findRequest(requestId).record.staged.ownerIdentity, checkoutIdentity);
    return { operation, scope, digest };
  };
  let submissions = 0;
  f.board.adoptPreparedWorktree = async ({ operation, scope }) => {
    submissions += 1;
    const stored = f.store.workerWorktrees.findRequest(requestId).record;
    assert.equal(stored.dispatch, "submitting");
    assert.deepEqual(stored.adoption, { operation, digest, card, intakeKey, branch: scope.branch,
      approval: scope.approval, checkoutIdentity });
    return { uncertain: "The test discarded the native response." };
  };
  const approved = await approveFixtureRequest(f, requestId);
  assert.equal(approved.state, "uncertain");
  assert.equal(submissions, 1);
  assert.equal(recordedIdentities, 1);
  assert.deepEqual(f.board.submissions, []);
  const { adoption } = f.store.workerWorktrees.findRequest(requestId).record;
  const resumed = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers, undefined, undefined, f.proveShared);
  try {
    f.board.observePreparedWorktree = async (scope) => {
      assert.deepEqual(scope.adoption, adoption);
      return { taskId: card, status: "running", activeRunId: "22", release: false, workerSettled: false };
    };
    await resumed.refreshManaged(workspaceId);
    const recovered = f.store.workerWorktrees.findRequest(requestId).record;
    assert.equal(recovered.dispatch, "queued");
    assert.equal(recovered.native.taskId, card);
    assert.deepEqual(recovered.adoption, adoption);
    assert.equal(submissions, 1);
    assert.deepEqual(f.board.submissions, []);
    const reason = "The adopted ticket needs its retained checkout repaired.";
    const triage = { boardPath: join(dirname(f.database), "fixture-board.sqlite"), title, body: requirements, reason,
      blockKind: "needs_input", maxRetries: 1 };
    await writeFile(triage.boardPath, "", { flag: "wx" });
    const { dev, ino } = await lstat(triage.boardPath, { bigint: true });
    const held = { taskId: card, status: "triage", runId: "22", outcome: "failed", release: false, workerSettled: true,
      blockLoop: true, summary: reason, triage };
    let observed = { ...held, triage: { ...triage, body: recovered.preparedBrief } };
    f.board.observePreparedWorktree = async (scope) => {
      assert.deepEqual(scope.adoption, adoption);
      return observed;
    };
    let releases = 0;
    let version = "conditional-triage-v3";
    const recoveryBinding = "6".repeat(64);
    f.board.triageOwner = {
      capability: async () => ({ available: true, capability: "conditional-triage-v2" }),
      recoveryCapability: async () => version === "conditional-triage-v3"
        ? { available: true, capability: version, binding: recoveryBinding,
          board: [triage.boardPath, dev.toString(), ino.toString()] } : { available: false },
      checkoutIdentity: async () => checkoutIdentity,
      releaseAdmitted: async (admission, binding) => {
        releases += 1;
        assert.equal(binding, recoveryBinding);
        assert.deepEqual(admission.scope, { board: triage.boardPath, card, prior: 22, title, body: requirements,
          receiver: recovered.assignee, checkout: recovered.path, checkoutIdentity, reason, blockKind: "needs_input", maxRetries: 1,
          guidance: "Keep the approved original scope." });
        return { operation: admission.operation, digest: admission.digest, card, prior: 22, released: "todo" };
      },
    };
    const input = { kind: "request_resume", workspaceId, requestId, runId: "22", submissionId: randomUUID(),
      guidance: "Keep the approved original scope." };
    assert.equal((await f.request(input)).status, 409, "The adopted card keeps its intake body, not the prepared instructions");
    observed = { ...held, triage: { ...triage, maxRetries: null } };
    assert.equal((await f.request(input)).status, 409, "Clearing the native prepared retry bound invalidates the historical review");
    observed = held;
    version = "conditional-triage-v2";
    assert.equal((await f.request(input)).status, 409, "Legacy owners cannot enforce the final reviewed execution settings");
    version = "conditional-triage-v3";
    const result = await f.request(input);
    assert.equal(result.status, 200);
    assert.equal(f.store.managerResumes.request(result.body.resumeRequestId).record.recoveryBinding, recoveryBinding);
    assert.equal((await approveFixtureRequest(f, result.body.resumeRequestId)).state, "resolved");
    assert.equal(releases, 1);
    assert.equal(submissions, 1, "The intake card is neither recreated nor adopted a second time");
    phase("worker messages, questions and stop");
    let activeRunId = "23";
    const activeTicket = { nativeId: card, task: { id: recovered.taskId, title }, status: "running", assignee: recovered.assignee, links: [] };
    const stopBoard = join(recovered.source.workspaceRoot, "native-stop-board.fixture");
    await writeFile(stopBoard, "Exact reviewed native board fixture.");
    let stopGeneration = 2, stopRequests = 0, stopReceipt, messageRequests = 0, messageReceipt, sentText;
    const originalMessageClaim = f.board.reviewedMessageClaim;
    const originalObserveMessage = f.board.observeReviewedMessage;
    const originalObserve = f.board.observePreparedWorktrees;
    f.board.observePreparedWorktrees = (scopes) => new Map(scopes.map(({ key }) => [key, {
      taskId: card, status: "running", runId: activeRunId, activeRunId, workerSettled: false, release: false,
    }]));
    const ownerScope = () => ({ board: stopBoard, card, claim: "a".repeat(64), epoch: 1,
      generation: stopGeneration, identity: "c".repeat(64), run: Number(activeRunId) });
    f.board.reviewedMessageClaim = (_worker, run) => run === Number(activeRunId) ?
      { board: stopBoard, card, run, claim: String(stopGeneration).repeat(64) } : undefined;
    f.board.observeReviewedMessage = (admission) => messageReceipt?.operation === admission.operation ? messageReceipt : undefined;
    Object.assign(f.board.triageOwner, {
      stopCapability: async () => ({ available: true }),
      messageCapability: async () => ({ available: true }),
      appendMessage: async (admission, authorize) => {
        authorize();
        messageRequests++;
        sentText = admission.scope.text;
        messageReceipt = { operation: admission.operation, digest: admission.digest, approval: admission.scope.approval,
          card, run: Number(activeRunId), state: "queued", commentId: 1 };
        return { uncertain: "The fixture suppressed the queued receipt response." };
      },
      stopScope: async (target, run) => target === card && run === Number(activeRunId) ? ownerScope() : { denied: "active-run" },
      requestStop: async (admission, authorize) => {
        authorize();
        stopRequests++;
        assert.deepEqual(admission.scope, { ...ownerScope(), approval: admission.scope.approval });
        stopReceipt = { operation: admission.operation, digest: admission.digest, approval: admission.scope.approval,
          card, run: Number(activeRunId), state: "requested" };
        return { uncertain: "The fixture suppressed the stop response." };
      },
      observeStop: async (admission, authorize) => {
        authorize();
        return stopReceipt?.operation === admission.operation ? stopReceipt : { denied: "unrequested" };
      },
    });
    try {
      const standalone = { ...activeTicket, nativeId: "t_fa1234cc" };
      const capability = t.mock.method(f.board.triageOwner, "stopCapability", async () => ({ available: true }));
      const outside = await resumed.retainedTicketExecution(workspaceId, [standalone], []);
      assert.equal(outside.views.size, 0);
      assert.equal(capability.mock.callCount(), 0, "an unrelated running worker must not trigger the native owner");
      const activity = t.mock.fn(async () => f.approvals.list());
      const cards = [standalone, activeTicket];
      const counts = await resumed.retainedTicketExecution(workspaceId, cards, activity, "counts");
      assert.deepEqual(counts.tasks, cards);
      assert.equal(counts.views.size, 0);
      assert.equal(capability.mock.callCount(), 0);
      assert.equal(activity.mock.callCount(), 0);
      const firstPage = await resumed.retainedTicketExecution(workspaceId, cards, activity, { offset: 0, limit: 1 });
      assert.equal(firstPage.tasks.length, 2);
      assert.equal(firstPage.views.size, 0);
      assert.equal(capability.mock.callCount(), 0);
      assert.equal(activity.mock.callCount(), 0);
      const activeView = await resumed.retainedTicketExecution(workspaceId, cards, activity, { offset: 1, limit: 1 });
      assert.equal(activity.mock.callCount(), 1);
      assert.equal(capability.mock.callCount(), 1);
      capability.mock.restore();
      assert.equal(activeView.views.get(card).worker.stopRunId, activeRunId);
      assert.equal(activeView.views.get(card).worker.messageRunId, activeRunId);
      const message = (extra = {}) => resumed.ticketExecutionAction({ kind: "message", workspaceId, board, nativeId: card,
        runId: activeRunId, submissionId: randomUUID(), message: "Review the retained test output.", ...extra });
      await assert.rejects(message({ runId: "22" }), { code: "invalidated" });
      await assert.rejects(message({ nativeId: "t_ffffffff" }), { code: "not_found" });
      const deniedNote = await f.approvals.inspect((await message()).requestId);
      assert.deepEqual(deniedNote.heldTicket.messageReview, { runId: activeRunId, text: "Review the retained test output." });
      assert.equal((await f.approvals.decide({ requestId: deniedNote.requestId, approvalId: deniedNote.approval.id, decision: "deny" })).state, "denied");
      const staleNote = await f.approvals.inspect((await message()).requestId);
      stopGeneration++;
      await assert.rejects(f.approvals.decide({ requestId: staleNote.requestId, approvalId: staleNote.approval.id, decision: "approve" }),
        { code: "invalidated" });
      assert.equal(messageRequests, 0);
      const submissionId = randomUUID();
      const requestedNote = await message({ submissionId });
      assert.deepEqual(await message({ submissionId }), requestedNote);
      await assert.rejects(message({ submissionId, message: "An edited note." }), { code: "invalidated" });
      const reviewedNote = await f.approvals.inspect(requestedNote.requestId);
      const noteApproval = { requestId: reviewedNote.requestId, approvalId: reviewedNote.approval.id, decision: "approve" };
      assert.equal((await f.approvals.decide(noteApproval)).native.status, "queued");
      assert.equal((await f.approvals.inspect(reviewedNote.requestId)).native.status, "queued");
      assert.equal(sentText, "Review the retained test output.");
      await assert.rejects(f.approvals.decide(noteApproval), { code: "already_decided" });
      assert.equal(messageRequests, 1, "Readback and replay never append another note");
      const managerGrant = { principalId: f.managerPrincipal, tokenDigest: hash(f.managerToken),
        taskIds: [], sessions: [], actionKinds: [], workerControl: [{ workspaceId, actions: ["message"] }] };
      let grants = [managerGrant];
      await f.configure(grants);
      const questionMcp = createPraxisMcpServer({ store: f.store, grants, loadGrants: () => grants,
        managedReporting: true, workspaceManager: f.managerPrincipal,
        ownerHandoff: { binding: "c".repeat(64), secret: "d".repeat(64) },
        managedQuestions: resumed.questions, requestPreparedWorkerReview: resumed.requestPreparedWorkerReview });
      questionMcp.listen(0, "127.0.0.1");
      await once(questionMcp, "listening");
      const connect = async (token) => {
        const client = new Client({ name: "exact-worker-question", version: "1.0.0" });
        await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + questionMcp.address().port + "/mcp"),
          { requestInit: { headers: { authorization: "Bearer " + token } } }));
        return (name, args) => client.callTool({ name, arguments: args });
      };
      try {
        const workerCall = await connect(f.tokenFor(f.profile.name));
        const managerCall = await connect(f.managerToken);
        const base = { workspaceId, sessionId: recovered.sessionId };
        const report = { sessionId: recovered.sessionId, phase: "question", submissionId: "event_question_real_owners",
          message: "Proceed with the retained test output?", occurredAt: new Date().toISOString() };
        const recorded = (await workerCall("report_worker", report)).structuredContent;
        assert.equal(recorded.event.details.questionScope.run, Number(activeRunId));
        const questionId = recorded.event.id;
        const questions = (changes = {}) => f.request({ kind: "questions", workspaceId, requestId, runId: activeRunId, ...changes });
        const firstQuestions = await questions();
        assert.equal(firstQuestions.status, 200);
        assert.equal(firstQuestions.body.runId, activeRunId);
        assert.equal(firstQuestions.body.sessionId, recovered.sessionId);
        assert.equal(firstQuestions.body.questions.length, 1);
        assert.deepEqual(firstQuestions.body.questions[0],
          { questionId, text: report.message, occurredAt: report.occurredAt, delivery: "unresolved" });
        assert.ok(!JSON.stringify(firstQuestions.body).includes("boardIdentity"));
        assert.equal((await questions({ runId: "22" })).status, 409);
        assert.equal((await questions({ workspaceId: "workspace_other" })).status, 409);
        assert.equal((await questions({ requestId: "event_unknown" })).status, 409);
        const answer = { kind: "request_answer", workspaceId, requestId, runId: activeRunId,
          questionId, submissionId: randomUUID(), message: "Proceed in the reviewed scope." };
        assert.equal((await f.request({ ...answer, runId: "22" })).status, 409);
        assert.equal((await f.request({ ...answer, questionId: "event_foreign_question" })).status, 409);
        const requestedAnswer = await f.request(answer);
        assert.equal(requestedAnswer.status, 200);
        assert.equal((await f.request(answer)).body.requestId, requestedAnswer.body.requestId);
        assert.equal((await f.request({ ...answer, message: "different" })).status, 409);
        const answerReview = await f.approvals.inspect(requestedAnswer.body.requestId);
        assert.ok(answerReview.heldTicket.messageReview.text.includes(questionId));
        assert.ok(answerReview.heldTicket.messageReview.text.includes(answer.message));
        assert.equal((await f.approvals.decide({ requestId: answerReview.requestId, approvalId: answerReview.approval.id,
          decision: "deny" })).state, "denied");
        assert.equal(messageRequests, 1, "operator answer requires a separate approval");
        const read = async () => (await managerCall("list_worker_reports", base)).structuredContent?.reports;
        const reply = (extra = {}) => managerCall("request_prepared_worker_review", { ...base, questionId,
          runId: activeRunId, kind: "message", message: "Proceed with the existing scope.", submissionId: "event_reply_" + randomUUID(), ...extra });
        const ack = (replyId, extra = {}) => workerCall("report_worker", { ...report, phase: "progress", replyId,
          submissionId: "event_question_ack", ...extra });
        f.setSharedReviewOwner(false);
        assert.equal((await managerCall("list_worker_reports", base)).isError, true,
          "the shared Manager needs a live publication proof even for its explicitly granted question read");
        assert.equal((await reply()).isError, true);
        assert.equal(messageRequests, 1, "an unproved manager cannot reach the native message owner");
        f.setSharedReviewOwner(true);
        assert.equal((await read())[0].reply, "unresolved", "A generic queued note is unrelated.");
        assert.equal((await reply({ questionId: "event_foreign_question" })).isError, true);
        assert.equal((await reply({ runId: "22" })).isError, true);
        const deniedReply = await f.approvals.inspect((await reply()).structuredContent.requestId);
        assert.equal((await f.approvals.decide({ requestId: deniedReply.requestId, approvalId: deniedReply.approval.id, decision: "deny" })).state, "denied");
        assert.equal(messageRequests, 1);
        const submissionId = "event_exact_question_reply";
        const submissions = await Promise.all([reply({ submissionId }), reply({ submissionId: "event_concurrent_question_reply" })]);
        const pending = submissions.find(({ isError }) => !isError).structuredContent;
        assert.equal(submissions.filter(({ isError }) => isError).length, 1);
        const repeat = await reply({ submissionId: submissions[0].isError ? "event_concurrent_question_reply" : submissionId });
        assert.equal(repeat.structuredContent.requestId, pending.requestId);
        assert.equal((await ack(pending.requestId)).isError, true);
        const reviewedReply = await f.approvals.inspect(pending.requestId);
        assert.ok(reviewedReply.heldTicket.messageReview.text.includes(questionId));
        assert.ok(reviewedReply.heldTicket.messageReview.text.includes(pending.requestId));
        assert.equal((await f.approvals.decide({ requestId: pending.requestId, approvalId: reviewedReply.approval.id, decision: "approve" })).native.status, "queued");
        assert.equal(sentText, reviewedReply.heldTicket.messageReview.text);
        assert.equal(messageRequests, 2);
        assert.equal((await read())[0].reply, "queued");
        const observePending = f.board.observeReviewedMessage;
        f.board.observeReviewedMessage = admission => {
          f.setSharedReviewOwner(false);
          return observePending(admission);
        };
        assert.equal((await managerCall("list_worker_reports", base)).isError, true,
          "the same shared publication is rechecked after reading delivery");
        f.board.observeReviewedMessage = observePending;
        f.setSharedReviewOwner(true);
        await workerCall("report_worker", { ...report, phase: "progress", submissionId: "event_plain_progress" });
        assert.equal((await read())[0].reply, "queued");
        assert.equal((await f.approvals.inspect(pending.requestId)).heldTicket.messageReview.acknowledgedRunId, undefined);
        assert.equal((await ack(reviewedNote.requestId)).isError, true, "A general note has no scoped answer acknowledgment.");
        const accepted = (await ack(pending.requestId)).structuredContent;
        assert.equal(accepted.event.details.acknowledgesReply, pending.requestId);
        assert.equal((await ack(pending.requestId, { submissionId: "event_retried_question_ack" })).structuredContent.write, "duplicate");
        assert.equal((await read())[0].reply, "worker_acknowledged");
        assert.equal((await questions()).body.questions[0].delivery, "worker_acknowledged");
        assert.equal((await f.request(answer)).status, 409, "a prior reply cannot replace the acknowledged one");
        const delivered = await f.approvals.inspect(pending.requestId);
        assert.equal(delivered.native.status, "queued", "The recorded native state still describes the queue receipt.");
        assert.equal(delivered.heldTicket.messageReview.acknowledgedRunId, activeRunId);
        assert.equal((await f.approvals.list()).find(item => item.requestId === pending.requestId)
          .heldTicket.messageReview.acknowledgedRunId, activeRunId);
        assert.equal((await f.approvals.inspect(deniedReply.requestId)).heldTicket.messageReview.acknowledgedRunId, undefined);
        assert.equal((await f.approvals.inspect(reviewedNote.requestId)).heldTicket.messageReview.acknowledgedRunId, undefined);
        assert.equal((await reply()).isError, true);
        const previousRun = activeRunId;
        activeRunId = "24";
        assert.deepEqual(await read(), []);
        assert.equal((await questions({ runId: previousRun })).status, 409);
        assert.deepEqual((await questions()).body.questions, []);
        assert.equal((await ack(pending.requestId)).isError, true);
        assert.equal((await reply()).isError, true);
        activeRunId = previousRun;
        grants = [{ ...managerGrant, workerControl: [] }];
        await f.configure(grants);
        assert.ok((await managerCall("list_worker_reports", base)).isError);
        assert.equal((await reply()).isError, true);
        assert.equal(messageRequests, 2);
      } finally {
        questionMcp.closeAllConnections();
        await new Promise(resolve => questionMcp.close(resolve));
      }
      const stop = () => resumed.ticketExecutionAction({ kind: "stop", workspaceId, board, nativeId: card,
        runId: activeRunId, submissionId: randomUUID() });
      const denied = await f.approvals.inspect((await stop()).requestId);
      assert.equal(denied.heldTicket.stopRunId, activeRunId);
      assert.equal((await f.approvals.decide({ requestId: denied.requestId, approvalId: denied.approval.id, decision: "deny" })).state, "denied");
      const stale = await f.approvals.inspect((await stop()).requestId);
      stopGeneration++;
      await assert.rejects(f.approvals.decide({ requestId: stale.requestId, approvalId: stale.approval.id, decision: "approve" }),
        { code: "invalidated" });
      assert.equal(stopRequests, 0, "Neither denial nor a stale review reaches the native owner");
      const approved = await f.approvals.inspect((await stop()).requestId);
      const approval = { requestId: approved.requestId, approvalId: approved.approval.id, decision: "approve" };
      const requestedStop = await f.approvals.decide(approval);
      assert.equal(requestedStop.native.status, "stopping");
      await assert.rejects(f.approvals.decide(approval), { code: "already_decided" });
      stopReceipt = { ...stopReceipt, state: "confirmed", outcome: "interrupted" };
      assert.equal((await f.approvals.inspect(approved.requestId)).native.status, "stopped");
      assert.equal(f.store.workerWorktrees.stopRequest(approved.requestId).outcome, "confirmed");
      assert.equal(stopRequests, 1, "Observation and approval replay never send another stop");
    } finally {
      f.board.observePreparedWorktrees = originalObserve;
      f.board.reviewedMessageClaim = originalMessageClaim;
      f.board.observeReviewedMessage = originalObserveMessage;
    }
    phase("verified preview and archival");
    const runId = "22";
    const ticket = { nativeId: card, task: { id: recovered.taskId, title }, status: "done", assignee: recovered.assignee, links: [] };
    const untracked = join(recovered.path, "untracked-result.txt");
    await writeFile(untracked, "The first verification must retain this untracked file.");
    f.board.observePreparedWorktree = async () => ({ taskId: card, status: "done", runId,
      outcome: "completed", workerSettled: true, release: false });
    const boardRefresh = await resumed.retainedTicketExecution(workspaceId, [ticket], await f.approvals.list());
    assert.equal(boardRefresh.views.get(card).worker.stage, "done");
    assert.equal(boardRefresh.views.get(card).worker.runId, runId);
    await until(() => f.store.workerWorktrees.findRequest(requestId)?.record.result?.status === "review_required",
      "Ticket refresh did not start native result verification.", 6_000);
    await rm(untracked);
    const root = join(recovered.source.workspaceRoot, "praxis", "artifacts");
    const artifactDirectory = "worker-app/" + randomUUID();
    const artifacts = join(root, artifactDirectory);
    const reports = join(artifacts, "reports");
    await mkdir(reports, { recursive: true });
    const screenshot = join(reports, "praxis-workstation.png");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64");
    await writeFile(screenshot, png);
    const ownerPid = process.pid;
    await writeFile(join(recovered.path, "marker.txt"), "Reviewed result\n");
    await f.git("-C", recovered.path, "commit", "-am", "Implement reviewed result");
    const workerHead = (await f.git("-C", recovered.path, "rev-parse", "HEAD")).stdout.trim();
    const sourceIdentity = (await workerApplicationSource(recovered, "post_work")).fingerprint;
    const first = f.store.workerWorktrees.findRequest(requestId);
    assert.equal(first.record.result.attempt, 1);
    assert.ok(f.store.workerWorktrees.advance(first, {
      native: { taskId: card, status: "done", runId, outcome: "completed" }, dispatch: "settled", retention: "review",
      result: { runId, attempt: 2, ownerPid, status: "complete", sourceIdentity, detail: "Verified exact retained worker.",
        application: { stage: "post_work", status: "passed", cleanup: "closed", detail: "Owned application verified.",
          sourceIdentity, artifactDirectory, verifiedPreview: { anchor: await gitDirectoryAnchor(artifacts), sha256: hash(png) },
          endpoint: "http://127.0.0.1:12345" } },
    }));
    const reopened = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers);
    try {
      const result = reopened.ticketExecution(workspaceId, [ticket], await f.approvals.list()).get(card);
      assert.deepEqual(result.worker.verification.map(({ attempt, status, previewAvailable }) => [attempt, status, previewAvailable]),
        [[2, "complete", true], [1, "review_required", false]]);
      assert.doesNotMatch(JSON.stringify(result), /127\.0\.0\.1|worker-app\/|artifactDirectory/);
      const input = { kind: "preview", workspaceId, board, nativeId: card, runId, attempt: 2 };
      assert.deepEqual(await reopened.ticketExecutionAction(input), { kind: "preview", pngBase64: png.toString("base64") });
      await assert.rejects(reopened.ticketExecutionAction({ ...input, attempt: 1 }), { code: "not_found" });
      await assert.rejects(reopened.ticketExecutionAction({ ...input, nativeId: "t_1122aa99" }), { code: "not_found" });
      await writeFile(screenshot, Buffer.concat([png, Buffer.from("changed")]));
      await assert.rejects(reopened.ticketExecutionAction(input), { code: "not_found" });
      const databasePath = join(root, "fixture-native-board.sqlite");
      await writeFile(databasePath, "Fixture board identity");
      f.board.prepareReviewedArchive = async (operation, requested) => {
        const scope = { ...requested, board: databasePath };
        return { operation, scope, digest: digestArchiveAdmission(scope) };
      };
      let nativeStatus = "done", archiveReceipt, qualifyArchive;
      f.board.observePreparedWorktree = async () => ({ taskId: card, status: nativeStatus, runId,
        outcome: "completed", workerSettled: true, release: nativeStatus === "archived" });
      f.board.observeReviewedArchive = (admission) => archiveReceipt?.operation === admission.operation &&
        archiveReceipt?.digest === admission.digest ? archiveReceipt : undefined;
      f.board.archiveReviewedRun = async ({ operation, digest, scope }, authorize) => {
        await qualifyArchive?.();
        await authorize?.();
        assert.equal(nativeStatus, "done");
        nativeStatus = "archived";
        archiveReceipt = { operation, digest, approval: scope.approval, card, run: scope.run, archived: "archived" };
        return { uncertain: "Fixture lost the response after archive." };
      };
      const archive = () => reopened.ticketExecutionAction({ kind: "archive", workspaceId, board, nativeId: card, runId, submissionId: randomUUID() });
      const denied = await f.approvals.inspect((await archive()).requestId);
      assert.equal(denied.heldTicket.archiveRunId, runId);
      assert.equal((await f.approvals.decide({ requestId: denied.requestId, approvalId: denied.approval.id, decision: "deny" })).state, "denied");
      assert.equal(nativeStatus, "done");
      const stale = await f.approvals.inspect((await archive()).requestId);
      nativeStatus = "running";
      await assert.rejects(f.approvals.decide({ requestId: stale.requestId, approvalId: stale.approval.id, decision: "approve" }),
        { code: "invalidated" });
      assert.equal(archiveReceipt, undefined);
      nativeStatus = "done";
      const changed = await f.approvals.inspect((await archive()).requestId);
      qualifyArchive = async () => { await f.addWorkspace("Workspace selected during owner qualification"); };
      try {
        await assert.rejects(f.approvals.decide({ requestId: changed.requestId, approvalId: changed.approval.id, decision: "approve" }),
          { code: "not_found" });
        assert.equal(nativeStatus, "done", "stale scope cannot archive the board card");
        assert.equal(archiveReceipt, undefined);
      } finally {
        qualifyArchive = undefined;
        f.store.workspaces.select(workspaceId);
      }
      assert.equal((await f.approvals.inspect(changed.requestId)).state, "invalidated");
      const approved = await f.approvals.inspect((await archive()).requestId);
      assert.equal((await f.approvals.decide({ requestId: approved.requestId, approvalId: approved.approval.id, decision: "approve" })).state, "resolved");
      assert.equal(nativeStatus, "archived");
      assert.equal((await f.approvals.inspect(approved.requestId)).state, "resolved");
      assert.deepEqual(reopened.ticketExecution(workspaceId, [ticket], await f.approvals.list()).get(card).worker.archiveReceipt, archiveReceipt);
      f.board.readIntake = () => ({ ...ticket, status: "archived" });
      const retained = await reopened.retainedTicketExecution(workspaceId, [], await f.approvals.list());
      assert.deepEqual(retained.tasks.map(({ nativeId, status }) => [nativeId, status]), [[card, "archived"]]);
      assert.equal(retained.views.get(card).worker.stage, "archived");
      assert.deepEqual(retained.views.get(card).worker.archiveReceipt, archiveReceipt);
      assert.equal((await readFile(join(recovered.path, "marker.txt"), "utf8")).trim(), "Reviewed result");
      phase("merge proof, cleanup and restart");
      await f.git("merge", "--no-ff", "-m", "Merge reviewed Worker result", workerHead);
      const mergeCommit = (await f.git("rev-parse", "HEAD")).stdout.trim();
      const branch = (await f.git("symbolic-ref", "HEAD")).stdout.trim();
      const release = { kind: "release_merged", workspaceId, board, nativeId: card, runId,
        submissionId: randomUUID(), mergeCommit, destinationRef: branch };
      await assert.rejects(reopened.ticketExecutionAction({ ...release, runId: "23" }), { code: "invalidated" });
      await assert.rejects(reopened.ticketExecutionAction({ ...release, mergeCommit: workerHead }), { code: "unavailable" });
      await f.git("branch", "unmerged-destination", mergeCommit + "^1");
      await assert.rejects(reopened.ticketExecutionAction({ ...release, destinationRef: "refs/heads/unmerged-destination" }),
        { code: "unavailable" });
      const dirty = join(recovered.path, "keep-after-merge.txt");
      await writeFile(dirty, "Unreviewed local file.");
      await assert.rejects(reopened.ticketExecutionAction(release), { code: "unavailable" });
      assert.equal(await readFile(dirty, "utf8"), "Unreviewed local file.");
      await rm(dirty);
      const reflog = (await f.git("-C", recovered.path, "rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD")).stdout.trim();
      const originalLog = await readFile(reflog);
      await f.git("-C", recovered.path, "commit", "--allow-empty", "-m", "Unmerged intermediate Worker commit");
      const hidden = (await f.git("-C", recovered.path, "rev-parse", "HEAD")).stdout.trim();
      await f.git("-C", recovered.path, "reset", "--hard", workerHead);
      await f.git("-C", recovered.path, "reflog", "delete", "HEAD@{1}");
      assert.doesNotMatch((await f.git("-C", recovered.path, "reflog", "show", "--format=%H", "HEAD")).stdout, new RegExp(hidden));
      assert.match(await readFile(reflog, "utf8"), new RegExp(`^${hidden} `, "m"));
      await assert.rejects(reopened.ticketExecutionAction(release), { code: "unavailable" });
      await writeFile(reflog, originalLog);
      const repositoryGit = (await f.git("rev-parse", "--absolute-git-dir")).stdout.trim();
      await writeFile(join(repositoryGit, "info", "exclude"), "dist/\n");
      const lateDirectory = join(recovered.path, "dist");
      const lateFile = join(lateDirectory, "late-retained.txt");
      let nativeReads = 0;
      const observeArchived = f.board.observePreparedWorktree;
      f.board.observePreparedWorktree = async (...args) => {
        if (++nativeReads === 3) {
          await mkdir(lateDirectory, { recursive: true });
          await writeFile(lateFile, "Ignored file arrived during the final native release read.");
          assert.match((await f.git("-C", recovered.path, "status", "--short", "--ignored")).stdout, /^!! dist\//m);
        }
        return observeArchived(...args);
      };
      try {
        const heldRelease = await reopened.ticketExecutionAction(release);
        assert.notEqual(heldRelease.retention, "removed", "Late ignored work prevents the physical removal.");
        assert.equal(await readFile(lateFile, "utf8"), "Ignored file arrived during the final native release read.");
      } finally { f.board.observePreparedWorktree = observeArchived; }
      await rm(lateFile);
      await rmdir(lateDirectory);
      const released = await reopened.ticketExecutionAction(release);
      assert.deepEqual(released, { kind: "release_merged", releaseId: release.submissionId, retention: "removed" });
      await assert.rejects(lstat(recovered.path), { code: "ENOENT" });
      assert.equal((await readFile(join(recovered.source.path, "marker.txt"), "utf8")).trim(), "Reviewed result");
      assert.deepEqual(await reopened.ticketExecutionAction(release), released);
      const restarted = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers);
      try {
        assert.deepEqual(await restarted.ticketExecutionAction(release), released);
        const history = await restarted.retainedTicketExecution(workspaceId, [], await f.approvals.list());
        assert.deepEqual(history.views.get(card).worker.archiveReceipt, archiveReceipt);
        assert.deepEqual(history.views.get(card).worker.mergedRelease, { releaseId: release.submissionId,
          mergeCommit, destinationRef: branch });
        assert.equal(history.views.get(card).worker.retention, "removed");
        assert.deepEqual(await readFile(screenshot), Buffer.concat([png, Buffer.from("changed")]));
      } finally { restarted.close(); }
    } finally { reopened.close(); }
  } finally { resumed.close(); }
  phase();
});

test("Daily plan qualifies two named lanes without changing the Manager profile", { timeout: 55_000 }, async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  assert.equal((await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name })).status, 200);
  const board = f.board.intakeBoard = "four-ticket-board";
  f.board.forecastBoard = "default";
  const revision = (await f.git("rev-parse", "HEAD")).stdout.trim();
  const held = new Map();
  f.board.readIntake = (key, expected) => {
    const item = held.get(key);
    if (!item) return;
    return { nativeId: item.card, status: item.status ?? "blocked", assignee: item.assignee ?? null, started: Boolean(item.runId),
      contentMatches: expected?.title === item.title && expected.body === item.requirements };
  };
  const tickets = ["A", "B", "C", "D"].map((letter, index) => {
    const nativeId = "t_aabb123" + index;
    const input = { workspaceId, requestId: "four-ticket-" + letter, title: "Ticket " + letter,
      requirements: "Keep the approved " + letter + " scope." };
    const { id } = f.store.ticketIntake.reserve(board, input);
    assert.ok(f.store.ticketIntake.bind(id, nativeId, true));
    held.set(id, { ...input, card: nativeId });
    return { ticketId: board + ":" + nativeId, repositoryId: f.payload.repositoryId, checkoutId: f.payload.checkoutId,
      base: f.payload.base, revision, paths: [letter + ".txt"], acceptance: ["Preserve the selected source."],
      priority: 10 - index, minutes: 3, costMicros: 50 };
  });
  tickets[2].contracts = ["shared-check"];
  tickets[2].integrationGates = [tickets[0].ticketId];
  tickets[0].contracts = ["shared-check"];
  const config = {
    version: 2, enabled: true, workspaceId, zone: "UTC", opensAt: new Date(Date.now() - 60_000).toISOString(),
    closesAt: new Date(Date.now() + 60 * 60_000).toISOString(), lanes: [f.profile.name, f.second.name],
    budget: { period: "four-ticket-day", currency: "USD", allowanceMicros: 500 }, tickets,
  };
  const configurePlan = () => writeFile(join(dirname(f.database), "daily-plan-dispatch.json"), JSON.stringify(config));
  const readPlan = () => f.runtime.dailyDispatchPreview(() => {});
  await configurePlan();
  const preview = await readPlan();
  assert.ok(preview?.enabled);
  assert.deepEqual(preview.opportunities.map(draft => draft.planned.hold.ticketId).sort(),
    [tickets[0].ticketId, tickets[1].ticketId].sort());
  assert.deepEqual(preview.opportunities.map(draft => draft.planned.hold.workerId).sort(), [f.profile.name, f.second.name].sort());
  const gated = preview.view.tickets.find(ticket => ticket.title === "Ticket C");
  assert.equal(gated.blocker, tickets[0].ticketId);
  assert.match(gated.reason, /Integration evidence required/);
  assert.equal(preview.view.journal.at(-1).revision, 1);
  assert.equal((await readPlan()).view.journal.at(-1).revision, 1);
  const forecast = {
    schemaVersion: 1, identity: { board: "default", cardId: "t_aabb1230" }, dimensions: null,
    createdAt: new Date().toISOString(), ranges: { elapsedMinutes: { low: 5, high: 6 } },
    confidence: "provisional", basis: "Controlled operator forecast revision.", comparableCount: 0, cost: { kind: "subscription" },
  };
  f.store.ticketForecasts.append({ ...forecast, identity: { ...forecast.identity, board: "unrelated" } });
  assert.equal((await readPlan()).view.journal.at(-1).revision, 1);
  f.store.ticketForecasts.append(forecast);
  await t.test("review authority fences writes after asynchronous profile qualification", async () => {
    const lookup = f.workers.qualify;
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    f.workers.qualify = async (...input) => { started.resolve(); await resume.promise; return lookup(...input); };
    const unwritable = f.runtime.dailyDispatchPreview(() => { throw Error("Authority changed."); });
    await started.promise;
    resume.resolve();
    await assert.rejects(unwritable, error => (error.cause ?? error).message === "Authority changed.");
    f.workers.qualify = lookup;
    const db = new DatabaseSync(f.database, { readOnly: true });
    try { assert.equal(db.prepare("SELECT max(revision) AS latest FROM daily_plan_journal").get().latest, 1); }
    finally { db.close(); }
    assert.equal((await f.runtime.dailyDispatchPreview()).view.journal, undefined);
  });
  const revised = await readPlan();
  assert.equal(revised.view.journal.at(-1).revision, 2);
  assert.match(revised.view.tickets.find(ticket => ticket.title === "Ticket A").revised, /5–6.*subscription/);
  assert.notEqual(revised.opportunities.find(draft => draft.objective === "Ticket A").planned.previewId,
    preview.opportunities.find(draft => draft.objective === "Ticket A").planned.previewId);
  assert.equal(revised.opportunities.find(draft => draft.objective === "Ticket B").planned.previewId,
    preview.opportunities.find(draft => draft.objective === "Ticket B").planned.previewId);
  await t.test("a different unpriced worker cannot waive the approved lane budget", async () => {
    f.store.ticketForecasts.append({ ...forecast, cost: { kind: "local" } });
    const unpriced = await readPlan();
    assert.equal(unpriced.opportunities.find(draft => draft.objective === "Ticket A").planned.hold.budget.micros, 50);
  });
  f.store.ticketForecasts.append(forecast);
  const currentForecast = await readPlan();
  await t.test("a lower shared allowance pauses only an offer that no longer fits", async () => {
    tickets[1].costMicros = 75;
    await configurePlan();
    const spacious = await readPlan();
    const A = spacious.opportunities.find(draft => draft.objective === "Ticket A");
    const B = spacious.opportunities.find(draft => draft.objective === "Ticket B");
    config.budget.allowanceMicros = 60;
    await configurePlan();
    assert.doesNotThrow(() => f.runtime.confirmDailyDispatch(A));
    assert.throws(() => f.runtime.confirmDailyDispatch(B), { code: "invalidated" });
    config.budget.allowanceMicros = 500;
    tickets[1].costMicros = 50;
    await configurePlan();
  });
  assert.throws(() => f.runtime.confirmDailyDispatch(preview.opportunities.find(draft => draft.objective === "Ticket A")),
    { code: "invalidated" });
  assert.equal(f.store.managerDelegations.profile(workspaceId).identity, f.profile.identity);
  assert.deepEqual(f.board.submissions, []);

  const starts = [];
  let nativeClock = Date.now();
  const checkoutIdentity = "a".repeat(16) + ":" + "b".repeat(32);
  f.board.triageOwner = { preparedCapability: async () => ({ available: true }), checkoutIdentity: async () => checkoutIdentity };
  f.board.prepareHeldCardAdoption = async (operation, requested) => {
    const scope = { ...requested, board: join(dirname(f.database), "fixture-replan.sqlite") };
    return { operation, scope, digest: hash(JSON.stringify(scope)) };
  };
  f.board.adoptPreparedWorktree = async ({ scope }) => {
    const item = held.get(scope.intakeKey);
    assert.equal(item.card, scope.card);
    assert.equal(item.status, undefined);
    item.assignee = scope.receiver;
    item.status = "running";
    item.runId = String((starts.length + 1) * 10);
    item.startedAt = new Date(++nativeClock).toISOString();
    starts.push({ card: item.card, lane: item.assignee, path: scope.checkout });
    return { card: item.card, released: "running" };
  };
  const observed = scoped => {
    const item = [...held.values()].find(record => record.card === scoped.adoption?.card);
    if (!item?.runId) return;
    return { taskId: item.card, runId: item.runId, status: item.status, workerSettled: ["done", "blocked"].includes(item.status),
      attempts: [...item.priorAttempts ?? [], { runId: item.runId, startedAt: item.startedAt, endedAt: item.endedAt }],
      outcome: item.status === "done" ? "completed" : item.outcome ?? "unknown", release: false };
  };
  f.board.observePreparedWorktree = async scoped => observed(scoped);
  f.board.observePreparedWorktrees = scopes => new Map(scopes.map(scoped => [scoped.key, observed(scoped)]));

  const ask = async draft => {
    const { planned, revision, profile: _profile, ...scope } = draft;
    const receipt = await createDailyPlanDelegation(scope, planned, revision, randomUUID(), f.store, f.database,
      () => f.runtime.confirmDailyDispatch(draft),
      { workers: f.workers, reviewHeldTicket: (id, ticket) => f.runtime.reviewHeldTicket(id, ticket) });
    const activity = await f.approvals.inspect(receipt.requestId);
    assert.equal(activity.state, "attention");
    return { receipt, activity };
  };
  const approve = async ({ receipt, activity }) => {
    const result = await f.approvals.decide({ requestId: receipt.requestId, approvalId: activity.approval.id, decision: "approve" });
    assert.equal(result.state, "resolved");
    return f.store.workerWorktrees.findRequest(receipt.requestId).record;
  };
  const pick = (snapshot, letter) => snapshot.opportunities.find(draft => draft.objective === "Ticket " + letter);
  const A = await ask(pick(currentForecast, "A"));
  const B = await ask(pick(preview, "B"));
  assert.deepEqual(starts, []);
  const first = await approve(A);
  const second = await approve(B);
  assert.equal(first.native.taskId, starts[0].card);
  assert.equal(second.native.taskId, starts[1].card);
  assert.notEqual(await realpath(first.path), await realpath(second.path));
  assert.notEqual(first.assignee, second.assignee);
  assert.equal(f.store.managerDelegations.profile(workspaceId).identity, f.profile.identity);
  assert.equal((await f.runtime.dailyDispatchPreview()).opportunities.length, 0);

  await t.test("reviewed resume preserves the Daily plan lane that differs from the Manager default", async () => {
    const worker = [first, second].find(entry => entry.assignee !== f.profile.name);
    assert.ok(worker);
    const item = held.get(worker.adoption.intakeKey);
    const boardPath = join(dirname(f.database), "fixture-replan.sqlite");
    await writeFile(boardPath, "", { flag: "wx" });
    const { dev, ino } = await lstat(boardPath, { bigint: true });
    const priorObserve = f.board.observePreparedWorktree;
    const owner = f.board.triageOwner;
    f.board.triageOwner = { ...owner, recoveryCapability: async () => ({
      available: true, capability: "conditional-triage-v3", binding: "6".repeat(64),
      board: [boardPath, dev.toString(), ino.toString()],
    }) };
    f.board.observePreparedWorktree = async scope => {
      if (scope.key !== worker.id) return priorObserve(scope);
      return { ...observed(scope), status: "triage", workerSettled: true, blockLoop: true, outcome: "failed",
        triage: { boardPath, title: item.title, body: item.requirements, reason: "Exact lane needs recovery",
          blockKind: "transient", maxRetries: 1 } };
    };
    try {
      const request = await f.request({ kind: "request_resume", workspaceId, requestId: worker.requestId, runId: item.runId,
        submissionId: randomUUID(), guidance: "Review the original held lane." });
      assert.equal(request.status, 200);
      const review = await f.approvals.inspect(request.body.resumeRequestId);
      assert.equal(review.state, "attention");
      assert.equal(review.resumeReview.role, worker.assignee);
      assert.equal(f.store.managerDelegations.profile(workspaceId).identity, f.profile.identity);
      assert.equal((await f.approvals.decide({ requestId: review.requestId, approvalId: review.approval.id, decision: "deny" })).state, "denied");
    } finally {
      f.board.observePreparedWorktree = priorObserve;
      f.board.triageOwner = owner;
    }
  });

  const finish = async worker => {
    const item = held.get(worker.adoption.intakeKey);
    item.status = "done";
    item.endedAt = new Date(++nativeClock).toISOString();
    await f.runtime.refreshDailyDispatch();
    assert.equal(f.store.dailyPlanReservations.get(worker.requestId).proof.disposition, "completed");
  };
  await finish(second);
  tickets[3].paths = ["A.txt"];
  await configurePlan();
  const expanded = await readPlan();
  assert.equal(pick(expanded, "D"), undefined);
  assert.match(expanded.view.tickets.find(ticket => ticket.title === "Ticket D").reason, /holds a.txt/);
  assert.ok(expanded.view.journal.at(-1).changes.some(change => change.title === "Ticket D" && change.causes.includes("Proposed scope changed")));
  tickets[3].paths = ["D.txt"];
  config.budget.allowanceMicros = 120;
  await configurePlan();
  const budgetWait = await f.runtime.dailyDispatchPreview();
  assert.equal(pick(budgetWait, "D"), undefined);
  assert.match(budgetWait.view.tickets.find(ticket => ticket.title === "Ticket D").reason, /Insufficient remaining budget/);
  assert.equal(held.get(first.adoption.intakeKey).status, "running");
  config.budget.allowanceMicros = 500;
  await configurePlan();
  const backfill = await f.runtime.dailyDispatchPreview();
  assert.equal(pick(backfill, "D").planned.hold.workerId, second.assignee);
  assert.equal(pick(backfill, "C"), undefined);
  const fourth = await approve(await ask(pick(backfill, "D")));
  assert.equal(fourth.assignee, second.assignee);
  assert.equal(held.get(first.adoption.intakeKey).status, "running");

  await t.test("hold a retry until the exact failed run is terminal and release only its lane", async () => {
    const item = held.get(fourth.adoption.intakeKey);
    item.outcome = "failed";
    item.priorAttempts = [{ runId: "29", startedAt: item.startedAt, endedAt: new Date(++nativeClock).toISOString() }];
    item.startedAt = new Date(++nativeClock).toISOString();
    item.endedAt = new Date(++nativeClock).toISOString();
    item.status = "ready";
    await f.runtime.refreshDailyDispatch();
    assert.notEqual(f.store.dailyPlanReservations.get(fourth.requestId).phase, "reconciled");
    item.status = "blocked";
    await f.runtime.refreshDailyDispatch();
    const saved = f.store.dailyPlanReservations.get(fourth.requestId);
    assert.equal(saved.phase, "reconciled");
    assert.equal(saved.proof.native.outcome, "failed");
    assert.deepEqual(saved.proof.native.priorAttempts, item.priorAttempts);
    const failure = await readPlan();
    assert.match(failure.view.tickets.find(ticket => ticket.title === "Ticket D").reason, /settled with a failure/);
    assert.ok(failure.view.journal.at(-1).changes.some(change => change.title === "Ticket D"));
    assert.equal(pick(failure, "C"), undefined);
    assert.equal(f.store.dailyPlanReservations.occupancy("four-ticket-day", "USD").spent, 150n);
    assert.equal(held.get(first.adoption.intakeKey).status, "running");
  });

  await finish(first);
  const verification = await until(() => {
    const current = f.store.workerWorktrees.findRequest(first.requestId);
    return current.record.result?.status === "review_required" && current;
  }, "The retained application verification did not finish its fixture review.");
  const failedReview = await f.runtime.dailyDispatchPreview();
  assert.equal(pick(failedReview, "C"), undefined);
  assert.match(failedReview.view.tickets.find(ticket => ticket.title === "Ticket C").reason, /Verification for Ticket A needs review/);
  assert.ok(f.store.workerWorktrees.advance(verification, { result: { ...verification.record.result,
    status: "complete", sourceIdentity: "f".repeat(64), detail: "The exact retained run passed." } }));
  const released = await f.runtime.dailyDispatchPreview();
  assert.equal(pick(released, "C").planned.hold.workerId, first.assignee);
  const third = await approve(await ask(pick(released, "C")));
  assert.equal(third.assignee, first.assignee);
  assert.equal(new Set(starts.map(start => start.card)).size, 4);
  assert.equal(new Set(starts.map(start => start.path)).size, 4);
  await f.runtime.refreshDailyDispatch();
  const timeline = (await f.runtime.dailyDispatchPreview()).view.timeline;
  assert.deepEqual(timeline.map(run => [run.title, run.runId]), [
    ["Ticket A", "10"], ["Ticket B", "20"], ["Ticket D", "29"], ["Ticket D", "30"], ["Ticket C", "40"],
  ]);
  assert.ok(timeline[0].startedAt < timeline[1].startedAt && timeline[1].startedAt < timeline[0].endedAt);
  assert.ok(timeline[1].endedAt < timeline[2].startedAt && timeline[1].endedAt < timeline[0].endedAt);
});

test("exact briefing consent reuses one existing held-card Activity review across restart", { timeout: 30_000 }, async (t) => {
  let cleanup;
  t.after(() => cleanup?.());
  const f = await fixture(t);
  const { workspaceId, board } = f;
  const root = f.store.workspaces.requireSelected(workspaceId).root;
  for (const name of ["cache", "knowledge", "state", "artifacts"]) await mkdir(join(root, "praxis", name));
  board.intakeBoard = "fixture-intake-board";
  const nativeId = "t_aabb1234";
  const title = "Review approved plan marker";
  const requirements = "Keep the exact original ticket.";
  const { id: intakeKey } = f.store.ticketIntake.reserve(board.intakeBoard, { workspaceId, requestId: "intake-briefing", title, requirements });
  assert.ok(f.store.ticketIntake.bind(intakeKey, nativeId, true));
  board.triageOwner = {
    preparedCapability: async () => ({ available: true }), checkoutIdentity: async () => "a".repeat(16) + ":" + "b".repeat(32),
  };
  board.readIntake = (key, expected) => key === intakeKey ? {
    nativeId, status: "blocked", assignee: null, started: false, task: { id: "task_original_held", title },
    contentMatches: expected?.title === title && expected.body === requirements,
  } : undefined;
  assert.equal((await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name })).status, 200);
  const revision = (await f.git("rev-parse", "HEAD")).stdout.trim();
  const planPath = join(dirname(f.database), "daily-plan-dispatch.json");
  const plan = { version: 1, enabled: true, workspaceId, zone: "UTC", opensAt: new Date(Date.now() - 60_000).toISOString(),
    closesAt: new Date(Date.now() + 60 * 60_000).toISOString(), lane: f.profile.name,
    budget: { period: "fixture-local-day", currency: "USD", allowanceMicros: 5000 },
    tickets: [{ ticketId: board.intakeBoard + ":" + nativeId, repositoryId: f.payload.repositoryId, checkoutId: f.payload.checkoutId,
      base: f.payload.base, revision, paths: ["marker.txt"], acceptance: ["Preserve the original scope."],
      priority: 1, minutes: 1, costMicros: 2500 }] };
  await writeFile(planPath, JSON.stringify(plan));
  const settings = process.env.PRAXIS_CONFIG_FILE;
  await writeFile(join(dirname(settings), "manager-briefing.json"), JSON.stringify(
    { version: 1, workspaceId, zone: "Europe/Mariehamn", afterDayChange: false, inactivityMinutes: 20 }));
  const profile = "praxis-manager";
  const gateway = "http://127.0.0.1:9/p/" + profile;
  const gatewayKey = "fixture-briefing-manager-key";
  const principalId = "principal_briefing_manager";
  const managerGrant = { principalId, tokenDigest: "a".repeat(64), taskIds: [], sessions: [], actionKinds: [] };
  const replacedGrant = { ...managerGrant, tokenDigest: "c".repeat(64) };
  const unrelated = { ...managerGrant, principalId: "principal_unrelated_reader", tokenDigest: "e".repeat(64) };
  await f.configure([managerGrant]);
  const savedPrincipal = process.env.PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID;
  process.env.PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID = principalId;
  const savedOrigin = process.env.PRAXIS_HERMES_ORIGIN;
  const savedKey = process.env.PRAXIS_HERMES_API_KEY;
  process.env.PRAXIS_HERMES_ORIGIN = gateway;
  process.env.PRAXIS_HERMES_API_KEY = gatewayKey;
  const workspaces = workspaceRoutesFromEnv();
  let host;
  cleanup = async () => {
    await host?.close();
    workspaces.close();
    if (savedOrigin === undefined) delete process.env.PRAXIS_HERMES_ORIGIN;
    else process.env.PRAXIS_HERMES_ORIGIN = savedOrigin;
    if (savedKey === undefined) delete process.env.PRAXIS_HERMES_API_KEY;
    else process.env.PRAXIS_HERMES_API_KEY = savedKey;
    if (savedPrincipal === undefined) delete process.env.PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID;
    else process.env.PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID = savedPrincipal;
  };
  const initialScope = await workspaces.resetScope();
  const ledger = new ManagerConversation(settings + ".manager.sqlite", profile);
  const sessionId = ledger.current().id;
  const briefingScope = { workspaceId, anchor: initialScope.binding };
  const last = { schemaVersion: 1, taskId: "task_foreground_manager", sessionId, runId: "run_briefing_fixture" };
  ledger.beginTurn(sessionId, "prior", "Prior fixture activity", briefingScope);
  ledger.recordRun("prior", last, briefingScope, Date.now() - 3_600_000);
  ledger.settleRun(last);
  let beforeReview;
  const open = async () => {
    const overview = await overviewRoutesFromEnv(undefined, undefined, undefined, {
      preview: () => f.runtime.dailyDispatchPreview(),
      confirm: (draft) => f.runtime.confirmDailyDispatch(draft),
      request: ({ planned, revision, profile: _profile, ...draft }, submissionId, store, database, verify, commit) =>
        createDailyPlanDelegation(draft, planned, revision, submissionId, store, database, verify, {
          workers: f.workers, reviewHeldTicket: (id, ticket) => f.runtime.reviewHeldTicket(id, ticket),
        }, commit),
    });
    const briefing = new ManagerBriefing(settings, {
      async scope() {
        const { binding, handover, verify } = await workspaces.resetScope();
        return { workspaceId: handover.workspaceId, anchor: binding, repositoryCount: handover.repositories,
          initialization: handover.initialization, verify };
      },
      preview: () => f.runtime.dailyDispatchPreview(),
      review: {
        ...overview.briefingReview,
        async request(...args) {
          await beforeReview?.();
          return overview.briefingReview.request(...args);
        },
      },
    });
    const foreground = managerForegroundFromEnv(settings, undefined, undefined, undefined, undefined, undefined, workspaces.resetScope, undefined, briefing);
    const server = createServer(async (request, response) => {
      if (!await foreground.serve(request, response)) response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
      origin: "http://127.0.0.1:" + server.address().port,
      async close() {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        overview.close();
      },
    };
  };
  host = await open();
  const request = (path, body) => fetch(host.origin + path, { method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${f.operator}`, origin: host.origin, "content-type": "application/json" },
    body: JSON.stringify(body) });
  const proposal = async () => (await (await request("/api/manager/briefing")).json()).proposal;
  const input = ({ proposalId, previewId, generation }) => ({ decision: "yes", proposalId, previewId, generation });
  const consent = (body) => request("/api/manager/briefing/confirm", body);
  const before = await proposal();
  assert.equal(before.ticketId, board.intakeBoard + ":" + nativeId);
  assert.equal((await consent({ ...input(before), generation: "0".repeat(64) })).status, 409);
  const reset = await foregroundResetScope(settings, profile,
    createHash("sha256").update(gateway).update("\0").update(gatewayKey).digest("hex"), workspaces.resetScope);
  assert.equal(ledger.reset({ key: "fresh-review", generation: before.generation }, reset).kind, "completed");
  assert.equal((await consent(input(before))).status, 409);

  const current = await proposal();
  await writeFile(planPath, JSON.stringify({ ...plan, closesAt: new Date(Date.now() - 1_000).toISOString() }));
  assert.equal((await consent(input(current))).status, 409);
  await writeFile(planPath, JSON.stringify(plan));
  const originalAuthority = input(await proposal());
  await f.configure([managerGrant, unrelated]);
  assert.deepEqual(input(await proposal()), originalAuthority, "Unrelated grants leave the displayed proposal unchanged");
  await f.configure([replacedGrant, unrelated]);
  assert.equal((await consent(originalAuthority)).status, 409, "The old proposal cannot authorize a review under a replaced Manager grant");
  assert.equal(f.store.managerDelegations.forWorkspace(workspaceId).length, 0);
  const replacement = input(await proposal());
  assert.notEqual(replacement.proposalId, originalAuthority.proposalId);
  await f.configure([unrelated]);
  assert.equal(await proposal(), null, "A removed named Manager grant cannot offer a fresh approval");
  assert.equal((await consent(replacement)).status, 409);
  await f.configure([replacedGrant, unrelated]);
  beforeReview = () => f.configure([managerGrant, unrelated]);
  assert.equal((await consent(replacement)).status, 409, "A Manager grant replaced during admission cannot create Activity");
  assert.equal(f.store.managerDelegations.forWorkspace(workspaceId).length, 0);
  beforeReview = undefined;
  await f.configure([replacedGrant, unrelated]);
  const exact = input(await proposal());
  const responses = await Promise.all([consent(exact), consent(exact)]);
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  const accepted = await responses[0].json();
  assert.deepEqual(await responses[1].json(), accepted);
  assert.equal(f.store.managerDelegations.forWorkspace(workspaceId).length, 1);
  const review = await f.approvals.inspect(accepted.requestId);
  assert.equal(review.state, "attention");
  assert.equal(review.heldTicket.title, title);
  assert.equal(f.store.dailyPlanReservations.get(accepted.requestId), undefined);
  assert.deepEqual(board.submissions, []);
  await host.close();
  host = await open();
  await f.configure([{ ...replacedGrant, tokenDigest: "d".repeat(64) }, unrelated]);
  assert.deepEqual(await (await consent(exact)).json(), accepted, "An already committed receipt replays after replacement without another request");
  assert.equal(f.store.managerDelegations.forWorkspace(workspaceId).length, 1);
});

test("Daily plan approval holds one native dispatch through loss and restart", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  const revision = (await f.git("rev-parse", "HEAD")).stdout.trim();
  const board = f.board.intakeBoard = "fixture-intake-board";
  const nativeId = "t_aabb1234";
  const title = "Review approved plan marker";
  const requirements = "Keep the exact original ticket.";
  const { id: intakeKey } = f.store.ticketIntake.reserve(board, { workspaceId, requestId: "intake-pax-35", title, requirements });
  assert.ok(f.store.ticketIntake.bind(intakeKey, nativeId, true));
  const secondId = "t_aabb1235";
  const secondTitle = "Wait for the already reserved lane";
  const secondHold = f.store.ticketIntake.reserve(board, { workspaceId, requestId: "next-pax-35-ticket", title: secondTitle, requirements });
  assert.ok(f.store.ticketIntake.bind(secondHold.id, secondId, true));
  const ownerIdentity = "a".repeat(16) + ":" + "b".repeat(32);
  f.board.triageOwner = {
    preparedCapability: async () => ({ available: true }), checkoutIdentity: async () => ownerIdentity,
  };
  let nativeStatus = "blocked", releases = 0;
  f.board.readIntake = (key, expected) => key === secondHold.id
    ? { nativeId: secondId, status: "blocked", assignee: null, started: false, task: { id: "task_second_held", title: secondTitle },
      contentMatches: expected?.title === secondTitle && expected.body === requirements }
    : { nativeId, status: nativeStatus, assignee: releases ? f.profile.name : null,
      started: nativeStatus === "done", task: { id: "task_original_held", title },
      contentMatches: expected?.title === title && expected.body === requirements };
  assert.equal((await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name })).status, 200);
  const planPath = join(dirname(f.database), "daily-plan-dispatch.json");
  const config = { version: 1, enabled: false, workspaceId, zone: "UTC", opensAt: new Date(Date.now() - 60_000).toISOString(),
    closesAt: new Date(Date.now() + 60 * 60_000).toISOString(), lane: f.profile.name,
    budget: { period: "fixture-local-day", currency: "USD", allowanceMicros: 5000 },
    tickets: [{ ticketId: board + ":" + nativeId, repositoryId: f.payload.repositoryId, checkoutId: f.payload.checkoutId,
      base: f.payload.base, revision, paths: ["marker.txt"], acceptance: ["Preserve the original scope."],
      priority: 1, minutes: 1, costMicros: 2500 }] };
  config.tickets.push({ ...config.tickets[0], ticketId: board + ":" + secondId, priority: 0 });
  await writeFile(planPath, JSON.stringify(config));
  assert.deepEqual((await f.runtime.dailyDispatchPreview()).opportunities, []);
  assert.equal(releases, 0);
  await writeFile(planPath, JSON.stringify({ ...config, enabled: true }));
  const [draft] = (await f.runtime.dailyDispatchPreview()).opportunities;
  assert.ok(draft);
  assert.equal(draft.heldTicket.nativeId, nativeId);
  const submit = (submissionId) => {
    const { planned, revision, profile: _profile, ...scope } = draft;
    return createDailyPlanDelegation(scope, planned, revision, submissionId, f.store, f.database, () => {},
      { workers: f.workers, reviewHeldTicket: (id, ticket) => f.runtime.reviewHeldTicket(id, ticket) });
  };
  const denial = await submit(randomUUID());
  const deniedReview = await f.approvals.inspect(denial.requestId);
  assert.equal((await f.approvals.decide({ requestId: denial.requestId, approvalId: deniedReview.approval.id, decision: "deny" })).state, "denied");
  assert.equal(f.store.dailyPlanReservations.get(denial.requestId), undefined);
  assert.equal(releases, 0);

  const stale = await submit(randomUUID());
  const staleReview = await f.approvals.inspect(stale.requestId);
  assert.equal(staleReview.state, "attention");
  assert.equal(staleReview.heldTicket.plan.lane, f.profile.name);
  assert.equal(staleReview.heldTicket.plan.ceiling, "USD 0.002500");
  await writeFile(planPath, JSON.stringify({ ...config, enabled: true, budget: { ...config.budget, allowanceMicros: 6000 } }));
  await assert.rejects(f.approvals.decide({ requestId: stale.requestId, approvalId: staleReview.approval.id, decision: "approve" }),
    { code: "invalidated" });
  assert.equal((await f.approvals.inspect(stale.requestId)).state, "invalidated");
  assert.equal(f.store.dailyPlanReservations.get(stale.requestId), undefined);
  assert.equal(releases, 0);
  await writeFile(planPath, JSON.stringify({ ...config, enabled: true }));

  f.board.prepareHeldCardAdoption = async (operation, requested) => {
    const scope = { ...requested, board: join(dirname(f.database), "fixture-native.sqlite") };
    return { operation, scope, digest: "d".repeat(64) };
  };
  const interrupted = await submit(randomUUID());
  const interruptedReview = await f.approvals.inspect(interrupted.requestId);
  const fault = new DatabaseSync(f.database);
  try {
    fault.exec(`CREATE TRIGGER interrupt_daily_plan BEFORE UPDATE ON worker_worktree
      WHEN json_extract(NEW.payload,'$.dispatch')='submitting'
      BEGIN SELECT RAISE(ABORT,'interrupted host claim'); END`);
    const result = await f.approvals.decide({ requestId: interrupted.requestId, approvalId: interruptedReview.approval.id, decision: "approve" });
    assert.equal(result.state, "invalidated");
  } finally {
    fault.exec("DROP TRIGGER interrupt_daily_plan");
    fault.close();
  }
  assert.equal(f.store.dailyPlanReservations.get(interrupted.requestId), undefined);
  assert.equal(f.store.workerWorktrees.findRequest(interrupted.requestId).record.dispatch, "unsubmitted");
  assert.deepEqual(f.board.submissions, []);
  assert.equal(releases, 0);

  const nativeRefusal = await submit(randomUUID());
  const nativeReview = await f.approvals.inspect(nativeRefusal.requestId);
  f.board.adoptPreparedWorktree = async () => ({ denied: "qualifying native refusal fixture" });
  const settlementFault = new DatabaseSync(f.database);
  try {
    settlementFault.exec(`CREATE TRIGGER interrupt_no_start BEFORE INSERT ON daily_plan_reconciliation
      BEGIN SELECT RAISE(ABORT,'interrupted native settlement'); END`);
    const result = await f.approvals.decide({ requestId: nativeRefusal.requestId, approvalId: nativeReview.approval.id, decision: "approve" });
    assert.equal(result.state, "uncertain");
  } finally {
    settlementFault.exec("DROP TRIGGER interrupt_no_start");
    settlementFault.close();
  }
  const unsettled = f.store.workerWorktrees.findRequest(nativeRefusal.requestId);
  assert.equal(unsettled.record.adoption.card, nativeId);
  assert.equal(f.store.dailyPlanReservations.get(nativeRefusal.requestId).phase, "uncertain");
  assert.ok(f.store.workerWorktrees.advance(unsettled, { ownerPid: 2147483647 }));
  await f.runtime.refreshDailyDispatch();
  assert.equal(f.store.workerWorktrees.findRequest(nativeRefusal.requestId).record.dispatch, "unsubmitted");
  assert.equal(f.store.dailyPlanReservations.get(nativeRefusal.requestId).proof.disposition, "no-start");

  const submissionId = randomUUID();
  const pending = await submit(submissionId);
  assert.equal((await submit(submissionId)).requestId, pending.requestId);
  let exitedBeforeOwnerCall = false;
  f.board.adoptPreparedWorktree = async ({ scope }) => {
    assert.equal(scope.card, nativeId);
    assert.equal(scope.receiver, f.profile.name);
    assert.equal(scope.checkoutIdentity, ownerIdentity);
    const allocation = f.store.workerWorktrees.findRequest(pending.requestId).record;
    assert.ok(["submitting", "uncertain"].includes(allocation.dispatch));
    assert.equal(f.store.dailyPlanReservations.get(pending.requestId).phase, "uncertain");
    if (!exitedBeforeOwnerCall) {
      exitedBeforeOwnerCall = true;
      throw new Error("The fixture ended the dispatch host before invoking native.");
    }
    releases++;
    nativeStatus = "todo";
    return { uncertain: "The fixture discarded the native response after commit." };
  };
  const review = await f.approvals.inspect(pending.requestId);
  assert.equal(review.state, "attention");
  const approval = { requestId: pending.requestId, approvalId: review.approval.id, decision: "approve" };
  const decisions = await Promise.allSettled([f.approvals.decide(approval), f.approvals.decide(approval)]);
  assert.equal(decisions.filter(result => result.status === "fulfilled" && result.value.state === "uncertain").length, 1);
  assert.equal(f.store.dailyPlanReservations.get(pending.requestId).phase, "uncertain");
  assert.equal(releases, 0);
  const heldPlan = await f.runtime.dailyDispatchPreview();
  assert.equal(heldPlan.view.budget, "USD 0.0025");
  assert.deepEqual(heldPlan.opportunities, []);
  assert.match(heldPlan.view.tickets.find(ticket => ticket.title === secondTitle).reason, /worker lane is reserved/);
  const orphaned = f.store.workerWorktrees.findRequest(pending.requestId);
  assert.ok(f.store.workerWorktrees.advance(orphaned, { ownerPid: 2147483647 }));
  const restart = new HermesWorktreeService(undefined, f.authority, f.database, f.digest, f.board, f.workers);
  try {
    await restart.refreshDailyDispatch();
    assert.equal(releases, 1);
    nativeStatus = "running";
    f.board.observePreparedWorktree = async (scope) => {
      assert.equal(scope.adoption.card, nativeId);
      return { taskId: nativeId, status: nativeStatus, runId: "7", outcome: nativeStatus === "done" ? "completed" : undefined,
        release: false, workerSettled: nativeStatus === "done" };
    };
    await restart.refreshDailyDispatch();
    assert.equal(f.store.workerWorktrees.findRequest(pending.requestId).record.native.runId, "7");
    assert.equal(f.store.dailyPlanReservations.get(pending.requestId).phase, "uncertain");
    const inspected = await f.approvals.inspect(pending.requestId);
    assert.equal(inspected.state, "resolved");
    assert.equal(inspected.native.status, "running");
    nativeStatus = "done";
    await restart.refreshDailyDispatch();
    const saved = f.store.workerWorktrees.findRequest(pending.requestId);
    assert.equal(f.store.dailyPlanReservations.get(pending.requestId).proof.disposition, "completed");
    assert.deepEqual(f.store.dailyPlanReservations.get(pending.requestId).proof.native,
      { card: nativeId, runId: "7", workerId: saved.record.id });
    assert.equal(saved.record.native.taskId, nativeId);
    assert.equal((await restart.dailyDispatchPreview()).opportunities[0]?.heldTicket.nativeId, secondId);
    assert.ok(f.store.workerWorktrees.advance(saved, { native: { ...saved.record.native, runId: "8" } }));
    const displayed = (await restart.dailyDispatchPreview()).view.tickets.find(ticket => ticket.title === title);
    assert.equal(displayed.dispatchReceipt.runId, "7");
    assert.equal(displayed.lane, f.profile.name);
    assert.equal(displayed.blocker, null);
    assert.match(displayed.reason, /Hermes confirmed the exact settled run/);
    const receipts = new DatabaseSync(f.database);
    try {
      receipts.prepare("DELETE FROM daily_plan_native_result WHERE request_id=?").run(pending.requestId);
    } finally { receipts.close(); }
    const historical = (await restart.dailyDispatchPreview()).view.tickets.find(ticket => ticket.title === title);
    assert.equal(historical.dispatch, undefined);
    assert.equal(historical.dispatchReceipt.runId, undefined);
    assert.match(historical.reason, /exact native run is unavailable/);
    assert.equal(releases, 1);
    assert.deepEqual(f.board.submissions, []);
  } finally { restart.close(); }
});

test("the selected original held ticket requests a separate Manager approval without dispatching", async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  assert.equal((await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name })).status, 200);
  const board = f.board.intakeBoard = "fixture-intake-board";
  const nativeId = "t_aabb1234";
  const title = "Original held fixture";
  const { id: intakeKey } = f.store.ticketIntake.reserve(board,
    { workspaceId, requestId: "intake-pax28", title, requirements: "Keep one held ticket." });
  assert.ok(f.store.ticketIntake.bind(intakeKey, nativeId, true));
  let edited = true;
  f.board.readIntake = (_key, expected) => ({ nativeId, status: "blocked", started: false, assignee: null,
    task: { id: "task_original_held", title }, contentMatches: !edited && expected?.title === title && expected.body === "Keep one held ticket." });
  f.board.triageOwner = { preparedCapability: async () => ({ available: true }) };
  assert.equal((await f.request({ ...f.payload, heldTicket: { board, nativeId } })).status, 409);
  edited = false;
  const result = await f.request({ ...f.payload, heldTicket: { board, nativeId } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { requestId } = result.body.created;
  const record = f.store.managerDelegations.request(requestId);
  assert.deepEqual(record.heldCard, { board, card: nativeId, intakeKey });
  assert.equal((await f.approvals.inspect(requestId)).action.kind, "task.delegate");
  assert.deepEqual((await f.approvals.inspect(requestId)).heldTicket, {
    nativeId, title, refName: "refs/heads/trunk", revision: record.revision, allowedPaths: ["marker.txt"],
  });
  assert.equal(f.store.workerWorktrees.findRequest(requestId), undefined);
  assert.deepEqual(f.board.submissions, []);
  const duplicate = await f.request({ ...f.payload, heldTicket: { board, nativeId } });
  assert.equal(duplicate.body.created.requestId, requestId);
  assert.equal((await f.request({ ...f.payload, submissionId: randomUUID(), heldTicket: { board, nativeId } })).status, 409);
  const approval = await f.approvals.inspect(requestId);
  assert.equal((await f.approvals.decide({ requestId, approvalId: approval.approval.id, decision: "deny" })).state, "denied");
  const second = await f.request({ ...f.payload, submissionId: randomUUID(), heldTicket: { board, nativeId } });
  assert.equal(second.status, 200);
  const updated = await f.approvals.inspect(second.body.created.requestId);
  edited = true;
  await assert.rejects(f.approvals.decide({ requestId: updated.requestId, approvalId: updated.approval.id, decision: "approve" }),
    { code: "invalidated" });
  assert.deepEqual(f.board.submissions, []);
});

test("Jira intake does not admit held native dispatch without verified Jira source authority", async (t) => {
  const f = await fixture(t);
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const board = f.board.intakeBoard = "fixture-intake-board";
  const nativeId = "t_1122aa99";
  const title = "Jira-backed fixture";
  // Retained intake from a past approved observation, with no current Jira connection.
  void f.store.ticketIntake;
  const source = { provider: "jira", site: "fixture.atlassian.net", projectId: "42", issueKey: "PAX-7" };
  const intake = { workspaceId, requestId: randomUUID(), title, requirements: "Keep one held ticket.", source };
  const sqlite = new DatabaseSync(f.database);
  sqlite.prepare("INSERT INTO ticket_intakes VALUES (?,?,?,?,?,?,1)")
    .run("intake_fixture_jira", workspaceId, board, JSON.stringify(source), JSON.stringify(intake), nativeId);
  sqlite.close();
  f.board.readIntake = () => ({ nativeId, status: "blocked", started: false, assignee: null,
    task: { id: "task_original_held", title } });
  f.board.triageOwner = { preparedCapability: async () => ({ available: true }) };
  const result = await f.request({ ...f.payload, heldTicket: { board, nativeId } });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /verified Jira admission/);
  assert.deepEqual(f.store.managerDelegations.forWorkspace(workspaceId), []);
  assert.deepEqual(f.board.submissions, []);
});

async function jiraHeldFixture(t, atlassianMcp = false) {
  const checks = [];
  const control = { hold: true, onRead: undefined, signIn: true, proofs: 0 };
  const service = { provider: "jira", site: "fixture.atlassian.net", ...(atlassianMcp && { connection: "atlassian_mcp" }) };
  const source = { ...service, projectId: "42", issueKey: "PAX-7" };
  const issueId = "456";
  const cloudId = "fixture-cloud";
  const nativeId = "t_1122aa99";
  const proof = () => ({ sourceKey: "fixture", issueId, verify: () => control.signIn });
  const f = await fixture(t, { heldJiraProof: atlassianMcp ? async (_store, target) => {
    assert.deepEqual(target.source, source);
    control.proofs += 1;
    return control.signIn ? proof() : undefined;
  } : undefined, jiraAdmission: async (binding, expected) => {
    await control.onRead?.(expected);
    checks.push({ binding, expected, hold: control.hold });
    if (control.hold) return { refusal: "Jira marks this issue On Hold." };
    return { receipt: {
      scope: { cloudId, site: binding.site, issueId: binding.issueId, board: "default", cardId: binding.cardId },
      boardIdentity: binding.boardIdentity,
      held: { intakeKey: binding.intakeKey, sourceRevision: binding.sourceRevision, workspaceId: binding.workspaceId },
      updatedAt: "2025-01-01T19:00:00.000Z", statusId: "11", statusName: "To Do",
    } };
  } });
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const board = f.board.intakeBoard = "fixture-intake-board";
  const resource = { kind: "jira_issue", projectId: source.projectId, issueKey: source.issueKey };
  const siteSource = service;
  f.store.providerInvestigations.decide({ workspaceId, ...siteSource, decision: "approve", resources: [resource] },
    investigationContext, "fixture");
  const consentId = f.store.providerInvestigations.snapshot(siteSource).state.consent.id;
  const run = { workspaceId, consentId, contextId: investigationContext.id, operation: "read_jira_issue", resource };
  const observation = f.store.providerInvestigations.admit(run, "fixture", siteSource);
  f.store.providerInvestigations.publishJira(run, "fixture", siteSource, { issue: {
    id: issueId, key: source.issueKey, url: `https://${source.site}/browse/${source.issueKey}`,
    observedAt: new Date().toISOString(), project: { id: source.projectId, key: "PAX", name: "Fixture" },
    issueType: { id: "1", name: "Task" }, status: { id: "11", name: "To Do" },
    fields: [], fieldsOmitted: false, requirements: [{ kind: "explicit", fieldId: "description", text: "Keep it held." }],
    questions: [],
  } }, observation);
  const intakeProof = atlassianMcp ? proof() : undefined;
  const current = f.store.ticketIntake.preview({ workspaceId, source }, false, intakeProof);
  const { id: intakeKey } = f.store.ticketIntake.reserve(board, {
    workspaceId, requestId: randomUUID(), source, title: current.title, requirements: current.explicit.join("\n"), revision: current.revision,
  }, intakeProof);
  assert.ok(f.store.ticketIntake.bind(intakeKey, nativeId, true));
  f.board.readIntake = () => ({ nativeId, status: "blocked", started: false, assignee: null, contentMatches: true,
    task: { id: "task_original_held", title: current.title } });
  f.board.triageOwner = { preparedCapability: async () => ({ available: true }), checkoutIdentity: async () => "0".repeat(16) + ":" + "1".repeat(32) };
  const selection = { ...f.payload, heldTicket: { board, nativeId } };
  return { ...f, selection, checks, control, issueId, cloudId, intakeKey, current, source, siteSource, consentId };
}

test("Atlassian MCP held intake survives review and claims the original card exactly once", { timeout: 20_000 }, async (t) => {
  const f = await jiraHeldFixture(t, true);
  const { control, selection, workspaceId } = f;
  control.hold = false;
  const accepted = await f.request(selection);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const { requestId } = accepted.body.created;
  const reviewed = await f.approvals.inspect(requestId);
  assert.equal(reviewed.state, "attention");
  assert.equal(control.proofs, 1);
  let starts = 0;
  f.board.prepareHeldCardAdoption = async (operation, scope) => ({ operation, scope, digest: "d".repeat(64) });
  f.board.adoptPreparedWorktree = async ({ scope }) => {
    starts += 1;
    assert.equal(scope.card, selection.heldTicket.nativeId);
    assert.equal(scope.intakeKey, f.intakeKey);
    return { released: "todo", card: scope.card };
  };
  const decision = { requestId, approvalId: reviewed.approval.id, decision: "approve" };
  const approved = await f.approvals.decide(decision);
  assert.equal(approved.state, "resolved", JSON.stringify(approved));
  assert.equal(starts, 1);
  assert.equal(control.proofs, 2);
  assert.equal(f.store.managerDelegations.request(requestId).workspaceId, workspaceId);
  await assert.rejects(() => f.approvals.decide(decision), { code: "already_decided" });
  assert.equal(starts, 1);
});

test("Atlassian MCP held intake refuses a changed sign-in before native admission", { timeout: 20_000 }, async (t) => {
  const f = await jiraHeldFixture(t, true);
  f.control.hold = false;
  const accepted = await f.request(f.selection);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const { requestId } = accepted.body.created;
  const review = await f.approvals.inspect(requestId);
  f.board.prepareHeldCardAdoption = async (operation, scope) => {
    f.control.signIn = false;
    return { operation, scope, digest: "d".repeat(64) };
  };
  let starts = 0;
  f.board.adoptPreparedWorktree = async () => { starts += 1; throw new Error("Unproved native claim"); };
  const outcome = await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  assert.equal(outcome.state, "invalidated");
  assert.equal(starts, 0);
  assert.equal(f.store.workerWorktrees.findRequest(requestId).record.dispatch, "unsubmitted");
});

test("Jira held work verifies its immutable binding before review and again before native adoption", { timeout: 20_000 }, async (t) => {
  const f = await jiraHeldFixture(t);
  const { workspaceId, selection, checks, control, issueId, cloudId, intakeKey, current } = f;
  const held = await f.request(selection);
  assert.equal(held.status, 409);
  assert.equal(held.body.error, "Jira marks this issue On Hold.");
  assert.deepEqual(f.store.managerDelegations.forWorkspace(workspaceId), []);
  control.hold = false;
  const accepted = await f.request(selection);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const { requestId } = accepted.body.created;
  const saved = f.store.managerDelegations.request(requestId).heldCard;
  assert.equal(saved.jira.scope.issueId, issueId);
  assert.equal(saved.jira.scope.cloudId, cloudId);
  assert.deepEqual(saved.jira.held, { intakeKey, sourceRevision: current.revision, workspaceId });
  const approval = await f.approvals.inspect(requestId);
  assert.equal(approval.state, "attention");
  assert.deepEqual(checks.at(-1).expected, saved.jira);
  f.board.prepareHeldCardAdoption = async (operation, scope) => {
    control.hold = true;
    return { operation, scope, digest: "d".repeat(64) };
  };
  let admissions = 0;
  f.board.adoptPreparedWorktree = async () => { admissions += 1; throw new Error("Unapproved native mutation"); };
  const approved = await f.approvals.decide({ requestId, approvalId: approval.approval.id, decision: "approve" });
  assert.equal(approved.state, "invalidated");
  assert.equal(approved.reason, "Jira marks this issue On Hold.");
  assert.equal(checks.at(-1).hold, true);
  assert.deepEqual(checks.at(-1).expected, saved.jira);
  assert.equal(f.store.workerWorktrees.findRequest(requestId).record.dispatch, "unsubmitted");
  assert.equal(admissions, 0);
  assert.deepEqual(f.board.submissions, []);
  control.hold = false;
  const second = await f.request({ ...selection, submissionId: randomUUID() });
  assert.equal(second.status, 200);
  control.hold = true;
  const refused = await f.approvals.inspect(second.body.created.requestId);
  assert.equal(refused.state, "refused");
  assert.equal(refused.reason, "Jira marks this issue On Hold.");
  control.hold = false;
  const third = await f.request({ ...selection, submissionId: randomUUID() });
  assert.equal(third.status, 200);
  const review = await f.approvals.inspect(third.body.created.requestId);
  assert.equal(review.state, "attention");
  control.hold = true;
  await assert.rejects(() => f.approvals.decide({
    requestId: third.body.created.requestId, approvalId: review.approval.id, decision: "approve",
  }), { code: "invalidated", message: "Jira marks this issue On Hold." });
  assert.equal(admissions, 0);
});

test("Jira held work refuses to record a request after local source consent changes during read", { timeout: 20_000 }, async (t) => {
  const f = await jiraHeldFixture(t);
  f.control.hold = false;
  f.control.onRead = () => {
    f.store.providerInvestigations.revoke({ workspaceId: f.workspaceId, consentId: f.consentId }, f.siteSource);
    assert.equal(f.store.ticketIntake.preview({ workspaceId: f.workspaceId, source: f.source }), undefined);
  };
  const rejected = await f.request(f.selection);
  assert.equal(rejected.status, 409);
  assert.deepEqual(f.store.managerDelegations.forWorkspace(f.workspaceId), []);
  assert.deepEqual(f.board.submissions, []);
});

test("Jira held work rechecks the clean staged checkout after the final provider read", { timeout: 20_000 }, async (t) => {
  const f = await jiraHeldFixture(t);
  f.control.hold = false;
  const created = await f.request(f.selection);
  assert.equal(created.status, 200);
  const { requestId } = created.body.created;
  const approval = await f.approvals.inspect(requestId);
  assert.equal(approval.state, "attention");
  let editedPath;
  let nativeCalls = 0;
  f.board.prepareHeldCardAdoption = async (operation, scope) => {
    f.control.onRead = async () => {
      editedPath = join(scope.checkout, "marker.txt");
      await writeFile(editedPath, "An operator edited the disposable checkout while Jira was reading.\n");
    };
    return { operation, scope, digest: "d".repeat(64) };
  };
  f.board.adoptPreparedWorktree = async ({ scope }) => {
    nativeCalls += 1;
    return { released: "todo", card: scope.card };
  };
  const rejected = await f.approvals.decide({ requestId, approvalId: approval.approval.id, decision: "approve" });
  assert.equal(rejected.state, "invalidated");
  assert.equal(nativeCalls, 0);
  assert.equal(f.store.workerWorktrees.findRequest(requestId).record.dispatch, "unsubmitted");
  assert.match(await readFile(editedPath, "utf8"), /An operator edited/);
});

test("Jira held work keeps the exact refusal when the provider changes after the decision check", { timeout: 20_000 }, async (t) => {
  const f = await jiraHeldFixture(t);
  f.control.hold = false;
  const created = await f.request(f.selection);
  assert.equal(created.status, 200);
  const { requestId } = created.body.created;
  const approval = await f.approvals.inspect(requestId);
  assert.equal(approval.state, "attention");
  const execute = f.runtime.execute.bind(f.runtime);
  f.runtime.execute = (...arguments_) => {
    f.control.hold = true;
    return execute(...arguments_);
  };
  const rejected = await f.approvals.decide({ requestId, approvalId: approval.approval.id, decision: "approve" });
  assert.equal(rejected.state, "invalidated");
  assert.equal(rejected.reason, "Jira marks this issue On Hold.");
  assert.equal(f.store.workerWorktrees.findRequest(requestId), undefined);
});

test("an Activity request stays pending if its workspace changes during review", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  const review = await f.approvals.inspect(requestId);
  const decision = { requestId, approvalId: review.approval.id, decision: "approve" };
  const preview = f.runtime.preview.bind(f.runtime);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.runtime.preview = async (request) => {
    entered.resolve();
    await resume.promise;
    return preview(request);
  };
  const pending = f.approvals.decide(decision);
  await entered.promise;
  try {
    await f.addWorkspace("Another workspace opened during review");
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending, { code: "not_found" });
  assert.equal(f.store.eventsOfKind("action.decision").length, 0);
  f.store.workspaces.select(f.workspaceId);
  f.runtime.preview = preview;
  assert.equal((await f.approvals.decide(decision)).state, "resolved");
});

test("a reviewed provider workflow is adopted for one local task without giving its claims to the native worker", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, { protectedWorkflow: true });
  const sourceTask = "task_fixture_workflow_review";
  f.store.recordTask({ schemaVersion: 1, id: sourceTask, title: "Review a synthetic issue convention" });
  await f.configure([{ principalId: "principal_fixture_curator", tokenDigest: "b".repeat(64),
    taskIds: [sourceTask], sessions: [], actionKinds: [] }]);
  const resource = { kind: "issue", repository: "fixture-labs/local-workflow", issueNumber: 21 };
  const connection = new GitHubIssueProvider({ token: "fixture-delegation-provider", origin: "http://127.0.0.1:34127" });
  f.store.providerInvestigations.decide({ ...investigationSource, workspaceId: f.workspaceId, contextId: investigationContext.id,
    decision: "approve", resources: [resource] }, investigationContext, connection.connectionIdentity);
  const consentId = f.store.providerInvestigations.snapshot().state.consent.id;
  const canary = "Private normalized fixture condition DELEGATION-PROVIDER-CANARY";
  f.store.providerInvestigations.publish({ workspaceId: f.workspaceId, consentId, contextId: investigationContext.id,
    resource, operation: "read_issue" }, connection.connectionIdentity, { issues: [], workflow: observeGitHubWorkflow({
      reference: { provider: "github", repository: resource.repository, number: resource.issueNumber },
      body: "## Acceptance criteria\n- " + canary,
    }) });
  const requestWorkflow = (kind, fields = {}) => f.workflows.request({ kind, workspaceId: f.workspaceId, ...fields }, f.store, f.database);
  const [{ evidenceDigest }] = (await requestWorkflow("list")).examples;
  const [proposal] = (await requestWorkflow("propose", { taskId: sourceTask, evidenceDigest })).proposals;
  const selector = { findingKey: proposal.findingKey, revision: proposal.revision };
  const [{ skill }] = (await requestWorkflow("approve", {
    ...selector, expected: proposal.approval, rationale: "Reviewed the local fixture.",
  })).proposals;
  assert.equal((await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name })).status, 200);
  const create = await f.request({ ...f.payload, workflow: { ...selector, skillDigest: skill.digest } });
  assert.equal(create.status, 200, JSON.stringify(create.body));
  const { requestId, taskId, workflow } = create.body.created;
  assert.notEqual(taskId, sourceTask);
  assert.equal(workflow.current, true);
  assert.equal(workflow.inference, "review_required");
  assert.equal(workflow.evidenceDigest, evidenceDigest);
  assert.deepEqual(workflow.explicitSelectors, ["acceptance_criteria"]);
  const approve = await f.approvals.inspect(requestId);
  assert.equal(approve.state, "attention");
  assert.equal((await f.approvals.decide({ requestId, approvalId: approve.approval.id, decision: "approve" })).state, "resolved");
  assert.equal(JSON.stringify(f.board.submissions).includes(canary), false);
  assert.equal(JSON.stringify(f.store.managerDelegations.request(requestId)).includes(canary), false);
  f.store.providerInvestigations.revoke({ workspaceId: f.workspaceId, consentId });
  const hidden = (await f.request({ kind: "list", workspaceId: f.workspaceId })).body.requests[0].workflow;
  assert.equal(hidden.current, false);
  assert.deepEqual(hidden.explicitSelectors, []);
});

// Intercept only this fixture's application boundary. Keep the actual board reads,
// checkout, result store, retry policy and authorization callbacks in place.
async function recheckFixture(t, cleanup = "closed") {
  const { registerHooks } = await import("node:module");
  const entry = new URL("../../packages/shell/dist/hermes-worktrees.js?recheck", import.meta.url);
  const hook = registerHooks({ resolve(name, context, next) {
    if (context.parentURL === entry.href && name === "./worker-application/index.js")
      return { shortCircuit: true, url: import.meta.url };
    return next(name, context);
  } });
  let service;
  try { service = (await import(entry)).HermesWorktreeService; } finally { hook.deregister(); }
  const f = await fixture(t, { service });
  const { workspaceId } = f;
  await f.request({ kind: "select_profile", workspaceId, profile: f.profile.name });
  const { body: { created: { requestId } } } = await f.request(f.payload);
  assert.equal((await approveFixtureRequest(f, requestId)).state, "resolved");
  const current = () => f.store.workerWorktrees.findRequest(requestId).record;
  f.board.observed = { taskId: current().native.taskId, status: "done", runId: "11",
    outcome: "completed", workerSettled: true, release: false };
  let fail = true;
  f.board.observePreparedWorktree = async () => {
    if (!fail || !current().result?.sourceIdentity) return f.board.observed;
    return f.recheck();
  };
  const workerId = current().id;
  closures.set(workerId, cleanup);
  t.after(() => closures.delete(workerId));
  const result = () => until(() => {
    const row = current().result;
    return row?.status === "review_required" || row?.status === "complete" ? row : false;
  }, "Verification never reached a terminal result", 10_000);
  return Object.assign(f, {
    async check(recheck) {
      f.recheck = recheck;
      await f.request({ kind: "list", workspaceId });
      return result();
    },
    async recover() {
      fail = false;
      const response = await f.request({ kind: "retry_verification", workspaceId, requestId, runId: "11" });
      return response.status === 200 ? result() : response.status;
    },
    current,
  });
}
const closures = new Map();
// Preserve the production budget and future non-fixture exports for the intercepted module.
export * from "../../packages/shell/dist/worker-application/index.js";

export async function verifyWorkerApplication({ workerId, authorize, progress, sourceIdentity, stage }) {
  const receipt = { stage, sourceIdentity, cleanup: closures.get(workerId), durationMs: 25010 };
  try { await authorize(); }
  catch (error) {
    progress({ ...receipt, status: "interrupted", detail: "The owned application could not be verified." });
    throw error;
  }
  return { ...receipt, status: "passed", detail: "Application verified." };
}

test("post-work recheck identifies an unavailable attempt, cleanup and safe same-run recovery", { timeout: 30_000 }, async t => {
  const f = await recheckFixture(t);
  const interrupted = await f.check(() => { throw Error("sensitive-session-canary"); });
  assert.equal(interrupted.status, "review_required");
  assert.equal(interrupted.application.cleanup, "closed");
  assert.equal(interrupted.application.status, "interrupted");
  assert.equal(interrupted.application.sourceIdentity, interrupted.sourceIdentity);
  assert.match(interrupted.detail, /native attempt.*unavailable.*cleanup.*closed.*retry verification.*same run/i);
  assert.doesNotMatch(JSON.stringify(interrupted), /sensitive-session-canary/);
  const recovered = await f.recover();
  assert.equal(recovered.status, "complete");
  assert.equal(recovered.runId, interrupted.runId);
  assert.equal(recovered.attempt, 2);
  assert.equal(recovered.sourceIdentity, interrupted.sourceIdentity);
  assert.equal(f.board.submissions.length, 1);
});

test("post-work recheck with unconfirmed cleanup keeps the lease and disallows retry", { timeout: 30_000 }, async t => {
  const f = await recheckFixture(t, "unverified");
  const interrupted = await f.check(() => undefined);
  assert.equal(interrupted.status, "review_required");
  assert.match(interrupted.detail, /native attempt.*unavailable.*cleanup.*unverified.*owner/i);
  assert.doesNotMatch(interrupted.detail, /retry verification/i);
  assert.equal(await f.recover(), 409);
  assert.equal(f.board.submissions.length, 1);
});

test("post-work recheck refuses a changed native attempt and a changed source on retry", { timeout: 30_000 }, async t => {
  const f = await recheckFixture(t);
  const interrupted = await f.check(() => ({ ...f.board.observed, runId: "12" }));
  assert.equal(interrupted.status, "review_required");
  assert.match(interrupted.detail, /native attempt.*no longer matches/i);
  assert.doesNotMatch(interrupted.detail, /unavailable/i);
  await writeFile(join(f.current().path, "marker.txt"), "A different source\n");
  const changed = await f.recover();
  assert.equal(changed.status, "review_required");
  assert.match(changed.detail, /source.*no longer matches/i);
  assert.equal(changed.sourceIdentity, interrupted.sourceIdentity);
  assert.equal(f.board.submissions.length, 1);
});

test("post-work recheck distinguishes checkout authority loss", { timeout: 30_000 }, async t => {
  const f = await recheckFixture(t);
  const interrupted = await f.check(() => {
    f.board.worktreeBoard = "different-board";
    return f.board.observed;
  });
  assert.equal(interrupted.status, "review_required");
  assert.match(interrupted.detail, /checkout authority.*could not be confirmed/i);
  assert.doesNotMatch(interrupted.detail, /different-board|unavailable/i);
  assert.equal(f.board.submissions.length, 1);
});

test("native done needs exact owner settlement and preserves dirty approved worker results", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const response = await f.request(f.payload);
  const { requestId } = response.body.created;
  const review = await f.approvals.inspect(requestId);
  await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  const allocation = f.store.workerWorktrees.findRequest(requestId).record;
  await writeFile(join(allocation.path, "marker.txt"), "Changed by controlled worker\n");
  f.board.observed = { taskId: "t_abcdef01", status: "done", runId: "11", outcome: "completed",
    release: false, workerSettled: false, summary: "Observed exact fixture result." };
  const pending = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(pending.body.requests[0].stage, "done", "Manager refresh observes the board without opening Overview");
  assert.equal(f.store.workerWorktrees.findRequest(requestId).record.result, undefined);
  f.board.observed.workerSettled = true;
  const generated = join(allocation.path, "generated-output.txt");
  await writeFile(generated, "Local build artifact\n");
  await f.request({ kind: "list", workspaceId: f.workspaceId });
  await until(() => f.store.workerWorktrees.findRequest(requestId).record.result?.status === "review_required",
    "The source preflight did not report its failure", 5_000);
  const retry = { kind: "retry_verification", workspaceId: f.workspaceId, requestId, runId: "11" };
  const preflight = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(preflight.body.requests[0].result.retryAvailable, true);
  assert.equal(preflight.body.requests[0].result.application, undefined);
  assert.match(preflight.body.requests[0].result.detail, /untracked files.+move generated files.+retry verification/i);
  assert.doesNotMatch(preflight.body.requests[0].result.detail, /generated-output\.txt/);
  await rm(generated);
  assert.equal((await f.request(retry)).status, 200);
  const settled = await until(() => {
    const current = f.store.workerWorktrees.findRequest(requestId).record;
    return current.result && current.result.status !== "verifying" ? current : false;
  }, "The worker result did not settle", 5_000);
  assert.equal(settled.result.status, "review_required", "No packaged app verifier is available in this fixture");
  assert.equal(settled.result.summary, "Observed exact fixture result.");
  assert.deepEqual(settled.result.changedPaths, ["marker.txt"]);
  assert.match(settled.result.sourceIdentity, /^[a-f0-9]{64}$/);
  assert.equal(settled.retention, "review");
  const current = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(current.body.requests[0].result.runId, "11");
  const [overview] = await f.runtime.list();
  assert.equal(overview.snapshot.status, "completed");
  assert.deepEqual(overview.worktree.verification, { runId: "11", status: "review_required", detail: settled.result.detail });
  const active = new OverviewService({ store: f.store, loadGrants: async () => [],
    loadWorktrees: () => f.runtime.list() });
  const sessionIsActive = async () => (await active.list()).panes.some(pane => pane.session.id === allocation.sessionId);
  assert.ok(await sessionIsActive(), "an unresolved result review stays active");
  const saveResult = result => assert.ok(f.store.workerWorktrees.advance(f.store.workerWorktrees.findRequest(requestId), { result }));
  saveResult({ ...settled.result, status: "complete" });
  assert.equal(await sessionIsActive(), false, "an exactly settled, verified attempt leaves active Overview before archive");
  assert.ok(f.store.workerWorktrees.findRequest(requestId).record.result, "retirement preserves the delivered result");
  f.board.observed.workerSettled = false;
  assert.ok(await sessionIsActive(), "an unconfirmed owner keeps the attempt visible");
  const [unconfirmed] = await f.runtime.list();
  assert.equal(unconfirmed.snapshot.status, "unknown");
  assert.equal(unconfirmed.overview.view, "attention");
  assert.equal(unconfirmed.worktree.verification.status, "complete");
  assert.match(unconfirmed.snapshot.output.reason, /cannot confirm worker exit.*check this run again.*do not repeat the job/i);
  f.board.observed.workerSettled = true;
  const [confirmed] = await f.runtime.list();
  assert.equal(confirmed.sessionId, unconfirmed.sessionId);
  assert.equal(confirmed.worktree.verification.runId, "11");
  assert.equal(confirmed.snapshot.status, "completed");
  assert.equal(confirmed.overview.view, "history");
  saveResult(settled.result);
  // An existing pre-launch receipt has no cleanup field: the browser prerequisite
  // was rejected before a capacity lease or native owner could be created.
  const browserFailure = { stage: "post_work", status: "unavailable", sourceIdentity: settled.result.sourceIdentity,
    detail: "The current checkout needs its compatible prepared browser binaries." };
  for (const application of [
    { ...browserFailure, cleanup: "unverified" },
    { ...browserFailure, detail: "A different prerequisite is unavailable." },
    { ...browserFailure, sourceIdentity: "f".repeat(64) },
  ]) {
    const state = f.store.workerWorktrees.findRequest(requestId);
    assert.ok(f.store.workerWorktrees.advance(state, { result: { ...settled.result, application } }));
    const refused = (await f.request({ kind: "list", workspaceId: f.workspaceId })).body.requests[0].result;
    assert.equal(refused.retryAvailable, false);
    assert.doesNotMatch(refused.detail, /prepare.*browsers.*retry verification/i);
    assert.equal((await f.request(retry)).status, 409);
  }
  assert.ok(f.store.workerWorktrees.advance(f.store.workerWorktrees.findRequest(requestId), {
    result: { ...settled.result, detail: browserFailure.detail, application: browserFailure },
  }));
  const unavailable = (await f.request({ kind: "list", workspaceId: f.workspaceId })).body.requests[0].result;
  assert.equal(unavailable.retryAvailable, true);
  assert.match(unavailable.detail, /on demand.*prepare.*dependencies.*browsers.*same checkout.*retry verification/i);
  assert.match(unavailable.detail, /does not install.*start.*worker/i);
  assert.equal(unavailable.application.detail, browserFailure.detail, "preserve the original prelaunch receipt");
  assert.doesNotMatch(unavailable.detail, /marker.txt|[a-f0-9]{64}/);
  assert.equal((await f.request({ ...retry, runId: "12" })).status, 409);
  const otherWorkspace = await f.addWorkspace("Wrong retry workspace");
  assert.equal((await f.request({ ...retry, workspaceId: otherWorkspace })).status, 409);
  f.store.workspaces.select(f.workspaceId);
  await writeFile(join(allocation.path, "marker.txt"), "Different source after review\n");
  assert.equal((await f.request(retry)).status, 200);
  const changedSource = await until(() => {
    const result = f.store.workerWorktrees.findRequest(requestId).record.result;
    return result?.status === "review_required" ? result : false;
  }, "The changed source was not fenced", 5_000);
  assert.match(changedSource.detail, /source no longer matches the original verification/i);
  assert.equal(changedSource.application, undefined);
  await writeFile(join(allocation.path, "marker.txt"), "Changed by controlled worker\n");
  assert.ok(f.store.workerWorktrees.advance(f.store.workerWorktrees.findRequest(requestId), { result: { ...settled.result, application: browserFailure } }));
  const outcomes = await Promise.all([f.request(retry), f.request(retry)]);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [200, 409]);
  await until(() => f.store.workerWorktrees.findRequest(requestId).record.result.status === "review_required",
    "The existing pre-launch result did not resume", 5_000);
  const retained = f.store.workerWorktrees.findRequest(requestId);
  assert.ok(f.store.workerWorktrees.advance(retained, { result: { ...settled.result, status: "interrupted" } }));
  assert.equal((await f.request({ ...retry, runId: "12" })).status, 409);
  const observe = f.board.observePreparedWorktree.bind(f.board);
  const checking = Promise.withResolvers();
  const continueChecking = Promise.withResolvers();
  let observations = 0;
  f.board.observePreparedWorktree = async (scope) => {
    if (++observations === 2) {
      checking.resolve();
      await continueChecking.promise;
    }
    return observe(scope);
  };
  try {
    assert.equal((await f.request(retry)).status, 200);
    await checking.promise;
    const claimed = f.store.workerWorktrees.findRequest(requestId).record.result;
    assert.equal(claimed.status, "verifying");
    assert.equal(claimed.sourceIdentity, settled.result.sourceIdentity);
  } finally {
    f.board.observePreparedWorktree = observe;
    continueChecking.resolve();
  }
  await until(() => f.store.workerWorktrees.findRequest(requestId).record.result.status === "review_required",
    "The retained result was not verified again", 5_000);
  assert.equal(f.board.submissions.length, 1, "Verification retries do not delegate the task again");
  const priorFailure = f.store.workerWorktrees.findRequest(requestId);
  const failedReceipt = { stage: "post_work", status: "failed", detail: "Application verification capacity stayed full." };
  assert.ok(f.store.workerWorktrees.advance(priorFailure, { result: {
    ...priorFailure.record.result, application: { ...failedReceipt, cleanup: "unverified" },
  } }));
  const list = { kind: "list", workspaceId: f.workspaceId };
  assert.equal((await f.request(list)).body.requests[0].result.retryAvailable, false);
  assert.equal((await f.request(retry)).status, 409);
  const closedFailure = f.store.workerWorktrees.findRequest(requestId);
  assert.ok(f.store.workerWorktrees.advance(closedFailure, { result: {
    ...closedFailure.record.result, application: { ...failedReceipt, cleanup: "closed" },
  } }));
  assert.equal((await f.request(list)).body.requests[0].result.retryAvailable, true);
  assert.equal((await f.request(retry)).status, 200);
  await until(() => f.store.workerWorktrees.findRequest(requestId).record.result.application?.status === "unavailable",
    "Verification did not resume after capacity became available", 5_000);
  assert.equal(f.board.submissions.length, 1);
  f.board.observed = { taskId: "t_abcdef01", status: "running", runId: "12", release: false, workerSettled: false };
  const reopened = await f.request({ kind: "list", workspaceId: f.workspaceId });
  assert.equal(reopened.body.requests[0].stage, "running");
  assert.equal(reopened.body.requests[0].result, undefined);
  assert.equal(f.store.workerWorktrees.findRequest(requestId).record.result.runId, "11");
  assert.equal((await f.request({ kind: "archive_reviewed", workspaceId: f.workspaceId, requestId })).status, 400);
});

test("an existing legacy MCP principal with the local enrollment spelling keeps its file-backed assignment", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t, { legacy: true });
  const taskId = "task_legacy_fixture";
  const sessionId = "session_legacy_fixture";
  const requestId = "event_legacy_fixture";
  const target = { kind: "task", id: taskId };
  await f.configure([{ principalId: localDelegationActor, tokenDigest: "b".repeat(64),
    taskIds: [taskId], actionKinds: ["task.delegate"], sessions: [] }]);
  f.store.recordTask({ schemaVersion: 1, id: taskId, title: "Legacy fixture" });
  f.store.recordSession({ schemaVersion: 1, id: sessionId, taskId });
  f.store.appendEvent({ schemaVersion: 1, id: requestId, kind: "action.requested", occurredAt: new Date().toISOString(), subject: target,
    details: { type: "action_request", actorId: localDelegationActor, action: {
      schemaVersion: 1, id: "action_legacy_fixture", kind: "task.delegate", target,
    } } });
  const { workspaceId, repositoryId, checkoutId, base, ownedPaths } = f.payload;
  await writeFile(f.enrollment, JSON.stringify({ schemaVersion: 1, assignments: [{
    taskId, sessionId, workspaceId, repositoryId, checkoutId, base, ownedPaths, brief: "Legacy controlled assignment.",
    assignee: "legacy-worker",
  }] }));
  const review = await f.approvals.inspect(requestId);
  assert.equal(review.state, "attention");
  assert.equal((await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" })).state, "resolved");
  assert.equal(f.board.submissions[0].scope.assignee, "legacy-worker");
});

test("a separate SQLite profile update committed while dispatch waits invalidates the managed claim", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const request = await f.request(f.payload);
  assert.equal(request.status, 200, JSON.stringify(request.body));
  const { requestId } = request.body.created;
  const card = await f.approvals.inspect(requestId);
  assert.equal(card.state, "attention");
  let writer;
  let exited;
  f.board.supportsPreparedWorktrees = async () => {
    if (!writer && f.store.workerWorktrees.findRequest(requestId)?.record.preparation === "ready") {
      writer = spawn(process.execPath, ["--input-type=module", "--eval", `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(${JSON.stringify(f.database)}, { timeout: 5_000 });
        db.exec("BEGIN IMMEDIATE");
        db.prepare("DELETE FROM manager_worker_profile WHERE workspace_id=?").run(${JSON.stringify(f.workspaceId)});
        process.stdout.write("held");
        setTimeout(() => { db.exec("COMMIT"); db.close(); }, 1_400);
      `], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
      exited = once(writer, "exit");
      const [held] = await Promise.race([once(writer.stdout, "data"), exited]);
      assert.equal(String(held), "held");
    }
    return true;
  };
  try {
    const result = await f.approvals.decide({ requestId, approvalId: card.approval.id, decision: "approve" });
    assert.equal(result.state, "invalidated");
    assert.equal(f.board.submissions.length, 0);
    assert.equal(f.store.workerWorktrees.findRequest(requestId).record.dispatch, "unsubmitted");
  } finally {
    if (exited) assert.deepEqual(await exited, [0, null]);
  }
  assert.ok(writer, "the separate writer must interleave after preparation");
});

test("Overview distinguishes native triage, a blocked card and a disconnected receipt", async t => {
  const f = await fixture(t);
  await f.request({ kind: "select_profile", workspaceId: f.workspaceId, profile: f.profile.name });
  const created = await f.request(f.payload);
  const { requestId } = created.body.created;
  const review = await f.approvals.inspect(requestId);
  await f.approvals.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  const read = async () => (await f.runtime.list())[0].snapshot;
  f.board.observed = { taskId: "t_abcdef01", runId: "8", status: "blocked", outcome: "failed",
    workerSettled: true, release: false, summary: "Review the fixture output location." };
  const blocked = await read();
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.output.text, /Review the fixture output location/);
  f.board.observed = { ...f.board.observed, status: "triage", summary: undefined };
  const triage = await read();
  assert.equal(triage.status, "blocked");
  assert.match(triage.output.reason, /triage/i);
  f.board.observed = { ...f.board.observed, status: "archived", outcome: "completed", workerSettled: false };
  await read();
  f.board.observed = undefined;
  const disconnected = await read();
  assert.equal(disconnected.status, "unknown");
  assert.match(disconnected.output.reason, /current native state/i);
});
