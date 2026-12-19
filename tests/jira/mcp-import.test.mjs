import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";
import { TicketIntake } from "@praxis/kanban";
import { investigationContext } from "@praxis/contracts";
import { providerInvestigationRoutesFromEnv } from "../../packages/shell/dist/provider-investigation/index.js";
import { verifyJiraMcpIntake } from "../../packages/shell/dist/jira/mcp-import.js";

const site = "fixture.atlassian.net";
const cloudId = "00000000-0000-4000-8000-000000000109";
const operator = "controlled-atlassian-mcp-import-operator";
const workspaceId = "workspace_pax109_fixture";
const contextId = "on-device-workflow-v1";
const resource = { kind: "jira_issue", projectId: "10120", issueKey: "FIX-4" };

test("an Atlassian sign-in only reads and publishes the approved exact issue", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "praxis-jira-mcp-import-"));
  const workspace = { name: "Fixture", root: join(root, "workspace"), kind: "work", mode: "existing" };
  await mkdir(workspace.root);
  const database = join(root, "operations.sqlite");
  const authority = join(root, "authority.json");
  await writeFile(authority, JSON.stringify({ schemaVersion: 1, database, grants: [{
    principalId: "principal_jira_fixture", tokenDigest: "a".repeat(64), taskIds: [], sessions: [], actionKinds: [],
  }] }));
  const env = process.env;
  const keys = ["PRAXIS_MCP_CONFIG_FILE", "PRAXIS_OPERATOR_TOKEN_DIGEST", "PRAXIS_JIRA_SITE", "PRAXIS_JIRA_TOKEN"];
  const previous = Object.fromEntries(keys.map(key => [key, env[key]]));
  env.PRAXIS_MCP_CONFIG_FILE = authority;
  env.PRAXIS_OPERATOR_TOKEN_DIGEST = createHash("sha256").update(operator).digest("hex");
  delete env.PRAXIS_JIRA_SITE;
  delete env.PRAXIS_JIRA_TOKEN;
  const store = new OperationalStore(database);
  store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, schemaVersion: 1, id: workspaceId,
    onboarding: { discovery: "ready", managerInit: "waiting" } });
  let accountId = "fixture-account-a";
  let nextAccount;
  let verifyUnavailable = false;
  let rejectOpen = false;
  let unexpectedIssue;
  let heading = true;
  const calls = [];
  const connection = async () => ({ site, cloudId, async open() {
    if (rejectOpen) { rejectOpen = false; throw new Error("Unavailable app-server fixture"); }
    return { close() {}, async call(tool, args) {
      calls.push({ tool, args });
      if (tool === "getAccessibleAtlassianResources") return { resources: [{ cloudId, url: `https://${site}`, products: ["jira"] }] };
      if (tool === "atlassianUserInfo") return { accountId };
      assert.equal(tool, "getJiraIssue");
      assert.equal(args.cloudId, cloudId);
      if (nextAccount) { accountId = nextAccount; nextAccount = undefined; }
      if (verifyUnavailable) { verifyUnavailable = false; rejectOpen = true; }
      return { issues: { nodes: [{ id: unexpectedIssue ?? "20004", key: "FIX-4", webUrl: `https://${site}/browse/FIX-4`,
        fields: { project: { id: "10120", name: "Fixture", key: "FIX" }, issuetype: { id: "10131", name: "Task" },
          status: { id: "1", name: "Open" }, summary: "An exact paid-free fixture",
          description: heading ? "## Acceptance criteria\n- Preserve the exact source.\n## Notes\nNo write." : "A description without criteria.",
          customFields: { "Requirements map": { id: "customfield_11007", value: { enabled: true } } } }, schema: {} }] } };
    } };
  } });
  const routes = providerInvestigationRoutesFromEnv(connection);
  const server = createServer(async (request, response) => {
    if (!await routes.serve(request, response)) response.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    routes.close();
    store.close();
    for (const key of keys) { if (previous[key] === undefined) delete env[key]; else env[key] = previous[key]; }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const get = async (endpoint = "", body) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(origin + "/api/provider-investigation/jira" + endpoint + "?connection=atlassian_mcp", {
      method: body === undefined ? "GET" : "POST", headers: { origin, authorization: "Bearer " + operator,
        ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8_000),
    });
    return { status: response.status, data: await response.json() };
  };
  const displayed = await get();
  assert.equal(displayed.status, 200);
  assert.equal(displayed.data.connected, true);
  assert.equal(displayed.data.connection, "atlassian_mcp");
  assert.ok(displayed.data.connectionRevision);
  const approve = await get("/decision", { workspaceId, provider: "jira", site, contextId, decision: "approve",
    connectionRevision: displayed.data.connectionRevision, resources: [resource] });
  assert.equal(approve.status, 200);
  const run = { workspaceId, consentId: approve.data.consent.id, contextId, operation: "read_jira_issue", resource };
  const issueReads = () => calls.filter(({ tool }) => tool === "getJiraIssue");
  assert.equal((await get("/investigate", { ...run, resource: { ...resource, issueKey: "FIX-5" } })).status, 403);
  assert.equal(issueReads().length, 0);
  nextAccount = "fixture-account-b";
  assert.equal((await get("/investigate", run)).status, 409);
  assert.equal((await get()).data.issues.length, 0);
  accountId = "fixture-account-a";
  verifyUnavailable = true;
  const unavailable = await get("/investigate", run);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.data.code, "provider_unavailable");
  assert.equal((await get()).data.issues.length, 0);
  const observed = await get("/investigate", run);
  assert.equal(observed.status, 200);
  assert.deepEqual(observed.data.issues[0].requirements.map(({ text }) => text), ["Preserve the exact source."]);
  assert.equal(observed.data.issues[0].questions[0].kind, "ambiguous_field");
  const source = { provider: "jira", site, connection: "atlassian_mcp", projectId: resource.projectId, issueKey: resource.issueKey };
  const target = { workspaceId, source };
  const cards = new Map();
  let created = 0;
  const native = {
    intakeBoard: "fixture-board",
    async createHeld(receipt, title, body) {
      assert.equal(cards.has(receipt), false);
      const card = { nativeId: "t_01020304", task: { id: "task_01020304" }, started: false, status: "blocked", assignee: null, title, body };
      cards.set(receipt, card);
      created++;
      return card.nativeId;
    },
    readIntake(receipt) { return cards.get(receipt); },
  };
  const intakeFor = state => new TicketIntake(state.ticketIntake, native, (target, confirm) => verifyJiraMcpIntake(connection, state, target, confirm));
  const intake = intakeFor(store);
  heading = false;
  assert.equal((await get("/investigate", run)).status, 200);
  const ambiguous = await intake.preview(target);
  assert.deepEqual(ambiguous.explicit, []);
  assert.ok(ambiguous.missing.some(text => text.includes("customfield_11007")));
  assert.match(ambiguous.nextAction, /Acceptance Criteria heading.*read.*preview/i);
  const unapproved = { ...target, title: ambiguous.title, requirements: "Copied from an ambiguous field.",
    revision: ambiguous.revision, requestId: "unapproved-requirements" };
  await assert.rejects(intake.submit(unapproved), { code: "unauthorized", message: /Acceptance Criteria heading/i });
  heading = true;
  assert.equal((await get("/investigate", run)).status, 200);
  await assert.rejects(intake.submit(unapproved), { code: "unauthorized" });
  assert.equal(created, 0);
  const preview = await intake.preview(target);
  assert.deepEqual(preview.explicit, ["Preserve the exact source."]);
  assert.ok(preview.missing.some(text => text.includes("customfield_11007")));
  const input = { ...target, title: preview.title, requirements: preview.explicit.join("\n"), revision: preview.revision, requestId: "confirmed-import" };
  await assert.rejects(intake.submit({ ...input, requirements: "Another requirement" }),
    { code: "unauthorized", message: /match.*preview/i });
  assert.equal(created, 0);
  unexpectedIssue = "20005";
  assert.equal((await get("/investigate", run)).status, 409);
  await assert.rejects(intake.submit(input), { code: "unauthorized" });
  assert.equal(created, 0);
  unexpectedIssue = undefined;
  const saved = await intake.submit(input);
  assert.equal(saved.status, "saved");
  assert.match(cards.get(saved.receiptId).body, /Preserve the exact source\./u);
  assert.equal(cards.get(saved.receiptId).started, false);
  assert.equal(cards.get(saved.receiptId).assignee, null);
  const reopened = new OperationalStore(database);
  try {
    assert.deepEqual(await intakeFor(reopened).submit({ ...input, requestId: "retry-after-restart" }), saved);
  } finally { reopened.close(); }
  assert.equal(created, 1);
  const legacySource = { provider: "jira", site };
  store.providerInvestigations.decide({ ...legacySource, workspaceId, decision: "approve", contextId, resources: [resource] }, investigationContext, "fixture-bearer-approval");
  assert.equal(store.providerInvestigations.snapshot(source).state.consent.id, run.consentId);
  assert.equal(store.providerInvestigations.snapshot(legacySource).state.sourceKey, "fixture-bearer-approval");
  await rename(workspace.root, join(root, "retired-workspace"));
  await mkdir(workspace.root);
  assert.equal(await intake.preview(target), undefined);
  await assert.rejects(intake.submit(input), { code: "unauthorized" });
  assert.equal((await get("/revoke", { workspaceId, consentId: run.consentId })).status, 200);
  assert.equal((await get("/investigate", run)).status, 403);
  assert.equal(store.providerInvestigations.snapshot(legacySource).state.consent.status, "approved");
  assert.ok(issueReads().every(({ args }) => ["FIX-4", "20004"].includes(args.issueIdOrKey)));
});
