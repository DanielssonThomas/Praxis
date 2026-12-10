import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { emptyJiraProfile, investigationContext, investigationSource } from "@praxis/contracts";
import { GitHubIssueProvider } from "@praxis/kanban";
import { createPraxisMcpServer, CuratedSkills, SkillCurationError } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { observeIssue } from "../../packages/shell/dist/jira/evidence.js";
import { ManagerWorkflow } from "../../packages/shell/dist/manager/workflow.js";
import { jiraWorkflowEvidence, observeGitHubWorkflow } from "../../packages/shell/dist/workflow-evidence.js";
import { githubWorkflowIssue, jiraWorkflowIssue, jiraWorkflowMetadata, jiraSite, jiraUrl,
  booleanField, numericField, richField, requirement, inferred } from "../fixtures/workflow/examples.mjs";

test("GitHub maps explicit checklist text and inferred sentences without fenced examples or references", () => {
  const result = observeGitHubWorkflow(githubWorkflowIssue);
  assert.deepEqual(result.claims, [
    { classification: "explicit", selector: "acceptance_criteria", text: requirement },
    { classification: "explicit", selector: "acceptance_criteria", text: "Attach the Playwright trace to the worker evidence." },
    { classification: "inferred", selector: "body", text: inferred },
  ]);
  assert.deepEqual(result.concerns, []);
  assert.equal(observeGitHubWorkflow({ ...githubWorkflowIssue, body: null }).concerns[0].kind, "missing_requirements");
  const conflict = observeGitHubWorkflow({ ...githubWorkflowIssue, body: githubWorkflowIssue.body + "\nMust not preserve the source branch." });
  assert.deepEqual(conflict.concerns, [{ kind: "conflict", selectors: ["body"] }]);
});

test("Jira uses exact project and issue type metadata, accepts false and zero, and flags unknown or changed fields", () => {
  const evaluate = (raw, metadata = [jiraWorkflowMetadata]) => jiraWorkflowEvidence({
    ...emptyJiraProfile(), issues: [observeIssue(raw, jiraUrl)], metadata,
  }, jiraSite)[0];
  const current = evaluate(jiraWorkflowIssue);
  assert.deepEqual(current.concerns, []);
  assert.deepEqual(current.claims.map(({ classification, selector, text }) => [classification, selector, text]), [
    ["inferred", "description", inferred], ["explicit", richField, requirement],
  ]);
  const missing = structuredClone(jiraWorkflowIssue);
  missing.fields[booleanField] = null;
  assert.deepEqual(evaluate(missing).concerns, [{ kind: "missing_field", selectors: [booleanField] }]);
  assert.equal(evaluate(jiraWorkflowIssue, [{ ...jiraWorkflowMetadata, issueTypeId: "20190" }]).concerns[0].kind, "schema_unavailable");
  const changed = structuredClone(jiraWorkflowMetadata);
  changed.fields[0].schema = { type: "array", items: "option" };
  const drift = evaluate(jiraWorkflowIssue, [changed]);
  assert.ok(drift.concerns.some(({ kind, selectors }) => kind === "schema_changed" && selectors[0] === richField));
  assert.notEqual(drift.schemaDigest, current.schemaDigest);
  const ambiguous = structuredClone(jiraWorkflowIssue);
  ambiguous.names[numericField] = "Acceptance criteria";
  assert.ok(evaluate(ambiguous).concerns.some(({ kind, selectors }) => kind === "ambiguous_field" && selectors[0] === numericField));
  const conflicting = structuredClone(jiraWorkflowIssue);
  conflicting.fields[richField].content.push({ type: "paragraph", content: [{ type: "text", text: "Must not preserve the source branch." }] });
  assert.ok(evaluate(conflicting).concerns.some(({ kind }) => kind === "conflict"));
});

test("a truncated ADF requirement keeps the Jira workflow incomplete", () => {
  const issue = structuredClone(jiraWorkflowIssue);
  const text = requirement.padEnd(2_050, "x");
  issue.fields[richField].content[1].content[0].text = text;
  const snapshot = observeIssue(issue, jiraUrl);
  assert.ok(!snapshot.fields.find(({ id }) => id === richField).truncated, "the field fits the local provider profile");
  assert.ok(snapshot.requirements.find(({ fieldId }) => fieldId === richField).text.length <= 2_000);
  const [result] = jiraWorkflowEvidence({ ...emptyJiraProfile(), issues: [snapshot], metadata: [jiraWorkflowMetadata] }, jiraSite);
  assert.ok(result.concerns.some(({ kind }) => kind === "incomplete"), "the dropped text must prevent approval");
  const aggregate = structuredClone(jiraWorkflowIssue);
  const paragraph = (line) => ({ type: "paragraph", content: [{ type: "text", text: `Confirm fixture step ${line}.` }] });
  aggregate.fields[richField].content.push(...Array.from({ length: 81 }, (_, line) => paragraph(line)));
  assert.equal(observeIssue(aggregate, jiraUrl).requirementsOmitted, true);
});

const groupTask = { schemaVersion: 1, id: "task_workflow_fixture", title: "Scoped workflow fixture" };
const session = { schemaVersion: 1, id: "session_workflow_fixture", taskId: groupTask.id };
const worker = "principal_workflow_worker";
const curator = "principal_workflow_curator";
const bearer = "synthetic-workflow-worker-credential";
const curatorBearer = "synthetic-workflow-curator-credential";
const githubToken = "synthetic-workflow-github-credential";
const githubOrigin = "http://127.0.0.1:32117";
const skillId = "apply-verified-issue-workflow";
const workspaceId = "workspace_fixture_curation";
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(t, { validate = () => {}, refreshEvidence = async () => {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "praxis-workflow-fixture-"));
  const database = join(directory, "state.sqlite");
  const authorityFile = join(directory, "authority.json");
  const skillsDirectory = join(directory, "curation");
  const store = new OperationalStore(database);
  const publisher = new CuratedSkills({ directory: skillsDirectory, validate });
  const workflow = new ManagerWorkflow(authorityFile, "f".repeat(64), { loadValidator: async () => validate, refreshEvidence });
  const saved = { PRAXIS_AXIOM_ROOT: process.env.PRAXIS_AXIOM_ROOT, PRAXIS_GITHUB_TOKEN: process.env.PRAXIS_GITHUB_TOKEN,
    PRAXIS_GITHUB_API_ORIGIN: process.env.PRAXIS_GITHUB_API_ORIGIN };
  Object.assign(process.env, { PRAXIS_AXIOM_ROOT: directory, PRAXIS_GITHUB_TOKEN: githubToken, PRAXIS_GITHUB_API_ORIGIN: githubOrigin });
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await workflow.close();
    publisher.close();
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const grant = (principalId, tokenDigest, sessions) => ({ principalId, tokenDigest, taskIds: [groupTask.id], actionKinds: [], sessions });
  const authority = {
    schemaVersion: 1, database,
    skills: { directory: skillsDirectory, curatorPrincipalId: curator },
    grants: [grant(curator, digest(curatorBearer), []), grant(worker, digest(bearer), [
      { sessionId: session.id, canReport: true, curatedSkills: [{ skillId, version: 1 }] },
    ])],
  };
  const writeAuthority = () => writeFile(authorityFile, JSON.stringify(authority));
  await writeAuthority();
  store.recordTask(groupTask);
  store.recordSession(session);
  const workspace = { name: "Workflow fixture", root: join(directory, "workspace"), kind: "work", mode: "existing" };
  store.workspaces.register(store.workspaces.beginPreparation(workspace), {
    ...workspace, schemaVersion: 1, id: workspaceId, onboarding: { discovery: "waiting", managerInit: "waiting" },
  });
  const sourceKey = new GitHubIssueProvider({ token: githubToken, origin: githubOrigin }).connectionIdentity;
  const example = githubWorkflowIssue;
  const resourceFor = ({ reference: { repository, number } }) => ({ kind: "issue", repository, issueNumber: number });
  const second = { ...example, reference: { ...example.reference, number: 28 }, body: "## Acceptance criteria\n- [ ] Record the second observation." };
  const approve = () => {
    store.providerInvestigations.decide({ ...investigationSource, workspaceId, decision: "approve", contextId: investigationContext.id,
      resources: [resourceFor(example), resourceFor(second)] }, investigationContext, sourceKey);
    return store.providerInvestigations.snapshot().state.consent.id;
  };
  function observe(item = example, consentId = store.providerInvestigations.snapshot().state.consent.id) {
    const resource = resourceFor(item);
    store.providerInvestigations.publish({ workspaceId, consentId, resource, operation: "read_issue", contextId: investigationContext.id },
      sourceKey, { issues: [], workflow: observeGitHubWorkflow(item) });
  }
  const request = (kind, fields = {}) => workflow.request({ kind, workspaceId, ...fields }, store, database);
  async function propose() {
    const view = await request("list");
    return (await request("propose", { taskId: groupTask.id, evidenceDigest: view.examples[0].evidenceDigest })).proposals[0];
  }
  const fields = ({ findingKey, revision }) => ({ findingKey, revision });
  const accept = (draft, rationale = "Checked the exact local receipt.") => request("approve", { ...fields(draft), expected: draft.approval, rationale });
  return { directory, store, publisher, workflow, example, second, approve, observe, request, propose, accept, fields, authority, writeAuthority };
}

test("a held evaluation cannot publish after consent, curator grant, or source evidence changes", async (t) => {
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  let pendingGate = true;
  let refresh;
  const current = await fixture(t, {
    async validate() {
      if (pendingGate) { entered.resolve(); await released.promise; }
    },
    async refreshEvidence() { await refresh?.(); },
  });
  const consentId = current.approve();
  current.observe();
  const first = await current.propose();
  const pending = current.accept(first);
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error("Approval skipped evaluation."); })]);
    current.store.providerInvestigations.revoke({ workspaceId, consentId });
  } finally { released.resolve(); }
  await assert.rejects(pending, { code: "stale_review" });
  assert.throws(() => current.publisher.read({ skillId, version: 1 }), { code: "not_found" });
  pendingGate = false;
  current.approve();
  current.observe();
  const second = await current.propose();
  refresh = () => current.observe({ ...current.example, body: current.example.body.replace(requirement, "Verify the replacement route.") });
  await assert.rejects(current.accept(second), { code: "stale_review" });
  const third = await current.propose();
  refresh = async () => {
    current.authority.grants[0].taskIds = [];
    await current.writeAuthority();
  };
  await assert.rejects(current.accept(third), { code: "scope_denied" });
  assert.throws(() => current.publisher.read({ skillId, version: 1 }), { code: "not_found" });
});

test("review rejection, scoped evaluation, and worker consumption preserve the immutable selection", async (t) => {
  const validated = [];
  let refuseEvaluation = false;
  const current = await fixture(t, { validate(skill, evaluation) {
    if (refuseEvaluation) throw new SkillCurationError("invalid_skill", "The fixture evaluation refused this draft.");
    validated.push({ skill, evaluation });
  } });
  current.approve();
  current.observe({ ...current.example, body: null });
  const missing = await current.propose();
  assert.equal(missing.approval, undefined);
  await assert.rejects(current.request("approve", { ...current.fields(missing),
    expected: { decision: "create", skillId, version: 1 }, rationale: "Try to publish a missing example." }), { code: "review_required" });
  const declinedRationale = "The synthetic fixture-labs/marker-app#27 has no requirements.";
  const refused = await current.request("reject", { ...current.fields(missing), rationale: declinedRationale });
  assert.equal(refused.proposals[0].decision, "reject");
  assert.equal(refused.proposals[0].rationale, declinedRationale);
  assert.equal(validated.length, 0);
  current.observe();
  const proposed = await current.propose();
  const queued = await current.request("review", current.fields(proposed));
  assert.equal(queued.proposals[0].review.state, "queued");
  assert.equal((await current.request("review", current.fields(proposed))).proposals[0].review.state, "queued");
  assert.equal(current.store.management.list().length, 1);
  refuseEvaluation = true;
  await assert.rejects(current.accept(proposed), { code: "invalid_skill" });
  assert.throws(() => current.publisher.read({ skillId, version: 1 }), { code: "not_found" });
  refuseEvaluation = false;
  const privateRationale = `My local decision reviewed the synthetic claim: ${requirement}`;
  const approved = await current.accept(proposed, privateRationale);
  assert.equal(approved.proposals[0].rationale, privateRationale);
  const { skill } = approved.proposals[0];
  assert.equal(skill.version, 1);
  assert.equal(validated[0].skill.digest, skill.digest);
  assert.deepEqual(validated[0].evaluation.skill, { id: skillId, version: "1" });
  const source = { provider: "github", repository: current.example.reference.repository, issueNumber: current.example.reference.number };
  const bound = { workspaceId, taskId: groupTask.id, sessionId: session.id, ...current.fields(proposed), skill, source };
  const read = () => current.workflow.readWorkflowRequirements(bound, worker);
  const requirements = await read();
  assert.equal(requirements.kind, "available");
  assert.equal(requirements.evidenceDigest, proposed.evidenceDigest);
  assert.deepEqual(requirements.source, source);
  assert.equal(requirements.claims[0].text, requirement);
  assert.deepEqual(requirements.context, investigationContext);
  current.observe(current.second);
  const another = await current.workflow.readWorkflowRequirements({ ...bound, source: { ...source, issueNumber: 28 } }, worker);
  assert.equal(another.kind, "available");
  assert.equal(another.claims[0].text, "Record the second observation.");
  await assert.rejects(current.workflow.readWorkflowRequirements({ ...bound, skill: { ...skill, digest: "1".repeat(64) } }, worker), { code: "scope_denied" });
  await assert.rejects(current.workflow.readWorkflowRequirements(bound, curator), { code: "scope_denied" });

  const server = createPraxisMcpServer({ store: current.store, grants: current.authority.grants,
    skills: { service: current.publisher, curatorPrincipalId: curator } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new Client({ name: "fixture-workflow-worker", version: "1" });
  const reviewing = new Client({ name: "fixture-workflow-curator", version: "1" });
  const uri = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  try {
    await Promise.all([[client, bearer], [reviewing, curatorBearer]].map(([caller, credential]) =>
      caller.connect(new StreamableHTTPClientTransport(uri, { requestInit: { headers: { Authorization: `Bearer ${credential}` } } }))));
    const inspection = await reviewing.callTool({ name: "inspect_skill_proposals", arguments: { findingKey: proposed.findingKey } });
    assert.deepEqual(inspection.structuredContent.group.decisions.map(({ decision }) => decision), ["create", "reject"]);
    assert.doesNotMatch(JSON.stringify(inspection.structuredContent), /fixture-labs\/marker-app|allocated to this worker/u);
    const result = await client.callTool({ name: "load_curated_skill", arguments: { sessionId: session.id, skillId, version: 1 } });
    assert.equal(result.structuredContent.skill.digest, skill.digest);
    assert.doesNotMatch(JSON.stringify(result.structuredContent), /fixture-labs|allocated to this worker|customfield_/u);
    const wrong = await client.callTool({ name: "load_curated_skill", arguments: { sessionId: session.id, skillId, version: 2 } });
    assert.equal(wrong.structuredContent.code, "forbidden");
  } finally {
    await Promise.all([client.close(), reviewing.close()]);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  current.observe({ ...current.example, body: null });
  assert.equal((await read()).reason, "stale_evidence");
});

test("returning to an earlier exact observation produces a new reviewable revision", async (t) => {
  const current = await fixture(t);
  current.approve();
  current.observe();
  const first = await current.propose();
  const retry = await current.propose();
  assert.equal(retry.revision, first.revision);
  current.observe({ ...current.example, body: current.example.body.replace(requirement, "Verify the intervening rule.") });
  const second = await current.propose();
  current.observe();
  const resumed = await current.propose();
  assert.ok(resumed.revision > second.revision);
  assert.equal(resumed.evidenceDigest, first.evidenceDigest);
  assert.equal(resumed.stale, false);
  assert.equal((await current.accept(resumed)).proposals[0].decision, "create");
});

test("an authority database rotation cannot resolve a prior workspace's raw requirements", async (t) => {
  const current = await fixture(t);
  current.approve();
  current.observe();
  const draft = await current.propose();
  const { skill } = (await current.accept(draft)).proposals[0];
  const source = { provider: "github", repository: current.example.reference.repository, issueNumber: current.example.reference.number };
  const input = { workspaceId, taskId: groupTask.id, sessionId: session.id, ...current.fields(draft), skill, source };
  assert.equal((await current.workflow.readWorkflowRequirements(input, worker)).kind, "available");
  current.authority.database = join(current.directory, "rotation.sqlite");
  const replacement = new OperationalStore(current.authority.database);
  replacement.close();
  await current.writeAuthority();
  await assert.rejects(current.workflow.readWorkflowRequirements(input, worker, current.store), { code: "selection_changed" });
});
