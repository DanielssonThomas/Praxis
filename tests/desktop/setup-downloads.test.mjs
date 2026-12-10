import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as downloads from "../../scripts/desktop/setup-downloads.mjs";

const partial = Buffer.from("A fragment written by the download owner.");
const userData = Buffer.from("Keep unrelated operator content in the source stage.");
const changedFragment = Buffer.alloc(partial.length, 0x7d);

async function failedDownload(t, modify) {
  const root = await mkdtemp(join(tmpdir(), "praxis-interrupted-archive-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const archive = join(root, "hermes.tar.gz");
  const sentinel = join(root, "operator-note.txt");
  await writeFile(sentinel, userData);
  t.mock.method(globalThis, "fetch", async (url) => ({
    ok: true,
    url: String(url),
    body: Readable.from((async function* () {
      yield partial;
      for (let attempt = 0; attempt < 100; attempt++) {
        const written = await stat(archive).catch(() => undefined);
        if (written?.size === partial.length) {
          if (modify) await writeFile(archive, changedFragment);
          throw new Error("The download transport was interrupted.");
        }
        await delay(10);
      }
      throw new Error("The regression fixture never observed the written fragment.");
    })()),
  }));
  await assert.rejects(downloads.downloadHermes(root), /could not finish acquiring the pinned Hermes source archive/);
  assert.deepEqual(await readFile(sentinel), userData);
  return archive;
}

test("an interrupted Hermes download removes the exact fragment it wrote", async (t) => {
  const archive = await failedDownload(t, false);
  await assert.rejects(stat(archive), { code: "ENOENT" });
});

test("an interrupted Hermes download preserves content changed by another writer", async (t) => {
  const archive = await failedDownload(t, true);
  assert.deepEqual(await readFile(archive), changedFragment);
});

async function storedArchive(t) {
  const root = await mkdtemp(join(tmpdir(), "praxis-verified-archive-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const archive = join(root, "hermes.tar.gz");
  const bytes = Buffer.concat([Buffer.alloc(1024 * 1024, 17), Buffer.alloc(233, 51)]);
  await writeFile(archive, bytes);
  return { root, archive, bytes, sha: createHash("sha256").update(bytes).digest("hex") };
}

test("an approved, fully pinned Setup archive is consumed from its existing physical file", async (t) => {
  const { root, archive, bytes, sha } = await storedArchive(t);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Reuse made a second download."));
  const approved = await downloads.withVerifiedSetupArchive(archive, bytes.length, sha, () => {}, async (chunks) => {
    assert.deepEqual(await buffer(chunks), bytes);
  });
  assert.equal(approved, true);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await readdir(root), ["hermes.tar.gz"]);
});

test("a verified Setup archive refuses shared files and a changed file before forwarding bytes", async (t) => {
  const { root, archive, bytes, sha } = await storedArchive(t);
  const other = join(root, "shared.tar.gz");
  await link(archive, other);
  const invalid = await downloads.withVerifiedSetupArchive(archive, bytes.length, sha, () => {}, () => {
    assert.fail("A shared file reached extraction.");
  });
  assert.equal(invalid, false);
  assert.deepEqual(await readFile(other), bytes);
  await rm(other);

  await assert.rejects(downloads.withVerifiedSetupArchive(archive, bytes.length, sha, () => {}, async (chunks) => {
    await writeFile(archive, Buffer.alloc(bytes.length, 7));
    for await (const _chunk of chunks) assert.fail("A changed archive supplied bytes to extraction.");
  }), /reused Setup archive changed/);
});

test("Setup rechecks archive authority before forwarding previously verified bytes", async (t) => {
  const { archive, bytes, sha } = await storedArchive(t);
  let allowed = true;
  const verify = () => { if (!allowed) throw new Error("Runtime destination approval changed."); };
  await assert.rejects(downloads.withVerifiedSetupArchive(archive, bytes.length, sha, verify, async (chunks) => {
    allowed = false;
    for await (const _chunk of chunks) assert.fail("A revoked archive supplied bytes to extraction.");
  }), /destination approval changed/);
  assert.deepEqual(await readFile(archive), bytes);
});

test("Setup unpacks a verified archive from its old stage without a second archive", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "praxis-reused-archive-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const archive = join(root, "hermes.tar.gz");
  const extraction = join(root, "source");
  await writeFile(join(root, "payload.txt"), partial);
  execFileSync("tar", ["-czf", archive, "-C", root, "payload.txt"], { windowsHide: true });
  const original = await readFile(archive);
  const sha = createHash("sha256").update(original).digest("hex");
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Reuse made a second download."));

  assert.equal(await downloads.extractVerifiedSetupArchive({ archive, verifyOwner: () => {} }, "tar", extraction,
    original.length, sha, () => {}), true);
  assert.deepEqual(await readFile(join(extraction, "payload.txt")), partial);
  assert.deepEqual(await readFile(archive), original);
  assert.deepEqual((await readdir(root)).sort(), ["hermes.tar.gz", "payload.txt", "source"]);
  assert.equal(fetch.mock.callCount(), 0);
});
