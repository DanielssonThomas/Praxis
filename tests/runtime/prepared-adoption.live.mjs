import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HermesKanban } from "@praxis/kanban";

const run = promisify(execFile);

test("the reviewed Windows owner adopts the held native card and dispatches once", { timeout: 120_000 }, async (t) => {
  const executable = process.env.PRAXIS_HERMES_BIN;
  assert.ok(executable && process.platform === "win32", "Supply the reviewed disposable Windows Hermes launcher");
  const fixture = await mkdtemp(join(tmpdir(), "praxis-held-adoption-"));
  t.after(() => rm(fixture, { recursive: true, force: true, maxRetries: 3 }));
  const home = await realpath(await mkdir(join(fixture, "profile"), { recursive: true }));
  const checkout = await realpath(await mkdir(join(fixture, "checkout"), { recursive: true }));
  const preparedKey = "worker_" + "a".repeat(64);
  const branch = "praxis/worker/" + preparedKey.slice(7);
  await run("git", ["init", "--initial-branch", branch, checkout]);
  await run("git", ["-C", checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-m", "Approved disposable revision"]);
  const { stdout: head } = await run("git", ["-C", checkout, "rev-parse", "HEAD"]);
  const connect = () => new HermesKanban({ executable, home });
  let board = connect();
  const checkoutIdentity = await board.triageOwner.checkoutIdentity(checkout);
  assert.ok(checkoutIdentity);
  const title = "Held ticket";
  const body = "Original intake requirements";
  const intakeKey = "intake_" + randomUUID();
  const card = await board.createHeld(intakeKey, title, body);
  const scripts = dirname(executable);
  const dispatch = fileURLToPath(new URL("prepared-adoption-dispatch.py", import.meta.url));
  const runOwner = async (operation) => {
    const { stdout } = await run(join(scripts, "python.exe"), ["-I", "-B", dispatch, dirname(dirname(scripts)), home,
      operation, card, checkout, branch], {
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^HERMES_/i.test(name))),
        HERMES_HOME: home, HERMES_KANBAN_HOME: home, HERMES_DISABLE_LAZY_INSTALLS: "1" },
      windowsHide: true,
    });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  };
  const { parent } = await runOwner("link-parent");
  const native = (read) => {
    const database = new DatabaseSync(join(home, "kanban.db"), { readOnly: true });
    try { return read(database); } finally { database.close(); }
  };
  const row = () => native((db) => ({ ...db.prepare("SELECT id,status,title,body,idempotency_key,assignee FROM tasks WHERE id=?").get(card) }));
  const cardCount = () => native((db) => db.prepare("SELECT count(*) AS total FROM tasks").get().total);
  const runIds = () => native((db) => db.prepare("SELECT id FROM task_runs WHERE task_id=? ORDER BY id").all(card).map(row => row.id));
  const before = row();
  assert.equal(before.status, "blocked");
  assert.equal(cardCount(), 2);
  assert.deepEqual(runIds(), []);

  const inputs = { approval: "b".repeat(64), branch, card, checkout, checkoutIdentity, intakeKey, preparedKey,
    receiver: "default", revision: head.trim(),
    title, body, instructions: "Review only the prepared disposable checkout.\nUse the approved branch." };
  const operation = randomUUID();
  const admission = await board.prepareHeldCardAdoption(operation, inputs);
  assert.equal((await runOwner("set-override")).changed, true);
  assert.deepEqual(await board.adoptPreparedWorktree(admission), { denied: "execution" });
  assert.deepEqual(row(), before);
  assert.deepEqual(runIds(), []);
  assert.equal((await runOwner("clear-override")).changed, true);
  const changedReceiver = { ...admission, scope: { ...admission.scope, receiver: "other" } };
  assert.deepEqual(await board.adoptPreparedWorktree(changedReceiver), { denied: "digest" });
  const wrongIntake = await board.prepareHeldCardAdoption(randomUUID(), { ...inputs, body: "Changed intake" });
  assert.deepEqual(await board.adoptPreparedWorktree(wrongIntake), { denied: "intake" });
  const wrongCheckout = await board.prepareHeldCardAdoption(randomUUID(),
    { ...inputs, checkoutIdentity: "0".repeat(16) + ":" + "0".repeat(32) });
  assert.deepEqual(await board.adoptPreparedWorktree(wrongCheckout), { denied: "checkout-identity" });
  await run("git", ["-C", checkout, "branch", "changed"]);
  await run("git", ["-C", checkout, "symbolic-ref", "HEAD", "refs/heads/changed"]);
  assert.deepEqual(await board.adoptPreparedWorktree(admission), { denied: "branch" });
  await run("git", ["-C", checkout, "symbolic-ref", "HEAD", "refs/heads/" + branch]);
  const wrongRevision = await board.prepareHeldCardAdoption(randomUUID(), { ...inputs, revision: "0".repeat(40) });
  assert.deepEqual(await board.adoptPreparedWorktree(wrongRevision), { denied: "revision" });
  assert.deepEqual(row(), before);
  assert.deepEqual(runIds(), []);

  const [receipt, retry] = await Promise.all([
    board.adoptPreparedWorktree(admission), board.adoptPreparedWorktree(admission),
  ]);
  assert.deepEqual(retry, receipt);
  assert.deepEqual(receipt, { operation, digest: admission.digest, approval: inputs.approval, card, intakeKey, preparedKey, branch, released: "todo" });
  const competing = await board.prepareHeldCardAdoption(randomUUID(), { ...inputs, receiver: "other" });
  assert.deepEqual(await board.adoptPreparedWorktree(competing), { denied: "prepared-conflict" });
  assert.equal((await board.observePreparedAdoption(admission))?.taskId, card);
  assert.equal(await board.observePreparedAdoption({ ...admission, digest: "0".repeat(64) }), undefined);
  assert.deepEqual(row(), { ...before, status: "todo", assignee: "default" });
  assert.equal(cardCount(), 2);
  assert.deepEqual(runIds(), []);

  const observed = await runOwner("dispatch");
  assert.equal(observed.preservedParent, parent);
  assert.equal(observed.gatedDispatches, 0);
  assert.deepEqual(runIds(), [observed.run]);
  board = connect();
  assert.deepEqual(await board.adoptPreparedWorktree(admission), receipt);
  assert.equal((await board.observePreparedAdoption(admission))?.runId, String(observed.run));
  assert.deepEqual(runIds(), [observed.run]);
  t.diagnostic(JSON.stringify({ cardBefore: before.id, cardAfter: receipt.card, runBefore: [], runAfter: runIds(),
    receiptRecovered: true, preservedParent: parent,
    nativeDispatches: { gated: observed.gatedDispatches, first: observed.initialDispatches, subsequent: observed.nextDispatches } }));
});
