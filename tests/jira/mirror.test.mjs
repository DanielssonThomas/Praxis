import test from "node:test";
import assert from "node:assert/strict";
import { direction, destination } from "../../scripts/desktop/jira-mirror.mjs";
test("sync preserves concurrent changes and routes new Hermes cards", () => {
  assert.equal(direction("old", "old", "new"), "local");
  assert.equal(direction("old", "new", "old"), "jira");
  assert.equal(direction("old", "one", "two"), "conflict");
  assert.equal(direction("old", "new", "new"), "same");
  assert.deepEqual(destination("AXIOM: Research", ["PAX", "AXIOM"], "PAX"), {
    project: "AXIOM",
    title: "Research",
  });
  assert.deepEqual(destination("Investigate", ["PAX", "AXIOM"], "PAX"), {
    project: "PAX",
    title: "Investigate",
  });
});
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncJira } from "../../scripts/desktop/jira-mirror.mjs";

test("two-way mirror imports once, exports new tasks to their projects, and preserves conflicts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "praxis-mirror-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cloudId = "demo",
    site = "test.atlassian.net";
  const config = {
    enabled: true,
    site,
    cloudId,
    boards: { PAX: 2, AXIOM: 3 },
    defaultProject: "PAX",
  };
  await writeFile(join(root, "jira-mirror.json"), JSON.stringify(config));
  const before = { ...process.env };
  for (const key of ["PRAXIS_KANBAN_HERMES_HOME", "PRAXIS_KANBAN_HERMES_BIN"])
    process.env[key] = root;
  t.after(() => {
    for (const key of [
      "PRAXIS_KANBAN_HERMES_HOME",
      "PRAXIS_KANBAN_HERMES_BIN",
      "PRAXIS_JIRA_MIRROR_STATUS",
      "PRAXIS_JIRA_MIRROR_ENABLED",
    ]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  const issue = (id, key, title, body = "") => ({
    id,
    key,
    fields: {
      summary: title,
      description: body,
      status: { name: "To Do" },
      labels: [],
    },
  });
  const issues = [issue("1", "PAX-7", "Existing", "Initial")];
  const cards = [
    { id: "t_1", title: "New work", body: "Plan", status: "ready" },
    { id: "t_2", title: "AXIOM: Policy", body: "", status: "ready" },
  ];
  const jira = async () => ({
    close() {},
    async call(tool, a) {
      if (tool === "getAccessibleAtlassianResources")
        return { resources: [{ cloudId, url: "https://" + site }] };
      if (tool === "executeRead")
        return {
          isLast: true,
          issues: issues.filter((i) =>
            i.key.startsWith(a.inputs.boardId === 2 ? "PAX-" : "AXIOM-"),
          ),
        };
      if (tool === "getJiraIssue")
        return {
          issues: { nodes: issues.filter((i) => i.key === a.issueIdOrKey) },
        };
      if (tool === "createJiraIssue") {
        const id = String(issues.length + 1),
          i = issue(id, a.projectKey + "-" + id, a.summary, a.description);
        i.fields.labels = a.labels;
        issues.push(i);
        return { issue: { id, key: i.key } };
      }
      if (tool === "editJiraIssue") {
        Object.assign(
          issues.find((i) => i.key === a.issueIdOrKey).fields,
          a.fields,
        );
        return {};
      }
      throw Error(tool);
    },
  });
  const hermes = async (args, body) => {
    if (args[0] === "list") return JSON.stringify(cards);
    if (args[0] === "create") {
      const row = {
        id: "t_" + (cards.length + 1),
        title: args.at(-1),
        body,
        status: "ready",
      };
      cards.push(row);
      return JSON.stringify(row);
    }
    const row = cards.find((c) => c.id === args[1]);
    assert.ok(row);
    if (args[0] === "edit") {
      row[args[2].slice(2)] = args[3];
      return "";
    }
    if (args[0] === "complete") {
      row.status = "done";
      return "";
    }
    if (args[0] === "show") return JSON.stringify({ task: row });
    throw Error(args[0]);
  };
  const run = () => syncJira(root, { jira, hermes });
  await run();
  await run();
  assert.equal(cards.length, 3);
  assert.equal(issues.length, 3);
  assert.deepEqual(
    issues.map((i) => i.key),
    ["PAX-7", "PAX-2", "AXIOM-3"],
  );
  issues[0].fields.summary = "Renamed remotely";
  issues[0].fields.status.name = "Done";
  cards[1].body = "Changed locally";
  assert.deepEqual((await run()).notices, []);
  assert.equal(cards[2].title, "[PAX-7] Renamed remotely");
  assert.equal(cards[2].status, "done");
  assert.equal(issues[2].fields.description, "Changed locally");
  cards[2].body = "Local conflict";
  issues[0].fields.description = "Remote conflict";
  assert.deepEqual((await run()).notices, ["PAX-7 concurrent body edits"]);
  assert.equal(cards[2].body, "Local conflict");
  assert.equal(issues[0].fields.description, "Remote conflict");
});

for (const predecessorStatus of ["done", "archived", "blocked"]) test(`prepared status sync reconciles ${predecessorStatus} replacement`, async (t) => {
  const failedPredecessor = predecessorStatus === "blocked";
  const root = await mkdtemp(join(tmpdir(), "praxis-prepared-status-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cloudId = "demo", site = "test.atlassian.net";
  const taskId = "t_12345678", worktreeId = "worker_" + "a".repeat(64);
  const checkout = join(root, "worker");
  await writeFile(join(root, "jira-mirror.json"), JSON.stringify({
    enabled: false, site, cloudId, boards: { PAX: 2 }, defaultProject: "PAX",
  }));
  const preparedPath = join(root, "jira-prepared-status.json");
  const prepared = { enabled: true, site, cloudId, links: [
    { issueId: "10025", project: "PAX", taskId, worktreeId, checkout, assignee: "worker", initialStatus: "To Do" },
  ] };
  await writeFile(preparedPath, JSON.stringify(prepared));
  for (const key of ["PRAXIS_KANBAN_HERMES_HOME", "PRAXIS_KANBAN_HERMES_BIN", "PRAXIS_JIRA_MIRROR_STATUS", "PRAXIS_JIRA_MIRROR_ENABLED"]) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (key.startsWith("PRAXIS_KANBAN")) process.env[key] = root;
  }
  const issue = { id: "10025", key: "PAX-16", fields: { status: { name: "To Do" } } };
  const row = { taskId, status: "running" };
  const replacement = { ...prepared.links[0], taskId: "t_abcd1234", worktreeId: "worker_" + "b".repeat(64),
    checkout: join(root, "replacement"), initialStatus: "In Review", replacesTaskId: taskId };
  const nextRow = { taskId: replacement.taskId, status: "ready" };
  const states = ["In Progress", "On Hold", "In Review"];
  const writes = [];
  let loseResponse = false;
  let noAcknowledgement = false;
  const jira = async () => ({
    close() {},
    async call(tool, args) {
      if (tool === "getAccessibleAtlassianResources") return { resources: [{ cloudId, url: "https://" + site }] };
      if (tool === "getJiraIssue") {
        assert.equal(args.issueIdOrKey, issue.id);
        return structuredClone(issue);
      }
      if (tool === "executeRead" && args.name === "listJiraIssueTransitions") {
        return { transitions: states.map((name, i) => ({ id: String(i + 1), to: { name } })) };
      }
      if (tool === "transitionJiraIssue") {
        assert.equal(args.issueIdOrKey, issue.id);
        if (noAcknowledgement) {
          writes.push("unconfirmed");
          throw Error("lost response");
        }
        issue.fields.status.name = states[Number(args.transitionId) - 1];
        writes.push(issue.fields.status.name);
        if (loseResponse) throw Error("lost response");
        return {};
      }
      throw Error("Unexpected Jira operation: " + tool);
    },
  });
  const observePrepared = async (scope) => {
    if (scope.taskId === replacement.taskId) {
      assert.deepEqual(scope, { key: replacement.worktreeId, path: replacement.checkout, assignee: "worker", taskId: replacement.taskId });
      return nextRow;
    }
    assert.deepEqual(scope, { key: worktreeId, path: checkout, assignee: "worker", taskId });
    return row;
  };
  const run = () => syncJira(root, { jira, observePrepared,
    hermes: () => { throw Error("Prepared status sync must not invoke Hermes commands"); },
  });
  assert.equal((await run())?.matched, 1);
  assert.equal(issue.fields.status.name, "In Progress");
  row.status = "blocked";
  loseResponse = true;
  assert.equal((await run()).notices.length, 1);
  assert.equal((await run()).matched, 1);
  assert.deepEqual(writes, ["In Progress", "On Hold"]);
  loseResponse = false;
  row.status = "done";
  issue.key = "PAX-116";
  const completed = await run();
  assert.equal(completed.matched, 1);
  assert.match(completed.notices[0], /Post a GitHub pull request/);
  assert.equal(issue.fields.status.name, "On Hold", "A native completion does not prove a posted PR");
  assert.deepEqual(writes, ["In Progress", "On Hold"]);
  issue.fields.status.name = "In Review";
  assert.equal((await run()).matched, 1, "The integration owner publishes the PR and owns the review state");
  row.status = "running";
  issue.fields.status.name = "Done";
  assert.equal((await run()).notices.length, 1);
  assert.equal(issue.fields.status.name, "Done");
  issue.fields.status.name = "In Review";
  noAcknowledgement = true;
  assert.equal((await run()).notices.length, 1);
  assert.equal((await run()).notices.length, 1);
  assert.deepEqual(writes, ["In Progress", "On Hold", "unconfirmed"]);
  issue.fields.status.name = "In Progress";
  assert.equal((await run()).matched, 1);
  noAcknowledgement = false;
  row.status = "triage";
  const beforeTriage = writes.length;
  assert.equal((await run()).notices.length, 1);
  assert.equal(writes.length, beforeTriage);
  row.runId = "9";
  row.outcome = "failed";
  assert.equal((await run()).matched, 1);
  assert.equal(issue.fields.status.name, "On Hold");
  assert.equal(writes.length, beforeTriage + 1);
  row.status = "todo";
  assert.equal((await run()).matched, 1);
  assert.equal(writes.length, beforeTriage + 1);
  row.status = "running";
  row.runId = "10";
  row.outcome = "unknown";
  assert.equal((await run()).matched, 1, "The original prepared card has a confirmed new run");
  assert.equal(issue.fields.status.name, "In Progress");
  assert.equal((await run()).matched, 1, "A fresh reconciliation reads back the original Jira issue");
  assert.deepEqual(writes.slice(beforeTriage), ["On Hold", "In Progress"]);
  row.status = "triage";
  row.outcome = "failed";
  assert.equal((await run()).matched, 1);
  assert.equal(issue.fields.status.name, "On Hold");
  row.taskId = "t_abcdefab";
  assert.equal((await run()).notices.length, 1);
  row.taskId = taskId;
  row.status = predecessorStatus;
  row.outcome = failedPredecessor ? "failed" : "completed";
  issue.fields.status.name = failedPredecessor ? "On Hold" : "In Review";
  assert.equal((await run()).matched, 1);
  if (failedPredecessor) replacement.initialStatus = "On Hold";
  await writeFile(preparedPath, JSON.stringify({ ...prepared, links: [replacement] }));
  assert.equal((await run()).notices.length, 1, "A predecessor still settling cannot be superseded");
  row.workerSettled = true;
  if (failedPredecessor) {
    for (const invalid of [{ status: "running" }, { outcome: "unknown" }, { runId: undefined }, { taskId: "t_abcdefab" }]) {
      const saved = { ...row };
      Object.assign(row, invalid);
      assert.equal((await run()).matched, 0, `Reject ambiguous predecessor: ${JSON.stringify(invalid)}`);
      Object.assign(row, saved);
    }
    await writeFile(preparedPath, JSON.stringify({ ...prepared, links: [{ ...replacement, replacesTaskId: "t_abcdefab" }] }));
    assert.equal((await run()).matched, 0, "Wrong explicit predecessor rejected");
    await writeFile(preparedPath, JSON.stringify({ ...prepared, links: [replacement] }));
    issue.fields.status.name = "In Progress";
    assert.equal((await run()).matched, 0, "Unconfirmed status rejected");
    issue.fields.status.name = "On Hold";
  }
  assert.equal((await run()).matched, 1);
  assert.equal(issue.fields.status.name, "In Progress");
  assert.equal((await run()).matched, 1, "The same replacement survives restart without another transition");
  if (failedPredecessor) {
    nextRow.status = "blocked";
    assert.equal((await run()).matched, 1);
    assert.equal(issue.fields.status.name, "On Hold");
    nextRow.status = "done";
    assert.match((await run()).notices[0], /Post a GitHub pull request/);
    assert.equal(issue.fields.status.name, "On Hold");
  }
  await writeFile(preparedPath, JSON.stringify(prepared));
  assert.equal((await run()).notices.length, 1, "Restoring the old manifest cannot overwrite the approved replacement");
  await writeFile(preparedPath, JSON.stringify({ ...prepared, enabled: false }));
  assert.equal(await run(), undefined);
});
