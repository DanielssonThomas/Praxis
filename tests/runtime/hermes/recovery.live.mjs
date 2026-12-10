import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { HermesTriageOwner, hermesEnvironment } from "@praxis/hermes-runtime";
import { companionCommand } from "../../../packages/hermes-runtime/dist/recovery-companion.js";

const launcher = process.env.PRAXIS_TEST_HERMES_OWNER4;
const messageLauncher = process.env.PRAXIS_TEST_HERMES_OWNER6;
const checksum = bytes => createHash("sha256").update(bytes).digest("hex");

// Run explicitly against the pinned Windows owner.4 fixture. Only the private home below is mutable.
test("side-by-side recovery retains the native launcher, board and legacy capabilities", {
  skip: process.platform !== "win32" || !launcher, timeout: 60_000,
}, async () => {
  const binary = await realpath(launcher);
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-recovery-")));
  const home = join(root, "hermes-manager");
  const board = join(home, "kanban.db");
  const env = { ...hermesEnvironment(home), HERMES_KANBAN_HOME: home,
    HERMES_KANBAN_BOARD: "default", PRAXIS_KANBAN_HERMES_RECOVERY_ROOT: root };
  try {
    await mkdir(home);
    execFileSync(binary, ["kanban", "create", "--initial-status", "blocked", "--", "Original disposable review"],
      { env, windowsHide: true, timeout: 15_000, stdio: "pipe" });
    const source = dirname(dirname(dirname(binary)));
    const original = [binary, board, join(source, "praxis-hermes-owner.json"), join(source, "hermes_cli", "kanban_db.py")];
    const fingerprints = await Promise.all(original.map(async file => checksum(await readFile(file))));
    const owner = new HermesTriageOwner(binary, env);
    const [manifest, helper, recoveryExtension] = await Promise.all(["pin.json", "helper.py", "owner-extension.py"].map(file =>
      readFile(new URL(`../../../scripts/vendor/hermes-recovery-companion/${file}`, import.meta.url), "utf8")));
    const payload = { manifest, helper, recoveryExtension };
    assert.equal((await owner.capability()).capability, "conditional-triage-v2");
    assert.equal((await owner.recoveryCapability()).available, false);
    assert.equal((await owner.installRecovery(payload, async () => false)).available, false);
    assert.deepEqual(await readdir(root), ["hermes-manager"]);

    const installed = await owner.installRecovery(payload, async () => true);
    assert.equal(installed.capability, "conditional-triage-v3");
    assert.match(installed.binding, /^[a-f0-9]{64}$/);
    assert.deepEqual(await new HermesTriageOwner(binary, env).recoveryCapability(), installed);
    assert.deepEqual(await owner.installRecovery(payload, async () => true), installed);
    assert.equal((await owner.capability()).capability, "conditional-triage-v2");
    assert.equal((await owner.preparedCapability()).available, true);
    assert.equal((await owner.archiveCapability()).available, true);
    assert.deepEqual(await Promise.all(original.map(async file => checksum(await readFile(file)))), fingerprints);

    const qualifiedCommand = await companionCommand(binary, env);
    assert.ok(qualifiedCommand);
    const displaced = join(home, "former-kanban.db");
    await rename(board, displaced);
    await copyFile(displaced, board);
    assert.equal(checksum(await readFile(board)), fingerprints[1]);
    const stale = JSON.parse(execFileSync(qualifiedCommand.python, [...qualifiedCommand.args, "--capability"],
      { env, windowsHide: true, cwd: qualifiedCommand.cwd, timeout: 15_000, encoding: "utf8" }));
    assert.match(stale.unavailable, /reviewed recovery companion/);
    assert.equal((await owner.recoveryCapability()).available, false);
    assert.match((await owner.releaseAdmitted({}, installed.binding)).unavailable, /reviewed Windows triage owner/);
    assert.equal((await owner.archiveCapability()).available, true);
  } finally { await rm(root, { recursive: true }); }
});

test("the packaged message owner retains recovery, archive and adoption capabilities", {
  skip: process.platform !== "win32" || !messageLauncher, timeout: 45_000,
}, async () => {
  const binary = await realpath(messageLauncher);
  const home = await realpath(await mkdtemp(join(tmpdir(), "praxis-message-owner-")));
  const env = { ...hermesEnvironment(home), HERMES_KANBAN_HOME: home, HERMES_KANBAN_BOARD: "default" };
  try {
    execFileSync(binary, ["kanban", "create", "--initial-status", "blocked", "--", "Disposable owner review"],
      { env, windowsHide: true, timeout: 15_000, stdio: "pipe" });
    const owner = new HermesTriageOwner(binary, env);
    const recovery = await owner.recoveryCapability();
    assert.equal(recovery.available, true);
    assert.equal(recovery.packageRevision, "0.23.5+praxis.owner.6");
    assert.equal(recovery.capability, "conditional-triage-v3");
    assert.equal((await owner.preparedCapability()).available, true);
    assert.equal((await owner.archiveCapability()).available, true);
  } finally { await rm(home, { recursive: true }); }
});

const stopLauncher = process.env.PRAXIS_TEST_HERMES_OWNER7;
test("a reviewed owner.7 companion preserves the board and releases exactly one answered first block", {
  skip: process.platform !== "win32" || !stopLauncher, timeout: 60_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-question-recovery-")));
  assert.ok(root.toUpperCase().startsWith("D:"), "Use a private fixture root on D:");
  t.diagnostic("Retained disposable qualification workspace: " + root);
  const binary = await realpath(stopLauncher);
  const source = dirname(dirname(dirname(binary)));
  const python = join(dirname(binary), "python.exe");
  const home = join(root, "hermes-manager");
  const checkout = join(root, "checkout");
  await Promise.all([mkdir(home), mkdir(checkout)]);
  await writeFile(join(checkout, "retained.txt"), "Keep this retained source file.");
  const env = { ...hermesEnvironment(home), HERMES_KANBAN_HOME: home,
    HERMES_INSTALL_ROOT: source, HERMES_KANBAN_BOARD: "default", PRAXIS_KANBAN_HERMES_RECOVERY_ROOT: root,
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, TEMP: root, TMP: root };
  const helper = join(source, "praxis-hermes-triage-recovery.py");
  const result = execFileSync(python, ["-I", "-B", "-c", String.raw`
from contextlib import ExitStack
from pathlib import Path
from runpy import run_path
import hashlib, json, os, sys
helper = run_path(sys.argv[1], run_name="disposable_owner_fixture")
assert helper["verified_owner"]()["packageRevision"] == "0.23.5+praxis.owner.7"
from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_connect import connect_closing, init_db
home, checkout = map(Path, sys.argv[2:])
assert home.drive.upper() == "D:" and str(home) == os.environ["HERMES_KANBAN_HOME"]
board = init_db(db_path=home/"kanban.db").resolve()
with connect_closing(db_path=board) as conn:
    card = owner.create_task(conn, title="Reviewed", body="Keep exact fixture source",
                             assignee="fixture", workspace_kind="dir", workspace_path=str(checkout), project_id="")
    run = owner.claim_task(conn, card, expect_assignee="fixture")
    question = "event_" + "a"*64
    reason = "Waiting for exact answer to " + question
    assert owner.block_task(conn, card, kind="needs_input", reason=reason, expected_run_id=run.current_run_id)
    with ExitStack() as handles:
        identity = owner.lock_triage_checkout(str(checkout), handles)
    print(json.dumps(dict(board=str(board), card=card, prior=run.current_run_id, title="Reviewed", body="Keep exact fixture source",
        receiver="fixture", checkout=str(checkout), checkoutIdentity=identity, reason=reason, guidance="Continue reviewed work.",
        blockKind="needs_input", maxRetries=None, questionId=question, replyId="event_message_"+"b"*64,
        priorClaim=hashlib.sha256(run.claim_lock.encode()).hexdigest(), answer="Continue with the exact fixture reply.")))
`, helper, home, checkout], { env, cwd: root, windowsHide: true, timeout: 15_000, encoding: "utf8" });
  const scope = JSON.parse(result);
  const credentialsFree = [binary, scope.board, helper, join(source, "praxis-hermes-owner.json"), join(source, "hermes_cli", "kanban_db.py"),
    join(checkout, "retained.txt")];
  const fingerprint = () => Promise.all(credentialsFree.map(async file => checksum(await readFile(file))));
  const before = await fingerprint();
  const priorOwner = new HermesTriageOwner(binary, env);
  const prior = await priorOwner.recoveryCapability();
  assert.ok(prior.available && !prior.answers);
  const admission = { operation: "approved-fixture-answer", scope, digest: checksum(JSON.stringify(scope, Object.keys(scope).sort())) };
  assert.deepEqual(await priorOwner.releaseAdmitted(admission, prior.binding), { denied: "descriptor" });
  const [manifest, helperSource, recoveryExtension] = await Promise.all([
    "../../../scripts/vendor/hermes-owner-recovery/pin.json", "../../../scripts/hermes/triage-recovery.py",
    "../../../scripts/vendor/hermes-owner-recovery/owner-extension.py",
  ].map(file => readFile(new URL(file, import.meta.url), "utf8")));
  const payload = { manifest, helper: helperSource, recoveryExtension };
  const denied = await priorOwner.installRecovery(payload, async () => false, true);
  assert.equal(denied.available, false);
  assert.deepEqual(await readdir(root), ["checkout", "hermes-manager"]);
  const qualified = await priorOwner.installRecovery(payload, async () => true, true);
  assert.ok(qualified.available && qualified.answers);
  assert.notEqual(qualified.binding, prior.binding);
  assert.deepEqual(await fingerprint(), before, "Publishing only the reviewed companion preserves native files and board bytes");
  assert.equal((await priorOwner.stopCapability()).available, true);
  const replacement = new HermesTriageOwner(binary, env);
  assert.deepEqual(await replacement.recoveryCapability(), qualified);
  const receipt = await replacement.releaseAdmitted(admission, qualified.binding);
  assert.ok(Number.isInteger(receipt.commentId) && receipt.commentId > 0);
  assert.deepEqual(receipt, { operation: admission.operation, digest: admission.digest, card: scope.card, prior: scope.prior,
    released: "todo", questionId: scope.questionId, replyId: scope.replyId, commentId: receipt.commentId });
  assert.deepEqual(await replacement.releaseAdmitted(admission, qualified.binding), receipt);
  const db = new DatabaseSync(scope.board, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM task_runs WHERE task_id=?").get(scope.card).count, 1);
    assert.equal(db.prepare("SELECT status FROM task_runs WHERE id=?").get(scope.prior).status, "blocked");
    assert.equal(db.prepare("SELECT status FROM tasks WHERE id=?").get(scope.card).status, "todo");
    assert.equal(db.prepare("SELECT count(*) AS count FROM task_events WHERE task_id=? AND kind='admitted_question_continuation'")
      .get(scope.card).count, 1);
  } finally { db.close(); }
});
