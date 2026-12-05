import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer as createHttpServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const checkout = resolve(process.argv[2]);
const fixture = resolve(process.argv[3]);
const binary = resolve(process.argv[4]);
const evidence = resolve(process.argv[5]);
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(fixture, resolve(process.env.RUNNER_TEMP, "overview-reconnect-fixture"));
assert.equal(binary, resolve(process.env.RUNNER_TEMP, "praxis-pilot-installed", "praxis-desktop.exe"));
const app = join(process.env.LOCALAPPDATA, "app.praxis.desktop"), setup = join(app, "setup");
const project = join(fixture, "checkout"), workspace = join(fixture, "workspace"), profile = join(fixture, "disposable-hermes");
const repoImport = (file) => import(pathToFileURL(join(checkout, file)));
const { providerFixture, until, stopProcess } = await repoImport("tests/runtime/hermes-fixture.mjs");
const { chromium } = createRequire(join(checkout, "package.json"))("playwright");
const key = randomUUID();
const title = "Verify the first disposable project";
const marker = "Praxis first-ticket fixture is verified";
const modelResponse = { message: { role: "assistant", content: "The private test model is ready." } };
let pauseModel, awaitModel, workerCalls = 0;
const provider = await providerFixture(({ tools = [], messages = [] }) => {
  if (tools.some(({ function: tool }) => tool?.name === "kanban_complete") &&
      !messages.some(({ tool_calls: previous }) => previous?.some(({ function: tool }) => tool?.name === "kanban_complete"))) {
    workerCalls++;
    return { finishReason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{
      id: "call_first_run_complete", type: "function", function: { name: "kanban_complete", arguments: JSON.stringify({ summary: marker }) },
    }] } };
  }
  return modelResponse;
});
const transport = createHttpServer(async (request, response) => {
  if (!["/v1/models", "/v1/chat/completions"].includes(request.url)) { response.writeHead(404).end(); return; }
  try {
    if (pauseModel) {
      const wait = pauseModel;
      pauseModel = null;
      awaitModel?.();
      await wait;
    }
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const upstream = await fetch(provider.origin + request.url.slice(3), { method: request.method,
      ...(request.method === "POST" && { body: Buffer.concat(body), headers: { "content-type": "application/json" } }) });
    response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
    if (upstream.body) Readable.fromWeb(upstream.body).pipe(response);
    else response.end();
  } catch { if (response.headersSent) response.end(); else response.writeHead(503).end(); }
}).listen(0, "127.0.0.1");
await once(transport, "listening");
const providerOrigin = `http://127.0.0.1:${transport.address().port}/v1`;


const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:PRAXIS_|HERMES_|OPENAI_|ANTHROPIC_|CODEX_|WEBVIEW2_)|^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PATH|TEMP|TMP)$/i.test(name)));
const system = process.env.SystemRoot;
const gitDirectory = dirname(execFileSync(join(system, "System32", "where.exe"), ["git.exe"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0]);
const account = join(fixture, "fixture-account");
const temporary = join(fixture, "isolated-temp");
const env = { ...inherited, HOME: account, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
  LOCALAPPDATA: process.env.LOCALAPPDATA, TEMP: temporary, TMP: temporary,
  PATH: [dirname(process.execPath), gitDirectory, join(system, "System32"), system,
    join(system, "System32", "WindowsPowerShell", "v1.0")].join(";"),
  HERMES_HOME: profile, HERMES_NO_SYSTEMD: "1", HERMES_DISABLE_LAZY_INSTALLS: "1",
  PRAXIS_CONFIG_FILE: join(fixture, "settings.json"), PYTHONDONTWRITEBYTECODE: "1",
  CODEX_HOME: join(fixture, "disposable-codex"), CLAUDE_CONFIG_DIR: join(fixture, "disposable-claude"),
  WEBVIEW2_USER_DATA_FOLDER: join(fixture, "disposable-webview") };

let processHandle, browser, page;

async function openWindow() {
  const port = 49375;
  processHandle = spawn(binary, [], { cwd: dirname(binary), env: { ...env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
    stdio: "ignore", windowsHide: true });
  const origin = `http://127.0.0.1:${port}`;
  const version = await until(async () => {
    assert.equal(processHandle.exitCode, null, "The isolated Windows app quit before readiness.");
    return fetch(`${origin}/json/version`).then((r) => r.json()).catch(() => undefined);
  }, "The isolated WebView2 did not publish its local fixture endpoint.", 60000);
  browser = await chromium.connectOverCDP(origin);
  page = await until(() => browser.contexts().flatMap((context) => context.pages()).find((target) =>
    target.url().startsWith("http://tauri.localhost")), "The packaged renderer did not open.", 30000);
  page.setDefaultTimeout(22000);
  console.log(version.Browser);
}

async function closeWindow(force = false) {
  if (!processHandle || processHandle.exitCode !== null) return;
  if (!force) await page?.getByRole("button", { name: "Close window", exact: true }).click({ timeout: 5000 }).catch(() => {});
  if (!force && processHandle.exitCode === null) await Promise.race([once(processHandle, "exit"), delay(2500)]);
  await stopProcess(processHandle);
  await browser?.close().catch(() => {});
}

async function restart(reason, force = false) {
  await closeWindow(force);
  console.log("Windows app restarted after " + reason + ".");
  await openWindow();
}

async function menu(name) {
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("link", { name, exact: true }).click();
}

const screenshot = (name) => page.screenshot({ path: join(evidence, "native-" + name + ".png") });
function rows(database, query, ...args) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 250 });
  try { return db.prepare(query).all(...args); } finally { db.close(); }
}

try {
  await Promise.all([profile, project, workspace, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, env.USERPROFILE, env.APPDATA, env.LOCALAPPDATA, env.TEMP].map((path) => mkdir(path, { recursive: true })));
  {
    await writeFile(join(profile, "config.yaml"), JSON.stringify({ model: { provider: "custom", default: "fake-model", base_url: providerOrigin, api_key: "${FIXTURE_MODEL_KEY}" } }));
    await writeFile(join(profile, ".env"), "FIXTURE_MODEL_KEY=" + key + "\n");
  }
  const git = (...args) => execFileSync("git", ["-C", project, "-c", "user.name=Praxis QA", "-c",
    "user.email=fixture@example.invalid", ...args], { windowsHide: true, stdio: "pipe" });
  git("init", "--initial-branch=main");
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "praxis-first-ticket-fixture", version: "1.0.0", private: true,
    packageManager: "npm@11.19.1", scripts: { start: "node app.cjs", verify: "node verify.cjs" },
    praxisPreparation: { application: { start: "start", readyPath: "/" }, verify: "verify" } }));
  await writeFile(join(project, "package-lock.json"), JSON.stringify({ lockfileVersion: 3,
    packages: { "": { name: "praxis-first-ticket-fixture", version: "1.0.0" } } }));
  await writeFile(join(project, "README.md"), "# Disposable first-ticket fixture\n");
  await writeFile(join(project, "AGENTS.md"), "Use this disposable checkout for the instructed fixture only.\n");
  await writeFile(join(project, "app.cjs"), `require('node:http').createServer((q,s)=>s.end(${JSON.stringify(marker)})).listen(Number(process.env.PORT), process.env.HOST);\n`);
  await writeFile(join(project, "verify.cjs"), `const assert=require('node:assert/strict'); (async()=>{const url=new URL(process.env.PRAXIS_APPLICATION_URL); assert.equal(url.hostname,'127.0.0.1'); assert.equal(await (await fetch(url)).text(),${JSON.stringify(marker)});})().catch(error=>{console.error(error);process.exitCode=1;});\n`);
  git("add", "--all");
  if (git("status", "--porcelain").toString().trim()) git("commit", "-m", "Materialize the verified first-ticket application");
  const base = git("rev-parse", "HEAD").toString().trim();

  await openWindow();
  const detected = page.getByRole("region", { name: "Model connections" });
  await detected.getByRole("combobox", { name: "Provider for both profiles" }).selectOption("existingHermes");
  await detected.getByRole("button", { name: "Test connection" }).click();
  await detected.getByText("Detected Hermes model connection verified.", { exact: true }).waitFor();
  const optionalImport = page.getByRole("checkbox", { name: "Import existing agent setup" });
  if (await optionalImport.isVisible()) await optionalImport.uncheck();
  await page.getByText(/Setup downloads Hermes and its Python dependencies\./).waitFor();
  console.log("Ordinary in-app Setup found no installed runtime in the disposable scope.");
  await assert.rejects(readFile(join(setup, "hermes-runtime.json")), { code: "ENOENT" });
  await page.getByRole("button", { name: "Approve and set up", exact: true }).click();
  const setupResult = page.getByRole("dialog", { name: /^(?:Hermes installed and connected|Connection ready|Setup failed)$/ });
  await setupResult.waitFor({ timeout: 900000 });
  if (await setupResult.getByRole("heading", { name: "Setup failed", exact: true }).count()) {
    // Keep diagnostic output limited to the public Setup result, which already omits credentials.
    const problem = await setupResult.locator("#setup-result-problem").textContent();
    throw new Error("Ordinary in-app Setup failed: " + problem);
  }
  await screenshot("fresh-runtime-setup-result");
  const packageReceipt = JSON.parse(await readFile(join(setup, "hermes-runtime.json"), "utf8"));
  const connection = JSON.parse(await readFile(join(setup, "connection.json"), "utf8"));
  assert.equal(connection.prepared, true);
  assert.equal(connection.portableHermes, true);
  assert.equal(connection.binary, packageReceipt.binary);
  assert.ok(packageReceipt.binary.startsWith(setup + "\\hermes-runtime-"), "Setup owns the fresh runtime");
  const runtimeVersion = execFileSync(packageReceipt.binary, ["--version"], { env, windowsHide: true, encoding: "utf8", timeout: 30000 });
  assert.match(runtimeVersion, /\bHermes Agent v0\.23\.5\b/);
  const runtimeSource = dirname(dirname(dirname(packageReceipt.binary)));
  const pin = JSON.parse(await readFile(join(runtimeSource, "praxis-hermes-owner.json"), "utf8"));
  assert.equal(pin.packageRevision, "0.23.5+praxis.owner.5");
  assert.match(pin.upstreamRevision, /^[a-f0-9]{40}$/);
  const stamp = await readFile(join(runtimeSource, "install-stamp.json"));
  const packageVersionReceipt = { version: "0.23.5", packageRevision: pin.packageRevision,
    upstreamRevision: pin.upstreamRevision, canonicalStampSha256: createHash("sha256").update(stamp).digest("hex"),
    ownManagedRuntime: true, sourceDelivery: "ordinary in-app download" };
  await writeFile(join(evidence, "installed-fresh-hermes-package.json"), JSON.stringify(packageVersionReceipt, null, 2));
  console.log("The installed app downloaded and prepared its own recognized Windows Hermes 0.23.5 owner.5.");
  await restart("the bundled runtime and the two role connections settled");

  const enrollment = page.getByRole("region", { name: "Workspace enrollment" });
  const create = enrollment.getByRole("form", { name: "Create a workspace" });
  await create.getByLabel("Workspace name").fill("Fresh first ticket Windows QA");
  await create.getByLabel("Workspace folder").fill(workspace);
  await create.getByRole("button", { name: "Create workspace" }).click();
  await enrollment.getByRole("textbox", { name: "Search folder 1" }).fill(project);
  await enrollment.getByRole("button", { name: "Scan selected folders" }).click();
  await enrollment.getByRole("checkbox", { name: /checkout/i }).check();
  await enrollment.getByRole("button", { name: "Register selected checkouts" }).click();
  const enter = () => page.getByRole("link", { name: "Continue first ticket" });
  const guide = () => page.getByRole("region", { name: "First ticket" });
  const openGuide = async () => {
    await until(async () => {
      if (await guide().isVisible()) return true;
      if (await enter().isVisible()) await enter().click();
      return false;
    }, "The original guided ticket entry did not reopen.", 90000);
  };
  await openGuide();
  await guide().getByRole("button", { name: "Create first ticket" }).click();
  await guide().getByLabel("What outcome should this ticket deliver?").fill(title + "\nConfirm that the prepared application is available and record its verification.");
  await guide().getByRole("button", { name: "Preview ticket" }).click();
  await guide().getByRole("button", { name: "Confirm held ticket" }).click();
  await guide().getByText(/Saved held ticket/).waitFor();
  await restart("the original held ticket save settled");

  const nativePath = join(setup, "hermes-manager", "kanban.db");
  const operational = join(setup, "operations.sqlite");
  const original = rows(nativePath, "SELECT id,status FROM tasks WHERE title=?", title);
  assert.equal(original.length, 1);
  assert.equal(original[0].status, "blocked");
  const card = original[0].id;
  assert.equal(rows(nativePath, "SELECT id FROM task_runs WHERE task_id=?", card).length, 0);
  const preference = () => rows(operational, "SELECT workspace_id AS workspaceId, json_extract(profile,'$.name') AS name, json_extract(profile,'$.identity') AS identity FROM manager_worker_profile");
  assert.equal(preference().length, 0);
  const heldWorker = () => guide().getByRole("region", { name: "Dedicated Worker" });
  async function reviewWorker() {
    await guide().getByText("Set up a dedicated Worker", { exact: true }).click();
    const button = heldWorker().getByRole("button", { name: "Review dedicated Worker" });
    await button.click();
    await until(async () => {
      if (await heldWorker().locator("strong").isVisible()) return true;
      if (await heldWorker().getByText("Praxis is already running a Setup operation. Wait for it to finish.", { exact: true }).isVisible()) {
        await delay(350);
        if (await button.isEnabled()) await button.click();
      }
      return false;
    }, "The guided Worker read did not return after Setup.", 60000);
  }
  await openGuide();
  await reviewWorker();
  const profileName = await heldWorker().locator("strong").textContent();
  assert.match(profileName, /^praxis-guided-[a-f0-9]{12}$/);
  await heldWorker().getByText("fake-model", { exact: true }).waitFor();
  await screenshot("fresh-first-ticket-worker-review");
  await heldWorker().getByRole("button", { name: "Approve dedicated Worker" }).click();
  await heldWorker().getByRole("button", { name: "Use this Worker" }).waitFor({ timeout: 90000 });
  await restart("the dedicated Worker was prepared before selecting it");
  await openGuide();
  await reviewWorker();
  await heldWorker().getByRole("button", { name: "Use this Worker" }).click();
  await heldWorker().getByText("Prepared Worker selected", { exact: true }).waitFor();
  const [selected] = preference();
  assert.equal(preference().length, 1);
  assert.equal(selected.name, profileName);
  assert.match(selected.identity, /^[a-f0-9]{64}$/);

  await guide().getByRole("button", { name: "Open first ticket" }).click();
  const held = page.getByRole("dialog", { name: title });
  await held.getByText(card, { exact: true }).waitFor();
  await held.getByRole("link", { name: "Prepare this ticket" }).click();
  const request = page.getByRole("form", { name: "Request a prepared Hermes task" });
  await request.locator('select[name="checkout"]').selectOption({ index: 1 });
  await request.getByLabel("Base ref", { exact: true }).fill("refs/heads/main");
  await request.getByLabel("Task objective", { exact: true }).fill(title);
  await request.getByLabel("Acceptance criteria", { exact: true }).fill("The prepared app serves its verified fixture response.");
  await request.getByLabel("Allowed paths", { exact: true }).fill("README.md");
  await request.getByRole("button", { name: "Request Hermes approval", exact: true }).click();
  const prepared = await until(() => rows(operational,
    "SELECT request_id AS requestId,json_extract(payload,'$.profile.name') AS workerName FROM manager_delegation WHERE json_extract(payload,'$.heldCard.card')=?", card)[0],
  "The original first task approval did not appear.", 30000);
  assert.equal(prepared.workerName, selected.name);
  assert.equal(rows(nativePath, "SELECT id FROM task_runs WHERE task_id=?", card).length, 0);
  await restart("the original native approval request was persisted, before approving it");
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  const review = page.getByRole("complementary", { name: "Activity" }).locator("[data-request-id='" + prepared.requestId + "']");
  await review.getByRole("button", { name: "Inspect", exact: true }).click();
  await review.getByRole("button", { name: "Review", exact: true }).click();
  const approval = page.getByRole("dialog", { name: "Review request" });
  await screenshot("fresh-first-ticket-original-approval");
  await approval.getByRole("button", { name: "Approve once", exact: true }).click();
  const run = await until(() => {
    const attempts = rows(nativePath, "SELECT id,status,outcome FROM task_runs WHERE task_id=? ORDER BY id", card);
    assert.ok(attempts.length <= 1, "The original first ticket must retain one native run.");
    return attempts[0]?.outcome === "completed" && attempts[0];
  }, "Hermes did not complete the exact guided ticket.", 150000);
  await restart("the original native run settled");
  await openGuide();
  const resultButton = guide().getByRole("button", { name: "Open verified result" });
  await until(async () => {
    if (await resultButton.isVisible()) return true;
    const refresh = page.getByRole("button", { name: "Refresh board" });
    if (await refresh.isEnabled()) await refresh.click();
    return false;
  }, "The installed guide did not project the original verified first-ticket run.", 100000);
  await resultButton.click();
  const result = page.getByRole("dialog", { name: title });
  await result.getByRole("definition").filter({ hasText: card }).waitFor();
  await result.getByText("Run " + run.id + " · Attempt 1 (latest)").waitFor();
  await screenshot("fresh-first-ticket-verified-native-result");
  const [verified] = rows(operational, "SELECT json_extract(payload,'$.source.revision') AS revision,json_extract(payload,'$.result.status') AS verification,json_extract(payload,'$.result.runId') AS run FROM worker_worktree WHERE json_extract(payload,'$.native.taskId')=?", card);
  assert.equal(verified.revision, base);
  assert.equal(verified.run, String(run.id));
  assert.equal(verified.verification, "complete");
  assert.equal(git("rev-parse", "HEAD").toString().trim(), base);
  assert.equal(git("status", "--porcelain").toString(), "");
  assert.equal(rows(nativePath, "SELECT id FROM tasks WHERE title=?", title).length, 1);
  assert.equal(rows(nativePath, "SELECT id FROM task_runs WHERE task_id=?", card).length, 1);
  assert.deepEqual(preference(), [selected]);
  assert.ok(workerCalls >= 1);
  console.log(JSON.stringify({ managedRuntime: "Hermes 0.23.5", preparedWorker: selected.name, workspace: selected.workspaceId,
    card, request: prepared.requestId, run: run.id, revision: base, verified: true, originalCheckoutUnchanged: true }));

} catch (error) {
  await page?.screenshot({ path: join(evidence, "native-first-ticket-diagnostic.png") }).catch(() => {});
  throw error;
} finally {
  await closeWindow();
  transport.closeAllConnections();
  await new Promise((ok) => transport.close(ok));
  await provider.close();
}
