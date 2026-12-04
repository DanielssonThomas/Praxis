import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as setup from "../scripts/vendor/hermes-owner-recovery/package.mjs";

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
