import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activateManagedManager, managedManagerActivation } from "../../scripts/desktop/manager-activation.mjs";

const request = { key: "reset-one", generation: "existing-foreground-generation", scope: "selected-workspace" };

function fixture() {
  let retained;
  let owner = { binding: "owned-profile", incarnation: "this-host-process", state: "served", idle: true };
  const changes = [];
  let keys = "prior";
  let scope = request.scope;
  const ports = {
    journal: {
      withWriter: async operation => operation(),
      read: async () => retained,
      write: async transition => { retained = structuredClone(transition); },
    },
    owner: {
      read: async () => structuredClone(owner),
      park: async () => { changes.push("park"); owner = { ...owner, state: "parked" }; },
      serve: async () => { changes.push("serve"); owner = { ...owner, state: "served" }; },
      finish: async () => {},
    },
    credentials: {
      prepare: async () => ({ previous: "previous-credential-receipt", next: "next-credential-receipt" }),
      stage: async () => { changes.push("stage"); keys = "replacement"; },
      verified: async () => owner.state === "served" && keys === "replacement",
      published: async () => owner.state === "served" && keys === "replacement",
      publish: async () => { changes.push("publish"); },
    },
    verifyScope: () => { if (scope !== request.scope) throw Error("Workspace scope changed."); },
  };
  return { ports, changes, phase: () => retained?.phase, changeOwner: patch => { owner = { ...owner, ...patch }; },
    changeWorkspace: () => { scope = "different-workspace"; }, run: () => activateManagedManager(request, ports) };
}

test("the native Manager handoff publishes only after verified owner activation and replays its receipt", async () => {
  const f = fixture();
  const first = await f.run();
  assert.equal(first.binding, "owned-profile");
  assert.equal(f.phase(), "complete");
  assert.deepEqual(f.changes, ["park", "stage", "serve", "publish"]);
  assert.deepEqual(await f.run(), first);
  assert.deepEqual(f.changes, ["park", "stage", "serve", "publish"]);
});

test("the handoff refuses before touching credentials when the scope or exact owner changes", async () => {
  const foreign = fixture();
  foreign.changeWorkspace();
  await assert.rejects(foreign.run(), /Workspace scope changed/);
  assert.deepEqual(foreign.changes, []);
  assert.equal(foreign.phase(), undefined);

  const unproven = fixture();
  unproven.changeOwner({ idle: false });
  await assert.rejects(unproven.run());
  assert.deepEqual(unproven.changes, []);

  const changed = fixture();
  const park = changed.ports.owner.park;
  changed.ports.owner.park = async (...args) => {
    await park(...args);
    changed.changeOwner({ incarnation: "another-host-process" });
  };
  await assert.rejects(changed.run());
  assert.deepEqual(changed.changes, ["park"]);
  assert.equal(changed.phase(), "planned");
});

test("ambiguous park and serve replies recover without sending either native action twice", async () => {
  const f = fixture();
  const park = f.ports.owner.park;
  const serve = f.ports.owner.serve;
  f.ports.owner.park = async (...args) => { await park(...args); throw Error("Lost park reply."); };
  f.ports.owner.serve = async (...args) => { await serve(...args); throw Error("Lost serve reply."); };
  await assert.rejects(f.run(), /Lost park reply/);
  assert.equal(f.phase(), "planned");
  await assert.rejects(f.run(), /Lost serve reply/);
  assert.equal(f.phase(), "staged");
  assert.equal((await f.run()).binding, "owned-profile");
  assert.deepEqual(f.changes, ["park", "stage", "serve", "publish"]);
});

test("the same intent can continue when a process exits between either marker write and its native verb", async () => {
  const f = fixture();
  const park = f.ports.owner.park;
  const serve = f.ports.owner.serve;
  f.ports.owner.park = async (...args) => {
    if ((await f.ports.owner.read()).state === "parking") return park(...args);
    f.changeOwner({ state: "parking" });
    throw Error("Interrupted after writing the park marker.");
  };
  f.ports.owner.serve = async (...args) => {
    if ((await f.ports.owner.read()).state === "serving") return serve(...args);
    f.changeOwner({ state: "serving" });
    throw Error("Interrupted after removing the park marker.");
  };
  await assert.rejects(f.run(), /Interrupted after writing/);
  assert.equal(f.phase(), "planned");
  await assert.rejects(f.run(), /Interrupted after removing/);
  assert.equal(f.phase(), "staged");
  assert.equal((await f.run()).binding, "owned-profile");
  assert.deepEqual(f.changes, ["park", "stage", "serve", "publish"]);
});

test("an unproved park marker is never adopted for a planned handoff", async () => {
  const f = fixture();
  f.ports.owner.park = async () => { throw Error("The owner control call was interrupted."); };
  await assert.rejects(f.run(), /interrupted/);
  f.ports.owner.read = async () => undefined;
  await assert.rejects(f.run());
  assert.equal(f.phase(), "planned");
  assert.deepEqual(f.changes, []);
});

test("an unverified replacement cannot publish, and a later retry does not resubmit it", async () => {
  const f = fixture();
  const verified = f.ports.credentials.verified;
  f.ports.credentials.verified = async () => false;
  await assert.rejects(f.run());
  assert.equal(f.phase(), "staged");
  assert.deepEqual(f.changes, ["park", "stage", "serve"]);
  f.ports.credentials.verified = verified;
  assert.equal((await f.run()).binding, "owned-profile");
  assert.equal(f.phase(), "complete");
  assert.deepEqual(f.changes, ["park", "stage", "serve", "publish"]);
});

test("shared-Codex admission is refused before reading its profile or credentials", () => {
  assert.equal(managedManagerActivation({ state: { sharedCodexHome: "/external-owner" } }), undefined);
});

test("a standalone successor is admitted only by the approved receipt and same prepared dispatcher", async () => {
  const f = fixture();
  f.changeOwner({ dispatcher: "exact-worker-process" });
  f.ports.owner.acceptSuccessor = (previous, current) =>
    previous.binding === current.binding && previous.incarnation !== current.incarnation && current.intentOwner === true;
  f.ports.owner.serve = async () => {
    f.changes.push("serve");
    f.changeOwner({ state: "served", incarnation: "received-new-process", intentOwner: true });
    throw Error("Lost standalone start reply.");
  };
  await assert.rejects(f.run(), /Lost standalone start/);
  assert.equal(f.phase(), "staged");
  f.changeOwner({ intentOwner: false });
  await assert.rejects(f.run());
  assert.equal(f.phase(), "staged");
  f.changeOwner({ intentOwner: true, dispatcher: "different-worker-process" });
  await assert.rejects(f.run());
  assert.deepEqual(f.changes, ["park", "stage", "serve"]);
  f.changeOwner({ dispatcher: "exact-worker-process" });
  assert.equal((await f.run()).binding, "owned-profile");
  assert.deepEqual(f.changes, ["park", "stage", "serve", "publish"]);
});

test("a shared successor proves its own replacement intent, current signed access and exact dispatcher before worker review", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-shared-review-publication-")));
  const next = { gateway: "G".repeat(43), mcp: "M".repeat(43) };
  const hash = value => createHash("sha256").update(value).digest("hex");
  const bearer = value => "Bearer " + value;
  const listener = createServer((incoming, response) => {
    if (incoming.url === "/p/praxis-manager/v1/capabilities" && incoming.headers.authorization === bearer(next.gateway)) {
      response.writeHead(200).end();
    } else if (incoming.url === "/mcp" && incoming.headers.authorization === bearer(next.mcp)) {
      incoming.resume();
      response.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ result: { serverInfo: { name: "praxis" } } }));
    } else response.writeHead(401).end();
  }).listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(async () => {
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const port = listener.address().port;
  const endpoint = "http://127.0.0.1:" + port;
  const state = { schemaVersion: 1, prepared: true, managerModelReady: true, managerProfile: "praxis-manager",
    binary: process.execPath, sharedCodexHome: join(root, "shared"), mcpPort: port, manager: { ...next, port },
    managerResetBinding: "9".repeat(64) };
  const transition = { schemaVersion: 1, phase: "complete",
    request: { key: "shared-review-replacement", generation: "a".repeat(64), scope: "b".repeat(64) },
    owner: { binding: "c".repeat(64), incarnation: "d".repeat(64), dispatcher: "e".repeat(64) },
    successor: { binding: "c".repeat(64), incarnation: "f".repeat(64), dispatcher: "e".repeat(64) } };
  const intent = hash(JSON.stringify([transition.request.key, transition.request.generation, transition.request.scope]));
  const connection = join(root, "connection.json");
  const journal = join(root, "manager-activation.json");
  await writeFile(connection, JSON.stringify(state));
  let live = { ...transition.successor, state: "served", idle: false };
  let proofAllowed = true;
  let intentOwner = false;
  const activation = managedManagerActivation({ root, home: join(root, "home"), state,
    origin: endpoint + "/p/praxis-manager", endpoint: endpoint + "/mcp", principalId: "principal_praxis_manager",
    detachProof: async token => proofAllowed && token === next.mcp,
    sharedOwner: expectedIntent => ({
      retainDispatcher: () => {
        const dispatcher = live.dispatcher;
        return () => live.dispatcher === dispatcher;
      },
      read: async () => ({ ...live, intentOwner: intentOwner && expectedIntent === intent }),
    }) });

  assert.equal(await activation.publishedSharedSuccessor(hash(next.mcp)), undefined, "a missing handoff cannot authorize");
  await writeFile(journal, JSON.stringify(transition));
  assert.equal(await activation.publishedSharedSuccessor(hash(next.mcp)), undefined, "a completed-looking file is insufficient");
  intentOwner = true;
  const guard = await activation.publishedSharedSuccessor(hash(next.mcp));
  assert.equal(typeof guard, "function", "the live shared successor can now authorize an independently reviewed request");
  assert.equal(guard(), true);
  assert.equal(await activation.publishedSharedSuccessor("2".repeat(64)), undefined, "the old Manager credential is ineligible");
  const prior = live;
  live = { ...live, dispatcher: "1".repeat(64) };
  assert.equal(guard(), false, "an admitted request cannot cross dispatcher replacement");
  assert.equal(await activation.publishedSharedSuccessor(hash(next.mcp)), undefined, "the changed dispatcher is ineligible");
  live = prior;
  proofAllowed = false;
  assert.equal(await activation.publishedSharedSuccessor(hash(next.mcp)), undefined, "an unsigned bearer listener is ineligible");
  proofAllowed = true;
  await writeFile(journal, JSON.stringify({ ...transition, phase: "verified", credential: { previous: next, next } }));
  assert.equal(guard(), false, "an admitted request cannot cross a staged replacement");
});
