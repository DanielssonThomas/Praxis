import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hermesEnvironment } from "@praxis/hermes-runtime";
import { HermesKanban } from "@praxis/kanban";

const launcher = process.env.PRAXIS_TEST_ARCHIVE_HERMES;
const fixtureRoot = process.env.PRAXIS_TEST_ARCHIVE_ROOT;
const seed = `
from runpy import run_path
import json
import subprocess
import sys

fixture = run_path(sys.argv[1])
board = fixture["db"]
with fixture["connect_closing"](db_path=board) as connection:
    card = fixture["new_card"](connection)
    run = fixture["claim"](connection, card)
    with subprocess.Popen([sys.executable, "-I", "-B", "-c", "import time; time.sleep(20)"],
                          creationflags=subprocess.CREATE_NO_WINDOW) as child:
        try:
            owner = fixture["owner"]
            birth = fixture["_process_fingerprint"](child.pid)
            assert birth and fixture["adopt_worker_pid"](connection, card, run, child.pid)
            fixture["complete"](connection, card, run)
            fixture["proof"](connection, card, run, child, birth)
        finally:
            child.terminate()
            child.wait(timeout=5)
    active = fixture["new_card"](connection)
    active_run = fixture["claim"](connection, active)
    print(json.dumps({"card": card, "run": run, "active": active, "activeRun": active_run}))
`;

test("the pinned Windows archive owner checks authorization at dispatch and retains native history", {
  skip: process.platform !== "win32" || !launcher || !fixtureRoot,
  timeout: 45_000,
}, async t => {
  const executable = await realpath(launcher);
  const base = await realpath(fixtureRoot);
  assert.equal(parse(base).root.toLowerCase(), "d:\\", "the native fixture stays on the disposable D: drive");
  const root = await mkdtemp(join(base, "praxis-reviewed-archive-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(root, "profile");
  await mkdir(home);
  const owner = new HermesKanban({ executable, home });
  const capability = await owner.triageOwner.archiveCapability();
  assert.equal(capability.available, true);
  assert.equal(capability.capability, "conditional-settled-archive-v1");
  assert.equal(capability.revision, "a428f5344f777ccafe389c79d5b09384abef1437");
  assert.match(capability.packageRevision, /^0\.23\.5\+praxis\.owner\.[45]$/);
  t.diagnostic(`Hermes ${capability.packageRevision}, ${capability.revision}`);

  const helper = fileURLToPath(new URL("../../scripts/vendor/hermes-owner-recovery/archive-checks.py", import.meta.url));
  const python = join(dirname(executable), "python.exe");
  const { card, run, active, activeRun } = JSON.parse(execFileSync(python, ["-I", "-B", "-c", seed, helper], {
    env: { ...hermesEnvironment(home), HERMES_KANBAN_HOME: home, HERMES_KANBAN_BOARD: "default", QUALIFICATION_ROOT: root },
    cwd: root, windowsHide: true, timeout: 15_000, encoding: "utf8",
  }));
  const observe = id => {
    const board = new DatabaseSync(join(home, "kanban.db"), { readOnly: true, timeout: 500 });
    try {
      return {
        status: board.prepare("SELECT status FROM tasks WHERE id = ?").get(id)?.status,
        runs: board.prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY id").all(id),
      };
    } finally { board.close(); }
  };
  const retained = observe(card);
  const running = observe(active);
  assert.equal(retained.status, "done");
  assert.equal(running.status, "running");
  const approval = "a".repeat(64);
  const admission = await owner.prepareReviewedArchive("archive-boundary-fixture", { card, run, approval });
  const denied = new Error("The operator approval is stale");
  await assert.rejects(owner.archiveReviewedRun(admission, () => { throw denied; }), error => error === denied);
  assert.deepEqual(observe(card), retained);
  assert.equal(owner.observeReviewedArchive(admission), undefined);

  const activeAdmission = await owner.prepareReviewedArchive("archive-active-fixture", { card: active, run: activeRun, approval });
  assert.deepEqual(await owner.archiveReviewedRun(activeAdmission, () => {}), { denied: "live-claim" });
  assert.deepEqual(observe(active), running);
  let preflights = 0;
  const archive = () => owner.archiveReviewedRun(admission, () => { preflights++; });
  const settled = await archive();
  assert.equal(settled.archived, "archived");
  assert.deepEqual(owner.observeReviewedArchive(admission), settled);
  assert.deepEqual(await archive(), settled);
  assert.equal(preflights, 2);
  assert.deepEqual(observe(card), { ...retained, status: "archived" });
  assert.deepEqual(observe(active), running);
});
