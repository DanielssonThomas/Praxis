import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { OperationalStore } from "@praxis/state";
import { TicketForecastService } from "../../packages/shell/dist/ticket-forecast.js";

const identity = { board: "default", cardId: "t_abcd1234" };
test("native observation enrolls the same board/card once across reopen, independent of forecast revisions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'praxis-native-enrollment-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, 'state.sqlite');
  for (const expected of [true, false]) {
    const store = new OperationalStore(file);
    try {
      assert.equal(store.ticketForecasts.enqueue(identity), expected);
      assert.equal(store.ticketForecasts.enqueue({...identity, board:'other'}), expected);
      assert.equal(store.ticketForecasts.enqueue(identity), false);
      assert.deepEqual(store.ticketForecasts.history(identity), []);
    } finally {store.close();}
  }
});

const dimensions = { repository: "praxis", ticketClass: "feature", executor: "hermes", model: "model-a" };
const sample = { ...dimensions, activeMinutes: 60, elapsedMinutes: 180, inputTokens: 2000, outputTokens: 500 };

test('confirmed intake and prepared workspace profile produce numeric estimates without seeding a forecast', async t => {
  const { enrollNativeForecast } = await import('@praxis/kanban/http');
  const { readTicketEstimate } = await import('../../packages/shell/dist/ticket-forecast-queue.js');
  const store = new OperationalStore(':memory:'); t.after(() => store.close());
  const workspaceId = 'workspace_native', workspace = {name:'Native',root:process.cwd(),kind:'personal',mode:'existing'};
  store.workspaces.register(store.workspaces.beginPreparation(workspace),{...workspace,id:workspaceId,schemaVersion:1,onboarding:{discovery:'ready',managerInit:'skipped'}});
  store.workspaces.registerRepositories(workspaceId,[{path:process.cwd(),label:'Example',alias:'Example',repositoryAnchor:null,checkoutAnchor:null,checkoutRootAnchor:'fixture',remoteKey:null}]);
  store.managerDelegations.selectProfile(workspaceId,{name:'worker',provider:'fixture',model:'observed-model',identity:'a'.repeat(64)});
  const reader = {intakeBoard:'fixture',worktreeBoard:'managed',forecastBoard:identity.board};
  const prior = 't_41414141', mismatch = 't_31313131';
  for (const cardId of [prior, mismatch, identity.cardId]) {
    const receipt = store.ticketIntake.reserve(reader.intakeBoard,{workspaceId,requestId:cardId,title:'Held work',requirements:'Fixture'});
    store.ticketIntake.bind(receipt.id,cardId,true);
    enrollNativeForecast(store,reader,cardId,workspaceId);
  }
  store.completionActuals.observe({schemaVersion:1,taskId:'task_prior',sessionId:'session_prior',ticket:{...identity,cardId:prior},
    runtime:'hermes',model:'observed-model',attemptId:'1',runId:'1',startedAt:'2026-12-01T10:00:00Z',endedAt:'2026-12-01T10:04:00Z',
    usage:{schemaVersion:1,id:'usage_prior',sessionId:'session_prior',metering:'reported',inputTokens:40,outputTokens:0}});
  store.completionActuals.observe({schemaVersion:1,taskId:'task_mismatch',sessionId:'session_mismatch',ticket:{...identity,cardId:mismatch},
    runtime:'hermes',model:'other-model',attemptId:'1',runId:'1',startedAt:'2026-12-01T10:00:00Z',endedAt:'2026-12-01T11:00:00Z'});
  const view = readTicketEstimate()(store,identity,true,() => [mismatch,prior]);
  assert.equal(view[1].heading,'Revised estimate');
  assert.deepEqual(store.ticketForecasts.history(identity).at(-1).ranges,{elapsedMinutes:{low:2,high:6},inputTokens:{low:20,high:60},outputTokens:{low:0,high:0}});
});

test('card projection preserves prior receipts, compares like units and never queries workspace history for an unbound card', async t => {
  const { readTicketEstimate } = await import('../../packages/shell/dist/ticket-forecast-queue.js');
  const project = readTicketEstimate({maxTaskTokens: 500, maxTaskUsd: 0});
  const store = new OperationalStore(':memory:');
  t.after(() => store.close());
  const service = new TicketForecastService(store.ticketForecasts);
  const completed = {...identity, cardId:'t_22223333'};
  for (const ticket of [identity, completed]) {
    service.revise({identity:ticket,dimensions,basis:'Supplied fixture baseline',samples:[sample]});
    const sessionId = `session_${ticket.cardId}`;
    store.completionActuals.observe({schemaVersion:1, taskId:`task_${ticket.cardId}`,sessionId,ticket,runtime:'hermes',
      runId:'1',attemptId:'1',startedAt:'2026-12-01T10:00:00Z',endedAt:'2026-12-01T10:04:00Z',
      usage:{schemaVersion:1,id:`usage_${ticket.cardId}`,sessionId,metering:'reported',inputTokens:0,outputTokens:20}});
  }
  const denied = project(store,identity,false,() => assert.fail('unbound history lookup'));
  assert.match(JSON.stringify(denied.at(-1)),/workspace unbound/);
  assert.match(JSON.stringify(denied.at(-1)),/0 \(1\/1 attempts\)/);
  const view = project(store,identity,true,() => [identity.cardId, completed.cardId]);
  assert.deepEqual(view.map(x=>x.heading),['Original estimate','Revised estimate','Configured per-task caps','Actual usage']);
  assert.match(JSON.stringify(view[1]),/0–0 · actual within range/);
  assert.match(JSON.stringify(view[1]),/no applicable tariff/);
  assert.match(JSON.stringify(view[2]),/0 USD/);
  const actual = Object.fromEntries(view[3].rows.map(r=>[r.label,r.value]));
  assert.equal(actual['Active time (minutes)'],'Unavailable — not measured');
  assert.equal(actual['Elapsed time (minutes)'],'4 (1/1 attempts)');
  assert.equal(actual['Input tokens'],'0 (1/1 attempts)');
  assert.match(actual['Attempt interval'],/10:00:00Z → .*10:04:00Z/);
  assert.deepEqual(project(store,identity,true,() => [completed.cardId]),view);
  assert.equal(service.history(identity).length,2);
});

test("Reports compares original and latest minutes, retains partial token and currency coverage", async () => {
  const { projectCompletionActuals } = await import('../../packages/shell/dist/report-projection.js');
  const store = new OperationalStore(':memory:');
  try {
    const forecasts = new TicketForecastService(store.ticketForecasts);
    const tariff = {executor:'hermes',model:'model-a',currency:'USD',inputPerMillion:1,outputPerMillion:1};
    for (const minutes of [1,2]) forecasts.revise({ identity, dimensions, samples:[], basis:'fixture', pricing:{kind:'tariff',tariff},
      baseline:{activeMinutes:{low:minutes,high:minutes},inputTokens:{low:0,high:0},outputTokens:{low:0,high:0}} });
    const first = { schemaVersion:1,taskId:'task_fixture',sessionId:'session_fixture',ticket:identity,runtime:'hermes',
      runId:'1',attemptId:'1', startedAt:'2026-12-01T00:00:00Z',endedAt:'2026-12-01T00:01:00Z' };
    const usage = { schemaVersion:1,id:'usage_first',sessionId:first.sessionId,metering:'reported',inputTokens:0,cost:{amount:0,currency:'EUR'} };
    store.completionActuals.observe({...first,usage}); store.completionActuals.observe({...first,usage});
    let report = projectCompletionActuals(store,identity);
    assert.equal(report.original.comparison.activeMinutes,'within'); assert.equal(report.latest.comparison.activeMinutes,'below');
    assert.equal(report.original.comparison.inputTokens,'within'); assert.equal(report.latest.cost.comparison,null);
    assert.equal(report.original.comparison.outputTokens,null);
    store.completionActuals.observe({...first,runId:'2',attemptId:'2',startedAt:'2026-12-01T00:03:00Z',endedAt:'2026-12-01T00:04:00Z'});
    report = projectCompletionActuals(store,identity);
    assert.deepEqual(report.actual.inputTokens,{observed:0,covered:1,attempts:2});
    assert.equal(report.actual.elapsedMinutes.observed,4); assert.equal(report.latest.comparison.activeMinutes,'within');
    assert.equal(report.latest.comparison.inputTokens,null); assert.deepEqual(report.costs,[{currency:'EUR',observed:0,covered:1,attempts:2}]);
    assert.throws(() => store.completionActuals.observe({...first,endedAt:'2026-12-01T00:02:00Z'}), e => /Conflicting/.test(e.cause?.message));
    assert.deepEqual(projectCompletionActuals(store,identity), report);
  } finally {store.close();}
});

test("forecast service retains original and revised ranges by native card identity", () => {
  const store = new OperationalStore(":memory:");
  try {
    const service = new TicketForecastService(store.ticketForecasts);
    const original = service.revise({ identity, dimensions, samples: [sample], basis: "One prior task" });
    const revised = service.revise({ identity, dimensions, samples: [sample, { ...sample, activeMinutes: 90 }], basis: "Additional history" });
    assert.equal(original.revision, 1);
    assert.equal(revised.revision, 2);
    assert.equal(original.confidence, "provisional");
    assert.equal(original.cost.kind, "unknown_rate");
    assert.deepEqual(service.history(identity), [original, revised]);
  } finally { store.close(); }
});

test("comparables, missing units and applicable pricing remain distinct", () => {
  const store = new OperationalStore(":memory:");
  try {
    const service = new TicketForecastService(store.ticketForecasts);
    const other = { ...sample, model: "other", inputTokens: 999999 };
    const base = { identity, dimensions, samples: [sample, other], basis: "One matching observation" };
    const first = service.revise(base);
    assert.equal(first.comparableCount, 1);
    assert.deepEqual(first.ranges.inputTokens, { low: 1000, high: 3000 });
    assert.deepEqual(first.ranges.elapsedMinutes, { low: 90, high: 270 });
    assert.equal(first.cost.kind, "unknown_rate");
    for (const kind of ["subscription", "local"]) {
      const forecast = service.revise({ ...base, pricing: { kind } });
      assert.equal(forecast.cost.kind, kind);
      assert.deepEqual(forecast.ranges.inputTokens, first.ranges.inputTokens);
    }
    const tariff = { executor: "hermes", model: "model-a", currency: "USD", inputPerMillion: 2, outputPerMillion: 10 };
    const priced = service.revise({ ...base, pricing: { kind: "tariff", tariff } });
    assert.deepEqual(priced.cost.range, { low: 0.0045, high: 0.0135 });
    assert.throws(() => service.revise({ ...base, pricing: { kind: "tariff", tariff: { ...tariff, model: "other" } } }), /not applicable/);
    const partial = service.revise({ ...base, samples: [{ ...dimensions, inputTokens: 42 }], pricing: { kind: "tariff", tariff } });
    assert.equal(partial.cost.kind, "missing_usage");
    assert.equal(partial.ranges.outputTokens, undefined);
    assert.deepEqual(service.history(identity).at(-1), partial);
    assert.throws(() => service.revise({ ...base, samples: [] }), /baseline/);
    const baseline = service.revise({ ...base, samples: [], baseline: { activeMinutes: { low: 10, high: 30 } } });
    assert.equal(baseline.confidence, "provisional");
    assert.equal(baseline.ranges.inputTokens, undefined);
  } finally { store.close(); }
});

test("concurrent process revisions survive reopen without replacing original", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "praxis-forecast-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  const store = new OperationalStore(path);
  const service = new TicketForecastService(store.ticketForecasts);
  const original = service.revise({ identity, dimensions, samples: [sample], basis: "Original" });
  store.close();
  const script = `import { OperationalStore } from '@praxis/state';
    import { TicketForecastService } from './packages/shell/dist/ticket-forecast.js';
    const [path, request] = process.argv.slice(1);
    const store = new OperationalStore(path);
    try { new TicketForecastService(store.ticketForecasts).revise(JSON.parse(request)); } finally { store.close(); }`;
  const request = JSON.stringify({ identity, dimensions, samples: [sample], basis: "Concurrent revision" });
  const execute = promisify(execFile);
  await Promise.all(Array.from({ length: 4 }, () => execute(process.execPath, ["--input-type=module", "--eval", script, path, request], { timeout: 15000 })));
  const reopened = new OperationalStore(path);
  try {
    const history = new TicketForecastService(reopened.ticketForecasts).history(identity);
    assert.deepEqual(history[0], original);
    assert.deepEqual(history.map((record) => record.revision), [1, 2, 3, 4, 5]);
    assert.deepEqual(reopened.ticketForecasts.history({ ...identity, board: "other" }), []);
  } finally { reopened.close(); }
});

test("partial history uses supplied baseline for missing units and preserves other records", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "praxis-forecast-isolation-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  const store = new OperationalStore(path);
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TABLE configured_budget (card_id TEXT, cap REAL); CREATE TABLE observed_actuals (card_id TEXT, units REAL); INSERT INTO configured_budget VALUES ('t_abcd1234', 42); INSERT INTO observed_actuals VALUES ('t_abcd1234', 77)");
    const service = new TicketForecastService(store.ticketForecasts);
    const baseline = { activeMinutes: { low: 10, high: 30 }, elapsedMinutes: { low: 30, high: 90 }, inputTokens: { low: 100, high: 300 }, outputTokens: { low: 50, high: 100 } };
    for (const cardId of ["t_abcd1234", "t_11111111", "t_22222222"]) {
      const request = { identity: { board: "default", cardId }, dimensions, samples: [{ ...dimensions, inputTokens: 200 }], baseline, basis: "Sparse history and supplied baseline" };
      const forecast = service.revise(request);
      assert.deepEqual(forecast.ranges.activeMinutes, baseline.activeMinutes);
      assert.deepEqual(forecast.ranges.elapsedMinutes, baseline.elapsedMinutes);
      assert.deepEqual(forecast.ranges.outputTokens, baseline.outputTokens);
      assert.deepEqual(forecast.ranges.inputTokens, { low: 100, high: 300 });
      assert.equal(forecast.confidence, "provisional");
      service.revise(request);
      assert.equal(service.history(request.identity).length, 2);
    }
    assert.deepEqual({ ...database.prepare("SELECT * FROM configured_budget").get() }, { card_id: "t_abcd1234", cap: 42 });
    assert.deepEqual({ ...database.prepare("SELECT * FROM observed_actuals").get() }, { card_id: "t_abcd1234", units: 77 });
  } finally { database.close(); store.close(); }
});

test("an operator baseline preserves exact forecast identity and retries atomically across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "praxis-operator-forecast-"));
  const file = join(dir, "state.sqlite");
  let store = new OperationalStore(file);
  try {
    const request = {
      ...identity, workspaceId: "workspace_fixture", requestId: "2bffb930-c49d-4ed1-b558-7555d3223634",
      expectedRevision: 1, basis: "Operator planning assumption",
      ranges: { activeMinutes: { low: 2, high: 5 }, elapsedMinutes: { low: 10, high: 20 },
        inputTokens: { low: 100, high: 120 }, outputTokens: { low: 20, high: 30 } },
    };
    const original = store.ticketForecasts.append({ schemaVersion: 1, identity, dimensions: null,
      ranges: {}, comparableCount: 0, confidence: "provisional", basis: "No comparable measurements",
      createdAt: new Date().toISOString(), cost: { kind: "unknown_rate" } });
    assert.deepEqual(store.ticketForecasts.saveOperatorBaseline(request, () => false), { status: "unauthorized" });
    const saved = store.ticketForecasts.saveOperatorBaseline(request, () => true);
    assert.equal(saved.status, "saved");
    assert.equal(saved.forecast.revision, 2);
    assert.deepEqual(saved.forecast.identity, identity);
    assert.deepEqual(saved.forecast.ranges, request.ranges);
    assert.equal(saved.forecast.cost.kind, "unknown_rate");
    assert.equal(saved.forecast.confidence, "provisional");
    store.close();
    store = new OperationalStore(file);
    assert.deepEqual(store.ticketForecasts.saveOperatorBaseline(request, () => true), saved);
    assert.deepEqual(store.ticketForecasts.saveOperatorBaseline({ ...request, basis: "Changed request" }, () => true), { status: "stale" });
    assert.deepEqual(store.ticketForecasts.saveOperatorBaseline({ ...request, requestId: "9af33a82-74ac-44e1-9ae3-a5adff7ba32f" }, () => true), { status: "stale" });
    assert.throws(() => store.ticketForecasts.saveOperatorBaseline({ ...request, ranges: { ...request.ranges,
      inputTokens: { low: 0.1, high: 2 } } }, () => true));
    assert.deepEqual(store.ticketForecasts.history(identity), [original, saved.forecast]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("late workspace dimensions do not erase an operator baseline before comparable observations", async (t) => {
  const { enrollNativeForecast } = await import("@praxis/kanban/http");
  const { readTicketEstimate } = await import("../../packages/shell/dist/ticket-forecast-queue.js");
  const directory = mkdtempSync(join(tmpdir(), "praxis-late-forecast-"));
  const database = join(directory, "state.sqlite");
  let store = new OperationalStore(database);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const workspaceId = "workspace_late_forecast";
  const workspace = { name: "Late metadata", root: directory, kind: "personal", mode: "existing" };
  store.workspaces.register(store.workspaces.beginPreparation(workspace), {
    ...workspace, id: workspaceId, schemaVersion: 1, onboarding: { discovery: "ready", managerInit: "skipped" },
  });
  const reader = { intakeBoard: "fixture", worktreeBoard: "managed", forecastBoard: identity.board };
  const bind = (cardId) => {
    const receipt = store.ticketIntake.reserve(reader.intakeBoard, { workspaceId, requestId: cardId, title: "Held work", requirements: "Fixture" });
    store.ticketIntake.bind(receipt.id, cardId, true);
    return enrollNativeForecast(store, reader, cardId, workspaceId);
  };
  bind(identity.cardId);
  const ranges = { activeMinutes: { low: 2, high: 5 }, elapsedMinutes: { low: 6, high: 10 } };
  assert.equal(store.ticketForecasts.saveOperatorBaseline({ ...identity, workspaceId, expectedRevision: 1, ranges,
    requestId: "0b2f2919-be66-4bdb-b4a3-dd7cce58bee1", basis: "Operator supplied an initial range" }, () => true).status, "saved");
  store.workspaces.registerRepositories(workspaceId, [{ path: directory, label: "Fixture", alias: "Fixture", repositoryAnchor: null,
    checkoutAnchor: null, checkoutRootAnchor: "fixture", remoteKey: null }]);
  store.managerDelegations.selectProfile(workspaceId, { name: "worker", provider: "fixture", model: "model-a", identity: "b".repeat(64) });
  store.close();
  store = new OperationalStore(database);
  const { attribution } = enrollNativeForecast(store, reader, identity.cardId, workspaceId);
  const estimate = readTicketEstimate();
  const view = estimate(store, identity, true, () => [], attribution);
  assert.equal(store.ticketForecasts.history(identity).length, 2);
  assert.match(JSON.stringify(view[1]), /Operator supplied an initial range.*2–5.*6–10/);

  const comparable = "t_1234abcd";
  bind(comparable);
  store.completionActuals.observe({ schemaVersion: 1, taskId: "task_sample_late", sessionId: "session_sample_late",
    ticket: { ...identity, cardId: comparable }, runtime: "hermes", model: "model-a", attemptId: "1", runId: "1",
    startedAt: "2026-12-01T10:00:00Z", endedAt: "2026-12-01T10:20:00Z" });
  estimate(store, identity, true, () => [comparable], attribution);
  const updated = store.ticketForecasts.history(identity);
  assert.equal(updated.length, 3);
  assert.deepEqual(updated[2].ranges, { activeMinutes: { low: 2, high: 5 }, elapsedMinutes: { low: 10, high: 30 } });
  assert.equal(updated[2].dimensionBasis, "workspace_profile");
});
