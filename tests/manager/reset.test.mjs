import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultSettings } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";
import { ManagerConversation } from "../../packages/shell/dist/manager/conversation.js";
import { test } from "node:test";
import { managerForegroundFromEnv } from "../../packages/shell/dist/manager/foreground.js";
import { readGitLayout } from "../../packages/shell/dist/git-layout.js";
import { workspaceRoutesFromEnv } from "../../packages/shell/dist/workspace/index.js";

const generationHeader = "praxis-manager-generation";

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("native replacement is separate from ordinary reset and publishes a new pointer only after authority changes", async t => {
  const root = await mkdtemp(join(tmpdir(), "praxis-manager-replacement-"));
  const settings = join(root, "settings.json");
  const operator = "synthetic-managed-replacement-operator";
  const previous = "synthetic-original-manager-credential";
  const current = "synthetic-replacement-manager-credential";
  let credential = previous;
  let calls = 0;
  const seen = new Set();
  const native = await listen((request, response) => {
    if (request.headers.authorization !== "Bearer " + credential) return response.writeHead(401).end();
    seen.add(credential);
    const path = request.url.replace("/p/praxis-manager", "");
    const match = /^\/api\/sessions\/([^/]+)\/messages\?/.exec(path);
    const body = match ? { session_id: match[1], pagination: { offset: 0, limit: 24, order: "latest", returned: 0 }, data: [] }
      : { platform: "hermes-agent", auth: { type: "bearer", required: true }, features: { run_submission: true, run_status: true } };
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  const origin = native.origin + "/p/praxis-manager";
  const env = { PRAXIS_HERMES_ORIGIN: origin, PRAXIS_HERMES_API_KEY: previous,
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"), PRAXIS_DESKTOP_HOST: "1" };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let host;
  let selected = false;
  t.after(async () => {
    try { await host?.close(); await native.close(); }
    finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  async function open(activation) {
    const scoped = async () => ({ binding: "fixture-selected-workspace",
      handover: selected ? { workspaceId: "workspace_fixture", repositories: 0, initialization: "ready" } : undefined,
      verify() {} });
    const routes = managerForegroundFromEnv(settings, undefined, undefined, undefined, undefined, undefined, scoped, activation);
    return listen(async (request, response) => { if (!await routes.serve(request, response)) response.writeHead(404).end(); });
  }
  const request = (path, method, headers = {}, body) => fetch(host.origin + path, { method, body,
    headers: { Authorization: "Bearer " + operator, Origin: host.origin, ...headers } });
  const generation = async () => (await request("/api/manager/turn", "GET")).headers.get(generationHeader);
  const reset = (intent, key, generation) => request("/api/manager/" + intent, "POST", {
    "Idempotency-Key": key, [generationHeader]: generation,
  });
  host = await open();
  const prior = await generation();
  assert.equal((await reset("replace", "unsupported", prior)).status, 503);
  assert.equal(await generation(), prior);
  const ordinary = await reset("reset", "ordinary", prior);
  assert.equal(ordinary.status, 204);
  const expected = ordinary.headers.get(generationHeader);
  await host.close();
  const activation = {
    binding: createHash("sha256").update(origin).update("\0").update(previous).digest("hex"),
    apiKey: () => credential,
    eligible: async () => true,
    async activate(operation, verify) {
      assert.equal(operation.key, "replace-one");
      verify();
      if (++calls === 1) throw Error("Synthetic lost owner acknowledgement.");
      credential = current;
    },
  };
  host = await open(activation);
  assert.equal((await reset("reset", "ordinary", prior)).status, 204);
  assert.equal((await reset("replace", "no-selected-workspace", expected)).status, 409);
  assert.equal(calls, 0);
  selected = true;
  assert.equal((await reset("replace", "ordinary", prior)).status, 409);
  assert.equal((await reset("replace", "replace-one", expected)).status, 503);
  assert.equal(await generation(), expected);
  assert.equal((await reset("reset", "during-replacement", expected)).status, 409);
  const blocked = await request("/api/manager/turn", "POST", { "Content-Type": "application/json" },
    JSON.stringify({ turnId: "during-replacement", prompt: "An already admitted foreground pointer cannot be reused." }));
  assert.equal(blocked.status, 423);
  await host.close();
  host = await open(activation);
  const replaced = await reset("replace", "replace-one", expected);
  assert.equal(replaced.status, 204);
  assert.notEqual(replaced.headers.get(generationHeader), expected);
  assert.equal(await generation(), replaced.headers.get(generationHeader));
  assert.equal((await reset("replace", "replace-one", expected)).status, 204);
  assert.equal((await reset("reset", "replace-one", expected)).status, 409);
  assert.deepEqual([...seen], [previous, current]);
  assert.equal(calls, 2);
});

test("keyed foreground reset commits once and replays its receipt after restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "praxis-manager-reset-"));
  const settings = join(root, "settings.json");
  const operator = "disposable-manager-reset-operator";
  let reachable = true;
  const submissions = [];
  const runs = new Map();
  let selected;
  let loseNativeReceipt = false;
  let holdCapability;
  let host;
  const native = await listen(async (request, response) => {
    const path = request.url.replace("/p/praxis-manager", "");
    const json = (status, body) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (path === "/v1/capabilities") {
      const hold = holdCapability;
      holdCapability = undefined;
      await hold?.();
      return json(reachable ? 200 : 503, {
        platform: "hermes-agent", auth: { type: "bearer", required: true },
        features: { run_submission: true, run_status: true },
      });
    }
    if (path === "/v1/runs" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      const key = request.headers["idempotency-key"];
      submissions.push({ key, ...input });
      const recorded = runs.get(key);
      if (recorded) {
        assert.deepEqual(input, recorded.input, "The same Hermes key requires the same handover payload");
        return json(202, { run_id: recorded.id });
      }
      const id = "run_reset_fixture_" + (runs.size + 1);
      runs.set(key, { id, input });
      if (loseNativeReceipt) {
        loseNativeReceipt = false;
        return json(202, {});
      }
      return json(202, { run_id: id });
    }
    const run = [...runs.values()].find(({ id }) => path === "/v1/runs/" + id);
    if (run) return json(200, {
      run_id: run.id, session_id: run.input.session_id, status: "completed", output: "Ready for scoped work.",
    });
    const transcript = /^\/api\/sessions\/([^/]+)\/messages\?/.exec(path);
    if (transcript) {
      const data = [...runs.values()].filter(({ input }) => input.session_id === transcript[1])
        .map(({ input }, index) => ({ id: index + 1, role: "user", content: input.input }));
      return json(200, { session_id: transcript[1], pagination: { offset: 0, limit: 24, order: "latest", returned: data.length }, data });
    }
    return json(404, {});
  });
  const env = {
    PRAXIS_HERMES_ORIGIN: native.origin + "/p/praxis-manager",
    PRAXIS_HERMES_API_KEY: "disposable-native-manager-key",
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
    PRAXIS_DESKTOP_HOST: "1",
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  t.after(async () => {
    try { await host?.close(); await native.close(); }
    finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  Object.assign(process.env, env);
  function open() {
    const routes = managerForegroundFromEnv(settings, undefined, undefined, undefined, undefined, undefined, async () => {
      const observed = selected;
      return {
        binding: observed?.binding ?? "no-selected-workspace",
        handover: observed?.handover,
        verify() {
          if (selected !== observed) throw new Error("The selected fixture workspace changed.");
        },
      };
    });
    return listen(async (request, response) => {
      if (!await routes.serve(request, response)) response.writeHead(404).end();
    });
  }
  host = await open();
  const request = (path, method, headers = {}) => fetch(host.origin + path, {
    method, headers: { Authorization: "Bearer " + operator, Origin: host.origin, ...headers },
  });
  const history = await request("/api/manager/turn", "GET");
  assert.equal(history.status, 200);
  const prior = history.headers.get(generationHeader);
  assert.match(prior ?? "", /^[a-f0-9]{64}$/, "Manager history exposes only an opaque reset generation");
  const reset = (key, generation = prior) => request("/api/manager/reset", "POST", {
    "Idempotency-Key": key, [generationHeader]: generation,
  });
  const raced = await Promise.all([reset("reset-first"), reset("reset-second")]);
  assert.deepEqual(raced.map(({ status }) => status).sort(), [204, 409]);
  const winningKey = raced[0].status === 204 ? "reset-first" : "reset-second";
  const fresh = raced.find(({ status }) => status === 204).headers.get(generationHeader);
  assert.match(fresh ?? "", /^[a-f0-9]{64}$/);
  assert.notEqual(fresh, prior);
  assert.equal(submissions.length, 0, "Local reset never issues a second native run");

  await host.close();
  host = await open();
  reachable = false;
  const replay = await reset(winningKey);
  assert.equal(replay.status, 204, "Receipt replay works before the native connectivity check");
  assert.equal(replay.headers.get(generationHeader), fresh);
  assert.equal((await reset(winningKey, fresh)).status, 409, "A reset key cannot be reused for another generation");
  assert.equal((await reset("new-operation", fresh)).status, 503, "A new reset still needs a reachable Manager");
  reachable = true;
  const alpha = { binding: "workspace-alpha-physical-anchor", handover: {
    workspaceId: "workspace_alpha", repositories: 3, initialization: "ready",
  } };
  const replaced = { ...alpha, binding: "different-physical-root" };
  selected = alpha;
  assert.equal((await reset(winningKey)).status, 409, "Replay never crosses a selected workspace boundary");
  const observed = async () => (await request("/api/manager/turn", "GET")).headers.get(generationHeader);
  const alphaGeneration = await observed();
  assert.match(alphaGeneration ?? "", /^[a-f0-9]{64}$/);

  const workspaceInit = new ManagerConversation(settings + ".manager.sqlite", "praxis-manager", alpha.handover.workspaceId);
  assert.ok(workspaceInit.beginWorkspaceInit("still-preparing", "refresh", "fixture-gateway"));
  assert.equal((await reset("alpha-reset", alphaGeneration)).status, 409, "Reset protects the selected workspace's unresolved init");
  workspaceInit.finishWorkspaceInit("still-preparing", "completed");

  let reachedCapability;
  let releaseCapability;
  const checking = new Promise((resolve) => { reachedCapability = resolve; });
  holdCapability = () => {
    reachedCapability();
    return new Promise((resolve) => { releaseCapability = resolve; });
  };
  const changing = reset("rotating-scope", alphaGeneration);
  await checking;
  try { selected = replaced; } finally { releaseCapability(); }
  assert.equal((await changing).status, 409, "Physical workspace scope is revalidated at commit");
  selected = alpha;

  const alphaReset = await reset("alpha-reset", alphaGeneration);
  assert.equal(alphaReset.status, 204);
  const replacementGeneration = alphaReset.headers.get(generationHeader);
  selected = replaced;
  assert.equal((await reset("alpha-reset", alphaGeneration)).status, 409, "Replayed receipts require the original workspace identity");
  selected = alpha;
  await writeFile(settings, JSON.stringify({
    ...defaultSettings(), manager: { ...defaultSettings().manager, profile: "other-manager" },
  }));
  assert.equal((await reset("alpha-reset", alphaGeneration)).status, 503, "The configured named profile still gates receipts");
  await rm(settings);

  await host.close();
  host = await open();
  assert.equal(await observed(), replacementGeneration);
  const prompt = "Check my private fixture message.";
  const sendTurn = (turnId, input) => fetch(host.origin + "/api/manager/turn", {
    method: "POST",
    headers: { Authorization: "Bearer " + operator, Origin: host.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ turnId, prompt: input }),
  });
  selected = replaced;
  assert.equal((await sendTurn("first-replacement", prompt)).status, 409, "First native handover never crosses workspace scope");
  assert.equal(submissions.length, 0);
  selected = alpha;
  loseNativeReceipt = true;
  assert.equal((await sendTurn("first-replacement", prompt)).status, 503);
  assert.equal((await reset("unsettled-replacement", replacementGeneration)).status, 409);
  assert.equal(submissions.length, 1);
  assert.match(submissions[0].input, /Selected workspace: workspace_alpha\nRegistered repositories: 3\nWorkspace initialization: ready/);
  assert.match(submissions[0].input, /^Check my private fixture message\.\n\nPraxis foreground handover recorded at reset\./);
  await host.close();
  host = await open();
  const recovered = await sendTurn("first-replacement", prompt);
  assert.equal(recovered.status, 200);
  assert.match(await recovered.text(), /"status":"completed"/);
  assert.deepEqual(submissions[0], submissions[1], "An uncertain native send retries the same scope, key and handover");
  assert.equal(runs.size, 1);

  const next = await sendTurn("second-replacement", "Read the current scoped work.");
  assert.equal(next.status, 200);
  await next.text();
  assert.equal(submissions[2].input, "Read the current scoped work.", "Handover is present only on the first new turn");
  const presentation = await (await request("/api/manager/turn", "GET")).json();
  assert.deepEqual(presentation.messages.map(({ text }) => text), [prompt, "Read the current scoped work."]);

  const journal = new DatabaseSync(settings + ".manager.sqlite", { readOnly: true });
  try {
    const receipts = journal.prepare("SELECT * FROM foreground_resets ORDER BY rowid").all();
    assert.equal(receipts.length, 2, "Unsuccessful resets do not append another receipt or rotate the pointer");
    const recorded = JSON.stringify(receipts);
    assert.ok(!recorded.includes(prompt) && !recorded.includes(env.PRAXIS_HERMES_API_KEY) && !recorded.includes(operator));
  } finally { journal.close(); }
  const expiredReset = await reset("expiry-reset", replacementGeneration);
  assert.equal(expiredReset.status, 204);
  loseNativeReceipt = true;
  assert.equal((await sendTurn("expired-first-turn", "Wait for the native receipt.")).status, 503);
  const old = new DatabaseSync(settings + ".manager.sqlite");
  try {
    assert.equal(old.prepare("UPDATE foreground_resets SET first_sent_at = ? WHERE reset_id = ?")
      .run(Date.now() - 86_400_001, "expiry-reset").changes, 1);
  } finally { old.close(); }
  await host.close();
  host = await open();
  const nativeAttempts = submissions.length;
  const expired = await sendTurn("expired-first-turn", "Wait for the native receipt.");
  assert.equal(expired.status, 409, "An older uncertain handover remains fenced after restart");
  assert.equal((await expired.json()).code, "uncertain");
  assert.equal(submissions.length, nativeAttempts);
});

test("the reset scope recognizes an established existing workspace and protects enrollment, init and authority", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-manager-reset-scope-")));
  const workspace = join(root, "registered");
  const prepareWorkspace = (folder) => Promise.all(["worktrees", "cache", "knowledge", "state", "artifacts"]
    .map((name) => mkdir(join(folder, "praxis", name), { recursive: true })));
  const firstRun = join(root, "first-run");
  const emptyExisting = join(root, "empty-existing");
  await Promise.all([workspace, firstRun, emptyExisting].map(prepareWorkspace));
  const checkout = join(workspace, "checkout");
  execFileSync("git", ["init", "--quiet", checkout]);
  const { label, checkoutRootAnchor, repositoryAnchor, checkoutAnchor, remoteKey } =
    await readGitLayout(checkout, ".git", [workspace]);
  const registryPath = join(root, "operations.sqlite");
  const registry = new OperationalStore(registryPath);
  t.after(() => registry.close());
  const id = "workspace_12345678-2222-4333-8444-555555555555";
  const firstRunId = "workspace_22345678-2222-4333-8444-555555555555";
  const emptyId = "workspace_32345678-2222-4333-8444-555555555555";
  const register = (id, folder, mode) => {
    const input = { root: folder, name: "Reset scope fixture", kind: "personal", mode };
    const preparation = registry.workspaces.beginPreparation(input);
    registry.workspaces.register(preparation, {
      ...input, schemaVersion: 1, id, onboarding: { discovery: "waiting", managerInit: "waiting" },
    });
  };
  register(firstRunId, firstRun, "new");
  register(emptyId, emptyExisting, "existing");
  registry.workspaces.registerRepositories(emptyId, []);
  register(id, workspace, "existing");
  registry.workspaces.registerRepositories(id, [{
    path: checkout, label, alias: label, checkoutRootAnchor, repositoryAnchor, checkoutAnchor, remoteKey,
  }]);

  const authority = join(root, "authority.json");
  const writeAuthority = (database) => writeFile(authority, JSON.stringify({
    schemaVersion: 1, database,
    grants: [{ principalId: "principal_reset_scope", tokenDigest: "a".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
  }));
  await writeAuthority(registryPath);
  const environment = { PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_OPERATOR_TOKEN_DIGEST: "b".repeat(64) };
  const saved = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const routes = workspaceRoutesFromEnv();
  t.after(async () => {
    routes?.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const first = await routes.resetScope();
  assert.deepEqual(first.handover, {
    workspaceId: id, repositories: 1, initialization: "waiting",
  });
  first.verify();
  assert.equal(await routes.selectedForManager(), undefined, "Normal first-run access retains its enrollment gate");
  assert.equal(await routes.enrollmentPending(), true);

  const ledger = join(root, "manager.sqlite");
  const manager = new ManagerConversation(ledger, "praxis-manager");
  const initializer = new ManagerConversation(ledger, "praxis-manager", id);
  const reset = { key: "established-existing-reset", generation: manager.resetGeneration(first.binding, manager.current().id) };
  assert.ok(initializer.beginWorkspaceInit("still-preparing", "refresh", "fixture-gateway"));
  assert.deepEqual(manager.reset(reset, first), { kind: "busy" });
  initializer.finishWorkspaceInit("still-preparing", "completed");
  assert.equal(manager.reset(reset, first).kind, "completed");
  assert.equal(await routes.enrollmentPending(), true, "Recognition never writes first-run enrollment");

  registry.workspaces.select(firstRunId);
  assert.throws(() => first.verify());
  await assert.rejects(routes.resetScope(), /checking the selected workspace/);
  registry.workspaces.select(emptyId);
  await assert.rejects(routes.resetScope(), /checking the selected workspace/);
  registry.workspaces.select(id);
  first.verify();

  await rename(workspace, join(root, "original-registered"));
  await prepareWorkspace(workspace);
  assert.throws(() => first.verify(), /workspace folder changed/);
  const replacement = await routes.resetScope();
  assert.notEqual(replacement.binding, first.binding, "Same workspace ID is insufficient to revalidate an old reset");
  await writeAuthority(join(root, "different.sqlite"));
  assert.throws(() => replacement.verify(), /workspace authority is unavailable/);
});
