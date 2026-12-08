import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export const nativeCargoScratch = Object.freeze({ target: 'target', home: 'cargo-home' });

// Only the prepared-worktree entry point calls this function. None of its parameters are CLI options.
export function runNative({ build, run, childEnv, receipt, directory, guard }) {
  const crate = join(build, 'apps/desktop/src-tauri');
  const host = 'x86_64-pc-windows-msvc';
  const qualification = 'native-qualification.log';
  receipt.mode = 'native';
  receipt.qualificationLog = qualification;
  function fail(cause, repair) {
    Object.assign(receipt, { cause, repair });
    throw new Error(`${cause}: ${repair}`);
  }
  let pin, bin, rustc, cargo, sdk, msvc, nativeEnv;
  let cause = 'rust-pin-missing', repair = 'Select the approved revision containing the desktop Rust release pin.';
  try {
    guard();
    pin = /^channel = "(\d+\.\d+\.\d+)"\r?$/m.exec(readFileSync(join(crate,'rust-toolchain.toml'),'utf8'))[1];
    cause = 'rust-toolchain-unavailable'; repair = `Provision Rustup ${pin}-${host} with rustfmt and clippy for the worker account.`;
    const root = process.env.RUSTUP_HOME ?? join(homedir(), '.rustup');
    assert.match(root, /^[a-z]:[\\/]/i);
    bin = resolve(root, 'toolchains', `${pin}-${host}`, 'bin');
    const managed = dirname(dirname(run));
    assert.ok(relative(managed, bin).startsWith('..\\') || /^[a-z]:/i.test(relative(managed, bin)));
    directory(bin);
    for (const name of ['rustc','rustdoc','cargo','rustfmt','cargo-fmt','cargo-clippy','clippy-driver']) assert.ok(lstatSync(join(bin,name+'.exe')).isFile());
    cargo = join(bin,'cargo.exe'); rustc = join(bin,'rustc.exe');
    const probe = (exe, args) => execFileSync(exe,args,{cwd:childEnv.TMP,env:childEnv,encoding:'utf8',timeout:60000,windowsHide:true,stdio:['ignore','pipe','pipe']});
    const compiler = probe(rustc,['-vV']);
    assert.ok(compiler.split(/\r?\n/).includes(`release: ${pin}`) && compiler.split(/\r?\n/).includes(`host: ${host}`));
    assert.equal(probe(cargo,['--version']).split(' ')[1],pin);
    cause = 'msvc-sdk-unavailable'; repair = 'Repair the Visual Studio x64 C++ workload with a Windows SDK for the worker account.';
    const system = childEnv.SystemRoot;
    const ps = join(system,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const bootstrap = {...childEnv, SystemDrive:system.slice(0,2), windir:system,
      'ProgramFiles(x86)':join(system,'../Program Files (x86)'), ProgramData:join(system,'../ProgramData')};
    const dev = JSON.parse(execFileSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-File',join(build,'scripts/praxis-worker-native-toolchain.ps1')],
      {cwd:childEnv.TMP, env:bootstrap, encoding:'utf8',timeout:90000,windowsHide:true,stdio:['ignore','pipe','pipe']}));
    ({msvc,sdk} = dev);
    assert.match(msvc,/^\d+(?:\.\d+){2,3}$/); assert.match(sdk,/^\d+(?:\.\d+){3}$/);
    nativeEnv = {...bootstrap, PATH:bin+';'+dev.PATH, LIB:dev.LIB, LIBPATH:dev.LIBPATH, INCLUDE:dev.INCLUDE,
      RUSTC:rustc, RUSTDOC:join(bin,'rustdoc.exe'), CARGO_HOME:join(run,nativeCargoScratch.home),
      CARGO_TARGET_DIR:join(run,nativeCargoScratch.target), CARGO_INCREMENTAL:'0'};
    receipt.toolchain = {rust:pin,cargo:pin,host,msvc,sdk,node:process.versions.node};
  } catch {
    guard(); writeFileSync(join(run,qualification),cause+'\n',{flag:'wx'}); fail(cause,repair);
  }
  writeFileSync(join(run,qualification),JSON.stringify(receipt.toolchain)+'\n',{flag:'wx'});
  const ipc = join(build,'apps/desktop/scripts/ipc-bindings.mjs');
  const npm = join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
  for (const [id,exe,args,cwd = crate] of [
    ['install',process.execPath,[npm,'ci'],build],
    ['desktop-build',process.execPath,[npm,'run','build:desktop'],build],
    ['format',cargo,['fmt','--all','--','--check']],
    ['tests',cargo,['test','--locked']],
    ['lint',cargo,['clippy','--locked','--all-targets','--','-D','warnings']],
    ['ipc-bindings',process.execPath,[ipc,'check']],
    ['ipc-drift',process.execPath,[ipc,'test-drift']],
  ]) {
    guard(); directory(crate);
    const log = `native-${id}.log`, fd = openSync(join(run,log),'wx');
    let result;
    try { result = spawnSync(exe,args,{cwd,env:nativeEnv,stdio:['ignore',fd,fd],windowsHide:true}); }
    finally { closeSync(fd); }
    receipt.checks.push({id,exitCode:result.status,log});
    if (result.status !== 0) fail(`native-${id}-failed`,`Review ${log} before retrying the fixed native checks.`);
  }
}
