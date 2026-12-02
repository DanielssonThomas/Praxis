import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { defaultSettings } from "@praxis/settings";

const example = JSON.parse(await readFile(new URL("./fixtures/jira-project-evidence.json", import.meta.url), "utf8"));
const operator = "jira-investigation-fixture-operator";
const token = "synthetic-jira-principal-a";
const site = "fixture.atlassian.net";
const contextId = "on-device-workflow-v1";
const cloudId = "00000000-0000-4000-8000-000000000114";
const projectId = "10120";
const issueKey = "FIX-4";
const issue = { kind: "jira_issue", projectId, issueKey };
const fields = { kind: "jira_fields", projectId, issueTypeId: "10131" };
const transitions = { kind: "jira_transitions", projectId, issueKey };
const links = { kind: "jira_links", projectId, issueKey };
const ghIssue = { kind: "issue", repository: "fixture/project", issueNumber: 5 };
const absentConsent = "investigation_00000000-0000-4000-8000-000000000000";

async function fixture(t, intake = false) {
  const root = await mkdtemp(join(tmpdir(), "praxis-jira-investigation-"));
  const operations = [];
  const hosts = [];
  const controls = { project: projectId, changed: false, stage: "open", metadata: 403, key: issueKey, reportedSite: site };
  let hold;
  const remote = createServer(async (request, response) => {
    const endpoint = request.url.replace(`/ex/jira/${cloudId}`, "");
    const address = new URL(endpoint, "http://127.0.0.1");
    operations.push([request.method, address.pathname, address.searchParams.get("expand")]);
    if (hold && address.pathname !== "/rest/api/3/serverInfo") {
      const current = hold;
      hold = undefined;
      current.arrived.resolve();
      await current.gate.promise;
    }
    let data;
    let status = 200;
    if (address.pathname === "/rest/api/3/serverInfo") {
      assert.equal(request.headers.authorization, undefined);
      data = { baseUrl: "https://" + controls.reportedSite };
    } else if (address.pathname === '/repos/fixture/project/issues/5') {
      data = { id: 501, title: 'Controlled GitHub ticket', number: 5, html_url: 'https://github.com/fixture/project/issues/5',
        body: '## Requirements\nMust preserve spacing.\n## Notes\nMust review context.', labels: [], state: 'open' };
    } else if (address.pathname === "/rest/api/3/issue/FIX-4") {
      data = structuredClone(example.original);
      data.key = controls.key;
      data.fields.project.id = controls.project;
      if (controls.stage !== "open") data.fields.status = { id: "3", name: "In Progress" };
      if (controls.statusId) data.fields.status = { id: controls.statusId, name: "Bounded fixture state" };
      if (controls.conflict) {
        data.fields.customfield_11011 = { type: "doc", version: 1, content: [
          { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Acceptance criteria" }] },
          { type: "paragraph", content: [{ type: "text", text: "Do not preserve the existing checkout HEAD." }] },
        ] };
        data.names.customfield_11011 = "Implementation notes";
      }
      if (controls.changed) {
        Object.assign(data.schema, example.changedSnapshot.schema);
        data.fields.customfield_11008 = example.changedSnapshot.value;
      }
    } else if (address.pathname === "/rest/api/3/issue/createmeta/10120/issuetypes/10131") {
      status = controls.metadata;
      data = status === 403 ? example.metadataDenied.body : {
        fields: [{ fieldId: "customfield_11008", name: "Implementation notes", required: true, schema: example.original.schema.customfield_11008 }],
        maxResults: 20, startAt: 0, total: 1,
      };
    } else if (address.pathname === "/rest/api/3/issue/20004/transitions") {
      data = controls.stage === "open" && request.headers.authorization === "Bearer " + token
        ? example.observedTransitions.ordinaryAtOpen : example.observedTransitions.limitedAtSameState;
      if (controls.changeDuringTransition) controls.stage = "in_progress";
      if (controls.hugeTransitions) {
        const schema = Object.fromEntries(["type", "items", "custom", "system"].map((name) => [name, name.padEnd(200, "x")]));
        const fields = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [
          "customfield_" + (12000 + index), { name: "Controlled label".padEnd(200, "x"), schema, required: true },
        ]));
        data = { transitions: Array.from({ length: 25 }, (_, index) => ({
          id: String(index + 1), name: "Bounded transition", to: { id: "3", name: "Next state" }, fields,
        })) };
      }
    } else if (address.pathname === "/rest/api/3/issue/20004/remotelink") {
      data = [
        { id: 9, relationship: "supports", object: { url: "https://github.com/fixture/project/pull/7" } },
        { id: 10, object: { url: "javascript:fixture()" } },
      ];
    } else {
      status = 404;
      data = {};
    }
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
  });
  remote.listen(0, "127.0.0.1");
  await once(remote, "listening");

  t.after(async () => {
    hold?.gate.resolve();
    try { await Promise.all(hosts.map((close) => close())); }
    finally {
      remote.closeAllConnections();
      await new Promise((resolve) => remote.close(resolve));
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await Promise.all([
    writeFile(join(root, "settings.json"), JSON.stringify(defaultSettings())),
    writeFile(join(root, "authority.json"), JSON.stringify({
      schemaVersion: 1, database: join(root, "operations.sqlite"),
      grants: [{ principalId: "principal_fixture", tokenDigest: "b".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
    })),
  ]);
  async function start({ credential = token, tenant = site, principal = "Fixture principal A" } = {}) {
    const loopback = `http://127.0.0.1:${remote.address().port}`;
    const processHost = spawn(process.execPath, [fileURLToPath(new URL('../packages/shell/dist/cli.js', import.meta.url))], {
      cwd: root,
      env: {
        HOME: root, USERPROFILE: root, PRAXIS_CONFIG_FILE: join(root, "settings.json"),
        PRAXIS_MCP_CONFIG_FILE: join(root, "authority.json"),
        PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
        PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0",
        ...(intake && { PRAXIS_KANBAN_HERMES_HOME: root, PRAXIS_KANBAN_HERMES_BIN: process.env.PRAXIS_TEST_INTAKE_HERMES ?? process.execPath,
          PRAXIS_KANBAN_HERMES_RUNTIME_HOME: process.env.PRAXIS_TEST_INTAKE_RUNTIME_HOME,
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LOCALAPPDATA: root, APPDATA: root, TEMP: root, TMP: root }),
        PRAXIS_JIRA_TOKEN: credential, PRAXIS_JIRA_SITE: tenant, PRAXIS_JIRA_CLOUD_ID: cloudId,
        PRAXIS_JIRA_PRINCIPAL_LABEL: principal, PRAXIS_JIRA_API_ORIGIN: loopback,
        PRAXIS_GITHUB_TOKEN: "synthetic-github", PRAXIS_GITHUB_API_ORIGIN: loopback,
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = once(processHost, "exit");
    async function close() {
      if (!processHost.stdin.writableEnded) processHost.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    }
    hosts.push(close);
    const ready = await Promise.race([
      once(processHost.stdout, "data").then(([chunk]) => String(chunk)), exited.then(() => ""),
    ]);
    assert.match(ready, /^Praxis at http:\/\/127\.0\.0\.1:\d+\//);
    const base = new URL(ready.trim().slice("Praxis at ".length));
    async function request(path = "", body, options = {}) {
      const headers = { origin: options.origin ?? base.origin };
      if (options.authorized !== false) headers.authorization = "Bearer " + operator;
      if (body !== undefined) headers["content-type"] = "application/json";
      const reply = await fetch(new URL((options.base ?? "/api/provider-investigation/jira") + path, base), {
        method: options.method ?? (body === undefined ? "GET" : "POST"),
        headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8_000),
      });
      return { status: reply.status, data: reply.headers.get("content-type")?.includes("json") && await reply.json() };
    }
    async function workspace(name) {
      const created = await request("/create", { name, root: join(root, name), kind: "work", mode: "existing" }, { base: "/api/workspaces" });
      assert.equal(created.status, 200);
      return created.data.selected.id;
    }
    return { close, request, workspace };
  }
  function holdNext() {
    hold = { arrived: Promise.withResolvers(), gate: Promise.withResolvers() };
    const current = hold;
    t.after(current.gate.resolve);
    return { arrived: current.arrived.promise, release: current.gate.resolve };
  }
  return { start, operations, controls, holdNext, root };
}

test('approved provider imports preview, confirm, and reopen one held receipt each', {timeout: 60_000}, async t => {
  const { start, operations, root } = await fixture(t, true);
  const real = Boolean(process.env.PRAXIS_TEST_INTAKE_HERMES);
  if (real) {
    const runtimeHome = process.env.PRAXIS_TEST_INTAKE_RUNTIME_HOME;
    execFileSync(process.env.PRAXIS_TEST_INTAKE_HERMES, [...(runtimeHome ? ['-p','default'] : []),'kanban','--board','default','init'], { cwd: root,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HERMES_HOME:runtimeHome ?? root, HERMES_KANBAN_HOME:root,
        USERPROFILE:root, HOME:root, LOCALAPPDATA:root, APPDATA:root, TEMP:root, TMP:root, HERMES_DISABLE_LAZY_INSTALLS:'1' } });
  } else {
    const db = new DatabaseSync(join(root, 'kanban.db'));
    db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT,assignee TEXT,idempotency_key TEXT UNIQUE,body TEXT); CREATE TABLE task_runs(task_id TEXT)'); db.close();
    await writeFile(join(root, 'kanban'), `const db = new (require('node:sqlite').DatabaseSync)('kanban.db');
      const a = process.argv.slice(2); const key = a[6], title = a.at(-1), id = 't_'+require('node:crypto').randomBytes(4).toString('hex');
      require('node:assert/strict').deepEqual(a,['--board','default','create','--initial-status','blocked','--idempotency-key',key,'--project','','--body-file','-','--json','--',title]);
      db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?)').run(id,title,'blocked',null,key,require('node:fs').readFileSync(0,'utf8'));db.close();
      console.log(JSON.stringify({id,title,status:'blocked',assignee:null}));`);
  }
  let host = await start();
  const workspaceId = await host.workspace('Work');
  const kanban = { base: '/api/kanban' };
  const receipts = [];
  for (const resource of [ghIssue, issue]) {
    const github = resource === ghIssue;
    const origin = github ? { provider:'github',site:'github.com' } : { provider:'jira',site };
    const source = github ? {...origin, repository:resource.repository,issueNumber:resource.issueNumber} : {...origin, projectId,issueKey};
    const opts = {base: github ? '/api/provider-investigation' : '/api/provider-investigation/jira'};
    const target = {workspaceId,source};
    const preview = () => host.request('/import-preview',target,kanban);
    assert.equal((await preview()).status,403);
    const decision = await host.request('/decision',propose(workspaceId,[resource],'approve',origin),opts);
    assert.equal(decision.status,200);
    const observation = await host.request('/investigate',run(workspaceId,decision.data.consent.id,resource,github ? {operation:'read_issue'} : {}),opts);
    assert.equal(observation.status,200);
    const {status,data:p} = await preview(); assert.equal(status,200);
    assert.equal(p.issueId,github ? '501' : '20004');
    assert.equal(p.url,github ? 'https://github.com/fixture/project/issues/5' : 'https://fixture.atlassian.net/browse/FIX-4');
    if (github) { assert.deepEqual(p.explicit,['Must preserve spacing.']); assert.deepEqual(p.inferred,['Must review context.']); }
    else { assert.deepEqual(p.explicit,observation.data.issues[0].requirements.filter(c=>c.kind==='explicit').map(c=>c.text)); assert.ok(p.missing.length); }
    const input = {...target,requestId:`confirm-${origin.provider}`,title:p.title,requirements:p.explicit.join('\n'),revision:p.revision};
    assert.equal((await host.request('/intake',{...input,requirements:'Forged claim'},kanban)).status,403);
    const ledger = new DatabaseSync(join(root,'operations.sqlite'),{readOnly:true});
    try { assert.equal(ledger.prepare('SELECT count(*) AS n FROM ticket_intakes').get().n,receipts.length); } finally { ledger.close(); }
    const first = await host.request('/intake',input,kanban); assert.equal(first.status,200,JSON.stringify(first.data));
    assert.equal(first.data.status,'saved'); receipts.push(first.data.receiptId);
    await host.close(); host = await start();
    assert.deepEqual((await host.request('/intake',{...input,requestId:`again-${origin.provider}`},kanban)).data,first.data);
  }
  const board = new DatabaseSync(join(root,'kanban.db'),{readOnly:true});
  try {
    const rows = board.prepare('SELECT id,status,assignee,idempotency_key AS receipt FROM tasks ORDER BY rowid').all();
    assert.deepEqual(rows.map(r=>r.receipt),receipts); assert.ok(rows.every(r=>r.status==='blocked' && r.assignee===null));
    assert.equal(board.prepare('SELECT count(*) AS n FROM task_runs').get().n,0);
    t.diagnostic(`${real ? 'Installed Hermes' : 'Controlled native fixture'}: ${rows.map(r=>r.id+' '+r.status).join(', ')}; zero runs`);
  } finally { board.close(); }
  assert.ok(operations.every(([method])=>method==='GET'));
});

function propose(workspaceId, resources, decision = "approve", override = {}) {
  return { workspaceId, decision, resources, provider: "jira", site, contextId, ...override };
}

function run(workspaceId, consentId, resource = issue, override = {}) {
  return { workspaceId, consentId, resource, contextId,
    operation: { jira_issue: "read_jira_issue", jira_fields: "read_jira_fields", jira_transitions: "read_jira_transitions", jira_links: "read_jira_links" }[resource.kind],
    ...override };
}

test("Jira consent is independent of GitHub and blocks unapproved sites, operations and receipts", { timeout: 25_000 }, async (t) => {
  const { start, operations, controls } = await fixture(t);
  const host = await start();
  const initial = await host.request();
  assert.equal(initial.status, 200, "the host must serve Jira investigation");
  assert.equal(initial.data.connected, true);
  assert.equal(initial.data.site, site);
  assert.equal((await host.request("", undefined, { authorized: false })).status, 401);
  const workspaceId = await host.workspace("Work");
  const github = { base: "/api/provider-investigation" };
  const gh = await host.request("/decision", propose(workspaceId, [ghIssue], "approve", { provider: "github", site: "github.com" }), github);
  assert.equal(gh.status, 200);
  const ghId = gh.data.consent.id;
  assert.equal((await host.request("/investigate", run(workspaceId, absentConsent))).status, 403);
  assert.equal((await host.request("/decision", propose(workspaceId, [issue], "approve", { site: "another.atlassian.net" }))).status, 409);
  assert.equal((await host.request("/decision", propose(workspaceId, [issue], "approve", { contextId: "manager-claimed" }))).status, 409);
  assert.equal((await host.request("/decision", propose(workspaceId, [issue]), { origin: "https://elsewhere.invalid" })).status, 403);
  const declined = await host.request("/decision", propose(workspaceId, [issue], "decline"));
  assert.equal(declined.data.consent.status, "declined");
  assert.equal((await host.request("/investigate", run(workspaceId, declined.data.consent.id))).status, 403);
  const approval = await host.request("/decision", propose(workspaceId, [issue]));
  assert.equal(approval.status, 200);
  const { id } = approval.data.consent;
  assert.equal((await host.request("/investigate", run(workspaceId, id, transitions))).status, 403);
  assert.equal((await host.request("/investigate", run(workspaceId, id, issue, { operation: "transition_issue" }))).status, 400);
  assert.equal((await host.request("/investigate", run(workspaceId, id, issue), { method: "DELETE" })).status, 405);
  assert.equal((await host.request("/investigate", run(workspaceId, id, { ...issue, issueKey: "OTHER-4" }))).status, 403);
  assert.equal((await host.request("/investigate", run(workspaceId, id, { ...issue, projectId: "10999" }))).status, 403);
  assert.equal((await host.request("/investigate", run(workspaceId, id, issue, { contextId: "different-model" }))).status, 409);
  assert.equal((await host.request("", undefined, github)).data.consent.id, ghId);
  assert.deepEqual(operations, []);
  controls.project = "10999";
  assert.equal((await host.request("/investigate", run(workspaceId, id))).status, 409);
  assert.deepEqual((await host.request()).data.issues, []);
  controls.project = projectId;
  controls.key = "FIX-99";
  assert.equal((await host.request("/investigate", run(workspaceId, id))).status, 409);
  assert.deepEqual(operations, [
    ["GET", "/rest/api/3/serverInfo", null], ["GET", "/rest/api/3/issue/FIX-4", "names,schema"],
    ["GET", "/rest/api/3/serverInfo", null], ["GET", "/rest/api/3/issue/FIX-4", "names,schema"],
  ]);
});

test("Jira records preserve field IDs, rich evidence, uncertainty and schema changes across restart", { timeout: 25_000 }, async (t) => {
  const { start, operations, controls } = await fixture(t);
  const first = await start();
  const workspaceId = await first.workspace("Work");
  const approval = await first.request("/decision", propose(workspaceId, [issue, fields, transitions, links]));
  assert.equal(approval.status, 200);
  const { id } = approval.data.consent;
  controls.conflict = true;
  const observed = await first.request("/investigate", run(workspaceId, id));
  assert.equal(observed.status, 200);
  const snapshot = observed.data.issues[0];
  assert.equal(snapshot.project.id, projectId);
  assert.equal(snapshot.issueType.id, "10131");
  assert.equal(snapshot.url, "https://fixture.atlassian.net/browse/FIX-4");
  const values = Object.fromEntries(snapshot.fields.map((field) => [field.id, field]));
  assert.deepEqual(values.customfield_11008.value, example.original.fields.customfield_11008);
  assert.equal(values.customfield_11009.value, 0);
  assert.equal(values.customfield_11010.value, false);
  assert.ok(snapshot.requirements.some(({ fieldId, kind, text }) => fieldId === "customfield_11008" && kind === "explicit" && /existing checkout HEAD/.test(text)));
  assert.ok(snapshot.questions.some(({ fields: ids, kind }) => ids.includes("customfield_11009") && kind === "ambiguous_field"));
  assert.ok(snapshot.questions.some(({ fields: ids, kind }) => ids.includes("customfield_11008") && ids.includes("customfield_11011") && kind === "conflict"));
  const denied = await first.request("/investigate", run(workspaceId, id, fields));
  assert.equal(denied.status, 200);
  assert.equal(denied.data.metadata[0].availability, "permission_denied");
  assert.equal(denied.data.metadata[0].administrativeContext, "unknown");
  const workflow = { base: "/api/manager/workflow" };
  const currentExample = async () => (await first.request("", { kind: "list", workspaceId }, workflow)).data.examples[0];
  const deniedExample = await currentExample();
  assert.deepEqual(deniedExample.source, { provider: "jira", site, projectId, issueKey });
  assert.ok(deniedExample.concerns.some(({ kind }) => kind === "schema_unavailable"));
  controls.metadata = 200;
  const available = await first.request("/investigate", run(workspaceId, id, fields));
  assert.equal(available.data.metadata[0].fields[0].id, "customfield_11008");
  const scopedExample = await currentExample();
  assert.ok(scopedExample.concerns.some(({ kind }) => kind === "conflict"));
  assert.ok(scopedExample.concerns.every(({ kind }) => kind !== "schema_unavailable"));
  const detail = await first.request("", { kind: "inspect_example", workspaceId, evidenceDigest: scopedExample.evidenceDigest }, workflow);
  assert.ok(detail.data.inspected.claims.some(({ classification, selector }) => classification === "explicit" && selector === "customfield_11008"));
  const paths = await first.request("/investigate", run(workspaceId, id, links));
  assert.deepEqual(paths.data.links[0].links.map(({ url }) => url), ["https://github.com/fixture/project/pull/7"]);
  const open = await first.request("/investigate", run(workspaceId, id, transitions));
  assert.equal(open.data.transitions[0].status.id, "1");
  assert.equal(open.data.transitions[0].principal, "Fixture principal A");
  assert.deepEqual(open.data.transitions[0].transitions.map(({ id: observedId }) => observedId), ["21"]);
  controls.stage = "in_progress";
  assert.equal((await first.request("/investigate", run(workspaceId, id, transitions))).status, 200);
  controls.changed = true;
  const changed = await first.request("/investigate", run(workspaceId, id));
  assert.equal(changed.data.issues[0].fields.find(({ id: fieldId }) => fieldId === "customfield_11008").value, 12);
  assert.ok(changed.data.schemaChanges.some(({ fieldId, before, after }) => fieldId === "customfield_11008" && before.type === "string" && after.type === "number"));
  assert.ok(changed.data.issues[0].requirements.every(({ fieldId }) => fieldId !== "customfield_11008"));
  const changedExample = await currentExample();
  assert.notEqual(changedExample.evidenceDigest, scopedExample.evidenceDigest);
  assert.ok(changedExample.concerns.some(({ kind }) => kind === "schema_changed"));
  assert.equal((await first.request("", { kind: "inspect_example", workspaceId, evidenceDigest: scopedExample.evidenceDigest }, workflow)).status, 409);
  await first.close();
  const limited = await start({ credential: "synthetic-jira-principal-b", principal: "Fixture principal B" });
  assert.deepEqual((await limited.request()).data.issues, []);
  assert.equal((await limited.request("/investigate", run(workspaceId, id))).status, 409);
  const changedSite = await start({ tenant: "other.atlassian.net" });
  assert.equal((await changedSite.request()).data.consent, null);
  const original = await start();
  assert.ok((await original.request()).data.schemaChanges.length);
  assert.equal((await original.request("/revoke", { workspaceId, consentId: id })).data.consent.status, "revoked");
  assert.deepEqual((await original.request()).data.issues, []);
  assert.ok(operations.some(([method, path, expand]) => method === "GET" && path.endsWith("/transitions") && expand === "transitions.fields"));
  assert.ok(operations.every(([method]) => method === "GET"));
});

test("Jira revocation while a connector operation is held discards the late evidence", { timeout: 25_000 }, async (t) => {
  const { start, holdNext, operations } = await fixture(t);
  const first = await start();
  const workspaceId = await first.workspace("Work");
  const approval = await first.request("/decision", propose(workspaceId, [issue]));
  assert.equal(approval.status, 200);
  const { id } = approval.data.consent;
  const second = await start();
  const pendingRead = holdNext();
  const result = first.request("/investigate", run(workspaceId, id));
  try {
    assert.equal(await Promise.race([pendingRead.arrived.then(() => "provider"), result.then(() => "host")]), "provider");
    assert.equal((await second.request("/revoke", { workspaceId, consentId: id })).status, 200);
  } finally { pendingRead.release(); }
  assert.equal((await result).status, 409);
  assert.equal((await first.request()).data.consent.status, "revoked");
  assert.deepEqual((await first.request()).data.issues, []);
  assert.equal(operations.length, 2);
});

test("transition receipts are tied to the approved principal and stable issue state", { timeout: 25_000 }, async (t) => {
  const { start, controls, operations } = await fixture(t);
  const first = await start();
  const workspaceId = await first.workspace("Work");
  const { id } = (await first.request("/decision", propose(workspaceId, [issue, transitions]))).data.consent;
  controls.changeDuringTransition = true;
  const unstable = await first.request("/investigate", run(workspaceId, id, transitions));
  assert.equal(unstable.status, 409);
  assert.deepEqual((await first.request()).data.transitions, []);
  assert.deepEqual(operations.map(([, path]) => path), [
    "/rest/api/3/serverInfo", "/rest/api/3/issue/FIX-4", "/rest/api/3/issue/20004/transitions", "/rest/api/3/issue/FIX-4",
  ]);
  controls.changeDuringTransition = false;
  controls.stage = "open";
  const original = await first.request("/investigate", run(workspaceId, id, transitions));
  assert.equal(original.data.transitions[0].status.id, "1");
  assert.equal(original.data.transitions[0].transitions.length, 1);
  const limited = await start({ credential: "synthetic-jira-principal-b", principal: "Fixture principal B" });
  assert.equal((await limited.request("/investigate", run(workspaceId, id, transitions))).status, 409);
  const replacement = (await limited.request("/decision", propose(workspaceId, [issue, transitions]))).data.consent;
  const sameState = await limited.request("/investigate", run(workspaceId, replacement.id, transitions));
  assert.equal(sameState.data.transitions[0].status.id, "1");
  assert.equal(sameState.data.transitions[0].principal, "Fixture principal B");
  assert.deepEqual(sameState.data.transitions[0].transitions, []);
  assert.deepEqual((await first.request()).data.transitions, []);
});

test("overlarge Jira evidence leaves the existing profile readable and revocable", { timeout: 25_000 }, async (t) => {
  const { start, controls } = await fixture(t);
  const host = await start();
  const workspaceId = await host.workspace("Work");
  const { id } = (await host.request("/decision", propose(workspaceId, [issue, transitions]))).data.consent;
  controls.hugeTransitions = true;
  for (const state of ["101", "102"]) {
    controls.statusId = state;
    assert.equal((await host.request("/investigate", run(workspaceId, id, transitions))).status, 200);
  }
  controls.statusId = "103";
  const oversized = await host.request("/investigate", run(workspaceId, id, transitions));
  assert.equal(oversized.status, 503);
  assert.equal(oversized.data.code, "evidence_limit");
  assert.deepEqual((await host.request()).data.transitions.map(({ status }) => status.id), ["101", "102"]);
  assert.equal((await host.request("/revoke", { workspaceId, consentId: id })).data.consent.status, "revoked");
});

test("the opaque Jira Cloud ID cannot be used under a different site label", { timeout: 25_000 }, async (t) => {
  const { start, controls, operations } = await fixture(t);
  const host = await start();
  const workspaceId = await host.workspace("Work");
  const { id } = (await host.request("/decision", propose(workspaceId, [issue]))).data.consent;
  controls.reportedSite = "different.atlassian.net";
  const rejected = await host.request("/investigate", run(workspaceId, id));
  assert.equal(rejected.status, 409);
  assert.equal(rejected.data.code, "site_unverified");
  assert.deepEqual(operations, [["GET", "/rest/api/3/serverInfo", null]]);
  assert.deepEqual((await host.request()).data.issues, []);
});
