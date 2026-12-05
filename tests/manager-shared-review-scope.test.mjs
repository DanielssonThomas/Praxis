import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workerReviewGrantDigest } from "@praxis/mcp";
import { managerReviewFence, publishedManagerGrant } from "../packages/shell/dist/worker-review-scope.js";

test("shared worker review requires fresh owner proof and retains exact workspace, action and credential scope", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-shared-review-scope-")));
  const variables = ["PRAXIS_MANAGED_HOME", "PRAXIS_HERMES_ORIGIN", "PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID"];
  const prior = Object.fromEntries(variables.map(name => [name, process.env[name]]));
  t.after(async () => {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  const principalId = "principal_praxis_manager";
  const workspaceId = "workspace_12345678-2222-4333-8444-555555555555";
  const origin = "http://127.0.0.1:22410/p/praxis-manager";
  Object.assign(process.env, {
    PRAXIS_MANAGED_HOME: root,
    PRAXIS_HERMES_ORIGIN: origin,
    PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: principalId,
  });
  const hash = value => createHash("sha256").update(value).digest("hex");
  const authority = join(root, "authority.json");
  const database = join(root, "operations.sqlite");
  const operatorToken = "O".repeat(43);
  const mcp = "M".repeat(43);
  const connection = { schemaVersion: 1, prepared: true, managerModelReady: true, managerProfile: "praxis-manager",
    operatorToken, manager: { mcp, port: 22410 } };
  const sharedCodexHome = join(root, "managed-profiles");
  await mkdir(sharedCodexHome);
  const grant = { principalId, tokenDigest: hash(mcp), taskIds: [], sessions: [], actionKinds: [],
    workerControl: [{ workspaceId, actions: ["message"] }] };
  const manager = { principalId, grantDigest: workerReviewGrantDigest(grant) };
  const publish = (next = grant) => writeFile(authority, JSON.stringify({ schemaVersion: 1, database, grants: [next] }));
  const save = (next = connection) => writeFile(join(root, "connection.json"), JSON.stringify(next));
  const phase = phase => writeFile(join(root, "manager-activation.json"), JSON.stringify({ schemaVersion: 1, phase }));
  await publish();
  await save();
  let probes = 0;
  let workerOwner = true;
  let hasLivePublication = false;
  const proof = async digest => {
    probes++;
    assert.equal(digest, hash(mcp));
    if (hasLivePublication) return () => workerOwner;
  };
  const standalone = managerReviewFence(authority, database, hash(operatorToken));
  const managed = managerReviewFence(authority, database, hash(operatorToken), proof);
  assert.equal((await standalone.prepare(manager, workspaceId, "message"))?.(), true);
  assert.equal(probes, 0, "standalone behavior needs no shared proof");

  await save({ ...connection, sharedCodexHome });
  assert.equal(await managed.prepare(manager, workspaceId, "message"), undefined);
  await phase("complete");
  assert.equal(publishedManagerGrant(authority, database, hash(operatorToken))(manager), undefined,
    "shared worker review does not confer unrelated published Manager powers");
  assert.equal(await standalone.prepare(manager, workspaceId, "message"), undefined);
  assert.equal(await managed.prepare(manager, workspaceId, "stop"), undefined);
  assert.equal(await managed.prepare(manager, "workspace_foreign", "message"), undefined);
  assert.equal(probes, 0, "wrong topology, workspace and action cannot start live verification");
  assert.equal(await managed.prepare(manager, workspaceId, "message"), undefined);
  assert.equal(probes, 1, "an apparently completed Setup record must be proved by the live owner");
  hasLivePublication = true;
  assert.equal(await managed.prepare(manager, workspaceId, "storage"), undefined);
  const storageGrant = { ...grant, workerControl: [], storageReviewWorkspaces: [workspaceId] };
  const storageManager = { principalId, grantDigest: workerReviewGrantDigest(storageGrant) };
  await publish(storageGrant);
  assert.equal(await managed.prepare(storageManager, workspaceId, "message"), undefined);
  assert.equal(await managed.prepare(storageManager, "workspace_foreign", "storage"), undefined);
  const storage = await managed.prepare(storageManager, workspaceId, "storage");
  assert.equal(storage?.(), true, "the current signed successor can request a separately granted storage review");
  workerOwner = false;
  assert.equal(storage(), false);
  workerOwner = true;
  await publish();
  assert.equal(storage(), false, "revocation fences the storage decision");
  const admitted = await managed.prepare(manager, workspaceId, "message");
  assert.equal(admitted?.(), true);
  workerOwner = false;
  assert.equal(admitted(), false, "owner change invalidates an admitted review");
  workerOwner = true;
  await publish({ ...grant, workerControl: [] });
  assert.equal(admitted(), false, "operator revocation invalidates an admitted review");
  await publish();
  await save({ ...connection, sharedCodexHome, manager: { ...connection.manager, mcp: "N".repeat(43) } });
  assert.equal(admitted(), false, "a rotated bearer cannot inherit a pending review");
});
