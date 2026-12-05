import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { createServer as http } from "node:http";
import { createRequire } from "node:module";
import { resolve, join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { until, stopProcess } from "../hermes-fixture.mjs";
const [exeArg, revision, expectation, evidenceArg] = process.argv.slice(2);
assert.ok(["red", "green"].includes(expectation));
assert.match(revision, /^[a-f0-9]{40}$/);
assert.equal(process.env.GITHUB_ACTIONS,"true");
const root=resolve(process.env.RUNNER_TEMP,"overview-reconnect-fixture"), exe=resolve(exeArg), evidence=resolve(evidenceArg);
assert.equal(exe, resolve(process.env.RUNNER_TEMP, "praxis-pilot-installed", "praxis-desktop.exe"));
const setup = join(process.env.LOCALAPPDATA, "app.praxis.desktop", "setup"), profile = join(root, "disposable-hermes");
const managerHome = join(setup, "hermes-manager");
const connection = JSON.parse(await readFile(join(setup, "connection.json"), "utf8"));
const pinned = JSON.parse(await readFile(join(setup,"hermes-runtime.json"), "utf8"));
assert.equal(connection.prepared, true);
assert.equal(connection.binary, pinned.binary);
assert.equal(connection.sharedCodexHome, undefined);
const execute = promisify(execFile);
const { chromium } = createRequire(resolve("package.json"))("playwright");
const source = new URL(JSON.parse(await readFile(join(profile, "config.yaml"), "utf8")).model.base_url);
assert.equal(source.hostname, "127.0.0.1");
const provider = http((_, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({object:"list",data:[{id:"fake-model", object:"model"}]}));
}).listen(Number(source.port), "127.0.0.1");
await once(provider, "listening");
const shared = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:PRAXIS_|HERMES_|OPENAI_|ANTHROPIC_|CODEX_|WEBVIEW2_)|^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(name)));
const account = join(root,"fixture-account");
const git = dirname((await execute(join(process.env.SystemRoot,"System32","where.exe"),["git.exe"],{windowsHide:true})).stdout.split(/\r?\n/)[0]);
const env = { ...shared, PATH:[dirname(process.execPath),git,join(process.env.SystemRoot,"System32"),process.env.SystemRoot,join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0")].join(";"), TEMP:root, TMP:root, USERPROFILE:process.env.USERPROFILE, HOME:account, APPDATA:process.env.APPDATA,
  LOCALAPPDATA:process.env.LOCALAPPDATA, HERMES_HOME:profile, HERMES_NO_SYSTEMD:"1", HERMES_DISABLE_LAZY_INSTALLS:"1",
  PRAXIS_CONFIG_FILE:join(root,"settings.json"), PRAXIS_HERMES_BIN:connection.binary, CODEX_HOME:join(root,"disposable-codex"),
  CLAUDE_CONFIG_DIR:join(root,"disposable-claude"), PYTHONDONTWRITEBYTECODE:"1" };
const gatewayEnv = { ...env, HERMES_HOME:managerHome, HERMES_KANBAN_HOME:managerHome, PRAXIS_MANAGED_HOME:setup,
  API_SERVER_ENABLED:"true", API_SERVER_HOST:"127.0.0.1", API_SERVER_PORT:String(connection.manager.port),
  API_SERVER_KEY:connection.manager.defaultGateway, AXIOM_HERMES_NODE:process.execPath };
let child, browser, page, restoredGateway;
const digest = value => createHash("sha256").update(value).digest("hex");
const timeline = [], navigations = [];
let allowNavigationRecording = false;
function selectedWorkspace() {
  const db=new DatabaseSync(join(setup,"operations.sqlite"),{readOnly:true,timeout:500});
  try { return db.prepare("SELECT workspace_id FROM workspace_selection WHERE singleton=1").get().workspace_id; }
  finally { db.close(); }
}
function ordinaryGatewayStop() {
  return execute(connection.binary,["-p","default","gateway","stop"],{env:gatewayEnv,windowsHide:true,timeout:15000});
}
function portOpen(port) {
  return new Promise(resolve => {
    const socket=connect(port,"127.0.0.1");
    const result = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(300).once("connect",()=>result(true)).once("error",()=>result(false)).once("timeout",()=>result(false));
  });
}
async function snapshot(label) {
  const state = await page.evaluate(async () => {
    const status = await window.__TAURI_INTERNALS__.invoke("host_status").catch(() => undefined);
    const heading = document.querySelector("main h1")?.textContent?.trim();
    const main = document.querySelector("main");
    const panes = [...document.querySelectorAll("[data-session-id]")].filter(element => element.getClientRects().length);
    const action = [...document.querySelectorAll("[data-session-id] button,[data-page-step]")].filter(element =>
      element.getClientRects().length && !element.disabled && element.getAttribute("aria-disabled") !== "true" && !element.closest("[inert]"));
    const statuses = [...document.querySelectorAll("main [role=status]")].filter(element=>element.getClientRects().length)
      .map(element=>element.textContent.trim()).filter(value=>/reconnect|unavailable|overview locked|disconnected|temporar/i.test(value)).slice(0,4);
    return {heading, route:main?.dataset.view, url:location.href, gatewayState:status?.managerConnection,
      deviceOperator:status?.deviceOperator, panes:panes.map(element=>element.dataset.sessionId), actionableSessionControls:action.length,
      commandArea:Boolean(document.querySelector("praxis-command-bar")), statuses};
  });
  const sample = { at:new Date().toISOString(), label, workspace:selectedWorkspace(), ...state };
  timeline.push(sample);
  console.log(JSON.stringify(sample));
  return sample;
}
async function startWindow() {
  const port=49375;
  child=spawn(exe,[],{cwd:dirname(exe),windowsHide:true,stdio:"ignore",env:{...env,
    WEBVIEW2_USER_DATA_FOLDER:join(root,"disposable-webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`}});
  const origin=`http://127.0.0.1:${port}`;
  child.on("exit", code=>console.log(JSON.stringify({scopedAppPid:child.pid,exited:code})));
  console.log(JSON.stringify({scopedAppPid:child.pid,cdp:port}));
  const version=await until(()=>fetch(`${origin}/json/version`).then(response=>response.json()).catch(()=>null),"Scoped native WebView2 failed to expose fixture control",45000);
  browser=await chromium.connectOverCDP(origin);
  page=await until(()=>browser.contexts().flatMap(context=>context.pages()).find(item=>item.url().startsWith("http://tauri.localhost")),"Scoped app renderer missing",45000);
  page.on("framenavigated",frame=>{if(allowNavigationRecording && frame===page.mainFrame()) navigations.push(frame.url());});
  page.setDefaultTimeout(20000);
  return version.Browser;
}
async function waitManager(expected) {
  await until(async ()=>await page.evaluate(async name=>{
    const status=await window.__TAURI_INTERNALS__.invoke("host_status").catch(()=>undefined);
    return status?.managerConnection===name && status.deviceOperator===true;
  },expected),`Expected native Manager status ${expected}`,30000);
}
let engine;
try {
  await mkdir(evidence,{recursive:true});
  engine=await startWindow();
  await waitManager("connected");
  const menu=page.getByRole("button",{name:"Menu",exact:true});
  await menu.click();
  await page.getByRole("link",{name:"Overview",exact:true}).click();
  const worker=page.locator("[data-session-id]").first();
  await worker.waitFor();
  await worker.getByRole("button",{name:/Expand/}).click();
  const before=await snapshot("connected");
  assert.equal(before.heading,"Overview");
  assert.ok(before.actionableSessionControls>0);
  assert.equal(await portOpen(connection.manager.port),true);
  await page.screenshot({path:join(evidence,"01-connected.png")});
  allowNavigationRecording=true;
  await ordinaryGatewayStop();
  await until(async()=>!await portOpen(connection.manager.port),"Scoped gateway still listening");
  await waitManager("unavailable");
  await pause(4500);
  const offline=await snapshot("gateway stopped");
  await page.screenshot({path:join(evidence,"02-outage.png")});
  assert.equal(offline.workspace,before.workspace);
  assert.equal(offline.gatewayState,"unavailable");
  assert.deepEqual(offline.panes,[]);
  assert.equal(offline.actionableSessionControls,0);
  assert.equal(offline.commandArea,false);
  if(expectation==="green") {
    assert.equal(offline.heading,"Overview");
    assert.equal(offline.route,"overview");
    assert.match(offline.statuses.join(" "),/Reconnecting to the Hermes Manager/i);
  }
  else assert.equal(offline.heading,"Setup");
  restoredGateway=spawn(connection.binary,["-p","default","gateway","run"],{env:gatewayEnv,windowsHide:true,stdio:"ignore"});
  await waitManager("connected");
  if(expectation==="green") await worker.waitFor();
  else await pause(7000);
  const recovered=await snapshot("gateway restored with no app interaction");
  await page.screenshot({path:join(evidence,"03-gateway-restored.png")});
  assert.equal(recovered.workspace,before.workspace);
  assert.equal(recovered.gatewayState,"connected");
  if(expectation==="green") {
    assert.equal(recovered.heading,"Overview");
    assert.equal(recovered.url,before.url);
    assert.deepEqual(recovered.panes,before.panes);
    await page.getByRole("button",{name:"Lock overview",exact:true}).click();
    await pause(7000);
    const locked=await snapshot("explicit overview lock");
    assert.equal(locked.heading,"Overview");
    assert.deepEqual(locked.panes,[]);
    assert.equal(locked.actionableSessionControls,0);
    assert.match(locked.statuses.join(" "),/Overview locked/i);
    await page.screenshot({path:join(evidence,"04-explicit-lock.png")});
    await ordinaryGatewayStop();
    await until(async()=>!await portOpen(connection.manager.port),"Locked fixture gateway still listening");
    await waitManager("unavailable");
    await pause(4500);
    const lockedOffline=await snapshot("explicitly locked during another outage");
    assert.deepEqual(lockedOffline.panes,[]);
    assert.equal(lockedOffline.actionableSessionControls,0);
    restoredGateway=spawn(connection.binary,["-p","default","gateway","run"],{env:gatewayEnv,windowsHide:true,stdio:"ignore"});
    await waitManager("connected");
    await pause(7000);
    const lockedRecovered=await snapshot("explicit lock survives automatic reconnect");
    assert.equal(lockedRecovered.heading,"Overview");
    assert.deepEqual(lockedRecovered.panes,[]);
    assert.equal(lockedRecovered.actionableSessionControls,0);
    assert.match(lockedRecovered.statuses.join(" "),/Overview locked/i);
    await page.screenshot({path:join(evidence,"05-lock-after-reconnect.png")});
  } else {
    assert.equal(recovered.heading,"Setup");
    assert.deepEqual(recovered.panes,[]);
  }
  assert.deepEqual(navigations,[]);
  await writeFile(join(evidence,"native-overview-recovery.json"),JSON.stringify({revision,expectation,engine,
    executableSha256:digest(await readFile(exe)), originalWorkerPane:before.panes[0], timeline, navigations,
    ownManagerGatewayStoppedAndRestarted:true, noAppClicksBetweenOutageAndRecovery:true, sameWorkspace:true},null,2));
} catch(error) {
  await page?.screenshot({path:join(evidence,"diagnostic.png")}).catch(()=>{});
  await writeFile(join(evidence,"native-overview-partial.json"),JSON.stringify({revision,expectation,engine,timeline,navigations},null,2)).catch(()=>{});
  throw error;
} finally {
  await page?.getByRole("button",{name:"Close window",exact:true}).click({timeout:3000}).catch(()=>{});
  if(child && child.exitCode===null && child.signalCode===null) await Promise.race([once(child,"exit"),pause(3500)]);
  await browser?.close().catch(()=>{});
  await stopProcess(child).catch(()=>{});
  await ordinaryGatewayStop().catch(()=>{});
  await stopProcess(restoredGateway).catch(()=>{});
  provider.closeAllConnections();
  await new Promise(resolve=>provider.close(resolve));
}
