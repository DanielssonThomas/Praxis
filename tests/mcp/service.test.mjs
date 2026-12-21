import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eventSchema } from "@praxis/contracts";
import { createPraxisMcpServer } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { readSettings } from "@praxis/settings";
import { desktopPresentationRoutes } from "../../packages/shell/dist/desktop-presentation.js";

const task = { schemaVersion: 1, id: "task_1", title: "Check local work" };
const session = { schemaVersion: 1, id: "session_1", taskId: task.id };
const otherTask = { schemaVersion: 1, id: "task_2", title: "Outside the granted task" };
const otherSession = { schemaVersion: 1, id: "session_2", taskId: otherTask.id };
const assignment = { schemaVersion: 1, taskId: task.id, sessionId: session.id, runId: "run_fixture1" };
const workerToken = "fixture-worker-token-that-is-long-enough";
const observerToken = "fixture-observer-token-that-is-long-enough";
const replacementToken = "fixture-replacement-token-that-is-long-enough";
const occurredAt = "2026-07-28T10:30:00Z";
const digest = (token) => createHash("sha256").update(token).digest("hex");

test("only the exact configured Manager on a live authority owner receives a signed handoff receipt", async (t) => {
  const principalId = "principal_observer";
  const ownerHandoff = { binding: digest("fixture-managed-owner"), secret: digest("private fixture operator binding") };
  const challenge = digest("fresh fixture challenge");
  const current = { principalId, tokenDigest: digest(observerToken), taskIds: [], sessions: [], actionKinds: [] };
  let grants = [current];
  const staticOwner = await fixture(t, undefined, { workspaceManager: principalId, ownerHandoff });
  const liveOwner = await fixture(t, undefined, { workspaceManager: principalId, ownerHandoff, loadGrants: () => grants });
  const receipt = (url, token = observerToken, nonce = challenge) => fetch(url, { method: "HEAD", headers: {
    authorization: `Bearer ${token}`, "x-praxis-owner-challenge": nonce,
  } });
  assert.equal((await receipt(staticOwner.url)).headers.has("x-praxis-owner-proof"), false);
  const qualified = await receipt(liveOwner.url);
  assert.equal(qualified.status, 204);
  assert.equal(qualified.headers.get("x-praxis-owner-proof"), createHmac("sha256", ownerHandoff.secret)
    .update(JSON.stringify([ownerHandoff.binding, challenge])).digest("hex"));
  assert.equal((await receipt(liveOwner.url, workerToken)).headers.has("x-praxis-owner-proof"), false);
  assert.equal((await receipt(liveOwner.url, observerToken, "unscoped")).headers.has("x-praxis-owner-proof"), false);
  grants = [{ ...current, tokenDigest: digest(replacementToken) }];
  assert.equal((await receipt(liveOwner.url)).status, 401);
  assert.equal((await receipt(liveOwner.url, replacementToken)).status, 204);
});

async function fixture(t, runtime, { additionalGrants = [], ...options } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "praxis-mcp-"));
  const database = join(directory, "state.sqlite");
  const store = new OperationalStore(database);
  for (const record of [task, otherTask]) store.recordTask(record);
  for (const record of [session, otherSession]) store.recordSession(record);
  const grants = [
    {
      principalId: "principal_worker",
      tokenDigest: digest(workerToken),
      taskIds: [task.id],
      sessions: [{ sessionId: session.id, canReport: true, assignment }],
      actionKinds: ["session.stop"],
    },
    {
      principalId: "principal_observer",
      tokenDigest: digest(observerToken),
      taskIds: [task.id],
      sessions: [{ sessionId: session.id, canReport: false }],
      actionKinds: [],
    },
    ...additionalGrants,
  ];
  const server = createPraxisMcpServer({ store, grants, runtime, ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  return {
    store,
    server,
    grants,
    database,
    url,
    async connect(token = workerToken) {
      const client = new Client({ name: "praxis-protocol-fixture", version: "1.0" });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }));
      return client;
    },
  };
}

test("desktop presentation requires the exact live grant, workspace, target and open operator desktop", async (t) => {
  const token = "fixture-presentation-credential-long-enough";
  const sharedToken = "fixture-shared-presentation-credential-long-enough";
  const operator = "fixture-desktop-operator-credential-long-enough";
  const workspaceId = "workspace_00000000-0000-4000-8000-000000000001";
  const otherWorkspace = "workspace_00000000-0000-4000-8000-000000000002";
  let live;
  let sharedCurrent = false;
  let managedScope;
  let onSharedRead;
  const sharedPrincipal = "principal_shared_presenter";
  const managedQuestions = {
    async readScope(grant, target, id) {
      if (grant.principalId === sharedPrincipal && sharedCurrent && target === workspaceId && id === session.id && managedScope) {
        await onSharedRead?.();
        return { scope: managedScope, current: () => sharedCurrent };
      }
    },
  };
  const owned = [];
  t.after(async () => { for (const close of owned.reverse()) await close(); });
  const { connect, store, database, grants } = await fixture(t, undefined, { loadGrants: () => live ?? grants,
    workspaceManager: sharedPrincipal, ownerHandoff: { binding: "a".repeat(64), secret: "b".repeat(64) }, managedQuestions,
    additionalGrants: [{
    principalId: "principal_presenter", tokenDigest: digest(token), taskIds: [task.id],
    sessions: [{ sessionId: session.id, canReport: false }], actionKinds: [],
    presentation: [{ workspaceId, targets: ["overview", "reports", "activity_review", "worker_question"] }],
  }, {
    principalId: sharedPrincipal, tokenDigest: digest(sharedToken), taskIds: [], sessions: [], actionKinds: [],
    presentation: [{ workspaceId, targets: ["worker_question"] }],
  }] });
  for (const id of [workspaceId, otherWorkspace]) {
    const draft = { name: id === workspaceId ? "Presentation" : "Another workspace", root: join(dirname(database), id),
      kind: "personal", mode: "existing" };
    store.workspaces.register(store.workspaces.beginPreparation(draft), {
      ...draft, id, schemaVersion: 1, onboarding: { discovery: "ready", managerInit: "skipped" },
    });
  }
  store.workspaces.select(workspaceId);
  const denied = await connect();
  assert.ok(!(await denied.listTools()).tools.some(({ name }) => name === "request_desktop_presentation"));
  const allowed = await connect(token);
  assert.ok((await allowed.listTools()).tools.some(({ name }) => name === "request_desktop_presentation"));
  const uuid = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const request = (number, target = "overview", extra = {}) => call(allowed, "request_desktop_presentation", {
    workspaceId, submissionId: uuid(number), target, ...extra,
  });
  const read = async (number) => (await call(allowed, "read_desktop_presentation", {
    workspaceId, submissionId: uuid(number),
  })).structuredContent;
  const status = async (number, target, extra) => (await request(number, target, extra)).structuredContent.status;
  assert.equal(await status(1), "unavailable");
  assert.equal((await request(2, "reports", { workspaceId: otherWorkspace })).structuredContent.code, "forbidden");
  assert.equal((await request(2, "settings")).structuredContent.code, "forbidden");
  assert.equal((await request(2, "https://example.invalid")).isError, true);
  assert.equal((await request(2, "overview", { url: "https://example.invalid" })).isError, true);
  assert.equal((await request(2, "activity_review", { reviewId: "event_forged" })).structuredContent.code, "forbidden");

  const desktopStore = new OperationalStore(database);
  owned.push(() => desktopStore.close());
  const path = join(dirname(database), "settings.json");
  const savedDigest = process.env.PRAXIS_OPERATOR_TOKEN_DIGEST;
  process.env.PRAXIS_OPERATOR_TOKEN_DIGEST = digest(operator);
  let connection = "connected", anchor = "physical-root";
  const presentation = desktopPresentationRoutes(path, {
    async presentationScope() {
      const { id } = desktopStore.workspaces.snapshot().selected;
      return { workspaceId: id, store: desktopStore, binding: anchor,
        verify: () => desktopStore.workspaces.requireSelected(id), currentAuthority: () => live ?? grants };
    },
  }, async () => connection, managedQuestions);
  if (savedDigest === undefined) delete process.env.PRAXIS_OPERATOR_TOKEN_DIGEST;
  else process.env.PRAXIS_OPERATOR_TOKEN_DIGEST = savedDigest;
  const server = createServer((req, res) => void presentation.serve(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  owned.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const exchange = (operation, credential = operator) => fetch(`${origin}/api/desktop/presentation`, { method: "POST",
    headers: { authorization: `Bearer ${credential}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ desktopId: uuid(100), ...operation }),
  });
  const poll = async (desktopId = uuid(100)) => (await exchange({ kind: "poll", desktopId })).json();
  const acknowledge = async (number, status) => (await exchange({ kind: "acknowledge", submissionId: uuid(number), status })).json();
  assert.equal((await exchange({ kind: "poll" }, token)).status, 401);
  assert.equal((await poll()).accepted, true);
  assert.equal((await poll(uuid(101))).accepted, false);
  assert.equal(await status(1), "unavailable", "a disconnected receipt cannot silently queue on reconnect");
  assert.equal(await status(3), "pending");
  assert.equal(await status(3), "pending");
  assert.equal((await request(3, "reports")).structuredContent.code, "forbidden", "duplicate input must match");
  assert.deepEqual((await poll()).offer, { workspaceId, submissionId: uuid(3), target: "overview" });
  assert.equal(await status(4, "reports"), "pending");
  assert.equal((await read(3)).status, "replaced");
  assert.equal((await acknowledge(3, "displayed")).accepted, false);
  await writeFile(path, JSON.stringify({ ...await readSettings(path), display: { autoPresent: false } }));
  assert.equal((await poll()).automatic, false);
  assert.equal((await acknowledge(4, "displayed")).accepted, true);
  assert.equal((await read(4)).status, "displayed");
  assert.equal((await acknowledge(4, "dismissed")).accepted, true);
  assert.equal((await read(4)).status, "dismissed");

  const seedReview = (id, workspace, task, prepared = {}) => {
    const target = { kind: "task", id: task.id };
    const event = { schemaVersion: 1, id, kind: "action.requested", occurredAt, subject: target,
      details: { type: "action_request", actorId: "principal_praxis_local_delegation", action: {
        schemaVersion: 1, id: `action_${id}`, kind: "task.delegate", target,
      } } };
    store.appendEvent(event);
    store.managerDelegations.insert({ requestId: id, workspaceId: workspace, taskId: task.id, ...prepared });
    return event;
  };
  const workspace = store.workspaces.requireSelected(workspaceId);
  const source = { workspaceId, workspaceRoot: workspace.root, repositoryId: "fixture-repository", checkoutId: "fixture-checkout" };
  const review = seedReview("event_presentation_review", workspaceId, task, {
    sessionId: session.id, repositoryId: source.repositoryId, checkoutId: source.checkoutId,
  });
  const outsideReview = seedReview("event_foreign_review", otherWorkspace, otherTask);
  assert.equal((await request(9, "activity_review", { reviewId: outsideReview.id })).structuredContent.code, "forbidden");
  assert.equal(await status(9, "activity_review", { reviewId: review.id }), "pending");
  assert.deepEqual((await poll()).offer, { workspaceId, submissionId: uuid(9), target: "activity_review", reviewId: review.id });
  assert.equal((await acknowledge(9, "dismissed")).accepted, true);
  assert.deepEqual(store.getEvent(review.id), review);
  assert.deepEqual(store.eventsFor(review.details.action.id), []);

  const requestId = review.id;
  assert.ok(store.workerWorktrees.reserve({ schemaVersion: 1, id: "fixture-question-worker", requestId, taskId: task.id,
    sessionId: session.id, path: join(workspace.root, "worktree"), assignee: "fixture", source,
    preparation: "ready", dispatch: "queued" }));
  const message = "May I use the first fixture? <working-notes>";
  const question = (await call(denied, "report_worker", { sessionId: session.id, phase: "question", message,
    occurredAt, submissionId: "event_fixture_presented_question" })).structuredContent.event;
  assert.equal(question.kind, "worker.question");
  assert.equal((await request(20, "worker_question", { questionId: review.id })).structuredContent.code, "forbidden");
  assert.equal((await request(21, "worker_question", { questionId: question.id, workspaceId: otherWorkspace })).structuredContent.code, "forbidden");
  assert.equal(await status(22, "worker_question", { questionId: question.id }), "pending");
  assert.ok(!JSON.stringify(await read(22)).includes(message));
  const offered = (await poll()).offer;
  assert.deepEqual(offered, { workspaceId, submissionId: uuid(22), target: "worker_question", questionId: question.id,
    question: { sessionId: session.id, worker: store.workerName(task, session), message } });
  assert.equal((await acknowledge(22, "displayed")).accepted, true);
  assert.equal((await poll()).displayedQuestion, uuid(22));
  assert.equal((await acknowledge(22, "dismissed")).accepted, true);
  assert.equal((await poll()).displayedQuestion, undefined);
  assert.deepEqual(store.getEvent(question.id), question);

  assert.equal(await status(23, "worker_question", { questionId: question.id }), "pending");
  assert.equal((await acknowledge(23, "displayed")).accepted, true);
  live = grants.map((grant) => grant.principalId === "principal_presenter" ? { ...grant, sessions: [] } : grant);
  assert.equal((await poll()).displayedQuestion, undefined);
  assert.equal((await read(23)).code, "forbidden");
  assert.deepEqual(store.getEvent(question.id), question);
  live = undefined;

  managedScope = { workspaceId, requestId, workerId: "fixture-question-worker", boardIdentity: "3".repeat(64),
    card: "t_11223344", run: 1, claim: "4".repeat(64) };
  const scopedQuestion = { ...question, id: "event_shared_presentation_question",
    details: { ...question.details, questionScope: managedScope } };
  store.appendEvent(scopedQuestion);
  const shared = await connect(sharedToken);
  const sharedRequest = (number) => call(shared, "request_desktop_presentation", {
    workspaceId, submissionId: uuid(number), target: "worker_question", questionId: scopedQuestion.id,
  });
  assert.equal((await sharedRequest(24)).structuredContent.code, "forbidden");
  sharedCurrent = true;
  assert.equal((await sharedRequest(24)).structuredContent.status, "pending");
  const sharedOffer = await poll();
  assert.equal(sharedOffer.offer.questionId, scopedQuestion.id);
  assert.equal((await acknowledge(24, "displayed")).accepted, true);
  assert.equal((await poll()).displayedQuestion, uuid(24));
  const sharedReceipt = await call(shared, "read_desktop_presentation", { workspaceId, submissionId: uuid(24) });
  assert.equal(sharedReceipt.structuredContent.status, "displayed");
  sharedCurrent = false;
  assert.equal((await poll()).displayedQuestion, undefined);
  assert.equal((await acknowledge(24, "dismissed")).accepted, false);
  assert.equal((await call(shared, "read_desktop_presentation", { workspaceId, submissionId: uuid(24) })).structuredContent.code, "forbidden");
  sharedCurrent = true;
  assert.equal((await sharedRequest(25)).structuredContent.status, "pending");
  const insideRead = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  onSharedRead = async () => {
    insideRead.resolve();
    await releaseRead.promise;
  };
  const interruptedPoll = poll();
  try {
    await Promise.race([insideRead.promise, once(AbortSignal.timeout(4_000), "abort").then(() => assert.fail("the desktop did not begin its exact proof"))]);
    onSharedRead = undefined;
    assert.equal((await sharedRequest(26)).structuredContent.status, "pending");
  } finally { releaseRead.resolve(); }
  assert.equal((await interruptedPoll).offer, null);
  assert.equal((await poll()).offer.submissionId, uuid(26), "a new receipt needs its own fresh exact proof");
  assert.equal((await acknowledge(26, "dismissed")).accepted, true);

  assert.equal(await status(5), "pending");
  anchor = "replaced-physical-root";
  assert.equal((await poll()).offer, null);
  assert.equal((await read(5)).status, "unavailable");
  assert.equal(await status(6), "pending");
  store.workspaces.select(otherWorkspace);
  assert.equal((await read(6)).code, "forbidden");
  assert.equal((await poll()).offer, null);
  store.workspaces.select(workspaceId);
  assert.equal((await poll()).offer, null);
  assert.equal(await status(7), "pending");
  connection = "unavailable";
  assert.equal((await poll()).accepted, false);
  assert.equal((await read(7)).status, "unavailable");
  connection = "connected";
  assert.equal((await poll()).offer, null);
  assert.equal(await status(10), "pending");
  presentation.close();
  assert.equal((await read(10)).status, "unavailable");
  assert.equal((await poll()).offer, null);
  assert.equal(await status(11), "pending");
  live = grants.map((grant) => grant.principalId === "principal_presenter" ? {
    ...grant, presentation: [{ workspaceId, targets: ["reports"] }],
  } : grant);
  assert.equal((await poll()).offer, null);
  assert.equal((await read(11)).code, "forbidden");
  live = undefined;
  assert.equal((await read(11)).status, "unavailable");
  assert.equal(await status(8), "pending");
  const presenter = grants.find(({ principalId }) => principalId === "principal_presenter");
  assert.equal(store.desktopPresentation.read(presenter, workspaceId, uuid(8), () => true, Date.now() + 61_000).status, "expired");
  live = grants.filter(({ principalId }) => principalId !== "principal_presenter");
  assert.equal((await poll()).offer, null, "a request pending at revocation must be withheld");
  assert.equal((await acknowledge(8, "displayed")).accepted, false);
  await assert.rejects(() => allowed.listTools(), /valid Praxis MCP credential is required/i);
});

test("prepared inspection distinguishes an unsubmitted card from a cached receipt", async (t) => {
  const { connect, store } = await fixture(t);
  const key = 'fixture-worktree';
  store.workerWorktrees.reserve({ schemaVersion: 1, id: key, requestId: 'event_prepared', taskId: task.id,
    sessionId: session.id, path: 'private-path', assignee: 'fixture', preparation: 'ready', dispatch: 'unsubmitted' });
  const client = await connect(observerToken);
  const inspect = async () => (await call(client, 'inspect_worker', { sessionId: session.id })).structuredContent.runtime;
  assert.match((await inspect()).reason, /unsubmitted/i);
  store.workerWorktrees.advance(store.workerWorktrees.find(key), { dispatch: 'queued', native: {
    taskId: 't_abcd1234', status: 'ready', runId: 'outdated' } });
  const cached = await inspect();
  assert.equal(cached.provenance, 'cached');
  assert.equal(cached.taskId, 't_abcd1234');
  assert.equal(cached.status, 'ready');
  assert.equal(cached.runId, undefined);
  assert.doesNotMatch(JSON.stringify(cached), /private-path|outdated|fixture-worktree/);
});

test('only the queued managed reporter can request its fixed checkpoint', async t => {
  const {connect,store} = await fixture(t, undefined, {managedReporting:true,managedBoard:{home:'unused',slug:'default'}});
  const token='managed-checkpoint-credential-for-fixture-only';
  const record={id:'worker_fixture',requestId:'event_capture',taskId:otherTask.id,sessionId:otherSession.id,path:'fixture-path',preparation:'ready',dispatch:'unsubmitted'};
  assert(store.workerWorktrees.reserve(record));
  assert(store.workerWorktrees.reserveReporting(record.requestId,'fixture',digest(token)));
  store.workerWorktrees.advance(store.workerWorktrees.find(record.id),{dispatch:'queued'});
  const client=await connect(token), staticClient=await connect();
  assert(!(await staticClient.listTools()).tools.some(t=>t.name==='capture_checkpoint'));
  const tool=(await client.listTools()).tools.find(t=>t.name==='capture_checkpoint');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(),['check','sessionId']);
  const capture=(input)=>call(client,'capture_checkpoint',input);
  assert.equal((await capture({sessionId:session.id,check:'workspace'})).structuredContent.code,'forbidden');
  for(const input of [{check:'npm run custom'}, {check:'workspace',ownedPaths:['other']}, {check:'workspace',command:'custom'}]) {
    assert.equal((await capture({sessionId:otherSession.id,...input})).isError,true);
  }
  assert.equal((await capture({sessionId:otherSession.id,check:'workspace'})).isError,true,'missing retained authority');
});

test("the selected Manager can inspect a live managed question without owning the worker's reporting grant", async t => {
  const workspaceId = "workspace_live_question_fixture";
  const principalId = "principal_question_manager";
  const workerBearer = "managed-question-reservation-fixture-only";
  const managerBearer = "managed-question-manager-fixture-only";
  const requestId = "event_question_prepared";
  const proof = { workspaceId, requestId, workerId: "worker_live_question", boardIdentity: "a".repeat(64),
    card: "t_abcd1234", run: 42, claim: "b".repeat(64) };
  let live = true;
  const { connect, store, database } = await fixture(t, undefined, { managedReporting: true, workspaceManager: principalId,
    ownerHandoff: { binding: "c".repeat(64), secret: "d".repeat(64) }, additionalGrants: [{
      principalId, tokenDigest: digest(managerBearer), taskIds: [], sessions: [], actionKinds: [],
      workerControl: [{ workspaceId, actions: ["message"] }],
    }], managedQuestions: {
      bind: () => live ? proof : undefined,
      readScope: async (grant, target, id) => grant.principalId === principalId && target === workspaceId && id === otherSession.id && live
        ? { scope: proof, current: () => live } : undefined,
      delivery: () => "unresolved",
    } });
  const proposed = { name: "Managed question fixture", root: dirname(database), kind: "work", mode: "existing" };
  store.workspaces.register(store.workspaces.beginPreparation(proposed), { ...proposed, schemaVersion: 1, id: workspaceId,
    onboarding: { discovery: "ready", managerInit: "waiting" } });
  assert.ok(store.workerWorktrees.reserve({ schemaVersion: 1, id: proof.workerId, requestId,
    taskId: otherTask.id, sessionId: otherSession.id, path: join(proposed.root, "worktree"), preparation: "ready", dispatch: "unsubmitted" }));
  assert.ok(store.workerWorktrees.reserveReporting(requestId, "fixture", digest(workerBearer)));
  store.workerWorktrees.advance(store.workerWorktrees.find(proof.workerId), { dispatch: "queued" });
  const reporter = await connect(workerBearer), manager = await connect(managerBearer), outside = await connect(observerToken);
  const input = report({ sessionId: otherSession.id, phase: "question", submissionId: "event_active_question", message: "Can I keep the current run?" });
  const answer = (await call(reporter, "report_worker", input)).structuredContent;
  assert.deepEqual(answer.event.details.questionScope, proof);
  const query = { workspaceId, sessionId: otherSession.id };
  const observed = (await call(manager, "list_worker_reports", query)).structuredContent;
  assert.deepEqual(observed.reports.map(({ id, reply }) => ({ id, reply })), [{ id: answer.event.id, reply: "unresolved" }]);
  assert.equal((await call(outside, "list_worker_reports", query)).isError, true);
  assert.equal((await call(reporter, "report_worker", input)).structuredContent.write, "duplicate");
  live = false;
  const stale = await call(manager, "list_worker_reports", query);
  assert.ok(stale.isError || stale.structuredContent.reports.length === 0);
  assert.equal((await call(reporter, "report_worker", { ...input, submissionId: "event_no_longer_active" })).isError, true);
});

test("typed worker review requires a current managed result and cannot contradict the first verdict", async t => {
  const credential = "managed-review-only-reservation-fixture";
  const requestId = "event_prepared_verdict";
  const proof = { workspaceId: "workspace_review", requestId, workerId: "worker_typed_verdict",
    boardIdentity: "a".repeat(64), card: "t_1122aabb", run: 42, claim: "b".repeat(64) };
  let live = true;
  const { connect, store, database } = await fixture(t, undefined, { managedReporting: true,
    managedQuestions: { bind: () => live ? proof : undefined } });
  assert.ok(store.workerWorktrees.reserve({ schemaVersion: 1, id: proof.workerId, requestId,
    taskId: otherTask.id, sessionId: otherSession.id, path: join(dirname(database), "review"), preparation: "ready", dispatch: "unsubmitted" }));
  assert.ok(store.workerWorktrees.reserveReporting(requestId, "fixture", digest(credential)));
  store.workerWorktrees.advance(store.workerWorktrees.find(proof.workerId), { dispatch: "queued" });
  const reporter = await connect(credential), unrelated = await connect(observerToken);
  const input = { ...report({ sessionId: otherSession.id, phase: "result", submissionId: "event_review", message: "Worker result." }),
    reviewVerdict: "request_changes" };
  const submit = (changes = {}) => call(reporter, "report_worker", { ...input, ...changes });
  for (const changes of [{ phase: "progress" }, { phase: "question" }, { reviewVerdict: "merge" },
    { reviewScope: proof }, { sessionId: session.id }]) assert.ok((await submit(changes)).isError);
  assert.ok((await call(unrelated, "report_worker", input)).isError);
  const result = (await submit()).structuredContent;
  assert.equal(result?.write, "inserted");
  assert.equal(result.event.details.reviewVerdict, "request_changes");
  assert.deepEqual(result.event.details.reviewScope, proof);
  assert.equal((await submit()).structuredContent.write, "duplicate");
  assert.ok((await submit({ submissionId: "event_different", reviewVerdict: "approve" })).isError);
  const counts = { passed: 5, failed: 0, skipped: 0, cancelled: 0 };
  const failed = { status: "fail", counts: { ...counts, failed: 1 } };
  const tests = (changes = {}) => ({ ...input, reviewVerdict: undefined, testOutcome: failed,
    submissionId: "event_checks", ...changes });
  for (const testOutcome of [
    { status: "passed" }, { status: "pass", log: "untrusted" }, { status: "fail", counts },
    { status: "pass", counts: { ...counts, passed: 0 } }, { status: "pass", counts: { ...counts, cancelled: 1 } },
    { status: "incomplete", counts: { ...counts, failed: 1 } }, { status: "pass", counts: { ...counts, failed: 1 } },
    { status: "pass", counts: { ...counts, passed: 1_000_001 } }, { status: "pass", counts: { ...counts, passed: 2.5 } },
    { status: "fail", counts: { ...counts, failed: -1 } }, { status: "pass", counts: { passed: 1 } },
  ]) assert.ok((await submit(tests({ testOutcome }))).isError);
  for (const changes of [{ phase: "progress" }, { phase: "question" }, { sessionId: session.id }, { reviewScope: proof }]) {
    assert.ok((await submit(tests(changes))).isError);
  }
  assert.ok((await call(unrelated, "report_worker", tests())).isError);
  const recorded = (await submit(tests())).structuredContent;
  assert.equal(recorded?.write, "inserted");
  assert.deepEqual(recorded.event.details.testOutcome, failed);
  assert.deepEqual(recorded.event.details.reviewScope, proof);
  assert.equal((await submit(tests())).structuredContent.write, "duplicate");
  assert.ok((await submit(tests({ testOutcome: { status: "pass" } }))).isError);
  assert.ok((await submit(tests({ submissionId: "event_more_checks" }))).isError);
  live = false;
  assert.ok((await submit({ submissionId: "event_stale" })).isError);
  assert.ok((await submit(tests({ submissionId: "event_stale_checks" }))).isError);
});

test("read-only clients page recorded worker reports for the exact granted attempt", async (t) => {
  const sessionOnlyToken = "fixture-session-only-token-long-enough";
  const { connect, store, database } = await fixture(t, undefined, { additionalGrants: [{
    principalId: "principal_session_only",
    tokenDigest: digest(sessionOnlyToken),
    taskIds: [],
    sessions: [{ sessionId: session.id, canReport: false }],
    actionKinds: [],
  }] });
  const worker = await connect();
  const owner = await connect(observerToken);
  const sessionOnly = await connect(sessionOnlyToken);
  const list = (client, args = {}) => call(client, "list_worker_reports", { sessionId: session.id, ...args });
  const tool = (await owner.listTools()).tools.find(({ name }) => name === "list_worker_reports");
  assert.equal(tool?.annotations?.readOnlyHint, true, "the current grant can discover worker report reads");
  assert.deepEqual((await list(owner)).structuredContent, { sessionId: session.id, taskId: task.id, reports: [] });
  assert.equal((await list(sessionOnly)).structuredContent.code, "forbidden");

  const reports = [];
  for (const [index, phase] of ["progress", "question", "blocked", "result"].entries()) {
    const stored = await call(worker, "report_worker", report({
      submissionId: `event_history_${phase}`,
      phase,
      occurredAt: `2026-07-28T10:3${3 - index}:00Z`,
      message: `Recorded ${phase}`,
    }));
    assert.equal(stored.isError, false);
    reports.push(stored.structuredContent.event);
  }
  const nonReport = (await call(worker, "request_action", request())).structuredContent.event;
  const sibling = { ...session, id: "session_sibling" };
  store.recordSession(sibling);
  store.appendEvent({
    ...reports[0],
    id: "event_sibling",
    subject: { kind: "session", id: sibling.id },
    details: { type: "worker_report", actorId: "principal_worker", message: "Other attempt evidence" },
  });
  assert.equal((await list(owner, { sessionId: sibling.id })).structuredContent.code, "forbidden");
  assert.equal((await list(owner, { before: "event_sibling" })).structuredContent.code, "not_found");
  assert.equal((await list(owner, { before: nonReport.id })).structuredContent.code, "not_found");
  assert.equal((await list(owner, { limit: 21 })).isError, true);

  const page = (await list(owner, { limit: 2 })).structuredContent;
  const projection = ({ id, kind, occurredAt, details }) => ({ id, phase: kind.slice("worker.".length), occurredAt, message: details.message });
  assert.deepEqual(page, {
    sessionId: session.id, taskId: task.id, reports: reports.slice(2).reverse().map(projection), nextBefore: reports[2].id,
  });
  await owner.close();
  const reconnected = await connect(observerToken);
  const older = (await list(reconnected, { limit: 2, before: page.nextBefore })).structuredContent;
  assert.deepEqual(older, { sessionId: session.id, taskId: task.id, reports: reports.slice(0, 2).reverse().map(projection) });
  const reopened = new OperationalStore(database);
  try {
    assert.equal(reopened.getEvent(older.reports[0].id)?.details?.message, "Recorded question");
  } finally {
    reopened.close();
  }
});

function report(overrides = {}) {
  return {
    submissionId: "event_fixture1",
    sessionId: session.id,
    phase: "progress",
    occurredAt,
    message: "Durable worker result",
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    submissionId: "event_fixture2",
    occurredAt,
    kind: "session.stop",
    target: { kind: "session", id: session.id },
    ...overrides,
  };
}

const call = (client, name, args) => client.callTool({ name, arguments: args });

test("a delayed action body cannot persist after the Manager grant is replaced", { timeout: 10_000 }, async (t) => {
  let replacementGrants;
  const { connect, grants, server, store, url } = await fixture(t, undefined, { loadGrants: () => replacementGrants ?? grants });
  const pendingRequest = request();
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "request_action", arguments: pendingRequest } });
  const received = once(server, "request");
  const pending = httpRequest(url, { method: "POST", headers: {
    authorization: `Bearer ${workerToken}`, accept: "application/json, text/event-stream", "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  } });
  t.after(() => pending.destroy());
  const response = once(pending, "response");
  pending.flushHeaders();
  await received;
  replacementGrants = [{ ...grants[0], tokenDigest: digest(replacementToken) }, grants[1]];
  pending.end(body);
  const [reply] = await response;
  const chunks = [];
  for await (const chunk of reply) chunks.push(chunk);
  const result = JSON.parse(Buffer.concat(chunks).toString()).result;
  assert.equal(result.structuredContent?.code, "forbidden");
  assert.deepEqual(store.eventsOfKind("action.requested"), []);
  await assert.rejects(connect(), /valid Praxis MCP credential is required/);
  const replacement = await connect(replacementToken);
  const recorded = (await call(replacement, "request_action", pendingRequest)).structuredContent;
  assert.equal(recorded.status, "pending");
  assert.equal((await call(replacement, "request_action", pendingRequest)).structuredContent.write, "duplicate");
  assert.equal(store.eventsOfKind("action.requested").length, 1);
  const observer = await connect(observerToken);
  assert.equal((await call(observer, "inspect_task", { taskId: task.id })).structuredContent.task.id, task.id);
});

test("the scoped event write rechecks a Manager grant that was narrowed after tool entry", async (t) => {
  let narrowed;
  const { connect, grants, store } = await fixture(t, undefined, { loadGrants: () => narrowed ?? grants });
  const client = await connect();
  const persist = store.appendEventIf.bind(store);
  store.appendEventIf = (event, authorize) => {
    narrowed = [{ ...grants[0], actionKinds: [] }, grants[1]];
    return persist(event, authorize);
  };
  const result = await call(client, "request_action", request());
  assert.equal(result.structuredContent?.code, "forbidden");
  assert.deepEqual(store.eventsOfKind("action.requested"), []);
  assert.equal((await call(client, "inspect_task", { taskId: task.id })).structuredContent.task.id, task.id);
});

test("the detached MCP CLI denies a stale bearer after replacing the authority file", { timeout: 12_000 }, async (t) => {
  const { database, grants } = await fixture(t);
  const authority = join(dirname(database), "authority.json");
  const publish = async (target, next) => {
    const staged = authority + ".next";
    await writeFile(staged, JSON.stringify({ schemaVersion: 1, database: target, grants: next }));
    await rename(staged, authority);
  };
  await publish(database, grants);
  const processHandle = spawn(process.execPath, ["packages/mcp/dist/cli.js"], { windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"], env: { Path: process.env.Path, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_MCP_PORT: "0" } });
  const closed = once(processHandle, "close");
  try {
    const [stdout] = await Promise.race([once(processHandle.stdout, "data"), closed.then(() => {
      throw new Error("The disposable MCP CLI could not start.");
    })]);
    const url = /http:\/\/127\.0\.0\.1:[0-9]+\/mcp/.exec(String(stdout))?.[0];
    assert.ok(url);
    const initialize = (token) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "revocation-fixture", version: "1" },
    } }) }).then(async (reply) => { await reply.arrayBuffer(); return reply.status; });
    assert.equal(await initialize(workerToken), 200);
    const current = [{ ...grants[0], tokenDigest: digest(replacementToken) }, grants[1]];
    await publish(database, current);
    assert.equal(await initialize(workerToken), 401);
    assert.equal(await initialize(replacementToken), 200);
    assert.equal(await initialize(observerToken), 200);
    await publish(join(dirname(database), "different.sqlite"), current);
    assert.equal(await initialize(replacementToken), 500);
    await publish(database, current);
    assert.equal(await initialize(replacementToken), 200);
  } finally {
    processHandle.kill();
    await closed;
  }
});

test("authenticated MCP clients inspect canonical task and worker records, including native availability", async (t) => {
  const runtimeSnapshot = {
    schemaVersion: 1,
    taskId: task.id,
    sessionId: session.id,
    status: "running",
    output: { availability: "unavailable", reason: "no native output yet" },
  };
  let projected = runtimeSnapshot;
  const { connect } = await fixture(t, { inspectAssignment: async (actual) => {
    assert.deepEqual(actual, assignment);
    return projected;
  } });
  const client = await connect();
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(({ name }) => name), ["inspect_task", "inspect_worker", "report_worker", "list_worker_reports", "request_action"]);
  assert.deepEqual((await call(client, "inspect_task", { taskId: task.id })).structuredContent.task, task);
  const worker = (await call(client, "inspect_worker", { sessionId: session.id })).structuredContent;
  assert.deepEqual(worker.session, session);
  assert.deepEqual(worker.runtime, { availability: "available", snapshot: runtimeSnapshot });
  projected = { ...runtimeSnapshot, sessionId: otherSession.id };
  const mismatch = await call(client, "inspect_worker", { sessionId: session.id });
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.structuredContent.code, "forbidden");

  const observer = await connect(observerToken);
  const observed = (await call(observer, "inspect_worker", { sessionId: session.id })).structuredContent;
  assert.equal(observed.runtime.availability, "unavailable");
  assert.match(observed.runtime.reason, /assignment/i);
});

test("reports and scoped requests are durable, actor-bound, and replay once", async (t) => {
  const { connect, database, store } = await fixture(t);
  const client = await connect();
  for (const phase of ["progress", "result", "blocked"]) {
    const input = report({ phase, submissionId: `event_${phase}` });
    const stored = (await call(client, "report_worker", input)).structuredContent;
    assert.equal(stored.write, "inserted");
    assert.equal(stored.event.kind, `worker.${phase}`);
    assert.deepEqual(stored.event.details, { type: "worker_report", actorId: "principal_worker", message: input.message });
    assert.deepEqual(eventSchema.parse(stored.event), stored.event);
    const retried = (await call(client, "report_worker", input)).structuredContent;
    assert.equal(retried.write, "duplicate");
    assert.equal(retried.event.id, stored.event.id);
  }
  assert.equal(store.eventsFor(session.id).length, 3);
  const conflicting = await call(client, "report_worker", report({ submissionId: "event_progress", message: "Conflicting" }));
  assert.equal(conflicting.isError, true);

  const submitted = (await call(client, "request_action", request())).structuredContent;
  assert.equal(submitted.status, "pending");
  assert.equal(submitted.event.kind, "action.requested");
  assert.deepEqual(submitted.event.details.action.target, { kind: "session", id: session.id });
  assert.equal(submitted.event.details.actorId, "principal_worker");
  assert.equal((await call(client, "request_action", request())).structuredContent.write, "duplicate");

  const reopened = new OperationalStore(database);
  try {
    assert.equal(reopened.eventsFor(session.id).length, 4);
    assert.deepEqual(reopened.getEvent(submitted.event.id), submitted.event);
  } finally {
    reopened.close();
  }
});

test("missing auth, cross-scope writes and invalid input fail without storing records", async (t) => {
  const { connect, store, url } = await fixture(t);
  const unauthenticated = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_worker", arguments: report() } }),
  });
  assert.equal(unauthenticated.status, 401);
  const wrongToken = await fetch(url, {
    headers: { Authorization: "Bearer fixture-unknown-token-that-is-long-enough" },
  });
  assert.equal(wrongToken.status, 401);

  const client = await connect();
  assert.equal((await call(client, "inspect_task", { taskId: otherTask.id })).isError, true);
  assert.equal((await call(client, "inspect_worker", { sessionId: otherSession.id })).isError, true);
  assert.equal((await call(client, "report_worker", report({ sessionId: otherSession.id }))).isError, true);
  assert.equal((await call(client, "report_worker", report({ message: "x".repeat(8193) }))).isError, true);
  assert.equal((await call(client, "report_worker", report({ actorId: "principal_imposter" }))).isError, true);
  assert.equal((await call(client, "request_action", request({ kind: "task.archive" }))).isError, true);
  assert.equal((await call(client, "request_action", request({ target: { kind: "session", id: otherSession.id } }))).isError, true);
  assert.equal((await call(client, "request_action", request({ approved: true }))).isError, true);

  const observer = await connect(observerToken);
  assert.equal((await call(observer, "report_worker", report())).isError, true);
  assert.equal((await call(observer, "request_action", request())).isError, true);
  assert.deepEqual(store.eventsFor(session.id), []);
  assert.deepEqual(store.eventsFor(otherSession.id), []);
});
