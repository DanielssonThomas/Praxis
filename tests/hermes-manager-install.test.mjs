import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureProfile } from "../scripts/install-hermes-manager.mjs";

test("manager installation rejects a nonlocal MCP endpoint before touching the profile root", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-manager-install-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "hermes");
  const result = spawnSync(process.execPath, [
    "scripts/install-hermes-manager.mjs", "--hermes-bin", join(directory, "hermes-bin"),
    "--hermes-home", home, "--axiom-root", join(directory, "axiom"),
    "--mcp-origin", "http://example.invalid/mcp",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Praxis MCP must use a loopback HTTP endpoint/);
  await assert.rejects(access(home), { code: "ENOENT" });
});

test("a partially seeded profile cannot pass as a completed manager on retry", async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "praxis-manager-retry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "dedicated");
  const profile = "praxis-manager";
  const stock = join(home, "profiles", profile, "SOUL.md");
  const native = async (args) => {
    assert.deepEqual(args, ["profile", "create", profile, "--no-credentials", "--no-alias", "--no-skills"]);
    await mkdir(stock, { recursive: true });
  };
  const run = () => ensureProfile(native, home, profile, "http://127.0.0.1:3211/mcp");
  await assert.rejects(run(), /could not create and seed/);
  await rm(stock, { recursive: true });
  await writeFile(stock, "The generic Hermes personality.\n");
  await assert.rejects(run(), /lacks a completed Praxis manager seed/);
});
