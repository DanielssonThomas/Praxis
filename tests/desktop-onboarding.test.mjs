import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);

test("first-run inspection reports bundled Node and leaves setup untouched until approved", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-desktop-onboarding-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const managed = join(home, "managed");
  const environment = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    PRAXIS_MANAGED_HOME: managed, PRAXIS_HERMES_BIN: join(home, "missing-hermes"), PATH: "",
  };
  const setup = (...args) => execute(process.execPath, ["scripts/desktop-setup.mjs", ...args], { env: environment });
  const inventory = JSON.parse((await setup("inspect")).stdout);
  assert.equal(inventory.nodeVersion, process.versions.node);
  assert.equal(inventory.hermesVersion, null);
  assert.equal(inventory.managerProfile, "praxis-manager");
  assert.equal(inventory.workerReady, false);
  assert.equal(inventory.localAccessReady, false);
  await assert.rejects(access(managed), { code: "ENOENT" });

  await assert.rejects(setup("apply"), /approval/i);
  await assert.rejects(access(managed), { code: "ENOENT" });
});

test("inspection reports Hermes install metadata when an isolated version probe cannot verify the launcher", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "praxis-hermes-detection-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const bin = join(home, "hermes", "bin");
  const checkout = join(home, "hermes", "hermes-agent");
  await mkdir(bin, { recursive: true });
  await mkdir(checkout);
  const launcher = join(bin, process.platform === "win32" ? "hermes.exe" : "hermes");
  // Running this fixture with --version succeeds but does not return a Hermes version.
  await copyFile(process.execPath, launcher);
  await chmod(launcher, 0o700);
  const managed = join(home, "managed");
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    PRAXIS_MANAGED_HOME: managed, PRAXIS_HERMES_BIN: launcher, PATH: "",
  };
  for (const displayVersion of ["0.23.1+1.g6ebd6d7", "0.23.3"]) {
    await writeFile(join(checkout, "install-stamp.json"), JSON.stringify({ schemaVersion: 2, displayVersion }));
    const { stdout } = await execute(process.execPath, ["scripts/desktop-setup.mjs", "inspect"], { env });
    const inventory = JSON.parse(stdout);
    assert.equal(inventory.hermesVersion, displayVersion);
    assert.equal(inventory.hermesReady, false, "install metadata alone does not qualify a launcher for reuse");
  }
  await assert.rejects(access(managed), { code: "ENOENT" });
});
