import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const fixture = JSON.parse(await readFile(new URL("../../../../../../tests/jira/fixtures/project-evidence.json", import.meta.url), "utf8"));

function installJiraFixture({ adf, dual = false, longField = false }) {
  const context = { id: "on-device-workflow-v1", model: null, provider: "local" };
  const workspace = { id: "workspace_fixture", name: "Controlled Jira workspace" };
  const source = { provider: "jira", site: "fixture.atlassian.net" };
  const now = "2026-01-01T00:00:00.000Z";
  const modes = { bearer: { issues: [], consent: null }, atlassian_mcp: { issues: [], consent: null } };
  let connection = "bearer";
  window.jiraFixture = { operations: [], decisions: [], intakes: 0 };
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
  if (longField) observation.fields.push({ id: "customfield_" + "1234567890".repeat(10),
    name: "LongFieldName".repeat(10), schema: { type: "string" }, value: "preserved", truncated: false });
  let mirrorEnabled = true;
  const view = ({ consent, issues } = modes[connection]) => structuredClone({
    mirrorEnabled, mirrorStatus: mirrorEnabled ? "Kanban mirror running" : "Kanban mirror paused.",
    ...source, workspace, principal: connection === "bearer" ? "Fixture principal" : "Atlassian sign-in · account ending fixture1",
    connected: true, context, modelAssisted: "unavailable",
    ...(dual && { connection, connections: ["bearer", "atlassian_mcp"],
      ...(connection === "atlassian_mcp" && { connectionRevision: "a".repeat(64) }) }),
    canInvestigate: consent?.status === "approved", consent, issues, metadata: [], transitions: [], links: [], schemaChanges: [],
  });
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      switch (command) {
        case "kanban_import_preview":
          return { url: observation.url, issueId: observation.id, title: "Test import", revision: "a".repeat(64),
            explicit: [], inferred: [], missing: ["How should the numeric field be used?"] };
        case "kanban_intake":
          window.jiraFixture.intakes++;
          return { status: "pending", receiptId: "fixture" };
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator: true };
        case "read_settings": throw { code: "unavailable", message: "Settings fixture" };
        case "set_jira_mirror_enabled": mirrorEnabled = args.enabled; return view();
        case "unlock_jira_investigation":
        case "read_jira_investigation": connection = args?.connection ?? "bearer"; return view();
        case "decide_jira_investigation":
          window.jiraFixture.decisions.push({ connection: args.connection, revision: args.decision.connectionRevision,
            resources: args.decision.resources });
          modes[connection].consent = {
            ...source, schemaVersion: 1, id: "investigation_00000000-0000-4000-8000-000000000114",
            workspaceId: workspace.id, context, resources: args.decision.resources, operations: ["read_jira_issue"],
            status: args.decision.decision === "approve" ? "approved" : "declined", decidedAt: now, revokedAt: null,
          };
          return view();
        case "run_jira_investigation":
          window.jiraFixture.operations.push(args.run.operation);
          modes[connection].issues.push(observation);
          return view();
        case "revoke_jira_investigation":
          modes[connection].consent.status = "revoked";
          modes[connection].issues.length = 0;
          return view();
        default: throw new Error("Unexpected fixture IPC " + command);
      }
    },
  };
}

test("Jira Settings shows scoped on-device approval, sourced field evidence and a focused question", async (t) => {
  const page = await open(t, { width: 390, height: 700 }, "settings-jira-investigation", "#/settings", {
    initialize: installJiraFixture, initializeArg: { adf: fixture.original.fields.customfield_11008 },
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
  await panel.getByRole("button", { name: "Preview import: FIX-4" }).click();
  const preview = panel.getByRole("region", { name: "Import preview" });
  assert.ok(await preview.getByRole("button", { name: "Confirm held ticket" }).isDisabled());
  assert.match(await preview.innerText(), /Acceptance Criteria heading.*Read issue FIX-4.*Preview import/is);
  assert.equal(await page.evaluate(() => window.jiraFixture.intakes), 0);
  await preview.getByRole("button", { name: "Confirm held ticket" }).scrollIntoViewIfNeeded();
  await capture(page, "settings-jira-import-repair");
  await preview.getByRole("button", { name: "Decline" }).click();
  await panel.getByRole("button", { name: "Revoke Jira approval" }).click();
  await panel.getByText("Revoked", { exact: true }).waitFor();
  assert.equal(await values.count(), 0);
});

test("Jira Settings keeps scoped credential and existing Atlassian sign-in approvals separate", async t => {
  const page = await open(t, { width: 720, height: 900 }, "settings-jira-connection-choice", "#/settings", {
    initialize: installJiraFixture, initializeArg: { adf: fixture.original.fields.customfield_11008, dual: true },
  });
  await page.getByRole("button", { name: "Manage Jira investigation" }).click();
  const panel = page.getByRole("region", { name: "Jira investigation" });
  const connection = panel.getByRole("combobox", { name: "Jira connection" });
  await panel.getByText("Fixture principal", { exact: true }).waitFor();
  await connection.selectOption("atlassian_mcp");
  await panel.getByText("Atlassian sign-in · account ending fixture1", { exact: true }).waitFor();
  assert.equal(await panel.getByRole("option", { name: "Issue transitions" }).count(), 0);
  await panel.getByRole("textbox", { name: "Jira project ID" }).fill("10120");
  await panel.getByRole("textbox", { name: "Jira issue key" }).fill("FIX-4");
  await panel.getByRole("button", { name: "Add Jira resource" }).click();
  await panel.getByRole("list", { name: "Jira reads proposed for approval" }).getByText("FIX-4", { exact: true }).waitFor();
  assert.equal(await panel.getByRole("button", { name: "Add Jira resource" }).isDisabled(), true);
  await panel.getByRole("radio", { name: "On this device" }).check();
  await panel.getByRole("button", { name: "Approve Jira reads" }).click();
  await panel.getByText("Approved", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.jiraFixture.decisions), [{ connection: "atlassian_mcp", revision: "a".repeat(64),
    resources: [{ kind: "jira_issue", projectId: "10120", issueKey: "FIX-4" }] }]);
  await connection.selectOption("bearer");
  await panel.getByText("Fixture principal", { exact: true }).waitFor();
  assert.equal(await panel.getByText("Approved", { exact: true }).count(), 0);
  assert.equal(await panel.getByRole("option", { name: "Issue transitions" }).count(), 1);
  await connection.selectOption("atlassian_mcp");
  await panel.getByText("Approved", { exact: true }).waitFor();
});

test("Jira evidence separates labels and identifiers without clipping at narrow and wide widths", async t => {
  const page = await open(t, { width: 390, height: 700 }, "settings-jira-evidence-layout", "#/settings", {
    initialize: installJiraFixture, initializeArg: { adf: fixture.original.fields.customfield_11008, longField: true },
  });
  await page.getByRole("button", { name: "Manage Jira investigation" }).click();
  const panel = page.getByRole("region", { name: "Jira investigation" });
  await panel.getByRole("textbox", { name: "Jira project ID" }).fill("10120");
  await panel.getByRole("textbox", { name: "Jira issue key" }).fill("FIX-4");
  await panel.getByRole("button", { name: "Add Jira resource" }).click();
  await panel.getByRole("radio", { name: "On this device" }).check();
  await panel.getByRole("button", { name: "Approve Jira reads" }).click();
  await panel.getByRole("button", { name: "Read issue FIX-4" }).click();
  await panel.getByText("How should the numeric field be used?", { exact: true }).waitFor();
  const fields = panel.getByRole("region", { name: "Issue fields" });
  const longName = "LongFieldName".repeat(10);
  for (const width of [390, 1200]) {
    await page.setViewportSize({ width, height: 700 });
    for (const text of ["How should the numeric field be used?", "Acceptance criteria", longName]) {
      const label = panel.getByText(text, { exact: true });
      const geometry = await label.evaluate(element => {
        const code = element.parentElement.querySelector("code");
        const a = element.getBoundingClientRect(), b = code.getBoundingClientRect();
        return { separated: b.top >= a.bottom + 3 || b.left >= a.right + 4,
          contained: b.left >= 0 && b.right <= document.documentElement.clientWidth &&
            a.left >= 0 && a.right <= document.documentElement.clientWidth,
          codeWraps: code.scrollWidth <= code.clientWidth + 1 };
      });
      assert.deepEqual(geometry, { separated: true, contained: true, codeWraps: true }, `${width}px: ${text}`);
    }
    await fields.getByText("0", { exact: true }).waitFor();
    await fields.getByText("false", { exact: true }).waitFor();
    await fields.getByText("Schema unknown", { exact: true }).waitFor();
    const summary = fields.getByText("Structured field value", { exact: true });
    await summary.focus();
    assert.equal(await summary.evaluate(el => document.activeElement === el), true);
    await page.keyboard.press("Enter");
    assert.equal(await fields.locator("details[open] pre").count(), 1);
    await page.keyboard.press("Enter");
  }
});
