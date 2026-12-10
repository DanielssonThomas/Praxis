import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installManagerFixture } from '../../../libs/manager/manager-browser-fixture.mjs';
import { desktopBrowserSuite } from '../../../libs/shell/desktop-browser-fixture.mjs';
const { open, capture } = desktopBrowserSuite();

test('PAX-20 rejected skills do not appear as an empty catalog', async t => {
  const page = await open(t, {width: 800, height: 700}, 'catalog-read', '', { initialize: installManagerFixture });
  const form = page.getByRole('form', {name:'Open Manager'});
  await form.getByLabel('Operator token').fill('test-operator');
  await form.getByRole('button', {name:'Open manager',exact:true}).click();
  await page.locator("#manager-context-toggle").waitFor();
  await page.evaluate(() => {
    const bridge = window.__TAURI_INTERNALS__; const invoke = bridge.invoke.bind(bridge);
    window.skillReads = 0;
    bridge.invoke = async (command,args) => {
      if (command === 'observe_read') return null;
      if (command === 'manager_catalog' && args.kind === 'skills' && ++window.skillReads === 1) throw {code:'unavailable',message:'PRIVATE-FIXTURE'};
      return invoke(command,args);
    };
    window.managerFixture.addSkill({name:'user-restored',description:'Restored skill',available:true});
  });
  await page.getByRole('textbox',{name:'Command',exact:true}).fill('/user-');
  await page.waitForFunction(() => window.skillReads === 1);
  await capture(page,'catalog-rejected');
  const retry = page.getByRole('button',{name:/retry.*skill/i});
  await retry.waitFor();
  await page.getByText('Skill lookup details').click();
  await page.getByText(/No workspace selected/).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(),/PRIVATE-FIXTURE/);
  await retry.press('Enter');
  await page.getByRole('option',{name:/user-restored/}).waitFor();
  await capture(page,'catalog-recovered');
});

test('PAX-20 successful empty skill catalog remains empty', async t => {
  const page = await open(t,{width:800,height:700},'catalog-empty','',{initialize:installManagerFixture});
  const form = page.getByRole('form',{name:'Open Manager'});
  await form.getByLabel('Operator token').fill('test-operator');
  await form.getByRole('button',{name:'Open manager',exact:true}).click();
  await page.locator("#manager-context-toggle").waitFor();
  await page.evaluate(() => {
    const bridge = window.__TAURI_INTERNALS__; const invoke = bridge.invoke.bind(bridge);
    bridge.invoke = async (cmd,args) => {
      if (cmd === 'observe_read') {
        if (args.observation.phase === 'success') window.emptySuccess = true;
        return 'workspace_fixture';
      }
      return invoke(cmd,args);
    };
  });
  await page.getByRole('textbox',{name:'Command',exact:true}).fill('/user-');
  await page.waitForFunction(() => window.emptySuccess);
  assert.equal(await page.getByRole('option').count(),0);
  assert.equal(await page.getByRole('button',{name:/retry.*skill/i}).count(),0);
  await capture(page,'catalog-empty-success');
});
