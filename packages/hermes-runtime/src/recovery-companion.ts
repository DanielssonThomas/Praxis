import { createHash, randomUUID } from "node:crypto";
import { lstat, link, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const originalManifest = "4e942db09246d829cc910e1ab461d8e00660bd2fbed949f64ecf3cf95382b7e3";
export const recoveryManifest = "e1335e0dba4318d862f728226ba19a5f11581823b638fc6eb7070318c99081c3";
export const messageOwnerManifest = "a0a9330eca0fe9ba534aa34faf70a37c98793ce3d4d2ee8a2bdc61af0c54996a";
export const stopOwnerManifest = "ede421f3caa3fe40064206202836f274191948454059ec7d34ddfafcd470c0ba";
export const answerOwnerManifest = "0c9422781b7f3196cfbd78e92b2ef8c7bfb4cd78c9d0ff88db4774bd1d36ee04";
export const answerOwnerRevision = "0.23.5+praxis.owner.8";
const answerOwnerChecksum = "4fd91605325d552d461424961de9b10428765886cdd968b5ee55fe6e406457b5";
export const checkpointOwnerManifest = "c0eef59971d1adaf61e4667f05b3736e1fcdf8f094e8e6feeb017e38c5e01909";
export const checkpointOwnerRevision = "0.23.5+praxis.owner.9";
const checkpointOwnerChecksum = "c36db430a9c3e56f307b1e357495e92ab6e2ed6eca1ef5c8222392f78d97d214";
export const triageAnswerOwnerManifest = "5e30034f5f45743dcefacea0bdd028371f75828017d6cef13c819bc768f75ad0";
export const triageAnswerOwnerRevision = "0.23.5+praxis.owner.10";
const triageAnswerOwnerChecksum = "02eb82c253638f3d504de10cf97868b79730595a31022d922bf43b6c817b3da7";
const ownerModule = "kanban_db.py";
const ownerRevision = "0.23.5+praxis.owner.5";
const messageOwnerRevision = "0.23.5+praxis.owner.6";
const stopOwnerRevision = "0.23.5+praxis.owner.7";
const upstreamRevision = "a428f5344f777ccafe389c79d5b09384abef1437";
const ownerChecksum = "2d2e602130c4ef35ec83aa43d7b38411e45dec3b894ada61467b85aeab3b9868";
const pristineOwnerSize = 185_838;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const normalize = (value: string) => value.replace(/\r\n/g, "\n");

export interface HermesRecoveryPayload {
  manifest: string;
  helper: string;
  recoveryExtension: string;
}

export interface HermesRecoveryCommand {
  binding: string;
  board: readonly [path: string, device: string, file: string];
  python: string;
  cwd: string;
  args: string[];
}

async function physicalIdentity(path: string, directory = false) {
  if (!isAbsolute(path) || path !== resolve(path) || await realpath(path) !== path) {
    throw new Error("A recovery path is not physical.");
  }
  const file = await lstat(path, { bigint: true });
  if (!(directory ? file.isDirectory() : file.isFile()) || file.ino === 0n) {
    throw new Error("A recovery path has no physical identity.");
  }
  return [path, file.dev.toString(), file.ino.toString()] as const;
}

async function locate(executable: string) {
  if (process.platform !== "win32" || process.arch !== "x64" || !isAbsolute(executable)) return;
  const scripts = dirname(executable);
  const venv = dirname(scripts);
  const source = dirname(venv);
  if (basename(executable).toLowerCase() !== "hermes.exe" || basename(scripts).toLowerCase() !== "scripts" ||
      basename(venv) !== ".venv" || basename(source) !== `hermes-agent-${upstreamRevision}`) return;
  const python = join(scripts, "python.exe");
  const manifestFile = join(source, "praxis-hermes-owner.json");
  const ownerFile = join(source, "hermes_cli", ownerModule);
  const identities = await Promise.all([
    physicalIdentity(executable), physicalIdentity(python), physicalIdentity(source, true),
    physicalIdentity(manifestFile), physicalIdentity(ownerFile),
  ]);
  const manifest = normalize(await readFile(manifestFile, "utf8"));
  return { source, python, identities, manifestHash: hash(manifest), manifest: JSON.parse(manifest), ownerFile };
}

async function boardIdentity(env: NodeJS.ProcessEnv) {
  const home = env.HERMES_KANBAN_HOME ?? env.HERMES_HOME;
  const board = env.HERMES_KANBAN_BOARD ?? "default";
  if (!home || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board)) return;
  const boardFile = board === "default" ? join(home, "kanban.db") : join(home, "kanban", "boards", board, "kanban.db");
  return physicalIdentity(boardFile);
}

async function companionLocations(executable: string, env: NodeJS.ProcessEnv) {
  const root = env.PRAXIS_KANBAN_HERMES_RECOVERY_ROOT;
  const home = env.HERMES_KANBAN_HOME;
  const runtimeHome = env.HERMES_HOME;
  const releaseRoot = env.HERMES_INSTALL_ROOT;
  if (!root || !home || !runtimeHome || relative(root, home) !== "hermes-manager") return;
  const runtime = await locate(executable);
  if (!runtime ||
      hash(await readFile(runtime.ownerFile)) !== runtime.manifest.sourceSha256[ownerModule]) return;
  const base = runtime.manifestHash;
  const upgrades = [
    { path: [stopOwnerManifest, answerOwnerManifest, checkpointOwnerManifest],
      target: triageAnswerOwnerManifest, checksum: triageAnswerOwnerChecksum },
    { path: [stopOwnerManifest, answerOwnerManifest], target: checkpointOwnerManifest, checksum: checkpointOwnerChecksum },
    { path: [stopOwnerManifest], target: answerOwnerManifest, checksum: answerOwnerChecksum },
    { path: [originalManifest], target: recoveryManifest, checksum: ownerChecksum },
  ].filter(upgrade => upgrade.path.includes(base));
  if (!upgrades.length) return;
  const board = await boardIdentity(env);
  if (!board) return;
  const scope = await Promise.all([physicalIdentity(root, true), physicalIdentity(home, true),
    physicalIdentity(runtimeHome, true), ...(releaseRoot ? [physicalIdentity(releaseRoot, true)] : [])]);
  return upgrades.map(({ target, checksum }) => {
    const binding = hash(JSON.stringify([runtime.identities, scope, board, target]));
    return { ...runtime, upgrade: { base, target, checksum }, binding, board, bundle: join(root, `hermes-recovery-${binding}.json`) };
  });
}

const bootstrap = String.raw`
import hashlib
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import stat
import sys
from contextlib import ExitStack, redirect_stdout


def exact(data, expected):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("Unqualified recovery package")
    return data


def physical(path):
    if path.resolve(strict=True) != path:
        raise ValueError("Nonphysical recovery package")
    return path


def lock_board(identity, handles):
    from hermes_cli import kanban_db as owner
    from hermes_cli.praxis_owner_checkout import lock_checkout
    value, device, inode = identity
    path = Path(value)
    if owner.kanban_db_path(board=os.environ.get("HERMES_KANBAN_BOARD", "default")).resolve(strict=True) != path:
        raise ValueError("The reviewed board changed")
    lock_checkout(str(path.parent), handles)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                   wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    # Keep SQLite read/write sharing while holding the existing physical database
    # and its parents against removal through the owner's transaction.
    handle = kernel.CreateFileW(value, 0x80000000, 0x3, None, 3, 0x00200000, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    handles.callback(kernel.CloseHandle, handle)
    info = physical(path).lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or str(info.st_dev & 0xFFFFFFFF) != device or str(info.st_ino) != inode):
        raise ValueError("The reviewed board identity changed")


def invoke():
    bundle_path, base_path, binding, manifest_hash, legacy_hash, board_json, *args = sys.argv[1:]
    base = physical(Path(base_path))
    owner = None
    if bundle_path:
        legacy = physical(base / "praxis-hermes-owner.json").read_bytes().replace(b"\r\n", b"\n")
        original = json.loads(exact(legacy, legacy_hash))
        exact(physical(base / "hermes_cli" / "kanban_db.py").read_bytes(), original["sourceSha256"]["kanban_db.py"])
        with physical(Path(bundle_path)).open("rb") as file:
            data = file.read(1_048_577)
        if len(data) > 1_048_576:
            raise ValueError("Oversized recovery package")
        bundle = json.loads(data)
        if bundle["binding"] != binding:
            raise ValueError("Recovery binding changed")
        pin = json.loads(exact(bundle["manifest"].encode(), manifest_hash))
        helper = exact(bundle["helper"].encode(), pin["helperSha256"])
        owner = bundle["owner"].encode()
    else:
        manifest = physical(base / "praxis-hermes-owner.json").read_bytes().replace(b"\r\n", b"\n")
        pin = json.loads(exact(manifest, manifest_hash))
        helper_path = physical(base / "praxis-hermes-triage-recovery.py")
        helper = exact(helper_path.read_bytes(), pin["helperSha256"])
    sources = {}
    for name, checksum in pin["sourceSha256"].items():
        path = base / "hermes_cli" / name
        data = owner if owner is not None and name == "kanban_db.py" else physical(path).read_bytes()
        full_name = "hermes_cli." + path.stem
        if full_name in sys.modules:
            raise ValueError("Owner module already loaded")
        sources[full_name] = (path, exact(data, checksum))
    implementation = {"__file__": str(base / "praxis-hermes-triage-recovery.py"), "__name__": "praxis_reviewed_recovery"}
    exec(compile(helper, implementation["__file__"], "exec", dont_inherit=True), implementation)

    def verified_owner():
        sys.meta_path.insert(0, implementation["ReviewedOwnerImports"](sources))
        sys.path.insert(0, str(base))
        return pin

    verified_owner()
    implementation["verified_owner"] = lambda: pin
    sys.argv = [implementation["__file__"], *args]
    with ExitStack() as handles:
        lock_board(json.loads(board_json), handles)
        return implementation["invoke"]()


with redirect_stdout(sys.stderr):
    try:
        result = invoke()
    except Exception:
        result = {"unavailable": "The reviewed recovery companion is unavailable"}
print(json.dumps(result))
`;

function command(runtime: { source: string; python: string }, binding: string,
  board: NonNullable<Awaited<ReturnType<typeof boardIdentity>>>, { bundle = "", manifestHash = recoveryManifest, base = originalManifest } = {}): HermesRecoveryCommand {
  return { binding, board, python: runtime.python, cwd: runtime.source,
    args: ["-I", "-B", "-c", bootstrap, bundle, runtime.source, binding, manifestHash, base, JSON.stringify(board)] };
}

export async function companionCommand(executable: string, env: NodeJS.ProcessEnv, binding?: string) {
  try {
    for (const companion of await companionLocations(executable, env) ?? []) {
      if (binding !== undefined && companion.binding !== binding) continue;
      try { await physicalIdentity(companion.bundle); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      return command(companion, companion.binding, companion.board, { bundle: companion.bundle, manifestHash: companion.upgrade.target, base: companion.upgrade.base });
    }
  } catch { /* Missing, replaced or nonphysical runtime or companion. */ }
}

export async function installedRecoveryCommand(executable: string, env: NodeJS.ProcessEnv) {
  try {
    const runtime = await locate(executable);
    if (!runtime || ![recoveryManifest, messageOwnerManifest, stopOwnerManifest, answerOwnerManifest, checkpointOwnerManifest,
      triageAnswerOwnerManifest].includes(runtime.manifestHash)) return;
    const helper = join(runtime.source, "praxis-hermes-triage-recovery.py");
    const helperIdentity = await physicalIdentity(helper);
    if (hash(normalize(await readFile(helper, "utf8"))) !== runtime.manifest.helperSha256) return;
    const board = await boardIdentity(env);
    if (!board) return;
    const manifestHash = runtime.manifestHash;
    return command(runtime, hash(JSON.stringify([runtime.identities, helperIdentity, board, manifestHash])), board, { manifestHash });
  } catch { /* Missing, replaced or nonphysical full owner package. */ }
}

export async function installRecoveryCompanion(executable: string, env: NodeJS.ProcessEnv, payload: HermesRecoveryPayload,
  authorize: () => Promise<boolean>, qualify: (candidate: HermesRecoveryCommand) => Promise<boolean>) {
  const manifest = normalize(payload.manifest);
  const helper = normalize(payload.helper);
  const target = hash(manifest);
  const location = (await companionLocations(executable, env))?.find(candidate => candidate.upgrade.target === target);
  if (!location) return false;
  const pin = JSON.parse(manifest);
  if (hash(helper) !== pin.helperSha256) return false;
  const originalOwner = await readFile(location.ownerFile);
  if (hash(originalOwner) !== location.manifest.sourceSha256[ownerModule]) return false;
  const pristine = originalOwner.subarray(0, pristineOwnerSize);
  if (hash(pristine) !== pin.pristineOwnerSha256) return false;
  const owner = Buffer.concat([pristine, Buffer.from(`\n\n${normalize(payload.recoveryExtension)}`)]);
  if (hash(owner) !== location.upgrade.checksum || hash(Buffer.from(owner.toString("utf8"))) !== location.upgrade.checksum) return false;
  for (const [file, digest] of Object.entries(pin.sourceSha256)) {
    if (file === ownerModule) continue;
    const path = join(location.source, "hermes_cli", file);
    await physicalIdentity(path);
    if (hash(await readFile(path)) !== digest) return false;
  }
  const candidate = `${location.bundle}.${randomUUID()}.tmp`;
  try {
    await writeFile(candidate, JSON.stringify({ binding: location.binding, manifest, helper, owner: owner.toString("utf8") }),
      { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (!await qualify(command(location, location.binding, location.board, { bundle: candidate, manifestHash: location.upgrade.target, base: location.upgrade.base })) ||
        !await authorize() || !(await companionLocations(executable, env))?.some(candidate => candidate.binding === location.binding)) return false;
    try { await link(candidate, location.bundle); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return true;
  } finally { await unlink(candidate).catch(() => undefined); }
}

export function matchesRecoveryPackage(pin: { revision: string; packageRevision: string; ownerSha256: string }) {
  if (pin.revision !== upstreamRevision) return false;
  if (pin.packageRevision === answerOwnerRevision) return pin.ownerSha256 === answerOwnerChecksum;
  if (pin.packageRevision === checkpointOwnerRevision) return pin.ownerSha256 === checkpointOwnerChecksum;
  if (pin.packageRevision === triageAnswerOwnerRevision) return pin.ownerSha256 === triageAnswerOwnerChecksum;
  return [ownerRevision, messageOwnerRevision, stopOwnerRevision].includes(pin.packageRevision) && pin.ownerSha256 === ownerChecksum;
}
