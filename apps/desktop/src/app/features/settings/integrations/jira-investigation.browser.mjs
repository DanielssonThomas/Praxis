import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const fixture = JSON.parse(await readFile(new URL("../../../../../../../tests/fixtures/jira-project-evidence.json", import.meta.url), "utf8"));

function installJiraFixture(adf) {
  const context = { id: "on-device-workflow-v1", model: null, provider: "local" };
  const workspace = { id: "workspace_fixture", name: "Controlled Jira workspace" };
  const source = { provider: "jira", site: "fixture.atlassian.net" };
  const now = "2026-01-01T00:00:00.000Z";
  const issues = [];
  let consent = null;
  window.jiraFixture = { operations: [] };
  const observation = {
    id: "20004", key: "FIX-4", url: "https://fixture.atlassian.net/browse/FIX-4", observedAt: now,
    project: { id: "10120", key: "FIX", name: "Fixture project" }, issueType: { id: "10131", name: "Delivery" },
    status: { id: "1", name: "Open" }, fieldsOmitted: false,
    fields: [
      { id: "customfield_11008", name: "Implementation notes", schema: { type: "string" }, value: adf, truncated: false },
      { id: "customfield_11009", name: "Acceptance criteria", schema: { type: "number" }, value: 0, truncated: false },
      { id: "customfield_11010", name: "Additional approval", schema: null, value: false, truncated: false },
    ],
    requirements: [{ fieldId: "customfield_11008", kind: "explicit", text: "Preserve the existing checkout HEAD." }],
    questions: [{ kind: "ambiguous_field", fields: ["customfield_11009"], text: "How should the numeric field be used?" }],
  };
  let mirrorEnabled = true;
  const view = () => structuredClone({
    mirrorEnabled, mirrorStatus: mirrorEnabled ? "Kanban mirror running" : "Kanban mirror paused.",
    ...source, workspace, principal: "Fixture principal", connected: true, context, modelAssisted: "unavailable",
    canInvestigate: consent?.status === "approved", consent, issues, metadata: [], transitions: [], links: [], schemaChanges: [],
  });
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      switch (command) {
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator: true };
        case "read_settings": throw { code: "unavailable", message: "Settings fixture" };
        case "set_jira_mirror_enabled": mirrorEnabled = args.enabled; return view();
        case "unlock_jira_investigation":
        case "read_jira_investigation": return view();
        case "decide_jira_investigation":
          consent = {
            ...source, schemaVersion: 1, id: "investigation_00000000-0000-4000-8000-000000000114",
            workspaceId: workspace.id, context, resources: args.decision.resources, operations: ["read_jira_issue"],
            status: args.decision.decision === "approve" ? "approved" : "declined", decidedAt: now, revokedAt: null,
          };
          return view();
        case "run_jira_investigation":
          window.jiraFixture.operations.push(args.run.operation);
          issues.push(observation);
          return view();
        case "revoke_jira_investigation":
          consent.status = "revoked";
          issues.length = 0;
          return view();
        default: throw new Error("Unexpected fixture IPC " + command);
      }
    },
  };
}

test("Jira Settings shows scoped on-device approval, sourced field evidence and a focused question", async (t) => {
  const page = await open(t, { width: 390, height: 700 }, "settings-jira-investigation", "#/settings", {
    initialize: installJiraFixture, initializeArg: fixture.original.fields.customfield_11008,
  });
  const manage = page.getByRole("button", { name: "Manage Jira investigation" });
  assert.equal(await manage.isVisible(), true, "Settings must expose approved Jira investigation");
  await manage.click();
  const panel = page.getByRole("region", { name: "Jira investigation" });
  await panel.getByText("Controlled Jira workspace", { exact: true }).waitFor();
  await panel.getByText("fixture.atlassian.net", { exact: true }).waitFor();
  await panel.getByText("Fixture principal", { exact: true }).waitFor();
  const mirror = panel.getByRole("checkbox", { name: "Sync Hermes Kanban with Jira" });
  await mirror.uncheck();
  await panel.getByText("Kanban mirror paused.", { exact: true }).waitFor();
  await mirror.check();
  await panel.getByText("Kanban mirror running", { exact: true }).waitFor();
  assert.equal(await panel.getByRole("radio", { name: "Manager model" }).isDisabled(), true);
  await panel.getByRole("textbox", { name: "Jira project ID" }).fill("10120");
  await panel.getByRole("textbox", { name: "Jira issue key" }).fill("FIX-4");
  await panel.getByRole("button", { name: "Add Jira resource" }).click();
  await panel.getByRole("radio", { name: "On this device" }).check();
  await panel.getByRole("button", { name: "Approve Jira reads" }).click();
  await panel.getByText("Approved", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.jiraFixture.operations), []);
  await panel.getByRole("button", { name: "Read issue FIX-4" }).click();
  await panel.getByText("https://fixture.atlassian.net/browse/FIX-4", { exact: true }).waitFor();
  await panel.getByText("How should the numeric field be used?", { exact: true }).waitFor();
  const values = panel.getByRole("region", { name: "Issue fields" });
  await values.getByText("0", { exact: true }).waitFor();
  await values.getByText("false", { exact: true }).waitFor();
  await capture(page, "settings-jira-investigation");
  await panel.getByRole("button", { name: "Revoke Jira approval" }).click();
  await panel.getByText("Revoked", { exact: true }).waitFor();
  assert.equal(await values.count(), 0);
});
