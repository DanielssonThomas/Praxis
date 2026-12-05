import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { OperationalStore } from "@praxis/state";
import { chromium } from "playwright";
import { eventually } from "./desktop-fixture.mjs";
import { providerFixture } from "./hermes-fixture.mjs";
import { policyInstalled } from "../../scripts/desktop-setup-policy.mjs";

const execute = promisify(execFile);

async function openDesktop(binary, environment) {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const app = spawn(binary, [], {
    cwd: dirname(binary),
    env: {
      ...environment,
      WEBVIEW2_USER_DATA_FOLDER: environment.WEBVIEW2_USER_DATA_FOLDER + "-" + randomUUID(),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  let browser;
  let launchProblem = "";
  app.on("error", (error) => { launchProblem = error.code ?? "spawn failed"; });
  app.stderr.on("data", (chunk) => { launchProblem = (launchProblem + chunk).slice(-1024); });
  async function close() {
    if (app.pid && app.exitCode === null) {
      const exited = once(app, "exit", { signal: AbortSignal.timeout(15_000) });
      // Helpers can exit during taskkill's enumeration. Require the app's own exit event separately.
      const stopped = execute(join(environment.SystemRoot, "System32", "taskkill.exe"),
        ["/PID", String(app.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }).catch(() => {});
      await Promise.all([stopped, exited]);
    }
    await browser?.close().catch(() => {});
  }
  try {
    const origin = `http://127.0.0.1:${port}`;
    const details = await eventually(async () => {
      if (app.exitCode !== null || launchProblem) throw new Error(`Praxis fixture launch failed (${app.exitCode}): ${launchProblem}`);
      return fetch(origin + "/json/version", { signal: AbortSignal.timeout(2_000) })
        .then((response) => response.ok && response.json()).catch(() => false);
    }, "WebView2 did not expose the fixture.", 45_000);
    browser = await chromium.connectOverCDP(origin);
    const page = await eventually(() => browser.contexts().flatMap((context) => context.pages())
      .find((entry) => entry.url().startsWith("http://tauri.localhost")), "Praxis native WebView did not appear.");
    page.setDefaultTimeout(40_000);
    return { page, close, webview: details.Browser };
  } catch (error) {
    if (process.env.GITHUB_ACTIONS === "true" && app.pid && process.platform === "win32") {
      const probe = [
        "$ErrorActionPreference='Stop'",
        "$all=Get-CimInstance Win32_Process",
        "$owned=@(" + app.pid + ")",
        "for($n=0;$n -lt 3;$n++){ $owned+=@($all|Where-Object { $_.ParentProcessId -in $owned }|ForEach-Object ProcessId) }",
        "$all|Where-Object { $_.ProcessId -in $owned }|Select-Object Name,SessionId,@{n='debugPort';e={ if($_.CommandLine -match '--remote-debugging-port=([0-9]+)'){$Matches[1]} }},@{n='role';e={if($_.CommandLine -match '--type=([a-z-]+)'){$Matches[1]} }}|ConvertTo-Json -Compress",
      ].join("\n");
      const diagnostics = await execute(join(environment.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", probe], { windowsHide: true, timeout: 10_000 }).catch(() => undefined);
      if (diagnostics?.stdout) console.error("Installed fixture processes:", diagnostics.stdout.trim());
    }
    await close();
    throw error;
  }
}

const policyFolder = (directory) => join(directory, "plugins", "axiom");
const reply = (content) => ({ message: { role: "assistant", content } });
const hermesVersion = "0.23.5";

async function disposablePaths(binary, fixtureRoot) {
  assert.ok([binary, fixtureRoot].every((path) => path && isAbsolute(path)),
    "Supply the Windows fixture executable and its dedicated Tauri data override.");
  assert.match(fixtureRoot, /[\\/]praxis-(?:90|106)-fixture-[a-z0-9-]+$/i);
  const directory = await realpath(dirname(fixtureRoot));
  const executableDirectory = await realpath(dirname(binary));
  assert.ok(executableDirectory === directory || await realpath(dirname(executableDirectory)) === directory,
    "Use the isolated fixture package and data in one test directory.");
  const root = join(fixtureRoot, "setup");
  await assert.rejects(access(root), { code: "ENOENT" });
  return { directory, root, source: join(directory, "existing-hermes"), settings: join(directory, "settings.json") };
}

async function fixtureEnvironment({ directory, source, settings }, hermes) {
  const windowsEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|systemdrive|comspec|pathext|processor_architecture|programfiles(?:\(x86\))?|commonprogramfiles(?:\(x86\))?|allusersprofile|username|userdomain|programdata)$/i.test(key)));
  const data = join(directory, "user");
  const local = join(data, "local");
  const roaming = join(data, "roaming");
  await Promise.all([source, local, roaming].map((path) => mkdir(path, { recursive: true })));
  return {
    ...windowsEnvironment, SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, "System32"),
    HOME: data, USERPROFILE: data, LOCALAPPDATA: local, APPDATA: roaming, TEMP: directory, TMP: directory,
    HERMES_HOME: source, PRAXIS_CONFIG_FILE: settings, ...(hermes ? { PRAXIS_HERMES_BIN: hermes } : {}),
    WEBVIEW2_USER_DATA_FOLDER: join(directory, "webview"),
  };
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
const setupDialog = (page, name) => page.getByRole("dialog", { name, exact: true });

async function command(page, text) {
  const input = page.getByRole("textbox", { name: "Command", exact: true });
  await input.fill(text);
  await input.press("Enter");
}

test("approved Windows setup enforces scoped Axiom tool calls and repairs the recognized legacy bundle", {
  skip: process.platform !== "win32", timeout: 240_000,
}, async (t) => {
  const { PRAXIS_TEST_DESKTOP_EXE: binary, PRAXIS_TEST_DESKTOP_DATA: fixtureRoot, PRAXIS_HERMES_BIN: hermes } = process.env;
  assert.ok(hermes && isAbsolute(hermes), "Supply the installed Windows Hermes 0.23.5 launcher.");
  const paths = await disposablePaths(binary, fixtureRoot);
  const { directory, root, source } = paths;
  const environment = await fixtureEnvironment(paths, hermes);
  const bundled = join(dirname(binary), "host", "setup", "axiom");
  const bundledNode = join(dirname(binary), "host", "bin", "node.exe");
  const packageVersion = (await execute(bundledNode, ["--version"], { env: environment })).stdout.trim();
  assert.equal(packageVersion, "v24.22.3");
  assert.equal(await policyInstalled(bundled), true);

  const task = { schemaVersion: 1, id: "task_qualified_policy_fixture", title: "Qualified policy scoped read receipt" };
  const outside = { schemaVersion: 1, id: "task_outside_policy_fixture", title: "Unshared task fixture" };
  const turns = {
    "Read the first scoped fixture task.": { id: task.id, answer: "The first scoped read succeeded.", expected: task.title },
    "Read the unshared fixture task.": { id: outside.id, answer: "The out-of-scope read was refused.", expected: "forbidden" },
    "Read with the deliberately invalid checker.": { id: task.id, answer: "The invalid checker blocked the read.",
      expected: "Axiom's shared Hermes check is unavailable." },
    "Read the scoped fixture task after repair.": { id: task.id, answer: "The repaired scoped read succeeded.", expected: task.title },
  };
  const observed = new Set();
  const tool = "mcp__praxis__inspect_task";
  const skill = "fixture-windows-skill";
  const argument = "Check THIS argument.\nKeep this second line.";
  const skillCommand = `/${skill} ${argument}`;
  const skillMarker = "PRAXIS_WINDOWS_REUSE_FIXTURE_SKILL";
  const skillAnswer = "Hermes activated the fixture skill after restart.";
  let skillInvoked = false;
  const provider = await providerFixture((call) => {
    const lastUser = call.messages.findLastIndex(({ role }) => role === "user");
    const input = call.messages[lastUser]?.content;
    if (typeof input === "string" && input.startsWith(`[IMPORTANT: The user has invoked the "${skill}" skill,`)
        && input.includes(skillMarker) && input.includes(argument)) {
      skillInvoked = true;
      return reply(skillAnswer);
    }
    const turn = turns[input];
    const names = call.tools?.map(({ function: item }) => item.name) ?? [];
    if (!turn || !names.length) return reply("Fixture title");
    const recent = call.messages.slice(lastUser + 1).filter(({ role }) => role === "tool");
    if (recent.length) {
      const contents = JSON.stringify(recent.map(({ content }) => content));
      if (!contents.includes(turn.expected) || contents.includes(outside.title)
          || (turn.expected !== task.title && contents.includes(task.title))) {
        return reply("The native tool returned an unexpected result.");
      }
      observed.add(input);
      return reply(turn.answer);
    }
    const args = { taskId: turn.id };
    const invocation = names.includes(tool) ? { name: tool, arguments: args }
      : { name: "tool_call", arguments: { calls: [{ name: tool, arguments: args }] } };
    return { finishReason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
      { id: "call_praxis_fixture", type: "function", function: {
        name: invocation.name, arguments: JSON.stringify(invocation.arguments),
      } },
    ] } };
  });
  let desktop;
  t.after(async () => {
    try { await desktop?.close(); }
    finally { await provider.close(); }
  });
  await writeFile(join(source, "config.yaml"), JSON.stringify({ model: {
    provider: "custom", default: "fake-model", base_url: provider.origin, api_key: "fixture-only", context_length: 128000,
  } }));
  const skillDirectory = join(source, "skills", skill);
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(join(skillDirectory, "SKILL.md"),
    `---\nname: ${skill}\ndescription: A disposable Windows fixture skill.\n---\n\n# Fixture\n${skillMarker}\n`);
  const manifest = JSON.parse(await readFile(join(bundled, "axiom-bundle.json"), "utf8"));
  const checker = "checker.mjs";
  const checkerBytes = await readFile(join(bundled, checker));
  const checks = /Axiom policy is missing or invalid/;
  const packagedChecker = join(bundled, checker);
  await writeFile(packagedChecker, "deliberately invalid fixture checker\n");
  try {
    desktop = await openDesktop(binary, environment);
    await desktop.page.getByText(checks).waitFor();
    assert.equal(await button(desktop.page, "Approve and set up").isDisabled(), true);
    await desktop.page.screenshot({ path: join(directory, "packaged-policy-error.png") });
    await assert.rejects(access(root), { code: "ENOENT" });
  } finally {
    await writeFile(packagedChecker, checkerBytes);
  }
  await button(desktop.page, "Scan again").click();
  await desktop.page.getByText(`Hermes Agent ${hermesVersion} is ready.`).waitFor();
  await desktop.page.screenshot({ path: join(directory, "hermes-reused.png") });
  await button(desktop.page, "Approve and set up").click();
  const complete = setupDialog(desktop.page, "Setup complete");
  await complete.waitFor({ timeout: 90_000 });
  await complete.screenshot({ path: join(directory, "reused-setup-complete.png") });
  const connection = JSON.parse(await readFile(join(root, "connection.json"), "utf8"));
  const manager = join(root, "hermes-manager", "profiles", connection.managerProfile);
  const worker = join(root, "hermes-worker", "profiles", "praxis-worker");
  assert.equal(connection.managerProfile, "praxis-manager");
  assert.equal(relative(await realpath(hermes), await realpath(connection.binary)), "");
  assert.equal(connection.portableHermes, false);
  await assert.rejects(access(join(root, "hermes-runtime.json")), { code: "ENOENT" });
  assert.equal(await policyInstalled(policyFolder(manager)), true);
  assert.equal(await policyInstalled(policyFolder(worker)), true);
  await button(complete, "Go to workspace").click();
  await desktop.page.locator("#manager-context-toggle").waitFor();
  await command(desktop.page, "/overview");
  await desktop.page.getByRole("heading", { name: "Overview", exact: true }).waitFor();
  await command(desktop.page, "/manager");
  await desktop.page.locator("#manager-context-toggle").waitFor();
  await desktop.page.screenshot({ path: join(directory, "reused-manager.png") });

  await desktop.close();
  desktop = undefined;
  const authorityFile = join(root, "authority.json");
  const authority = JSON.parse(await readFile(authorityFile, "utf8"));
  const store = new OperationalStore(authority.database);
  try {
    store.recordTask(task);
    store.recordTask(outside);
  } finally {
    store.close();
  }
  authority.grants.find(({ principalId }) => principalId === "principal_praxis_manager").taskIds.push(task.id);
  await writeFile(authorityFile, JSON.stringify(authority));
  async function reopen() {
    desktop = await openDesktop(binary, environment);
    return desktop.page;
  }
  async function request(page, prompt) {
    await command(page, prompt);
    await page.getByText(turns[prompt].answer, { exact: true }).waitFor();
    assert.ok(observed.has(prompt));
  }
  const runtime = new HermesRuntime({
    origin: `http://127.0.0.1:${connection.manager.port}/p/${connection.managerProfile}`, apiKey: connection.manager.gateway,
  });
  async function requestNative(prompt, session) {
    const run = await runtime.submitTurn({ schemaVersion: 1, id: session, taskId: task.id }, prompt, session);
    await eventually(async () => {
      const result = await runtime.inspectAssignment(run);
      return result.status === "completed" && result.output.availability === "available"
        && result.output.text === turns[prompt].answer;
    }, "The app-managed gateway did not return the expected policy disposition.", 30_000);
    assert.ok(observed.has(prompt));
  }
  let page = await reopen();
  const entry = page.getByRole("button", { name: "Open workspace", exact: true });
  const contextToggle = page.locator("#manager-context-toggle");
  await entry.or(contextToggle).first().waitFor();
  if (await entry.isVisible()) await entry.click();
  await contextToggle.waitFor();
  await request(page, "Read the first scoped fixture task.");
  const conversation = page.getByRole("log");
  await eventually(async () => {
    await command(page, skillCommand);
    return await page.getByRole("textbox", { name: "Command", exact: true }).inputValue() === "";
  }, "Manager did not accept the fixture's native skill command.");
  await conversation.getByText(skillAnswer, { exact: true }).waitFor();
  await conversation.getByText(skillCommand, { exact: true }).waitFor();
  assert.ok(skillInvoked);
  assert.equal(await conversation.getByText(skillMarker).count(), 0);
  await page.screenshot({ path: join(directory, "restarted-manager.png") });
  await requestNative("Read the unshared fixture task.", "session_scope_axiom_fixture");
  const soul = join(manager, "SOUL.md");
  await writeFile(soul, (await readFile(soul, "utf8")) + "\nFixture profile customization.\n");
  const profileFiles = new Map(await Promise.all(["config.yaml", ".env", "SOUL.md"].map(async (name) =>
    [name, await readFile(join(manager, name))])));
  const instanceFile = join(policyFolder(manager), ".axiom-install-instance");
  const identity = await readFile(instanceFile);
  await writeFile(join(policyFolder(manager), checker), "deliberately invalid fixture checker\n");
  const invalidPrompt = "Read with the deliberately invalid checker.";
  await requestNative(invalidPrompt, "session_invalid_axiom_fixture");
  const observations = join(manager, ".axiom-hermes");
  const blocked = (await readdir(observations)).filter((name) => name.startsWith("pre-tool-blocked-"));
  const dispositions = await Promise.all(blocked.map(async (name) =>
    JSON.parse(await readFile(join(observations, name), "utf8")).outcome));
  assert.ok(dispositions.some(({ reason }) => reason === turns[invalidPrompt].expected));
  await desktop.close();
  desktop = undefined;

  page = await reopen();
  await page.getByText(/The managed Axiom policy needs attention/).waitFor();
  await button(page, "Approve and set up").click();
  const failure = setupDialog(page, "Setup failed");
  await failure.getByText(/Restore the qualified policy in the named Hermes profile/).waitFor();
  await button(failure, "Back to Setup").waitFor();
  await failure.screenshot({ path: join(directory, "managed-policy-error.png") });
  assert.equal(await readFile(join(policyFolder(manager), checker), "utf8"), "deliberately invalid fixture checker\n");
  await desktop.close();
  desktop = undefined;

  const manifestFiles = ["axiom-bundle.json", ...manifest.files.map(({ path }) => path)];
  for (const profile of [manager, worker]) {
    for (const path of manifestFiles) {
      const original = await readFile(join(bundled, path), "latin1");
      await writeFile(join(policyFolder(profile), path), original.replace(/(?<!\r)\n/g, "\r\n"), "latin1");
    }
  }
  page = await reopen();
  await page.getByText(/The managed Axiom policy needs attention/).waitFor();
  await button(page, "Approve and set up").click();
  await button(setupDialog(page, "Setup complete"), "Go to workspace").click({ timeout: 90_000 });
  await page.getByText(turns["Read the first scoped fixture task."].answer, { exact: true }).waitFor();
  await request(page, "Read the scoped fixture task after repair.");
  assert.equal(await policyInstalled(policyFolder(manager)), true);
  assert.equal(await policyInstalled(policyFolder(worker)), true);
  for (const [name, original] of profileFiles) assert.deepEqual(await readFile(join(manager, name)), original);
  assert.deepEqual(await readFile(instanceFile), identity);
  t.diagnostic(`Windows x64, ${desktop.webview}, Hermes ${hermesVersion}, bundled Node.js ${packageVersion}, bundle ${manifest.digest}`);
  t.diagnostic("Observed installed runtime reuse, authenticated Manager handoff, native skill execution after restart, allowed and out-of-scope MCP reads, live hook rejection, refused arbitrary repair, and preserved Manager conversation, profile settings and Axiom identity after approved repair.");
});

test("fresh Windows desktop retries an invalid provider, downloads Hermes, and opens authenticated Manager", {
  skip: process.platform !== "win32" || !process.env.PRAXIS_TEST_DESKTOP_DOWNLOAD_EXE, timeout: 720_000,
}, async (t) => {
  const { PRAXIS_TEST_DESKTOP_DOWNLOAD_EXE: binary, PRAXIS_TEST_DESKTOP_DOWNLOAD_DATA: fixtureRoot } = process.env;
  const paths = await disposablePaths(binary, fixtureRoot);
  const environment = await fixtureEnvironment(paths);
  const { directory, root, source } = paths;
  const prompt = "Check the downloaded fixture runtime.";
  const answer = "The downloaded Hermes Manager received the fixture message.";
  let turns = 0;
  const provider = await providerFixture((call) => {
    const input = call.messages.findLast(({ role }) => role === "user")?.content;
    if (input !== prompt) return reply("Fixture title");
    turns++;
    return reply(answer);
  });
  let desktop;
  t.after(async () => {
    try { await desktop?.close(); }
    finally { await provider.close(); }
  });

  const sourceConfig = join(source, "config.yaml");
  const model = { model: {
    provider: "custom", default: "fake-model", base_url: provider.origin, api_key: "fixture-only", context_length: 128000,
  } };
  await writeFile(sourceConfig, JSON.stringify(model));
  desktop = await openDesktop(binary, environment);
  const { page } = desktop;
  await page.getByRole("heading", { name: "Setup", exact: true }).waitFor();
  await page.getByText(`Missing. Install Hermes Agent ${hermesVersion} or newer.`).waitFor();
  await assert.rejects(access(root), { code: "ENOENT" });
  const select = page.getByRole("combobox", { name: "Provider for both profiles" });
  const approve = button(page, "Approve and set up");
  await select.selectOption("existingHermes");
  await page.getByText(/Setup downloads Hermes and its Python dependencies/).waitFor();
  await writeFile(sourceConfig, JSON.stringify({ model: {} }));
  await approve.click();
  const failure = setupDialog(page, "Setup failed");
  await failure.getByText(/The detected Hermes configuration changed/).waitFor();
  assert.equal(await page.getByRole("list", { name: "Praxis requirements" }).count(), 0);
  await page.screenshot({ path: join(directory, "download-error.png") });
  await writeFile(sourceConfig, JSON.stringify(model));
  await button(failure, "Back to Setup").click();
  await button(page, "Scan again").click();
  await select.selectOption("existingHermes");

  await page.evaluate(() => {
    window.praxisObservedStages = new Set();
    new MutationObserver(() => {
      const stage = document.querySelector(".setup-progress [role=status]")?.textContent.trim();
      if (stage) window.praxisObservedStages.add(stage);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await approve.click();
  await page.getByRole("heading", { name: "Setting up Praxis", exact: true }).waitFor();
  await page.getByText("Downloading Hermes Agent…", { exact: true }).waitFor({ timeout: 60_000 });
  assert.equal(await approve.count(), 0);
  await page.screenshot({ path: join(directory, "download-progress.png") });
  const complete = setupDialog(page, "Download and setup complete");
  await complete.or(failure).waitFor({ timeout: 630_000 });
  if (await failure.isVisible()) assert.fail((await failure.textContent()).trim());
  const stages = await page.evaluate(() => [...window.praxisObservedStages]);
  for (const label of ["Downloading Hermes Agent…", "Installing Python dependencies…", "Connecting to the Hermes Manager…"]) {
    assert.ok(stages.includes(label), `[${stages.join(", ")}] did not contain ${label}`);
  }
  await page.screenshot({ path: join(directory, "download-complete.png") });
  const connection = JSON.parse(await readFile(join(root, "connection.json"), "utf8"));
  assert.equal(connection.portableHermes, true);
  const download = JSON.parse(await readFile(join(root, "hermes-runtime.json"), "utf8"));
  assert.equal(await realpath(download.binary), await realpath(connection.binary));
  const installed = relative(await realpath(root), await realpath(download.binary));
  assert.ok(installed && !isAbsolute(installed) && !installed.startsWith(`..${sep}`));

  await button(complete, "Go to workspace").click();
  await page.locator("#manager-context-toggle").waitFor();
  await command(page, prompt);
  const conversation = page.getByRole("log");
  await conversation.getByText(answer, { exact: true }).waitFor();
  assert.ok(turns > 0);
  await page.screenshot({ path: join(directory, "download-manager.png") });
  t.diagnostic(`Windows ${process.arch}, ${desktop.webview}, downloaded Hermes ${hermesVersion}.`);
  t.diagnostic("Observed provider failure, retry, hidden Setup controls during download, settled success and an authenticated Manager turn.");
});

test("installed Windows package opens first-launch health and returns to Setup", {
  skip: process.platform !== "win32" || !process.env.PRAXIS_TEST_WINDOWS_INSTALL, timeout: 120_000,
}, async (t) => {
  const binary = process.env.PRAXIS_TEST_WINDOWS_INSTALL;
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Use the disposable Windows CI runner.");
  const directory = join(await realpath(process.env.RUNNER_TEMP), "praxis-installed-validation");
  assert.equal(relative(await realpath(join(directory, "install", "praxis-desktop.exe")), await realpath(binary)), "");
  const environment = await fixtureEnvironment({
    directory, source: join(directory, "fixture-hermes"), settings: join(directory, "settings.json"),
  });
  // The installer runs on a fresh hosted machine. Tauri resolves its app data via the
  // Windows user profile and Known Folders, including the registered AppData paths.
  for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    environment[key] = await realpath(process.env[key]);
  }
  const bundledNode = join(dirname(binary), "host", "bin", "node.exe");
  const nodeVersion = (await execute(bundledNode, ["--version"], { env: environment })).stdout.trim();
  assert.equal(nodeVersion, "v24.22.3");
  const desktop = await openDesktop(binary, environment);
  t.after(() => desktop.close());
  const { page } = desktop;
  await page.getByRole("heading", { name: "Setup", exact: true }).waitFor();
  await page.getByRole("link", { name: "System health", exact: true }).click();
  await page.getByRole("heading", { name: "System health", exact: true }).waitFor();
  // Export becomes available only after the Tauri command returns a health snapshot.
  await page.getByRole("button", { name: "Export redacted diagnostics" }).and(page.locator(":enabled")).waitFor();
  await page.getByRole("link", { name: "Open Setup" }).click();
  await page.getByRole("heading", { name: "Setup", exact: true }).waitFor();
  t.diagnostic(`Observed Setup, native health snapshot and return to Setup using ${desktop.webview}, bundled Node ${nodeVersion}.`);
});
