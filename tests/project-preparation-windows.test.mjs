import assert from "node:assert/strict";
import fs, { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { withDownloadStore } from "../packages/shell/dist/project-preparation/cache.js";
import { browserReceipt, prepareBrowsers, qualifiedWorkerBrowsers, workerBrowserDirectory }
  from "../packages/shell/dist/project-preparation/browser.js";
import { preparationEnvironment } from "../packages/shell/dist/project-preparation/tools.js";

const execute = promisify(execFile);

test("new Windows download staging avoids inherited compression without changing the parent or an older entry", {
  skip: process.platform !== "win32", timeout: 45_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-private-store-")));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }));
  const bin = join(process.env.SystemRoot, "System32");
  async function compressed(folder) {
    const { stdout } = await execute(join(bin, "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NonInteractive", "-NoProfile", "-Command",
      "(Get-Item -LiteralPath $env:PAX_TEST_FOLDER).Attributes.HasFlag([IO.FileAttributes]::Compressed)",
    ], { windowsHide: true, env: { ...process.env, PAX_TEST_FOLDER: folder } });
    return stdout.trim() === "True";
  }
  await execute(join(bin, "compact.exe"), ["/C", "/Q", root], { windowsHide: true });
  if (!await compressed(root)) return t.skip("No NTFS compression support in this temporary directory.");
  const older = join(root, "unchanged");
  await mkdir(older);
  const marker = join(older, "old");
  await writeFile(marker, "keep");
  for (const expected of ["cold", "warm"]) {
    await withDownloadStore(root, "a".repeat(64), async (downloads, staging, mode) => {
      assert.equal(mode, expected);
      assert.equal(await compressed(staging), false);
      assert.equal(await compressed(downloads), false);
      if (mode === "cold") await writeFile(join(downloads, "archive"), "one");
      else assert.equal(await readFile(join(downloads, "archive"), "utf8"), "one");
    });
  }
  assert.equal(await compressed(root), true);
  assert.equal(await compressed(older), true);
  assert.equal(await readFile(marker, "utf8"), "keep");
});

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "praxis-browser-handoff-")));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }));
  const cache = join(root, "cache");
  await mkdir(cache);
  const copies = [];
  const original = fs.cp;
  fs.cp = async (from, to, options) => {
    copies.push([from, to]);
    return original(from, to, options);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.cp = original; syncBuiltinESMExports(); });
  const checkout = async name => {
    const path = join(root, name);
    const core = join(path, "node_modules", "playwright-core");
    await mkdir(core, { recursive: true });
    await writeFile(join(path, "package.json"), "{}");
    await writeFile(join(core, "package.json"), JSON.stringify({ name: "playwright-core", version: "1.65.1" }));
    await writeFile(join(core, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium", revision: "1000" }] }));
    await writeFile(join(core, "cli.js"), `
      const fs = require("node:fs"), path = require("node:path");
      const store = process.env.PLAYWRIGHT_BROWSERS_PATH;
      const binary = path.join(store, "fixture.exe");
      if (!fs.existsSync(binary)) fs.writeFileSync(binary, "verified");
      fs.mkdirSync(path.join(store, ".links"));
      fs.writeFileSync(path.join(store, ".links", "link"), "local registration");
    `);
    await writeFile(join(core, "index.js"), `
      exports.chromium = { launch: async () => {
        const path = require("node:path").join(process.env.PLAYWRIGHT_BROWSERS_PATH, "fixture.exe");
        if (require("node:fs").readFileSync(path, "utf8") !== "verified") throw Error("not verified");
        return { close: async () => {} };
      } };
    `);
    const target = join(path, workerBrowserDirectory);
    const invoke = (authorize = async () => {}, budget = () => 10_000) =>
      prepareBrowsers(path, cache, ["chromium"], preparationEnvironment(path, root, root), authorize, budget, true);
    return { path, target, invoke, receipt: join(target, browserReceipt),
      qualified: () => qualifiedWorkerBrowsers(path, ["chromium"], true) };
  };
  const first = await checkout("cold");
  assert.equal(await first.invoke(), true);
  assert.ok(await first.qualified());
  assert.equal(copies.length, 1, "cold publication retains a separate private copy");
  copies.length = 0;
  return { checkout, copies, cache, first };
}

test("a warm Windows browser handoff needs one full copy and keeps the published cache independent", async t => {
  const { checkout, copies, first } = await setup(t);
  const second = await checkout("warm");
  assert.equal(await second.invoke(), true);
  assert.equal((await second.qualified()).key, (await first.qualified()).key);
  assert.deepEqual((await readdir(second.target)).sort(), ["fixture.exe", browserReceipt].sort());
  assert.equal(copies.length, process.platform === "win32" ? 1 : 2);
  assert.equal((await lstat(join(second.target, "fixture.exe"))).nlink, 1);
  await writeFile(join(second.target, "fixture.exe"), "changed");
  const third = await checkout("later");
  assert.equal(await third.invoke(), true);
  assert.equal(await readFile(join(third.target, "fixture.exe"), "utf8"), "verified");
  assert.equal(await readFile(join(first.target, "fixture.exe"), "utf8"), "verified");
  assert.equal(await readFile(join(copies[0][0], "fixture.exe"), "utf8"), "verified");
  await assert.rejects(lstat(join(copies[0][0], browserReceipt)), { code: "ENOENT" });
  await assert.rejects(lstat(dirname(copies[0][1])), { code: "ENOENT" });
});

test("a warm browser handoff preserves an existing target and stops on a changed authorization", async t => {
  const { checkout } = await setup(t);
  const existing = await checkout("existing");
  await mkdir(existing.target);
  await writeFile(join(existing.target, "mine"), "keep");
  assert.equal(await existing.invoke(), false);
  assert.deepEqual(await readdir(existing.target), ["mine"]);
  const lost = await checkout("lost");
  let checks = 0;
  await assert.rejects(lost.invoke(async () => { if (++checks === 3) throw Error("scope changed"); }), /scope changed/);
  assert.equal(checks, 3);
  assert.equal(await lost.qualified(), undefined);
  await assert.rejects(lstat(lost.target), { code: "ENOENT" });
});

test("warm preparation refuses a substituted private download directory before handing it to the worker", {
  skip: process.platform !== "win32",
}, async t => {
  const { checkout, copies } = await setup(t);
  const target = await checkout("substituted");
  let checks = 0;
  const replace = async () => {
    if (++checks !== 3) return;
    const staging = copies[0][1];
    await fs.rename(staging, staging + "-initial");
    await mkdir(staging);
    await writeFile(join(staging, "fixture.exe"), "changed");
  };
  assert.equal(await target.invoke(replace), false);
  assert.equal(await target.qualified(), undefined);
  await assert.rejects(lstat(target.target), { code: "ENOENT" });
});

test("a missed deadline cannot create a compatibility receipt during browser handoff", async t => {
  const { checkout } = await setup(t);
  const target = await checkout("late");
  let checks = 0;
  const budget = () => {
    if (checks === 3) throw Error("deadline");
    return 10_000;
  };
  await assert.rejects(target.invoke(async () => { checks++; }, budget), /deadline/);
  assert.equal(await target.qualified(), undefined);
  await assert.rejects(lstat(target.receipt), { code: "ENOENT" });
});

test("a warm handoff refuses new external links in the private tree", {
  skip: process.platform !== "win32",
}, async t => {
  const { checkout, copies, first } = await setup(t);
  const target = await checkout("linked");
  const source = join(first.target, "fixture.exe");
  let checks = 0;
  await assert.rejects(target.invoke(async () => {
    if (++checks === 3) await fs.link(source, join(copies[0][1], "unexpected.exe"));
  }), /linked file/);
  assert.equal(await target.qualified(), undefined);
  await assert.rejects(lstat(target.target), { code: "ENOENT" });
  assert.equal(await readFile(source, "utf8"), "verified");
  assert.equal((await lstat(source)).nlink, 1);
});

test("cross-volume Windows browser transfer falls back to copying only the verified private files", {
  skip: process.platform !== "win32",
}, async t => {
  const { checkout, copies } = await setup(t);
  const target = await checkout("another-volume");
  let moves = 0;
  const original = fs.rename;
  fs.rename = async (from, to) => {
    if (to !== target.target) return original(from, to);
    moves++;
    assert.equal(from, copies[0][1]);
    throw Object.assign(new Error("volume boundary"), { code: "EXDEV" });
  };
  syncBuiltinESMExports();
  try {
    assert.equal(await target.invoke(), true);
    assert.ok(await target.qualified());
    assert.equal(moves, 1);
    assert.equal(copies.length, 2);
    assert.deepEqual(copies[1], [copies[0][1], target.target]);
  } finally { fs.rename = original; syncBuiltinESMExports(); }
});

test("a swapped browser destination cannot receive the final compatibility receipt", async t => {
  const { checkout } = await setup(t);
  const target = await checkout("swapped");
  const { existsSync } = await import("node:fs");
  let replaced = false;
  const authorize = async () => {
    if (replaced || !existsSync(target.target)) return;
    await fs.rename(target.target, target.target + "-original");
    await mkdir(target.target);
    replaced = true;
  };
  assert.equal(await target.invoke(authorize), false);
  assert.ok(replaced);
  assert.deepEqual(await readdir(target.target), []);
  assert.equal(await target.qualified(), undefined);
  assert.deepEqual(await readdir(target.target + "-original"), ["fixture.exe"]);
});

test("a deadline crossed during cold publication cannot qualify a late checkout", async t => {
  const { checkout } = await setup(t);
  const target = await checkout("slow-publication");
  await writeFile(join(target.path, "node_modules", "playwright-core", "browsers.json"),
    JSON.stringify({ browsers: [{ name: "chromium", revision: "1001" }] }));
  let published = false;
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (basename(to).startsWith("complete-")) published = true;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(target.invoke(undefined, () => {
      if (published) throw Error("deadline at publication");
      return 10_000;
    }), /deadline at publication/);
    assert.ok(published);
    assert.equal(await target.qualified(), undefined);
  } finally { fs.rename = rename; syncBuiltinESMExports(); }
});

test("a deadline crossed while writing a browser receipt cannot leave the failed copy qualified", async t => {
  const { checkout } = await setup(t);
  const target = await checkout("write-deadline");
  const { existsSync } = await import("node:fs");
  const budget = () => {
    if (existsSync(target.receipt)) throw Error("deadline at receipt");
    return 10_000;
  };
  await assert.rejects(target.invoke(undefined, budget), /deadline at receipt/);
  assert.equal(await target.qualified(), undefined);
  assert.equal(await readFile(join(target.target, "fixture.exe"), "utf8"), "verified");
});
