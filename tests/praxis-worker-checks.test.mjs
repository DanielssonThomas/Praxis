import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const command = fileURLToPath(new URL('../scripts/praxis-worker-checks.mjs', import.meta.url));
test('prepared checks build the exact commit outside source and reject invalid authority, refs and archive entries', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'wc-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const repo = join(root, 'repo'), managed = join(root, 'praxis'), id = 'a'.repeat(64);
  const source = join(managed, 'worktrees', 'worker_' + id), artifacts = join(managed, 'artifacts');
  mkdirSync(repo); mkdirSync(artifacts, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args], { cwd, encoding:'utf8' }).trim();
  git(repo,'init','-q');
  const build = `node build.cjs`;
  writeFileSync(join(repo,'package.json'), JSON.stringify({name:'praxis',version:'1.0.0',scripts:{test:build,typecheck:build,build}}));
  writeFileSync(join(repo,'package-lock.json'), JSON.stringify({name:'praxis',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'praxis',version:'1.0.0'}}}));
  writeFileSync(join(repo,'.gitignore'),'dist/\n');
  writeFileSync(join(repo,'.node-version'),process.versions.node);
  writeFileSync(join(repo,'build.cjs'),"require('fs').mkdirSync('dist',{recursive:true}); require('fs').writeFileSync('dist/out','built'); console.log('committed build');");
  git(repo,'add','.'); git(repo,'commit','-qm','base'); git(repo,'worktree','add','-qb','praxis/worker/'+id,source);
  const revision = git(source,'rev-parse','HEAD');
  // Reproduce ordinary in-place build contamination in the disposable base checkout.
  execFileSync(process.execPath,['build.cjs'],{cwd:repo});
  assert.match(git(repo,'ls-files','--others','--ignored','--exclude-standard'),/dist\/out/);
  writeFileSync(join(source,'unexpected.txt'),'retain');
  writeFileSync(join(source,'build.cjs'),"throw Error('uncommitted source executed')");
  const run = rev => spawnSync(process.execPath,[command,rev],{cwd:source,encoding:'utf8'});
  const result = run(revision);
  assert.equal(result.status,0,result.stderr);
  const receipt = JSON.parse(readFileSync(result.stdout.trim(),'utf8'));
  assert.equal(receipt.revision,revision); assert.equal(receipt.status,'passed');
  assert.deepEqual(receipt.checks.map(x=>x.command),['npm ci','npm test','npm run typecheck','npm run build']);
  assert.match(readFileSync(receipt.checks[3].log,'utf8'),/committed build/);
  assert.equal(existsSync(join(source,'dist')),false); assert.equal(readFileSync(join(source,'unexpected.txt'),'utf8'),'retain');
  assert.notEqual(run('HEAD').status,0); assert.notEqual(run('0'.repeat(40)).status,0);
  renameSync(artifacts, artifacts+'-real'); symlinkSync(artifacts+'-real',artifacts,'junction');
  assert.notEqual(run(revision).status,0); rmSync(artifacts); renameSync(artifacts+'-real', artifacts);
  // Git can represent symlinks even when the host cannot create one.
  git(source,'update-index','--add','--cacheinfo',`120000,${git(source,'rev-parse','HEAD:build.cjs')},unsafe`);
  git(source,'commit','-qm','unsupported entry'); assert.notEqual(run(git(source,'rev-parse','HEAD')).status,0);
});
