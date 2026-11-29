import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defaultSettings, parseSettings } from "@praxis/settings";
import { ProjectMemory, workspaceKnowledgeDirectory } from "@praxis/mcp";
import { OperationalStore } from "@praxis/state";
import { managerKnowledgeBriefing } from "../packages/shell/dist/project-knowledge.js";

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

async function enrolledKnowledge(t, { linked = false, additional = 0 } = {}) {
  const fixture = await knowledgeFixture(t);
  const { root, git, repository, start, startMcp } = fixture;
  const chosen = join(root, "sources");
  const first = await repository(join(chosen, "catalog"), {
    "AGENTS.md": "# Catalog policy\n\nRun the fixture checks.\n",
    "package.json": JSON.stringify({ name: "@fixture/catalog", dependencies: { "@fixture/library": "1.0.0" } }),
  }, "feat: add catalog fixture");
  const second = await repository(join(chosen, "library"), {
    "README.md": "# Library\n\nCatalog reads the types in this library.\n",
    "package.json": JSON.stringify({ name: "@fixture/library" }),
  }, "feat: add library fixture");
  const libraryPath = join(chosen, "library-worktree");
  if (linked) await git(second.directory, "worktree", "add", "--detach", libraryPath);
  await Promise.all(Array.from({ length: additional }, (_, index) =>
    repository(join(chosen, `Repository ${index + 1}`), { "README.md": "# Temporary repository\n" }, "docs: fixture repository")));
  const request = await start();
  const workspacePath = join(root, "Workspace");
  const workspace = await request("/api/workspaces/create", { name: "Catalog workspace", kind: "work", mode: "existing", root: workspacePath });
  assert.equal(workspace.status, 200);
  const workspaceId = workspace.data.selected.id;
  const register = async (alias) => {
    const scanId = randomUUID();
    const scan = await request("/api/workspaces/discovery/scan", { id: workspaceId, scanId, roots: [chosen] });
    assert.equal(scan.status, 200);
    const saved = await request("/api/workspaces/discovery/register", { id: workspaceId, scanId, entries: scan.data.candidates.map(({ key, path }) =>
      ({ candidate: key, alias: path === first.directory ? alias
        : [second.directory, libraryPath].includes(path) ? "Library" : basename(path) })) });
    assert.equal(saved.status, 200);
    return saved.data.repositories;
  };
  const registered = await register("Catalog");
  const source = registered.find(({ alias }) => alias === "Catalog");
  const target = registered.find(({ alias }) => alias === "Library");
  const sourceScope = { workspaceId, repositoryId: source.id, checkoutId: source.checkouts[0].id };
  const targetScope = { workspaceId, repositoryId: target.id, checkoutId: target.checkouts.find(({ path }) => path === second.directory).id };
  const knowledge = (name, data) => request(`/api/project-knowledge/${name}`, data);
  const peer = await knowledge("refresh", targetScope);
  assert.equal(peer.status, 200);
  const sourceView = await knowledge("refresh", sourceScope);
  assert.equal(sourceView.status, 200);
  const mcp = await startMcp([{ projectId: "catalog", canWrite: false, knowledge: { workspaceId, repositoryIds: [source.id, target.id] } }]);
  const retrieve = (query) => mcp("retrieve_memory", { projectId: "catalog", query, knowledge: { workspaceId, repositoryIds: [source.id, target.id] } });
  const read = () => knowledge("read", { workspaceId, repositoryId: source.id });
  const confirm = (fact, snapshot = sourceView.data) => knowledge("confirm", { ...sourceScope, fingerprint: snapshot.inspection.fingerprint, factId: fact.id });
  return { root, git, repository, chosen, first, second, workspacePath, sourceScope, targetScope, target, sourceView: sourceView.data,
    register, read, confirm, retrieve, knowledge };
}

test("Manager /init reuses scoped committed evidence and preserves declined memory and repository instructions", { timeout: 40_000 }, async (t) => {
  const { root, git, first, second, workspacePath, sourceScope } = await enrolledKnowledge(t);
  const store = new OperationalStore(join(root, "operations.sqlite"));
  try {
    const { workspaceId } = sourceScope;
    const verify = () => store.workspaces.requireSelected(workspaceId);
    const briefing = (enabled) => managerKnowledgeBriefing(store.workspaces, workspaceId, () => enabled, verify, AbortSignal.timeout(15_000));
    const firstBrief = await briefing(true);
    assert.equal(firstBrief.data.registeredRepositories, 2);
    const catalog = firstBrief.data.sources.find(({ alias }) => alias === "Catalog");
    assert.equal(catalog.commit, first.commit);
    assert.ok(catalog.facts.some(({ summary, path, commit }) =>
      summary === "Package identity: @fixture/catalog." && path === "package.json" && commit === first.commit));
    const initiallySafe = JSON.stringify(firstBrief.data);
    assert.doesNotMatch(initiallySafe, /Run the fixture checks|Catalog reads the types/);
    assert.ok(!initiallySafe.includes(first.directory));
    assert.ok(!initiallySafe.includes(second.directory));

    const instruction = "# Fixture instructions\n\nDO NOT send this raw instruction paragraph.\n";
    await writeFile(join(first.directory, "AGENTS.md"), instruction);
    await writeFile(join(first.directory, "package.json"), JSON.stringify({ name: "@fixture/refreshed", scripts: { test: "node --test" } }));
    await git(first.directory, "add", "--all");
    await git(first.directory, "commit", "--quiet", "-m", "feat: update scoped evidence");
    assert.throws(firstBrief.verify, /could not be inspected/);
    const settingsPath = join(root, "settings.json");
    const settings = defaultSettings();
    const readMemoryChoice = () => parseSettings(JSON.parse(readFileSync(settingsPath, "utf8"))).memory.enabled;
    const captured = managerKnowledgeBriefing(store.workspaces, workspaceId, readMemoryChoice, verify, AbortSignal.timeout(15_000));
    settings.memory.enabled = false;
    writeFileSync(settingsPath, JSON.stringify(settings));
    await assert.rejects(captured, /engineering memory choice changed/i);
    const memory = new ProjectMemory(workspaceKnowledgeDirectory(workspacePath));
    assert.equal(memory.knowledge({ workspaceId, repositoryIds: [sourceScope.repositoryId] })[0].current.commit, first.commit);
    settings.memory.enabled = true;
    writeFileSync(settingsPath, JSON.stringify(settings));
    const refreshed = await briefing(true);
    const newCommit = await git(first.directory, "rev-parse", "HEAD");
    const changed = refreshed.data.sources.find(({ alias }) => alias === "Catalog");
    assert.equal(changed.commit, newCommit);
    assert.ok(changed.facts.some(({ summary, commit }) => summary === "Package identity: @fixture/refreshed." && commit === newCommit));
    assert.doesNotMatch(JSON.stringify(refreshed.data), /DO NOT send this|@fixture\/catalog/);
    const staged = await managerKnowledgeBriefing(store.workspaces, workspaceId, readMemoryChoice, verify, AbortSignal.timeout(15_000));
    settings.memory.enabled = false;
    writeFileSync(settingsPath, JSON.stringify(settings));
    assert.throws(staged.verify, /engineering memory choice changed/i, "Disablement must invalidate a staged native briefing.");
    const decline = await briefing(false);
    assert.equal(decline.data.engineeringMemory, "declined");
    assert.ok(decline.data.sources.every(({ status, commit }) => status === "not inspected" && !commit));
    assert.equal(await readFile(join(first.directory, "AGENTS.md"), "utf8"), instruction);
  } finally {
    store.close();
  }
});

test("a bounded Manager refresh prioritizes a repository registered beyond the first eight", { timeout: 45_000 }, async (t) => {
  const { root, chosen, repository, sourceScope, register } = await enrolledKnowledge(t, { additional: 6 });
  const store = new OperationalStore(join(root, "operations.sqlite"));
  try {
    const { workspaceId } = sourceScope;
    const verify = () => store.workspaces.requireSelected(workspaceId);
    const briefing = (batch) => managerKnowledgeBriefing(store.workspaces, workspaceId, () => true, verify, AbortSignal.timeout(20_000), batch);
    const initial = (await briefing(0)).data;
    assert.equal(initial.registeredRepositories, 8);
    assert.equal(initial.examinedRepositories, 8);
    const added = await repository(join(chosen, "Zed addition"), {
      "package.json": JSON.stringify({ name: "@fixture/added" }),
    }, "feat: add a ninth registered source");
    await register("Catalog");
    const refreshed = (await briefing(1)).data;
    assert.equal(refreshed.registeredRepositories, 9);
    assert.equal(refreshed.includedRepositories, 8);
    assert.equal(refreshed.sources[0].alias, "Zed addition");
    assert.equal(refreshed.sources[0].commit, added.commit);
  } finally {
    store.close();
  }
});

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

test("a changed peer revision cannot support a displayed or confirmable relationship", { timeout: 40_000 }, async (t) => {
  const { git, second, sourceScope, targetScope, workspacePath, sourceView, read, confirm, retrieve, knowledge } = await enrolledKnowledge(t);
  const relationship = sourceView.facts.find(({ category, status }) => category === "relationship" && status === "declared");
  const policy = sourceView.facts.find(({ category }) => category === "policy");
  assert.equal((await confirm(relationship)).status, 200);
  assert.equal((await confirm(policy)).status, 200);
  await writeFile(join(second.directory, "package.json"), JSON.stringify({ name: "@fixture/replacement" }));
  await git(second.directory, "add", "package.json");
  await git(second.directory, "commit", "--quiet", "-m", "fix: replace library identity");
  const stale = await read();
  const model = await retrieve("package manifest declares dependency");
  const rejected = await confirm(relationship);
  const refreshed = await knowledge("refresh", sourceScope);
  assert.equal(refreshed.status, 200);
  const history = JSON.parse(await readFile(join(workspacePath, "praxis", "knowledge", ".praxis-knowledge", `${sourceScope.repositoryId}.json`), "utf8"));
  assert.deepEqual({
    fresh: stale.data.inspection.fresh,
    needsRefresh: stale.data.inspection.needsRefresh,
    policyStillVisible: stale.data.facts.some(({ category }) => category === "policy"),
    staleRelationVisible: stale.data.facts.some(({ targetRepositoryId }) => targetRepositoryId === targetScope.repositoryId),
    staleRelationInMcp: model.facts.some(({ targetRepositoryId }) => targetRepositoryId === targetScope.repositoryId),
    confirmStatus: rejected.status,
    translatedToUnknown: refreshed.data.facts.some(({ category, status }) => category === "relationship" && status === "unknown"),
    retainedPolicyConfirmation: refreshed.data.facts.some(({ id, status }) => id === policy.id && status === "confirmed"),
    historicalConfirmation: history.superseded.some(({ facts }) => facts.some(({ id, status }) => id === relationship.id && status === "confirmed")),
  }, { fresh: true, needsRefresh: true, policyStillVisible: true, staleRelationVisible: false, staleRelationInMcp: false,
    confirmStatus: 409, translatedToUnknown: true, retainedPolicyConfirmation: true, historicalConfirmation: true });
});

test("a peer inspection of another checkout at the same commit does not validate an old relationship", { timeout: 40_000 }, async (t) => {
  const { second, sourceView, target, targetScope, read, confirm, retrieve, knowledge } = await enrolledKnowledge(t, { linked: true });
  const relationship = sourceView.facts.find(({ category, status }) => category === "relationship" && status === "declared");
  const otherCheckout = target.checkouts.find(({ id }) => id !== targetScope.checkoutId);
  const refreshed = await knowledge("refresh", { ...targetScope, checkoutId: otherCheckout.id });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.inspection.commit, second.commit);
  const view = await read();
  const result = await confirm(relationship);
  const model = await retrieve("package manifest declares dependency");
  assert.deepEqual({ ui: view.data.facts.some(({ id }) => id === relationship.id), confirm: result.status,
    mcp: model.facts.some(({ id }) => id === relationship.id) }, { ui: false, confirm: 409, mcp: false });
});

test("changing a registry alias invalidates just the old alias fact until refreshed", { timeout: 40_000 }, async (t) => {
  const { sourceScope, targetScope, sourceView, register, read, confirm, retrieve, knowledge } = await enrolledKnowledge(t);
  const alias = sourceView.facts.find(({ category }) => category === "alias");
  const linked = await knowledge("refresh", targetScope);
  const mention = linked.data.facts.find(({ category, status }) => category === "relationship" && status === "inferred");
  assert.ok(mention);
  const renamed = await register("Renamed Catalog");
  assert.equal(renamed.find(({ alias }) => alias === "Renamed Catalog").id, sourceScope.repositoryId);
  const view = await read();
  const result = await confirm(alias);
  const model = await retrieve("registered repository alias");
  const staleMention = await knowledge("read", { workspaceId: targetScope.workspaceId, repositoryId: targetScope.repositoryId });
  const rejectedMention = await knowledge("confirm", { ...targetScope, factId: mention.id, fingerprint: linked.data.inspection.fingerprint });
  const modelMention = await retrieve("README mentions Catalog");
  const refreshed = await knowledge("refresh", sourceScope);
  assert.equal(refreshed.data.inspection.commit, sourceView.inspection.commit);
  assert.deepEqual({
    fresh: view.data.inspection.fresh,
    needsRefresh: view.data.inspection.needsRefresh,
    policyStillVisible: view.data.facts.some(({ category }) => category === "policy"),
    oldAliasInUi: view.data.facts.some(({ id }) => id === alias.id),
    confirm: result.status,
    oldAliasInMcp: model.facts.some(({ id }) => id === alias.id),
    oldMentionInUi: staleMention.data.facts.some(({ id }) => id === mention.id),
    oldMentionInMcp: modelMention.facts.some(({ id }) => id === mention.id),
    oldMentionConfirm: rejectedMention.status,
    newAlias: refreshed.data.facts.find(({ category }) => category === "alias")?.summary,
  }, { fresh: true, needsRefresh: true, policyStillVisible: true, oldAliasInUi: false, confirm: 409, oldAliasInMcp: false,
    oldMentionInUi: false, oldMentionInMcp: false, oldMentionConfirm: 409,
    newAlias: "Registered repository alias: Renamed Catalog." });
});

test("replacing the physical Git directory invalidates matching proof bytes", { timeout: 40_000 }, async (t) => {
  const { root, first, sourceScope, sourceView, read, confirm, retrieve, knowledge } = await enrolledKnowledge(t);
  const policy = sourceView.facts.find(({ category }) => category === "policy");
  const gitDirectory = await realpath(join(first.directory, ".git"));
  assert.equal(gitDirectory, join(first.directory, ".git"));
  const original = join(root, "fixture-owned original Git directory");
  await rename(gitDirectory, original);
  await cp(original, gitDirectory, { recursive: true });
  const view = await read();
  const result = await confirm(policy);
  const model = await retrieve("AGENTS policy");
  const refreshed = await knowledge("refresh", sourceScope);
  assert.deepEqual({ readFresh: view.data.inspection.fresh, confirm: result.status,
    sourceInMcp: model.facts.some(({ id }) => id === policy.id), refresh: refreshed.status },
  { readFresh: false, confirm: 409, sourceInMcp: false, refresh: 409 });
});
