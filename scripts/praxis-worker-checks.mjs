// Fixed Windows prepared-worker check path. No caller-supplied output path or shell commands.
import assert from 'node:assert/strict';
import { checkpointInput } from '../packages/mcp/src/worker-checkpoint.ts';
import { desktopBrowserSelector, runBrowser } from './worker/browser-checks.mjs';
import { nativeCargoScratch, runNative } from './praxis-worker-native-checks.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

const source = process.cwd(), revision = process.argv[2];
const system = process.env.SystemRoot ?? 'C:\\Windows';
const programFiles = process.env.ProgramFiles ?? resolve(system, '..', 'Program Files');
const gitDir = join(programFiles, 'Git', 'cmd');
const env = { PATHEXT:'.COM;.EXE;.BAT;.CMD', SystemRoot: system, ComSpec: join(system,'System32','cmd.exe'), ProgramFiles: programFiles,
  PATH: [dirname(process.execPath), gitDir, join(system,'System32'), system, join(system,'System32','WindowsPowerShell','v1.0')].join(';') };
const git = (...args) => execFileSync(join(gitDir,'git.exe'), ['--no-replace-objects',...args], {cwd:source, windowsHide:true,
  env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'}, encoding:'utf8'}).trimEnd();
function directory(path) {
  assert.equal(relative(path,realpathSync.native(path)), '', 'Redirected directory');
  for (let p = path; dirname(p) !== p; p = dirname(p)) assert.ok(lstatSync(p).isDirectory(), 'Not a plain directory');
}
function directoryIdentity(path) {
  directory(path);
  const info = lstatSync(path,{bigint:true});
  assert.ok(info.ino,'Directory identity is unavailable');
  return [info.dev,info.ino,info.birthtimeNs].join('/');
}
function compactScratch(run, scratch, owned) {
  const names = scratch.map(({name}) => name);
  const removed = [];
  const requireTarget = ({name,path,identity}) => {
    owned();
    assert.equal(relative(run,path),name,'Scratch is outside the check run');
    assert.equal(directoryIdentity(path),identity,'Scratch directory replaced');
  };
  try { scratch.forEach(requireTarget); }
  catch { return {status:'retained',reason:'ownership-unverified',removed,pending:names}; }
  try {
    for (const entry of scratch) {
      requireTarget(entry);
      rmSync(entry.path,{recursive:true});
      removed.push(entry.name);
    }
    return {status:'compacted',removed,pending:[]};
  } catch {
    return {status:'incomplete',reason:'scratch-removal-failed',removed,pending:names.filter(name=>!removed.includes(name))};
  }
}
function recordScratchRetention(run, scratch, outcome, scope) {
  const fd = openSync(join(run,'scratch-retention.jsonl'),'wx');
  const append = entry => {
    writeFileSync(fd,JSON.stringify({schemaVersion:1,...scope,...entry})+'\n');
    fsyncSync(fd);
  };
  try {
    append({status:'pending',removed:[],pending:scratch.map(({name})=>name)});
    append(outcome());
  } finally { closeSync(fd); }
}
function head() {
  assert.equal(git('rev-parse','HEAD'),revision,'Revision must be the current local commit');
  assert.equal(git('symbolic-ref','--short','HEAD'),'praxis/worker/'+basename(source).slice(7));
}

// Read Git's length-framed blob archive rather than extracting tar paths or applying checkout filters.
// This also preserves files marked export-ignore/export-subst. Only ordinary portable files are supported.
function materialize(build) {
  const tree = git('ls-tree','-rz','--full-tree',revision);
  assert.ok(tree.endsWith('\0'));
  const files = tree.slice(0,-1).split('\0').map(row => {
    const entry = /^(100644|100755) blob ([a-f0-9]{40})\t([^\r\n]+)$/.exec(row);
    assert.ok(entry,'Unsupported archive entry');
    const [, , id, path] = entry;
    for (const part of path.split('/')) assert.ok(/^[A-Za-z0-9_.@+ -]+$/.test(part) && !/[. ]$/.test(part) &&
      !/^(?:\.git|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part), 'Unsafe archive path');
    return {id,path};
  });
  const data = execFileSync(join(gitDir,'git.exe'),['--no-replace-objects','cat-file','--batch'],{cwd:source,
    env:{...env,GIT_CONFIG_GLOBAL:'NUL',GIT_CONFIG_NOSYSTEM:'1'},windowsHide:true,input:files.map(x=>x.id+'\n').join(''),maxBuffer:64*1024*1024});
  let pos = 0;
  for (const {id,path} of files) {
    const end = data.indexOf(10,pos); assert.ok(end>=pos);
    const match = /^([a-f0-9]{40}) blob (\d+)$/.exec(data.toString('ascii',pos,end));
    assert.equal(match?.[1],id); const size = Number(match[2]);
    const blob = data.subarray(end+1,end+1+size); pos = end+1+size;
    assert.equal(data[pos++],10);
    assert.equal(createHash('sha1').update(`blob ${size}\0`).update(blob).digest('hex'),id);
    const dest = join(build,path); mkdirSync(dirname(dest),{recursive:true}); writeFileSync(dest,blob,{flag:'wx'});
  }
  assert.equal(pos,data.length);
}

async function run() {
  assert.ok(process.platform==='win32' && /^[A-Z]:\\/i.test(source), 'Use a prepared local Windows worktree');
  const options = process.argv.slice(3);
  const keepScratch = options.at(-1) === '--keep-scratch';
  if (keepScratch) options.pop();
  const compactNative = options.at(-1) === '--compact-native-scratch';
  if (compactNative) options.pop();
  const browser = options.at(-2) === '--browser';
  const selector = browser ? options.pop() : undefined;
  if (browser) {
    options.pop();
    assert.ok(desktopBrowserSelector(selector), 'Select one desktop .browser.mjs file under apps/desktop/src/app');
  }
  const native = !browser && options.length === 1 && options[0] === '--native';
  const checkpoint = options.length === 3 && options[0] === '--checkpoint';
  assert.ok(!compactNative || native, 'Use --compact-native-scratch only after --native');
  assert.ok(native || checkpoint || options.length === 0, 'Expected a full revision, optionally --native [--compact-native-scratch] or --checkpoint <capture-id> <input-digest>, an optional --browser <desktop-test>, and an optional final --keep-scratch');
  assert.match(revision,/^[0-9a-f]{40}$/);
  const [, captureId, digest] = options;
  if (checkpoint) { assert.match(captureId,/^[0-9a-f]{64}$/); assert.match(digest,/^[0-9a-f]{64}$/); }
  directory(source); assert.match(basename(source),/^worker_[0-9a-f]{64}$/);
  const parent = dirname(source), managed = dirname(parent);
  assert.equal(basename(parent),'worktrees'); assert.equal(basename(managed),'praxis');
  assert.ok(lstatSync(join(source,'.git')).isFile()); assert.equal(relative(source,git('rev-parse','--show-toplevel')),'');
  const admin = git('rev-parse','--absolute-git-dir'); directory(admin);
  assert.equal(relative(join(source,'.git'),readFileSync(join(admin,'gitdir'),'utf8').trim()),'','Mismatched worktree registration');
  head();
  const root = join(managed,'artifacts'); directory(root);
  assert.equal(lstatSync(root,{bigint:true}).dev,lstatSync(source,{bigint:true}).dev,'Artifacts must share the worktree volume');
  const rootIdentity = directoryIdentity(root);
  const run = mkdtempSync(join(root,'checks-'));
  const identity = directoryIdentity(run);
  const owned = () => {
    assert.equal(directoryIdentity(root),rootIdentity,'Validation artifacts root replaced');
    assert.equal(directoryIdentity(run),identity,'Validation directory replaced');
  };
  const build = join(run,'src'), tmp = join(run,'tmp'), npmCache = join(run,'npm-cache'), receiptPath = join(run,'receipt.json');
  let scratch;
  const identifyScratch = names => names.map(name => {
    const path = join(run,name);
    return {name,path,identity:directoryIdentity(path)};
  });
  const receipt = { revision, ...(checkpoint && {kind:'worker_outcome', captureId, digest}),
    ...(browser && {mode:'browser', selector}), status:'failed', checks:[] };
  const guard = () => { owned(); directory(build); directory(tmp); head(); };
  const capture = copy => {
    try {
      const actual = checkpointInput(source,new Map(),undefined,copy,['node_modules','.praxis-playwright']);
      assert.equal(actual.digest,digest,'Worker source differs from the host capture');
    } catch (error) {
      if (browser) Object.assign(receipt, { cause: 'browser-capture-stale',
        repair: 'Capture the current approved draft before retrying this isolated check.' });
      throw error;
    }
  };
  try {
    // Set the default only on this new empty run. With no file operands or
    // recursion, compact never applies the change to a previous run or its parent.
    owned();
    spawnSync(join(system,'System32','compact.exe'), ['/U','/Q'], {
      cwd:run, env, windowsHide:true, stdio:'ignore', timeout:5_000,
    });
    // Unsupported volumes keep their default. Identity checks remain mandatory.
    owned();
    mkdirSync(build); mkdirSync(tmp);
    if (compactNative) {
      const names = Object.values(nativeCargoScratch);
      for (const name of names) mkdirSync(join(run,name));
      scratch = identifyScratch(names);
    } else if (!native && !browser) {
      mkdirSync(npmCache);
      scratch = identifyScratch(['npm-cache','tmp','src']);
    }
    if (checkpoint) {
      capture((path,data)=>{
        const dest=join(build,path); mkdirSync(dirname(dest),{recursive:true}); writeFileSync(dest,data,{flag:'wx'});
      });
      assert.equal(checkpointInput(build,new Map()).digest,digest,'Sibling input differs from host capture');
    } else materialize(build);
    assert.equal(readFileSync(join(build,'.node-version'),'utf8').trim(),process.versions.node,'Use the pinned Node release');
    assert.equal(JSON.parse(readFileSync(join(build,'package.json'),'utf8')).name,'praxis');
    const npm = resolve(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
    // Windows resolves LocalApplicationData only if the isolated profile folder exists.
    const localAppData = join(tmp, 'AppData', 'Local');
    mkdirSync(localAppData, { recursive: true });
    // The bundled Node has npm's CLI but no sibling npm.cmd. Supply a fixed launcher
    // for package scripts that invoke npm recursively, without consulting the host PATH.
    const npmBin = join(tmp,'npm-bin'); mkdirSync(npmBin);
    writeFileSync(join(npmBin,'npm.cmd'), '@"%PRAXIS_CHECK_NODE%" "%PRAXIS_CHECK_NPM%" %*\r\n', {flag:'wx'});
    const childEnv = {...env, PATH:npmBin+';'+env.PATH, PRAXIS_CHECK_NODE:process.execPath, PRAXIS_CHECK_NPM:npm,
      CI:'true', HOME:tmp, USERPROFILE:tmp, LOCALAPPDATA:localAppData, APPDATA:tmp, TEMP:tmp,TMP:tmp,TMPDIR:tmp,
      npm_config_cache:npmCache,npm_config_userconfig:join(tmp,'user.npmrc'),npm_config_globalconfig:join(tmp,'global.npmrc')};
    if (native) runNative({build, run, childEnv, receipt, directory, guard});
    else if (browser) {
      try {
        await runBrowser({source, build, run, npm, childEnv, receipt, selector, directory, guard});
      } finally {
        if (checkpoint) capture();
      }
    }
    else for (const args of [['ci'],['test'],['run','typecheck'],['run','build']]) {
      guard(); const log = join(run,args.at(-1)+'.log'), fd = openSync(log,'wx');
      let result;
      try { result=spawnSync(process.execPath,[npm,...args],{cwd:build,env:childEnv,stdio:['ignore',fd,fd],windowsHide:true}); }
      finally { closeSync(fd); }
      receipt.checks.push({command:['npm',...args].join(' '),exitCode:result.status,log});
      assert.equal(result.status,0,`Check failed; see ${log}`);
    }
    head(); receipt.status='passed';
  } finally {
    owned();
    writeFileSync(receiptPath,JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
    if (scratch) {
      const scope = compactNative ? { mode:'native', revision, rootIdentity, runIdentity:identity,
        targets:scratch.map(({name,identity})=>({name,identity})) } : undefined;
      try {
        recordScratchRetention(run,scratch,() => {
          if (receipt.status === 'passed' && !keepScratch) return compactScratch(run,scratch,owned);
          const reason = receipt.status === 'passed' ? 'requested' : 'verification-failed';
          return {status:'retained',reason,removed:[],pending:scratch.map(({name})=>name)};
        },scope);
      } catch {
        console.warn('Could not write scratch retention evidence. The verification receipt is available.');
      }
    }
    console.log(receiptPath);
  }
}
try { await run(); } catch(error) { console.error(error.message); process.exitCode=1; }
