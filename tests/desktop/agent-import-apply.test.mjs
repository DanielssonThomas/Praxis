import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  applyApprovedAgentImport, readAgentImportReceipt, writeAgentImportReceipt,
} from "../../scripts/desktop/setup-agent-import-apply.mjs";

const config = "# Keep this comment\r\nmodel:\r\n  default: existing-model\r\nmcp_servers:\r\n  praxis:\r\n    url: 'http://127.0.0.1:3211/mcp'\r\n";
const workerConfig = config + "platform_toolsets:\r\n  cli: [mcp-praxis]\r\n  api_server: [mcp-praxis]\r\n";
const server = (id, role, targetPath, name, url, authorization = null) => ({
  id, kind: "mcp", role, targetPath, name, authorization, artifact: { server: { url } },
});
async function skill(id, role, targetPath, name, text) {
  const directory = await mkdtemp(join(dirname(targetPath), "owned-stage-"));
  await writeFile(join(directory, "SKILL.md"), text);
  return { id, kind: "skill", role, targetPath, name, artifact: { category: "codex-imports", directory } };
}
const memory = (id, role, targetPath, entries) => ({
  id, kind: "memory", role, targetPath, name: "Notes", artifact: { entries },
});

async function ownedProfiles(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "praxis-agent-import-apply-"));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 6, retryDelay: 100 }));
  const manager = join(root, "praxis-manager");
  const worker = join(root, "praxis-worker");
  await mkdir(manager);
  await mkdir(worker);
  await writeFile(join(manager, ".praxis-manager-seeded"), "1\n");
  await writeFile(join(worker, ".praxis-worker-seeded"), "1\n");
  await writeFile(join(manager, "config.yaml"), config);
  await writeFile(join(worker, "config.yaml"), workerConfig);
  return { root, manager, worker };
}

async function apply(items) {
  return applyApprovedAgentImport({ items });
}

test("publishes only approved content to the named roles and preserves managed configuration", async (t) => {
  const { root, manager, worker } = await ownedProfiles(t);
  const localNotes = "## User-authored\n\nKeep these entries and their formatting.";
  const managerMemory = join(manager, "memories");
  await mkdir(managerMemory);
  await writeFile(join(managerMemory, "MEMORY.md"), localNotes + "\n");
  const source = join(root, "source-secret-record.json");
  const privateData = '{"access_token":"owned-test-token"}';
  await writeFile(source, privateData);
  const items = [
    await skill("worker-skill", "worker", worker, "approved", "# Approved skill"),
    server("remote", "manager", manager, "docs.external", "https://docs.example.test/mcp", "oauth"),
    server("restricted", "worker", worker, "docs", "https://docs.example.test/mcp"),
    server("reserved", "manager", manager, "praxis", "https://unrelated.example.test/mcp"),
    memory("manager-notes", "manager", manager, [localNotes, "A new preference"]),
    memory("worker-notes", "worker", worker, ["Worker must never gain global memory"]),
  ];

  const first = await apply(items);
  assert.deepEqual(first.map(({ id, status }) => [id, status]), [
    ["worker-skill", "applied"], ["remote", "applied"], ["restricted", "conflict"],
    ["reserved", "conflict"], ["manager-notes", "applied"], ["worker-notes", "conflict"],
  ]);
  assert.equal(first[1].authorization, "oauth");
  const firstConfig = await readFile(join(manager, "config.yaml"), "utf8");
  assert.match(firstConfig, /^# Keep this comment/m);
  assert.match(firstConfig, /default: existing-model/);
  assert.match(firstConfig, /praxis:\s+url: 'http:\/\/127\.0\.0\.1:3211\/mcp'/);
  assert.match(firstConfig, /docs\.external:\s+url: https:\/\/docs\.example\.test\/mcp/);
  assert.match(firstConfig, /auth: oauth/);
  assert.match(firstConfig, /enabled: false/);
  assert.equal(await readFile(join(worker, "config.yaml"), "utf8"), workerConfig);
  assert.equal(await readFile(join(worker, "skills", "codex-imports", "approved", "SKILL.md"), "utf8"), "# Approved skill");
  await assert.rejects(readFile(join(manager, "skills", "codex-imports", "approved", "SKILL.md")), { code: "ENOENT" });
  await assert.rejects(readFile(join(worker, "memories", "MEMORY.md")), { code: "ENOENT" });
  assert.equal(await readFile(join(managerMemory, "MEMORY.md"), "utf8"), localNotes + "\n§\nA new preference\n");
  assert.equal(await readFile(source, "utf8"), privateData);

  const repeated = await apply(items);
  assert.deepEqual(repeated.map(({ status }) => status), [
    "unchanged", "unchanged", "conflict", "conflict", "unchanged", "conflict",
  ]);
  assert.equal(await readFile(join(manager, "config.yaml"), "utf8"), firstConfig);
});

test("keeps local edits and records a recoverable partial result for an independent item", async (t) => {
  const { root, manager, worker } = await ownedProfiles(t);
  const memoryDirectory = join(manager, "memories");
  await mkdir(memoryDirectory);
  await writeFile(join(memoryDirectory, "MEMORY.md"), "unrelated existing notes\n");
  await writeFile(join(manager, "config.yaml"), config + "memory:\n  memory_char_limit: 37\n");
  const first = await apply([
    memory("notes", "manager", manager, ["short", "This additional entry cannot fit"]),
    await skill("skill", "worker", worker, "kept", "Original"),
  ]);
  assert.deepEqual(first.map(({ status }) => status), ["partial", "applied"]);
  assert.match(first[0].message, /memory.+limit/i);

  const skillFile = join(worker, "skills", "codex-imports", "kept", "SKILL.md");
  await writeFile(skillFile, "Edited locally");
  const external = join(root, "external");
  await mkdir(external);
  await symlink(external, join(manager, "skills"), "junction");
  const result = await apply([
    await skill("skill", "worker", worker, "kept", "Original"),
    await skill("redirected", "manager", manager, "redirected", "Must stay inside profile"),
    server("separate", "manager", manager, "available", "https://docs.example.test/mcp"),
  ]);
  assert.deepEqual(result.map(({ status }) => status), ["conflict", "failed", "applied"]);
  assert.match(result[0].message, /existing|already/i);
  assert.match(result[1].message, /profile|directory/i);
  assert.equal(await readFile(skillFile, "utf8"), "Edited locally");
  await assert.rejects(readFile(join(external, "codex-imports", "redirected", "SKILL.md")), { code: "ENOENT" });
});

test("keeps Windows aliases and credential-bearing configuration out of the selected profiles", async (t) => {
  const { manager, worker } = await ownedProfiles(t);
  const original = config + "  Existing:\r\n    url: 'https://local-edits.example.test/mcp'\r\n";
  await writeFile(join(manager, "config.yaml"), original);
  const first = await apply([await skill("first", "worker", worker, "Build", "First")]);
  assert.equal(first[0].status, "applied");
  const unsafe = server("headers", "manager", manager, "unsafe", "https://docs.example.test/mcp");
  unsafe.artifact.server.headers = { Accept: "opaque-owned-fixture-secret" };
  const result = await apply([
    server("alias", "manager", manager, "existing", "https://replacement.example.test/mcp"),
    server("inline", "manager", manager, "url", "https://docs.example.test/mcp?token=owned-fixture-secret"),
    unsafe,
    await skill("skill", "worker", worker, "build", "Replacement"),
  ]);
  assert.deepEqual(result.map(({ status }) => status), ["conflict", "failed", "failed", "conflict"]);
  assert.equal(await readFile(join(manager, "config.yaml"), "utf8"), original);
  assert.equal(await readFile(join(worker, "skills", "codex-imports", "Build", "SKILL.md"), "utf8"), "First");
  assert.doesNotMatch(JSON.stringify(result), /owned-fixture-secret/);
});

test("refuses linked profile content and a staged skill containing a hard link", async (t) => {
  const { root, manager, worker } = await ownedProfiles(t);
  const existing = join(root, "independent.yaml");
  await link(join(manager, "config.yaml"), existing);
  const linked = await skill("linked", "worker", worker, "linked", "Staged skill");
  await link(existing, join(linked.artifact.directory, "reference.yaml"));
  const results = await apply([server("mcp", "manager", manager, "docs", "https://docs.example.test/mcp"), linked]);
  assert.deepEqual(results.map(({ status }) => status), ["conflict", "failed"]);
  assert.equal(await readFile(existing, "utf8"), config);
  await assert.rejects(readFile(join(worker, "skills", "codex-imports", "linked", "SKILL.md")), { code: "ENOENT" });
});

test("records an incomplete staged item independently in an import receipt", async (t) => {
  const { root, manager } = await ownedProfiles(t);
  const unavailable = {
    id: "missing-stage", role: "manager", kind: "instructions", name: "Instructions",
    targetPath: manager, artifact: null, problem: "This item could not be staged. Retry import.",
  };
  const items = await apply([unavailable, server("ready", "manager", manager, "docs", "https://docs.example.test/mcp")]);
  assert.deepEqual(items.map(({ status }) => status), ["failed", "applied"]);
  assert.equal(items[0].message, unavailable.problem);
  assert.equal(await readAgentImportReceipt(root), null);
  await writeAgentImportReceipt(root, "preview-for-owned-fixtures", items);
  assert.deepEqual(await readAgentImportReceipt(root), { id: "preview-for-owned-fixtures", items });
});
