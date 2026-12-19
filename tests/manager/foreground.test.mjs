import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";
import { ManagerConversation } from "../../packages/shell/dist/manager/conversation.js";
import { startShell, stopProcess } from "../runtime/hermes/fixture.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");

test("an unacknowledged skill run retains the same Hermes input after a restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-manager-skill-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "manager.sqlite");
  const manager = new ManagerConversation(file, "praxis-manager");
  const { id: sessionId, taskId } = manager.current();
  const turnId = "skill-turn";
  const prompt = "/user-skill Review this file.";
  const rendered = "Original Hermes skill invocation.";
  assert.equal(manager.beginTurn(sessionId, turnId, prompt).kind, "ready");
  assert.equal(manager.stageSkillPrompt(sessionId, turnId, rendered), rendered);

  const reopened = new ManagerConversation(file, "praxis-manager");
  assert.equal(reopened.beginTurn(sessionId, turnId, prompt).skillPrompt, rendered);
  assert.equal(reopened.stageSkillPrompt(sessionId, turnId, "Edited skill."), rendered);
  assert.equal(reopened.beginTurn(sessionId, turnId, "/user-skill With different input.").kind, "stale");
  const receipt = { schemaVersion: 1, sessionId, taskId, runId: "run_native_skill" };
  reopened.recordRun(turnId, receipt);
  assert.deepEqual(reopened.beginTurn(sessionId, turnId, prompt).assignment, receipt);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM foreground_skill_prompts").get().count, 0);
  } finally {
    db.close();
  }
});

test("turn inspection and replay require the original workspace generation", async t => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-turn-scope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "manager.sqlite");
  const owner = new ManagerConversation(file, "praxis-manager");
  const { id, taskId } = owner.current();
  const a = owner.resetGeneration("selected-workspace", id);
  const b = owner.resetGeneration("other-workspace", id);
  assert.equal(owner.beginTurn(id, "check", "Read only", undefined, a).kind, "ready");
  owner.recordRun("check", { schemaVersion: 1, sessionId: id, taskId, runId: "run_check" });
  const reconnected = new ManagerConversation(file, "praxis-manager");
  assert.equal(reconnected.inspectTurn(id, "check", b), undefined);
  assert.equal(reconnected.beginTurn(id, "check", "Read only", undefined, b).kind, "stale");
  assert.equal(reconnected.beginTurn(id, "check", "Read only").kind, "stale");
  assert.equal(reconnected.inspectTurn(id, "check", a).assignment.runId, "run_check");
});

test("the local manager route authenticates the operator and durably resets only a settled foreground conversation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-foreground-route-"));
  let shell;
  const submissions = [];
  let nativeAvailable = true;
  let nativeSubmission = "accepted";
  let nativeStatus = "completed";
  let holdInspection;
  const calls = [];
  const task = { schemaVersion: 1, id: "task_card", title: "Authoritative local task" };
  const foreign = { schemaVersion: 1, id: "task_foreign", title: "Foreign local task" };
  const worker = { schemaVersion: 1, id: "session_card", taskId: task.id };
  const approvalEvent = {
    schemaVersion: 1, id: "event_preserved_approval", kind: "action.evaluation",
    subject: { kind: "action", id: "action_preserved" }, occurredAt: "2026-01-01T00:00:00Z",
    details: {
      type: "action_lifecycle", requestId: "event_preserved_request", actionId: "action_preserved",
      transition: {
        stage: "evaluation",
        value: {
          mode: "approval", scopeDigest: "0".repeat(64), expiresAt: "2026-01-02T00:00:00Z",
          approval: { schemaVersion: 1, id: "approval_preserved", actionId: "action_preserved" },
        },
      },
    },
  };
  const output = ["Fixture task inspected.", "", `[[praxis:task:${task.id}]]`, `[[praxis:session:${worker.id}]]`,
    "[[praxis:task:task_missing]]", `[[praxis:task:${foreign.id}]]`, "[[praxis:task:session_invalid]]"].join("\n");
  const server = createServer(async (request, response) => {
    calls.push(request.url);
    const json = (status, value) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    const route = request.url.replace("/p/praxis-manager", "");
    if (request.headers.authorization !== "Bearer fake-local-hermes") return json(401, {});
    if (route === "/v1/capabilities") return json(nativeAvailable ? 200 : 503, {
      platform: "hermes-agent",
      auth: { type: "bearer", required: true },
      features: { run_submission: true, run_status: true },
    });
    if (route === "/v1/toolsets") return json(200, { data: [
      { name: "skills", description: "Native skills", enabled: true, configured: true },
      { name: "browser", description: "Browser", enabled: true, configured: false },
    ] });
    if (route === "/v1/skills") return json(200, { data: [
      { name: "user-skill", description: "My skill", path: "fixture-private-path" },
    ] });
    if (route === "/v1/runs" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.input, "Read the current task.");
      if (nativeSubmission === "refused") return json(400, {});
      const runId = "run_manager_fixture" + (submissions.length || "");
      submissions.push({ runId, sessionId: body.session_id });
      return json(202, nativeSubmission === "ambiguous" ? {} : { run_id: runId });
    }
    const submitted = submissions.find(({ runId }) => route === "/v1/runs/" + runId);
    if (submitted) {
      const hold = holdInspection;
      holdInspection = undefined;
      await hold?.();
      return json(200, {
        run_id: submitted.runId, session_id: submitted.sessionId, status: nativeStatus,
        output, usage: { input_tokens: 8, output_tokens: 2 },
      });
    }
    return json(404, {});
  });
  t.after(async () => {
    await stopProcess(shell?.processHandle);
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const operator = randomBytes(32).toString("base64url");
  const authority = join(directory, "authority.json");
  const database = join(directory, "local.sqlite");
  const store = new OperationalStore(database);
  try {
    store.recordTask(task);
    store.recordTask(foreign);
    store.recordSession(worker);
    store.appendEvent(approvalEvent);
  } finally {
    store.close();
  }
  const grantedState = JSON.stringify({
    schemaVersion: 1, database, grants: [{
      principalId: "principal_manager_fixture", tokenDigest: digest("fixture-mcp-only"),
      taskIds: [task.id, "task_missing"], sessions: [{ sessionId: worker.id, canReport: false }], actionKinds: [],
    }, {
      principalId: "principal_foreign_fixture", tokenDigest: digest("fixture-foreign"),
      taskIds: [foreign.id], sessions: [], actionKinds: [],
    }],
  });
  await writeFile(authority, grantedState);
  const environment = {
    PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_OPERATOR_TOKEN_DIGEST: digest(operator),
    PRAXIS_HERMES_ORIGIN: `http://127.0.0.1:${server.address().port}/p/praxis-manager`,
    PRAXIS_HERMES_API_KEY: "fake-local-hermes",
    PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: "principal_manager_fixture",
  };
  shell = await startShell(directory, environment);
  const submit = (body, token = operator, origin = new URL(shell.origin).origin) => fetch(
    new URL("/api/manager/turn", shell.origin), {
      method: "POST",
      headers: { Origin: origin, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const auth = (token) => fetch(new URL("/api/manager/turn", shell.origin), {
    method: "HEAD", headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal((await auth("fixture-mcp-only")).status, 401);
  assert.equal((await auth(operator)).status, 204);
  const turn = { turnId: "first-message", prompt: "Read the current task." };
  assert.equal((await submit(turn, "fixture-mcp-only")).status, 401);
  assert.equal((await submit(turn, operator, "http://example.invalid")).status, 403);
  assert.equal((await submit({ ...turn, sessionId: "session_spoofed" })).status, 400);
  assert.equal((await submit({ ...turn, turnId: "bad/id" })).status, 400);
  const catalog = (kind, token = operator, method = "GET") => fetch(
    new URL("/api/manager/catalog/" + kind, shell.origin),
    { method, headers: { Authorization: `Bearer ${token}`, Origin: new URL(shell.origin).origin } },
  );
  assert.equal((await catalog("skills", "fixture-mcp-only")).status, 401);
  assert.equal((await catalog("tools", operator, "POST")).status, 405);
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await catalog("skills")).json(), [
    { name: "user-skill", description: "My skill", available: true },
  ]);
  assert.deepEqual(await (await catalog("tools")).json(), [
    { name: "skills", description: "Native skills", available: true },
    { name: "browser", description: "Browser", available: false },
  ]);
  assert.equal(submissions.length, 0);

  const response = await submit(turn);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/x-ndjson\b/);
  const records = (await response.text()).trim().split("\n").map(JSON.parse);
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, "snapshot");
  assert.equal(records[0].runId, "run_manager_fixture");
  assert.equal(records[0].snapshot.sessionId, "session_foreground_manager");
  assert.equal(records[0].snapshot.status, "completed");
  assert.equal(records[0].snapshot.output.text, "Fixture task inspected.");
  assert.deepEqual(records[0].resources, [
    { kind: "task", task }, { kind: "session", session: worker },
    { kind: "unavailable", resource: "task" }, { kind: "unavailable", resource: "task" },
  ]);
  assert.equal(records[0].usage.inputTokens, 8);
  assert.equal(submissions.length, 1);
  assert.ok(calls.every((path) => path.startsWith("/p/praxis-manager/")));
  const reset = (token = operator, origin = new URL(shell.origin).origin) => fetch(
    new URL("/api/manager/reset", shell.origin), {
      method: "POST", headers: { Origin: origin, Authorization: `Bearer ${token}` },
    },
  );
  assert.equal((await reset("fixture-mcp-only")).status, 401);
  assert.equal((await reset(operator, "http://example.invalid")).status, 403);
  nativeSubmission = "refused";
  assert.equal((await submit({ ...turn, turnId: "native-refusal" })).status, 409);
  nativeSubmission = "accepted";
  nativeAvailable = false;
  assert.equal((await reset()).status, 503);
  assert.equal((await submit({ ...turn, turnId: "unavailable-preflight" })).status, 409);
  nativeAvailable = true;
  const blockedTurn = { ...turn, turnId: "active-message" };
  const inspectTurn = async (input = blockedTurn, token = operator) =>
    submit({ kind: "inspect_turn", turnId: input.turnId }, token);
  assert.equal((await (await inspectTurn({ turnId: "native-refusal" })).json()).status, "refused");
  nativeStatus = "running";
  const active = await submit(blockedTurn);
  assert.equal(active.status, 200);
  assert.equal(submissions[1].sessionId, submissions[0].sessionId, "Failed reset must retain the original native session.");
  assert.equal((await reset()).status, 409);
  await active.body.cancel();
  assert.equal((await inspectTurn(blockedTurn, "fixture-mcp-only")).status, 401);
  const current = await inspectTurn();
  assert.equal(current.status, 200);
  const live = await current.json();
  assert.equal(live.turnId, blockedTurn.turnId);
  assert.equal(live.status, "running");
  assert.equal(live.runId, submissions[1].runId);
  assert.match(live.nextAction, /inspect/i);
  assert.ok(!JSON.stringify(live).includes(blockedTurn.prompt));
  assert.equal((await inspectTurn({ turnId: "different" })).status, 409);
  assert.equal((await submit({ ...blockedTurn, prompt: "Different prompt." })).status, 409);
  const receipt = await submit({ ...blockedTurn, returnAfterAcceptance: true });
  assert.equal(receipt.status, 202);
  assert.equal((await receipt.json()).runId, live.runId);
  assert.equal(submissions.length, 2, "recovery cannot submit a second run");

  const restart = async () => {
    await stopProcess(shell.processHandle);
    shell = await startShell(directory, environment);
  };
  await restart();
  assert.equal((await reset()).status, 409, "Restart preserves the unresolved native turn.");
  assert.equal((await (await inspectTurn()).json()).runId, live.runId);
  nativeAvailable = false;
  assert.equal((await (await inspectTurn()).json()).status, "unavailable");
  nativeAvailable = true;
  nativeStatus = "unknown";
  assert.equal((await (await inspectTurn()).json()).status, "unknown");
  assert.equal((await reset()).status, 409, "An unknown native state is unresolved.");
  const secondTurn = { ...turn, turnId: "second-message" };
  assert.equal((await submit(secondTurn)).status, 423);
  nativeStatus = "completed";
  let releaseInspection;
  let observeInspection;
  const inspected = new Promise((resolve) => { observeInspection = resolve; });
  holdInspection = () => {
    observeInspection();
    return new Promise((resolve) => { releaseInspection = resolve; });
  };
  const racedTurn = submit({ ...turn, turnId: "raced-with-reset" });
  await inspected;
  try {
    assert.equal((await reset()).status, 204);
  } finally {
    releaseInspection();
  }
  assert.equal((await racedTurn).status, 409, "A turn already being admitted cannot cross the reset.");

  await restart();
  assert.equal((await submit(turn)).status, 409, "A pre-reset retry cannot reach the new native session.");
  assert.equal((await submit(blockedTurn)).status, 409);
  assert.equal((await inspectTurn()).status, 409, "a reset cannot expose the previous generation");
  assert.equal(submissions.length, 2);
  const submitted = await submit(secondTurn);
  assert.equal(submitted.status, 200);
  await submitted.text();
  const recovered = await (await inspectTurn(secondTurn)).json();
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.output.text, "Fixture task inspected.");
  assert.doesNotMatch(JSON.stringify(recovered), /praxis:task:|task_foreign|session_foreground|private/);
  assert.notEqual(submissions[2].sessionId, submissions[0].sessionId);
  const continued = await submit({ ...turn, turnId: "continue-message", returnAfterAcceptance: true });
  assert.equal(continued.status, 202);
  assert.equal((await continued.json()).status, "accepted");
  nativeStatus = "failed";
  assert.equal((await (await inspectTurn({ turnId: "continue-message" })).json()).status, "failed");
  assert.equal(submissions.length, 4);
  nativeStatus = "completed";
  assert.equal(submissions[3].sessionId, submissions[2].sessionId);
  assert.equal((await reset()).status, 204);
  const repeated = await submit({ ...turn, turnId: "after-second-reset" });
  assert.equal(repeated.status, 200);
  await repeated.text();
  assert.notEqual(submissions[4].sessionId, submissions[3].sessionId);
  assert.ok(calls.every((path) => path.startsWith("/p/praxis-manager/")));

  const ambiguous = { ...turn, turnId: "uncertain-receipt" };
  nativeSubmission = "ambiguous";
  assert.equal((await submit(ambiguous)).status, 503);
  assert.equal((await (await inspectTurn(ambiguous)).json()).status, "unconfirmed");
  assert.equal((await reset()).status, 409);
  nativeSubmission = "refused";
  assert.equal((await submit(ambiguous)).status, 503, "A failed retry cannot clear a previously uncertain receipt.");
  assert.equal((await reset()).status, 409);

  assert.equal(await readFile(authority, "utf8"), grantedState);
  const preserved = new OperationalStore(database);
  try {
    assert.deepEqual(preserved.getSession(worker.id), worker);
    assert.deepEqual(preserved.getEvent(approvalEvent.id), approvalEvent);
  } finally {
    preserved.close();
  }
});
