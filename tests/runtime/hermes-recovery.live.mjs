import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { HermesTriageOwner, hermesEnvironment } from "@praxis/hermes-runtime";
import { companionCommand } from "../../packages/hermes-runtime/dist/recovery-companion.js";

const launcher = process.env.PRAXIS_TEST_HERMES_OWNER4;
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
      readFile(new URL(`../../scripts/vendor/hermes-recovery-companion/${file}`, import.meta.url), "utf8")));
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
