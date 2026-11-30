import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSettings } from "@praxis/settings";

const operator = "investigation-fixture-operator-token";
const providerToken = "investigation-fixture-github";
const contextId = "on-device-workflow-v1";
const issue = { kind: "issue", repository: "fixture/project", issueNumber: 5 };
const repository = { kind: "repository", repository: "fixture/project" };
const issueTypes = { ...repository, kind: "issue_types" };

function fixtureIssue(number, extra = {}) {
  return {
    number, html_url: "https://github.com/fixture/project/issues/" + number,
    body: "## Requirements\nDo not store this fixture body.\n## Acceptance criteria\n- [ ] Verify sample behavior\nRefs fixture/dependency#4",
    labels: [{ name: "bug" }], state: "open", ...extra,
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "praxis-investigation-"));
  const operations = [];
  const hosts = [];
  let hold;
  let exactBody;
  const github = createServer(async (request, response) => {
    operations.push({ method: request.method, path: request.url });
    assert.equal(request.headers.authorization, "Bearer " + providerToken);
    const exact = fixtureIssue(5, exactBody === undefined ? {} : { body: exactBody });
    if (hold) {
      const current = hold;
      hold = undefined;
      current.arrived();
      await current.gate;
    }
    if (request.url === "/repos/fixture/unavailable/issue-types") {
      response.writeHead(404).end();
      return;
    }
    if (request.url === "/repos/fixture/malformed/issue-types" || request.url.startsWith("/repos/fixture/empty/issues?")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(request.url.endsWith("/issue-types") ? "[{}]" : "[]");
      return;
    }
    if (request.url.endsWith("/issue-types")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify([{ name: "Bug", is_enabled: true }, { name: "Legacy", is_enabled: false }, { name: "Task" }]));
      return;
    }
    const payload = request.url.includes("?")
      ? [fixtureIssue(5), fixtureIssue(6, { pull_request: {} }), fixtureIssue(7, { body: null, labels: ["needs-review"] }),
        fixtureIssue(8, { html_url: "https://github.com/outside/other/issues/8" })]
      : exact;
    response.writeHead(200, { "Content-Type": "application/json", "Link": '<https://api.github.com/unused>; rel="next"' });
    response.end(JSON.stringify(payload));
  });
  github.listen(0, "127.0.0.1");
  await once(github, "listening");
  t.after(async () => {
    hold?.release();
    try { await Promise.all(hosts.map((close) => close())); }
    finally {
      github.closeAllConnections();
      await new Promise((resolve) => github.close(resolve));
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const authorityFile = join(root, "authority.json");
  await Promise.all([
    writeFile(join(root, "settings.json"), JSON.stringify(defaultSettings())),
    writeFile(authorityFile, JSON.stringify({
      schemaVersion: 1, database: join(root, "operations.sqlite"),
      grants: [{ principalId: "principal_fixture", tokenDigest: "b".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
    })),
  ]);

  async function start({ origin = `http://127.0.0.1:${github.address().port}`, token = providerToken, kanban = false } = {}) {
    const host = spawn(process.execPath, ["packages/shell/dist/cli.js"], {
      env: {
        HOME: root, USERPROFILE: root, PRAXIS_CONFIG_FILE: join(root, "settings.json"),
        PRAXIS_MCP_CONFIG_FILE: authorityFile,
        PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
        PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0",
        PRAXIS_GITHUB_TOKEN: token, PRAXIS_GITHUB_API_ORIGIN: origin,
        ...(kanban ? { PRAXIS_KANBAN_HERMES_HOME: root } : {}),
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = once(host, "exit");
    async function close() {
      if (!host.stdin.writableEnded) host.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    }
    hosts.push(close);
    const ready = await Promise.race([once(host.stdout, "data").then(([chunk]) => String(chunk)), exited.then(() => "")]);
    assert.match(ready, /^Praxis at http:\/\/127\.0\.0\.1:\d+\//);
    const address = new URL(ready.trim().slice("Praxis at ".length));
    async function request(suffix = "", value, options = {}) {
      const headers = { origin: options.origin ?? address.origin };
      if (options.authorized !== false) headers.authorization = "Bearer " + operator;
      if (value !== undefined) headers["content-type"] = "application/json";
      const response = await fetch(new URL((options.base ?? "/api/provider-investigation") + suffix, address), {
        method: options.method ?? (value === undefined ? "GET" : "POST"),
        headers, body: value === undefined ? undefined : JSON.stringify(value), signal: AbortSignal.timeout(8_000),
      });
      return { status: response.status, data: response.headers.get("content-type")?.includes("json") && await response.json() };
    }
    async function workspace(name) {
      const created = await request("/create", { name, root: join(root, name), kind: "work", mode: "existing" }, { base: "/api/workspaces" });
      assert.equal(created.status, 200);
      return created.data.selected.id;
    }
    return { request, workspace, close };
  }
  function holdNext() {
    const arrived = Promise.withResolvers();
    const gate = Promise.withResolvers();
    hold = { arrived: arrived.resolve, gate: gate.promise, release: gate.resolve };
    t.after(gate.resolve);
    return { arrived: arrived.promise, release: gate.resolve };
  }
  return { start, operations, holdNext, changeIssue: (body) => { exactBody = body; } };
}

function propose(workspaceId, resources, decision = "approve", overrides = {}) {
  return { workspaceId, decision, resources, provider: "github", site: "github.com", contextId, ...overrides };
}

function investigate(workspaceId, consentId, resource = issue, overrides = {}) {
  return { workspaceId, consentId, resource,
    operation: { issue: "read_issue", repository: "sample_issues", issue_types: "read_issue_types" }[resource.kind], contextId, ...overrides };
}

test("the host requires selected workspace, trusted processing and explicit consent before a GitHub GET", { timeout: 22_000 }, async (t) => {
  const { start, operations } = await fixture(t);
  const host = await start();
  const initial = await host.request();
  assert.equal(initial.status, 200, "the local host must expose scoped provider investigation");
  assert.equal(initial.data.workspace, null);
  assert.equal((await host.request("", undefined, { authorized: false })).status, 401);
  const workspaceId = await host.workspace("Work");
  const view = (await host.request()).data;
  assert.equal(view.workspace.id, workspaceId);
  assert.equal(view.connected, true);
  assert.equal(view.context.id, contextId);
  assert.equal(view.consent, null);
  assert.equal((await host.request("/investigate", investigate(workspaceId, "investigation_00000000-0000-4000-8000-000000000000"))).status, 403);
  assert.equal((await host.request("/decision", propose(workspaceId, []))).status, 400);
  assert.equal((await host.request("/decision", propose(workspaceId, [issue], "approve", { site: "example.invalid" }))).status, 400);
  assert.equal((await host.request("/decision", propose(workspaceId, [issue], "approve", { contextId: "claimed-llm" }))).status, 409);
  assert.equal((await host.request("/decision", propose(workspaceId, [issue]), { origin: "http://example.invalid" })).status, 403);
  assert.deepEqual(operations, [], "a configured connection and denied requests cannot start a provider operation");

  const granted = await host.request("/decision", propose(workspaceId, [issue]));
  assert.equal(granted.status, 200);
  const { id } = granted.data.consent;
  assert.deepEqual(granted.data.consent.operations, ["read_issue"]);
  const run = investigate(workspaceId, id);
  assert.equal((await host.request("/investigate", { ...run, operation: "write_issue" })).status, 400);
  assert.equal((await host.request("/investigate", run, { method: "DELETE" })).status, 405);
  assert.equal((await host.request("/investigate", { ...run, contextId: "claimed-llm" })).status, 409);
  assert.equal((await host.request("/investigate", { ...run, resource: { ...issue, repository: "outside/other" } })).status, 403);
  assert.equal((await host.request("/investigate", { ...run, resource: { ...issue, issueNumber: 6 } })).status, 403);
  assert.equal((await host.request("/investigate", investigate(workspaceId, id, repository))).status, 403);
  const other = await host.workspace("Personal");
  assert.equal((await host.request("/investigate", run)).status, 409);
  assert.equal((await host.request("/investigate", { ...run, workspaceId: other })).status, 403);
  assert.deepEqual(operations, []);
  await host.request("/select", { id: workspaceId }, { base: "/api/workspaces" });
  const evidence = await host.request("/investigate", run);
  assert.equal(evidence.status, 200);
  assert.deepEqual(operations, [{ method: "GET", path: "/repos/fixture/project/issues/5" }]);
  const observed = evidence.data.evidence[0];
  assert.equal(observed.url, "https://github.com/fixture/project/issues/5");
  assert.equal(observed.repository, "fixture/project");
  assert.deepEqual(observed.sections, ["requirements", "acceptance_criteria"]);
  assert.deepEqual(observed.labels, ["bug"]);
  assert.ok(evidence.data.unknowns.length);
  assert.doesNotMatch(JSON.stringify(evidence.data), /Do not store this fixture body|investigation-fixture-github/);
});

test("Manager projects requirements only from exact on-device issue observations and removes revoked evidence", { timeout: 22_000 }, async (t) => {
  const { start } = await fixture(t);
  const host = await start();
  const workspaceId = await host.workspace("Work");
  const base = "/api/manager/workflow";
  const view = (options) => host.request("", { kind: "list", workspaceId }, { base, ...options });
  assert.equal((await view({ authorized: false })).status, 401);
  const approved = await host.request("/decision", propose(workspaceId, [repository, issue]));
  const consentId = approved.data.consent.id;
  await host.request("/investigate", investigate(workspaceId, consentId, repository));
  const sampled = await view();
  assert.equal(sampled.status, 200);
  assert.deepEqual(sampled.data.examples, []);
  const receipt = await host.request("/investigate", investigate(workspaceId, consentId));
  assert.equal(receipt.status, 200);
  assert.doesNotMatch(JSON.stringify(receipt.data), /Verify sample behavior/);
  const exact = (await view()).data.examples[0];
  assert.equal(exact.source.issueNumber, issue.issueNumber);
  assert.equal(exact.claims, undefined);
  const detail = await host.request("", { kind: "inspect_example", workspaceId, evidenceDigest: exact.evidenceDigest }, { base });
  assert.ok(detail.data.inspected.claims.some(({ classification, text }) => classification === "explicit" && text === "Verify sample behavior"));
  assert.match(exact.evidenceDigest, /^[a-f0-9]{64}$/u);
  const another = await host.workspace("Other scope");
  assert.equal((await view()).status, 409);
  assert.deepEqual((await host.request("", { kind: "list", workspaceId: another }, { base })).data.examples, []);
  await host.request("/select", { id: workspaceId }, { base: "/api/workspaces" });
  await host.request("/revoke", { workspaceId, consentId });
  assert.deepEqual((await view()).data.examples, []);
});

test("a held older exact GitHub receipt cannot replace a concurrent newer workflow observation", { timeout: 22_000 }, async (t) => {
  const { start, holdNext, changeIssue } = await fixture(t);
  const [first, second] = await Promise.all([start(), start()]);
  const workspaceId = await first.workspace("Work");
  const approved = await first.request("/decision", propose(workspaceId, [issue]));
  const run = investigate(workspaceId, approved.data.consent.id);
  const held = holdNext();
  const pending = first.request("/investigate", run);
  try {
    assert.equal(await Promise.race([held.arrived.then(() => true), pending.then(() => false)]), true);
    changeIssue("## Acceptance criteria\n- [ ] Verify the current workflow rule.");
    assert.equal((await second.request("/investigate", run)).status, 200);
  } finally { held.release(); }
  assert.equal((await pending).status, 409);
  const options = { base: "/api/manager/workflow" };
  const { examples } = (await first.request("", { kind: "list", workspaceId }, options)).data;
  const { inspected } = (await first.request("", { kind: "inspect_example", workspaceId, evidenceDigest: examples[0].evidenceDigest }, options)).data;
  assert.deepEqual(inspected.claims.map(({ text }) => text), ["Verify the current workflow rule."]);
});

test("one repository sample excludes pull requests and unverified issue relationships; decline and revocation survive restart", { timeout: 22_000 }, async (t) => {
  const { start, operations } = await fixture(t);
  const first = await start();
  const workspaceId = await first.workspace("Work");
  const declined = await first.request("/decision", propose(workspaceId, [repository], "decline"));
  assert.equal(declined.status, 200);
  assert.equal(declined.data.consent.status, "declined");
  assert.equal((await first.request("/investigate", investigate(workspaceId, declined.data.consent.id, repository))).status, 403);
  await first.close();

  const reopened = await start();
  assert.equal((await reopened.request()).data.consent.status, "declined");
  const approved = await reopened.request("/decision", propose(workspaceId, [repository]));
  assert.equal(approved.status, 200);
  const { id } = approved.data.consent;
  assert.deepEqual(approved.data.consent.operations, ["sample_issues"]);
  assert.equal((await reopened.request("/investigate", investigate(workspaceId, id))).status, 403);
  const sampled = await reopened.request("/investigate", investigate(workspaceId, id, repository));
  assert.equal(sampled.status, 200);
  assert.deepEqual(sampled.data.evidence.map(({ issueNumber }) => issueNumber), [5, 7]);
  assert.equal(sampled.data.evidence[1].bodyAvailable, false);
  assert.deepEqual(operations, [{ method: "GET", path: "/repos/fixture/project/issues?state=all&sort=updated&direction=desc&per_page=5&page=1" }]);
  const revoked = await reopened.request("/revoke", { workspaceId, consentId: id });
  assert.equal(revoked.data.consent.status, "revoked");
  assert.deepEqual(revoked.data.evidence, []);
  await reopened.close();
  const restarted = await start();
  assert.equal((await restarted.request()).data.consent.status, "revoked");
  assert.deepEqual((await restarted.request()).data.evidence, []);
  assert.equal((await restarted.request("/investigate", investigate(workspaceId, id, repository))).status, 403);
  assert.equal(operations.length, 1);
});

test("a delayed GitHub receipt cannot republish evidence after revocation in another local host", { timeout: 22_000 }, async (t) => {
  const { start, operations, holdNext } = await fixture(t);
  const first = await start();
  const workspaceId = await first.workspace("Work");
  const grant = await first.request("/decision", propose(workspaceId, [issue]));
  assert.equal(grant.status, 200);
  const { id } = grant.data.consent;
  const second = await start();
  const delayed = holdNext();
  const pending = first.request("/investigate", investigate(workspaceId, id));
  try {
    const entered = await Promise.race([delayed.arrived.then(() => true), pending.then(() => false)]);
    assert.equal(entered, true);
    assert.equal((await second.request("/revoke", { workspaceId, consentId: id })).status, 200);
  } finally { delayed.release(); }
  assert.equal((await pending).status, 409);
  const final = await first.request();
  assert.equal(final.data.consent.status, "revoked");
  assert.deepEqual(final.data.evidence, []);
  assert.equal(operations.length, 1);
});

test("repository issue-type metadata has separate authorization, evidence and unknowns", { timeout: 22_000 }, async (t) => {
  const { start, operations } = await fixture(t);
  const host = await start();
  const workspaceId = await host.workspace("Work");
  const first = (await host.request("/decision", propose(workspaceId, [repository]))).data.consent.id;
  assert.equal((await host.request("/investigate", investigate(workspaceId, first, issueTypes))).status, 403);
  assert.deepEqual(operations, []);
  const unavailable = { ...issueTypes, repository: "fixture/unavailable" };
  const grant = await host.request("/decision", propose(workspaceId, [issueTypes, unavailable]));
  assert.equal(grant.status, 200, "a repository metadata scope can be approved independently of issue samples");
  const { id, operations: approved } = grant.data.consent;
  assert.deepEqual(approved, ["read_issue_types"]);
  assert.equal((await host.request("/investigate", investigate(workspaceId, id, repository))).status, 403);
  const metadata = await host.request("/investigate", investigate(workspaceId, id, issueTypes));
  assert.equal(metadata.status, 200);
  assert.deepEqual(metadata.data.metadata, [{
    repository: "fixture/project",
    url: "https://api.github.com/repos/fixture/project/issue-types",
    availability: "available",
    issueTypes: ["Bug", "Task"],
  }]);
  const missing = await host.request("/investigate", investigate(workspaceId, id, unavailable));
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.data.metadata[1], {
    repository: "fixture/unavailable",
    url: "https://api.github.com/repos/fixture/unavailable/issue-types",
    availability: "unavailable",
    issueTypes: [],
  });
  assert.deepEqual(operations, [
    { method: "GET", path: "/repos/fixture/project/issue-types" },
    { method: "GET", path: "/repos/fixture/unavailable/issue-types" },
  ]);
});

test("changing the GitHub credential at the same site invalidates prior approval and hides observations", { timeout: 22_000 }, async (t) => {
  const { start, operations } = await fixture(t);
  const first = await start();
  const workspaceId = await first.workspace("Work");
  const { id } = (await first.request("/decision", propose(workspaceId, [issue]))).data.consent;
  assert.equal((await first.request("/investigate", investigate(workspaceId, id))).data.evidence.length, 1);
  await first.close();
  const replacement = await start({ token: "investigation-fixture-replacement" });
  const changed = await replacement.request();
  assert.equal(changed.data.connected, true);
  assert.equal(changed.data.canInvestigate, false);
  assert.deepEqual(changed.data.evidence, []);
  assert.equal((await replacement.request("/investigate", investigate(workspaceId, id))).status, 409);
  assert.equal(operations.length, 1);
  await replacement.close();
  const original = await start();
  assert.equal((await original.request()).data.evidence.length, 1);
});

test("an invalid optional GitHub connection leaves the desktop host and Kanban composition available", { timeout: 22_000 }, async (t) => {
  const { start, operations } = await fixture(t);
  const host = await start({ token: "invalid fixture token", kanban: true });
  assert.equal((await host.request("/status", undefined, { base: "/api/desktop" })).status, 200);
  const investigation = await host.request();
  assert.equal(investigation.status, 200);
  assert.equal(investigation.data.connected, false);
  assert.deepEqual(operations, []);
});

test("empty issue samples and malformed type metadata stay explicit and preserve unknowns", { timeout: 22_000 }, async (t) => {
  const { start, operations } = await fixture(t);
  const host = await start();
  const workspaceId = await host.workspace("Work");
  const empty = { ...repository, repository: "fixture/empty" };
  const malformed = { ...issueTypes, repository: "fixture/malformed" };
  const { id } = (await host.request("/decision", propose(workspaceId, [empty, malformed]))).data.consent;
  const sampled = await host.request("/investigate", investigate(workspaceId, id, empty));
  assert.equal(sampled.status, 200);
  assert.deepEqual(sampled.data.evidence, []);
  assert.deepEqual(sampled.data.emptySamples, ["fixture/empty"]);
  assert.ok(sampled.data.unknowns.includes("requirements_location"));
  const metadata = await host.request("/investigate", investigate(workspaceId, id, malformed));
  assert.equal(metadata.status, 200);
  assert.equal(metadata.data.metadata[0].availability, "unavailable");
  assert.ok(metadata.data.unknowns.includes("missing_issue_types"));
  assert.equal(operations.length, 2);
});
