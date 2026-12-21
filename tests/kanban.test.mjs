import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitHubIssueProvider, HermesKanban, KanbanBoard } from "@praxis/kanban";
import { OperationalStore } from "@praxis/state";

const nativeId = "t_aabbcc11";
const task = { schemaVersion: 1, id: "task_hermes_fixture", title: "Native board task" };
const native = { nativeId, task, assignee: "default", status: "ready" };
const fixtureToken = "fixture-github-credential";
const issue = { provider: "github", repository: "owner/project", number: 7 };

test("concurrent native list reads share recovery but completed reads are fresh", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-list-fixture-"));
  const previous = process.cwd();
  t.after(async () => { process.chdir(previous); await rm(directory, { recursive: true, force: true }); });
  await writeFile(join(directory, "kanban"), `
    const fs = require('node:fs');
    const path = require('node:path');
    const log = path.join(process.env.HERMES_HOME, 'calls');
    fs.appendFileSync(log, 'call\\n');
    const count = fs.readFileSync(log, 'utf8').trim().split('\\n').length;
    setTimeout(() => {
      if (count === 1) { console.error('fixture private diagnostic'); process.exit(1); }
      console.log(JSON.stringify([{id:'t_aabbcc11',title:'read '+count,status:'ready'}]));
    }, 150);
  `);
  process.chdir(directory);
  const reader = new HermesKanban({ executable: process.execPath, home: directory });
  const [first, second] = await Promise.all([reader.list(), reader.list()]);
  assert.equal(first[0].task.title, "read 2");
  assert.deepEqual(second, first);
  first[0].task.title = "Local display";
  assert.equal(second[0].task.title, "read 2", "each caller owns its projection");
  assert.equal((await reader.list())[0].task.title, "read 3");
  assert.equal((await readFile(join(directory, "calls"), "utf8")).trim().split("\n").length, 3);
});

test("list failures are isolated, bounded and redacted without replaying writes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-list-cases-"));
  const previous = process.cwd();
  t.after(async () => { process.chdir(previous); await rm(directory, { recursive: true, force: true }); });
  await writeFile(join(directory, "kanban"), `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const board = args[args.indexOf('--board') + 1];
    const command = args[args.indexOf('--board') + 2];
    const file = path.join(process.env.HERMES_HOME, board + '-' + command);
    fs.appendFileSync(file, 'x');
    const count = fs.readFileSync(file, 'utf8').length;
    const fail = () => { console.error('fixture secret denied'); process.exit(1); };
    if (command !== 'list' || board === 'refusal') return fail();
    if (board === 'persistent' || (board === 'stale' && count > 1)) {
      console.error('fixture secret'); process.exit(1);
    }
    if (board === 'invalid') return console.log('fixture secret invalid json');
    if (board === 'schema') return console.log('{}');
    if (board === 'large') return process.stdout.write("x".repeat(4 * 1024 * 1024 + 128));
    if (board === 'unresponsive') return setTimeout(() => process.exit(1), 20000);
    if (board === 'budget') {
      return setTimeout(() => { console.error('fixture secret'); process.exit(1); }, count === 1 ? 5000 : 10000);
    }
    setTimeout(() => console.log(JSON.stringify([{id:'t_aabbcc11',title:board,status:'ready'}])), 150);
  `);
  process.chdir(directory);
  const reader = (board) => new HermesKanban({ executable: process.execPath, home: directory, board });
  const count = async (board, command = "list") => (await readFile(join(directory, `${board}-${command}`), "utf8")).length;
  const [a, b] = await Promise.all([reader("alpha").list(), reader("beta").list()]);
  assert.equal(a[0].task.title, "alpha");
  assert.equal(b[0].task.title, "beta");
  assert.equal(await count("alpha"), 1);
  assert.equal(await count("beta"), 1);
  const safeFailure = async (action, pattern) => assert.rejects(action, error => {
    assert.equal(error.code, "unavailable");
    assert.match(error.message, pattern);
    assert.doesNotMatch(String(error.stack), /fixture secret|kanban --board/i);
    assert.equal(error.cause, undefined);
    return true;
  });
  await safeFailure(reader("refusal").list(), /process failed/i);
  assert.equal(await count("refusal"), 1);
  await safeFailure(reader("persistent").list(), /process failed/i);
  assert.equal(await count("persistent"), 2);
  for (const board of ["invalid", "schema"]) {
    await safeFailure(reader(board).list(), /invalid/i);
    assert.equal(await count(board), 1);
  }
  await safeFailure(new HermesKanban({ executable: join(directory, "missing.exe"), home: directory }).list(), /not found/i);
  await safeFailure(reader("large").list(), /size limit/i);
  assert.equal(await count("large"), 1);
  const stale = reader("stale");
  assert.equal((await stale.list())[0].task.title, "stale");
  await safeFailure(stale.list(), /process failed/i);
  assert.equal(await count("stale"), 3);
  await assert.rejects(reader("write").createHeld("key", "title", "body"));
  await assert.rejects(reader("write").inspect(nativeId));
  assert.equal(await count("write", "create"), 1);
  assert.equal(await count("write", "show"), 1);
  // Model the Windows interval between requesting termination and releasing the working directory.
  const kill = ChildProcess.prototype.kill;
  let closed = false;
  let released;
  let unresponsive;
  t.mock.method(ChildProcess.prototype, "kill", function (signal) {
    if (signal === "SIGKILL" && this.spawnargs[0] === process.execPath &&
        this.spawnargs.slice(1).join(" ") === "kanban --board unresponsive list --json") {
      unresponsive = this;
      return false;
    }
    if (signal !== "SIGKILL" || this.spawnargs[0] !== process.execPath ||
        this.spawnargs.slice(1).join(" ") !== "kanban --board budget list --json") {
      return kill.call(this, signal);
    }
    released = once(this, "close").then(() => { closed = true; });
    setTimeout(() => kill.call(this, signal), 100);
    return true;
  });
  const start = performance.now();
  try {
    const checks = await Promise.allSettled([
      safeFailure(reader("budget").list(), /timed out/i).then(() => {
        assert.ok(released, "the slow child was signalled");
        assert.ok(closed, "the list reservation must cover the exiting child");
      }),
      safeFailure(reader("unresponsive").list(), /check that the process has stopped/i),
    ]);
    for (const result of checks) if (result.status === "rejected") throw result.reason;
    assert.ok(unresponsive, "an unconfirmed termination has bounded cleanup");
    assert.ok(performance.now() - start < 9500, "retry must share the eight-second budget");
    assert.equal(await count("unresponsive"), 1);
  } finally {
    if (unresponsive && unresponsive.exitCode === null && unresponsive.signalCode === null) {
      const close = once(unresponsive, "close");
      kill.call(unresponsive, "SIGKILL");
      await close;
    }
    await released;
  }
  assert.equal(await count("budget"), 2);
});

test("a managed Kanban reader launches in the runtime home while reading the private board", {
  skip: process.platform === "win32" && "The Windows launcher is exercised by the packaged fixture.",
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-kanban-runtime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "board");
  const runtimeHome = join(directory, "runtime");
  const executable = join(directory, "hermes");
  await writeFile(executable, `#!/usr/bin/env node
    if (process.env.HERMES_HOME !== ${JSON.stringify(runtimeHome)} ||
        process.env.HERMES_KANBAN_HOME !== ${JSON.stringify(home)}) process.exit(1);
    console.log(JSON.stringify([{ id: ${JSON.stringify(nativeId)}, title: ${JSON.stringify(task.title)}, status: "ready" }]));
  `, { mode: 0o700 });
  const [row] = await new HermesKanban({ executable, home, runtimeHome }).list();
  assert.equal(row.nativeId, nativeId);
  assert.equal(row.task.title, task.title);
});

async function fixture(t, providerEnabled = true) {
  const directory = await mkdtemp(join(tmpdir(), "praxis-kanban-"));
  const database = join(directory, "state.sqlite");
  const store = new OperationalStore(database);
  const providerCalls = [];
  const provider = createServer((request, response) => {
    providerCalls.push({ method: request.method, path: request.url, authorization: request.headers.authorization });
    const send = (status, data) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    if (request.headers.authorization !== `Bearer ${fixtureToken}`) return send(401, {});
    const accepted = request.url === "/repos/owner/project/issues/7";
    if (!accepted) return send(404, {});
    send(200, { number: 7, html_url: "https://github.com/owner/project/issues/7", state: "open" });
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(async () => {
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  let status = native.status;
  const reader = {
    async list() { return [{ ...native, status }]; },
    async inspect(id) { return id === nativeId ? { ...native, status } : undefined; },
  };
  const origin = `http://127.0.0.1:${provider.address().port}`;
  const github = providerEnabled ? new GitHubIssueProvider({ token: fixtureToken, origin }) : undefined;
  return {
    database, providerCalls, store, github, origin,
    setStatus(value) { status = value; },
    board: new KanbanBoard({ store, reader, provider: github, now: () => Date.parse("2026-07-28T10:30:00Z") }),
  };
}

test("board status comes from the native projection and absent provider capability is explicit", async (t) => {
  const { board, setStatus, providerCalls } = await fixture(t, false);
  const first = await board.list();
  assert.deepEqual(first.tasks, [{ ...native, links: [] }]);
  assert.equal(first.provider.available, false);
  setStatus("blocked");
  assert.equal((await board.list()).tasks[0].status, "blocked");
  await assert.rejects(board.linkIssue({ nativeId, repository: issue.repository, number: issue.number }), { code: "unsupported" });
  assert.deepEqual(providerCalls, []);
});

test("the board verifies GitHub issue IDs before durably linking and replays one association", async (t) => {
  const { board, database, providerCalls } = await fixture(t);
  const posted = await board.linkIssue({ nativeId, repository: "Owner/Project", number: 7 });
  assert.deepEqual(posted.issue, issue);
  const repeated = await board.linkIssue({ nativeId, repository: issue.repository, number: 7 });
  assert.deepEqual(repeated, posted);
  assert.deepEqual((await board.list()).tasks[0].links, [issue]);
  assert.equal(providerCalls.length, 1);
  assert.deepEqual(providerCalls[0], {
    method: "GET", path: "/repos/owner/project/issues/7", authorization: `Bearer ${fixtureToken}`,
  });

  const reopened = new OperationalStore(database);
  try {
    const [event] = reopened.eventsFor(task.id);
    assert.equal(event.kind, "task.issue_linked");
    assert.deepEqual(event.details.issue, issue);
    assert.equal(reopened.eventsFor(task.id).length, 1);
  } finally {
    reopened.close();
  }
});

test("invalid external IDs, unscoped native cards and provider denials leave no links", async (t) => {
  const { board, store, origin } = await fixture(t);
  await assert.rejects(board.linkIssue({ nativeId: "../unsafe", repository: issue.repository, number: 7 }), { code: "invalid_input" });
  await assert.rejects(board.linkIssue({ nativeId, repository: "owner/..", number: 7 }), { code: "invalid_input" });
  await assert.rejects(board.linkIssue({ nativeId: "t_ff11bb22", repository: issue.repository, number: 7 }), { code: "not_found" });
  await assert.rejects(board.linkIssue({ nativeId, repository: issue.repository, number: 9 }), { code: "not_found" });
  const unauthorized = new GitHubIssueProvider({ token: "invalid", origin });
  await assert.rejects(unauthorized.verify(issue), { code: "unauthorized" });
  assert.deepEqual(store.eventsFor(task.id), []);
});
