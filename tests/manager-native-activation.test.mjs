import assert from "node:assert/strict";
import { test } from "node:test";
import { activateManagedManager, managedManagerActivation } from "../scripts/desktop-manager-activation.mjs";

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
