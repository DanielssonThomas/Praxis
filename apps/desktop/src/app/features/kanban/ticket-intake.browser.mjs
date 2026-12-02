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
      case 'read_workspace_registry': return {selected:workspace};
      case 'workspace_project_knowledge': return {workspace,repositories:[repo],inspection:{fresh:true,repositoryId:repo.id,commit:'abc123'},facts:[{category:'convention',status:'observed',summary:'Use keyboard tests'}]};
      case 'kanban_list': case 'kanban_unlock': return board;
      case 'kanban_intake':
        requests.push(args.request);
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
    const body = page.getByLabel('What outcome should this ticket deliver?');
    await body.fill('Different draft'); await draft.getByRole('button',{name:'Preview ticket'}).click();
    assert.equal(await draft.getByRole('button',{name:'Confirm held ticket'}).count(),0);
    await body.fill(text); await draft.getByRole('button',{name:'Preview ticket'}).click();
    assert.equal(await page.evaluate(()=>window.ticketRequests.length),0);
  }
  await draft.getByRole('button',{name:'Retry readback'}).click();
  await draft.getByRole('button',{name:'Open ticket'}).click();
  await draft.getByRole('article',{name:'Saved ticket'}).getByText(/Unassigned/).waitFor();
  const requests = await page.evaluate(()=>window.ticketRequests);
  assert.equal(requests.length,path === 'kanban' ? 1 : 2); assert.deepEqual(firstRequest,requests.at(-1));
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith('praxis.held-intake.'))),false);
  assert.deepEqual(Object.keys(requests[0]).sort(),['requestId','requirements','title','workspaceId']);
  assert.ok(requests[0].requirements.includes(text));
  await capture(page,`held-${path}-opened`);
});
