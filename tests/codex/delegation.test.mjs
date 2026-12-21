import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalService } from "@praxis/approvals";
import { OperationalStore } from "@praxis/state";

const taskId = "task_codex_package_fixture";
const sessionId = "session_codex_package_fixture";
const actorId = "principal_codex_manager";
const requestId = "event_codex_scope";
const admissionId = "event_policy_admission_fixture";
const action = { schemaVersion: 1, id: "action_codex_scope", kind: "task.delegate", target: { kind: "task", id: taskId } };
const approval = { schemaVersion: 1, id: "approval_codex_scope", actionId: action.id };
const scopeDigest = "a".repeat(64);
const now = Date.parse("2026-11-26T16:00:00.000Z");

async function module(name) {
  return await import(`../../packages/shell/dist/codex-delegation/${name}.js`).catch((error) => {
    if (error.code === "ERR_MODULE_NOT_FOUND") assert.fail("The packaged host is missing the Codex delegation boundary");
    throw error;
  });
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "praxis-codex-dispatch-"));
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  t.after(() => cleanup.disposeAsync());
  const store = new OperationalStore(join(root, "operational.sqlite"));
  cleanup.defer(() => store.close());
  store.appendEvent({ schemaVersion: 1, id: requestId, kind: "action.requested", subject: action.target,
    occurredAt: new Date(now).toISOString(), details: { type: "action_request", actorId, action },
  });
  const stage = (name, value) => store.appendEvent({ schemaVersion: 1, id: `event_codex_${name}`, kind: `action.${name}`,
    subject: { kind: "action", id: action.id }, occurredAt: new Date(now).toISOString(), details: {
      type: "action_lifecycle", requestId, actionId: action.id, transition: { stage: name, value },
    },
  });
  return { root, store, stage, cleanup };
}

test("detached Codex launch requires an exact durable and unexpired operator approval", async (t) => {
  const { store, stage } = await fixture(t);
  const { approvedCodexRequest } = await module("index");
  const expiresAt = new Date(now + 10_000).toISOString();
  assert.throws(() => approvedCodexRequest(store, requestId, scopeDigest, now), { code: "invalidated" });
  stage("evaluation", { mode: "approval", approval, scopeDigest, expiresAt });
  assert.throws(() => approvedCodexRequest(store, requestId, scopeDigest, now), { code: "invalidated" });
  stage("decision", { kind: "approve", scopeDigest, approvalId: approval.id });
  assert.throws(() => approvedCodexRequest(store, requestId, "b".repeat(64), now), { code: "invalidated" });
  assert.throws(() => approvedCodexRequest(store, requestId, scopeDigest, now + 10_000), { code: "invalidated" });
  assert.deepEqual(approvedCodexRequest(store, requestId, scopeDigest, now), { requestId, action, actorId });
  stage("settlement", { outcome: "uncertain", reason: "The detached start was not confirmed." });
  assert.throws(() => approvedCodexRequest(store, requestId, scopeDigest, now), { code: "invalidated" });
});

test("direct Codex approval names the exactly enrolled session and retains the settled identity after re-enrollment", async (t) => {
  const { root, store, cleanup } = await fixture(t);
  const { CodexDelegationService } = await module("index");
  const database = join(root, "operational.sqlite");
  const configFile = join(root, "codex.json");
  const mcpFile = join(root, "mcp.json");
  const sessionName = "Audit the catalog index";
  const alternateId = "session_codex_alternate";
  store.recordTask({ schemaVersion: 1, id: taskId, title: "Catalog maintenance" });
  store.recordSession({ schemaVersion: 1, id: sessionId, taskId, name: sessionName });
  store.recordSession({ schemaVersion: 1, id: alternateId, taskId, name: "Rebuild catalog metadata" });
  const grants = [{ principalId: actorId, actionKinds: ["task.delegate"], taskIds: [taskId], sessions: [], tokenDigest: "b".repeat(64) }];
  const enroll = (id) => writeFile(configFile, JSON.stringify({
    schemaVersion: 1, axiomRoot: root, evidenceRoot: root, workerRoot: root, program: process.execPath,
    profile: { root, model: "fixture-model", authentication: "none" },
    assignments: [{ taskId, sessionId: id, sourceRevision: "c".repeat(40),
      authority: { revision: 1, root, brief: {}, requirements: [], protectedPaths: [], verificationHost: {}, reviewerId: actorId } }],
  }));
  await enroll(sessionId);
  await writeFile(mcpFile, JSON.stringify({ schemaVersion: 1, database, grants }));
  const codex = new CodexDelegationService(configFile, mcpFile, database, "d".repeat(64));
  cleanup.defer(() => codex.close());
  const service = new ApprovalService({
    store, loadGrants: async () => grants, runtime: {},
    taskDelegation: {
      codexSessionForDisplay: (request) => codex.sessionForDisplay?.(request),
      async preview(request) {
        const sessionId = await codex.sessionForDisplay?.(request);
        if (sessionId) return { scopeDigest, sessionId };
      },
      execute: async () => ({ schemaVersion: 1, taskId, sessionId, status: "running",
        output: { availability: "unavailable", reason: "Synthetic executor fixture." } }),
    },
  });
  const review = await service.inspect(requestId);
  assert.equal(review.state, "attention");
  assert.equal(review.targetName, sessionName);
  assert.equal(review.delegationRuntime, "codex");
  assert.deepEqual(review.action.target, action.target);
  assert.equal(await codex.sessionForDisplay({ requestId, action, actorId: "principal_unrelated" }), undefined);
  await enroll(alternateId);
  const [pending] = await service.list();
  assert.equal(pending.state, "attention");
  assert.equal(pending.targetName, sessionName, "an existing approval retains its evaluated session after re-enrollment");
  assert.equal(pending.delegationRuntime, undefined, "a different current session cannot attest the original worker");
  assert.equal(pending.approval.id, review.approval.id);
  await enroll(sessionId);
  const settled = await service.decide({ requestId, approvalId: review.approval.id, decision: "approve" });
  assert.equal(settled.native.sessionId, sessionId);
  assert.equal((await service.inspect(requestId)).delegationRuntime, "codex");
  await enroll(alternateId);
  const [reopened] = await service.list();
  assert.equal(reopened.targetName, sessionName);
  assert.equal(reopened.native.sessionId, sessionId);

  const secondRequestId = "event_codex_second_scope";
  store.appendEvent({ schemaVersion: 1, id: secondRequestId, kind: "action.requested", subject: action.target,
    occurredAt: new Date().toISOString(), details: { type: "action_request", actorId, action: { ...action, id: "action_codex_second" } },
  });
  const second = await service.inspect(secondRequestId);
  assert.equal(second.targetName, "Rebuild catalog metadata");
  await enroll(sessionId);
  await assert.rejects(service.decide({ requestId: secondRequestId, approvalId: second.approval.id, decision: "approve" }),
    { code: "invalidated" });
  const invalidated = (await service.list()).find((item) => item.requestId === secondRequestId);
  assert.equal(invalidated.state, "invalidated");
  assert.equal(invalidated.targetName, second.targetName);
});

test("a reopened native worker journal retains one exact bounded result and usage receipt", async (t) => {
  const { root, store } = await fixture(t);
  const { CodexObservationJournal, visibleCodexObservation } = await module("journal");
  const journal = new CodexObservationJournal(join(root, "observations"));
  const assignment = { schemaVersion: 1, taskId, sessionId, runtime: "codex", runId: "worker_fixture_exact" };
  const snapshot = { schemaVersion: 1, taskId, sessionId, status: "running", output: {
    availability: "available", text: "bounded native output", truncated: false,
  } };
  const usage = { schemaVersion: 1, id: "usage_worker_fixture_exact", sessionId, metering: "reported", inputTokens: 12, outputTokens: 3 };
  const record = { schemaVersion: 1, requestId, admissionId, assignment, observation: { snapshot, usage },
    observedAt: new Date(now).toISOString(), workerRoot: join(root, "worker"),
  };
  await journal.save(record);
  const reopened = new CodexObservationJournal(join(root, "observations"));
  assert.deepEqual(await reopened.get(requestId), record);
  assert.equal(visibleCodexObservation(record, now + 1_000).snapshot.status, "running");
  assert.deepEqual(visibleCodexObservation(record, now + 10_001), { snapshot: { ...snapshot, status: "unknown" }, usage });
  await assert.rejects(journal.save({ ...record, observation: { snapshot: { ...snapshot, sessionId: "session_other" }, usage } }));
  const settled = { ...record, observation: { snapshot: { ...snapshot, status: "completed" }, usage } };
  await journal.save(settled);
  assert.deepEqual(await reopened.list(), [settled]);
  assert.deepEqual(visibleCodexObservation(settled, now + 10_001), settled.observation);
  const { observeCodexAttempt } = await module("index");
  const launchAt = new Date(now - 1000).toISOString();
  store.appendEvent({ schemaVersion:1, id:'event_exact_launch', kind:'task.delegation_launched', subject:{kind:'task',id:taskId},
    occurredAt:launchAt, details:{type:'policy_launch',admissionId,assignment} });
  observeCodexAttempt(store, record, { model:'fixture', profileIdentity:'b'.repeat(64) });
  for (const end of [...await reopened.list(), ...await reopened.list()]) observeCodexAttempt(store, end);
  assert.deepEqual(store.completionActuals.history(taskId), [{ schemaVersion:1, taskId, sessionId, runtime:'codex',
    runId:assignment.runId, attemptId:admissionId, model:'fixture', profileIdentity:'b'.repeat(64),
    startedAt:launchAt, endedAt:settled.observedAt, usage }]);
});

test("authority files stay outside the source and worker roots through both direct paths and symlinks", async (t) => {
  const { root } = await fixture(t);
  const { requireExternalCodexControls } = await module("config");
  const source = join(root, "checkout");
  const workers = join(root, "workers");
  await Promise.all([mkdir(source), mkdir(workers)]);
  const outside = join(root, "operator.json");
  const sourceAuthority = join(source, "authority.json");
  const workerDatabase = join(workers, "operational.sqlite");
  await Promise.all([outside, sourceAuthority, workerDatabase].map((path) => writeFile(path, "fixture\n")));
  await requireExternalCodexControls([source, workers], [outside]);
  await assert.rejects(requireExternalCodexControls([source, workers], [sourceAuthority]), /outside/);
  await assert.rejects(requireExternalCodexControls([source, workers], [workerDatabase]), /outside/);
  if (process.platform === "win32") return;
  const alias = join(root, "authority-alias.json");
  const trackedAlias = join(source, "authority-alias.json");
  await Promise.all([symlink(sourceAuthority, alias), symlink(outside, trackedAlias)]);
  await assert.rejects(requireExternalCodexControls([source, workers], [alias]), /outside/);
  await assert.rejects(requireExternalCodexControls([source, workers], [trackedAlias]), /outside/);
});
