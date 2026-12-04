import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopBrowserSuite } from '../../shell/desktop-browser-fixture.mjs';
import { installManagerFixture } from '../manager/manager-browser-fixture.mjs';

const {open,capture} = desktopBrowserSuite();
function installIntakeFixture() {
  const workspace = {id:'workspace_local', name:'Browser workspace'};
  const repo = {id:'repo_fixture',name:'UI',alias:'UI',checkouts:[]};
  const task = {nativeId:'t_aabbccdd',task:{id:'task_hermes_fixture',title:'Fix keyboard focus'},status:'blocked',assignee:null,links:[]};
  const board = {tasks:[task],provider:{available:false}};
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const requests = window.ticketRequests = [];
  window.__TAURI_INTERNALS__.invoke = async (command,args) => {
    switch(command) {
      case 'read_workspace_registry': return {selected:{...workspace,name:sessionStorage.getItem('fixture-host-request-id') ? 'Renamed workspace' : workspace.name}};
      case 'workspace_project_knowledge': return {workspace,repositories:[repo],inspection:{fresh:true,repositoryId:repo.id,commit:'abc123'},facts:[{category:'convention',status:'observed',summary:'Use keyboard tests'}]};
      case 'kanban_list': case 'kanban_unlock': return board;
      case 'kanban_intake':
        requests.push(args.request);
        if (args.request.action === 'recover') {
          if (sessionStorage.getItem('fixture-no-ledger')) throw new Error('Unconfirmed pending identity');
          if (sessionStorage.getItem('fixture-host-request-id') !== args.request.requestId) throw new Error('Unexpected request identity');
          return {status:'saved',receiptId:'fixture',openTicket:{nativeId:task.nativeId,taskId:task.task.id,board:'default'}};
        }
        if (!sessionStorage.getItem('fixture-host-request-id')) {
          sessionStorage.setItem('fixture-host-request-id', args.request.requestId);
          if (location.hash.includes('kanban')) throw new Error('Fixture lost first response');
          return {status:'pending',receiptId:'fixture'};
        }
        if (sessionStorage.getItem('fixture-host-request-id') !== args.request.requestId) throw new Error('Unexpected request identity');
        return {status:'saved',receiptId:'fixture',openTicket:{nativeId:task.nativeId,taskId:task.task.id,board:'default'}};
      default: return invoke(command,args);
    }
  };
}

function installFirstTicketFixture() {
  const workspaceId = 'workspace_local';
  const requestId = '88d9927a-18b5-485a-ae06-25b8c5577ef4';
  if (!sessionStorage.getItem('first-ticket-marker-created')) {
    localStorage.setItem(`praxis.held-intake.v1.${workspaceId}`, JSON.stringify({ id: requestId, digest: '0'.repeat(64) }));
    sessionStorage.setItem('first-ticket-marker-created', '1');
  }
  const board = 'a'.repeat(64);
  const original = { nativeId: 't_aabbccdd', task: { id: 'task_first', title: 'Original first ticket' }, links: [], status: 'done' };
  const verified = { workspaceId, board, canPrepare: false, admissionStatus: 'Review the exact result.',
    worker: { requestId: 'event_held', stage: 'done', runId: '22', retention: 'review', verification: [
      { attempt: 1, runId: '22', status: 'complete', detail: 'The exact first ticket is verified.', sourceIdentity: 'c'.repeat(64), previewAvailable: false },
    ] } };
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = (command, args) => {
    if (command === 'kanban_list' || command === 'kanban_unlock') {
      const currentWorkspace = sessionStorage.getItem('first-ticket-fixture-workspace') ?? workspaceId;
      if (currentWorkspace !== workspaceId) {
        const other = { ...original, nativeId: 't_aabbccdf', task: { id: 'task_other_first', title: 'Other workspace first ticket' } };
        return { tasks: [other], provider: { available: false }, selectedWorkspaceId: currentWorkspace,
          firstTicket: { workspaceId: currentWorkspace, board, receiptId: 'intake_other', requestId, nativeId: other.nativeId } };
      }
      const readback = sessionStorage.getItem('first-ticket-fixture');
      const observed = readback === 'original' ? verified
        : readback === 'wrong-board' ? { ...verified, board: 'b'.repeat(64) } : undefined;
      return { tasks: [{ ...original, execution: observed }, {
        ...original, nativeId: 't_aabbccde', task: { id: 'task_elsewhere', title: 'Different completed ticket' }, execution: verified,
      }], provider: { available: false }, selectedWorkspaceId: workspaceId,
        firstTicket: { workspaceId, board, receiptId: 'intake_fixture', requestId, nativeId: original.nativeId } };
    }
    return invoke(command, args);
  };
}

test('resumed guide opens only the verified result attached to the original first ticket', async t => {
  const options = { deviceOperator: true, workspaceInit: { workspaceId: 'workspace_local', state: 'ready' }, skills: [] };
  const initialize = `(${installManagerFixture})(${JSON.stringify(options)});(${installFirstTicketFixture})();`;
  const page = await open(t, { width: 1280, height: 800 }, 'first-ticket-exact-result', '#/kanban', { initialize });
  const guide = page.getByRole('region', { name: 'First ticket' });
  await guide.getByText('First ticket saved').waitFor({ timeout: 5000 });
  await page.waitForFunction(() => localStorage.getItem('praxis.held-intake.v1.workspace_local') === null, { timeout: 5000 });
  assert.equal(await guide.getByRole('button', { name: 'Open verified result' }).count(), 0);

  await page.evaluate(() => sessionStorage.setItem('first-ticket-fixture', 'wrong-board'));
  await page.reload();
  await guide.getByText('First ticket saved').waitFor();
  assert.equal(await guide.getByRole('button', { name: 'Open verified result' }).count(), 0);

  await page.evaluate(() => sessionStorage.setItem('first-ticket-fixture', 'original'));
  await page.reload();
  await guide.getByRole('button', { name: 'Open verified result' }).click();
  const result = page.getByRole('dialog', { name: 'Original first ticket' });
  await result.getByText('Run 22 · Attempt 1 (latest)').waitFor();
  await result.getByText('The exact first ticket is verified.').waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'Different completed ticket' }).count(), 0);
});

function installDeferredWorkerFixture() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const worker = { name: 'praxis-guided-fixture', provider: 'custom', model: 'fixture-model',
    reviewId: 'approved-scope', problem: null };
  const ownIdentity = 'e'.repeat(64);
  const inspect = () => ({ ...worker,
    ...(sessionStorage.getItem('prepared-guided-worker')
      ? { status: 'ready', identity: ownIdentity } : { status: 'available', identity: null }) });
  window.firstTicketWorkerCalls = [];
  window.firstTicketWorkspaceUnlocks = [];
  let workspaceOpen = false;
  const locked = { code: 'locked', message: 'Open the workspace or Manager first.' };
  const selected = () => ({ id: sessionStorage.getItem('first-ticket-native-workspace') ??
    sessionStorage.getItem('first-ticket-fixture-workspace') ?? 'workspace_local', name: 'Selected project' });
  window.__TAURI_INTERNALS__.invoke = (command, args) => {
    if (command === 'read_workspace_registry') {
      if (!workspaceOpen) throw locked;
      return { selected: selected() };
    }
    if (command === 'unlock_workspace_registry') {
      window.firstTicketWorkspaceUnlocks.push(args.credential);
      workspaceOpen = true;
      return { selected: selected() };
    }
    if (command === 'inspect_setup') return { guidedWorker: inspect() };
    if (command === 'apply_setup') {
      window.firstTicketWorkerCalls.push(args.request);
      sessionStorage.setItem('prepared-guided-worker', '1');
      return { guidedWorker: inspect() };
    }
    if (command === 'manager_delegation' && ['read_profile', 'select_profile'].includes(args.request.kind)) {
      if (!workspaceOpen) throw locked;
      if (args.request.kind === 'select_profile') {
        window.firstTicketWorkerCalls.push(args.request);
        sessionStorage.setItem('selected-guided-worker', '1');
      }
      const selected = sessionStorage.getItem('selected-guided-worker');
      return { workspaceId: args.request.workspaceId, profile: selected ? worker : null,
        availability: selected ? 'ready' : 'profile_required' };
    }
    if (command === 'kanban_intake') window.firstTicketWorkerCalls.push({ intake: args.request.action });
    return invoke(command, args);
  };
}

test('a deferred Worker can be set up from the original first ticket after registration', async t => {
  const options = { deviceOperator: true, workspaceInit: { workspaceId: 'workspace_local', state: 'ready' }, skills: [] };
  const initialize = `(${installManagerFixture})(${JSON.stringify(options)});(${installFirstTicketFixture})();(${installDeferredWorkerFixture})();`;
  const page = await open(t, { width: 1280, height: 800 }, 'first-ticket-deferred-worker', '#/kanban', { initialize });
  const guide = page.getByRole('region', { name: 'First ticket' });
  const recovery = guide.getByText('Set up a dedicated Worker', { exact: true });
  await guide.getByText('First ticket saved').waitFor();
  await recovery.click();
  const worker = guide.getByRole('region', { name: 'Dedicated Worker' });
  await worker.getByRole('button', { name: 'Review dedicated Worker' }).click();
  await worker.getByText('fixture-model', { exact: true }).waitFor({ timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.firstTicketWorkspaceUnlocks), ['']);
  assert.deepEqual(await page.evaluate(() => window.firstTicketWorkerCalls), []);
  await worker.getByRole('button', { name: 'Approve dedicated Worker' }).click();
  await worker.getByRole('button', { name: 'Use this Worker' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.firstTicketWorkerCalls), [
    { approved: true, provider: null, agentImport: null, guidedWorker: 'approved-scope' },
  ]);
  await page.reload();
  await recovery.click();
  await worker.getByRole('button', { name: 'Review dedicated Worker' }).click();
  await worker.getByRole('button', { name: 'Use this Worker' }).click();
  await worker.getByText('Prepared Worker selected', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.firstTicketWorkspaceUnlocks), ['']);
  assert.deepEqual(await page.evaluate(() => window.firstTicketWorkerCalls), [{
    kind: 'select_profile', workspaceId: 'workspace_local', profile: 'praxis-guided-fixture',
    preserveExisting: true, expectedIdentity: 'e'.repeat(64),
  }]);
  await guide.getByRole('button', { name: 'Open first ticket' }).click();
  await page.getByRole('dialog', { name: 'Original first ticket' }).getByText('t_aabbccdd', { exact: true }).waitFor();
});

test('switching first-ticket workspaces requires a fresh dedicated Worker review', async t => {
  const options = { deviceOperator: true, workspaceInit: { workspaceId: 'workspace_local', state: 'ready' }, skills: [] };
  const initialize = `(${installManagerFixture})(${JSON.stringify(options)});(${installFirstTicketFixture})();(${installDeferredWorkerFixture})();`;
  const page = await open(t, { width: 1280, height: 800 }, 'first-ticket-worker-scope', '#/kanban', { initialize });
  const guide = page.getByRole('region', { name: 'First ticket' });
  await guide.getByText('Set up a dedicated Worker', { exact: true }).click();
  const worker = guide.getByRole('region', { name: 'Dedicated Worker' });
  const review = worker.getByRole('button', { name: 'Review dedicated Worker' });
  const select = worker.getByRole('button', { name: 'Use this Worker' });
  await review.click();
  await worker.getByRole('button', { name: 'Approve dedicated Worker' }).click();
  await select.waitFor();
  await page.evaluate(() => sessionStorage.setItem('first-ticket-fixture-workspace', 'workspace_other'));
  await page.getByRole('button', { name: 'Refresh board' }).click();
  await page.getByText('Other workspace first ticket', { exact: true }).waitFor();
  assert.equal(await select.count(), 0, 'the previous workspace review cannot select a Worker here');
  assert.deepEqual(await page.evaluate(() => window.firstTicketWorkerCalls), [
    { approved: true, provider: null, agentImport: null, guidedWorker: 'approved-scope' },
  ]);
  await review.click();
  await select.click();
  await worker.getByText('Prepared Worker selected', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.firstTicketWorkerCalls.at(-1).workspaceId), 'workspace_other');
});

test('a stale first-ticket screen cannot approve a Worker for a different native workspace', async t => {
  const options = { deviceOperator: true, workspaceInit: { workspaceId: 'workspace_local', state: 'ready' }, skills: [] };
  const initialize = `(${installManagerFixture})(${JSON.stringify(options)});(${installFirstTicketFixture})();(${installDeferredWorkerFixture})();`;
  const page = await open(t, { width: 1280, height: 800 }, 'first-ticket-native-workspace-scope', '#/kanban', { initialize });
  const guide = page.getByRole('region', { name: 'First ticket' });
  await guide.getByText('Set up a dedicated Worker', { exact: true }).click();
  const worker = guide.getByRole('region', { name: 'Dedicated Worker' });
  await worker.getByRole('button', { name: 'Review dedicated Worker' }).click();
  const approve = worker.getByRole('button', { name: 'Approve dedicated Worker' });
  await approve.waitFor();
  await page.evaluate(() => sessionStorage.setItem('first-ticket-native-workspace', 'workspace_other'));
  await approve.click();
  await worker.getByText('Open the selected workspace before checking its dedicated Worker.', { exact: true }).waitFor();
  assert.equal(await approve.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.firstTicketWorkerCalls), []);
});

test('Manager offers the first-ticket entry only in its verified original workspace', async t => {
  const initialize = `
    localStorage.setItem('praxis.first-ticket-workspace.v1', 'workspace_local');
    const workspaceId = sessionStorage.getItem('verified-first-ticket-workspace') ?? 'workspace_other';
    (${installManagerFixture})({ deviceOperator: true, workspaceInit: { workspaceId, state: 'ready' }, skills: [] });`;
  const page = await open(t, { width: 1280, height: 800 }, 'first-ticket-route-identity', '#/manager', { initialize });
  const entry = page.getByText('Continue first ticket', { exact: true });
  await page.getByRole('button', { name: 'Delegate a task', exact: true }).waitFor();
  assert.equal(await entry.count(), 0);
  await page.evaluate(() => sessionStorage.setItem('verified-first-ticket-workspace', 'workspace_local'));
  await page.reload();
  await entry.waitFor();
});

for (const path of ['plain','slash','kanban']) test(`${path} reviews a held draft and retries the same operator request`,async t => {
  const options = {deviceOperator:true,workspaceInit:{workspaceId:'workspace_local',state:'ready'},skills:[{name:'ticket',available:true,description:'Draft a ticket'}]};
  const initialize = `(${installManagerFixture})(${JSON.stringify(options)});(${installIntakeFixture})();`;
  const page = await open(t,{width:1280,height:800},`held-${path}`,path === 'kanban' ? '#/kanban' : '#/manager',{initialize});
  const text = 'Fix keyboard focus\nBranch: main\nEvidence: keyboard test\nSee https://example.invalid/issue';
  if (path === 'kanban') {
    await page.getByRole('button',{name:'New ticket',exact:true}).click();
    await page.getByLabel('What outcome should this ticket deliver?').fill(text);
    await page.getByRole('button',{name:'Preview ticket'}).click();
  } else {
    await page.getByRole('button',{name:'Lock manager'}).waitFor();
    const composer = page.getByRole('textbox',{name:'Command',exact:true});
    await composer.fill((path === 'slash' ? '/ticket ' : '') + text); await composer.press('Enter');
  }
  const draft = page.getByRole('region',{name:'Held ticket draft'});
  await draft.getByRole('button',{name:'Confirm held ticket'}).waitFor();
  assert.match(await draft.locator('pre').innerText(),/observed: Use keyboard tests/);
  assert.equal(await page.evaluate(()=>window.ticketRequests.length),0);
  await capture(page,`held-${path}-preview`);
  await draft.getByRole('button',{name:'Confirm held ticket'}).click();
  await draft.getByText(path === 'kanban' ? /Save not confirmed/ : 'Readback pending. Retry the same request.').waitFor();
  const firstRequest = await page.evaluate(()=>window.ticketRequests[0]);
  assert.equal(await draft.getByRole('button',{name:'Open ticket'}).count(),0);
  if (path === 'kanban') {

    await page.reload();
    await page.getByRole('button',{name:'New ticket',exact:true}).click();
    await draft.getByText(firstRequest.requestId,{exact:false}).waitFor();
    const storage = await page.evaluate(()=>JSON.stringify(localStorage));
    assert.ok(!storage.includes('keyboard')); assert.ok(!storage.includes('example.invalid'));
    assert.equal(await draft.getByRole('button',{name:'Confirm held ticket'}).count(),0);
    assert.equal(await page.evaluate(()=>window.ticketRequests.length),0);
  }
  await draft.getByRole('button',{name:path === 'kanban' ? 'Check original request' : 'Retry readback'}).click();
  await draft.getByRole('button',{name:'Open ticket'}).click();
  await draft.getByRole('article',{name:'Saved ticket'}).getByText(/Unassigned/).waitFor();
  const requests = await page.evaluate(()=>window.ticketRequests);
  assert.equal(requests.length,path === 'kanban' ? 1 : 2);
  if (path === 'kanban') { assert.equal(requests[0].requestId,firstRequest.requestId); assert.equal(requests[0].action,'recover'); }
  else assert.deepEqual(firstRequest,requests.at(-1));
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith('praxis.held-intake.'))),false);
  if (path !== 'kanban') { assert.deepEqual(Object.keys(requests[0]).sort(),['requestId','requirements','title','workspaceId']); assert.ok(requests[0].requirements.includes(text)); }
  await capture(page,`held-${path}-opened`);
});
test('a write absent from the ledger stays unresolved with only the checked readback action', async t => {
  const options = {deviceOperator:true,workspaceInit:{workspaceId:'workspace_local',state:'ready'},skills:[]};
  const initialize = `(${installManagerFixture})(${JSON.stringify(options)});(${installIntakeFixture})();`;
  const page = await open(t,{width:1280,height:800},'held-no-ledger','#/kanban',{initialize});
  await page.evaluate(() => sessionStorage.setItem('fixture-no-ledger','1'));
  await page.getByRole('button',{name:'New ticket',exact:true}).click();
  const draft = page.getByRole('region',{name:'Held ticket draft'});
  await page.getByLabel('What outcome should this ticket deliver?').fill('Sensitive example draft');
  await draft.getByRole('button',{name:'Preview ticket'}).click();
  await draft.getByRole('button',{name:'Confirm held ticket'}).click();
  await draft.getByText(/Save not confirmed/).waitFor();
  const marker = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!marker.includes('Sensitive example draft'));
  await page.reload();
  await page.getByRole('button',{name:'New ticket',exact:true}).click();
  await draft.getByRole('button',{name:'Check original request'}).click();
  await draft.getByText('Save unresolved. Verify workspace and Kanban access, then check the original request again.').waitFor();
  assert.equal(await draft.getByRole('button',{name:'Confirm held ticket'}).count(),0);
  assert.equal(await draft.getByRole('button',{name:'Open ticket'}).count(),0);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage)),marker);
  const requests = await page.evaluate(() => window.ticketRequests);
  assert.equal(requests.length,1);
  assert.equal(requests[0].action,'recover');
});
