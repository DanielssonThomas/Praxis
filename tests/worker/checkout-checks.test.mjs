import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, readdirSync, realpathSync, symlinkSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

test('captured input binds approved changed bytes and refuses source drift', {skip: process.platform !== 'win32'}, async t => {
  const { checkpointInput } = await import('../../packages/mcp/src/worker-checkpoint.ts');
  const root = mkdtempSync(join(tmpdir(), 'checkpoint-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const base = new Map(), file = join(root, 'test.js'); writeFileSync(file, 'red');
  const first = checkpointInput(root, base, ['test.js']);
  assert.deepEqual(first.paths, ['test.js']);
  writeFileSync(file, 'green');
  const second = checkpointInput(root, base, ['test.js']);
  assert.notEqual(first.digest, second.digest);
  assert.throws(() => checkpointInput(root, base, ['other.js']));
  assert.throws(() => checkpointInput(root, base, ['test.js'], () => writeFileSync(file, 'changed during read')));
  // An unprovisioned build cache is outside this approval, even at checkout root.
  mkdirSync(join(root, 'node_modules')); writeFileSync(join(root,'node_modules','generated.js'),'unapproved');
  assert.throws(() => checkpointInput(root,base,['test.js']));
});

function prepareCheckpointCheckout() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'prepared-clean-')));
  const cleanup = () => rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  const id = 'a'.repeat(64);
  const repo = join(root, 'repo');
  const worktreeRoot = join(root, 'praxis', 'worktrees');
  const path = join(worktreeRoot, 'worker_' + id);
  const branch = 'praxis/worker/' + id;
  mkdirSync(repo);
  mkdirSync(worktreeRoot, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'fixture.txt'), 'approved base');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'approved base');
  git(repo, 'worktree', 'add', '-qb', branch, path);
  const revision = git(path, 'rev-parse', 'HEAD');
  const anchor = (directory) => {
    const stat = lstatSync(directory, { bigint: true });
    return createHash('sha256').update([stat.dev, stat.ino, stat.birthtimeNs].join('/')).digest('hex');
  };
  const admin = resolve(readFileSync(join(path, '.git'), 'utf8').trimEnd().slice(8));
  const record = { id: 'worker_' + id, path, branch,
    source: { revision, workspaceRoot: root, worktreeRoot, worktreeRootAnchor: anchor(worktreeRoot), repositoryAnchor: anchor(join(repo, '.git')) },
    staged: { rootAnchor: anchor(path), gitAnchor: anchor(admin) } };
  return { root, repo, path, record, anchor, git, cleanup };
}

test('clean checkpoint attests an approved index and physical checkout', { skip: process.platform !== 'win32' }, async t => {
  const { capturePreparedInput } = await import('../../packages/mcp/src/worker-checkpoint.ts');
  const { path, record, git, cleanup } = prepareCheckpointCheckout();
  t.after(cleanup);
  const paths = ['fixture.txt'];
  const clean = () => capturePreparedInput(record, paths, 'clean');
  const observed = clean();
  assert.deepEqual(observed.paths, []);
  assert.match(observed.digest, /^[0-9a-f]{64}$/);
  assert.throws(() => capturePreparedInput(record, paths), 'legacy changed-input capture still requires a change');

  const file = join(path, 'fixture.txt');
  writeFileSync(file, 'changed');
  assert.throws(clean, 'an unstaged owned change is not clean');
  assert.deepEqual(capturePreparedInput(record, paths).paths, ['fixture.txt']);
  git(path, 'add', 'fixture.txt');
  writeFileSync(file, 'approved base');
  assert.throws(clean, 'a staged-only owned change is not clean');
  git(path, 'reset', '-q', 'HEAD', '--', 'fixture.txt');
  writeFileSync(join(path, 'untracked.txt'), 'unapproved');
  assert.throws(clean, 'an untracked file is not clean');
  rmSync(join(path, 'untracked.txt'));
  assert.deepEqual(clean(), observed);
});

test('clean checkpoint stays bound to the exact active reporting request', { skip: process.platform !== 'win32' }, async t => {
  const { createPraxisMcpServer } = await import('@praxis/mcp');
  const { OperationalStore } = await import('@praxis/state');
  const { root, repo, path, record, anchor, cleanup } = prepareCheckpointCheckout();
  const storePath = join(root, 'operations.sqlite');
  const store = new OperationalStore(storePath);
  const evidence = new DatabaseSync(storePath, { readOnly: true });
  const board = new DatabaseSync(join(root, 'kanban.db'));
  const server = createPraxisMcpServer({ store, managedReporting: true, managedBoard: { home: root, slug: 'default' },
    grants: [{ principalId: 'principal_unrelated_fixture', tokenDigest: 'b'.repeat(64), taskIds: [], sessions: [], actionKinds: [] }] });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    evidence.close();
    board.close();
    store.close();
    cleanup();
  });
  const workspaceId = 'workspace_checkpoint';
  const foreignWorkspace = 'workspace_foreign_checkpoint';
  const foreign = mkdtempSync(join(tmpdir(), 'foreign-checkpoint-'));
  t.after(() => rmSync(foreign, { recursive: true, force: true, maxRetries: 3 }));
  for (const [id, folder] of [[foreignWorkspace, foreign], [workspaceId, root]]) {
    const workspace = { name: id, root: folder, kind: 'work', mode: 'existing' };
    store.workspaces.register(store.workspaces.beginPreparation(workspace), { ...workspace, schemaVersion: 1, id,
      onboarding: { discovery: 'ready', managerInit: 'skipped' } });
  }
  store.workspaces.registerRepositories(workspaceId, [{ path: repo, label: 'Fixture', alias: 'fixture',
    repositoryAnchor: record.source.repositoryAnchor, checkoutAnchor: record.source.repositoryAnchor,
    checkoutRootAnchor: anchor(repo), remoteKey: null }]);
  const [{ id: repositoryId, checkouts: [{ id: checkoutId }] }] = store.workspaces.repositoriesFor(workspaceId);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const profile = { name: 'fixture-worker', provider: 'fixture', model: 'fixture', identity: 'fixture' };
  const token = 'isolated-clean-checkpoint-managed-reporting-bearer';
  const task = { schemaVersion: 1, id: 'task_clean_checkpoint', title: 'Verify clean checked-out input' };
  const session = { schemaVersion: 1, id: 'session_clean_checkpoint', taskId: task.id };
  const requestId = 'event_delegate_clean_checkpoint';
  const actorId = 'principal_praxis_local_delegation';
  const action = { schemaVersion: 1, id: 'action_clean_checkpoint', kind: 'task.delegate', target: { kind: 'task', id: task.id } };
  const checkout = store.workspaces.registeredCheckout(workspaceId, repositoryId, checkoutId);
  const source = { ...record.source, workspaceId, repositoryId, checkoutId, path: repo, checkoutAnchor: checkout.checkoutAnchor,
    checkoutRootAnchor: checkout.checkoutRootAnchor, base: 'refs/heads/main' };
  const delegation = { workspaceId, taskId: task.id, sessionId: session.id, requestId, repositoryId, checkoutId,
    inputDigest: digest('clean fixture'), title: task.title, base: source.base, revision: source.revision,
    checkoutIdentity: digest(JSON.stringify(checkout)), ownedPaths: ['fixture.txt'], profile, brief: 'Verify the exact clean worktree.' };
  const mode = 'on_demand';
  const scopeDigest = digest(JSON.stringify(store.workerWorktrees.scopeDigestInput({ requestId, action, actorId },
    { ...delegation, assignee: profile.name }, task, session, source, 'default', mode, 1)));
  const card = 't_12345678';
  const worktree = { ...record, source, requestId, taskId: task.id, sessionId: session.id, scopeDigest, board: 'default',
    assignee: profile.name, preparation: 'ready', dispatch: 'unsubmitted', retention: 'active',
    projectReadiness: { mode, status: 'prepared', detail: 'Fixture ready', phases: [] } };
  store.recordTask(task);
  store.recordSession(session);
  store.managerDelegations.selectProfile(workspaceId, profile);
  store.managerDelegations.insert(delegation);
  const event = { schemaVersion: 1, occurredAt: '2026-12-05T00:00:00.000Z' };
  store.appendEvent({ ...event, id: requestId, kind: 'action.requested', subject: action.target,
    details: { type: 'action_request', action, actorId } });
  const approval = { schemaVersion: 1, id: 'approval_clean_checkpoint', actionId: action.id };
  for (const transition of [
    { stage: 'evaluation', value: { mode: 'approval', approval, scopeDigest, expiresAt: '2027-01-01T00:00:00.000Z' } },
    { stage: 'decision', value: { kind: 'approve', scopeDigest, approvalId: approval.id } },
    { stage: 'settlement', value: { outcome: 'resolved', native: { schemaVersion: 1, taskId: task.id, sessionId: session.id,
      status: 'queued', output: { availability: 'unavailable', reason: 'Output is still pending.' } } } },
  ]) store.appendEvent({ ...event, id: 'event_clean_' + transition.stage, kind: 'action.' + transition.stage,
    subject: { kind: 'action', id: action.id }, details: { type: 'action_lifecycle', requestId, actionId: action.id, transition } });
  assert(store.workerWorktrees.reserve(worktree));
  assert(store.workerWorktrees.reserveReporting(requestId, profile.identity, digest(token)));
  store.workerWorktrees.advance(store.workerWorktrees.find(record.id), { dispatch: 'queued', native: { taskId: card } });
  board.exec(`CREATE TABLE tasks (id, status, assignee, workspace_kind, workspace_path, current_run_id, claim_lock, claim_expires, worker_pid, idempotency_key);
    CREATE TABLE task_runs (id, task_id, status, outcome, ended_at, worker_pid, claim_lock);
    CREATE TABLE task_events (kind, task_id, run_id, payload);`);
  board.prepare(`INSERT INTO tasks VALUES (?, 'running', ?, 'dir', ?, 1, 'fixture-claim', NULL, NULL, ?)`).run(card, profile.name, path, record.id);
  board.prepare(`INSERT INTO task_runs VALUES (1, ?, 'running', NULL, NULL, NULL, 'fixture-claim')`).run(card);
  const endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  const capture = async () => (await (await fetch(endpoint, { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'capture_checkpoint', arguments: { sessionId: session.id, check: 'clean' },
    } }) })).json()).result.structuredContent;
  const clean = await capture();
  assert.deepEqual(clean, { kind: 'host_clean_observation', check: 'clean', sessionId: session.id, runId: '1',
    base: source.revision, digest: clean.digest, clean: true });
  assert.match(clean.digest, /^[0-9a-f]{64}$/);
  assert.equal(evidence.prepare('SELECT COUNT(*) AS count FROM worker_checkpoint').get().count, 0);

  store.workspaces.select(foreignWorkspace);
  assert.equal((await capture()).code, 'unavailable');
  store.workspaces.select(workspaceId);
  const duringAuthorityRead = async (change, at = 2) => {
    const find = store.managerDelegations.request.bind(store.managerDelegations);
    let reads = 0;
    const mocked = t.mock.method(store.managerDelegations, 'request', id => {
      if (++reads === at) change();
      return find(id);
    });
    try { return await capture(); }
    finally { mocked.mock.restore(); }
  };
  assert.equal((await duringAuthorityRead(() => board.exec('UPDATE tasks SET current_run_id=2; UPDATE task_runs SET id=2;'))).code, 'unavailable');
  board.exec('UPDATE tasks SET current_run_id=1; UPDATE task_runs SET id=1;');
  const file = join(path, 'fixture.txt');
  assert.equal((await duringAuthorityRead(() => writeFileSync(file, 'changed during native read'))).code, 'unavailable');
  writeFileSync(file, 'approved base');
  assert.deepEqual(await capture(), clean);
  assert.equal((await duringAuthorityRead(() => store.workerWorktrees.releaseReporting(requestId), 3)).code, 'forbidden');
  assert.equal((await fetch(endpoint, { method: 'HEAD', headers })).status, 401);
});

const command = fileURLToPath(new URL('../../scripts/praxis-worker-checks.mjs', import.meta.url));
function retention(receiptPath) {
  const journal = join(dirname(receiptPath),'scratch-retention.jsonl');
  const entries = readFileSync(journal,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(entries[0].status,'pending');
  assert.equal(entries.length,2);
  return entries[1];
}
function logicalBytes(path) {
  const info = lstatSync(path);
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  return readdirSync(path).reduce((total,child)=>total+logicalBytes(join(path,child)),0);
}
test('prepared checks build the exact commit outside source and reject invalid authority, refs and archive entries', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'wc-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const repo = join(root, 'repo'), managed = join(root, 'praxis'), id = 'a'.repeat(64);
  const source = join(managed, 'worktrees', 'worker_' + id), artifacts = join(managed, 'artifacts');
  mkdirSync(repo); mkdirSync(artifacts, { recursive: true });
  // Only mark the empty test directory. Query attributes independently of the Windows language.
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows','System32');
  const compressed = paths => {
    const values = execFileSync(join(system32,'WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',
        '$ErrorActionPreference="Stop"; foreach($p in ($env:PRAXIS_FIXTURE_PATHS | ConvertFrom-Json)) { [int](Get-Item -LiteralPath $p -Force).Attributes }'],
      {encoding:'utf8', windowsHide:true, env:{...process.env, PRAXIS_FIXTURE_PATHS:JSON.stringify(paths)}})
      .trim().split(/\r?\n/);
    assert.equal(values.length,paths.length);
    return values.map(value => {
      assert.match(value,/^\d+$/);
      return (Number(value) & 0x800) !== 0;
    });
  };
  const mark = spawnSync(join(system32,'compact.exe'),['/C','/Q'],{cwd:artifacts,windowsHide:true});
  const compressionSupported = mark.status === 0 && compressed([artifacts])[0];
  if (!compressionSupported) t.diagnostic('NTFS compression unavailable for the disposable artifacts folder.');
  const git = (cwd, ...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args], { cwd, encoding:'utf8' }).trim();
  git(repo,'init','-q');
  const build = `node build.cjs --isolated`;
  const project = {name:'praxis',version:'1.0.0',scripts:{test:build,typecheck:build,build},
    praxisPreparation:{browsers:['chromium'],headlessChromium:true}};
  writeFileSync(join(repo,'package.json'),JSON.stringify(project));
  writeFileSync(join(repo,'package-lock.json'), JSON.stringify({name:'praxis',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'praxis',version:'1.0.0'}}}));
  writeFileSync(join(repo,'.gitignore'),'dist/\n');
  writeFileSync(join(repo,'.node-version'),process.versions.node);
  writeFileSync(join(repo,'build.cjs'),"if(process.argv.includes('--isolated')) require('assert/strict').equal(process.env.PATHEXT,'.COM;.EXE;.BAT;.CMD'); require('fs').mkdirSync('dist',{recursive:true}); require('fs').writeFileSync('dist/out','built'); console.log('committed build');");
  const browserTest = 'apps/desktop/src/app/shell/fixture.browser.mjs';
  mkdirSync(join(repo, 'apps/desktop/src/app/shell'), { recursive: true });
  writeFileSync(join(repo, browserTest), 'throw Error("unqualified browser executed");\n');
  git(repo,'add','.'); git(repo,'commit','-qm','base'); git(repo,'worktree','add','-qb','praxis/worker/'+id,source);
  const revision = git(source,'rev-parse','HEAD');
  // Reproduce ordinary in-place build contamination in the disposable base checkout.
  execFileSync(process.execPath,['build.cjs'],{cwd:repo});
  assert.match(git(repo,'ls-files','--others','--ignored','--exclude-standard'),/dist\/out/);
  writeFileSync(join(source,'unexpected.txt'),'retain');
  writeFileSync(join(source,'build.cjs'),"throw Error('uncommitted source executed')");
  const run = (rev,...options) => spawnSync(process.execPath,[command,rev,...options],{cwd:source,encoding:'utf8'});
  const result = run(revision);
  assert.equal(result.status,0,result.stderr);
  const receipt = JSON.parse(readFileSync(result.stdout.trim(),'utf8'));
  assert.equal(receipt.revision,revision); assert.equal(receipt.status,'passed');
  assert.deepEqual(receipt.checks.map(x=>x.command),['npm ci','npm test','npm run typecheck','npm run build']);
  assert.match(readFileSync(receipt.checks[3].log,'utf8'),/committed build/);
  assert.equal(existsSync(join(dirname(result.stdout.trim()),'src')),false,'successful validation should reclaim isolated source');
  assert.equal(existsSync(join(source,'dist')),false); assert.equal(readFileSync(join(source,'unexpected.txt'),'utf8'),'retain');
  const resultPath = result.stdout.trim();
  const compacted = retention(resultPath);
  assert.deepEqual(compacted,{schemaVersion:1,status:'compacted',removed:['npm-cache','tmp','src'],pending:[]});
  for (const name of compacted.removed) assert.equal(existsSync(join(dirname(resultPath),name)),false);
  assert.ok(receipt.checks.every(({log})=>existsSync(log)));

  const kept = run(revision,'--keep-scratch');
  assert.equal(kept.status,0,kept.stderr);
  const keptPath = kept.stdout.trim();
  const keep = retention(keptPath);
  assert.deepEqual(keep,{schemaVersion:1,status:'retained',reason:'requested',removed:[],pending:['npm-cache','tmp','src']});
  assert.equal(readFileSync(join(dirname(keptPath),'src','dist','out'),'utf8'),'built');
  const keptScratch = keep.pending.reduce((bytes,name)=>bytes+logicalBytes(join(dirname(keptPath),name)),0);
  assert.ok(keptScratch > 0);
  const evidenceBytes = logicalBytes(dirname(resultPath));
  assert.ok(evidenceBytes > 0);
  t.diagnostic('Matched Windows runs: kept scratch ' + keptScratch + ' bytes, compacted scratch 0 bytes, retained evidence ' + evidenceBytes + ' bytes.');

  const denyRemoval = join(root,'deny-removal.mjs');
  writeFileSync(denyRemoval,`
    import files from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename,dirname } from 'node:path';
    const remove = files.rmSync;
    files.rmSync = (path,options) => {
      if (basename(path)==='tmp' && basename(dirname(path)).startsWith('checks-')) {
        throw Object.assign(new Error('Fixture denies tmp deletion'),{code:'EPERM'});
      }
      return remove(path,options);
    };
    syncBuiltinESMExports();
  `);
  const partial = spawnSync(process.execPath,['--import',pathToFileURL(denyRemoval).href,command,revision],{cwd:source,encoding:'utf8'});
  assert.equal(partial.status,0,partial.stderr);
  const partialPath = partial.stdout.trim();
  assert.equal(JSON.parse(readFileSync(partialPath,'utf8')).status,'passed');
  assert.deepEqual(retention(partialPath),
    {schemaVersion:1,status:'incomplete',reason:'scratch-removal-failed',removed:['npm-cache'],pending:['tmp','src']});
  assert.equal(existsSync(join(dirname(partialPath),'npm-cache')),false);
  assert.equal(readFileSync(join(dirname(partialPath),'src','dist','out'),'utf8'),'built');
  assert.ok(existsSync(join(dirname(partialPath),'tmp')));
  assert.ok(receipt.checks.every(({log})=>existsSync(log)));

  const { checkpointInput } = await import('../../packages/mcp/src/worker-checkpoint.ts');
  const capture = () => checkpointInput(source,new Map(),undefined,undefined,['.praxis-playwright']).digest;
  writeFileSync(join(source,'build.cjs'),"console.log('captured build')");
  const checkpoint = run(revision,'--checkpoint','d'.repeat(64),capture());
  assert.equal(checkpoint.status,0,checkpoint.stderr);
  assert.equal(retention(checkpoint.stdout.trim()).status,'compacted');
  assert.equal(JSON.parse(readFileSync(checkpoint.stdout.trim(),'utf8')).kind,'worker_outcome');

  const privateDir = join(root,'operator-private');
  mkdirSync(privateDir);
  writeFileSync(join(privateDir,'keep.txt'),'keep operator files');
  writeFileSync(join(source,'build.cjs'),`
    const fs = require('node:fs');
    const { join,dirname } = require('node:path');
    if (process.env.npm_lifecycle_event === 'build') {
      fs.symlinkSync(${JSON.stringify(privateDir)},join(process.cwd(),'linked'), 'junction');
      fs.writeFileSync(join(dirname(process.cwd()),'operator-note.txt'),'keep unrelated artifact');
    }
  `);
  const linked = run(revision,'--checkpoint','d'.repeat(64),capture());
  assert.equal(linked.status,0,linked.stderr);
  const linkedPath = linked.stdout.trim();
  assert.equal(retention(linkedPath).status,'compacted');
  assert.equal(readFileSync(join(dirname(linkedPath),'operator-note.txt'),'utf8'),'keep unrelated artifact');
  assert.equal(readFileSync(join(privateDir,'keep.txt'),'utf8'),'keep operator files');

  writeFileSync(join(source,'build.cjs'),`
    const fs = require('node:fs');
    if (process.env.npm_lifecycle_event === 'build') {
      const tmp = process.env.TMP;
      fs.renameSync(tmp,tmp+'-before');
      fs.symlinkSync(${JSON.stringify(privateDir)},tmp,'junction');
    }
  `);
  const redirected = run(revision,'--checkpoint','d'.repeat(64),capture());
  assert.equal(redirected.status,0,redirected.stderr);
  const redirectedPath = redirected.stdout.trim();
  assert.deepEqual(retention(redirectedPath),
    {schemaVersion:1,status:'retained',reason:'ownership-unverified',removed:[],pending:['npm-cache','tmp','src']});
  for (const name of ['npm-cache','tmp','src','tmp-before']) assert.ok(existsSync(join(dirname(redirectedPath),name)));
  assert.equal(readFileSync(join(privateDir,'keep.txt'),'utf8'),'keep operator files');

  writeFileSync(join(source,'build.cjs'),'process.exitCode=41');
  const failedWorkspace = run(revision,'--checkpoint','d'.repeat(64),capture());
  assert.notEqual(failedWorkspace.status,0);
  const failedPath = failedWorkspace.stdout.trim();
  assert.equal(JSON.parse(readFileSync(failedPath,'utf8')).status,'failed');
  assert.equal(retention(failedPath).reason,'verification-failed');
  for (const name of ['npm-cache','tmp','src']) assert.ok(existsSync(join(dirname(failedPath),name)));
  // A native request on a JS-only checkout must fail with a retained qualification receipt.
  const native = spawnSync(process.execPath,[command,revision,'--native'],{cwd:source,encoding:'utf8'});
  assert.notEqual(native.status,0);
  assert.ok(native.stdout.trim(), 'native qualification failure must retain a receipt');
  const nativeReceipt = JSON.parse(readFileSync(native.stdout.trim(),'utf8'));
  assert.equal(nativeReceipt.revision,revision);
  assert.equal(nativeReceipt.status,'failed');
  assert.ok(existsSync(join(dirname(native.stdout.trim()),'src')));
  assert.equal(nativeReceipt.cause,'rust-pin-missing');
  assert.ok(nativeReceipt.repair);
  const browser = spawnSync(process.execPath,[command,revision,'--browser',browserTest],{cwd:source,encoding:'utf8'});
  assert.equal(browser.status,1);
  assert.ok(browser.stdout.trim(), 'a missing qualified browser must retain a receipt');
  const browserReceipt = JSON.parse(readFileSync(browser.stdout.trim(),'utf8'));
  assert.equal(browserReceipt.revision,revision);
  assert.equal(browserReceipt.cause,'browser-cache-unavailable');
  assert.ok(existsSync(join(dirname(browser.stdout.trim()),'src')));
  assert.deepEqual(browserReceipt.checks,[]);
  const unapproved = spawnSync(process.execPath,[command,revision,'--browser','tests/fixture.browser.mjs'],{cwd:source,encoding:'utf8'});
  assert.notEqual(unapproved.status,0);
  assert.equal(unapproved.stdout,'');
  // Simulate an edit to the approved draft while a staged command is failing.
  mkdirSync(join(source,'.praxis-playwright'));
  const marker = join(source,'unexpected.txt');
  writeFileSync(join(source,'build.cjs'),
    `require('fs').writeFileSync(${JSON.stringify(marker)},'next draft'); process.exitCode = 1;`);
  const { digest } = checkpointInput(source,new Map(),undefined,undefined,['.praxis-playwright']);
  const stale = spawnSync(process.execPath,[command,revision,'--checkpoint','d'.repeat(64),digest,'--browser',browserTest],
    {cwd:source,encoding:'utf8'});
  assert.equal(stale.status,1,stale.stderr);
  assert.equal(readFileSync(marker,'utf8'),'next draft');
  const staleReceipt = JSON.parse(readFileSync(stale.stdout.trim(),'utf8'));
  assert.equal(staleReceipt.cause,'browser-capture-stale');
  assert.deepEqual(staleReceipt.checks.map(({id,exitCode})=>[id,exitCode]),[['install',0],['build',1]]);
  // A prepared cache has no authority once the captured manifest drops headless Chromium.
  delete project.praxisPreparation;
  writeFileSync(join(source,'package.json'),JSON.stringify(project));
  const absentProfile = checkpointInput(source,new Map(),undefined,undefined,['.praxis-playwright']);
  const unauthorized = spawnSync(process.execPath,[command,revision,'--checkpoint','d'.repeat(64),absentProfile.digest,
    '--browser',browserTest],{cwd:source,encoding:'utf8'});
  assert.equal(unauthorized.status,1,unauthorized.stderr);
  const unauthorizedReceipt = JSON.parse(readFileSync(unauthorized.stdout.trim(),'utf8'));
  assert.equal(unauthorizedReceipt.cause,'browser-profile-unavailable');
  assert.deepEqual(unauthorizedReceipt.checks,[]);
  for (const extra of [['--native','C:/other'],['cargo test'],['--output'],['--compact-native-scratch'],
    ['--browser',browserTest,'--compact-native-scratch'],['--native','--keep-scratch','--compact-native-scratch']]) {
    const invalid = spawnSync(process.execPath,[command,revision,...extra],{cwd:source,encoding:'utf8'});
    assert.notEqual(invalid.status,0); assert.equal(invalid.stdout,'');
  }
  mkdirSync(join(source,'apps/desktop/src-tauri'),{recursive:true});

  const pin = 'apps/desktop/src-tauri/rust-toolchain.toml';
  writeFileSync(join(source,pin),'[toolchain]\nchannel = "1.100.0"\n');
  git(source,'add',pin); git(source,'commit','-qm','desktop pin','--',pin);
  const retryRevision = git(source,'rev-parse','HEAD');
  const failed = () => spawnSync(process.execPath,[command,retryRevision,'--native'],{
    cwd:source, encoding:'utf8', env:{...process.env,RUSTUP_HOME:join(root,'not-installed')},
  });
  const first = failed(), retry = failed();
  assert.equal(first.status,1); assert.equal(retry.status,1); assert.notEqual(first.stdout,retry.stdout);
  for (const attempt of [first,retry]) {
    const r = JSON.parse(readFileSync(attempt.stdout.trim(),'utf8'));
    assert.equal(r.revision,retryRevision); assert.equal(r.cause,'rust-toolchain-unavailable');
    assert.match(r.repair,/Provision Rustup 1\.100\.0/); assert.deepEqual(r.checks,[]);
    assert.ok(!JSON.stringify(r).includes('not-installed'));
  }
  assert.notEqual(run('HEAD').status,0); assert.notEqual(run('0'.repeat(40)).status,0);
  renameSync(artifacts, artifacts+'-real'); symlinkSync(artifacts+'-real',artifacts,'junction');
  assert.notEqual(run(retryRevision).status,0); rmSync(artifacts); renameSync(artifacts+'-real', artifacts);
  // Git can represent symlinks even when the host cannot create one.
  git(source,'update-index','--add','--cacheinfo',`120000,${git(source,'rev-parse','HEAD:build.cjs')},unsafe`);
  git(source,'commit','-qm','unsupported entry'); assert.notEqual(run(git(source,'rev-parse','HEAD')).status,0);
  if (compressionSupported) {
    const [parent,src,tmp,cache] = compressed([artifacts,...['src','tmp','npm-cache'].map(name => join(dirname(keptPath),name))]);
    assert.equal(parent,true,'fixture artifacts parent remains compressed');
    assert.deepEqual([src,tmp,cache],[false,false,false],'fresh scratch must not inherit compression');
  }
});


test('opt-in native checks compact only new Cargo scratch after a successful Windows run',
  { skip: process.platform !== 'win32' || process.env.PRAXIS_NATIVE_SCRATCH_LIVE !== '1' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'native-scratch-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const repo = join(root, 'repo'), managed = join(root, 'praxis'), id = 'a'.repeat(64);
  const source = join(managed, 'worktrees', 'worker_' + id), artifacts = join(managed, 'artifacts');
  const historical = join(artifacts, 'checks-historical');
  const outside = join(root, 'operator-private');
  for (const path of [repo, outside, join(historical,'target'), join(historical,'cargo-home'),
    join(repo,'apps/desktop/src-tauri/src'), join(repo,'apps/desktop/scripts'), join(repo,'scripts')]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(historical,'target','old-build'),'old compiled output');
  writeFileSync(join(historical,'cargo-home','old-cache'),'old downloaded file');
  writeFileSync(join(historical,'receipt.json'),'historical receipt');
  writeFileSync(join(outside,'keep'),'operator content');
  writeFileSync(join(repo,'.node-version'),process.versions.node);
  writeFileSync(join(repo,'package.json'),JSON.stringify({
    name:'praxis', version:'1.0.0', scripts:{ 'build:desktop':'node --version' },
  }));
  writeFileSync(join(repo,'package-lock.json'),JSON.stringify({
    name:'praxis', version:'1.0.0', lockfileVersion:3, packages:{ '':{name:'praxis',version:'1.0.0'} },
  }));
  const crate = join(repo,'apps/desktop/src-tauri');
  writeFileSync(join(crate,'Cargo.toml'),'[package]\nname = "scratch-fixture"\nversion = "0.1.0"\nedition = "2024"\n');
  writeFileSync(join(crate,'Cargo.lock'),'version = 4\n\n[[package]]\nname = "scratch-fixture"\nversion = "0.1.0"\n');
  writeFileSync(join(crate,'rust-toolchain.toml'),'[toolchain]\nchannel = "1.100.0"\n');
  writeFileSync(join(crate,'src/lib.rs'),
    '#[test]\nfn cargo_uses_the_owned_target() {\n    let target = std::env::var("CARGO_TARGET_DIR").unwrap();\n    assert!(target.ends_with("target"));\n}\n');
  const toolchain = new URL('../../scripts/praxis-worker-native-toolchain.ps1',import.meta.url);
  writeFileSync(join(repo,'scripts/praxis-worker-native-toolchain.ps1'),readFileSync(toolchain));
  writeFileSync(join(repo,'apps/desktop/scripts/ipc-bindings.mjs'),`
    import { readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    if (process.argv[2] === 'test-drift') {
      const mode = readFileSync(new URL('../../../scratch-mode.txt', import.meta.url), 'utf8');
      const target = process.env.CARGO_TARGET_DIR;
      writeFileSync(join(dirname(target), 'other-scratch'), 'keep unrelated new scratch');
      if (mode === 'fail') process.exitCode = 17;
      if (mode === 'replace') {
        renameSync(target, target + '-displaced');
        symlinkSync(${JSON.stringify(outside)}, target, 'junction');
      }
    }
  `);
  const git = (cwd, ...args) => execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],
    { cwd, encoding:'utf8' }).trim();
  writeFileSync(join(repo,'scratch-mode.txt'),'pass');
  git(repo,'init','-q');
  git(repo,'add','.');
  git(repo,'commit','-qm','native fixture');
  git(repo,'worktree','add','-qb','praxis/worker/'+id,source);

  function run(mode, ...flags) {
    const path = join(source,'scratch-mode.txt');
    if (readFileSync(path,'utf8') !== mode) {
      writeFileSync(path,mode);
      git(source,'commit','-qm',mode,'--','scratch-mode.txt');
    }
    const rev = git(source,'rev-parse','HEAD');
    const result = spawnSync(process.execPath,[command,rev,'--native',...flags],{cwd:source,encoding:'utf8'});
    return { result, rev, receiptPath:result.stdout.trim() };
  }
  const compact = '--compact-native-scratch';
  const successful = run('pass',compact);
  const formatLog = successful.receiptPath && join(dirname(successful.receiptPath),'native-format.log');
  assert.equal(successful.result.status,0,successful.result.stderr +
    (formatLog && existsSync(formatLog) ? readFileSync(formatLog,'utf8') : ''));
  const compactedRun = dirname(successful.receiptPath);
  const passed = JSON.parse(readFileSync(successful.receiptPath,'utf8'));
  assert.equal(passed.status,'passed');
  assert.equal(passed.revision,successful.rev);
  assert.equal(passed.toolchain.rust,'1.100.0');
  assert.ok(passed.checks.every(({log})=>existsSync(join(compactedRun,log))));
  assert.match(readFileSync(join(compactedRun,'native-tests.log'),'utf8'), /cargo_uses_the_owned_target.*ok/);
  const compacted = retention(successful.receiptPath);
  const cargoScratch = ['target','cargo-home'];
  assert.equal(compacted.status,'compacted');
  assert.deepEqual(compacted.removed,cargoScratch);
  assert.deepEqual(compacted.pending,[]);
  assert.deepEqual(compacted.targets.map(({name})=>name),cargoScratch);
  for (const target of compacted.targets) assert.match(target.identity,/^[0-9]+\/[0-9]+\/[0-9]+$/);
  for (const name of cargoScratch) assert.equal(existsSync(join(compactedRun,name)),false);
  for (const name of ['src','tmp','other-scratch','native-qualification.log']) assert.ok(existsSync(join(compactedRun,name)));

  const defaults = run('pass');
  assert.equal(defaults.result.status,0,defaults.result.stderr);
  const defaultRun = dirname(defaults.receiptPath);
  assert.equal(existsSync(join(defaultRun,'scratch-retention.jsonl')),false);
  for (const name of cargoScratch) assert.ok(existsSync(join(defaultRun,name)));

  const kept = run('pass',compact,'--keep-scratch');
  assert.equal(kept.result.status,0,kept.result.stderr);
  assert.equal(retention(kept.receiptPath).reason,'requested');
  for (const name of cargoScratch) assert.ok(existsSync(join(dirname(kept.receiptPath),name)));

  const failed = run('fail',compact);
  assert.equal(failed.result.status,1,failed.result.stderr);
  assert.equal(JSON.parse(readFileSync(failed.receiptPath,'utf8')).cause,'native-ipc-drift-failed');
  assert.equal(retention(failed.receiptPath).reason,'verification-failed');
  for (const name of cargoScratch) assert.ok(existsSync(join(dirname(failed.receiptPath),name)));

  const replaced = run('replace',compact);
  assert.equal(replaced.result.status,0,replaced.result.stderr);
  assert.equal(retention(replaced.receiptPath).reason,'ownership-unverified');
  assert.ok(existsSync(join(dirname(replaced.receiptPath),'target-displaced')));
  assert.ok(existsSync(join(dirname(replaced.receiptPath),'cargo-home')));
  assert.equal(readFileSync(join(outside,'keep'),'utf8'),'operator content');

  assert.equal(readFileSync(join(historical,'receipt.json'),'utf8'),'historical receipt');
  assert.equal(readFileSync(join(historical,'target','old-build'),'utf8'),'old compiled output');
  assert.equal(readFileSync(join(historical,'cargo-home','old-cache'),'utf8'),'old downloaded file');
  assert.ok(existsSync(join(source,'apps/desktop/src-tauri/src/lib.rs')));
});
