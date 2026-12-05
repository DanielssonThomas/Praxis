import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { providerFixture, stopProcess, until } from "../hermes-fixture.mjs";

assert.equal(process.platform,"win32");
assert.equal(process.env.GITHUB_ACTIONS,"true");
const [binaryArg, revision, expectation, evidenceArg] = process.argv.slice(2);
assert.ok(["red","green"].includes(expectation));
assert.match(revision,/^[a-f0-9]{40}$/);
const root=resolve(process.env.RUNNER_TEMP,"overview-uia-fixture");
const binary=resolve(binaryArg), evidence=resolve(evidenceArg);
assert.equal(binary,resolve(process.env.RUNNER_TEMP,"praxis-pilot-installed","praxis-desktop.exe"));
const setup=resolve(process.env.LOCALAPPDATA,"app.praxis.desktop","setup");
const host=join(dirname(binary),"host"), settingsPath=join(root,"settings.json"), hermesHome=join(root,"hermes");
const readJson=async file=>JSON.parse(await readFile(file,"utf8"));
const fromPackage=name=>import(pathToFileURL(join(host,"node_modules","@praxis",name,"dist","index.js")));
const { defaultSettings }=await fromPackage("settings");
const { OperationalStore }=await fromPackage("state");
const { HermesRuntime }=await fromPackage("hermes-runtime");
const { mcpAuthoritySchema }=await fromPackage("mcp");
const execute=promisify(execFile);
const provider=await providerFixture(()=>({message:{role:"assistant",content:"Disposable Overview recovery fixture result"}}));
const inherited=Object.fromEntries(Object.entries(process.env).filter(([name])=>
  !/^(?:PRAXIS_|HERMES_|OPENAI_|ANTHROPIC_|CODEX_|WEBVIEW2_)/i.test(name)));
const env={...inherited,PRAXIS_CONFIG_FILE:settingsPath,HERMES_HOME:hermesHome,HOME:root,
  CODEX_HOME:join(root,"codex"),CLAUDE_CONFIG_DIR:join(root,"claude"),HERMES_NO_SYSTEMD:"1",
  HERMES_DISABLE_LAZY_INSTALLS:"1",WEBVIEW2_USER_DATA_FOLDER:join(root,"webview")};
const workspace={id:"workspace_public_overview",name:"Disposable Overview workspace",root:join(root,"workspace"),kind:"personal",mode:"new"};
const task={schemaVersion:1,id:"task_public_overview",title:"Disposable Overview assignment"};
const session={schemaVersion:1,id:"session_public_overview",taskId:task.id};
const managerHome=join(setup,"hermes-manager");
let app,gateway,state,runtime,gatewayEnv;
const timeline=[];

async function runSetup() {
  const command=spawn(join(host,"bin","node.exe"),[join(host,"setup","desktop-setup.mjs"),"apply","--approved"],{
    cwd:host,env:{...env,PRAXIS_MANAGED_HOME:setup},windowsHide:true,stdio:["pipe","pipe","ignore"]});
  const stdout=[];
  command.stdout.on("data",data=>stdout.push(data));
  command.stdin.end(JSON.stringify({provider:{kind:"existingHermes",managerModel:"fake-model",workerModel:"fake-model"},agentImport:null}));
  const timeout=setTimeout(()=>command.kill(),720000);
  try {
    const [exit]=await once(command,"close");
    assert.equal(exit,0,"packaged Setup command failed");
    const result=JSON.parse(Buffer.concat(stdout));
    assert.equal(result.problem,null,result.problem??"packaged Setup reported no problem");
    assert.equal(result.managerModelReady,true);
  } finally {clearTimeout(timeout);}
}
function startGateway() {
  gateway=spawn(state.binary,["-p","default","gateway","run"],{env:gatewayEnv,windowsHide:true,stdio:"ignore"});
}
async function stopGateway() {
  if(!state || !gatewayEnv)return;
  await execute(state.binary,["-p","default","gateway","stop"],{env:gatewayEnv,windowsHide:true,timeout:18000});
}
async function gatewayAvailable() {
  try {return (await runtime.capabilities(AbortSignal.timeout(1400))).submission.available;}
  catch {return false;}
}
async function observe(operation, screenshot) {
  const args=["-NoProfile","-ExecutionPolicy","Bypass","-File",resolve("tests/runtime/pax71/uia.ps1"),
    "-AppPid",String(app.pid),"-ExpectedBinary",binary,"-Operation",operation];
  if(screenshot)args.push("-Screenshot",join(evidence,screenshot));
  const {stdout}=await execute(join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe"),args,{windowsHide:true,timeout:25000});
  return operation==="close"?null:JSON.parse(stdout);
}
async function sample(label,screenshot) {
  const result=await observe("sample",screenshot);
  const store=new OperationalStore(join(setup,"operations.sqlite"));
  try {assert.equal(store.workspaces.snapshot().selected.id,workspace.id);}
  finally {store.close();}
  const entry={label,at:new Date().toISOString(),workspace:workspace.id,managerReachable:await gatewayAvailable(),...result};
  timeline.push(entry);
  console.log(JSON.stringify(entry));
  return entry;
}
try {
  await mkdir(evidence,{recursive:true});
  await mkdir(hermesHome,{recursive:true});
  await mkdir(workspace.root,{recursive:true});
  workspace.root=await realpath(workspace.root);
  await Promise.all(["worktrees","cache","knowledge","state","artifacts"].map(name=>
    mkdir(join(workspace.root,"praxis",name),{recursive:true})));
  await assert.rejects(readFile(join(setup,"connection.json")),{code:"ENOENT"});
  const settings=defaultSettings();
  await writeFile(settingsPath,JSON.stringify({...settings,policy:{...settings.policy,axiomEnabled:false}}));
  await writeFile(join(hermesHome,"config.yaml"),JSON.stringify({model:{provider:"custom",default:"fake-model",base_url:provider.origin,api_key:"${FIXTURE_KEY}"}}));
  await writeFile(join(hermesHome,".env"),"FIXTURE_KEY="+randomBytes(32).toString("base64url")+"\n");
  await runSetup();
  console.log("Bundled Setup prepared both disposable role profiles.");
  state=await readJson(join(setup,"connection.json"));
  assert.equal(state.prepared,true);
  assert.equal(state.portableHermes,true);
  assert.match(relative(setup,state.binary),/^hermes-runtime-[^\\]+\\/i);
  assert.equal(state.sharedCodexHome,undefined);
  gatewayEnv={...env,PRAXIS_MANAGED_HOME:setup,HERMES_HOME:managerHome,HERMES_KANBAN_HOME:managerHome,
    API_SERVER_ENABLED:"true",API_SERVER_HOST:"127.0.0.1",API_SERVER_PORT:String(state.manager.port),
    API_SERVER_KEY:state.manager.defaultGateway,AXIOM_HERMES_NODE:process.execPath};
  runtime=new HermesRuntime({origin:`http://127.0.0.1:${state.manager.port}/p/${state.managerProfile}`,apiKey:state.manager.gateway});
  if(!await gatewayAvailable())startGateway();
  await until(gatewayAvailable,"Packaged Hermes Manager gateway did not become available",45000);
  const assignment=await runtime.createAssignment(session,"Return the disposable one-line Overview result.");
  await until(async()=> (await runtime.inspectAssignment(assignment)).status==="completed","Native disposable assignment did not settle",60000);
  console.log("The native Manager gateway completed the disposable assignment.");
  const store=new OperationalStore(join(setup,"operations.sqlite"));
  try {
    const {id,...registration}=workspace;
    store.workspaces.register(store.workspaces.beginPreparation(registration),{...registration,id,schemaVersion:1,
      onboarding:{discovery:"waiting",managerInit:"skipped"}});
    store.workspaces.chooseDiscovery(workspace.id,"defer");
    assert.equal(store.workspaces.enrollmentPending(),false);
    store.recordTask(task);
    store.recordSession(session);
  } finally {store.close();}
  const authorityPath=join(setup,"authority.json"), authority=await readJson(authorityPath);
  const grant=authority.grants.find(item=>item.principalId==="principal_praxis_manager");
  assert.ok(grant);
  grant.taskIds.push(task.id);
  grant.sessions.push({sessionId:session.id,canReport:false,assignment});
  await writeFile(authorityPath,JSON.stringify(mcpAuthoritySchema.parse(authority)));

  app=spawn(binary,[],{cwd:dirname(binary),env,windowsHide:true,stdio:"ignore"});
  await until(async()=>observe("sample").then(result=>result.command).catch(()=>false),"The signed app did not open the disposable workspace",60000);
  await observe("open");
  await until(async()=> (await observe("sample")).pane,"A live installed Overview did not show the native assignment",35000);
  await pause(4500);
  const before=await sample("connected", "01-connected.png");
  assert.ok(before.overview&&before.pane&&before.expand&&before.managerReachable);
  await stopGateway();
  await until(async()=>!await gatewayAvailable(),"Fixture-only Manager kept answering");
  await pause(4500);
  const offline=await sample("gateway stopped","02-outage.png");
  assert.ok(!offline.managerReachable && !offline.pane && !offline.expand && !offline.command && !offline.lock);
  if(expectation==="green") assert.ok(offline.overview && offline.reconnecting && offline.health && !offline.setup);
  else assert.ok(offline.setup && !offline.reconnecting);
  startGateway();
  await until(gatewayAvailable,"The same Manager did not return after restart",45000);
  if(expectation==="green") await until(async()=>(await observe("sample")).pane,"Installed Overview did not restore automatically",35000);
  else await pause(7000);
  const recovered=await sample("gateway restored with no app interaction","03-recovered.png");
  assert.equal(recovered.managerReachable,true);
  if(expectation==="green") {
    assert.ok(recovered.overview && recovered.pane && recovered.expand && !recovered.setup);
    await observe("lock");
    await pause(4500);
    const locked=await sample("explicit Overview lock","04-explicit-lock.png");
    assert.ok(locked.overview && locked.explicitlyLocked && !locked.pane && !locked.expand);
  } else assert.ok(recovered.setup&&!recovered.pane&&!recovered.expand);
  await writeFile(join(evidence,"published-native-overview.json"),JSON.stringify({revision,expectation,
    installedExecutableSha256:createHash("sha256").update(await readFile(binary)).digest("hex"),
    workspace:workspace.id,session:session.id,nativeRun:assignment.runId,actualUi:"Windows UI Automation",
    sameWorkspace:true,sameRenderedSession:expectation==="green",noInteractionBetweenOutageAndRecovery:true,timeline},null,2));
} catch(error) {
  if(app && app.exitCode===null) await observe("sample","diagnostic.png").catch(()=>{});
  await writeFile(join(evidence,"partial-overview.json"),JSON.stringify({revision,expectation,timeline},null,2)).catch(()=>{});
  throw error;
} finally {
  if(app && app.exitCode===null) {
    await observe("close").catch(()=>{});
    await Promise.race([once(app,"exit"),pause(3500)]);
  }
  await stopProcess(app).catch(()=>{});
  await stopGateway().catch(()=>{});
  await stopProcess(gateway).catch(()=>{});
  await provider.close();
}
