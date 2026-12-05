import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const gateway = "a".repeat(43), operatorToken = "b".repeat(43);
const operator = createHash("sha256").update(operatorToken).digest("hex");
const origin = "http://127.0.0.1:37124/p/praxis-manager";

test("the detached managed runtime can load the exact shared Manager key and rejects foreign scope", async () => {
  const { managedNativeKey } = await import("../packages/mcp/dist/managed-native-key.js");
  const home = await realpath(await mkdtemp(join(tmpdir(), "praxis-managed-key-")));
  const config = join(home, "connection.json");
  const shared = join(home, "shared");
  const redirected = join(home, "redirected");
  await mkdir(shared);
  await symlink(shared, redirected, process.platform === "win32" ? "junction" : "dir");
  const stable = { schemaVersion: 1, prepared: true, operatorToken, managerProfile: "praxis-manager", manager: { port: 37124, gateway } };
  const publish = patch => writeFile(config, JSON.stringify({ ...stable, ...patch }));
  try {
    await publish({});
    assert.equal(managedNativeKey(config, origin, operator), gateway);
    await publish({ sharedCodexHome: shared });
    assert.equal(managedNativeKey(config, origin, operator), gateway);
    const changed = "c".repeat(43);
    await publish({ sharedCodexHome: shared, manager: { port: 37124, gateway: changed } });
    assert.equal(managedNativeKey(config, origin, operator), changed);
    assert.throws(() => managedNativeKey(config, origin, "1".repeat(64)));
    assert.throws(() => managedNativeKey(config, origin.replace("37124", "37125"), operator));
    await publish({ sharedCodexHome: redirected });
    assert.throws(() => managedNativeKey(config, origin, operator));
    await publish({ sharedCodexHome: "profiles/user" });
    assert.throws(() => managedNativeKey(config, origin, operator));
  } finally { await rm(home, { recursive: true, force: true }); }
});
