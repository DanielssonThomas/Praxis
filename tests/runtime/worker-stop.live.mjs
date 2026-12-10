import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HermesKanban } from "@praxis/kanban";
import { digestReviewedStop, HermesRuntime, HermesTriageOwner } from "@praxis/hermes-runtime";
import { providerFixture, stopProcess, until } from "./hermes/fixture.mjs";

const executable = process.env.PRAXIS_TEST_HERMES_STOP;
test("the reviewed Windows owner reserves and confirms the exact active worker stop", {
  skip: process.platform !== "win32" || !executable, timeout: 150_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-confirmed-stop-")));
  assert.match(root, /^D:\\/i, "Use a private fixture root on D:");
  const home = await realpath(await mkdir(join(root, "profile"), { recursive: true }));
  const checkout = await realpath(await mkdir(join(root, "checkout"), { recursive: true }));
  const canComplete = Promise.withResolvers();
  const firstModelRequest = Promise.withResolvers();
  let requests = 0;
  const provider = await providerFixture(({ tools = [] }) => {
    if (!tools.some((tool) => tool.function?.name === "kanban_complete"))
      return { message: { role: "assistant", content: "Not the private worker request." } };
    if (requests++ === 0) firstModelRequest.resolve();
    return { holdAfterMessage: requests === 1 ? canComplete.promise : undefined,
      message: { role: "assistant", content: "Delayed loopback stop diagnostic." } };
  });
  let gateway;
  t.after(async () => {
    canComplete.resolve();
    try { await provider.close(); } finally { await stopProcess(gateway); }
    t.diagnostic("Retained disposable qualification workspace: " + root);
  });
  await writeFile(join(home, "config.yaml"), [
    "model:", "  provider: custom", "  base_url: " + provider.origin, "  default: fake-model",
    "  api_key: fixture-only", "  context_length: 128000",
    "platform_toolsets:", "  cli: [file]", "  api_server: [file]",
    "updates:", "  check: false", "tools:", "  connectors:", "    enabled: false",
    "kanban:", "  dispatch_in_gateway: true", "",
  ].join("\n"));

  const connect = (binary = executable) => new HermesKanban({ executable: binary, home });
  const board = connect();
  const key = "worker_" + "a".repeat(64);
  const card = (await board.submitPreparedWorktree({ key, path: checkout, assignee: "default" },
    "Disposable native stop verification", "Complete this disposable task only.")).taskId;
  const scope = { key, path: checkout, assignee: "default", taskId: card };
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const apiKey = randomUUID();
  const origin = "http://127.0.0.1:" + port;
  const python = join(dirname(executable), "python.exe");
  gateway = spawn(python, ["-I", "-B", "-c", "from hermes_cli.main import main; main()", "gateway", "run"], {
    cwd: root, windowsHide: true, stdio: "ignore",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
      LOCALAPPDATA: root, APPDATA: root, TEMP: root, TMP: root, HERMES_HOME: home, HERMES_KANBAN_HOME: home,
      HERMES_NO_SYSTEMD: "1", HERMES_DISABLE_LAZY_INSTALLS: "1", TERM: "dumb", PYTHONUTF8: "1",
      API_SERVER_ENABLED: "true", API_SERVER_HOST: "127.0.0.1", API_SERVER_PORT: String(port), API_SERVER_KEY: apiKey },
  });
  const runtime = new HermesRuntime({ origin, apiKey });
  await until(async () => {
    assert.equal(gateway.exitCode, null, "Isolated Hermes gateway exited during startup");
    try { return (await runtime.capabilities()).submission.available; } catch { return false; }
  }, "The private Hermes gateway did not become available", 45_000);
  const gatewayReceipt = JSON.parse(await readFile(join(home, "gateway.lock"), "utf8"));
  assert.equal(await realpath(gatewayReceipt.hermes_home), home);

  const active = await until(async () => {
    const observed = await board.observePreparedWorktree(scope);
    return observed?.activeRunId && observed;
  }, "The real Hermes worker did not claim the disposable card", 45_000);
  await firstModelRequest.promise;
  await writeFile(join(checkout, "dirty-worker-note.txt"), "preserve this unrelated local work");
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
    LOCALAPPDATA: root, APPDATA: root, TEMP: root, TMP: root, HERMES_HOME: home,
    HERMES_KANBAN_HOME: home, HERMES_KANBAN_BOARD: "default", HERMES_DISABLE_LAZY_INSTALLS: "1" };
  const stop = new HermesTriageOwner(executable, env);
  const capability = await stop.stopCapability();
  assert.match(capability.packageRevision, /^0\.23\.5\+praxis\.owner\.[78]$/);
  assert.equal(capability.revision, "a428f5344f777ccafe389c79d5b09384abef1437");
  const approvedScope = { ...await stop.stopScope(card, Number(active.activeRunId)), approval: "a".repeat(64) };
  assert.ok(approvedScope.identity && approvedScope.generation);
  const authorize = () => {};
  const request = (admission) => stop.requestStop(admission, authorize);
  const descriptor = (scope, operation = "fixture-stop") => ({ scope, operation, digest: digestReviewedStop(scope) });
  assert.deepEqual(await request(descriptor({ ...approvedScope, generation: approvedScope.generation + 1 })), { denied: "generation" });
  assert.deepEqual(await request(descriptor({ ...approvedScope, epoch: approvedScope.epoch + 1 })), { denied: "generation" });
  const admitted = descriptor(approvedScope);
  const invalidated = new Error("Supervisor review is no longer current");
  await assert.rejects(stop.requestStop(admitted, () => { throw invalidated; }), error => error === invalidated);
  assert.deepEqual(await stop.observeStop(admitted, authorize), { denied: "unrequested" });
  const pair = await Promise.all([request(admitted), request(admitted)]);
  const requested = pair.find(result => result.state === "requested");
  assert.ok(requested);
  assert.ok(pair.every(result => result.state === "requested" || result.uncertain === "The reviewed stop owner is busy"));
  assert.equal(requested.state, "requested");

  const readBoard = () => {
    const db = new DatabaseSync(join(home, "kanban.db"), { readOnly: true });
    const report = {
      events: db.prepare("SELECT kind FROM task_events WHERE task_id=? ORDER BY id").all(card).map(row => row.kind),
      runs: db.prepare("SELECT id,status,outcome FROM task_runs WHERE task_id=? ORDER BY id").all(card).map(row => ({ ...row })),
      card: { ...db.prepare("SELECT status,current_run_id,consecutive_failures FROM tasks WHERE id=?").get(card) },
    };
    db.close();
    return report;
  };
  const mid = readBoard();
  assert.equal(mid.events.filter(kind => kind === "accepted_worker_stop").length, 1);
  assert.equal(mid.runs[0].status, "running");
  assert.ok((await request(descriptor(approvedScope, "competing-stop"))).denied);
  canComplete.resolve();
  await new Promise(resolve => setTimeout(resolve, 33000));
  assert.equal(readBoard().runs[0].status, "running");
  const confirmed = await until(async () => {
    const observed = await new HermesTriageOwner(executable, env).observeStop(admitted, authorize);
    return observed.state === "confirmed" && observed;
  }, "Native owner exit never confirmed", 60000);
  assert.deepEqual(await stop.observeStop(admitted, authorize), confirmed);
  const report = readBoard();
  assert.deepEqual(report.runs, [{ id: Number(active.activeRunId), status: "blocked", outcome: "interrupted" }]);
  assert.equal(report.events.filter(kind => kind === "admitted_worker_stop").length, 1);
  assert.equal(report.events.filter(kind => kind === "settled_worker_stop").length, 1);
  assert.ok(!report.events.includes("crashed") && !report.events.includes("gave_up"));
  assert.deepEqual(report.card, { status: "blocked", current_run_id: null, consecutive_failures: 0 });
  assert.equal(await readFile(join(checkout, "dirty-worker-note.txt"), "utf8"), "preserve this unrelated local work");
  t.diagnostic(JSON.stringify({ card, run: active.activeRunId, requested: requested.state, confirmed: confirmed.state,
    outcome: confirmed.outcome, preservedDirtyWork: true, nativeRequests: report.events.filter(kind => kind === "accepted_worker_stop").length }));
});
