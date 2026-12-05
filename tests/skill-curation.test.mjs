import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as mcp from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { skillEvaluation } from "./fixtures/skill-evaluation.mjs";

const firstTask = { schemaVersion: 1, id: "task_fixture_one", title: "First fixture task" };
const secondTask = { schemaVersion: 1, id: "task_fixture_two", title: "Second fixture task" };
const outsideTask = { schemaVersion: 1, id: "task_outside", title: "Outside curation scope" };
const firstSession = { schemaVersion: 1, id: "session_fixture_one", taskId: firstTask.id };
const secondSession = { schemaVersion: 1, id: "session_fixture_two", taskId: secondTask.id };
const outsideSession = { schemaVersion: 1, id: "session_outside", taskId: outsideTask.id };
const curatorId = "principal_curator";
const findingKey = "check-stale-projection";
const skillId = "verify-projection";
const tokens = {
  worker: "fixture-worker-credential-for-skill-curation",
  curator: "fixture-curator-credential-for-skill-curation",
  reviewer: "fixture-reviewer-credential-for-skill-curation",
};
const hash = (value) => createHash("sha256").update(value).digest("hex");

function grant(principalId, token, taskIds, sessions, extra = {}) {
  return { principalId, tokenDigest: hash(token), taskIds, sessions, actionKinds: [], ...extra };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "praxis-knowledge-test-"));
  const database = join(root, "state.sqlite");
  const skills = { directory: join(root, "curated"), curatorPrincipalId: curatorId };
  const registries = [];
  const stores = [];
  const servers = [];
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await Promise.all(servers.map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }));
    for (const service of registries) service.close();
    for (const store of stores) store.close();
    await rm(root, { recursive: true, force: true });
  });
  const workerSessions = [firstSession, secondSession, outsideSession].map(({ id }) => ({
    sessionId: id, canReport: true,
    ...(id === firstSession.id && { curatedSkills: [{ skillId, version: 1 }] }),
  }));
  const grants = [
    grant("principal_worker", tokens.worker, [firstTask.id, secondTask.id, outsideTask.id], workerSessions),
    grant(curatorId, tokens.curator, [firstTask.id, secondTask.id], []),
    grant("principal_reviewer", tokens.reviewer, [firstTask.id], [], { canReviewSkills: true }),
  ];
  const configuration = mcp.mcpAuthoritySchema.parse({ schemaVersion: 1, database, skills, grants });
  const validated = [];
  const start = async (enabled = true, { validate, loadGrants } = {}) => {
    const store = new OperationalStore(database);
    stores.push(store);
    for (const task of [firstTask, secondTask, outsideTask]) store.recordTask(task);
    for (const session of [firstSession, secondSession, outsideSession]) store.recordSession(session);
    const service = enabled ? new mcp.CuratedSkills({
      directory: configuration.skills.directory,
      validate: (published, evaluation) => {
        validated.push(published);
        return validate?.(published, evaluation);
      },
    }) : undefined;
    if (service) registries.push(service);
    const server = mcp.createPraxisMcpServer({
      store, grants: configuration.grants, loadGrants,
      ...(service && { skills: { service, curatorPrincipalId: configuration.skills.curatorPrincipalId } }),
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
      store, service,
      async connect(role) {
        const client = new Client({ name: "knowledge-workflow-fixture", version: "1" });
        clients.push(client);
        await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:"
          + server.address().port + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + tokens[role] } } }));
        return client;
      },
    };
  };
  return { start, validated, root, configuration };
}

function finding(session = firstSession, id = "first", overrides = {}) {
  return {
    sessionId: session.id,
    submissionId: "event_knowledge_" + id,
    findingKey,
    observation: "A completed operation can still display the previous state.",
    evidence: "The " + id + " scoped integration fixture reproduced the stale result after restart.",
    ...overrides,
  };
}

const draft = {
  skillId,
  description: "Verify that a persisted change is visible from a new process.",
  body: "# Verify a persisted projection\n\nReopen the application and verify the recorded result against the visible projection.",
  owner: "Engineering workflow maintainer",
  lifecycle: "Review after a relevant storage or projection change.",
  verification: "A replay fixture passes only after the persisted state is reread.",
  evaluation: skillEvaluation(skillId),
};

function create(revision, overrides = {}) {
  return {
    findingKey, revision, decision: "create", sourceInspected: "Existing operational tests and skill catalog",
    rationale: "The persisted projection has no reusable verification procedure.", draft, ...overrides,
  };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  return { error: Boolean(result.isError), ...result.structuredContent };
}

const names = async (client) => (await client.listTools()).tools.map(({ name }) => name);

test("scoped worker findings survive concurrent retries, are grouped, and stay separate from the curator's authority", async (t) => {
  const { start } = await fixture(t);
  const [first, second] = await Promise.all([start(), start()]);
  const [worker, parallel, curator, reviewer] = await Promise.all([
    first.connect("worker"), second.connect("worker"), first.connect("curator"), second.connect("reviewer"),
  ]);
  assert.ok((await names(worker)).includes("propose_skill"));
  assert.ok(!(await names(worker)).includes("decide_skill_proposal"));
  assert.ok(!(await names(reviewer)).includes("request_skill_review"));
  const submissions = await Promise.all([
    call(worker, "propose_skill", finding()),
    call(parallel, "propose_skill", finding()),
    call(parallel, "propose_skill", finding(secondSession, "second")),
  ]);
  assert.deepEqual(submissions.map(({ write }) => write).sort(), ["duplicate", "inserted", "inserted"]);
  assert.equal((await call(worker, "propose_skill", finding(firstSession, "first", {
    observation: "Different evidence under the same submission identity.",
  }))).code, "identity_conflict");
  assert.equal((await call(worker, "propose_skill", finding(outsideSession, "outside"))).code, "forbidden");
  assert.ok((await call(worker, "decide_skill_proposal", create(2))).error);
  const curatorView = await call(curator, "inspect_skill_proposals", { findingKey });
  assert.equal(curatorView.group.findings.length, 2);
  assert.equal(curatorView.group.revision, 2);
  const reviewerView = await call(reviewer, "inspect_skill_proposals", { findingKey });
  assert.deepEqual(reviewerView.group.findings.map(({ taskId }) => taskId), [firstTask.id]);
  const disabled = await start(false);
  assert.ok(!(await names(await disabled.connect("worker"))).includes("propose_skill"));
});

test("the curator checks stale reviews and publishes immutable versions for selected workers", async (t) => {
  const { start, validated } = await fixture(t);
  const first = await start();
  const [worker, curator] = await Promise.all([first.connect("worker"), first.connect("curator")]);
  await call(worker, "propose_skill", finding());
  await call(worker, "propose_skill", finding(secondSession, "second"));
  assert.equal((await call(curator, "decide_skill_proposal", create(1))).code, "stale_review");
  const rejectedDraft = { ...draft, body: draft.body + "\nLocal output is at C:\\Users\\Private\\session.jsonl." };
  assert.equal((await call(curator, "decide_skill_proposal", create(2, { draft: rejectedDraft }))).code, "invalid_skill");

  const [left, right] = await Promise.all([
    call(curator, "request_skill_review", { findingKey, revision: 2, taskId: firstTask.id }),
    call(curator, "request_skill_review", { findingKey, revision: 2, taskId: firstTask.id }),
  ]);
  assert.equal(left.workId, right.workId);
  assert.deepEqual([left.write, right.write].sort(), ["duplicate", "inserted"]);
  assert.equal(first.store.management.list().filter(({ work }) => work.id === left.workId).length, 1);
  const created = await call(curator, "decide_skill_proposal", create(2));
  assert.equal(created.decision, "create");
  assert.deepEqual(created.skill, { skillId, version: 1 });
  assert.equal((await call(curator, "decide_skill_proposal", create(2))).write, "duplicate");

  await call(worker, "propose_skill", finding(secondSession, "reopened"));
  const restarted = await start();
  const manager = await restarted.connect("curator");
  const base = { findingKey, revision: 3, sourceInspected: "Existing curated skill", rationale: "Keep one owner." };
  const updated = await call(manager, "decide_skill_proposal", {
    ...base, decision: "update", previousVersion: 1,
    draft: { ...draft, body: draft.body + "\nCheck from a new process.", evaluation: skillEvaluation(skillId, 2) },
  });
  assert.deepEqual(updated.skill, { skillId, version: 2 });
  const selected = await call(worker, "load_curated_skill", { sessionId: firstSession.id, skillId, version: 1 });
  assert.ok(selected.skill.markdown.includes(draft.body));
  assert.equal(selected.skill.digest, hash(selected.skill.markdown));
  assert.ok(!JSON.stringify(selected).includes("scoped integration fixture"));
  assert.equal((await call(worker, "load_curated_skill", { sessionId: firstSession.id, skillId, version: 2 })).code, "forbidden");
  assert.equal(validated[0].skillId, skillId);

  await call(worker, "propose_skill", finding(firstSession, "again"));
  const reused = await call(manager, "decide_skill_proposal", {
    ...base, revision: 4, decision: "reuse", reference: { skillId, version: 2 },
  });
  assert.equal(reused.decision, "reuse");
  await call(worker, "propose_skill", finding(firstSession, "unconfirmed"));
  const rejected = await call(manager, "decide_skill_proposal", {
    ...base, revision: 5, decision: "reject", rationale: "The additional observation does not justify another change.",
  });
  assert.equal(rejected.decision, "reject");
  const final = await call(manager, "inspect_skill_proposals", { findingKey });
  assert.deepEqual(final.group.decisions.map(({ decision }) => decision), ["reject", "reuse", "update", "create"]);
});

test("the curator must still have the exact grant when validated guidance is published", { timeout: 15_000 }, async (t) => {
  const { start, configuration } = await fixture(t);
  let grants = configuration.grants;
  let validation;
  const { connect, service } = await start(true, { loadGrants: () => grants, validate: async () => {
    const active = validation;
    if (active) {
      active.started.resolve();
      await active.release.promise;
    }
  } });
  const [worker, curator] = await Promise.all([connect("worker"), connect("curator")]);
  const decisions = async () => (await call(curator, "inspect_skill_proposals", { findingKey })).group.decisions;
  const delayed = async (input, earlierCount) => {
    validation = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const pending = call(curator, "decide_skill_proposal", input);
    try {
      await Promise.race([validation.started.promise, pending.then(() => assert.fail("A skill decision bypassed validation."))]);
      grants = configuration.grants.map((grant) => grant.principalId === curatorId ? { ...grant, taskIds: [secondTask.id] } : grant);
    } finally { validation.release.resolve(); }
    assert.equal((await pending).code, "forbidden");
    validation = undefined;
    grants = configuration.grants;
    assert.deepEqual(service.catalog().map(({ version }) => version), earlierCount ? [earlierCount] : []);
    assert.equal((await decisions()).length, earlierCount);
    assert.equal((await call(curator, "decide_skill_proposal", input)).write, "inserted");
    assert.equal((await call(curator, "decide_skill_proposal", input)).write, "duplicate");
  };
  await call(worker, "propose_skill", finding());
  await delayed(create(1), 0);
  await call(worker, "propose_skill", finding(firstSession, "update"));
  await delayed(create(2, { decision: "update", previousVersion: 1,
    draft: { ...draft, body: draft.body + "\nCompare a later persisted revision.", evaluation: skillEvaluation(skillId, 2) },
  }), 1);
  assert.deepEqual((await decisions()).map(({ decision }) => decision), ["update", "create"]);
});

test("a separate finding cannot take over a published skill by updating it", async (t) => {
  const { start } = await fixture(t);
  const { connect, service } = await start();
  const [worker, curator] = await Promise.all([connect("worker"), connect("curator")]);
  await call(worker, "propose_skill", finding());
  assert.equal((await call(curator, "decide_skill_proposal", create(1))).decision, "create");
  const otherKey = "independent-finding";
  await call(worker, "propose_skill", finding(secondSession, "unrelated", { findingKey: otherKey }));
  const foreignUpdate = await call(curator, "decide_skill_proposal", {
    ...create(2), findingKey: otherKey, decision: "update", previousVersion: 1,
    draft: { ...draft, body: draft.body + "\nUse the independent evidence.", evaluation: skillEvaluation(skillId, 2) },
  });
  assert.equal(foreignUpdate.code, "identity_conflict");
  assert.throws(() => service.read({ skillId, version: 2 }), { code: "not_found" });
  assert.equal(service.read({ skillId, version: 1 }).version, 1);
});

test("background management refuses a curator credential", async (t) => {
  const { start, root, configuration } = await fixture(t);
  const { store } = await start();
  const authority = join(root, "authority.json");
  const request = join(root, "request.json");
  await writeFile(authority, JSON.stringify(configuration));
  await writeFile(request, JSON.stringify({
    id: "event_fixture_background", taskId: firstTask.id, kind: "maintenance", instruction: "Review the fixture.",
  }));
  const execute = promisify(execFile);
  await assert.rejects(execute(process.execPath, ["packages/management/dist/cli.js", "enqueue", request], {
    env: { ...process.env, PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_BACKGROUND_PRINCIPAL_ID: curatorId,
      PRAXIS_BACKGROUND_HERMES_ORIGIN: "http://127.0.0.1:1/p/background-fixture",
      PRAXIS_BACKGROUND_HERMES_API_KEY: "fixture-only" },
  }), { code: 1, stderr: "Background management is unavailable. Check its local configuration and command.\n" });
  assert.equal(store.management.list().length, 0);
});

test("background reviewers can retrieve the exact queued revision after a later finding", async (t) => {
  const { start } = await fixture(t);
  const { connect, store } = await start();
  const [worker, curator, reviewer] = await Promise.all([
    connect("worker"), connect("curator"), connect("reviewer"),
  ]);
  await call(worker, "propose_skill", finding());
  const request = await call(curator, "request_skill_review", { findingKey, revision: 1, taskId: firstTask.id });
  assert.equal(request.write, "inserted");
  await call(worker, "propose_skill", finding(firstSession, "later"));
  const latest = await call(reviewer, "inspect_skill_proposals", { findingKey });
  assert.equal(latest.group.revision, 2);
  const queued = await call(reviewer, "inspect_skill_proposals", { findingKey, revision: 1 });
  assert.equal(queued.error, false, "The background reviewer must be able to select the queued revision.");
  assert.equal(queued.group.revision, 1);
  assert.deepEqual(queued.group.findings.map(({ submissionId }) => submissionId), ["event_knowledge_first"]);
  assert.match(store.management.list()[0].work.instruction, /"revision"\s*:\s*1/);
});

test("grouped evidence is paginated against a stable revision", async (t) => {
  const { start } = await fixture(t);
  const { connect } = await start();
  const [worker, curator] = await Promise.all([connect("worker"), connect("curator")]);
  for (let index = 1; index <= 53; index++) {
    assert.equal((await call(worker, "propose_skill", finding(firstSession, String(index)))).write, "inserted");
  }
  const first = (await call(curator, "inspect_skill_proposals", { findingKey })).group;
  assert.equal(first.total, 53);
  assert.equal(first.findings.length, 50);
  assert.ok(first.nextBefore, "The first page must offer a cursor for the older findings.");
  await call(worker, "propose_skill", finding(firstSession, "inserted-between-pages"));
  const older = await call(curator, "inspect_skill_proposals", {
    findingKey, revision: first.revision, before: first.nextBefore,
  });
  assert.equal(older.error, false);
  assert.equal(older.group.revision, first.revision);
  assert.equal(older.group.total, 53);
  assert.deepEqual(older.group.findings.map(({ submissionId }) => submissionId), [
    "event_knowledge_3", "event_knowledge_2", "event_knowledge_1",
  ]);
  assert.equal(older.group.nextBefore, undefined);
});
