import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultSettings } from "@praxis/settings";
import { parse, parseDocument } from "yaml";

const setupScript = fileURLToPath(new URL("../../../scripts/desktop/setup.mjs", import.meta.url));
const importerModule = new URL("../../../scripts/desktop/setup-import.mjs", import.meta.url).href;
const run = promisify(execFile);
const skillMarkdown = (name, body) => "---\nname: " + name + "\ndescription: An owned test fixture\n---\n\n" + body + "\n";

async function createSkill(home, name, body) {
  const skill = join(home, "skills", name);
  await mkdir(skill, { recursive: true });
  const file = join(skill, "SKILL.md");
  await writeFile(file, skillMarkdown(name, body));
  return file;
}

test("Windows Setup applies only a fresh reviewed selection through the pinned Hermes importer", {
  skip: process.platform !== "win32", timeout: 180_000,
}, async (t) => {
  const launcher = process.env.PRAXIS_HERMES_BIN;
  assert.ok(launcher && isAbsolute(launcher), "Set PRAXIS_HERMES_BIN to the verified Windows Hermes 0.23.5 launcher.");
  const root = await mkdtemp(join(await realpath(tmpdir()), "praxis-win-agent-import-"));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 6, retryDelay: 100 }));

  let requests = 0;
  const endpoint = createServer((_request, response) => {
    requests += 1;
    response.writeHead(404);
    response.end();
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => new Promise((resolve) => endpoint.close(resolve)));
  const mcpUrl = "http://127.0.0.1:" + endpoint.address().port + "/mcp";

  const sourceHermes = join(root, "reference-hermes");
  const sourceCodex = join(root, "reference-codex");
  const sourceClaude = join(root, "reference-claude");
  const managed = join(root, "managed");
  const settingsFile = join(root, "settings.json");
  const model = "praxis-import-fixture";
  await Promise.all([sourceHermes, sourceCodex, sourceClaude].map((path) => mkdir(path)));
  await writeFile(settingsFile, JSON.stringify({
    ...defaultSettings(), policy: { ...defaultSettings().policy, axiomEnabled: false },
  }));
  await writeFile(join(sourceHermes, "config.yaml"), "model:\n  default: " + model + "\n  provider: custom\n  base_url: http://127.0.0.1:65535/v1\n");
  const approvedSkill = await createSkill(sourceCodex, "approved-windows-skill", "Initial version");
  await createSkill(sourceCodex, "collision-windows-skill", "Approved source copy");
  const workerSkill = await createSkill(sourceClaude, "worker-windows-skill", "Copy only to the scoped Worker profile");
  const skippedSkill = await createSkill(sourceClaude, "declined-windows-skill", "This should stay at the source");
  const sourceAuth = join(sourceCodex, "auth.json");
  const secret = "owned-import-fixture-private-token";
  await writeFile(sourceAuth, JSON.stringify({ access_token: secret }));
  const claudeConfig = join(sourceClaude, "settings.json");
  const configText = JSON.stringify({ mcpServers: {
    "owned-oauth": { type: "http", url: mcpUrl, auth: "oauth", headers: { Authorization: "Bearer " + secret } },
  } });
  await writeFile(claudeConfig, configText);
  await writeFile(join(sourceCodex, "AGENTS.md"), "- Owned lead.\n- Retain the approved workspace instructions.\n");

  const { SystemRoot, PRAXIS_IMPORT_PYTHON } = process.env;
  const env = {
    SystemRoot, PATH: join(SystemRoot, "System32"), TEMP: root, TMP: root,
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
    HERMES_HOME: sourceHermes, PRAXIS_MANAGED_HOME: managed, PRAXIS_CONFIG_FILE: settingsFile,
    PRAXIS_HERMES_BIN: launcher, CODEX_HOME: sourceCodex, CLAUDE_CONFIG_DIR: sourceClaude,
    ...(PRAXIS_IMPORT_PYTHON ? { PRAXIS_IMPORT_PYTHON } : {}),
  };
  const setup = (args, selection) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [setupScript, ...args], { env, windowsHide: true, timeout: 90_000 },
      (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
    child.stdin.end(selection === undefined ? undefined : JSON.stringify(selection));
  });
  const select = (preview) => {
    const items = preview.sources.flatMap((source) => source.items);
    const accepted = ["approved-windows-skill", "collision-windows-skill", "owned-oauth"].map((name) =>
      items.find((item) => item.name === name));
    accepted.push(items.find((item) => item.kind === "instructions"));
    accepted.push(items.find((item) => item.name === "worker-windows-skill"));
    assert.ok(accepted.every(Boolean), "the skill, MCP definition and instructions are visible in the preview");
    return {
      id: preview.id, enabled: true,
      selectedIds: accepted.map((item) => {
        const role = item.name === "worker-windows-skill" ? "worker" : "manager";
        const target = item.targets.find((candidate) => candidate.role === role);
        assert.equal(target?.status, "eligible");
        return target.id;
      }),
    };
  };
  const provider = { kind: "existingHermes", managerModel: model, workerModel: model };
  const apply = (agentImport) => setup(["apply", "--approved"], { approved: true, provider, agentImport });

  const initial = await setup(["inspect"]);
  assert.equal(initial.hermesVersion, "0.23.5");
  assert.doesNotMatch(JSON.stringify(initial), new RegExp(secret));
  const stale = select(initial.agentImport);
  await writeFile(approvedSkill, skillMarkdown("approved-windows-skill", "Current reviewed version"));
  const rejected = await apply(stale);
  assert.match(rejected.problem, /agent import|import preview|review/i);
  assert.equal(rejected.agentImportReceipt, null);
  const manager = join(managed, "hermes-manager", "profiles", "praxis-manager");
  const worker = join(managed, "hermes-worker", "profiles", "praxis-worker");
  const importedSkill = join(manager, "skills", "codex-imports", "approved-windows-skill", "SKILL.md");
  await assert.rejects(access(importedSkill), { code: "ENOENT" });

  // Prepare the owned profiles first and fill their existing memory nearly to the native limit.
  const prepared = await setup(["apply", "--approved"], provider);
  assert.equal(prepared.problem, null);
  const memoryFile = join(manager, "memories", "MEMORY.md");
  await mkdir(dirname(memoryFile), { recursive: true });
  const originalMemory = "Existing user context. " + "x".repeat(2155) + "\n";

  const preview = (await setup(["inspect"])).agentImport;
  assert.notEqual(preview.id, stale.id, "changed selected source content needs a fresh approval");
  const approved = select(preview);
  // Bind the reviewed selection, then introduce an external conflict before any item publishes.
  const approve = `import { approveAgentImport } from ${JSON.stringify(importerModule)};
    await approveAgentImport(JSON.parse(process.argv[1]));`;
  await run(process.execPath, ["--input-type=module", "-e", approve, JSON.stringify({
    root: managed, choice: approved, targets: [
      { role: "manager", name: "praxis-manager", path: manager },
      { role: "worker", name: "praxis-worker", path: worker },
    ],
  })], { env, windowsHide: true, timeout: 20_000 });
  const conflictedSkill = join(manager, "skills", "codex-imports", "collision-windows-skill", "SKILL.md");
  await mkdir(dirname(conflictedSkill), { recursive: true });
  await writeFile(conflictedSkill, "Independent locally authored skill");
  await writeFile(memoryFile, originalMemory);

  const applied = await apply(approved);
  assert.equal(applied.problem, null);
  assert.ok(applied.agentImportReceipt, "approved Setup records the published import items");
  assert.equal(applied.agentImportReceipt.id, approved.id);
  const published = new Map(applied.agentImportReceipt.items.map((item) => [item.id, item]));
  assert.deepEqual(approved.selectedIds.map((id) => published.get(id).status), ["applied", "conflict", "applied", "partial", "applied"]);
  assert.equal(published.get(approved.selectedIds[2]).authorization, "oauth");
  assert.doesNotMatch(JSON.stringify(applied), new RegExp(secret));
  const managerConfig = parse(await readFile(join(manager, "config.yaml"), "utf8"));
  const workerConfig = parse(await readFile(join(worker, "config.yaml"), "utf8"));
  assert.equal(managerConfig.mcp_servers.praxis.headers.Authorization, "Bearer ${PRAXIS_MCP_TOKEN}");
  assert.deepEqual(managerConfig.mcp_servers["owned-oauth"], { url: mcpUrl, auth: "oauth", enabled: false });
  assert.equal(workerConfig.mcp_servers["owned-oauth"], undefined);
  assert.deepEqual(workerConfig.platform_toolsets.cli, ["mcp-praxis"]);
  assert.equal(await readFile(importedSkill, "utf8"), await readFile(approvedSkill, "utf8"));
  const partialMemory = await readFile(memoryFile, "utf8");
  assert.ok(partialMemory.startsWith(originalMemory));
  assert.match(partialMemory, /Owned lead/);
  assert.doesNotMatch(partialMemory, /Retain the approved workspace instructions/);
  assert.equal(await readFile(conflictedSkill, "utf8"), "Independent locally authored skill");
  const importedWorkerSkill = join(worker, "skills", "claude-code-imports", "worker-windows-skill", "SKILL.md");
  assert.equal(await readFile(importedWorkerSkill, "utf8"), await readFile(workerSkill, "utf8"));
  await assert.rejects(access(join(manager, "skills", "claude-code-imports", "worker-windows-skill", "SKILL.md")), { code: "ENOENT" });
  await assert.rejects(access(join(manager, "skills", "claude-code-imports", "declined-windows-skill", "SKILL.md")), { code: "ENOENT" });
  await assert.rejects(access(join(worker, "skills", "codex-imports", "approved-windows-skill", "SKILL.md")), { code: "ENOENT" });
  await assert.rejects(access(join(manager, "mcp-tokens", "owned-oauth.json")), { code: "ENOENT" });
  assert.equal(requests, 0, "approved import keeps pending OAuth disconnected");

  // A retry can finish the partial memory without undoing edits to settled content.
  await unlink(importedSkill);
  const managerConfigPath = join(manager, "config.yaml");
  const edited = parseDocument(await readFile(managerConfigPath, "utf8"));
  edited.setIn(["mcp_servers", "owned-oauth", "connect_timeout"], 45);
  edited.setIn(["memory", "memory_char_limit"], 2600);
  await writeFile(managerConfigPath, edited.toString());
  const replayed = await apply(approved);
  assert.equal(replayed.problem, null);
  assert.equal(replayed.agentImportReceipt.id, approved.id);
  const replayResults = new Map(replayed.agentImportReceipt.items.map((item) => [item.id, item]));
  assert.deepEqual(approved.selectedIds.map((id) => replayResults.get(id).status), ["applied", "conflict", "applied", "applied", "applied"]);
  await assert.rejects(access(importedSkill), { code: "ENOENT" });
  assert.equal(await readFile(conflictedSkill, "utf8"), "Independent locally authored skill");
  assert.equal(parse(await readFile(managerConfigPath, "utf8")).mcp_servers["owned-oauth"].connect_timeout, 45);
  const completedMemory = await readFile(memoryFile, "utf8");
  assert.equal(completedMemory.match(/Owned lead/g).length, 1);
  assert.match(completedMemory, /Retain the approved workspace instructions/);
  assert.equal(await readFile(claudeConfig, "utf8"), configText);
  assert.equal(await readFile(sourceAuth, "utf8"), JSON.stringify({ access_token: secret }));
  assert.match(await readFile(skippedSkill, "utf8"), /This should stay at the source/);
  assert.equal(requests, 0, "replay never starts OAuth or connects a disabled MCP server");
});
