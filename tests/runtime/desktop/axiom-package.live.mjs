import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundleDesktopAxiom } from "../../../scripts/desktop/setup-downloads.mjs";

test("packaging preserves the qualified Hermes inventory with automatic CRLF and an aliased staging path", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "praxis-axiom-package-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const physical = join(temporary, "physical");
  await mkdir(physical);
  const workspace = join(temporary, "staging-alias");
  await symlink(physical, workspace, process.platform === "win32" ? "junction" : "dir");
  const previous = { ...process.env };
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.autocrlf";
  process.env.GIT_CONFIG_VALUE_0 = "true";
  const destination = join(workspace, "policy");
  try {
    await bundleDesktopAxiom(workspace, destination);
  } finally {
    for (const key of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
  const manifest = JSON.parse(await readFile(join(destination, "axiom-bundle.json"), "utf8"));
  assert.equal(manifest.files.length, 11);
  const mismatches = [];
  for (const { path, digest } of manifest.files) {
    const content = await readFile(join(destination, path));
    if ("sha256:" + createHash("sha256").update(content).digest("hex") !== digest) mismatches.push(path);
  }
  assert.deepEqual(mismatches, []);
});
