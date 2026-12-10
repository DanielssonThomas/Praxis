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
import { HermesRuntime } from "@praxis/hermes-runtime";
import { providerFixture, stopProcess, until } from "./hermes/fixture.mjs";

test("the pinned Windows owner archives and replays one exact settled native run", { timeout: 150_000 }, async (t) => {
  const executable = process.env.PRAXIS_HERMES_BIN;
  assert.ok(executable && process.platform === "win32", "Supply the reviewed disposable Windows Hermes launcher");
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-settled-archive-")));
  assert.match(root, /^D:\\/i, "Use a private fixture root on D:");
  const home = await realpath(await mkdir(join(root, "profile"), { recursive: true }));
  const checkout = await realpath(await mkdir(join(root, "checkout"), { recursive: true }));
  const canComplete = Promise.withResolvers();
  let completions = 0;
  const provider = await providerFixture(({ tools = [], messages = [] }) => {
    if (!completions && tools.some((tool) => tool.function?.name === "kanban_complete")
        && !messages.flatMap(({ tool_calls = [] }) => tool_calls ?? []).length) {
      completions++;
      return {
        finishReason: "tool_calls", holdAfterMessage: canComplete.promise,
        message: { role: "assistant", content: null, tool_calls: [{ id: "call_archive_fixture", type: "function",
          function: { name: "kanban_complete", arguments: JSON.stringify({ summary: "Completed the private archive fixture." }) } }] },
      };
    }
    return { message: { role: "assistant", content: "The private fixture completed." } };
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
  const capability = await board.triageOwner.archiveCapability();
  assert.equal(capability.available, true);
  assert.equal(capability.capability, "conditional-settled-archive-v1");
  assert.equal(capability.revision, "a428f5344f777ccafe389c79d5b09384abef1437");
  assert.match(capability.packageRevision, /^0\.23\.5\+praxis\.owner\.[45678]$/);
  t.diagnostic(`Hermes ${capability.packageRevision}, ${capability.revision}`);
  const key = "worker_" + "a".repeat(64);
  const card = (await board.submitPreparedWorktree({ key, path: checkout, assignee: "default" },
    "Disposable native archive verification", "Complete this disposable task only.")).taskId;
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
  const operation = randomUUID();
  const original = await board.prepareReviewedArchive(operation, { approval: "b".repeat(64), card, run: Number(active.activeRunId) });
  const authorize = () => {};
  assert.deepEqual(await board.archiveReviewedRun(original, authorize), { denied: "live-claim" });
  assert.equal((await board.observePreparedWorktree(scope))?.activeRunId, active.activeRunId);
  canComplete.resolve();
  await until(async () => {
    const observed = await board.observePreparedWorktree(scope);
    return observed?.status === "done" && observed.workerSettled && observed.runId === active.activeRunId;
  }, "Hermes did not confirm the same native worker's exit", 45_000);
  assert.equal(completions, 1);
  const runs = () => {
    const database = new DatabaseSync(join(home, "kanban.db"), { readOnly: true });
    try { return database.prepare("SELECT * FROM task_runs WHERE task_id=? ORDER BY id").all(card); }
    finally { database.close(); }
  };
  const history = runs();
  const previous = process.env.PRAXIS_PREVIOUS_HERMES_BIN;
  if (previous) assert.ok("unavailable" in await connect(previous).archiveReviewedRun(original, authorize));
  const stale = await board.prepareReviewedArchive(randomUUID(),
    { approval: "b".repeat(64), card, run: Number(active.activeRunId) + 1 });
  assert.deepEqual(await board.archiveReviewedRun(stale, authorize), { denied: "latest-run" });
  const revoked = new Error("The current operator approval is stale");
  await assert.rejects(board.archiveReviewedRun(original, () => { throw revoked; }), error => error === revoked);
  assert.equal(board.observeReviewedArchive(original), undefined);
  assert.equal((await board.observePreparedWorktree(scope))?.status, "done");
  const receipt = await board.archiveReviewedRun(original, authorize);
  assert.deepEqual(receipt, { operation, digest: original.digest, approval: original.scope.approval,
    card, run: Number(active.activeRunId), archived: "archived" });
  const reopened = connect();
  assert.deepEqual(reopened.observeReviewedArchive(original), receipt);
  assert.equal(reopened.observeReviewedArchive({ ...original, digest: "d".repeat(64) }), undefined);
  assert.equal(reopened.observeReviewedArchive(stale), undefined);
  assert.deepEqual(await reopened.archiveReviewedRun(original, authorize), receipt);
  const observed = await reopened.observePreparedWorktree(scope);
  assert.equal(observed?.status, "archived");
  assert.equal(observed?.runId, active.activeRunId);
  assert.equal(observed?.release, true);
  assert.deepEqual(runs(), history);
  t.diagnostic(JSON.stringify({ card, run: active.activeRunId, released: observed.release, receiptRecovered: true,
    unchangedRunCount: history.length, provider: "disposable loopback" }));
});
