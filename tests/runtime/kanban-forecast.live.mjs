import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OperationalStore } from "@praxis/state";
import { startShell, stopProcess } from "./hermes/fixture.mjs";

test("the guarded forecast edit retains one Windows Hermes card and its forecast history across host restart", { timeout: 120_000 }, async (t) => {
  const executable = process.env.PRAXIS_HERMES_BIN;
  assert.ok(executable, "Set PRAXIS_HERMES_BIN to the pinned Windows Hermes launcher");
  const fixture = await mkdtemp(join(tmpdir(), "praxis-forecast-windows-"));
  const home = join(fixture, "hermes");
  const database = join(fixture, "state.sqlite");
  const workspaceId = "workspace_forecast_fixture";
  const operator = randomBytes(32).toString("base64url");
  let shell;
  t.after(async () => {
    await stopProcess(shell?.processHandle);
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
  });
  await mkdir(home);
  const store = new OperationalStore(database);
  try {
    const workspace = { name: "Forecast workspace", root: fixture, kind: "personal", mode: "existing" };
    store.workspaces.register(store.workspaces.beginPreparation(workspace), {
      ...workspace, id: workspaceId, schemaVersion: 1, onboarding: { discovery: "ready", managerInit: "skipped" },
    });
    assert.equal(store.workspaces.snapshot().selected?.id, workspaceId);
  } finally { store.close(); }

  const launch = () => startShell(fixture, {
    HOME: fixture, USERPROFILE: fixture, PRAXIS_MCP_CONFIG_FILE: undefined,
    PRAXIS_KANBAN_HERMES_BIN: executable, PRAXIS_KANBAN_HERMES_HOME: home,
    PRAXIS_KANBAN_HERMES_RUNTIME_HOME: home, PRAXIS_KANBAN_BOARD: "default",
    PRAXIS_KANBAN_DATABASE: database, PRAXIS_GITHUB_TOKEN: undefined,
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash("sha256").update(operator).digest("hex"),
  });
  const request = (path, body, credential = operator) => fetch(new URL(`api/kanban${path}`, shell.origin), {
    method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Origin: new URL(shell.origin).origin, Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
  });
  shell = await launch();
  const intake = await request("/intake", { workspaceId, requestId: "forecast-fixture", title: "Cold-start forecast", requirements: "Preserve the exact held native card." });
  assert.equal(intake.status, 200);
  const { openTicket: { nativeId } } = await intake.json();
  const initial = (await (await request("")).json()).tasks.find((task) => task.nativeId === nativeId);
  assert.equal(initial.status, "blocked");
  assert.equal(initial.forecastEdit.expectedRevision, 1);
  const observations = () => {
    const native = new DatabaseSync(join(home, "kanban.db"), { readOnly: true });
    try {
      return { status: native.prepare("SELECT status FROM tasks WHERE id=?").get(nativeId).status,
        runs: native.prepare("SELECT count(*) AS runs FROM task_runs WHERE task_id=?").get(nativeId).runs };
    } finally { native.close(); }
  };
  const before = observations();
  const edit = { ...initial.forecastEdit, cardId: nativeId, requestId: randomUUID(), basis: "Operator planning assumption",
    ranges: { activeMinutes: { low: 15, high: 30 }, elapsedMinutes: { low: 30, high: 60 }, inputTokens: { low: 0, high: 1000 } } };
  assert.equal((await request("/forecast", edit, "incorrect-operator")).status, 401);
  assert.equal((await request("/forecast", { ...edit, workspaceId: "workspace_other" })).status, 403);
  assert.equal((await request("/forecast", { ...edit, ranges: { ...edit.ranges, inputTokens: { low: 0.1, high: 100 } } })).status, 400);
  const saved = await request("/forecast", edit);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { nativeId, revision: 2 });

  await stopProcess(shell.processHandle);
  shell = await launch();
  const replay = await request("/forecast", edit);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { nativeId, revision: 2 });
  assert.equal((await request("/forecast", { ...edit, requestId: randomUUID() })).status, 409);
  const board = await (await request("")).json();
  const reopened = board.tasks.find((task) => task.nativeId === nativeId);
  assert.equal(reopened.forecastEdit.expectedRevision, 2);
  assert.deepEqual(reopened.estimate.map((section) => section.heading), ["Original estimate", "Revised estimate", "Configured per-task caps", "Actual usage"]);
  assert.match(JSON.stringify(reopened.estimate[1]), /Operator-supplied baseline.*Operator planning assumption|Operator planning assumption.*Operator-supplied baseline/);
  assert.match(JSON.stringify(reopened.estimate[1]), /15–30.*30–60.*Unavailable — no applicable tariff/);
  assert.deepEqual(observations(), before);
  t.diagnostic(JSON.stringify({ cardId: nativeId, originalRevision: 1, savedRevision: 2, retryAfterRestart: true, native: before }));
});
