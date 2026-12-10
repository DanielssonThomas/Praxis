import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import * as setup from "../../scripts/vendor/hermes-owner-recovery/package.mjs";

test("managed Hermes packaging refuses unpinned owner source before creating a recovery helper", async () => {
  const root = await mkdtemp(join(tmpdir(), "praxis-owner-package-"));
  try {
    const source = join(root, "hermes-agent-a428f5344f777ccafe389c79d5b09384abef1437");
    const module = join(source, "hermes_cli", "kanban_db.py");
    await mkdir(join(source, "hermes_cli"), { recursive: true });
    await writeFile(module, "unverified owner bytes\n");
    await assert.rejects(setup.prepareConditionalTriageOwner(source), /pristine Hermes source did not match/);
    assert.equal(await readFile(module, "utf8"), "unverified owner bytes\n");
    await assert.rejects(readFile(join(source, "praxis-hermes-triage-recovery.py")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop installer stages the exact reviewed Hermes worker-message inputs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "praxis-owner-setup-"));
  try {
    await setup.stageConditionalTriageOwner(directory);
    const stagedOwner = join(directory, "vendor", "hermes-owner-recovery");
    const packaged = await import(pathToFileURL(join(stagedOwner, "package.mjs")).href);
    assert.deepEqual(packaged.conditionalTriageOwnerPin, setup.conditionalTriageOwnerPin);
    const stagedSha256 = async (file) => createHash("sha256")
      .update((await readFile(file, "utf8")).replace(/\r\n/g, "\n")).digest("hex");
    const pin = packaged.conditionalTriageOwnerPin;
    assert.equal(await stagedSha256(join(stagedOwner, "worker-message.py")), pin.sourceSha256["praxis_owner_message.py"]);
    assert.equal(await stagedSha256(join(stagedOwner, "worker-stop.py")), pin.sourceSha256["praxis_owner_stop.py"]);
    assert.equal(await stagedSha256(join(stagedOwner, "worker-stop-control.py")), pin.sourceSha256["praxis_owner_stop_control.py"]);
    assert.match(await readFile(join(stagedOwner, "worker-stop-reclaim.py"), "utf8"), /stop_reservation_active/);
    assert.equal(await stagedSha256(join(directory, "hermes", "triage-recovery.py")), pin.helperSha256);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
