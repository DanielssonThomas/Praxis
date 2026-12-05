import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { defaultSettings, readSettings, saveSettings, updateSettings } from "@praxis/settings";
import { createSettingsServer } from "@praxis/settings/http";

const execute = promisify(execFile);
const settings = {
  schemaVersion: 1,
  policy: { axiomEnabled: false, profiles: ["engineering"] },
  manager: { runtime: "hermes", profile: "praxis-manager", model: "provider/manager-model" },
  worker: { runtime: "codex", model: "worker-model" },
  budgets: { maxTaskTokens: 20_000, maxTaskUsd: 2.5 },
  memory: { enabled: true },
  display: { autoPresent: false },
};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "praxis-settings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "settings.json");
}

async function startEditor(t, path) {
  const server = createSettingsServer(path);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("config defaults are usable without writing a file", async (t) => {
  const path = await fixture(t);
  const defaults = await readSettings(path);
  assert.deepEqual(defaults, defaultSettings());
  assert.equal(defaults.schemaVersion, 1);
  assert.equal(defaults.manager.runtime, "hermes");
  assert.equal(defaults.policy.axiomEnabled, true);
  assert.equal(defaults.memory.enabled, true);
  assert.equal(defaults.display.autoPresent, true);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("one readable config round-trips in a fresh process with separate settings toggles", async (t) => {
  const path = await fixture(t);
  assert.deepEqual(await saveSettings(path, settings), settings);
  const content = await readFile(path, "utf8");
  assert.ok(content.includes('\n  "schemaVersion"'));
  assert.deepEqual(JSON.parse(content), settings);

  const program = `
    import { readSettings } from "@praxis/settings";
    process.stdout.write(JSON.stringify(await readSettings(process.argv[1])));
  `;
  const { stdout } = await execute(process.execPath, ["--input-type=module", "--eval", program, path], { timeout: 15_000 });
  assert.deepEqual(JSON.parse(stdout), settings);

  const updated = {
    ...settings,
    policy: { ...settings.policy, axiomEnabled: true },
    memory: { enabled: false },
    display: { autoPresent: true },
  };
  await saveSettings(path, updated);
  assert.deepEqual(await readSettings(path), updated);
});

test("invalid values and secret fields are rejected without altering a saved config", async (t) => {
  const path = await fixture(t);
  await saveSettings(path, settings);
  await assert.rejects(
    saveSettings(path, { ...settings, budgets: { maxTaskTokens: -2, maxTaskUsd: 2.5 } }),
    { code: "invalid_settings", message: /budgets\.maxTaskTokens/ },
  );
  await assert.rejects(
    saveSettings(path, { ...settings, manager: { ...settings.manager, apiKey: "private-fixture-value" } }),
    (error) => error.code === "invalid_settings" && !error.message.includes("private-fixture-value"),
  );
  await assert.rejects(
    saveSettings(path, { ...settings, bypassHostPermissions: true }),
    { code: "invalid_settings" },
  );
  assert.deepEqual(await readSettings(path), settings);
  assert.doesNotMatch(await readFile(path, "utf8"), /apiKey|private-fixture-value|bypassHostPermissions/);

  await writeFile(path, "{not json");
  await assert.rejects(readSettings(path), { code: "invalid_settings", message: /valid JSON/ });
});

test("the documented settings editor serves real data and keeps its write boundary with Axiom disabled", async (t) => {
  const path = await fixture(t);
  const origin = await startEditor(t, path);
  const page = await fetch(`${origin}/settings`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form[^>]*id="settings"/);

  const endpoint = `${origin}/api/settings`;
  const get = async () => (await fetch(endpoint)).json();
  const put = (value, source) => fetch(endpoint, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: source },
    body: JSON.stringify(value),
  });
  assert.deepEqual(await get(), defaultSettings());
  const saved = await put(settings, origin);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), settings);

  const foreign = await put({ ...settings, memory: { enabled: false } }, "http://localhost:3128");
  assert.equal(foreign.status, 403);
  const invalid = await put({ ...settings, budgets: { maxTaskTokens: -1, maxTaskUsd: null } }, origin);
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /budgets\.maxTaskTokens/);
  assert.deepEqual(await get(), settings);
});

async function pauseWriter(t, path, field = "memory") {
  const release = path + ".release-fixture";
  const program = `
    import { existsSync } from "node:fs";
    import { updateSettings } from "@praxis/settings";
    const [path, release, field] = process.argv.slice(1);
    await updateSettings(path, (current) => {
      process.send("read-current");
      const paused = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 8_000;
      while (!existsSync(release)) {
        if (Date.now() >= deadline) throw new Error("The fixture writer was not released");
        Atomics.wait(paused, 0, 0, 20);
      }
      return field === "display"
        ? { ...current, display: { autoPresent: true } }
        : { ...current, memory: { enabled: false } };
    });
  `;
  const writer = spawn(process.execPath, ["--input-type=module", "--eval", program, path, release, field], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(writer, "exit");
  t.after(async () => {
    if (writer.exitCode === null && writer.signalCode === null) writer.kill();
    await exit;
  });
  const [message] = await Promise.race([once(writer, "message"), exit]);
  assert.equal(message, "read-current");
  return { writer, exit, release: () => writeFile(release, "continue") };
}

test("independent writers preserve field updates from the latest settings", { timeout: 15_000 }, async (t) => {
  const path = await fixture(t);
  const first = await pauseWriter(t, path);
  const second = updateSettings(path, current => ({ ...current, display: { autoPresent: false } }));
  await Promise.race([second, delay(900)]);
  await first.release();
  await second;
  assert.deepEqual(await first.exit, [0, null]);
  const retained = await readSettings(path);
  assert.deepEqual(retained.memory, { enabled: false });
  assert.deepEqual(retained.display, { autoPresent: false });
});

test("a terminated writer relinquishes the lock without replacing settings", { timeout: 15_000 }, async (t) => {
  const path = await fixture(t);
  const first = await pauseWriter(t, path);
  first.writer.kill();
  await first.exit;
  assert.deepEqual(await readSettings(path), defaultSettings());
  const next = await updateSettings(path, current => ({ ...current, display: { autoPresent: false } }));
  assert.deepEqual(next.display, { autoPresent: false });
  assert.deepEqual(next.memory, { enabled: true });
});

test("the setup worker preference retains a concurrent update to another settings field", { timeout: 15_000 }, async (t) => {
  const { setWorkerRuntime } = await import("@praxis/settings");
  assert.equal(typeof setWorkerRuntime, "function", "Setup needs a worker runtime update through the settings owner");
  const path = await fixture(t);
  await saveSettings(path, settings);
  const first = await pauseWriter(t, path, "display");
  const setup = setWorkerRuntime(path, "hermes");
  await Promise.race([setup, delay(900)]);
  await first.release();
  await setup;
  assert.deepEqual(await first.exit, [0, null]);
  const retained = await readSettings(path);
  assert.deepEqual(retained.worker, { runtime: "hermes", model: settings.worker.model });
  assert.deepEqual(retained.display, { autoPresent: true });
});
