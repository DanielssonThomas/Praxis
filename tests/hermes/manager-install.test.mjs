import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureProfile } from "../../scripts/hermes/install-manager.mjs";
import * as managerProfile from "../../scripts/desktop/setup-manager-profile.mjs";

test("Manager instructions preserve a timed out policy gate and separate it from a question denial", async () => {
  const guidance = await readFile(new URL("../../scripts/hermes/manager-soul.md", import.meta.url), "utf8");
  assert.match(guidance, /pre_tool_call.*timed out.*before.*Praxis/i);
  assert.match(guidance, /one at a time.*inspect_workspace_worker_access.*list_workspace_workers/i);
  assert.match(guidance, /never.*bypass.*repeat.*write/i);
  assert.match(guidance, /Hermes.*Axiom's shared Hermes check is unavailable\./);
  assert.match(guidance, /same (?:worker )?read once.*unchanged.*policy/i);
  assert.match(guidance, /still unavailable.*missing.*Activity/i);
  assert.match(guidance, /never retry.*denial.*unknown.*write/i);
  assert.match(guidance, /worker (?:output|text).*not.*policy/i);
});

test("managed Manager skill setup installs /ticket for held intake", async (t) => {
  const profile = await mkdtemp(join(await realpath(tmpdir()), "praxis-ticket-profile-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await managerProfile.installWorkspaceInitSkill(profile);
  const installed = await readFile(join(profile, "skills", "ticket", "SKILL.md"), "utf8");
  assert.match(installed, /^name: ticket$/m);
});

test("managed gateways keep the operator in charge of decomposing blocked work", async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "praxis-managed-dispatcher-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "config.yaml");
  await writeFile(file, "kanban:\n  auto_decompose: true\n  dispatcher_interval: 15\nmodel: existing\n");
  await managerProfile.disableManagedAutoDecomposition(directory);
  const held = await readFile(file, "utf8");
  assert.match(held, /auto_decompose: false/);
  assert.match(held, /dispatcher_interval: 15/);
  assert.match(held, /model: existing/);
  await managerProfile.disableManagedAutoDecomposition(directory);
  assert.equal(await readFile(file, "utf8"), held);
  await writeFile(file, "kanban: malformed\n");
  await assert.rejects(managerProfile.disableManagedAutoDecomposition(directory));
  assert.equal(await readFile(file, "utf8"), "kanban: malformed\n");
});

test("manager installation rejects a nonlocal MCP endpoint before touching the profile root", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-manager-install-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "hermes");
  const result = spawnSync(process.execPath, [
    "scripts/hermes/install-manager.mjs", "--hermes-bin", join(directory, "hermes-bin"),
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
