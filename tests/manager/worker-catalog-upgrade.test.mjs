import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { managedManagerActivation } from "../../scripts/desktop/manager-activation.mjs";

const hash = input => createHash("sha256").update(input).digest("hex");
const build = hash("new tools");

async function fixture(t, approved = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-catalog-")));
  const manager = { gateway: "G".repeat(43), mcp: "M".repeat(43) };
  const server = createServer((req, res) => {
    req.resume();
    const mcp = req.url === "/mcp";
    if (req.headers.authorization !== "Bearer " + (mcp ? manager.mcp : manager.gateway)) return res.writeHead(401).end();
    res.writeHead(200).end(JSON.stringify({ result: { serverInfo: { name: "praxis" } } }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const port = server.address().port;
  const endpoint = "http://127.0.0.1:" + port;
  const state = { schemaVersion: 1, prepared: true, binary: process.execPath, sharedCodexHome: join(root, "shared"),
    managerProfile: "praxis-manager", mcpPort: port, manager: { ...manager, port }, managerResetBinding: hash("scope") };
  const profile = join(state.sharedCodexHome, "profiles", state.managerProfile);
  await mkdir(profile, { recursive: true });
  const connection = join(root, "connection.json");
  const env = join(profile, ".env");
  const authority = join(root, "authority.json");
  const principalId = "principal_manager";
  await writeFile(connection, JSON.stringify(state));
  await writeFile(env, "API_SERVER_KEY=" + manager.gateway + "\nPRAXIS_MCP_TOKEN=" + manager.mcp + "\n");
  await writeFile(authority, JSON.stringify({ database: join(root, "operations.sqlite"),
    grants: [{ principalId, tokenDigest: hash(manager.mcp) }] }));
  const files = () => Promise.all([connection, env, authority].map(file => readFile(file, "utf8")));
  const original = await files();
  const request = { key: "review", generation: hash("generation"), scope: hash("reviewed") };
  const successor = { binding: hash("profile"), incarnation: hash("old process"), dispatcher: hash("worker") };
  const owner = { ...successor, incarnation: hash("original") };
  await writeFile(join(root, "manager-activation.json"), JSON.stringify({
    schemaVersion: 1, phase: "complete", request, owner, successor,
  }));
  const live = { ...successor, state: "served", idle: true,
    intent: approved ? hash(JSON.stringify([request.key, request.generation, request.scope])) : undefined };
  if (!approved) live.incarnation = hash("separate process");
  const changes = [];
  const control = { current: true, signed: true, known: true };
  const create = () => managedManagerActivation({ root, home: join(root, "home"), state, origin: endpoint,
    endpoint: endpoint + "/mcp", principalId, parseAuthority: value => value,
    detachProof: async token => control.signed && token === manager.mcp,
    sharedOwner: intent => ({
      retainDispatcher() { const expected = live.dispatcher; return () => expected === live.dispatcher; },
      async read() { return control.known ? { ...live, intentOwner: !!intent && intent === live.intent } : undefined; },
      acceptSuccessor: (prior, next) => prior.binding === next.binding && prior.incarnation !== next.incarnation && next.intentOwner,
      async park(expected, verify) {
        verify();
        assert.equal(expected.incarnation, live.incarnation);
        changes.push("park");
        live.state = "parked";
        control.afterPark?.();
      },
      async serve(expected, verify) {
        verify();
        assert.equal(expected.dispatcher, live.dispatcher);
        changes.push("serve");
        live.incarnation = hash("replacement " + changes.length);
        live.intent = intent;
        live.state = "served";
        control.afterServe?.();
      },
      async finish(expected, verify) {
        verify();
        assert.equal(expected.incarnation, live.incarnation);
        changes.push("finish");
      },
    }) });
  return { create, changes, control, live, connection,
    refresh: (target = build) => create().refreshCatalog(target, async () => control.current),
    prove: () => create().publishedSharedSuccessor(hash(manager.mcp)),
    unchanged: async () => assert.deepEqual(await files(), original) };
}

for (const approved of [false, true]) {
  test("a catalog upgrade refreshes only the idle Manager, preserving the original review authority " + approved, async t => {
    const f = await fixture(t, approved);
    assert.equal(!!await f.prove(), approved);
    const dispatcher = f.live.dispatcher;
    await f.refresh();
    assert.deepEqual(f.changes, ["park", "serve", "finish"]);
    assert.equal(f.live.dispatcher, dispatcher);
    assert.equal(!!await f.prove(), approved);
    await f.refresh();
    assert.equal(f.changes.length, 3, "the current build is not restarted");
    await f.unchanged();
  });
}

test("a busy or unverified gateway never authorizes catalog renewal", async t => {
  const f = await fixture(t);
  f.live.idle = false;
  await assert.rejects(() => f.refresh());
  f.live.idle = true;
  for (const key of ["current", "known", "signed"]) {
    f.control[key] = false;
    await assert.rejects(() => f.refresh());
    f.control[key] = true;
  }
  assert.deepEqual(f.changes, []);
  await f.unchanged();
});

for (const step of ["afterPark", "afterServe"]) {
  test("catalog renewal recovers a lost reply once across restart at " + step, async t => {
    const f = await fixture(t, true);
    f.control[step] = () => { throw Error("lost receipt"); };
    await assert.rejects(() => f.refresh(), /lost receipt/);
    assert.equal(f.create().catalogInFlight(), true);
    assert.equal(await f.create().eligible(), false);
    delete f.control[step];
    await f.refresh();
    assert.deepEqual(f.changes, ["park", "serve", "finish"]);
    assert.ok(await f.prove());
    await f.unchanged();
  });
}

test("an upgrade keeps the original signed MCP owner through renewal and reports blocked refreshes", async t => {
  const { refreshGatewayCatalog, readManagedWorkerCatalog } = await import("../../scripts/desktop/setup-mcp.mjs");
  const f = await fixture(t);
  const proof = { state: "current", evidence: { build, instance: hash("first server"), pid: 3 } };
  const changed = { ...proof, evidence: { ...proof.evidence, instance: hash("other server") } };
  let observations = 0;
  const refresh = observe => refreshGatewayCatalog({ activation: f.create(), build, observe, verify: async () => true });
  assert.equal(await refresh(async () => ++observations === 1 ? proof : changed), "unverified");
  assert.deepEqual(f.changes, []);
  const unavailable = await readManagedWorkerCatalog({ refresh: "unverified" });
  assert.equal(unavailable[0].available, false);
  assert.match(unavailable[0].description, /finish.*reopen.*\/tools/i);
  assert.equal(await refresh(async () => proof), "current");
  assert.deepEqual(f.changes, ["park", "serve", "finish"]);
  assert.equal(await refresh(async () => proof), "current");
  assert.equal(f.changes.length, 3);
});

test("a parked Manager never resumes under changed settings or a different service build", async t => {
  const f = await fixture(t);
  f.control.afterPark = () => { throw Error("lost receipt"); };
  await assert.rejects(() => f.refresh(), /lost receipt/);
  const original = await readFile(f.connection, "utf8");
  await writeFile(f.connection, original + "\n");
  await assert.rejects(() => f.refresh());
  await writeFile(f.connection, original);
  await assert.rejects(() => f.refresh(hash("different build")));
  assert.deepEqual(f.changes, ["park"]);
  await f.refresh();
  assert.equal(f.create().catalogInFlight(), false);
  assert.deepEqual(f.changes, ["park", "serve", "finish"]);
});

test("catalog renewal stops at a changed dispatcher before publishing the replacement", async t => {
  const f = await fixture(t, true);
  f.control.afterPark = () => { f.live.dispatcher = hash("different worker"); };
  await assert.rejects(() => f.refresh());
  await assert.rejects(() => f.refresh());
  assert.deepEqual(f.changes, ["park"]);
  assert.equal(await f.prove(), undefined);
  await f.unchanged();
});
