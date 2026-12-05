import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, readdirSync, symlinkSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

test('captured input binds approved changed bytes and refuses source drift', {skip: process.platform !== 'win32'}, async t => {
  const { checkpointInput } = await import('../packages/mcp/src/worker-checkpoint.ts');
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

const command = fileURLToPath(new URL('../scripts/praxis-worker-checks.mjs', import.meta.url));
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
  const compact = retention(resultPath);
  assert.deepEqual(compact,{schemaVersion:1,status:'compacted',removed:['npm-cache','tmp','src'],pending:[]});
  for (const name of compact.removed) assert.equal(existsSync(join(dirname(resultPath),name)),false);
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

  const { checkpointInput } = await import('../packages/mcp/src/worker-checkpoint.ts');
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
  for (const extra of [['--native','C:/other'],['cargo test'],['--output']]) {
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
});
