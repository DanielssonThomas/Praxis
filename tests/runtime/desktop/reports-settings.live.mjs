import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { defaultSettings, readSettings, saveSettings } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";
import { populateReports } from "../../fixtures/reports.mjs";
import { desktopManagerConnection, desktopPackageRoot, enter, eventually, startDesktop } from "./fixture.mjs";

const up = "\uE013";
const portableForm = 'form[aria-label="Portable settings"]';
const reportUnlock = 'form[aria-label="Open reports"]';
const preferences = 'form[aria-label="Report preferences"]';

async function fixture(t, managerProfile) {
  const deb = process.env.PRAXIS_DESKTOP_DEB;
  assert.ok(deb && isAbsolute(deb), "Set PRAXIS_DESKTOP_DEB to the absolute development package path.");
  const directory = await mkdtemp(join(tmpdir(), "praxis-desktop-reports-settings-"));
  const home = join(directory, "home");
  const config = join(home, ".config");
  const downloads = join(home, "Downloads");
  const settings = join(config, "praxis", "settings.json");
  const database = join(directory, "operations.sqlite");
  const token = randomBytes(24).toString("hex");
  let app;
  async function close() {
    const previous = app;
    app = undefined;
    await previous?.close();
  }
  t.after(async () => {
    try {
      await close();
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
  await mkdir(config, { recursive: true });
  await mkdir(downloads, { recursive: true });
  await writeFile(join(config, "user-dirs.dirs"), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n');
  const installed = desktopPackageRoot(deb, directory);
  const environment = Object.fromEntries(Object.keys(process.env)
    .filter((name) => name.startsWith("PRAXIS_"))
    .map((name) => [name, undefined]));
  Object.assign(environment, {
    ...await desktopManagerConnection(t, directory, database, managerProfile),
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    PRAXIS_CONFIG_FILE: settings,
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(token).digest("hex"),
  });
  const open = async () => {
    app = await startDesktop(join(installed, "usr/bin/praxis-desktop"), { environment });
    assert.equal((await app.handles()).length, 1);
    await app.waitForManagerEntry();
    return app;
  };
  return { open, close, settings, database, token, downloads };
}

async function navigate(app, route) {
  const command = await app.element('[aria-label="Command"]');
  await command.clear();
  await command.type(`/${route.toLowerCase()}${enter}`);
  await app.waitForText("h1", route);
}

async function setInput(app, selector, value) {
  const input = await app.element(selector);
  await input.clear();
  await input.type(value);
}

async function assertNarrow(app) {
  await app.resize(360, 620);
  await eventually(() => app.execute(`
    const main = document.querySelector("main");
    const composer = document.querySelector("praxis-command-bar form");
    return window.innerWidth === 360 && window.innerHeight === 620 && main.scrollWidth <= main.clientWidth
      && main.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top;
  `), "The rendered desktop view did not fit its narrow viewport.");
  assert.equal(await app.execute(`
    const shell = document.querySelector("praxis-shell");
    const nonce = shell.getAttribute("ngCspNonce");
    const authenticatedStyle = [...document.querySelectorAll("style")].some((style) => style.nonce === nonce);
    return !!nonce && nonce !== "__TAURI_STYLE_NONCE__" && authenticatedStyle && getComputedStyle(shell).display === "grid";
  `), true, "The packaged WebKit must apply Tauri-nonced Angular component styles.");
}

async function customizeReports(app, expanded = true) {
  const toggle = '[aria-controls="report-customization"]';
  await (await app.element(toggle)).type(enter);
  await eventually(() => app.execute("return document.querySelector(arguments[0])?.getAttribute('aria-expanded') === arguments[1]",
    toggle, String(expanded)), "Keyboard activation did not change report customization.");
}

async function capture(app, name) {
  const evidence = process.env.PRAXIS_DESKTOP_EVIDENCE_DIR;
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await app.screenshot(join(evidence, name));
}

test("packaged Settings edits an existing portable file, rejects invalid settings and restores them after restart", {
  timeout: 90_000,
}, async (t) => {
  const initial = defaultSettings();
  initial.manager.profile = "existing-manager";
  initial.worker.model = "legacy-worker";
  const { open, close, settings } = await fixture(t, initial.manager.profile);
  await saveSettings(settings, initial);
  let app = await open();
  await navigate(app, "Settings");
  await eventually(() => app.execute("return !!document.querySelector(arguments[0])", portableForm),
    "The packaged Settings page did not open the portable editor after reading the local host.");
  await eventually(() => app.execute("return document.querySelector('[name=managerProfile]')?.value === 'existing-manager'"),
    "The desktop editor did not read the existing settings.");
  await assertNarrow(app);
  assert.equal(await app.execute(`
    const save = document.querySelector('praxis-settings button[type=submit]').getBoundingClientRect();
    const main = document.querySelector("main").getBoundingClientRect();
    return save.top >= main.top && save.bottom <= main.bottom;
  `), true, "Save settings is visible in the narrow workspace before scrolling.");
  await setInput(app, "[name=managerModel]", "desktop-manager-model");
  await (await app.element("[name=autoPresent]")).click();
  await (await app.element(`${portableForm} button[type=submit]`)).click();
  await app.waitForText(`${portableForm} [role=status]`, "Settings saved.");
  assert.equal((await readSettings(settings)).manager.model, "desktop-manager-model");
  assert.equal((await readSettings(settings)).worker.model, "legacy-worker");
  assert.equal((await readSettings(settings)).display.autoPresent, false);
  await capture(app, "settings-saved-narrow.png");

  await setInput(app, "[name=managerProfile]", "INVALID PROFILE");
  await (await app.element(`${portableForm} button[type=submit]`)).click();
  await app.waitForText(`${portableForm} [role=status]`, "Check Hermes manager profile.");
  assert.equal((await readSettings(settings)).manager.profile, "existing-manager");
  assert.doesNotMatch(await readFile(settings, "utf8"), /INVALID PROFILE|operatorToken|apiKey/);
  assert.equal(await app.execute(`
    const input = document.activeElement;
    return input?.name === 'managerProfile' && input.getAttribute('aria-invalid') === 'true'
      && document.getElementById(input.getAttribute('aria-describedby'))?.textContent.includes('lowercase');
  `), true, "The editor focuses the invalid field and explains the correction.");
  await capture(app, "settings-validation-narrow.png");

  await close();
  app = await open();
  await navigate(app, "Settings");
  await eventually(() => app.execute("return document.querySelector('[name=managerModel]')?.value === 'desktop-manager-model'"),
    "The saved setting did not survive a desktop restart.");
  assert.equal(await app.execute("return document.querySelector('[name=autoPresent]').checked"), false);
  await assertNarrow(app);
  await capture(app, "settings-reopened-narrow.png");
});

test("packaged Reports charts operational values, scopes export, and clears history without deleting audit records", {
  timeout: 90_000,
}, async (t) => {
  const { open, close, settings, database, token, downloads } = await fixture(t);
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const store = new OperationalStore(database);
  populateReports(store, day);
  const auditsBefore = store.eventsOfKind("usage.observed").length;
  store.close();
  let app = await open();
  await navigate(app, "Reports");
  assert.equal(await app.execute("return !!document.querySelector(arguments[0])", reportUnlock), true,
    "The packaged Reports page should offer scoped operator unlock.");
  assert.equal(await app.execute("return document.querySelector('canvas') === null"), true);
  await setInput(app, `${reportUnlock} [name=operatorToken]`, "x".repeat(48));
  await (await app.element(`${reportUnlock} button[type=submit]`)).click();
  await app.waitForText("praxis-reports [data-reports-status]", /credential.*(denied|refused|rejected)/i);
  await setInput(app, `${reportUnlock} [name=operatorToken]`, token);
  await (await app.element(`${reportUnlock} button[type=submit]`)).click();

  await app.waitForText('[data-metric="tokens"] [data-chart-summary]', /20 on/);
  await app.waitForText('[data-metric="costUsd"] [data-chart-summary]', /0 on/);
  await eventually(() => app.execute(`
    const canvas = document.querySelector('[data-metric="tokens"] canvas');
    if (!canvas?.width) return false;
    return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((v) => v !== 0);
  `), "The bundled Chart.js did not draw the token chart.");
  assert.equal(await app.execute("return document.querySelector('[data-report-export]').disabled"), true);
  await assertNarrow(app);
  await app.execute("document.querySelector('[name=reportRange]').focus()");
  await (await app.element("[name=reportRange]")).type(up + enter);
  await eventually(() => app.execute('return document.querySelector(\'[data-metric="tokens"] canvas\')?.getAttribute("aria-label")?.includes("7 days")'),
    "The keyboard range change did not redraw the 7-day chart.");
  await app.execute("document.querySelector('[data-metric=tokens] canvas').scrollIntoView({block:'center'})");
  await capture(app, "reports-measured-narrow.png");

  await customizeReports(app);
  await (await app.element(`${preferences} [name=allowExport]`)).click();
  await (await app.element(`${preferences} [name=allowClearHistory]`)).click();
  await (await app.element(`${preferences} [name=metric_interventions]`)).click();
  await app.execute("document.querySelector('[name=retentionDays]').focus()");
  await (await app.element("[name=retentionDays]")).type(up + up + enter);
  await (await app.element(`${preferences} button[type=submit]`)).click();
  await app.waitForText("praxis-reports [data-reports-status]", "Report preferences saved.");
  const configured = (await readSettings(settings)).reports;
  assert.equal(configured.retentionDays, 7);
  assert.equal(configured.visibleMetrics.includes("interventions"), false);
  assert.equal(configured.allowExport, true);
  const preview = await app.element(`${preferences} [name=metric_taskMinutes]`);
  await preview.click();
  assert.equal(await app.execute("return document.querySelector('[data-report-export]').disabled"), false);
  await (await app.element("[data-report-export]")).click();
  const exportFile = await eventually(() => readFile(join(downloads, "praxis-report.json"), "utf8").catch(() => false),
    "The packaged export never reached the Downloads folder.");
  const report = JSON.parse(exportFile);
  assert.equal(report.days, 7);
  const row = report.buckets.find(({ day: date }) => date === day);
  assert.equal(row.metrics.tokens, 20);
  assert.equal(row.metrics.costUsd, 0);
  assert.equal("interventions" in row.metrics, false);
  assert.equal("taskMinutes" in row.metrics, false);
  assert.equal((await readSettings(settings)).reports.visibleMetrics.includes("taskMinutes"), true);
  assert.ok(report.buckets.some(({ metrics }) => metrics.tokens === null));
  await capture(app, "reports-export-narrow.png");
  await preview.click();

  async function changeCollection(enabled) {
    await (await app.element(`${preferences} [name=collectionEnabled]`)).click();
    await (await app.element(`${preferences} button[type=submit]`)).click();
    await app.waitForText("praxis-reports [data-reports-status]", "Report preferences saved.");
    assert.equal((await readSettings(settings)).reports.collectionEnabled, enabled);
  }
  await changeCollection(false);
  assert.equal(await app.execute(`
    const reports = document.querySelector("praxis-reports");
    return reports.textContent.includes("Report collection is paused.")
      && reports.querySelector("canvas") === null && reports.querySelector("[data-report-export]").disabled;
  `), true);
  await changeCollection(true);
  await app.waitForText('[data-metric="tokens"] [data-chart-summary]', /20 on/);

  await customizeReports(app, false);
  await app.execute("document.querySelector('[data-report-clear]').scrollIntoView({block:'center'})");
  await (await app.element("[data-report-clear]")).click();
  const keep = '#report-clear-confirmation button:first-of-type';
  await eventually(() => app.execute("return document.activeElement === document.querySelector(arguments[0])", keep),
    "The history confirmation did not focus Keep history.");
  await (await app.element(keep)).type("\uE00C");
  assert.equal(await app.execute("return document.activeElement === document.querySelector('[data-report-clear]')"), true);
  assert.equal((await readSettings(settings)).reports.clearedBefore, undefined);
  await (await app.element("[data-report-clear]")).click();
  await (await app.element("[data-confirm-report-clear]")).click();
  await app.waitForText("praxis-reports [data-reports-status]", "Report history cleared.");
  await app.waitForText('[data-metric="tokens"] [data-chart-summary]', "No measurements in this range.");
  const audit = new OperationalStore(database);
  assert.equal(audit.eventsOfKind("usage.observed").length, auditsBefore);
  audit.close();
  const persisted = (await readSettings(settings)).reports;
  assert.ok(persisted.clearedBefore);

  const lock = await app.element("[data-report-lock]");
  await lock.click();
  await app.element(reportUnlock);
  assert.equal(await app.execute("return document.querySelector('praxis-reports canvas') === null"), true);

  await navigate(app, "Settings");
  await eventually(() => app.execute("return !!document.querySelector('[name=managerProfile]')"),
    "Settings did not load after changing report preferences.");
  await (await app.element(`${portableForm} button[type=submit]`)).click();
  await app.waitForText(`${portableForm} [role=status]`, "Settings saved.");
  assert.deepEqual((await readSettings(settings)).reports, persisted);
  await close();
  app = await open();
  await navigate(app, "Reports");
  await setInput(app, `${reportUnlock} [name=operatorToken]`, token);
  await (await app.element(`${reportUnlock} button[type=submit]`)).click();
  await app.waitForText('[data-metric="tokens"] [data-chart-summary]', "No measurements in this range.");
  assert.equal(await app.execute("return document.querySelector('[name=reportRange]').value"), "7");
  await customizeReports(app);
  assert.equal(await app.execute("return document.querySelector('[name=retentionDays]').value"), "7");
  await capture(app, "reports-cleared-reopened.png");
});

test("packaged Settings reviews an isolated MCP pairing and revokes it after restart", { timeout: 90_000 }, async t => {
  const { open, close, database, token, downloads, settings } = await fixture(t, "praxis-manager");
  await saveSettings(settings, defaultSettings());
  const id = "workspace_" + randomUUID();
  const request = { name: "Desktop pairing", root: join(downloads, "Workspace"), kind: "personal", mode: "existing" };
  await mkdir(join(request.root, "praxis", "worktrees"), { recursive: true });
  const seed = new OperationalStore(database);
  let planner, reviewer;
  try {
    seed.workspaces.register(seed.workspaces.beginPreparation(request), {
      ...request, id, schemaVersion: 1, onboarding: { discovery: "ready", managerInit: "skipped" },
    });
    planner = seed.mcpClients.pair(id, randomBytes(32).toString("hex"), "Planner", ["read"]);
    const pending = seed.mcpClients.pair(id, randomBytes(32).toString("hex"), "Reviewer", ["read", "approve"]);
    reviewer = seed.mcpClients.update(id, pending.id, pending.version,
      { permissions: pending.requested, maxRequests: 2, expiresAt: Date.now() + 300_000 });
  } finally {
    seed.close();
  }
  async function unlocked() {
    const app = await open();
    await navigate(app, "Settings");
    await assertNarrow(app);
    await (await app.element('[aria-controls="workspace-preferences"]')).type(enter);
    const form = 'form[aria-label="Open workspace preferences"]';
    await setInput(app, form + " input[name=operatorToken]", token);
    await (await app.element(form + " button[type=submit]")).type(enter);
    await eventually(() => app.execute("return !!document.querySelector('#workspace-preferences select')"),
      "Workspace selection did not load after unlock.");
    return app;
  }
  let app = await unlocked();
  const dialog = "praxis-client-access dialog[open]";
  await app.waitForText(dialog + " h1", "Permissions for Planner");
  assert.equal(await app.execute("return document.querySelector(arguments[0]).textContent", dialog + " .verify code"), planner.code);
  await (await app.element(dialog + " .verify input")).click();
  const read = dialog + " .permission input";
  await app.execute("document.querySelector(arguments[0]).scrollIntoView({block:'center'})", read);
  await eventually(() => app.execute(`
    const input = document.querySelector(arguments[0]);
    const box = input.getBoundingClientRect();
    return input === document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  `, read), "The narrow review must scroll the selected permission clear of the footer.");
  await (await app.element(read)).click();
  await app.waitForText(dialog + " footer p", /Read.*1 request/);
  await capture(app, "client-access-review.png");
  await (await app.element(dialog + " footer button.primary")).type(enter);
  await app.waitForText(".client-settings [role=status]", "Planner permissions saved.");
  await close();

  app = await unlocked();
  await (await app.element(".client-settings button")).type(enter);
  await app.waitForText(dialog + " h1", "Manage connections");
  await (await app.element(dialog + " section button")).type(enter);
  await app.waitForText(dialog + " h1", "Permissions for Planner");
  await app.waitForText(dialog + " footer p", /Read.*1 request/);
  const revoke = dialog + " footer .buttons button:nth-child(2)";
  await app.waitForText(revoke, "Revoke access");
  await (await app.element(revoke)).type(enter);
  await app.waitForText(".client-settings [role=status]", "Planner access revoked.");
  await close();
  const check = new OperationalStore(database);
  try {
    const clients = check.mcpClients.list(id);
    assert.equal(clients.find(c => c.id === planner.id).status, "revoked");
    assert.deepEqual(clients.find(c => c.id === reviewer.id), reviewer);
    const audit = check.mcpClients.audit(id);
    assert.deepEqual(audit.filter(event => event.clientId === planner.id).map(event => event.event), ["revoke", "grant", "pair"]);
    assert.doesNotMatch(JSON.stringify(audit), /Planner|Reviewer|token|digest/i);
  } finally {
    check.close();
  }
});
