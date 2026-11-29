import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, dirname, isAbsolute, join } from "node:path";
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
      const stopped = execute(join(environment.SystemRoot, "System32", "taskkill.exe"),
        ["/PID", String(app.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 })
        .catch((error) => {
          if (error.code !== 128) throw error;
          // A helper may exit while taskkill enumerates descendants.
        });
      await Promise.all([stopped, exited]);
    }
    await browser?.close().catch(() => {});
  }
  try {
    const origin = `http://127.0.0.1:${port}`;
    const details = await eventually(async () => {
      if (app.exitCode !== null || launchProblem) throw new Error(`Praxis fixture launch failed (${app.exitCode}): ${launchProblem}`);
      return fetch(origin + "/json/version", { signal: AbortSignal.timeout(600) })
        .then((response) => response.ok && response.json()).catch(() => false);
    }, "WebView2 did not expose the fixture.", 25_000);
    browser = await chromium.connectOverCDP(origin);
    const page = await eventually(() => browser.contexts().flatMap((context) => context.pages())
      .find((entry) => entry.url().startsWith("http://tauri.localhost")), "Praxis native WebView did not appear.");
    page.setDefaultTimeout(40_000);
    return { page, close, webview: details.Browser };
  } catch (error) {
    await close();
    throw error;
  }
}

const policyFolder = (directory) => join(directory, "plugins", "axiom");
const reply = (content) => ({ message: { role: "assistant", content } });

test("approved Windows setup enforces scoped Axiom tool calls and repairs the recognized legacy bundle", {
  skip: process.platform !== "win32", timeout: 240_000,
}, async (t) => {
  const { PRAXIS_TEST_DESKTOP_EXE: binary, PRAXIS_TEST_DESKTOP_DATA: fixtureRoot, PRAXIS_HERMES_BIN: hermes } = process.env;
  assert.ok([binary, fixtureRoot, hermes].every((path) => path && isAbsolute(path)),
    "Supply the Windows fixture executable, its dedicated Tauri data override, and pinned native Hermes.");
  assert.match(fixtureRoot, /[\\/]praxis-90-fixture-[a-z0-9-]+$/i);
  const directory = await realpath(dirname(fixtureRoot));
  assert.equal(await realpath(dirname(dirname(binary))), directory, "Use the isolated fixture package and data in one test directory.");
  const root = join(fixtureRoot, "setup");
  await assert.rejects(access(root), { code: "ENOENT" });
  const source = join(directory, "existing-hermes");
  const settings = join(directory, "settings.json");
  const data = join(directory, "user");
  await mkdir(source, { recursive: true });
  await mkdir(data, { recursive: true });
  const windowsEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|systemdrive|comspec|pathext|processor_architecture|programfiles(?:\(x86\))?|commonprogramfiles(?:\(x86\))?|allusersprofile|username|userdomain|programdata|userprofile|localappdata|appdata)$/i.test(key)));
  const directories = [];
  for (const path of (process.env.PATH ?? "").split(delimiter)) {
    if (isAbsolute(path) && !await access(join(path, "node.exe")).then(() => true, () => false)) directories.push(path);
  }
  const environment = {
    ...windowsEnvironment, PATH: directories.join(delimiter), HOME: data, TEMP: directory, TMP: directory,
    HERMES_HOME: source, PRAXIS_HERMES_BIN: hermes, PRAXIS_CONFIG_FILE: settings,
    WEBVIEW2_USER_DATA_FOLDER: join(directory, "webview"),
  };
  const bundled = join(dirname(binary), "host", "setup", "axiom");
  const bundledNode = join(dirname(binary), "host", "bin", "node.exe");
  const packageVersion = (await execute(bundledNode, ["--version"], { env: environment })).stdout.trim();
  assert.equal(packageVersion, "v24.22.3");
  assert.equal(await policyInstalled(bundled), true);
  const nativeVersion = (await execute(hermes, ["--version"], { env: environment, timeout: 15_000 })).stdout;
  assert.match(nativeVersion, /^Hermes Agent v0\.23\.3\b/m);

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
  const provider = await providerFixture((call) => {
    const lastUser = call.messages.findLastIndex(({ role }) => role === "user");
    const input = call.messages[lastUser]?.content;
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
  const manifest = JSON.parse(await readFile(join(bundled, "axiom-bundle.json"), "utf8"));
  const checker = "checker.mjs";
  const checkerBytes = await readFile(join(bundled, checker));
  const checks = /Axiom policy is missing or invalid/;
  const packagedChecker = join(bundled, checker);
  await writeFile(packagedChecker, "deliberately invalid fixture checker\n");
  try {
    desktop = await openDesktop(binary, environment);
    await desktop.page.getByText(checks).waitFor();
    assert.equal(await desktop.page.getByRole("button", { name: "Approve and set up" }).isDisabled(), true);
    await assert.rejects(access(root), { code: "ENOENT" });
  } finally {
    await writeFile(packagedChecker, checkerBytes);
  }
  await desktop.page.getByRole("button", { name: "Scan again" }).click();
  await desktop.page.getByText("Hermes Agent 0.23.3 is ready.").waitFor();
  await desktop.page.getByRole("button", { name: "Approve and set up" }).click();
  await desktop.page.getByRole("button", { name: "Open workspace" }).waitFor({ timeout: 65_000 });
  const connection = JSON.parse(await readFile(join(root, "connection.json"), "utf8"));
  const manager = join(root, "hermes-manager", "profiles", connection.managerProfile);
  const worker = join(root, "hermes-worker", "profiles", "praxis-worker");
  assert.equal(connection.managerProfile, "praxis-manager");
  assert.equal(await policyInstalled(policyFolder(manager)), true);
  assert.equal(await policyInstalled(policyFolder(worker)), true);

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
    const input = page.getByRole("textbox", { name: "Command" });
    await input.fill(prompt);
    await input.press("Enter");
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
  const lock = page.getByRole("button", { name: "Lock manager", exact: true });
  await entry.or(lock).first().waitFor();
  if (await entry.isVisible()) await entry.click();
  await lock.waitFor();
  await request(page, "Read the first scoped fixture task.");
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
  await page.getByRole("button", { name: "Approve and set up" }).click();
  await page.getByText(/Restore the qualified policy in the named Hermes profile/).waitFor();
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
  await page.getByRole("button", { name: "Approve and set up" }).click();
  await page.getByRole("button", { name: "Open workspace" }).waitFor({ timeout: 65_000 });
  await page.getByRole("button", { name: "Open workspace" }).click();
  await page.getByText(turns["Read the first scoped fixture task."].answer, { exact: true }).waitFor();
  await request(page, "Read the scoped fixture task after repair.");
  assert.equal(await policyInstalled(policyFolder(manager)), true);
  assert.equal(await policyInstalled(policyFolder(worker)), true);
  for (const [name, original] of profileFiles) assert.deepEqual(await readFile(join(manager, name)), original);
  assert.deepEqual(await readFile(instanceFile), identity);
  t.diagnostic(`Windows x64, ${desktop.webview}, Hermes 0.23.3, bundled Node.js ${packageVersion}, bundle ${manifest.digest}`);
  t.diagnostic("Observed the allowed and out-of-scope MCP reads, live hook rejection, refused arbitrary repair, and preserved Manager conversation, profile settings and Axiom identity after approved repair.");
});
