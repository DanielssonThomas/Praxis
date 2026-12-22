import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { kanbanRoutesFromEnv } from '@praxis/kanban/http';
import { HermesKanban, TicketIntake } from '@praxis/kanban';
import { hermesEnvironment } from '@praxis/hermes-runtime';
import { OperationalStore } from '@praxis/state';
import { investigationContext } from '@praxis/contracts';

const temp = () => mkdtempSync(join(tmpdir(), 'intake-'));
test('batched ownership forecasts match individual forecasts across receipt and worktree owners', t => {
  const dir = temp();
  const path = join(dir, 'state.db');
  const store = new OperationalStore(path);
  const intake = store.ticketIntake;
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); store.close(); rmSync(dir, {recursive:true, force:true}); });
  // These rows exercise ownership only; forecasting must not need to parse intake payloads.
  db.exec('PRAGMA foreign_keys=OFF');
  const receipt = db.prepare('INSERT INTO ticket_intakes(id,workspace,board,payload,native_id,confirmed) VALUES(?,?,?,?,?,?)');
  const addReceipt = (id, workspace, card, confirmed = 1, board = 'intake') =>
    receipt.run(id, workspace, board, 'not an intake payload', card, confirmed);
  addReceipt('r1', 'workspace_selected', 'selected');
  addReceipt('r2', 'workspace_selected', 'unconfirmed', 0);
  addReceipt('r3', 'workspace_other', 'other');
  addReceipt('r4', 'workspace_selected', 'mixed');
  addReceipt('r5', 'workspace_other', 'mixed');
  addReceipt('r6', 'workspace_selected', 'wrong-board', 1, 'another-intake');

  const cards = ['selected', 'unbound', 'unconfirmed', 'other', 'mixed', 'wrong-board'];
  const check = (ids, selected, expected) => {
    const individual = new Map(ids.map(id => [id, intake.forecastScope('intake', 'worktrees', id, selected)]));
    assert.deepEqual(individual, new Map(expected));
    const batch = intake.forecastScopes('intake', 'worktrees', ids, selected);
    assert.ok(batch instanceof Map);
    assert.deepEqual(batch, individual);
  };
  const initial = [['selected', 'selected'], ['unbound', 'unbound'], ['unconfirmed', 'outside'],
    ['other', 'outside'], ['mixed', 'outside'], ['wrong-board', 'unbound']];
  check(cards, 'workspace_selected', initial);
  check(cards, undefined, initial.map(([id, status]) => [id, status === 'selected' ? 'outside' : status]));
  check([], 'workspace_selected', []);
  check(['selected', 'selected', 'unbound'], 'workspace_selected', [['selected', 'selected'], ['unbound', 'unbound']]);

  // Managed worktree storage may be initialized lazily, or add another owner to a receipt.
  db.exec(`CREATE TABLE IF NOT EXISTS worker_worktree (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, path TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL) STRICT`);
  const worktree = db.prepare('INSERT INTO worker_worktree(id,request_id,task_id,session_id,path,payload) VALUES(?,?,?,?,?,?)');
  const addWorktree = (id, card, workspace, board = 'worktrees') => worktree.run(id, id, card, id, id,
    JSON.stringify({board, native:{taskId:card}, source:{workspaceId:workspace}}));
  addWorktree('w1', 'managed', 'workspace_selected');
  addWorktree('w2', 'selected', 'workspace_other');
  addWorktree('w3', 'wrong-board', 'workspace_selected', 'another-worktree');
  check([...cards, 'managed'], 'workspace_selected', [['selected', 'outside'], ...initial.slice(1), ['managed', 'selected']]);
  check([...cards, 'managed'], undefined, [['selected', 'outside'], ...initial.slice(1), ['managed', 'outside']]);
});

test('guided intake retains one original receipt after a lost response and restart', async t => {
  const dir = temp();
  const path = join(dir, 'state.db');
  let store = new OperationalStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const workspaceId = 'workspace_first_ticket';
  const workspace = { name: 'First project', root: dir, kind: 'personal', mode: 'existing' };
  store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, id: workspaceId,
    schemaVersion: 1, onboarding: { discovery: 'ready', managerInit: 'skipped' } });
  const request = { workspaceId, requestId: 'original-guide-click', title: 'First ticket',
    requirements: 'Keep one original held ticket.', firstRun: true };
  const card = { nativeId: 't_aabbcc11', task: { id: 'task_first' }, status: 'blocked', assignee: null, started: false, contentMatches: true };
  let nativeReceipt;
  const createHeld = t.mock.fn(async key => { nativeReceipt = key; throw new Error('Response interrupted'); });
  const native = { intakeBoard: 'fixture', createHeld, readIntake: key => key === nativeReceipt ? card : undefined };
  const pending = await new TicketIntake(store.ticketIntake, native).submit(request);
  assert.equal(pending.status, 'pending');
  store.close();
  store = new OperationalStore(path);

  const reopened = new TicketIntake(store.ticketIntake, native);
  await assert.rejects(reopened.submit({ ...request, requestId: 'new-guide-click' }), { code: 'unauthorized' });
  await assert.rejects(reopened.submit({ ...request, title: 'Changed draft' }), { code: 'unauthorized' });
  assert.deepEqual(await reopened.resumeFirstTicket(workspaceId), { status: 'saved', receiptId: pending.receiptId,
    openTicket: { board: 'fixture', nativeId: card.nativeId, taskId: card.task.id } });
  assert.equal(createHeld.mock.callCount(), 1);
  assert.equal(await reopened.firstTicket('workspace_elsewhere'), undefined);
  assert.equal(await new TicketIntake(store.ticketIntake, { ...native, intakeBoard: 'other' }).firstTicket(workspaceId), undefined);
});

test('pending identity recovers the original held card without reconstructing the draft', async t => {
  const dir = temp();
  const store = new OperationalStore(join(dir, 'state.db'));
  t.after(() => { store.close(); rmSync(dir, {recursive:true,force:true}); });
  const workspaceId = 'workspace_recovery';
  const selected = {name:'Before',root:dir,kind:'personal',mode:'existing'};
  store.workspaces.register(store.workspaces.beginPreparation(selected), { ...selected,id:workspaceId,schemaVersion:1,
    onboarding:{discovery:'ready',managerInit:'skipped'} });
  const request = {workspaceId,requestId:'88d9927a-18b5-485a-ae06-25b8c5577ef4',title:'Original',requirements:'Observed workspace: Before'};
  const digest = createHash('sha256').update(JSON.stringify([workspaceId,request.requestId,request.title,request.requirements])).digest('hex');
  const card = {nativeId:'t_aabbcc11',task:{id:'task_manual'},status:'blocked',assignee:null,started:false};
  const createHeld = t.mock.fn(async () => card.nativeId);
  const service = new TicketIntake(store.ticketIntake,{ intakeBoard:'fixture', createHeld, readIntake:() => card });
  const original = await service.submit(request);
  assert.deepEqual(await service.recover({workspaceId,requestId:request.requestId,digest}), original);
  await assert.rejects(service.recover({workspaceId,requestId:request.requestId,digest:'0'.repeat(64)}));
  await assert.rejects(service.recover({workspaceId:'workspace_other',requestId:request.requestId,digest}));
  await assert.rejects(service.recover({workspaceId,requestId:'88d9927a-18b5-485a-ae06-25b8c5577ef5',digest}));
  await assert.rejects(new TicketIntake(store.ticketIntake,{intakeBoard:'different-board',createHeld,readIntake:() => card})
    .recover({workspaceId,requestId:request.requestId,digest}));
  assert.equal(createHeld.mock.callCount(),1);
});
test('disposable Hermes board retains one held card during recovery', {skip:!process.env.PRAXIS_HERMES_BIN, timeout:90000}, async t => {
  const dir = temp();
  const executable = process.env.PRAXIS_HERMES_BIN;
  const runtimeHome = process.env.PRAXIS_HERMES_RUNTIME_HOME;
  assert.ok(runtimeHome);
  const env = {...hermesEnvironment(runtimeHome),HERMES_KANBAN_HOME:dir};
  execFileSync(executable,['-p','default','kanban','--board','default','init'],{env,stdio:'pipe'});
  let store = new OperationalStore(join(dir,'state.db'));
  t.after(() => { store.close(); rmSync(dir,{recursive:true,force:true}); });
  const workspaceId = 'workspace_native';
  const selected = {name:'Before',root:dir,kind:'personal',mode:'existing'};
  store.workspaces.register(store.workspaces.beginPreparation(selected), {...selected,id:workspaceId,schemaVersion:1,
    onboarding:{discovery:'ready',managerInit:'skipped'}});
  const request = {workspaceId,requestId:'88d9927a-18b5-485a-ae06-25b8c5577ef4',title:'Disposable held recovery',requirements:'Observed workspace: Before'};
  const digest = createHash('sha256').update(JSON.stringify([workspaceId,request.requestId,request.title,request.requirements])).digest('hex');
  const native = new HermesKanban({home:dir,executable,runtimeHome});
  const first = await new TicketIntake(store.ticketIntake,native).submit(request);
  assert.equal(first.status,'saved');
  store.close(); store = new OperationalStore(join(dir,'state.db'));
  const recovered = await new TicketIntake(store.ticketIntake,native).recover({workspaceId,requestId:request.requestId,digest});
  assert.deepEqual(recovered,first);
  const db = new DatabaseSync(join(dir,'kanban.db'),{readOnly:true});
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,1);
    assert.equal(db.prepare('SELECT count(*) n FROM task_runs').get().n,0);
    assert.equal(db.prepare('SELECT status FROM tasks').get().status,'blocked');
  } finally { db.close(); }
});

async function intakeHost(t) {
  const dir = temp();
  const token = 'fixture-token-'.repeat(4);

  const env = { ...process.env, PRAXIS_KANBAN_HERMES_HOME: dir, PRAXIS_KANBAN_DATABASE: join(dir, 'state.db'),
    PRAXIS_OPERATOR_TOKEN_DIGEST: createHash('sha256').update(token).digest('hex') };
  delete env.PRAXIS_MCP_CONFIG_FILE;
  const original = process.env;
  let routes;
  try { process.env = env; routes = await kanbanRoutesFromEnv(); } finally { process.env = original; }
  const server = createServer(async (req, res) => { if (!await routes.serve(req,res)) res.writeHead(404).end(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); routes.close(); rmSync(dir,{recursive:true,force:true}); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { dir, origin, token };
}

test('operator recovery accepts the exact intake identifier and never resubmits a held card', async t => {
  const { dir, origin, token } = await intakeHost(t);
  const post = (body, route = 'intake-recovery') => fetch(origin + '/api/kanban/' + route, {
    method: 'POST', headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const workspaceId = 'workspace_' + 'w'.repeat(128);
  const store = new OperationalStore(join(dir, 'state.db'));
  try {
    const selected = { name: 'Selected', root: dir, kind: 'personal', mode: 'existing' };
    store.workspaces.register(store.workspaces.beginPreparation(selected), { ...selected, id: workspaceId,
      schemaVersion: 1, onboarding: { discovery: 'ready', managerInit: 'skipped' } });
  } finally { store.close(); }
  const cards = new Map();
  const create = t.mock.method(HermesKanban.prototype, 'createHeld', async (key, title) => {
    const nativeId = 't_' + cards.size.toString(16).padStart(8, '0');
    cards.set(key, { nativeId, status: 'blocked', assignee: null, started: false, task: { id: 'task_' + cards.size, title } });
    return nativeId;
  });
  t.mock.method(HermesKanban.prototype, 'readIntake', key => cards.get(key));
  const ids = ['release-check.1', 'A', 'a_' + 'b'.repeat(126), '88d9927a-18b5-485a-ae06-25b8c5577ef4'];
  for (const requestId of ids) {
    const title = 'Held card', requirements = 'Keep held';
    const response = await post({ workspaceId, requestId, title, requirements }, 'intake');
    assert.equal(response.status, 200);
    const saved = await response.json();
    assert.equal(saved.status, 'saved');
    const digest = createHash('sha256').update(JSON.stringify([workspaceId, requestId, title, requirements])).digest('hex');
    const identity = { action: 'recover', workspaceId, requestId, digest };
    const recovered = await post(identity);
    assert.equal(recovered.status, 200, requestId);
    assert.deepEqual(await recovered.json(), saved);
    for (const change of [{ workspaceId: 'workspace_other' }, { requestId: 'other' }, { digest: '0'.repeat(64) }]) {
      assert.equal((await post({ ...identity, ...change })).status, 403);
    }
    assert.equal((await post({ ...identity, workspaceId: workspaceId + 'x' })).status, 400);
    assert.equal((await post({ ...identity, dispatch: true })).status, 400);
  }
  for (const requestId of ['', '_start', 'bad id', 'a/b', 'a'.repeat(129)]) {
    assert.equal((await post({ action: 'recover', workspaceId, requestId, digest: '0'.repeat(64) })).status, 400);
  }
  assert.equal(cards.size, ids.length);
  assert.equal(create.mock.callCount(), ids.length);
});

test('operator intake rejects dispatch instructions rather than passing the request through', async (t) => {
  const { origin, token } = await intakeHost(t);
  const post = credential => fetch(origin + '/api/kanban/intake', { method:'POST', headers: { origin, authorization:`Bearer ${credential}`, 'content-type':'application/json' },
    body:JSON.stringify({ workspaceId:'workspace_local', requestId:'click1', title:'Example', requirements:'Keep held', dispatch:true }) });
  assert.equal((await post(token)).status,400);
  assert.equal((await post('invalid')).status,401);
  const recovery = (credential, body) => fetch(origin + '/api/kanban/intake-recovery', {method:'POST',
    headers:{origin,authorization:`Bearer ${credential}`,'content-type':'application/json'},body:JSON.stringify(body)});
  const identity = {action:'recover',workspaceId:'workspace_local',requestId:'88d9927a-18b5-485a-ae06-25b8c5577ef4',digest:'0'.repeat(64)};
  assert.equal((await recovery('invalid',identity)).status,401);
  assert.equal((await recovery(token,{...identity,dispatch:true})).status,400);
  assert.equal((await recovery(token,identity)).status,403);
});

for (const lost of [false, true]) test(`held create, concurrent import and restart (lost response: ${lost})`, async t => {
  const dir = temp();
  const previous = process.cwd();
  process.chdir(dir);
  const path = join(dir, 'local.db');
  let store = new OperationalStore(path);
  const other = new OperationalStore(path);
  const db = new DatabaseSync(join(dir, 'kanban.db'));
  t.after(() => { store.close(); other.close(); db.close(); process.chdir(previous); rmSync(dir, {recursive:true,force:true}); });
  db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT,assignee TEXT,idempotency_key TEXT,body TEXT);
    CREATE TABLE task_runs(task_id TEXT)`);
  // Node stands in for the native executable: reject any dispatch flag or second invocation.
  writeFileSync('kanban', `const {DatabaseSync} = require('node:sqlite');
    const args = process.argv.slice(2), key = args[6];
    require('node:assert/strict').deepEqual(args, ['--board','default','create','--initial-status','blocked','--idempotency-key',key,
      '--project','','--body-file','-','--json','--','Original']);
    const db = new DatabaseSync('kanban.db');
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?)').run('t_aabbcc11','Original','blocked',null,key,require('node:fs').readFileSync(0,'utf8'));
    db.close();
    if (${lost}) process.exit(1);
    console.log(JSON.stringify({id:'t_aabbcc11',title:'Original',status:'blocked',assignee:null}));`);

  const workspaceId = 'workspace_local';
  const selected = {name:'Selected',root:dir,kind:'personal',mode:'existing'};
  store.workspaces.register(store.workspaces.beginPreparation(selected), { ...selected,id:workspaceId,schemaVersion:1,
    onboarding:{discovery:'ready',managerInit:'skipped'} });
  const source = {provider:'github',site:'github.com',repository:'owner/project',issueNumber:7};
  const request = {workspaceId,requestId:'click1',title:'Original',requirements:'  Explicit\n\n1. Keep held.  ',source};
  const native = new HermesKanban({home:dir,executable:process.execPath});
  const gate = Promise.withResolvers();
  const create = native.createHeld.bind(native);
  const sends = t.mock.method(native, 'createHeld', async (...args) => { await gate.promise; return create(...args); });
  const upstream = t.mock.method(globalThis, 'fetch', () => { throw new Error('Intake must not call a provider'); });
  const first = new TicketIntake(store.ticketIntake,native);
  await assert.rejects(first.submit(request), {code:'unauthorized'});
  store.providerInvestigations.decide({workspaceId,provider:'github',site:'github.com',decision:'approve',
    resources:[{kind:'issue',repository:source.repository,issueNumber:7}]},investigationContext,'fixture');
  const repeat = {...request, requestId:'import2', title:'Later',requirements:'Changed', source:{...source,repository:'Owner/Project'}};
  const creating = first.submit(request);
  const concurrent = await new TicketIntake(other.ticketIntake,native).submit(repeat);
  gate.resolve();
  assert.equal(concurrent.status,'pending');
  const submitted = await creating;
  assert.equal(submitted.receiptId,concurrent.receiptId);
  assert.equal(submitted.status,lost ? 'pending' : 'saved');
  store.close(); store = new OperationalStore(path);
  const reopened = new TicketIntake(store.ticketIntake,native);
  const saved = await reopened.submit(repeat);
  assert.equal(saved.status,'saved');
  assert.equal(saved.receiptId,submitted.receiptId);
  assert.equal(saved.openTicket.nativeId,'t_aabbcc11');
  assert.match(saved.openTicket.taskId,/^task_hermes_/);
  const scope = (workspace, id = saved.openTicket.nativeId) => store.ticketIntake.forecastScope(native.intakeBoard, native.worktreeBoard, id, workspace);
  assert.equal(scope(workspaceId), 'selected');
  assert.equal(scope('workspace_other'), 'outside');
  assert.equal(scope(workspaceId, 't_01234567'), 'unbound');
  const rows = db.prepare('SELECT * FROM tasks').all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].idempotency_key,saved.receiptId);
  assert.equal(rows[0].body,request.requirements+'\n\nSource: '+JSON.stringify(source));
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_runs').get().n,0);
  db.exec("UPDATE tasks SET status='archived'");
  assert.deepEqual(await reopened.submit({...repeat,source:undefined}),saved);
  db.exec("UPDATE tasks SET id='t_00112233'");
  assert.deepEqual(await reopened.submit(request),concurrent);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n,1);
  assert.equal(sends.mock.callCount(),1);
  assert.equal(upstream.mock.callCount(),0);
});

test('a manual request without canonical held readback never returns Open ticket or resends', async t => {
  const dir = temp();
  const store = new OperationalStore(join(dir,'state.db'));
  t.after(() => { store.close(); rmSync(dir,{recursive:true,force:true}); });
  const workspaceId = 'workspace_manual';
  const selected = {name:'Selected',root:dir,kind:'personal',mode:'existing'};
  store.workspaces.register(store.workspaces.beginPreparation(selected), { ...selected,id:workspaceId,schemaVersion:1,
    onboarding:{discovery:'ready',managerInit:'skipped'} });
  const request = {workspaceId,requestId:'click',title:'Manual',requirements:'Never start'};
  const card = {nativeId:'t_aabbcc11',task:{id:'task_manual'},status:'blocked',assignee:null,started:false};
  let visible;
  const createHeld = t.mock.fn(async () => card.nativeId);
  const service = new TicketIntake(store.ticketIntake,{ intakeBoard:'fixture', createHeld, readIntake:() => visible });
  const pending = await service.submit(request);
  assert.equal(pending.status,'pending');
  assert.equal('openTicket' in pending,false);
  for (const invalid of [{nativeId:'t_00112233'},{started:true},{assignee:'worker'},{status:'ready'}]) {
    visible = {...card,...invalid};
    assert.deepEqual(await service.submit(request),pending);
  }
  visible = card;
  assert.equal((await service.submit(request)).status,'saved');
  assert.equal(createHeld.mock.callCount(),1);
});

test('a provider import retains one receipt when an issue display key changes', async t => {
  const dir = temp();
  const store = new OperationalStore(join(dir, 'state.db'));
  t.after(() => { store.close(); rmSync(dir, {recursive:true, force:true}); });
  const workspaceId = 'workspace_stable';
  const selected = {name:'Selected',root:dir,kind:'personal',mode:'existing'};
  store.workspaces.register(store.workspaces.beginPreparation(selected), { ...selected,id:workspaceId,schemaVersion:1,
    onboarding:{discovery:'ready',managerInit:'skipped'} });
  store.providerInvestigations.decide({workspaceId,provider:'jira',site:'example.atlassian.net',decision:'approve',
    resources:[{kind:'jira_issue',projectId:'123',issueKey:'OLD-1'},{kind:'jira_issue',projectId:'123',issueKey:'NEW-1'}]},
    investigationContext,'fixture');
  const site = 'example.atlassian.net';
  const consentId = store.providerInvestigations.snapshot({provider:'jira',site}).state.consent.id;
  for (const issueKey of ['OLD-1', 'NEW-1']) {
    const resource = {kind:'jira_issue',projectId:'123',issueKey};
    const run = {workspaceId,consentId,contextId:investigationContext.id,operation:'read_jira_issue',resource};
    const expected = store.providerInvestigations.admit(run,'fixture',{provider:'jira',site});
    store.providerInvestigations.publishJira(run,'fixture',{provider:'jira',site},{issue:{
      id:'456',key:issueKey,url:`https://${site}/browse/${issueKey}`,observedAt:new Date().toISOString(),
      project:{id:'123',key:'OLD',name:'Project'},issueType:{id:'1',name:'Task'},status:{id:'1',name:'Open'},
      fields:[],fieldsOmitted:false,requirements:[{kind:'explicit',fieldId:'description',text:'Must remain held'}],questions:[],
    }},expected);
  }
  const card = {nativeId:'t_aabbcc11',task:{id:'task_stable'},status:'blocked',assignee:null,started:false};
  const createHeld = t.mock.fn(async () => card.nativeId);
  const intake = new TicketIntake(store.ticketIntake, {intakeBoard:'fixture',createHeld,readIntake:() => card});
  const source = {provider:'jira',site,projectId:'123',issueKey:'OLD-1'};
  await assert.rejects(intake.submit({workspaceId,requestId:'forged',title:'Import',requirements:'Must remain held',
    source:{...source,issueId:'999'}}), {code:'invalid_input'});
  assert.equal(createHeld.mock.callCount(),0);
  const confirm = (requestId,source) => {
    const p = store.ticketIntake.preview({workspaceId,source});
    return intake.submit({workspaceId,requestId,title:p.title,requirements:p.explicit.join('\n'),revision:p.revision,source});
  };
  const first = await confirm('first',source);
  // Simulate the pre-upgrade locator key while preserving the original payload, request and receipt.
  const db = new DatabaseSync(join(dir,'state.db'));
  try { db.prepare('UPDATE ticket_intakes SET source=? WHERE id=?').run(JSON.stringify(source),first.receiptId); } finally { db.close(); }
  const second = await confirm('second',{...source,issueKey:'NEW-1'});
  assert.equal(first.status,'saved');
  assert.equal(second.receiptId,first.receiptId);
  assert.equal(createHeld.mock.callCount(),1);
});
