import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { cpSync, existsSync, lstatSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const stage = realpathSync(process.env.PAX7_PACKAGE_STAGE);
const expectedRoot = realpathSync(fileURLToPath(new URL("native/", import.meta.url)));
assert.equal(dirname(stage), expectedRoot);
assert.match(basename(stage), /^[0-9a-f]{10}$/u);
assert.equal(basename(process.argv[1]), "package-native.mjs");
const stagedHost = join(stage, "host");
assert(!existsSync(stagedHost), "The exact packaged host has already been captured");

const execFileSync = childProcess.execFileSync;
childProcess.execFileSync = function captureWindowsResources(file, args, options) {
  if (args?.[0] && basename(args[0]) === "tauri.js" && args[1] === "build" && args[args.indexOf("--bundles") + 1] === "nsis") {
    const config = JSON.parse(args[args.indexOf("--config") + 1]);
    const sources = Object.entries(config.bundle.resources);
    assert.equal(sources.length, 1);
    const [[source, destination]] = sources;
    const temp = realpathSync(tmpdir());
    const host = realpathSync(source);
    assert.equal(host, resolve(source));
    assert.equal(destination, "host");
    assert.equal(basename(host), "host");
    assert.match(relative(temp, dirname(host)), /^praxis-desktop-package-[a-zA-Z0-9]+$/u);
    assert(lstatSync(host).isDirectory());
    cpSync(host, stagedHost, { recursive: true, force: false, errorOnExist: true });
  }
  return execFileSync(file, args, options);
};
syncBuiltinESMExports();
