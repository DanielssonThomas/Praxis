import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopBrowserSuite } from '../../../libs/shell/desktop-browser-fixture.mjs';
import { installManagerFixture } from '../../../libs/manager/manager-browser-fixture.mjs';
import { previewDay } from '../../../../../../packages/shell/dist/daily-plan/view.js';

const suite = desktopBrowserSuite();
const estimate = high => ({ ranges: { elapsedMinutes: { low: high, high } }, cost: { kind: 'local' } });
// PAX-32 topology with real issue labels; all durations, workers and decisions here are fixtures.
const tickets = ['PAX-17','PAX-26','PAX-32','PAX-33'].map((id,i) => ({ id, repo:'Praxis', priority:10-i,
  scope:{ paths:[`src/${i}`], contracts:i === 0 || i === 2 ? ['forecast-v1'] : [] }, approved:true, requires:[], dependencies:[], forecast:estimate([60,20,10,15][i]) }));
const view = previewDay('Fixture workspace', Date.parse('2026-12-02T22:10:00Z'), 'Europe/Helsinki', {
  now:-5, open:0, close:480, workers:['w1','w2'].map(id => ({id,available:0,capabilities:[]})), budget:{currency:'USD',remaining:5}, verified:[], tickets,
}, new Map([['PAX-26',estimate(35)]]));
function install(view, failure) {
  const native = window.__TAURI_INTERNALS__, prior = native.invoke.bind(native);
  window.planCalls = [];
  window.planSources = [];
  window.dispatchCalls = [];
  const candidate = view.tickets.find(t => t.id === 'PAX-26');
  const originalPreview = candidate?.dispatch;
  window.settleDeniedPlan = () => {
    delete candidate.dispatchReceipt;
    candidate.dispatch = originalPreview;
  };
  native.invoke = async (command,args) => {
    window.planCalls.push({ command, operation: args?.operation?.kind });
    if (command === 'read_daily_plan') {
      window.planSources.push(args.fromManager);
      if (failure) throw { code: 'unavailable', message: failure };
      return view;
    }
    if (command === 'request_daily_dispatch') {
      window.dispatchCalls.push(args);
      const ticket = view.tickets.find(t => t.id === 'PAX-26');
      delete ticket.dispatch;
      ticket.dispatchReceipt = { requestId: 'event_fixture', card: 't_aabb1234', state: 'Review request recorded in Activity' };
      return { requestId: 'event_fixture' };
    }
    if (command === 'read_overview' || command === 'unlock_overview') return {panes:[],page:{number:1,count:1},association:{available:true}};
    return prior(command,args);
  };
}

test('/daily opens a local-time plan beside the live Manager chat and restores composer focus', async t => {
  const schedule = {
    ...view,
    timeline: [{ id: 'run-fixture', card: 'aabb1234', runId: 'run-fixture', title: 'Observed job', lane: 'w1',
      startedAt: '2026-12-02T22:04:00Z', endedAt: '2026-12-02T22:09:00Z' }],
  };
  const initialize = `(${installManagerFixture})({deviceOperator:true,workspaceInit:{workspaceId:'workspace_local',state:'ready'}});(${install})(${JSON.stringify(schedule)});`;
  const page = await suite.open(t, { width: 1280, height: 800 }, 'daily-plan-command', '#/manager', { initialize });
  const composer = page.getByRole('textbox', { name: 'Command', exact: true });
  await composer.fill('Prepare a fixture briefing');
  await composer.press('Enter');
  await page.waitForFunction(() => window.managerFixture.requests().length === 1);
  const conversation = page.getByRole('log');
  const chat = await conversation.elementHandle();
  await page.clock.install({ time: new Date('2026-12-02T22:11:12Z') });
  await composer.fill('/daily');
  await composer.press('Enter');
  const panel = page.getByRole('complementary', { name: 'Daily plan' });
  await panel.getByRole('button', { name: 'PAX-26' }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/manager');
  assert.equal(await chat.evaluate(element => element.isConnected), true);
  assert.equal(await panel.getByRole('heading', { name: 'Daily plan', exact: true }).evaluate(element => element === document.activeElement), true);
  assert.ok((await panel.boundingBox()).x > (await conversation.boundingBox()).x);
  const marker = panel.getByText('Current time', { exact: true }).locator('..');
  assert.match(await marker.innerText(), /3 Dec 2026.*00:11.*Europe\/Helsinki/);
  await page.clock.fastForward(60_000);
  await marker.getByText(/00:12/).waitFor();
  await panel.getByRole('button', { name: 'PAX-26' }).click();
  const detail = panel.getByRole('region', { name: 'Selected ticket detail' });
  await detail.getByRole('heading', { name: 'PAX-26' }).waitFor();
  assert.match(await detail.innerText(), /Expected finish \(forecast\)\s+3 Dec 2026.*00:45/);
  await panel.getByRole('button', { name: 'PAX-32' }).click();
  await detail.getByRole('heading', { name: 'PAX-32' }).waitFor();
  assert.match(await detail.innerText(), /Expected finish \(forecast\)\s+Not established/);
  assert.match(await panel.getByRole('region', { name: /Observed native runs/ }).innerText(), /Finished .*00:09/);
  assert.deepEqual(await page.evaluate(() => window.planSources), [true]);
  assert.deepEqual(await page.evaluate(() => window.dispatchCalls), []);
  await page.evaluate(() => {
    window.managerFixture.emit({ kind: 'snapshot', snapshot: { status: 'running',
      output: { availability: 'available', text: 'Briefing still streams', truncated: false } },
      usage: { metering: 'unknown', reason: 'unsupported' } });
  });
  await conversation.getByText('Briefing still streams').waitFor();
  assert.equal(await page.evaluate(() => window.managerFixture.requests().length), 1);
  await suite.capture(page, 'daily-plan-command-beside-chat');
  await panel.getByRole('button', { name: 'Close daily plan' }).press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.equal(await composer.evaluate(element => element === document.activeElement), true);
  await composer.fill('/daily');
  await composer.press('Enter');
  await panel.getByRole('button', { name: 'Close daily plan' }).click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await chat.evaluate(element => element.isConnected), true);
});

for (const failure of [null, 'Workspace plan unavailable']) test(`/daily reports an ${failure ? 'unavailable' : 'empty'} plan`, async t => {
  const initialize = `(${installManagerFixture})({deviceOperator:true});(${install})(${JSON.stringify({ ...view, tickets: [] })},${JSON.stringify(failure)});`;
  const page = await suite.open(t, { width: 390, height: 720 }, failure ? 'daily-plan-unavailable' : 'daily-plan-empty',
    '#/manager', { initialize });
  await page.getByRole('heading', { name: 'What are we working on?' }).waitFor();
  const composer = page.getByRole('textbox', { name: 'Command', exact: true });
  await composer.fill('/daily');
  await composer.press('Enter');
  const panel = page.getByRole('complementary', { name: 'Daily plan' });
  await panel.getByText(failure ?? 'No bound planning tickets observed in this workspace.').waitFor();
  if (failure) assert.equal(await panel.getByText('Current time', { exact: true }).count(), 0);
  assert.equal(await composer.isVisible(), true);
  assert.deepEqual(await page.evaluate(() => window.planSources), [true]);
  await composer.fill('/overview');
  await composer.press('Enter');
  await panel.waitFor({ state: 'detached' });
  await composer.fill('/manager');
  await composer.press('Enter');
  await page.waitForURL('**/#/manager');
  assert.equal(await panel.count(), 0);
});
function unexpectedPreviewCalls(calls) {
  const reads = new Set(['read_daily_plan', 'read_workspace_registry', 'host_status', 'read_overview', 'read_activity',
    'unlock_overview', 'manager_catalog', 'plugin:window|is_maximized', 'read_settings']);
  return calls.filter(({ command, operation }) => {
    if (command === 'exchange_desktop_presentation') return operation !== 'poll';
    if (command === 'review_desktop_request') return operation !== 'list';
    return !reads.has(command);
  });
}

test('Daily plan preview permits only read operations on the shared desktop routes', () => {
  const actions = [
    { command: 'request_daily_dispatch' },
    { command: 'exchange_desktop_presentation', operation: 'acknowledge' },
    { command: 'exchange_desktop_presentation', operation: 'leave' },
    { command: 'review_desktop_request', operation: 'begin' },
    { command: 'review_desktop_request', operation: 'finish' },
    { command: 'review_desktop_request', operation: 'decline' },
    { command: 'review_desktop_request' },
    { command: 'unknown' },
  ];
  assert.deepEqual(unexpectedPreviewCalls([
    { command: 'read_settings' }, { command: 'exchange_desktop_presentation', operation: 'poll' },
    { command: 'review_desktop_request', operation: 'list' }, ...actions,
  ]), actions);
});

test('Overview: keyboard Daily plan preview, revised local lanes and return focus', async t => {
  const initialize = `(${installManagerFixture})({deviceOperator:true,workspaceInit:{workspaceId:'workspace_local',state:'ready'}});(${install})(${JSON.stringify(view)});`;
  const page = await suite.open(t, { width: 1280, height: 800 }, 'daily-plan-overview', '#/overview', { initialize });
  const entry = page.locator('#overview-daily-plan');
  await entry.focus(); await page.evaluate(() => window.planCalls.length = 0); await entry.press('Enter');
  const plan = page.locator('praxis-daily-plan');
  await plan.getByRole('button',{name:'PAX-32'}).waitFor();
  assert.equal(await plan.locator('li').count(),4);
  assert.match(await plan.innerText(),/3 Dec 2026.*00:10.*Europe\/Helsinki/);
  assert.match(await plan.innerText(),/USD 5/);
  assert.match(await plan.innerText(),/Starts at the configured opening, .*00:10/);
  for (const [id,lane,start,finish] of [['PAX-17','w1','00:10','01:10'],['PAX-26','w2','00:10','00:45'],['PAX-33','w2','00:45','01:00']]) {
    const group = plan.locator('section').filter({has:page.getByRole('heading',{name:lane,exact:true})});
    const row = group.locator('li').filter({hasText:id}); assert.match(await row.innerText(),new RegExp(`${start}.*${finish}`));
  }
  await plan.getByRole('button',{name:'PAX-26'}).press('Enter');
  const detail = plan.getByRole('region',{name:'Selected ticket detail'});
  await detail.getByRole('heading',{name:'PAX-26'}).waitFor();
  assert.match(await detail.innerText(),/20–20.*00:30/s); assert.match(await detail.innerText(),/35–35/);
  await plan.getByRole('button',{name:'PAX-32'}).press('Enter');
  await detail.getByRole('heading',{name:'PAX-32'}).waitFor();
  assert.match(await detail.innerText(),/Blocker\s+PAX-17/); assert.match(await detail.innerText(),/contract verification.*next working day/s);
  await suite.capture(page, 'daily-plan-overview-blocked');
  // Keep the preview open across a shell poll and a read of pending desktop requests.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('review_desktop_request', { operation: { kind: 'list' } }));
  await page.waitForFunction(() => window.planCalls.some(call => call.command === 'exchange_desktop_presentation'));
  assert.deepEqual(await page.evaluate(() => window.dispatchCalls), []);
  const calls = await page.evaluate(() => window.planCalls);
  assert.equal(calls.filter(call => call.command === 'read_daily_plan').length, 1);
  assert.deepEqual(unexpectedPreviewCalls(calls), []);
  await plan.getByRole('link',{name:/Back to/}).press('Enter');
  await page.waitForFunction(() => document.activeElement?.id === 'overview-daily-plan');
});

test('Manager /daily requests one exact Activity review through desktop IPC and reads its durable card', async t => {
  const offered = structuredClone(view);
  const previewId = 'c'.repeat(64);
  offered.tickets.find(t => t.id === 'PAX-26').dispatch = { previewId };
  const initialize = `(${installManagerFixture})({deviceOperator:true,workspaceInit:{workspaceId:'workspace_local',state:'ready'}});(${install})(${JSON.stringify(offered)});`;
  const page = await suite.open(t,{width:1280,height:800},'daily-plan-dispatch','#/manager',{initialize});
  await page.getByRole('heading', { name: 'What are we working on?' }).waitFor();
  const composer = page.getByRole('textbox', { name: 'Command', exact: true });
  await composer.fill('/daily');
  await composer.press('Enter');
  const plan = page.getByRole('complementary', { name: 'Daily plan' });
  await plan.getByRole('button',{name:'PAX-26'}).click();
  assert.deepEqual(await page.evaluate(() => window.dispatchCalls), []);
  await plan.getByRole('button',{name:'Request dispatch review'}).click();
  await plan.getByText('Original Hermes card t_aabb1234').waitFor();
  const [submitted] = await page.evaluate(() => window.dispatchCalls);
  assert.equal(submitted.fromManager, true);
  assert.deepEqual(submitted.request, { ticketId: 'PAX-26', previewId, submissionId: submitted.request.submissionId });
  assert.match(submitted.request.submissionId, /^[a-f0-9-]{36}$/);
  assert.equal(await plan.getByRole('button',{name:'Request dispatch review'}).count(),0);
  assert.match(await plan.innerText(),/Review and approve it in Activity before work starts/);
  assert.equal(await composer.isVisible(), true);
  await page.evaluate(() => window.settleDeniedPlan());
  await plan.getByRole('button',{name:'Refresh plan'}).click();
  await plan.getByRole('button',{name:'Request dispatch review'}).click();
  await plan.getByText('Original Hermes card t_aabb1234').waitFor();
  const requests = await page.evaluate(() => window.dispatchCalls.map(({ request }) => request));
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].submissionId, requests[1].submissionId);
});
