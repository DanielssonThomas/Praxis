import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { OperationalStore } from "@praxis/state";
import { TicketForecastService } from "../packages/shell/dist/ticket-forecast.js";

const identity = { board: "default", cardId: "t_abcd1234" };
const dimensions = { repository: "praxis", ticketClass: "feature", executor: "hermes", model: "model-a" };
const sample = { ...dimensions, activeMinutes: 60, elapsedMinutes: 180, inputTokens: 2000, outputTokens: 500 };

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
