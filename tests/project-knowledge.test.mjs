import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defaultSettings } from "@praxis/settings";

const run = promisify(execFile);
const operator = "sourced-knowledge-fixture-operator";
const reader = "sourced-knowledge-fixture-reader";
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function knowledgeFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-project-knowledge-")));
  const settings = join(root, "settings.json");
  const authority = join(root, "authority.json");
  const database = join(root, "operations.sqlite");
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|comspec|pathext|systemdrive)$/i.test(key)));
  const processes = [];
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    for (const { child, exited, mcp } of processes) {
      if (mcp) child.kill();
      else if (!child.stdin.writableEnded) child.stdin.end();
      await exited;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await writeFile(settings, JSON.stringify(defaultSettings()));
  const setAuthority = (projects) => writeFile(authority, JSON.stringify({
    schemaVersion: 1, database, memory: { directory: "engineering-memory" },
    grants: [{ principalId: "principal_fixture", tokenDigest: digest(reader), taskIds: [], sessions: [], actionKinds: [],
      ...(projects && { memoryProjects: projects }) }],
  }));
  await setAuthority();
  await writeFile(join(root, "gitconfig"), "");

  async function git(directory, ...args) {
    const result = await run("git", ["-C", directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      env: { ...environment, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
        GIT_TERMINAL_PROMPT: "0" }, windowsHide: true, timeout: 10_000,
    });
    return result.stdout.trim();
  }

  async function repository(directory, files, subject) {
    await mkdir(directory, { recursive: true });
    await git(directory, "init", "--quiet");
    for (const [name, contents] of Object.entries(files)) await writeFile(join(directory, name), contents);
    await git(directory, "add", "--all");
    await git(directory, "commit", "--quiet", "-m", subject);
    return { directory: await realpath(directory), commit: await git(directory, "rev-parse", "HEAD") };
  }

  async function start() {
    const child = spawn(process.execPath, ["packages/shell/dist/cli.js"], {
      env: { ...environment, HOME: root, USERPROFILE: root, TEMP: root, TMP: root,
        PRAXIS_CONFIG_FILE: settings, PRAXIS_MCP_CONFIG_FILE: authority,
        PRAXIS_OPERATOR_TOKEN_DIGEST: digest(operator), PRAXIS_DESKTOP_HOST: "1", PRAXIS_PORT: "0" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = once(child, "exit");
    processes.push({ child, exited });
    const ready = await Promise.race([once(child.stdout, "data").then(([chunk]) => String(chunk)), exited.then(() => "")]);
    assert.match(ready, /^Praxis at http:\/\/127\.0\.0\.1:\d+\//);
    const base = new URL(ready.trim().slice("Praxis at ".length));
    return async (path, body, authorized = true) => {
      const response = await fetch(new URL(path, base), {
        method: "POST", headers: { origin: base.origin, "content-type": "application/json",
          ...(authorized && { authorization: "Bearer " + operator }) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, data: response.headers.get("content-type")?.includes("json") && await response.json() };
    };
  }

  async function startMcp(projects) {
    await setAuthority(projects);
    const child = spawn(process.execPath, ["packages/mcp/dist/cli.js"], {
      env: { ...environment, HOME: root, USERPROFILE: root, TEMP: root, TMP: root,
        PRAXIS_CONFIG_FILE: settings, PRAXIS_MCP_CONFIG_FILE: authority, PRAXIS_MCP_PORT: "0" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(child, "exit");
    processes.push({ child, exited, mcp: true });
    const ready = await Promise.race([once(child.stdout, "data").then(([chunk]) => String(chunk)), exited.then(() => "")]);
    const endpoint = /http:\/\/127\.0\.0\.1:\d+\/mcp/.exec(ready)?.[0];
    assert.ok(endpoint, "the configured local MCP host should become available");
    const client = new Client({ name: "sourced-knowledge-fixture", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${reader}` } } }));
    return async (name, args) => {
      const response = await client.callTool({ name, arguments: args });
      return { error: Boolean(response.isError), ...response.structuredContent };
    };
  }

  return { root, git, repository, start, startMcp };
}

test("the host indexes only registered Git sources and returns machine provenance for the selected workspace", { timeout: 40_000 }, async (t) => {
  const { root, git, repository, start, startMcp } = await knowledgeFixture(t);
  const chosen = join(root, "Selected Git sources");
  const primary = await repository(join(chosen, "service", "shared-name"), {
    "README.md": "# Catalog API\n\nServes the deterministic catalog for the fixture.\n",
    "AGENTS.md": "# Scoped instructions\n\nVerify with the catalog unit check.\n",
    "package.json": JSON.stringify({ name: "@fixture/catalog", dependencies: { "@fixture/shared": "1.0.0" }, scripts: { test: "node --test" } }),
  }, "feat: index catalog fixtures");
  const secondary = await repository(join(chosen, "library", "shared-name"), {
    "README.md": "# Shared library\n\nProvides fixture data types. Catalog uses these types in its sample.\n",
    "package.json": JSON.stringify({ name: "@fixture/shared" }),
  }, "feat: add library types");
  const request = await start();
  const workspace = await request("/api/workspaces/create", {
    name: "Project facts fixture", kind: "work", mode: "existing", root: join(root, "Workspace"),
  });
  assert.equal(workspace.status, 200);
  const workspaceId = workspace.data.selected.id;
  const scanId = randomUUID();
  const scan = await request("/api/workspaces/discovery/scan", { id: workspaceId, scanId, roots: [chosen] });
  assert.equal(scan.status, 200);
  assert.equal(scan.data.candidates.length, 2);
  const saved = await request("/api/workspaces/discovery/register", { id: workspaceId, scanId, entries: [
    { candidate: scan.data.candidates.find(({ path }) => path === primary.directory).key, alias: "Catalog" },
    { candidate: scan.data.candidates.find(({ path }) => path === secondary.directory).key, alias: "Shared library" },
  ] });
  assert.equal(saved.status, 200);
  const selected = saved.data.repositories.find(({ alias }) => alias === "Catalog");
  const shared = saved.data.repositories.find(({ alias }) => alias === "Shared library");
  const body = { workspaceId, repositoryId: selected.id, checkoutId: selected.checkouts[0].id };
  const peerBody = { workspaceId, repositoryId: shared.id, checkoutId: shared.checkouts[0].id };
  await writeFile(join(primary.directory, "README.md"), "# Working file\n\nThis uncommitted draft must not enter knowledge.\n");
  const refreshed = await request("/api/project-knowledge/refresh", body);
  assert.equal(refreshed.status, 200, "the selected workspace should be able to refresh one registered repository");
  assert.equal((await request("/api/project-knowledge/refresh", body, false)).status, 401);
  assert.ok(refreshed.data.facts.some(({ status, source }) => status === "declared" && source.commit === primary.commit && source.path === "AGENTS.md"));
  assert.ok(refreshed.data.facts.some(({ category, status, source }) => category === "convention" && status === "observed" && source.history.includes(primary.commit)));
  assert.ok(refreshed.data.facts.some(({ category, status }) => category === "relationship" && status === "unknown"));
  assert.ok(refreshed.data.facts.some(({ category, summary }) => category === "purpose" && summary === "Serves the deterministic catalog for the fixture."));
  assert.doesNotMatch(JSON.stringify(refreshed.data), /uncommitted draft/);
  assert.equal((await request("/api/project-knowledge/refresh", { ...body, checkoutId: "checkout_00000000-0000-4000-8000-000000000000" })).status, 404);

  const peer = await request("/api/project-knowledge/refresh", peerBody);
  assert.equal(peer.status, 200);
  const inferred = peer.data.facts.find(({ category, status }) => category === "relationship" && status === "inferred");
  assert.equal(inferred.targetSource.repositoryId, selected.id);
  assert.equal(inferred.targetSource.source.commit, primary.commit);
  const confirmed = await request("/api/project-knowledge/confirm", { ...peerBody, factId: inferred.id, fingerprint: peer.data.inspection.fingerprint });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.facts.find(({ id }) => id === inferred.id).status, "confirmed");
  const linked = await request("/api/project-knowledge/refresh", body);
  const relation = linked.data.facts.find(({ category, status }) => category === "relationship" && status === "declared");
  assert.equal(relation.targetSource.repositoryId, shared.id);
  assert.equal(relation.targetSource.source.blob, await git(secondary.directory, "rev-parse", "HEAD:package.json"));
  const mcp = await startMcp([
    { projectId: "catalog", canWrite: true, knowledge: { workspaceId, repositoryIds: [selected.id, shared.id] } },
    { projectId: "legacy", canWrite: true },
  ]);
  const policyQuery = { projectId: "catalog", query: "AGENTS policy", limit: 1,
    knowledge: { workspaceId, repositoryIds: [selected.id] } };
  assert.equal((await mcp("retrieve_memory", policyQuery)).facts[0].source.commit, primary.commit);

  const policy = linked.data.facts.find(({ category, status }) => category === "policy" && status === "declared");
  assert.equal(policy.source.blob, await git(primary.directory, "rev-parse", "HEAD:AGENTS.md"));
  await writeFile(join(primary.directory, "AGENTS.md"), "# Current scoped instructions\n\nVerify with the updated fixture checks.\n");
  await git(primary.directory, "add", "AGENTS.md");
  await git(primary.directory, "commit", "--quiet", "-m", "docs: update fixture policy");
  const nextCommit = await git(primary.directory, "rev-parse", "HEAD");
  await git(primary.directory, "pack-refs", "--all", "--prune");
  const stale = await request("/api/project-knowledge/read", { workspaceId, repositoryId: selected.id });
  assert.equal(stale.data.inspection.fresh, false);
  assert.deepEqual((await mcp("retrieve_memory", policyQuery)).facts, [], "a changed source must be suppressed before refreshing");
  const obsolete = await request("/api/project-knowledge/confirm", { ...body, factId: policy.id, fingerprint: linked.data.inspection.fingerprint });
  assert.equal(obsolete.data.code, "source_changed");
  const next = await request("/api/project-knowledge/refresh", body);
  assert.equal(next.status, 200);
  assert.equal(next.data.inspection.fresh, true);
  assert.equal(next.data.inspection.commit, nextCommit);
  assert.ok(next.data.superseded.some(({ commit }) => commit === primary.commit));
  assert.ok(next.data.facts.every(({ source }) => source.commit === nextCommit));
  assert.ok(next.data.facts.some(({ category, source }) => category === "policy" && source.blob !== policy.source.blob));

  const matching = await mcp("retrieve_memory", policyQuery);
  assert.equal(matching.error, false);
  assert.equal(matching.facts.length, 1);
  assert.equal(matching.facts[0].source.commit, nextCommit);
  const narrow = await mcp("retrieve_memory", { projectId: "catalog", query: "declares dependency", limit: 10,
    knowledge: { workspaceId, repositoryIds: [selected.id] } });
  assert.ok(narrow.facts.every(({ targetRepositoryId }) => !targetRepositoryId));
  const cross = await mcp("retrieve_memory", { projectId: "catalog", query: "relationship Catalog", limit: 10,
    knowledge: { workspaceId, repositoryIds: [selected.id, shared.id] } });
  assert.ok(cross.facts.every(({ source, targetSource }) => source.commit !== primary.commit && targetSource?.source.commit !== primary.commit));
  assert.equal((await mcp("retrieve_memory", { projectId: "legacy", query: "policy", knowledge: { workspaceId, repositoryIds: [selected.id] } })).code, "forbidden");
  assert.equal((await mcp("record_memory", { projectId: "legacy", noteId: "keep-this", title: "Manual note", kind: "decision", body: "Legacy notes stay available." })).write, "inserted");
  assert.equal((await mcp("retrieve_memory", { projectId: "legacy", noteId: "keep-this" })).notes[0].body, "Legacy notes stay available.");

  const other = await request("/api/workspaces/create", { name: "Other workspace", kind: "personal", mode: "existing", root: join(root, "Other") });
  assert.equal(other.status, 200);
  assert.equal((await request("/api/project-knowledge/read", { workspaceId, repositoryId: selected.id })).status, 409);
  assert.equal((await mcp("retrieve_memory", { projectId: "catalog", query: "policy", knowledge: { workspaceId, repositoryIds: [selected.id] } })).code, "forbidden");
});
