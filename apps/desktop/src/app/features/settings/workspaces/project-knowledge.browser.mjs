import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function installKnowledgeFixture() {
  const workspace = { id: "workspace_fixture", name: "Catalog workspace", kind: "work", mode: "existing", root: "/fixture/work",
    rootStatus: "ready", onboarding: { discovery: "ready", managerInit: "waiting" },
    locations: Object.fromEntries(["checkouts", "cache", "knowledge", "state", "artifacts"].map((item) => [item, `/fixture/work/praxis/${item}`])) };
  const repositories = [{ id: "repository_fixture", alias: "Catalog", name: "catalog-api", checkouts: [{ id: "checkout_fixture", path: "/fixture/catalog" }] }];
  const commit = "a".repeat(40);
  const result = { workspace, repositories, inspection: null, facts: [], superseded: [] };
  const fallback = window.__TAURI_INTERNALS__?.invoke?.bind(window.__TAURI_INTERNALS__);
  window.isTauri = true;
  window.knowledgeRequests = [];
  window.__TAURI_INTERNALS__ = { ...window.__TAURI_INTERNALS__, async invoke(command, args) {
    if (command === "host_status") return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator: true };
    if (command === "unlock_workspace_registry" || command === "read_workspace_registry") {
      return { defaultRoot: workspace.root, workspaces: [workspace], selected: workspace };
    }
    if (command !== "workspace_project_knowledge") return fallback?.(command, args);
    const request = args.request;
    window.knowledgeRequests.push(request);
    if (request.action === "read") return structuredClone(result);
    if (request.action === "refresh") {
      result.inspection = { ...request.data, commit, fingerprint: "b".repeat(64), inspectedAt: "2026-11-29T12:00:00Z", fresh: true, needsRefresh: false };
      result.facts = [
        { id: "fact_policy", category: "policy", status: "declared", summary: "Versioned policy location: AGENTS.md.",
          source: { path: "AGENTS.md", commit, blob: "c".repeat(40), history: [] }, targetRepositoryId: null, targetSource: null, confirmation: null },
        { id: "fact_relation", category: "relationship", status: "unknown", summary: "No relationship was established.",
          source: { path: null, commit, blob: null, history: [] }, targetRepositoryId: null, targetSource: null, confirmation: null },
      ];
    } else if (request.action === "confirm") {
      result.facts[0].status = "confirmed";
      result.facts[0].confirmation = { priorStatus: "declared", confirmedAt: "2026-11-29T12:01:00Z" };
    }
    return structuredClone(result);
  } };
}

test("workspace Settings scopes a project knowledge refresh and shows exact source status", async (t) => {
  const page = await open(t, { width: 420, height: 720 }, "project-knowledge", "#/settings", {
    initialize: installKnowledgeFixture,
  });
  await page.getByRole("button", { name: "Manage workspaces", exact: true }).click();
  const workspaces = page.getByRole("region", { name: "Workspaces" });
  await workspaces.getByRole("button", { name: "Project knowledge", exact: true }).press("Enter");
  const findings = workspaces.getByRole("region", { name: "Project knowledge" });
  await findings.getByRole("combobox", { name: "Repository", exact: true }).selectOption("repository_fixture");
  assert.equal((await page.evaluate(() => window.knowledgeRequests)).filter(({ action }) => action !== "read").length, 0);
  await findings.getByRole("button", { name: "Refresh from Git", exact: true }).press("Enter");
  await findings.getByText("Versioned policy location: AGENTS.md.", { exact: true }).waitFor();
  const instruction = findings.getByRole("listitem").filter({ hasText: "Versioned policy location: AGENTS.md." });
  assert.match(await instruction.locator("p").first().textContent(), /^Declared\s+Versioned policy location/u);
  await findings.getByText("Unknown", { exact: true }).waitFor();
  await findings.getByText("AGENTS.md", { exact: true }).waitFor();
  await findings.getByRole("button", { name: "Confirm fact", exact: true }).click();
  await findings.getByText("Confirmed", { exact: true }).waitFor();
  const mutations = (await page.evaluate(() => window.knowledgeRequests)).filter(({ action }) => action !== "read");
  assert.deepEqual(mutations.map(({ action, data }) => [action, data.workspaceId, data.repositoryId, data.checkoutId]), [
    ["refresh", "workspace_fixture", "repository_fixture", "checkout_fixture"],
    ["confirm", "workspace_fixture", "repository_fixture", "checkout_fixture"],
  ]);
  await capture(page, "project-knowledge");
});
