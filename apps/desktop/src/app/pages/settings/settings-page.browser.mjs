import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();

function installSettingsFixture() {
  window.settingsFixture = {
    schemaVersion: 1,
    policy: { axiomEnabled: true, profiles: ["fixture-profile"] },
    manager: { runtime: "hermes", profile: "existing-manager", model: null },
    worker: { runtime: "codex", model: "fixture-worker" },
    budgets: { maxTaskTokens: null, maxTaskUsd: null },
    memory: { enabled: true },
    display: { autoPresent: true },
    reports: {
      collectionEnabled: true, retentionDays: 7, visibleMetrics: ["tokens"],
      allowExport: true, allowClearHistory: false,
    },
  };
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      switch (command) {
        case "review_desktop_request": {
          if (args.operation.kind === "list") return { items: [] };
          throw new Error("Unconfigured desktop review");
        }
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3" };
        case "read_settings": return structuredClone(window.settingsFixture);
        case "save_display_theme":
          window.settingsFixture.display.theme = args.theme;
          sessionStorage.setItem("fixture-display-theme", args.theme);
          return args.theme;
        case "save_settings": {
          const settings = args.settings;
          window.saveAttempts = (window.saveAttempts ?? 0) + 1;
          if (window.rejectSave || settings.manager.profile === "INVALID PROFILE") {
            throw { code: "invalid_input", message: "Check the portable settings values." };
          }
          window.settingsFixture = structuredClone(settings);
          return structuredClone(settings);
        }
        default: throw new Error("Unexpected synthetic IPC command " + command);
      }
    },
  };
  window.isTauri = true;
  const savedTheme = sessionStorage.getItem("fixture-display-theme");
  if (savedTheme) window.settingsFixture.display.theme = savedTheme;
}

function installWorkspaceRegistryFixture() {
  const session = "praxis-workspace-fixture";
  const empty = { records: [], selected: null };
  const state = () => JSON.parse(sessionStorage.getItem(session) ?? JSON.stringify(empty));
  const snapshot = ({ records, selected }) => ({
    defaultRoot: "/fixture/workspace",
    workspaces: records.map(({ id, name, kind }) => ({ id, name, kind })),
    selected: records.find(({ id }) => id === selected) ?? null,
  });
  const invoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    const current = state();
    switch (command) {
      case "host_status": return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator: true };
      case "unlock_workspace_registry":
      case "read_workspace_registry": return snapshot(current);
      case "pick_workspace_root": return "/fixture/selected";
      case "create_workspace": {
        const record = args.workspace;
        if (!record.root.startsWith("/")) throw { code: "invalid_input", message: "Choose a writable folder." };
        const id = "workspace_" + (current.records.length + 1);
        current.records.push({
          schemaVersion: 1, ...record, id, rootStatus: "ready",
          onboarding: { discovery: "waiting", managerInit: "unavailable" },
          locations: Object.fromEntries(Object.entries({
            cache: "cache", knowledge: "knowledge", checkouts: "worktrees", state: "state", artifacts: "artifacts",
          }).map(([key, name]) => [key, record.root + "/praxis/" + name])),
        });
        current.selected = id;
        break;
      }
      case "select_workspace": current.selected = args.selection.id; break;
      case "choose_workspace_onboarding": {
        const selected = current.records.find(({ id }) => id === args.choice.id);
        selected.onboarding.discovery = args.choice.decision === "defer" ? "skipped" : "waiting";
        break;
      }
      default: return invoke(command, args);
    }
    sessionStorage.setItem(session, JSON.stringify(current));
    return snapshot(current);
  };
}

test("desktop appearance uses the legacy dark palette and restores a saved light palette", async t => {
  const page = await open(t, { width: 900, height: 760 }, "desktop-appearance", "#/settings", {
    initialize: `(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})();`,
  });
  const theme = page.getByRole("combobox", { name: "Theme", exact: true });
  await theme.waitFor({ timeout: 1_000 });
  assert.equal(await theme.inputValue(), "dark");
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), "dark");
  await theme.selectOption("light");
  await page.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === "light");
  const colors = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    return { foreground: root.color, background: root.backgroundColor, accent: root.getPropertyValue("--accent").trim(),
      muted: root.getPropertyValue("--muted").trim(), panel: root.getPropertyValue("--panel").trim() };
  });
  const luminance = value => {
    const hex = value.startsWith("#") ? value.substring(1) : undefined;
    const expanded = hex?.length === 3 ? Array.from(hex, channel => channel.repeat(2)).join("") : hex;
    const channels = expanded ? expanded.match(/../g).map(channel => Number.parseInt(channel, 16))
      : value.match(/\d+/g).map(Number);
    return channels.reduce((sum, channel, index) => {
      const linear = channel / 255;
      return sum + [0.2126, 0.7152, 0.0722][index] * (linear <= 0.04045 ? linear / 12.92 : ((linear + 0.055) / 1.055) ** 2.4);
    }, 0);
  };
  const contrast = (foreground, background) => {
    const pair = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (pair[0] + 0.05) / (pair[1] + 0.05);
  };
  assert.ok(contrast(colors.foreground, colors.background) >= 4.5);
  assert.ok(contrast(colors.muted, colors.panel) >= 4.5);
  assert.ok(contrast(colors.accent, colors.panel) >= 3);
  await page.keyboard.press("Tab");
  await theme.focus();
  assert.equal(await theme.evaluate(node => getComputedStyle(node).outlineStyle), "solid");
  await page.evaluate(() => { window.settingsFixture.display.theme = "dark"; });
  await page.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === "dark", null, { timeout: 7_000 });
  assert.equal(await theme.inputValue(), "dark");
  await theme.selectOption("light");
  await page.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === "light");
  await page.reload();
  await page.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === "light");
  assert.equal(await theme.inputValue(), "light");
});

test("Workspace Settings reviews one scoped storage pass and shows remaining observation", async t => {
  const page = await open(t, { width: 900, height: 760 }, "workspace-storage-review", "#/settings", {
    initialize: `(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})();`,
  });
  await page.getByRole("button", { name: "Manage workspaces" }).click();
  await page.getByRole("textbox", { name: "Workspace name" }).fill("Observed workspace");
  await page.getByRole("button", { name: "Create workspace" }).click();
  const receipt = { workspaceId: "workspace_1", receiptId: "operation_storage_review_fixture", digest: "a".repeat(64),
    requestedAt: "2026-01-01T00:00:00.000Z", requestedBy: "principal_praxis_manager", state: "pending" };
  await page.evaluate(receipt => {
    const bridge = window.__TAURI_INTERNALS__;
    const previous = bridge.invoke.bind(bridge);
    window.storageFixtureDecisions = [];
    bridge.invoke = async (command, args) => {
      if (command !== "workspace_storage_review") return previous(command, args);
      if (args.request.kind === "read") return { workspaceId: receipt.workspaceId, receipts: [receipt] };
      window.storageFixtureDecisions.push(args.request.decision);
      return { workspaceId: receipt.workspaceId, receipts: [{ ...receipt, state: "observed",
        observation: { scanId: "fixture-scan", status: "scanning", measuredTargets: 1, totalTargets: 3 } }] };
    };
  }, receipt);
  const openReview = page.getByRole("button", { name: "Review storage observations" });
  await openReview.click();
  const region = page.getByRole("region", { name: "Workspace storage observations" });
  await region.getByText("Awaiting local review", { exact: true }).waitFor();
  await region.getByText(receipt.requestedBy, { exact: true }).waitFor();
  await region.getByRole("button", { name: "Approve observation pass" }).click();
  await region.getByText("Observation pass recorded", { exact: true }).waitFor();
  await region.getByText("1 of 3 targets measured · scanning", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.storageFixtureDecisions), [{
    workspaceId: receipt.workspaceId, receiptId: receipt.receiptId, digest: receipt.digest, choice: "approve",
  }]);
  assert.equal(await region.getByRole("button", { name: "Approve observation pass" }).count(), 0);
});

test("PAX-20 rejected preference does not present On demand as saved", async t => {
  const page = await open(t, { width: 800, height: 700 }, 'preference-read', '#/settings', {
    initialize: `(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})();`,
  });
  await page.getByRole('button', {name:'Manage workspaces'}).click();
  await page.getByRole('textbox',{name:'Workspace name'}).fill('Test');
  await page.evaluate(() => {
    const bridge = window.__TAURI_INTERNALS__; const invoke = bridge.invoke.bind(bridge);
    window.preferenceReads = 0; window.preferenceWrites = 0;
    window.settingsFixture.projectPreparation = 'evaluate_migration'; window.settingsFixture.workerApplicationCapacity = 3;
    bridge.invoke = async (command,args) => {
      if (command === 'save_settings') ++window.preferenceWrites;
      if (command === 'observe_read') { (window.attempts ??= []).push(args.observation); return 'workspace_1'; }
      if (command === 'read_settings' && ++window.preferenceReads === 1) throw {code:'unavailable',message:'PRIVATE-FIXTURE'};
      return invoke(command,args);
    };
  });
  await page.getByRole('button',{name:'Create workspace',exact:true}).click();
  await page.waitForFunction(() => window.preferenceReads === 1);
  const panel = page.locator('praxis-project-preparation');
  await capture(page,'preference-rejected');
  await panel.getByRole('status').filter({hasText:/unavailable/i}).waitFor();
  assert.equal(await panel.getByRole('combobox').count(),0);
  await panel.getByText('Preference read details').click();
  await panel.getByText(/Activity attempt 1: unavailable/).waitFor();
  assert.doesNotMatch(await panel.innerText(),/PRIVATE-FIXTURE/);
  await panel.getByRole('button',{name:/retry/i}).press('Enter');
  await page.waitForFunction(() => document.querySelector('praxis-project-preparation select')?.value === 'evaluate_migration');
  assert.equal(await panel.getByRole('spinbutton').inputValue(),'3');
  assert.equal(await page.evaluate(() => window.preferenceWrites),0);
  const attempts = await page.evaluate(() => window.attempts);
  assert.equal(new Set(attempts.map(row => row.operationId)).size,1);
  assert.deepEqual(attempts.map(row => [row.attempt,row.phase]),[[1,'begin'],[1,'unavailable'],[2,'begin'],[2,'success']]);
  await panel.getByRole('status').filter({hasText:/restored/i}).waitFor();
  await capture(page,'preference-recovered');
});

test('PAX-20 restarting preferences continues the failed operation and restores saved On demand', async t => {
  function persistedFixture() {
    const bridge = window.__TAURI_INTERNALS__; const invoke = bridge.invoke.bind(bridge);
    window.settingsFixture.projectPreparation = 'on_demand';
    window.settingsFixture.workerApplicationCapacity = 4;
    bridge.invoke = async (cmd,args) => {
      if (cmd === 'observe_read') {
        const history = JSON.parse(sessionStorage.getItem('observations') ?? '[]');
        history.push(args.observation); sessionStorage.setItem('observations',JSON.stringify(history));
        return 'workspace_1';
      }
      if (cmd === 'read_settings' && sessionStorage.getItem('fault') === 'yes') {
        sessionStorage.removeItem('fault'); throw {code:'unavailable'};
      }
      return invoke(cmd,args);
    };
  }
  const page = await open(t,{width:800,height:700},'preference-restart','#/settings',{
    initialize:`(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})(); (${persistedFixture})();`,
  });
  const manage = page.getByRole('button',{name:'Manage workspaces'});
  await manage.click();
  await page.getByRole('textbox',{name:'Workspace name'}).fill('Test');
  await page.evaluate(() => sessionStorage.setItem('fault','yes'));
  await page.getByRole('button',{name:'Create workspace',exact:true}).click();
  await page.getByRole('button',{name:'Retry preferences'}).waitFor();
  await page.reload();
  await manage.click();
  const panel = page.locator('praxis-project-preparation');
  await panel.getByRole('combobox').waitFor();
  assert.equal(await panel.getByRole('combobox').inputValue(),'on_demand');
  assert.equal(await panel.getByRole('spinbutton').inputValue(),'4');
  assert.equal(await panel.getByRole('button',{name:'Save preparation default'}).isDisabled(),true);
  const rows = await page.evaluate(() => JSON.parse(sessionStorage.getItem('observations')));
  assert.equal(new Set(rows.map(r => r.operationId)).size,1);
  assert.deepEqual(rows.map(r => [r.attempt,r.phase]),[[1,'begin'],[1,'unavailable'],[2,'begin'],[2,'success']]);
  await capture(page,'preference-saved-on-demand');
});

test('PAX-20 Setup enrollment keeps working when the preference or workspace history is unavailable', async t => {
  function enrollment() {
    const bridge = window.__TAURI_INTERNALS__; const invoke = bridge.invoke.bind(bridge);
    window.writes = 0;
    bridge.invoke = async (cmd,args) => {
      if (cmd === 'host_status') return {stage:'ready',nodeVersion:'24.22.3',managerConnection:'connected',deviceOperator:true,workspaceEnrollmentPending:true};
      if (cmd === 'observe_read') throw {code:'unavailable'};
      if (cmd === 'read_settings' && window.rejectPreference) { window.rejectPreference = false; throw {code:'unavailable'}; }
      if (cmd === 'save_settings') ++window.writes;
      return invoke(cmd,args);
    };
    window.settingsFixture.projectPreparation = 'compatible_downloads';
  }
  const page = await open(t,{width:800,height:700},'setup-preference','',{
    initialize:`(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})(); (${enrollment})();`,
  });
  const setup = page.getByRole('region',{name:'Workspace enrollment'});
  await setup.getByRole('textbox',{name:'Workspace name'}).fill('Test');
  await page.evaluate(() => {window.rejectPreference = true;});
  await setup.getByRole('button',{name:'Create workspace'}).click();
  await setup.getByText('Advanced project preparation', {exact:true}).click();
  const panel = setup.locator('praxis-project-preparation');
  await panel.getByRole('status').filter({hasText:/unavailable/i}).waitFor();
  assert.equal(await setup.getByRole('button',{name:'Defer discovery'}).isEnabled(),true);
  await panel.getByText('Preference read details').click();
  await panel.getByText('Workspace Activity history unavailable.').waitFor();
  await capture(page,'setup-preference-rejected');
  await panel.getByRole('button',{name:'Retry preferences'}).press('Enter');
  await panel.getByRole('status').filter({hasText:/restored/i}).waitFor();
  assert.equal(await panel.getByRole('combobox').inputValue(),'compatible_downloads');
  assert.equal(await panel.getByRole('spinbutton').count(),0);
  assert.equal(await page.evaluate(() => window.writes),0);
  await capture(page,'setup-preference-recovered');
});

function installWorkspaceAuthorizationFixture() {
  let managed = true;
  const native = window.__TAURI_INTERNALS__;
  const invoke = native.invoke.bind(native);
  window.workspaceAuthorizationFixture = {
    pending: false,
    manualUnlocks: 0,
    revoke() {
      managed = false;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    reconnect() {
      const storage = "praxis-workspace-fixture";
      const { records: [previous] } = JSON.parse(sessionStorage.getItem(storage));
      const selected = "workspace_reconnected";
      const root = "/fixture/reconnected";
      const locations = Object.fromEntries(Object.entries(previous.locations).map(([name, path]) =>
        [name, path.replace(previous.root, root)]));
      sessionStorage.setItem(storage, JSON.stringify({
        records: [{ ...previous, id: selected, name: "Reconnected workspace", root, locations }], selected,
      }));
      managed = true;
      document.dispatchEvent(new Event("visibilitychange"));
    },
  };
  native.invoke = async (command, args) => {
    if (command === "host_status") {
      return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator: managed };
    }
    if (command === "unlock_workspace_registry" && args.credential) {
      if (args.credential !== "fixture-operator-manual") throw { code: "denied", message: "The operator credential was refused." };
      window.workspaceAuthorizationFixture.manualUnlocks += 1;
    }
    const result = await invoke(command, args);
    if (command === "choose_workspace_onboarding") {
      await new Promise((resolve) => {
        window.workspaceAuthorizationFixture.release = resolve;
        window.workspaceAuthorizationFixture.pending = true;
      });
    }
    return result;
  };
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 360, height: 620 }]) {
  test("portable Settings groups and reachable keyboard save at " + viewport.width + " × " + viewport.height, async (t) => {
    const page = await open(t, viewport, "settings-panels-" + viewport.width, "#/settings", {
      initialize: installSettingsFixture,
    });
    const form = page.getByRole("form", { name: "Portable settings" });
    await form.waitFor();
    for (const group of ["Policy", "Manager and worker", "Task budgets", "Memory", "Display"]) {
      await form.getByRole("group", { name: group, exact: true }).waitFor();
    }
    const save = form.getByRole("button", { name: "Save settings" });
    const profile = form.getByRole("textbox", { name: "Hermes manager profile" });
    const display = form.getByRole("checkbox", { name: "Present contextual cards automatically" });
    const status = form.getByRole("status");
    const inWorkspace = (node) => {
      const main = document.querySelector("main");
      const bounds = node.getBoundingClientRect();
      const viewport = main.getBoundingClientRect();
      const composer = document.querySelector("praxis-command-bar form").getBoundingClientRect();
      return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom && bounds.bottom <= composer.top
        && main.scrollWidth <= main.clientWidth;
    };
    assert.equal(await save.evaluate(inWorkspace), true);
    assert.equal(await profile.inputValue(), "existing-manager");
    await capture(page, "settings-portable-" + viewport.width);

    const originalReports = await page.evaluate(() => window.settingsFixture.reports);
    await profile.fill("portable-manager");
    await display.press("Space");
    await save.press("Enter");
    await status.getByText("Settings saved.").waitFor();
    const saved = await page.evaluate(() => window.settingsFixture);
    assert.equal(saved.manager.profile, "portable-manager");
    assert.equal(saved.display.autoPresent, false);
    assert.equal(saved.worker.model, "fixture-worker");
    assert.deepEqual(saved.reports, originalReports);

    await profile.fill("INVALID PROFILE");
    await save.press("Enter");
    await status.getByText("Check Hermes manager profile.").waitFor();
    assert.equal(await status.evaluate(inWorkspace), true);
    assert.equal(await profile.evaluate(inWorkspace), true);
    assert.equal(await profile.evaluate(node => node === document.activeElement), true);
    assert.equal(await profile.getAttribute("aria-invalid"), "true");
    assert.equal(await form.getByRole("textbox", { name: "Hermes manager profile", exact: true }).count(), 1);
    const help = form.locator("#settings-correction");
    assert.equal(await profile.getAttribute("aria-describedby"), "settings-correction");
    assert.match(await help.innerText(), /lowercase.*hyphen/i);
    assert.equal(await profile.inputValue(), "INVALID PROFILE");
    assert.equal(await page.evaluate(() => window.settingsFixture.manager.profile), "portable-manager");
    assert.equal(await page.evaluate(() => window.saveAttempts), 1);
    await capture(page, "settings-invalid-" + viewport.width);
    await profile.fill("still invalid");
    await form.locator("[name=managerProfile][aria-invalid=true]").waitFor();
    assert.match(await help.innerText(), /lowercase/);
    await profile.fill("valid-again");
    await help.waitFor({ state: "hidden" });
    for (const [name, invalid, correction, pattern] of [
      ["profiles", "profile_ok, one..two", "one, two", /lowercase/i],
      ["profiles", Array(21).fill("a").join(","), "one, two", /20/],
      ["managerModel", "invalid value", "valid:model", /model/i],
      ["workerModel", "/invalid", "worker/model", /model/i],
      ["maxTaskTokens", "1.5", "12", /whole number/i],
      ["maxTaskTokens", "0", "12", /whole number/i],
      ["maxTaskUsd", "-2", "0.5", /zero/i],
    ]) {
      const field = form.locator("[name=" + name + "]");
      await field.fill(invalid);
      await save.press("Enter");
      await form.locator("[name=" + name + "][aria-invalid=true]").waitFor();
      assert.equal(await field.evaluate(node => node === document.activeElement), true);
      assert.equal(await field.evaluate(inWorkspace), true);
      assert.match(await help.innerText(), pattern);
      assert.equal(await page.evaluate(() => window.saveAttempts), 1);
      if (name === "maxTaskTokens") {
        await field.fill("-1");
        await form.locator("[name=maxTaskTokens][aria-invalid=true]").waitFor();
        assert.match(await help.innerText(), /whole number/);
      }
      await field.fill(correction);
      await help.waitFor({ state: "hidden" });
    }
    await save.press("Enter");
    await status.getByText("Settings saved.").waitFor();
    assert.equal(await page.evaluate(() => window.saveAttempts), 2);
    assert.equal(await page.evaluate(() => window.settingsFixture.manager.profile), "valid-again");
    assert.deepEqual(await page.evaluate(() => window.settingsFixture.budgets), { maxTaskTokens: 12, maxTaskUsd: 0.5 });
    await page.evaluate(() => { window.rejectSave = true; });
    await profile.fill("unsupported-build");
    await save.press("Enter");
    await status.getByText("Check the portable settings values.").waitFor();
    assert.equal(await profile.inputValue(), "unsupported-build");
    assert.equal(await page.evaluate(() => window.settingsFixture.manager.profile), "valid-again");
  });
}

test("Workspace Settings choose a root, keep a decline, and restore the selected workspace", async (t) => {
  const page = await open(t, { width: 360, height: 620 }, "settings-workspace-registry", "#/settings", {
    initialize: `(${installSettingsFixture.toString()})(); (${installWorkspaceRegistryFixture.toString()})();`,
  });
  await page.getByRole("form", { name: "Portable settings" }).waitFor();
  const openWorkspaces = page.getByRole("button", { name: "Manage workspaces" });
  assert.equal(await openWorkspaces.isVisible(), true, "Settings must offer workspace preferences");
  await openWorkspaces.press("Enter");
  const panel = page.getByRole("region", { name: "Workspaces" });
  const name = panel.getByRole("textbox", { name: "Workspace name" });
  const root = panel.getByRole("textbox", { name: "Workspace folder" });
  const scope = panel.getByRole("combobox", { name: "Scope" });
  const create = panel.getByRole("button", { name: "Create workspace" });
  assert.equal(await root.inputValue(), "/fixture/workspace");
  await panel.getByRole("button", { name: "Choose folder" }).press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll("#workspace-preferences input")]
    .some(({ value }) => value === "/fixture/selected"));
  assert.equal(await root.inputValue(), "/fixture/selected");
  await name.fill("Work");
  await scope.selectOption("work");
  await root.fill("indeterminate");
  await create.press("Enter");
  await panel.getByText("Choose a writable folder.", { exact: true }).waitFor();
  await root.fill("/fixture/selected");
  await create.press("Enter");
  await panel.getByText("/fixture/selected/praxis/knowledge", { exact: true }).waitFor();
  await panel.getByText("Unavailable", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Defer repository selection" }).press("Enter");
  await panel.getByText("Skipped", { exact: true }).waitFor();

  await name.fill("Personal");
  await scope.selectOption("personal");
  await root.fill("/fixture/personal");
  await create.press("Enter");
  await panel.getByText("/fixture/personal/praxis/knowledge", { exact: true }).waitFor();
  await page.reload();
  await openWorkspaces.press("Enter");
  await panel.getByText("/fixture/personal/praxis/knowledge", { exact: true }).waitFor();
  await panel.getByRole("combobox", { name: "Active workspace" }).selectOption({ label: "Work" });
  await panel.getByText("Skipped", { exact: true }).waitFor();
  assert.equal(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  await capture(page, "settings-workspace-registry");
});

test("workspace relocation shows the exact plan and fences repeated decisions until the host settles", async (t) => {
  function relocationFixture() {
    const source = "/fixture/existing-checkout";
    const destination = "/fixture/workspace/repos/personal/fixture";
    const repositories = [{ id: "repo_fixture", name: "Fixture", alias: "fixture", checkouts: [{ id: "checkout_fixture", path: source }] }];
    const invoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
    const fixture = window.relocationFixture = { calls: [], release: null, revoked: false };
    let plan = null;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command !== "workspace_relocation") return invoke(command, args);
      if (fixture.revoked) throw { code: "denied", message: "Workspace access expired." };
      fixture.calls.push(structuredClone(args.request));
      const { action, data } = args.request;
      if (action === "read") return { stage: "registry", data: { repositories, plans: plan ? [plan] : [] } };
      if (action === "plan") {
        plan = {
          ...data, planId: "rel_fixture", digest: "a".repeat(64), name: "Fixture", alias: "fixture", source, destination,
          revision: "b".repeat(40), branch: "refs/heads/trunk", linked: false, worktrees: [], submodules: [],
          references: ["Praxis repository alias and registered checkout path"], activeWork: [], blockers: [],
          status: "review", message: null,
        };
      } else if (action === "decide") {
        await new Promise((resolve) => { fixture.release = resolve; });
        plan = { ...plan, status: "skipped", message: "The original checkout is still registered." };
      }
      return { stage: "plan", data: plan };
    };
  }
  const page = await open(t, { width: 400, height: 680 }, "settings-relocation-review", "#/settings", {
    initialize: `(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})(); (${relocationFixture})();`,
  });
  await page.getByRole("button", { name: "Manage workspaces" }).click();
  const workspaces = page.getByRole("region", { name: "Workspaces", exact: true });
  await workspaces.getByRole("textbox", { name: "Workspace name" }).fill("Disposable workspace");
  await workspaces.getByRole("button", { name: "Create workspace" }).click();
  const toggle = workspaces.getByRole("button", { name: "Relocate a checkout" });
  await toggle.waitFor();
  assert.deepEqual(await page.evaluate(() => window.relocationFixture.calls), []);
  await toggle.press("Enter");
  const relocation = workspaces.getByRole("region", { name: "Checkout relocation" });
  await relocation.getByLabel("Registered checkout").selectOption("checkout_fixture");
  await relocation.getByRole("button", { name: "Review move" }).press("Enter");
  const review = relocation.getByRole("heading", { name: "Move plan for Fixture" });
  await review.waitFor();
  assert.equal(await review.evaluate((node) => document.activeElement === node), true);
  assert.equal(await relocation.getByText("/fixture/existing-checkout", { exact: true }).count(), 1);
  await relocation.getByText("/fixture/workspace/repos/personal/fixture", { exact: true }).waitFor();
  await relocation.getByText("Praxis repository alias and registered checkout path", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.relocationFixture.calls.map(({ action }) => action)), ["read", "plan"]);
  await capture(page, "settings-relocation-review");

  const skip = relocation.getByRole("button", { name: "Leave in place" });
  await skip.press("Enter");
  await page.waitForFunction(() => Boolean(window.relocationFixture.release));
  await skip.and(page.locator("button:disabled")).waitFor();
  assert.equal(await skip.isDisabled(), true);
  assert.equal(await relocation.getByRole("button", { name: "Move checkout" }).isDisabled(), true);
  assert.equal(await workspaces.getByRole("combobox", { name: "Active workspace" }).isDisabled(), true);
  await skip.press("Enter");
  await skip.dispatchEvent("click");
  const decisions = await page.evaluate(() => window.relocationFixture.calls.filter(({ action }) => action === "decide"));
  assert.deepEqual(decisions, [{ action: "decide", data: {
    id: "workspace_1", planId: "rel_fixture", digest: "a".repeat(64), choice: "leave_in_place",
  } }]);
  await page.evaluate(() => window.relocationFixture.release());
  await relocation.getByText("The original checkout is still registered.", { exact: true }).waitFor();
  assert.equal(await workspaces.getByRole("combobox", { name: "Active workspace" }).isEnabled(), true);
  assert.equal(await relocation.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  await page.evaluate(() => { window.relocationFixture.revoked = true; });
  await relocation.getByRole("button", { name: "Reload relocation status" }).click();
  await workspaces.getByRole("form", { name: "Open workspace preferences" }).waitFor();
  assert.equal(await review.count(), 0);
});

for (const reconnect of [false, true]) {
  const caseName = reconnect ? "across managed reconnect" : "after managed access is lost";
  test("Workspace Settings discards an old onboarding response " + caseName, async (t) => {
    const page = await open(t, { width: 1280, height: 800 }, "workspace-late-authorization-" + reconnect, "#/settings", {
      initialize: `(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})(); (${installWorkspaceAuthorizationFixture})();`,
    });
    await page.getByRole("button", { name: "Manage workspaces" }).click();
    const panel = page.getByRole("region", { name: "Workspaces" });
    await panel.getByRole("textbox", { name: "Workspace name" }).fill("Disposable workspace");
    await panel.getByRole("button", { name: "Create workspace" }).click();
    const previousKnowledge = panel.getByText("/fixture/workspace/praxis/knowledge", { exact: true });
    await previousKnowledge.waitFor();
    await panel.getByRole("button", { name: "Defer repository selection" }).click();
    await page.waitForFunction(() => window.workspaceAuthorizationFixture.pending);
    await page.evaluate(() => window.workspaceAuthorizationFixture.revoke());
    const unlock = panel.getByRole("form", { name: "Open workspace preferences" });
    await unlock.waitFor();
    assert.equal(await previousKnowledge.count(), 0);

    const currentKnowledge = panel.getByText("/fixture/reconnected/praxis/knowledge", { exact: true });
    if (reconnect) {
      await page.evaluate(() => window.workspaceAuthorizationFixture.reconnect());
      await currentKnowledge.waitFor();
    }
    await page.evaluate(async () => {
      window.workspaceAuthorizationFixture.release();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await previousKnowledge.count(), 0, "A result from the revoked session must not republish workspace locations.");
    assert.equal(await currentKnowledge.isVisible(), reconnect);
    assert.equal(await unlock.isVisible(), !reconnect);
  });
}

test("Workspace Settings accepts explicit operator access after managed access is lost", async (t) => {
  const page = await open(t, { width: 1280, height: 800 }, "workspace-manual-after-device", "#/settings", {
    initialize: `(${installSettingsFixture})(); (${installWorkspaceRegistryFixture})(); (${installWorkspaceAuthorizationFixture})();`,
  });
  await page.getByRole("button", { name: "Manage workspaces" }).click();
  const panel = page.getByRole("region", { name: "Workspaces" });
  await panel.getByRole("textbox", { name: "Workspace name" }).fill("Disposable workspace");
  await panel.getByRole("button", { name: "Create workspace" }).click();
  const knowledge = panel.getByText("/fixture/workspace/praxis/knowledge", { exact: true });
  await knowledge.waitFor();

  await page.evaluate(() => window.workspaceAuthorizationFixture.revoke());
  const unlock = panel.getByRole("form", { name: "Open workspace preferences" });
  await unlock.waitFor();
  assert.equal(await knowledge.count(), 0);
  await unlock.getByLabel("Operator token").fill("fixture-operator-manual");
  await unlock.getByRole("button", { name: "Open workspace preferences" }).press("Enter");
  await page.waitForFunction(() => window.workspaceAuthorizationFixture.manualUnlocks === 1);
  await knowledge.waitFor();
  assert.equal(await unlock.count(), 0);
});
