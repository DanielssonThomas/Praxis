import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSettings } from "@praxis/settings";
import { managerForegroundFromEnv } from "../../packages/shell/dist/manager/foreground.js";

async function loopback(t, handle) {
  const server = createServer(handle);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("eligible Manager entry durably resumes one native init after interruption", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-manager-init-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const operator = "fixture-local-operator-token-000001";
  const state = { workspaceId: "workspace_fixture", available: true, initialAllowed: true, refreshAllowed: true, skipped: false };
  const submissions = [];
  let runStatus = "running";
  let loseReceipt = false;
  let failPreparation = false;
  let afterBriefing;
  let source = "README.md at revision a";
  const gateway = await loopback(t, async (request, response) => {
    const send = (status, body) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    assert.equal(request.headers.authorization, "Bearer fixture-hermes");
    if (request.url.endsWith("/v1/capabilities")) return send(200, {
      platform: "hermes-agent", auth: { type: "bearer", required: true },
      features: { run_submission: true, run_status: true, runs_idempotency: { supported: true, durable: true, retention_seconds: 86400 } },
    });
    if (request.url.endsWith("/v1/toolsets")) return send(200, { data: [{ name: "skills", enabled: true, configured: true }] });
    if (request.url.endsWith("/v1/runs") && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks));
      const runId = "run_init_fixture_" + submissions.length;
      submissions.push({ key: request.headers["idempotency-key"], payload, runId });
      if (loseReceipt) { response.destroy(); return; }
      return send(202, { run_id: runId });
    }
    const inspected = submissions.find(({ runId }) => request.url.endsWith("/v1/runs/" + runId));
    if (inspected) {
      const output = runStatus === "completed" ? "Workspace ready." : "";
      if (output) inspected.output = output;
      return send(200, { run_id: inspected.runId, session_id: inspected.payload.session_id, status: runStatus, output });
    }
    const session = /\/api\/sessions\/([^/]+)\/messages/.exec(request.url)?.[1];
    if (session) {
      const data = submissions.filter(({ payload, output }) => payload.session_id === session && output).flatMap(({ payload, output }, index) => [
        { id: index * 2 + 1, role: "user", content: payload.input },
        { id: index * 2 + 2, role: "assistant", content: output },
      ]);
      return send(200, { session_id: session, pagination: { limit: 24, offset: 0, order: "latest", returned: data.length }, data });
    }
    return send(404, {});
  });
  for (const [name, value] of Object.entries({
    PRAXIS_DESKTOP_HOST: "1", PRAXIS_HERMES_ORIGIN: gateway + "/p/praxis-manager", PRAXIS_HERMES_API_KEY: "fixture-hermes",
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
  })) {
    const prior = process.env[name];
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
    process.env[name] = value;
  }
  const settingsFile = join(directory, "settings.json");
  await writeFile(settingsFile, JSON.stringify(defaultSettings()));
  const render = async (name, instruction) => failPreparation ? null
    : "[IMPORTANT: The user has invoked the " + name + " skill.]\n" + instruction;
  const makeManager = () => managerForegroundFromEnv(settingsFile, undefined, undefined, undefined, render, {
    load: async () => {
      const workspaceId = state.workspaceId;
      const verify = () => assert.equal(state.workspaceId, workspaceId, "The workspace selection changed.");
      return { ...state, verify, briefing: async () => {
        await afterBriefing?.();
        return { data: { source }, verify };
      }, complete: (outcome) => { if (outcome === "completed") state.initialAllowed = false; } };
    },
  });
  let manager = makeManager();
  const origin = await loopback(t, async (request, response) => {
    if (!await manager.serve(request, response)) response.writeHead(404).end();
  });
  const request = (body, token = operator) => fetch(origin + "/api/manager/turn", {
    method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + token, Origin: origin, "Content-Type": "application/json" },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  const enter = (turnId = "fixture-trigger") => request({ turnId, prompt: "/init", intent: "initial", workspaceId: state.workspaceId });
  const refresh = (turnId) => request({ turnId, prompt: "/init", intent: "refresh", workspaceId: state.workspaceId });

  state.initialAllowed = false;
  assert.equal((await enter()).status, 409, "A valid existing profile must not initialize automatically.");
  state.skipped = true;
  state.refreshAllowed = false;
  assert.equal((await (await request()).json()).workspaceInit.state, "skipped");
  assert.equal((await enter()).status, 409);
  assert.equal((await refresh("deferred-discovery")).status, 409);
  assert.equal((await request({ turnId: "reserved-alias", prompt: "/praxis_workspace_init" })).status, 409);
  assert.equal((await request({ turnId: "foreign-scope", prompt: "/init", intent: "initial", workspaceId: "workspace_other" })).status, 409);
  assert.equal(submissions.length, 0);

  Object.assign(state, { initialAllowed: true, refreshAllowed: true, skipped: false });
  assert.equal((await (await request()).json()).workspaceInit.state, "eligible");
  const concurrent = await Promise.all([enter(), enter("repeat-trigger")]);
  assert.ok(concurrent.some(({ status }) => status === 200), "Finalized first-run Manager entry should submit the scoped native skill.");
  for (const reply of concurrent) {
    assert.ok([200, 409, 423].includes(reply.status));
    if (reply.status === 200) await reply.body.cancel();
  }
  assert.equal(submissions.length, 1);
  assert.match(submissions[0].payload.input, /praxis-workspace-init/);
  assert.equal(state.initialAllowed, true, "Acceptance alone must not advance the verified milestone.");

  manager = makeManager();
  runStatus = "completed";
  const reopened = await enter();
  assert.equal(reopened.status, 200);
  const frames = (await reopened.text()).trim().split("\n").map(JSON.parse);
  assert.equal(frames.at(-1).snapshot.status, "completed");
  assert.equal(state.initialAllowed, false);
  assert.equal(submissions.length, 1, "Reload and restart must recover the native receipt without a second submission.");

  source = "README.md at revision b from a newly registered checkout";
  runStatus = "running";
  const again = await refresh("explicit-refresh");
  assert.equal(again.status, 200);
  const duringRefresh = await (await request()).json();
  assert.equal(duringRefresh.workspaceInit.state, "running");
  assert.deepEqual(duringRefresh.workspaceHistory.map(({ text }) => text), ["/init", "Workspace ready."]);
  runStatus = "failed";
  await again.text();
  const failedRefresh = await (await request()).json();
  assert.equal(failedRefresh.workspaceInit.state, "failed");
  assert.deepEqual(failedRefresh.workspaceHistory, duringRefresh.workspaceHistory);
  assert.equal(submissions.length, 2);
  assert.notEqual(submissions[0].key, submissions[1].key, "Only the explicit refresh receives a new key.");
  assert.equal(submissions[0].payload.session_id, submissions[1].payload.session_id);
  assert.match(submissions[1].payload.input, /revision b/);
  assert.doesNotMatch(submissions[1].payload.input, /revision a/);

  Object.assign(state, { workspaceId: "workspace_lost_reply", initialAllowed: true });
  loseReceipt = true;
  assert.equal((await enter("lost-acceptance")).status, 409);
  assert.equal(submissions.length, 3);
  assert.notEqual(submissions[0].payload.session_id, submissions[2].payload.session_id);
  assert.notEqual(submissions[0].key, submissions[2].key);
  manager = makeManager();
  const unresolved = (await (await request()).json()).workspaceInit;
  assert.equal(unresolved.state, "uncertain");
  assert.equal(unresolved.canRefresh, false);
  const uncertain = await enter("different-auto-trigger");
  assert.equal(uncertain.status, 409);
  assert.equal((await uncertain.json()).code, "uncertain");
  assert.equal((await refresh("explicit-while-uncertain")).status, 423);
  assert.equal(submissions.length, 3, "An unknown acceptance must never issue another payable POST.");

  loseReceipt = false;
  runStatus = "completed";
  const chat = await request({ turnId: "ordinary-chat", prompt: "Continue the usual Manager conversation." });
  assert.equal(chat.status, 200);
  await chat.text();
  assert.equal(submissions.length, 4, "An uncertain optional init must not block ordinary Manager chat.");
  assert.equal(submissions[3].payload.input, "Continue the usual Manager conversation.");
  assert.notEqual(submissions[2].payload.session_id, submissions[3].payload.session_id);

  Object.assign(state, { workspaceId: "workspace_before_prepare", initialAllowed: true });
  afterBriefing = () => { state.workspaceId = "workspace_after_prepare"; };
  assert.equal((await enter()).status, 409);
  assert.equal(submissions.length, 4, "A changed workspace after preparation must not reach Hermes.");

  Object.assign(state, { workspaceId: "workspace_retry_preparation", initialAllowed: true });
  afterBriefing = undefined;
  failPreparation = true;
  const failedPreparation = await enter("preparation-failed");
  assert.equal(failedPreparation.status, 409);
  assert.equal((await failedPreparation.json()).code, "retryable");
  assert.equal(submissions.length, 4);
  manager = makeManager();
  const recoverable = (await (await request()).json()).workspaceInit;
  assert.equal(recoverable.state, "retryable");
  assert.equal(recoverable.intent, "initial");
  assert.equal(recoverable.canRefresh, false);
  assert.equal((await refresh("refresh-must-not-replace-preparation")).status, 423);
  const whileFailed = await request({ turnId: "ordinary-after-failure", prompt: "Keep using Manager after preparation fails." });
  assert.equal(whileFailed.status, 200);
  await whileFailed.text();
  failPreparation = false;
  const retried = await enter(recoverable.turnId);
  assert.equal(retried.status, 200);
  await retried.text();
  assert.equal(submissions.length, 6);
  assert.equal(state.initialAllowed, false);

  Object.assign(state, { workspaceId: "workspace_profile_change", initialAllowed: true });
  afterBriefing = () => {
    const settings = defaultSettings();
    settings.manager.profile = "another-manager";
    return writeFile(settingsFile, JSON.stringify(settings));
  };
  const profileChanged = await enter("profile-changed-during-briefing");
  if (profileChanged.status === 200) await profileChanged.text();
  assert.equal(profileChanged.status, 409, "An outdated Manager profile must receive no workspace evidence.");
  assert.equal(submissions.length, 6);
});
