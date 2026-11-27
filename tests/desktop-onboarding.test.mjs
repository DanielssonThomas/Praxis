import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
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
    PRAXIS_MANAGED_HOME: managed, PATH: "",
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
