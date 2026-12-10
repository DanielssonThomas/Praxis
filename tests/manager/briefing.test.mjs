import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startShell, stopProcess } from "../runtime/hermes/fixture.mjs";
import { ManagerBriefing, projectManagerBriefing } from "../../packages/shell/dist/manager/briefing.js";
import { ManagerConversation } from "../../packages/shell/dist/manager/conversation.js";

const profile = "praxis-manager";
const workspaceId = "workspace_12345678-2222-4333-8444-555555555555";
const otherWorkspace = "workspace_22345678-2222-4333-8444-555555555555";

function acknowledge(conversation, scope, turnId, at, creditedScope = scope) {
  const sessionId = conversation.current().id;
  assert.equal(conversation.beginTurn(sessionId, turnId, "A disposable prompt", scope).kind, "ready");
  const assignment = { schemaVersion: 1, taskId: "task_foreground_manager", sessionId, runId: "run_" + turnId };
  conversation.recordRun(turnId, assignment, creditedScope, at);
  conversation.settleRun(assignment);
  return assignment;
}

test("briefing selects one exact active Daily plan preview after local day change or inactivity", () => {
  const then = Date.parse("2026-12-05T21:50:00Z");
  const now = Date.parse("2026-12-05T22:01:00Z");
  const policy = { version: 1, workspaceId, zone: "Europe/Mariehamn", afterDayChange: true, inactivityMinutes: 60 };
  const scope = { workspaceId, anchor: "a".repeat(64), repositoryCount: 2, initialization: "ready", verify: async () => {} };
  const option = (workspaceId, ticketId) => ({
    workspaceId, objective: "Verify the imported workspace",
    planned: { previewId: ticketId + "-preview", hold: { ticketId } },
  });
  const preview = { enabled: true, window: { workspaceId, opensAt: "2026-12-05T22:00:00Z", closesAt: "2026-12-05T22:30:00Z" },
    opportunities: [option(otherWorkspace, "unrelated"), option(workspaceId, "exact"), option(workspaceId, "later")] };
  const offered = projectManagerBriefing(policy, profile, scope, then, now, preview);
  assert.equal(offered.reason, "new_day");
  assert.equal(offered.day, "2026-12-06");
  assert.deepEqual(offered.handover, { workspaceId, repositoryCount: 2, initialization: "ready" });
  assert.equal(offered.proposal.ticketId, "exact");
  assert.equal(offered.proposal.previewId, "exact-preview");
  assert.equal(offered.proposal.expiresAt, preview.window.closesAt);
  assert.notEqual(projectManagerBriefing(policy, profile, { ...scope, anchor: "b".repeat(64) }, then, now, preview)
    .proposal.proposalId, offered.proposal.proposalId);
  assert.equal(projectManagerBriefing({ ...policy, zone: "UTC" }, profile, scope, then, now, preview).availability, "current");
  assert.equal(projectManagerBriefing(policy, profile, scope, then, Date.parse(preview.window.closesAt), preview).proposal, null);
  const idle = projectManagerBriefing({ ...policy, afterDayChange: false }, profile, scope, then - 120 * 60_000, now, preview);
  assert.equal(idle.reason, "inactivity");
  assert.equal(idle.proposal.ticketId, "exact");
  assert.equal(projectManagerBriefing(policy, profile, scope, now + 1, now, preview).availability, "current");
});

test("the authenticated Manager briefing is read-only and optional", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-manager-briefing-")));
  const token = "disposable-manager-briefing-operator";
  let nativeTurn;
  const nativeKeys = [];
  const gateway = createServer(async (request, response) => {
    const path = request.url.replace("/p/praxis-manager", "");
    const send = (status, data) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (path === "/v1/capabilities") return send(200, {
      platform: "hermes-agent", auth: { type: "bearer", required: true },
      features: { run_submission: true, run_status: true, runs_idempotency: { supported: true, durable: true, retention_seconds: 86400 } },
    });
    if (path === "/v1/runs" && request.method === "POST") {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      nativeKeys.push(request.headers["idempotency-key"]);
      const { session_id: sessionId } = JSON.parse(Buffer.concat(body));
      nativeTurn ??= { run_id: "run_briefing_native", session_id: sessionId, status: "completed", output: "Acknowledged." };
      return send(202, nativeKeys.length === 1 ? {} : { run_id: nativeTurn.run_id });
    }
    if (path === "/v1/runs/" + nativeTurn?.run_id) return send(200, nativeTurn);
    return send(404, {});
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  let host;
  t.after(async () => {
    await stopProcess(host?.processHandle);
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const authority = join(root, "authority.json");
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1, database: join(root, "operations.sqlite"),
    grants: [{ principalId: "principal_briefing_fixture", tokenDigest: "a".repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
  }));
  const open = async () => startShell(root, {
    PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(token).digest("hex"),
    PRAXIS_HERMES_ORIGIN: "http://127.0.0.1:" + gateway.address().port + "/p/praxis-manager",
    PRAXIS_HERMES_API_KEY: "disposable-native-key",
  });
  host = await open();

  const request = (method, credential = token) => fetch(new URL("/api/manager/briefing", host.origin), {
    method, headers: { Authorization: "Bearer " + credential, Origin: new URL(host.origin).origin },
  });
  const response = await request("GET");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { availability: "unconfigured" });
  assert.equal((await request("GET", "wrong-operator")).status, 401);
  assert.equal((await request("POST")).status, 405);
  const confirm = (proposal, credential = token) => fetch(new URL("/api/manager/briefing/confirm", host.origin), {
    method: "POST", headers: { Authorization: "Bearer " + credential, Origin: new URL(host.origin).origin,
      "Content-Type": "application/json" }, body: JSON.stringify(proposal),
  });
  const forged = { decision: "yes", proposalId: "a".repeat(64), previewId: "b".repeat(64), generation: "c".repeat(64) };
  assert.equal((await confirm(forged)).status, 409, "An operator can confirm only a current exact proposal");
  assert.equal((await confirm(forged, "wrong-operator")).status, 401);

  const workspaceRequest = (operation, value) => fetch(new URL("/api/workspaces" + operation, host.origin), {
    method: "POST", headers: { Authorization: "Bearer " + token, Origin: new URL(host.origin).origin,
      "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  const workspace = join(root, "registered");
  const created = await workspaceRequest("/create", { root: workspace, name: "Briefing", kind: "personal", mode: "new" });
  assert.equal(created.status, 200);
  const { selected } = await created.json();
  assert.equal((await workspaceRequest("/onboarding", { id: selected.id, decision: "defer" })).status, 200);
  await writeFile(join(root, "manager-briefing.json"), JSON.stringify(
    { version: 1, workspaceId: selected.id, zone: "Europe/Mariehamn", afterDayChange: false, inactivityMinutes: 20 }));
  const identity = await lstat(workspace, { bigint: true });
  const anchor = createHash("sha256").update([selected.id, identity.dev, identity.ino, identity.birthtimeNs].join("/")).digest("hex");
  const scope = { workspaceId: selected.id, anchor };
  const ledger = join(root, "settings.json.manager.sqlite");
  const conversation = new ManagerConversation(ledger, profile);
  const lastActivity = Date.now() - 3_600_000;
  const assignment = acknowledge(conversation, scope, "original", lastActivity);
  const reopened = new ManagerConversation(ledger, profile);
  reopened.recordRun("original", assignment, scope, Date.now());
  assert.equal(reopened.briefingActivity(scope), lastActivity, "Native receipt replay does not refresh activity");
  acknowledge(reopened, scope, "crossed", Date.now(), { ...scope, workspaceId: otherWorkspace });
  assert.equal(reopened.briefingActivity(scope), lastActivity, "A turn acknowledged after workspace change does not refresh activity");
  assert.equal(reopened.briefingActivity({ ...scope, workspaceId: otherWorkspace }), undefined);
  assert.equal(new ManagerConversation(ledger, "separate-profile").briefingActivity(scope), undefined);

  await stopProcess(host.processHandle);
  host = await open();
  const observed = await (await request("GET")).json();
  assert.equal(observed.reason, "inactivity");
  assert.deepEqual(observed.handover, { workspaceId: selected.id, repositoryCount: 0, initialization: "waiting" });
  assert.equal(observed.proposal, null, "A read without Daily plan authority creates no ticket proposal");

  await rename(workspace, join(root, "original"));
  for (const name of ["worktrees", "cache", "knowledge", "state", "artifacts"]) {
    await mkdir(join(workspace, "praxis", name), { recursive: true });
  }
  assert.deepEqual(await (await request("GET")).json(), { availability: "current" },
    "A different physical root does not inherit the previous Manager activity");
  await rename(workspace, join(root, "replacement"));
  await rename(join(root, "original"), workspace);
  assert.equal((await (await request("GET")).json()).reason, "inactivity");

  const priorSession = reopened.current().id;
  const reset = await fetch(new URL("/api/manager/reset", host.origin), {
    method: "POST", headers: { Authorization: "Bearer " + token, Origin: new URL(host.origin).origin },
  });
  assert.equal(reset.status, 204);
  assert.notEqual(reopened.current().id, priorSession);
  assert.equal((await (await request("GET")).json()).reason, "inactivity", "Reset preserves the workspace activity clock");

  const submit = () => fetch(new URL("/api/manager/turn", host.origin), {
    method: "POST", headers: { Authorization: "Bearer " + token, Origin: new URL(host.origin).origin,
      "Content-Type": "application/json" }, body: JSON.stringify({ turnId: "native-ack", prompt: "Check current status." }),
  });
  assert.equal((await submit()).status, 503, "Uncertain acceptance has no confirmed activity");
  assert.equal(reopened.briefingActivity(scope), lastActivity);
  await stopProcess(host.processHandle);
  host = await open();
  const recovered = await submit();
  assert.equal(recovered.status, 200);
  assert.match(await recovered.text(), /Acknowledged/);
  assert.equal(nativeKeys.length, 2);
  assert.match(nativeKeys[0], /^praxis-turn-[a-f0-9]{64}$/);
  assert.equal(nativeKeys[0], nativeKeys[1], "Recovered activity comes from the same native turn");
  assert.ok(reopened.briefingActivity(scope) > lastActivity);
  assert.deepEqual(await (await request("GET")).json(), { availability: "current" });
});

test("a workspace change during Daily preview refuses the briefing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "praxis-manager-briefing-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "manager-briefing.json"), JSON.stringify(
    { version: 1, workspaceId, zone: "Europe/Mariehamn", afterDayChange: false, inactivityMinutes: 20 }));
  let selected = workspaceId;
  const scope = { workspaceId, anchor: "a".repeat(64), repositoryCount: 2, initialization: "ready",
    verify() {
      if (selected !== workspaceId) throw new Error("Selection changed.");
    },
  };
  const conversation = new ManagerConversation(join(root, "manager.sqlite"), profile);
  acknowledge(conversation, scope, "old", Date.now() - 3_600_000);
  const briefing = new ManagerBriefing(join(root, "settings.json"), {
    scope: async () => scope,
    preview: async () => { selected = otherWorkspace; },
  });
  await assert.rejects(briefing.read(profile, conversation), /Selection changed/);
});
