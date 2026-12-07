import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const dest = "tests/runtime/generated-installed-ui";
mkdirSync(dest, { recursive: true });
const header = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport {open as nativeOpen} from "../installed-ui-open.mjs";\n';
const app = "apps/desktop/src/app/";
const read = file => readFileSync(app + file, "utf8");
const fixture = source => source.replaceAll("window.__TAURI_INTERNALS__", "window.fixtureIPC").replaceAll("window.isTauri = true;", "");
const cases = [];
function save(name, src) {
  const path = join(dest, name + ".test.mjs");
  writeFileSync(path, header + fixture(src));
  cases.push(path);
}
const shell = read("shell/workspace-access.browser.mjs");
const helpers = shell.slice(shell.indexOf("const viewport"), shell.indexOf('test("the presented worker question'));
const cold = shell.slice(shell.indexOf('test("root launch waits'), shell.indexOf('test("pending enrollment replaces'));
save("routing", "const open = nativeOpen;\n" + helpers + cold + shell.slice(shell.indexOf('test("a host timeout preserves')));
const history = read("features/activity/activity-panel.browser.mjs");
save("activity", "const open = nativeOpen;\n" + history.slice(history.indexOf("const requestId"), history.indexOf('test("Activity identifies')) + history.slice(history.indexOf('test("operation history reports a failed read')));
const kanban = read("features/kanban/kanban-template.browser.mjs");
save("kanban", "const open = nativeOpen;\n" + kanban.slice(kanban.indexOf("function installFixture"), kanban.indexOf('test("the original Kanban')) + kanban.slice(kanban.indexOf('test("failed automatic preview cleanup')));
const manager = read("features/manager/manager-template.browser.mjs");
const managerFixture = read("features/manager/manager-browser-fixture.mjs");
save("manager", managerFixture.replace("export function installManagerFixture", "function installManagerFixture") + '\nconst wide = {width:1120,height:760};\nconst open = (t, viewport, observation, options) => nativeOpen(t,viewport,observation,"#/manager",{initialize:installManagerFixture,initializeArg:options});\n' + manager.slice(manager.indexOf('test("an unavailable Manager briefing')));
execFileSync(process.execPath, ["--test", "--test-name-pattern=root launch waits", cases[0]], { stdio: "inherit" });
execFileSync(process.execPath, ["--test", "--test-concurrency=1", ...cases], { stdio: "inherit" });

