// Read-only capture. Never load a worker module, run a hook, or launch a check here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { OperationalStore } from '@praxis/state';
type WorkerWorktreeRecord = Parameters<OperationalStore['workerWorktrees']['reserve']>[0];

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function plain(path: string) {
  if (process.platform === 'win32') assert(/^[a-z]:\\/i.test(path));
  const parents: string[]=[];
  for (let p = path; p !== dirname(p); p = dirname(p)) parents.push(p);
  for (const p of parents.reverse()) assert(lstatSync(p).isDirectory());
  assert.equal(relative(path, realpathSync.native(path)), '');
}
function anchor(path: string) {
  plain(path); const s = lstatSync(path,{bigint:true}); assert(s.ino);
  return hash([s.dev,s.ino,s.birthtimeNs].join('/'));
}
function bytes(path: string, limit: number) {
  const s = lstatSync(path,{bigint:true}); assert(s.isFile() && s.nlink === 1n && s.size <= BigInt(limit));
  const fd = openSync(path,'r');
  try {
    const same = () => { const f = fstatSync(fd,{bigint:true}); assert(f.ino === s.ino && f.dev === s.dev && f.size === s.size && f.ctimeNs === s.ctimeNs && f.mtimeNs === s.mtimeNs); };
    same(); const data = Buffer.alloc(Number(s.size));
    for (let i=0;i<data.length;) { const n=readSync(fd,data,i,data.length-i,i); assert(n); i+=n; }
    same(); return data;
  } finally { closeSync(fd); }
}
function portable(part: string) {
  return /^[a-z0-9_@.+ -]{1,160}$/i.test(part) && !/[. ]$/.test(part) && !/^(?:\.git|aux|con|prn|nul|com\d|lpt\d)(?:\.|$)/i.test(part);
}
type Copy = (path: string, data: Buffer) => void;
export function checkpointInput(root: string, base: Map<string,string>, owned?: readonly string[], copy?: Copy, provisioned: readonly string[] = []) {
  plain(root);
  const scan = (emit?: Copy) => {
    const manifest: [string,string][] = [], observed: [string,string][] = [], touched = new Set(base.keys());
    let remaining = 64*1024*1024, count = 0;
    function walk(dir: string, prefix: string, depth: number) {
      assert(depth < 32); plain(dir); const dh = opendirSync(dir);
      try { for (let item; (item = dh.readSync());) {
        assert(++count <= 8192);
        const name = item.name, key = prefix + name, path = join(dir,name);
        if (!prefix && name === '.git') continue;
        // Exactly the root provisioning surfaces, never nested folders or tracked entries.
        if (!prefix && ['.praxis-playwright','node_modules'].includes(name)) {
          assert(provisioned.includes(name) && item.isDirectory() && ![...base.keys()].some(k=>k===name || k.startsWith(name+'/'))); continue;
        }
        assert(portable(name) && key.length <= 384);
        if (item.isDirectory()) { walk(path,key+'/',depth+1); continue; }
        assert(item.isFile()); const data = bytes(path, Math.min(remaining, 16*1024*1024)); remaining -= data.length;
        const blob = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
        if (base.get(key) === blob) touched.delete(key); else touched.add(key);
        const s=lstatSync(path,{bigint:true}); observed.push([key,[s.ino,s.ctimeNs,s.mtimeNs].join('/')]);
        manifest.push([key,hash(data)]); emit?.(key,data);
      } } finally { dh.closeSync(); }
    }
    walk(root,'',0); const paths = [...touched].sort();
    assert(!owned || (paths.length <= 128 && JSON.stringify(paths).length <= 6144 && paths.every(p=>owned.some(o=>p===o || p.startsWith(o+'/')))));
    return { paths, digest:hash(JSON.stringify(manifest.sort())), fence:hash(JSON.stringify(observed.sort())) };
  };
  const before = scan(copy); assert.deepEqual(scan(), before); return {paths:before.paths,digest:before.digest};
}

export function capturePreparedInput(record: WorkerWorktreeRecord, owned: string[], check: 'workspace' | 'clean' = 'workspace') {
  const {source,staged,path,branch} = record;
  assert(process.platform==='win32' && staged && /^[a-z]:\\/i.test(path) && /^worker_[a-f0-9]{64}$/.test(record.id));
  assert.equal(source.worktreeRoot,join(source.workspaceRoot,'praxis','worktrees')); assert.equal(path,join(source.worktreeRoot,record.id));
  assert.equal(branch,'praxis/worker/'+record.id.slice(7)); assert.match(source.revision,/^[0-9a-f]{40}$/);
  const system=process.env.SystemRoot ?? 'C:\\Windows'; const git=join(process.env.ProgramFiles ?? 'C:\\Program Files','Git','cmd','git.exe');
  function metadata() {
    assert.equal(anchor(source.worktreeRoot),source.worktreeRootAnchor); assert.equal(anchor(path),staged!.rootAnchor);
    const pointer=bytes(join(path,'.git'),4096).toString().trimEnd(); assert(pointer.startsWith('gitdir: '));
    assert(/^[a-z]:[\\/]/i.test(pointer.slice(8))); const admin=resolve(pointer.slice(8)); assert.equal(anchor(admin),staged!.gitAnchor);
    assert.equal(bytes(join(admin,'commondir'),4096).toString().trimEnd(),'../..');
    const common=resolve(admin,'../..'); assert.equal(anchor(common),source.repositoryAnchor);
    assert.equal(dirname(admin),join(common,'worktrees')); assert.equal(resolve(bytes(join(admin,'gitdir'),4096).toString().trimEnd()),join(path,'.git'));
    assert.equal(bytes(join(admin,'HEAD'),256).toString().trimEnd(),'ref: refs/heads/'+branch);
    return admin;
  }
  function tree() {
    const admin=metadata();
    const read=(...args:string[])=>execFileSync(git,['--no-replace-objects','--no-lazy-fetch','--git-dir='+admin,'--work-tree='+path,'-c','core.fsmonitor=false','-c','protocol.allow=never',...args],{cwd:path,encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,windowsHide:true,env:{SystemRoot:system,GIT_CONFIG_GLOBAL:'NUL',GIT_CONFIG_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0'}});
    assert.equal(read('rev-parse','--verify','HEAD').trim(),source.revision);
    const tree=read('ls-tree','-rz','--full-tree',source.revision), index=read('ls-files','--stage','-z');
    const base=new Map<string,string>(), modes=new Map<string,string>();
    for (const row of tree.split('\0').filter(Boolean)) { const m=/^(100644|100755) blob ([a-f0-9]{40})\t([^\r\n]+)$/.exec(row); assert(m && m[3].split('/').every(portable)); base.set(m[3],m[2]); modes.set(m[3],m[1]); }
    const missing=new Set(base.keys());
    const allowed = (path: string) => check === 'workspace' && owned.some(entry => path === entry || path.startsWith(entry + '/'));
    for (const row of index.split('\0').filter(Boolean)) { const m=/^(100644|100755) ([a-f0-9]{40}) 0\t([^\r\n]+)$/.exec(row); assert(m && m[3].split('/').every(portable)); missing.delete(m[3]); assert((base.get(m[3])===m[2] && modes.get(m[3])===m[1]) || allowed(m[3])); }
    assert([...missing].every(allowed)); return {base,fence:hash(tree+'\0'+index)};
  }
  const completed=(id:string)=>record.projectReadiness?.phases.some(p=>p.id === id && p.status === 'completed');
  const provisioned=[...(completed('install')?['node_modules']:[]), ...(completed('browser')?['.praxis-playwright']:[])];
  const before = tree();
  const result = checkpointInput(path, before.base, owned, undefined, provisioned);
  assert.equal(tree().fence, before.fence);
  if (check === 'clean') assert.equal(result.paths.length, 0);
  else assert(result.paths.length);
  return result;
}
