import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { approvalRoutesFromEnv } from "@praxis/approvals/http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { ApprovalService } from "@praxis/approvals";
import { HermesRuntimeError } from "@praxis/hermes-runtime";
import { workerReplyAcknowledgementId } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";

const task = { schemaVersion: 1, id: "task_approval", title: "Scoped Runtime Fixture" };
const session = { schemaVersion: 1, id: "session_approval", taskId: task.id };
const assignment = { schemaVersion: 1, taskId: task.id, sessionId: session.id, runId: "run_approval" };
const actor = "principal_fixture";
const execute = promisify(execFile);

function fixture(t, settings = {}) {
  const directory = mkdtempSync(join(tmpdir(), "praxis-approvals-"));
  const database = join(directory, "state.sqlite");
  const stores = [];
  function open() {
    const store = new OperationalStore(database);
    stores.push(store);
    return store;
  }
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = open();
  store.recordTask(task);
  store.recordSession(session);
  const grants = [{
    principalId: actor,
    tokenDigest: "1".repeat(64),
    taskIds: [task.id],
    sessions: [{ sessionId: session.id, canReport: true, assignment: { ...assignment } }],
    actionKinds: ["session.inspect", "session.stop"],
  }];
  const time = { now: Date.parse("2026-07-28T10:30:00Z") };
  const calls = [];
  const native = (status) => ({
    schemaVersion: 1, taskId: task.id, sessionId: session.id, status,
    output: { availability: "unavailable", reason: "Fixture did not publish output" },
  });
  function service(databaseStore = store) {
    return new ApprovalService({
      store: databaseStore,
      loadGrants: async () => grants,
      now: () => time.now,
      taskDelegation: settings.taskDelegation,
      runtime: {
        async inspectAssignment(reference) {
          calls.push({ method: "inspect", reference });
          return native("running");
        },
        async stopAssignment(reference, authorize) {
          settings.beforeStop?.();
          await authorize();
          calls.push({ method: "stop", reference });
          if (settings.stop) await settings.stop();
          return native("stopping");
        },
      },
    });
  }
  function request(id, kind = "session.stop", target = { kind: "session", id: session.id }, eventId = `event_request_${id}`) {
    const event = {
      schemaVersion: 1,
      id: eventId,
      kind: "action.requested",
      subject: target,
      occurredAt: "2030-01-01T00:00:00Z",
      details: {
        type: "action_request",
        actorId: actor,
        action: { schemaVersion: 1, id: `action_${id}`, kind, target },
      },
    };
    store.appendEvent(event);
    return event;
  }
  return { calls, database, directory, grants, open, request, service, time };
}

test("large Activity reads let the Manager verify the current service before its ownership check expires", async t => {
  const { observeManagedMcp } = await import("../scripts/desktop/setup-mcp.mjs");
  const { managerMcpBuildProof } = await import("@praxis/mcp");
  const expected = { build: "3".repeat(64), instance: "4".repeat(64), pid: process.pid };
  const key = "5".repeat(64);
  const binding = "fixture";
  const server = createServer((request, response) => {
    const challenge = request.headers["x-praxis-owner-challenge"];
    response.writeHead(204, {
      "x-praxis-managed-build": expected.build,
      "x-praxis-managed-instance": expected.instance,
      "x-praxis-managed-pid": String(expected.pid),
      "x-praxis-managed-proof": managerMcpBuildProof(binding, key, challenge, expected),
    }).end();
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close());
  const observe = () => observeManagedMcp({ endpoint: "http://127.0.0.1:" + server.address().port + "/mcp",
    credential: "fixture", binding, key, expected });
  assert.equal((await observe()).state, "current");
  // Model synchronous per-request display checks. The history as a whole
  // takes longer than the 900 ms owner deadline, even with no network delay.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const f = fixture(t, { taskDelegation: { managedForDisplay() { Atomics.wait(gate, 0, 0, 12); } } });
  const ids = Array.from({ length: 90 }, (_, i) => f.request("busy_" + i).id);
  const [owner, items] = await Promise.all([observe(), f.service().list()]);
  assert.equal(owner.state, "current");
  assert.deepEqual(items.map(item => item.requestId), ids);
  assert.deepEqual(f.calls, []);
});

test("large Activity reads recheck visibility for earlier pages before returning the result", async t => {
  let allowed = true;
  let observed = 0;
  let countWhenSwitched;
  const f = fixture(t, { taskDelegation: {
    localVisibility: () => allowed,
    managedForDisplay() {
      if (++observed === 1) setImmediate(() => {
        countWhenSwitched = observed;
        allowed = false;
      });
    },
  } });
  for (let i = 0; i < 80; i++) f.request("switched_" + i);
  const rows = await f.service().list();
  assert.ok(countWhenSwitched > 0 && countWhenSwitched < 80);
  assert.equal(rows.length, 0);
  assert.deepEqual(f.calls, []);
});

function decision(activity, value = "approve") {
  return { requestId: activity.requestId, approvalId: activity.approval.id, decision: value };
}

test("a reviewed continuation presents only its exact durable successor acknowledgement", async (t) => {
  for (const [name, scopeChange, reporter, expected] of [
    ["exact successor", {}, "principal_managed_fixture", "86"],
    ["original run", { run: 85 }, "principal_managed_fixture", undefined],
    ["wrong workspace", { workspaceId: "workspace_other" }, "principal_managed_fixture", undefined],
    ["wrong card", { card: "t_abcd0001" }, "principal_managed_fixture", undefined],
    ["wrong board", { boardIdentity: "f".repeat(64) }, "principal_managed_fixture", undefined],
    ["wrong original Worker request", { requestId: "event_other_worker" }, "principal_managed_fixture", undefined],
    ["wrong reporter", {}, "principal_managed_other", undefined],
  ]) await t.test(name, async (t) => {
    const scopeDigest = "d".repeat(64);
    const selected = fixture(t, { taskDelegation: {
      authorizesLocal: ({ action }) => action.kind === "task.resume",
      localVisibility: () => true,
      preview: async () => ({ scopeDigest, sessionId: session.id }),
      async execute({ requestId }, expectedScope) {
        resumeCalls += 1;
        assert.equal(expectedScope, scopeDigest);
        assert.ok(store.managerResumes.admit(requestId, scopeDigest));
        store.managerResumes.settle(requestId, "released");
        return { schemaVersion: 1, taskId: task.id, sessionId: session.id, status: "queued",
          output: { availability: "unavailable", reason: "The dispatcher owns the next claim." } };
      },
    } });
    let resumeCalls = 0;
    const store = selected.open();
    const target = { kind: "task", id: task.id };
    const message = selected.request("refused_worker_answer", "task.message", target, `event_message_${"a".repeat(64)}`);
    const resume = selected.request("approved_worker_resume", "task.resume", target);
    const questionId = "event_worker_question_fixture";
    const workerId = `worker_${"b".repeat(64)}`;
    const questionScope = { workspaceId: "workspace_fixture", requestId: "event_original_worker", workerId,
      boardIdentity: "a".repeat(64), card: "t_12345678", run: 85, claim: "e".repeat(64) };
    const { workspaceId, requestId: originalRequestId, card, claim: priorClaim } = questionScope;
    assert.ok(store.workerWorktrees.reserve({ schemaVersion: 1, id: workerId, requestId: originalRequestId,
      taskId: task.id, sessionId: session.id, path: join(selected.directory, "worker"), source: { workspaceId }, native: { taskId: card } }));
    const boardPath = join(selected.directory, "kanban.db");
    assert.ok(store.workerWorktrees.reserveMessage({ requestId: message.id, workerId, workspaceId, board: "fixture-board",
      boardIdentity: questionScope.boardIdentity, card, run: 85, questionId, scopeDigest: "b".repeat(64),
      manager: { principalId: actor, grantDigest: "7".repeat(64) }, admission: { operation: "message_fixture", digest: "b".repeat(64),
        scope: { card, run: 85, claim: priorClaim, board: boardPath, author: actor, text: "Use the approved value." } } }));
    const report = (id, kind, details) => ({ schemaVersion: 1, id, kind, occurredAt: "2026-07-28T10:30:01Z",
      subject: { kind: "session", id: session.id }, details: { type: "worker_report", actorId: "principal_managed_fixture",
        message: "Review the captured answer.", ...details } });
    store.appendEvent(report(questionId, "worker.question", { questionScope }));
    assert.ok(store.managerResumes.record({ requestId: resume.id, originalRequestId, workerId, workspaceId, taskId: task.id,
      sessionId: session.id, scopeDigest, recoverySource: "fixture", questionText: "Review the captured answer.", admission: {
      operation: "resume_fixture", digest: "b".repeat(64), scope: { card, board: boardPath, prior: 85, priorClaim, questionId,
          replyId: message.id, answer: "Use the approved value.", receiver: "fixture", reason: "Awaiting an answer.",
          guidance: "Proceed after reading the approved answer.", blockKind: "needs_input",
        },
      } }));
    const service = selected.service();
    const refused = await service.inspect(message.id);
    assert.equal(refused.state, "refused");
    const attention = await service.inspect(resume.id);
    assert.equal(attention.state, "attention");
    const approval = decision(attention);
    const released = await service.decide(approval);
    assert.equal(released.state, "resolved");
    assert.equal(released.resumeReview.acknowledgedRunId, undefined);

    const ack = report(workerReplyAcknowledgementId(message.id), "worker.progress", { actorId: reporter,
      acknowledgesReply: message.id, acknowledgementScope: { ...questionScope, run: 86, claim: "c".repeat(64), ...scopeChange } });
    assert.equal(store.appendEvent(ack), "inserted");
    assert.equal(store.appendEvent(ack), "duplicate");
    const reopened = selected.service(selected.open());
    const inspected = await reopened.inspect(resume.id);
    assert.equal(inspected.state, "resolved");
    assert.equal(inspected.resumeReview.runId, "85");
    assert.equal(inspected.resumeReview.acknowledgedRunId, expected);
    const activities = await reopened.list();
    assert.equal(activities.find(activity => activity.requestId === resume.id).resumeReview.acknowledgedRunId, expected);
    assert.deepEqual(activities.find(activity => activity.requestId === message.id), refused);
    await assert.rejects(reopened.decide(approval), { code: "already_decided" });
    assert.equal(resumeCalls, 1);
  });
});

test("read observation rejects an operator now listed as a scoped grant", async t => {
  const { database, directory, grants, open } = fixture(t);
  const token = 'pax20-temporary-local-operator-token';
  const digest = createHash('sha256').update(token).digest('hex');
  const file = join(directory,'authority.json');
  const config = {schemaVersion:1,database,grants};
  writeFileSync(file,JSON.stringify(config));
  const environment = {PRAXIS_OPERATOR_TOKEN_DIGEST:digest,PRAXIS_MCP_CONFIG_FILE:file,
    PRAXIS_HERMES_ORIGIN:'http://127.0.0.1:9/p/praxis-manager',PRAXIS_HERMES_API_KEY:'synthetic-fixture-key'};
  const before = Object.fromEntries(Object.keys(environment).map(key => [key,process.env[key]]));
  let routes;
  try { Object.assign(process.env,environment); routes = await approvalRoutesFromEnv(); }
  finally { for (const [key,value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  const server = createServer(routes.serve).listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = {name:'Test',root:directory,kind:'work',mode:'existing'};
  const registry = open().workspaces;
  registry.register(registry.beginPreparation(request),{...request,schemaVersion:1,id:'workspace_test',onboarding:{discovery:'ready',managerInit:'ready'}});
  const observe = () => fetch(`${origin}/api/activity/observe-read`,{method:'POST',headers:{origin,authorization:`Bearer ${token}`,'content-type':'application/json'},
    body:JSON.stringify({feature:'manager_skills',operationId:'operation_manager_skills_test',workspaceId:null,attempt:1,phase:'begin'})});
  try {
    writeFileSync(file,JSON.stringify({...config,grants:[{...grants[0],tokenDigest:digest}]}));
    assert.equal((await observe()).status,503);
    assert.deepEqual(open().activityOperations.replay({workspaceId:'workspace_test'}),[]);
    writeFileSync(file,JSON.stringify(config));
    assert.equal((await observe()).status,200);
  } finally { await routes.close(); await new Promise(resolve => server.close(resolve)); }
});

test("a restricted card retains its request identity from processing to attention and invokes one exact action", async (t) => {
  const { service, request, calls, time } = fixture(t);
  const approval = service();
  const proposed = request("one");
  const [processing] = await approval.list();
  assert.equal(processing.state, "processing");
  assert.equal(processing.requestId, proposed.id);
  assert.deepEqual(calls, []);

  const attention = await approval.inspect(proposed.id);
  assert.equal(attention.state, "attention");
  assert.equal(attention.requestId, proposed.id);
  assert.deepEqual(attention.action, proposed.details.action);
  assert.equal(attention.approval.actionId, attention.action.id);
  assert.ok(Date.parse(attention.expiresAt) > time.now);
  assert.ok(Date.parse(attention.expiresAt) < Date.parse(proposed.occurredAt));
  await assert.rejects(approval.decide({ ...decision(attention), approvalId: "approval_other" }), { code: "invalid_approval" });
  assert.deepEqual(calls, []);

  const result = await approval.decide(decision(attention));
  assert.equal(result.state, "resolved");
  assert.equal(result.native.status, "stopping");
  assert.deepEqual(calls, [{ method: "stop", reference: assignment }]);
  await assert.rejects(approval.decide(decision(attention)), { code: "already_decided" });
  assert.equal(calls.length, 1);
});

test("a denial at the expiry boundary preserves the expired receipt across restart", async t => {
  const { service, request, time, open, calls } = fixture(t);
  const approval = service();
  const exact = await approval.inspect(request("late_denial").id);
  time.now = Date.parse(exact.expiresAt);
  await assert.rejects(approval.decide(decision(exact, "deny")), { code: "expired" });
  const reopened = service(open());
  assert.equal((await reopened.inspect(exact.requestId)).state, "expired");
  await assert.rejects(reopened.decide(decision(exact, "approve")), { code: "expired" });
  await assert.rejects(reopened.decide(decision(exact, "deny")), { code: "expired" });
  assert.deepEqual(calls, []);
});

test("the HTTP Activity owner refuses expired denial without overwriting the review", async t => {
  const { database, directory, grants, request, service, time } = fixture(t);
  time.now = Date.now() - 600_000;
  const review = await service().inspect(request("http_expired").id);
  const token = "local-http-expiry-operator-" + "x".repeat(20);
  const file = join(directory, "authority.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, database, grants }));
  const environment = { PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(token).digest("hex"),
    PRAXIS_MCP_CONFIG_FILE: file, PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:9/p/praxis-manager",
    PRAXIS_HERMES_API_KEY: "synthetic-fixture-key" };
  const previous = Object.entries(environment).map(([key]) => [key, process.env[key]]);
  let routes;
  try { Object.assign(process.env, environment); routes = await approvalRoutesFromEnv(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const server = createServer(routes.serve).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  try {
    const response = await fetch(origin + "/api/activity/decision", { method: "POST",
      headers: { origin, authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(decision(review, "deny")) });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "expired");
    assert.equal((await routes.list()).find(item => item.requestId === review.requestId).state, "expired");
  } finally { await routes.close(); await new Promise(resolve => server.close(resolve)); }
});

test("denial, expired approval and live grant replacement cannot execute native stop", async (t) => {
  const { service, request, calls, grants, time } = fixture(t);
  const approval = service();
  const denied = await approval.inspect(request("denied").id);
  assert.equal((await approval.decide(decision(denied, "deny"))).state, "denied");
  await assert.rejects(approval.decide(decision(denied)), { code: "already_decided" });

  const expiring = await approval.inspect(request("expired").id);
  time.now = Date.parse(expiring.expiresAt);
  await assert.rejects(approval.decide(decision(expiring)), { code: "expired" });

  const stale = await approval.inspect(request("changed").id);
  grants[0].sessions[0].assignment.runId = "run_replacement";
  const states = new Map((await approval.list()).map(({ requestId, state }) => [requestId, state]));
  assert.equal(states.get(expiring.requestId), "expired");
  assert.equal(states.get(stale.requestId), "invalidated");
  grants[0].sessions[0].assignment.runId = assignment.runId;
  await assert.rejects(approval.decide(decision(stale)), { code: "invalidated" });
  assert.deepEqual(calls, []);
});

test("a prepared approval can return a durable receipt while its one native dispatch is running", { timeout: 8000 }, async t => {
  const pending = Promise.withResolvers();
  let dispatches = 0, visible = true, digest = "a".repeat(64);
  const f = fixture(t, { taskDelegation: {
    localVisibility: () => visible,
    async preview() { return digest; },
    async execute() { dispatches++; return pending.promise; },
  } });
  f.grants[0].actionKinds.push("task.delegate");
  const host = f.service();
  const inspect = id => host.inspect(f.request(id, "task.delegate", { kind: "task", id: task.id }).id);
  const send = (review, value = "approve") => host.decide({ ...decision(review, value), returnAfterAcceptance: true });
  const original = await inspect("receipt");
  const receipt = await send(original);
  assert.equal(receipt.state, "processing");
  assert.equal(receipt.requestId, original.requestId);
  assert.equal(dispatches, 1);
  assert.equal((await host.inspect(original.requestId)).state, "processing");
  const reconnect = f.service(f.open());
  assert.equal((await reconnect.inspect(original.requestId)).state, "uncertain");
  await assert.rejects(reconnect.decide(decision(original)), { code: "already_decided" });
  visible = false;
  await assert.rejects(host.inspect(original.requestId), { code: "not_found" });
  visible = true;
  pending.resolve({ schemaVersion: 1, taskId: task.id, sessionId: session.id, status: "queued",
    output: { availability: "unavailable", reason: "Synthetic dispatch." } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await reconnect.inspect(original.requestId)).state, "resolved");
  await assert.rejects(send(original), { code: "already_decided" });
  assert.equal((await send(await inspect("deny_receipt"), "deny")).state, "denied");
  const stale = await inspect("stale_receipt");
  digest = "b".repeat(64);
  await assert.rejects(send(stale), { code: "invalidated" });
  const expired = await inspect("expired_receipt");
  f.time.now += 301_000;
  await assert.rejects(send(expired), { code: "expired" });
  assert.equal(dispatches, 1);
});

test("an exact task delegation approval launches once and denies stale or refused requests", async (t) => {
  let scope = "a".repeat(64);
  const delegated = [];
  const native = {
    schemaVersion: 1, taskId: task.id, sessionId: session.id, status: "running",
    output: { availability: "unavailable", reason: "The worker has started." },
  };
  const { service, request, grants, open, calls } = fixture(t, {
    taskDelegation: {
      async preview(item) {
        assert.equal(item.actorId, actor);
        assert.deepEqual(item.action.target, { kind: "task", id: task.id });
        return scope;
      },
      async execute(item, fingerprint) {
        delegated.push({ requestId: item.requestId, fingerprint });
        return native;
      },
    },
  });
  grants[0].actionKinds.push("task.delegate");
  const taskRequest = (id) => request(id, "task.delegate", { kind: "task", id: task.id });
  const approval = service();
  const allowed = taskRequest("task_allow");
  const attention = await approval.inspect(allowed.id);
  assert.equal(attention.state, "attention");
  assert.deepEqual(delegated, []);
  const outcome = await approval.decide(decision(attention));
  assert.equal(outcome.state, "resolved");
  assert.deepEqual(outcome.native, native);
  await assert.rejects(service(open()).decide(decision(attention)), { code: "already_decided" });

  const denied = await approval.inspect(taskRequest("task_deny").id);
  assert.equal((await approval.decide(decision(denied, "deny"))).state, "denied");
  const stale = await approval.inspect(taskRequest("task_stale").id);
  scope = "b".repeat(64);
  await assert.rejects(approval.decide(decision(stale)), { code: "invalidated" });
  grants[0].actionKinds.pop();
  assert.equal((await approval.inspect(taskRequest("no_task_grant").id)).state, "refused");
  assert.deepEqual(delegated, [{ requestId: allowed.id, fingerprint: "a".repeat(64) }]);
  assert.deepEqual(calls, []);
});

test("a scope change at the native execution boundary invalidates a claimed approval", async (t) => {
  const sandbox = fixture(t, {
    beforeStop() { sandbox.grants[0].sessions[0].assignment.runId = "run_replaced_at_execution"; },
  });
  const approval = sandbox.service();
  const focus = await approval.inspect(sandbox.request("final_fence").id);
  assert.equal((await approval.decide(decision(focus))).state, "invalidated");
  assert.deepEqual(sandbox.calls, []);
});

test("competing operator decisions across SQLite connections claim one execution", async (t) => {
  const { service, request, calls, open } = fixture(t);
  const first = service();
  const second = service(open());
  const attention = await first.inspect(request("competing").id);
  const outcomes = await Promise.allSettled([
    first.decide(decision(attention)), second.decide(decision(attention)),
  ]);
  assert.equal(outcomes.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(outcomes.find(({ status }) => status === "rejected").reason.code, "already_decided");
  assert.deepEqual(calls, [{ method: "stop", reference: assignment }]);
});

test("an explicit native refusal settles approval and releases the automated fence", async (t) => {
  const { service, request, open } = fixture(t, {
    stop() { throw new HermesRuntimeError("native_refused", "The exact run refused stop."); },
  });
  const approval = service();
  const attention = await approval.inspect(request("native_refused").id);
  assert.equal((await approval.decide(decision(attention))).state, "invalidated");
  assert.equal(open().sessionControl(session.id), undefined);
});

test("independent operator processes share the same durable decision claim", async (t) => {
  const { database, directory, grants, request, service, time } = fixture(t);
  const attention = await service().inspect(request("processes").id);
  const calls = join(directory, "native-calls");
  const program = `
    import { appendFileSync } from "node:fs";
    import { ApprovalService } from "@praxis/approvals";
    import { OperationalStore } from "@praxis/state";
    const [database, grants, input, now, calls] = process.argv.slice(1);
    const store = new OperationalStore(database);
    const service = new ApprovalService({
      store,
      loadGrants: async () => JSON.parse(grants),
      now: () => Number(now),
      runtime: {
        async stopAssignment(reference, authorize) {
          await authorize();
          appendFileSync(calls, reference.runId + "\\n");
          return {
            schemaVersion: 1, taskId: reference.taskId, sessionId: reference.sessionId, status: "stopping",
            output: { availability: "unavailable", reason: "Fixture run is stopping" },
          };
        },
      },
    });
    try {
      process.stdout.write((await service.decide(JSON.parse(input))).state);
    } catch (error) {
      if (error.code !== "already_decided") throw error;
      process.stdout.write(error.code);
    } finally {
      store.close();
    }
  `;
  const args = [
    "--input-type=module", "--eval", program, database, JSON.stringify(grants),
    JSON.stringify(decision(attention)), String(time.now), calls,
  ];
  const outcomes = await Promise.all([
    execute(process.execPath, args, { timeout: 15_000 }),
    execute(process.execPath, args, { timeout: 15_000 }),
  ]);
  assert.deepEqual(outcomes.map(({ stdout }) => stdout).sort(), ["already_decided", "resolved"]);
  assert.equal(readFileSync(calls, "utf8"), `${assignment.runId}\n`);
});

test("a claimed or uncertain execution is never reissued after a service restart", async (t) => {
  let entered;
  let finish;
  const stopping = new Promise((resolve) => { entered = resolve; });
  const pending = new Promise((_, reject) => { finish = reject; });
  const { service, request, calls, open } = fixture(t, { stop: () => { entered(); return pending; } });
  const before = service();
  const attention = await before.inspect(request("uncertain").id);
  const original = before.decide(decision(attention));
  await stopping;
  const restarted = service(open());
  assert.equal((await restarted.list())[0].state, "uncertain");
  await assert.rejects(restarted.decide(decision(attention)), { code: "already_decided" });
  finish(new Error("The fixture connection was lost before acknowledging stop"));
  assert.equal((await original).state, "uncertain");
  assert.equal((await service(open()).list())[0].state, "uncertain");
  assert.equal(open().sessionControl(session.id).mode, "automated_write");
  assert.equal(calls.length, 1);
});

test("routine inspection resolves within scope and unsupported or foreign requests cannot execute", async (t) => {
  const { service, request, calls } = fixture(t);
  const approval = service();
  const eligible = request("routine", "session.inspect");
  const restricted = request("routine_pass_stop");
  await approval.advanceRoutine();
  const items = new Map((await approval.list()).map((item) => [item.requestId, item]));
  const routine = items.get(eligible.id);
  assert.equal(routine.state, "resolved");
  assert.equal(routine.native.status, "running");
  assert.equal(items.get(restricted.id).state, "processing");
  assert.equal((await approval.inspect(request("unknown", "task.modify").id)).state, "refused");
  await assert.rejects(approval.inspect(request("foreign_archive", "task.archive", { kind: "task", id: task.id }).id),
    { code: "not_found" });
  assert.equal((await approval.inspect(request("foreign", "session.stop", { kind: "session", id: "session_foreign" }).id)).state, "refused");
  assert.deepEqual(calls, [{ method: "inspect", reference: assignment }]);
});
