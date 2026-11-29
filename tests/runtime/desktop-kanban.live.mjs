import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { OperationalStore } from "@praxis/state";
import { desktopManagerConnection, desktopPackageRoot, enter, eventually, startDesktop, tab } from "./desktop-fixture.mjs";

const execute = promisify(execFile);
const title = "Native Hermes board desktop fixture";
const boardStatus = "#kanban-status";
const details = "#kanban-task-details[open]";
const detailStatus = "#kanban-task-status";
const issue = details + ' [aria-label="Open fixture/project#42 in the browser"]';

async function command(desktop, value) {
  const control = await desktop.element('[aria-label="Command"]');
  await control.click();
  await control.clear();
  await control.type(value + enter);
}

async function unlockBoard(desktop, token) {
  const input = await desktop.element('form[aria-label="Open Kanban"] input[type="password"]');
  await input.type(token + enter);
}

async function linkByKeyboard(desktop, value) {
  const input = await desktop.element(details + ' input[placeholder="owner/repo#42"]');
  await input.click();
  await input.clear();
  await input.type(value + tab);
  assert.equal(await desktop.execute("return document.activeElement.textContent.trim()"), "Link issue");
  await (await desktop.element(details + ' button[type="submit"]')).type(enter);
}

test("the packaged Kanban follows live native states and saves one scoped GitHub issue", { timeout: 120_000 }, async (t) => {
  const executable = process.env.PRAXIS_HERMES_BIN;
  const packagePath = process.env.PRAXIS_DESKTOP_DEB;
  assert.ok(executable && packagePath && isAbsolute(packagePath),
    "Set PRAXIS_HERMES_BIN and absolute PRAXIS_DESKTOP_DEB.");
  const directory = await mkdtemp(join(tmpdir(), "praxis-native-kanban-"));
  const home = join(directory, ".hermes");
  const database = join(directory, "state.sqlite");
  const bin = join(directory, "bin");
  const installed = desktopPackageRoot(packagePath, directory);
  const binary = join(installed, "usr/bin/praxis-desktop");
  const operator = randomBytes(32).toString("base64url");
  const providerKey = randomBytes(32).toString("base64url");
  const providerCalls = [];
  const env = {
    PATH: process.env.PATH, HOME: directory, HERMES_HOME: home,
    HERMES_DISABLE_LAZY_INSTALLS: "1", HERMES_NO_SYSTEMD: "1", TERM: "dumb",
  };
  const provider = createServer((request, response) => {
    const authorized = request.headers.authorization === "Bearer " + providerKey;
    providerCalls.push({ path: request.url, method: request.method, authorized });
    if (!authorized || request.method !== "GET" || request.url !== "/repos/fixture/project/issues/42") {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      number: 42, html_url: "https://github.com/fixture/project/issues/42",
    }));
  });
  let desktop;
  t.after(async () => {
    try {
      await desktop?.close();
    } finally {
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  await mkdir(home);
  await mkdir(bin);
  await writeFile(join(bin, "gio"), [
    "#!/bin/sh",
    '[ "$1" = open ] && [ "$#" = 2 ] || exit 2',
    '[ -z "$PRAXIS_GITHUB_TOKEN" ] || exit 3',
    'printf "%s\\n" "$2" > "$HOME/opened-issue.txt"',
    "",
  ].join("\n"), { mode: 0o700 });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");

  const cli = (...args) => execute(executable, ["kanban", "--board", "default", ...args], { env, timeout: 15_000 });
  const version = await execute(executable, ["--version"], { env, timeout: 10_000 });
  t.diagnostic(version.stdout.split("\n").filter((line) => /^(Hermes Agent|Python:)/.test(line)).join("\n"));
  await cli("init");
  const { id, status } = JSON.parse((await cli("create", title, "--assignee", "default", "--json")).stdout);
  assert.equal(status, "ready");
  assert.match(id, /^t_[a-f0-9]+$/);
  const otherTitle = "Second desktop fixture task";
  const { id: otherId } = JSON.parse((await cli("create", otherTitle, "--assignee", "default", "--json")).stdout);

  const desktopEnv = {
    ...env,
    ...await desktopManagerConnection(t, directory, database),
    PATH: bin + ":" + env.PATH,
    XDG_CACHE_HOME: join(directory, ".cache"),
    XDG_CONFIG_HOME: join(directory, ".config"),
    XDG_DATA_HOME: join(directory, ".local", "share"),
    PRAXIS_CONFIG_FILE: join(directory, "settings.json"),
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
  };
  const boardEnv = {
    ...desktopEnv,
    PRAXIS_KANBAN_HERMES_BIN: executable,
    PRAXIS_KANBAN_HERMES_HOME: home,
    PRAXIS_KANBAN_DATABASE: database,
  };
  desktop = await startDesktop(binary, { environment: {
    ...boardEnv,
    PRAXIS_GITHUB_TOKEN: providerKey,
    PRAXIS_GITHUB_API_ORIGIN: "http://127.0.0.1:" + provider.address().port,
  } });
  assert.equal((await desktop.handles()).length, 1);
  assert.equal(await desktop.execute("return location.protocol"), "tauri:");
  const wry = desktop.capabilities.browserVersion;
  await desktop.resize(390, 700);
  await command(desktop, "/k");
  await desktop.waitForText("h1", "Kanban");
  await unlockBoard(desktop, "invalid-operator-proof-01234567890123");
  await desktop.waitForText(boardStatus, /operator credential is required/i);
  assert.deepEqual(providerCalls, []);
  await unlockBoard(desktop, operator);

  const card = (nativeStatus) => '[data-status="' + nativeStatus + '"] [data-native-id="' + id + '"]';
  const cardTrigger = (nativeStatus) => card(nativeStatus) + ' button[aria-haspopup="dialog"]';
  const waitForDisplayedTitle = (selector, expected) => eventually(() => desktop.execute(
    "const title = document.querySelector(arguments[0]); return !!title?.getClientRects().length && title.textContent.trim() === arguments[1]",
    selector, expected,
  ), "The native task title did not render.");
  const showDetails = async (selector, expected = title) => {
    await (await desktop.element(selector)).type(enter);
    await waitForDisplayedTitle(details + " h2", expected);
  };
  const closeDetails = async (focusTarget) => {
    await (await desktop.element(details + ' [aria-label="Close task details"]')).type(enter);
    await eventually(() => desktop.execute("return !document.querySelector(arguments[0])", details), "Task details did not close.");
    await eventually(() => desktop.execute("return document.activeElement.matches(arguments[0])", focusTarget),
      "Closing details did not restore focus to the selected native task.");
  };
  await waitForDisplayedTitle(cardTrigger("ready"), title);
  assert.equal(await desktop.execute("return window.innerWidth"), 390);
  assert.equal(await desktop.execute("return getComputedStyle(document.querySelector('praxis-kanban-board .board')).display"),
    "grid", "the packaged WebView must apply Angular component styles");
  assert.equal(await desktop.execute("return getComputedStyle(document.querySelector('praxis-shell')).display"),
    "grid", "the packaged shell must retain its grid layout");
  assert.equal(await desktop.execute("return document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth"), true);
  assert.equal(await desktop.execute("return document.querySelectorAll('[data-status=ready] .count')[0].textContent.trim()"), "2");
  await showDetails(cardTrigger("ready"));
  await desktop.waitForText(details + " .state", /ready/i);
  assert.equal(await desktop.execute("return document.activeElement.getAttribute('aria-label')"), "Close task details");
  await linkByKeyboard(desktop, "invalid-input");
  await desktop.waitForText(detailStatus, /owner\/repo#42/i);
  assert.deepEqual(providerCalls, []);
  await linkByKeyboard(desktop, "fixture/project#42");
  await desktop.waitForText(issue, "fixture/project#42");
  await linkByKeyboard(desktop, "invalid-input");
  await desktop.waitForText(detailStatus, /owner\/repo#42/i);
  await desktop.waitForText(issue, "fixture/project#42");
  await linkByKeyboard(desktop, "fixture/project#43");
  await desktop.waitForText(detailStatus, /not authorize/i);
  await desktop.waitForText(issue, "fixture/project#42");
  await linkByKeyboard(desktop, "fixture/project#42");
  await desktop.waitForText(detailStatus, "GitHub issue linked.");

  await (await desktop.element(issue)).type(enter);
  await desktop.waitForText(detailStatus, "GitHub issue opened in the browser.");
  assert.equal((await readFile(join(directory, "opened-issue.txt"), "utf8")).trim(),
    "https://github.com/fixture/project/issues/42");
  assert.equal((await desktop.handles()).length, 1);

  await cli("block", id, "Isolated fixture transition");
  await (await desktop.element(details + " button.refresh")).type(enter);
  await desktop.waitForText(details + " .state", /blocked/i);
  await desktop.waitForText(issue, "fixture/project#42");
  const evidence = process.env.PRAXIS_DESKTOP_EVIDENCE_DIR;
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await desktop.screenshot(join(evidence, "kanban-task-detail-390x700.png"));
  }
  await closeDetails(cardTrigger("blocked"));
  assert.equal(await desktop.execute("return document.querySelector('.board').scrollWidth > document.querySelector('.board').clientWidth"),
    true, "the narrow board should contain its own horizontal scroll");
  assert.equal(await desktop.execute("return document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth"), true);
  if (evidence) await desktop.screenshot(join(evidence, "kanban-390x700.png"));

  await cli("unblock", id);
  await (await desktop.element("#kanban-refresh")).click();
  await desktop.waitForText(card("ready") + " .issue", "fixture/project#42");
  const other = '[data-native-id="' + otherId + '"] button[aria-haspopup="dialog"]';
  await showDetails(other, otherTitle);
  assert.equal(await desktop.execute("return !document.querySelector(arguments[0])", issue), true);
  await closeDetails(other);
  assert.deepEqual(providerCalls, [
    { path: "/repos/fixture/project/issues/42", method: "GET", authorized: true },
    { path: "/repos/fixture/project/issues/43", method: "GET", authorized: true },
  ]);
  const store = new OperationalStore(database);
  try {
    const rows = store.eventsOfKind("task.issue_linked");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].details.issue, { provider: "github", repository: "fixture/project", number: 42 });
  } finally {
    store.close();
  }
  await desktop.close();
  desktop = await startDesktop(binary, { environment: boardEnv });
  await command(desktop, "/kanban");
  await unlockBoard(desktop, operator);
  await desktop.waitForText("#kanban-provider", /GitHub issue linking is unavailable/);
  await showDetails(cardTrigger("ready"));
  await desktop.waitForText(issue, "fixture/project#42");
  await desktop.waitForText(details + " section p", /GitHub issue linking is unavailable/);
  assert.equal(await desktop.execute("return !document.querySelector(arguments[0])", details + " form"), true);
  await desktop.close();
  desktop = await startDesktop(binary, { environment: desktopEnv });
  await command(desktop, "/kanban");
  await desktop.waitForText(boardStatus, /Configure the local Hermes board/);
  const webkit = execFileSync("pkg-config", ["--modversion", "webkit2gtk-4.1"], { encoding: "utf8" }).trim();
  t.diagnostic("Linux x64 Wry " + wry + " / WebKitGTK " + webkit
    + ". Keyboard task details and issue linking, focus after a native lane change, contained board scrolling,"
    + " provider and operator denial, exact durable retry, native board transitions,"
    + " verified opener isolation, and missing setup/provider states passed.");
});
