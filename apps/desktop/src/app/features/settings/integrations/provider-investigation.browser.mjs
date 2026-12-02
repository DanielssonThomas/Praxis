import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function installInvestigationFixture({ emptySample = false } = {}) {
  const context = { id: "on-device-workflow-v1", provider: "local", model: null };
  const workspace = { id: "workspace_fixture", name: "Controlled project" };
  const source = { provider: "github", site: "github.com" };
  const evidence = [];
  const emptySamples = [];
  const sample = { kind: "repository", repository: "fixture/empty" };
  let consent = emptySample ? {
    ...source, schemaVersion: 1, id: "investigation_00000000-0000-4000-8000-000000000001",
    workspaceId: workspace.id, context, resources: [sample], operations: ["sample_issues"],
    status: "approved", decidedAt: "2026-01-01T00:00:00.000Z", revokedAt: null,
  } : null;
  window.providerFixture = { reads: 0, decisions: [], intakes: 0 };
  const view = () => structuredClone({
    workspace, ...source, connected: true, context, modelAssisted: "unavailable",
    canInvestigate: consent?.status === "approved", consent, evidence, metadata: [], emptySamples,
    unknowns: ["workflow_rules", "issue_field_schema"],
  });
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      switch (command) {
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator: true };
        case "read_settings": throw { code: "unavailable", message: "Local preferences unavailable for the fixture." };
        case "unlock_provider_investigation":
        case "read_provider_investigation": return view();
        case "decide_provider_investigation": {
          const { decision, resources, contextId, workspaceId, provider, site } = args.decision;
          window.providerFixture.decisions.push({ decision, contextId, workspaceId, provider, site });
          consent = {
            ...source, schemaVersion: 1, id: "investigation_00000000-0000-4000-8000-000000000001",
            workspaceId: workspace.id, context, resources, operations: ["read_issue"],
            status: decision === "approve" ? "approved" : "declined", decidedAt: "2026-01-01T00:00:00.000Z", revokedAt: null,
          };
          return view();
        }
        case "run_provider_investigation":
          if (consent?.status !== "approved" || !consent.operations.includes(args.run.operation)) {
            throw { code: "conflict", message: "The fixture approval changed." };
          }
          window.providerFixture.reads += 1;
          if (emptySample) {
            emptySamples.push(sample.repository);
            return view();
          }
          evidence.push({
            repository: "fixture/project", issueNumber: 5, url: "https://github.com/fixture/project/issues/5",
            bodyAvailable: true, sections: ["requirements", "acceptance_criteria"],
            hasChecklist: true, labels: ["bug"], state: "open",
          });
          return view();
        case "kanban_import_preview":
          return {url:evidence[0].url, issueId:'501', title:'Example', explicit:['Keep the card held.'], inferred:['Review scope.'], missing:['Workflow unknown'], revision:'a'.repeat(64)};
        case "kanban_intake":
          window.providerFixture.intakes++;
          return {status:'pending',receiptId:'fixture'};
        case "revoke_provider_investigation":
          consent.status = "revoked";
          evidence.length = 0;
          return view();
        default: throw new Error("Unexpected fixture IPC command " + command);
      }
    },
  };
}

test("GitHub investigation reviews the exact workspace, scope and processing choice before showing source evidence", async (t) => {
  const page = await open(t, { width: 360, height: 620 }, "settings-provider-investigation", "#/settings", {
    initialize: installInvestigationFixture,
  });
  const manage = page.getByRole("button", { name: "Manage GitHub investigation" });
  assert.equal(await manage.isVisible(), true, "Settings must expose scoped GitHub investigation");
  await manage.press("Enter");
  const panel = page.getByRole("region", { name: "Provider investigation" });
  await panel.getByText("Controlled project", { exact: true }).waitFor();
  await panel.getByText("github.com", { exact: true }).waitFor();
  assert.equal(await panel.getByRole("radio", { name: "Manager model" }).isDisabled(), true);
  assert.equal(await panel.getByRole("button", { name: "Approve scoped reads" }).isDisabled(), true);
  await panel.getByRole("button", { name: "Decline investigation" }).press("Enter");
  await panel.getByText("Declined", { exact: true }).waitFor();
  await panel.getByRole("textbox", { name: "GitHub repository" }).fill("fixture/project");
  await panel.getByRole("combobox", { name: "Read scope" }).selectOption("issue");
  await panel.getByRole("spinbutton", { name: "Issue number" }).fill("5");
  await panel.getByRole("button", { name: "Add resource" }).press("Enter");
  await panel.getByText("fixture/project#5", { exact: true }).waitFor();
  await panel.getByRole("radio", { name: "On this device" }).check();
  assert.equal(await page.evaluate(() => window.providerFixture.reads), 0);
  const approve = panel.getByRole("button", { name: "Approve scoped reads" });
  await approve.and(page.locator("button:enabled")).waitFor();
  await approve.press("Enter");
  await panel.getByText("Approved", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.providerFixture.reads), 0);
  await panel.getByRole("button", { name: "Read issue fixture/project#5" }).press("Enter");
  await panel.getByText("https://github.com/fixture/project/issues/5", { exact: true }).waitFor();
  await panel.getByText("Acceptance criteria heading", { exact: true }).waitFor();
  await panel.getByText("Workflow rules and transitions", { exact: true }).waitFor();
  await capture(page, "settings-provider-investigation");
  await panel.getByRole('button',{name:'Preview import: fixture/project#5'}).click();
  const preview = panel.getByRole('region',{name:'Import preview'});
  await preview.getByText('Keep the card held.',{exact:true}).waitFor();
  await preview.getByText('Review scope.',{exact:true}).waitFor();
  await capture(page, 'settings-ticket-import-preview');
  await preview.getByRole('button',{name:'Decline'}).click();
  await panel.getByText('Import dismissed. No save request sent.').waitFor();
  assert.equal(await page.evaluate(()=>window.providerFixture.intakes),0);
  await panel.getByRole("button", { name: "Revoke approval" }).press("Enter");
  await panel.getByText("Revoked", { exact: true }).waitFor();
  assert.equal(await panel.getByText("https://github.com/fixture/project/issues/5", { exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.providerFixture), {
    reads: 1, intakes: 0,
    decisions: ["decline", "approve"].map((decision) => ({
      decision, workspaceId: "workspace_fixture", provider: "github", site: "github.com", contextId: "on-device-workflow-v1",
    })),
  });
});

test("Settings shows an examined empty repository sample and its unknowns", async (t) => {
  const page = await open(t, { width: 1280, height: 800 }, "settings-empty-provider-sample", "#/settings", {
    initialize: installInvestigationFixture, initializeArg: { emptySample: true },
  });
  await page.getByRole("button", { name: "Manage GitHub investigation" }).press("Enter");
  const panel = page.getByRole("region", { name: "Provider investigation" });
  await panel.getByRole("button", { name: "Sample recent issues fixture/empty" }).click();
  const observations = panel.getByRole("region", { name: "Workflow observations" });
  await observations.getByText("fixture/empty · No verifiable issues in the latest sample.", { exact: true }).waitFor();
  await observations.getByText("Workflow rules and transitions", { exact: true }).waitFor();
});
