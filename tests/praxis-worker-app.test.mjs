import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const runner = fileURLToPath(new URL("../scripts/praxis-worker-app.mjs", import.meta.url));

// Fail loudly if validation ever reaches either process-launch boundary.
const guard = `
  import childProcess from 'node:child_process';
  import { syncBuiltinESMExports, createRequire } from 'node:module';
  childProcess.spawnSync = () => { throw new Error('ANGULAR_LAUNCH_REACHED'); };
  syncBuiltinESMExports();
  const require = createRequire(${JSON.stringify(runner)});
  require('playwright').chromium.launch = () => { throw new Error('BROWSER_LAUNCH_REACHED'); };
`;
const guardUrl = `data:text/javascript,${encodeURIComponent(guard)}`;

function invoke(action, env = {}) {
  const result = spawnSync(process.execPath, ["--import", guardUrl, runner, action], {
    cwd: root,
    env: { ...process.env, HOST: "127.0.0.1", PORT: "4200", PRAXIS_APPLICATION_URL: "http://127.0.0.1:4200/", PRAXIS_BROWSER_REPORTS: fileURLToPath(new URL("../nonexistent-test-reports/", import.meta.url)), ...env },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  return result.stderr;
}

function run(action, env) {
  const stderr = invoke(action, env);
  assert.doesNotMatch(stderr, /ANGULAR_LAUNCH_REACHED|BROWSER_LAUNCH_REACHED/);
  return stderr;
}

test("launch guards detect both boundaries for valid inputs", () => {
  assert.match(invoke("start"), /ANGULAR_LAUNCH_REACHED/);
  assert.match(invoke("verify"), /BROWSER_LAUNCH_REACHED/);
});

test("preparation declares the existing worker starter and verifier", () => {
  assert.equal(manifest.scripts[manifest.praxisPreparation.application.start], "node scripts/praxis-worker-app.mjs start");
  assert.equal(manifest.scripts[manifest.praxisPreparation.verify], "node scripts/praxis-worker-app.mjs verify");
});

test("starter rejects a non-loopback bind address before starting Angular", () => {
  assert.match(run("start", { HOST: "0.0.0.0" }), /Praxis must supply the owned loopback host/);
});

test("starter rejects an invalid port before starting Angular", () => {
  assert.match(run("start", { PORT: "65536" }), /Praxis must supply the owned port/);
});

test("verifier rejects an external URL before launching a browser", () => {
  assert.match(run("verify", { PRAXIS_APPLICATION_URL: "http://example.com:4200/" }), /Praxis must supply the owned application URL/);
});
