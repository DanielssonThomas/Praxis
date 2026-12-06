import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, readdir, realpath, stat, unlink } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { policyInstalled } from "./desktop-setup-policy.mjs";
import { conditionalTriageOwnerPin, prepareConditionalTriageOwner, retainedWorkerOwnerPin } from "./vendor/hermes-owner-recovery/package.mjs";

export const run = promisify(execFile);
const hermesRelease = {
  version: "0.23.5",
  revision: conditionalTriageOwnerPin.upstreamRevision,
  sha256: conditionalTriageOwnerPin.archiveSha256,
};
export const minimumHermesVersion = hermesRelease.version;
const hermesSourceDirectory = (revision) => `hermes-agent-${revision}`;
export const supportsReviewedHermesWorker = process.platform === "win32" && process.arch === "x64";

export function reviewedHermesWorkerLauncher(directory) {
  return join(directory, "source", hermesSourceDirectory(hermesRelease.revision), ".venv", "Scripts", "hermes.exe");
}
const portableHermesVersions = new Map([
  [hermesSourceDirectory(hermesRelease.revision), hermesRelease.version],
  [hermesSourceDirectory("caafe5389ae585ef77387a962aee05b1bcf17029"), "0.23.3"],
]);

export function portableHermesVersion(binary) {
  const venv = dirname(dirname(binary));
  if (basename(venv) !== ".venv") return null;
  return portableHermesVersions.get(basename(dirname(venv))) ?? null;
}

export async function findExecutables(name, extraDirectories = [], includePath = true,
  extensions = process.platform === "win32" ? [".exe"] : [""]) {
  const path = includePath ? (process.env.PATH ?? "").split(delimiter) : [];
  const directories = [...path, ...extraDirectories].filter(isAbsolute);
  const executables = [];
  for (const directory of new Set(directories)) {
    for (const extension of extensions) {
      const executable = join(directory, name + extension);
      try {
        await access(executable, constants.X_OK);
        if ((await stat(executable)).isFile()) executables.push(executable);
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
      }
    }
  }
  return executables;
}

export async function findExecutable(name, extraDirectories = [], includePath = true) {
  return (await findExecutables(name, extraDirectories, includePath))[0];
}

const statOptions = { bigint: true };
const reuseBlockBytes = 1024 * 1024;

const sameEntry = (left, right) => left.ino !== 0n && left.dev === right.dev && left.ino === right.ino &&
  left.birthtimeNs === right.birthtimeNs;
const sameFile = (left, right) => left.isFile() && right.isFile() && left.nlink === 1n && right.nlink === 1n &&
  sameEntry(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

async function physicalDirectory(folder) {
  const identity = await lstat(folder, statOptions);
  return identity.isDirectory() && relative(folder, await realpath(folder)) === "" ? identity : undefined;
}

async function sameDirectory(folder, directory) {
  const current = await physicalDirectory(folder);
  return current && directory && sameEntry(directory, current);
}

async function removeOwnedFragment(handle, target, owner, size, written, verifyOwner) {
  if (!owner.directory || !owner.file) return;
  const file = await handle.stat(statOptions);
  if (!sameEntry(owner.file, file) || file.size !== BigInt(size) || !sameFile(file, await lstat(target, statOptions))) return;

  const content = createHash("sha256");
  if (size) {
    for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) content.update(chunk);
  }
  if (content.digest("hex") !== written.copy().digest("hex")) return;

  await verifyOwner?.();
  if (!await sameDirectory(dirname(target), owner.directory) || !sameFile(file, await lstat(target, statOptions))) return;
  await unlink(target);
}

async function writeSetupArchive(body, target, limit, expectedSHA, verifyOwner) {
  await verifyOwner?.();
  const folder = dirname(target);
  const directory = await physicalDirectory(folder);
  const handle = await open(target, "wx+", 0o600);
  const written = createHash("sha256");
  let size = 0;
  let file;
  try {
    file = await handle.stat(statOptions);
    if (verifyOwner) {
      await verifyOwner();
      if (!await sameDirectory(folder, directory) || !sameFile(file, await lstat(target, statOptions))) {
        throw new Error("The download destination changed before writing.");
      }
    }
    for await (const chunk of body) {
      if (size + chunk.length > limit) throw new Error("The setup archive exceeded its expected size.");
      await handle.writeFile(chunk);
      size += chunk.length;
      written.update(chunk);
    }
    if (written.copy().digest("hex") !== expectedSHA) throw new Error("The setup archive checksum did not match.");
  } catch (error) {
    // Unknown or changed data remains available to the operator even when the download fails.
    await removeOwnedFragment(handle, target, { directory, file }, size, written, verifyOwner).catch(() => undefined);
    throw error;
  } finally { await handle.close(); }
}

async function readArchiveBlock(handle, position, size) {
  const length = Math.min(reuseBlockBytes, size - position);
  const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, position);
  if (bytesRead !== length) throw new Error("The reused Setup archive changed during verification.");
  return buffer;
}

const blockHash = (block) => createHash("sha256").update(block).digest("hex");

export async function withVerifiedSetupArchive(archive, limit, expectedSHA, verifyOwner, consume) {
  const folder = dirname(archive);
  let handle;
  let consuming = false;
  try {
    await verifyOwner();
    const directory = await physicalDirectory(folder);
    const file = await lstat(archive, statOptions);
    if (!directory || !file.isFile() || file.nlink !== 1n || file.dev !== directory.dev || file.size <= 0n || file.size > BigInt(limit)) return false;
    handle = await open(archive, "r");
    const unchanged = async () => {
      await verifyOwner();
      if (!await sameDirectory(folder, directory) || !sameFile(file, await handle.stat(statOptions)) ||
          !sameFile(file, await lstat(archive, statOptions))) throw new Error("The reused Setup archive changed.");
    };
    await unchanged();

    const size = Number(file.size);
    const hash = createHash("sha256");
    const blocks = [];
    for (let position = 0; position < size; position += reuseBlockBytes) {
      const block = await readArchiveBlock(handle, position, size);
      hash.update(block);
      if (consume) blocks.push(blockHash(block));
    }
    if (hash.digest("hex") !== expectedSHA) return false;
    await unchanged();
    if (!consume) return true;

    let consumed = false;
    const content = async function* () {
      for (const [index, digest] of blocks.entries()) {
        await unchanged();
        const block = await readArchiveBlock(handle, index * reuseBlockBytes, size);
        if (blockHash(block) !== digest) throw new Error("The reused Setup archive changed during extraction.");
        yield block;
      }
      consumed = true;
    };
    consuming = true;
    await consume(content());
    if (!consumed) throw new Error("Setup stopped before consuming the verified archive.");
    return true;
  } catch (error) {
    if (consuming) throw error;
    return false;
  } finally { await handle?.close(); }
}

export class WorkerRuntimeStageError extends Error {
  constructor(message, category) {
    super(message);
    this.category = category;
  }
}

async function download(artifact, target, limit, verifyOwner, label) {
  const url = new URL(artifact.url);
  if (url.protocol !== "https:" || !["github.com", "codeload.github.com"].includes(url.hostname)
      || !/^[0-9a-f]{64}$/.test(artifact.sha256)) throw new Error("Invalid pinned setup download.");
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(240_000) });
    if (!response.ok || !response.body || new URL(response.url).protocol !== "https:") throw new Error();
  } catch {
    if (!label) throw new Error("The pinned setup download is unavailable.");
    throw new WorkerRuntimeStageError("Praxis could not acquire the pinned " + label + " archive from its release source.");
  }
  try { await writeSetupArchive(response.body, target, limit, artifact.sha256, verifyOwner); }
  catch (error) {
    await response.body.cancel?.().catch(() => undefined);
    if (!label) throw error;
    if (error?.message === "The setup archive checksum did not match.") {
      throw new WorkerRuntimeStageError("The acquired " + label + " archive did not match the pinned checksum.");
    }
    throw new WorkerRuntimeStageError("Praxis could not finish acquiring the pinned " + label + " archive in the reviewed destination.");
  }
}

async function prepareExtraction(destination, verifyOwner) {
  await verifyOwner?.();
  await mkdir(destination, { recursive: true, mode: 0o700 });
  if (verifyOwner && !await physicalDirectory(destination)) throw new Error("The runtime extraction directory changed.");
}

// Windows bsdtar silently skips uv.exe when reading the pinned uv ZIP from a pipe.
// Give the Windows ZIP decoder a seekable memory stream of the same revalidated blocks.
const extractWindowsUv = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$memory = New-Object IO.MemoryStream
try {
  [Console]::OpenStandardInput().CopyTo($memory)
  $memory.Position = 0
  $zip = [IO.Compression.ZipArchive]::new($memory, [IO.Compression.ZipArchiveMode]::Read)
  try {
    $expected = @('uv.exe', 'uvw.exe', 'uvx.exe')
    if ($zip.Entries.Count -ne $expected.Count -or
        @($zip.Entries | Where-Object { $_.FullName -cnotin $expected -or $_.Length -le 0 -or $_.Length -gt 67108864 }).Count -gt 0 -or
        @($zip.Entries.FullName | Select-Object -Unique).Count -ne $expected.Count) { throw 'Unexpected pinned uv archive layout.' }
    foreach ($entry in $zip.Entries) {
      $in = $entry.Open()
      try {
        $out = [IO.File]::Open((Join-Path $env:PRAXIS_UV_EXTRACT_DIRECTORY $entry.FullName), 'CreateNew', 'Write', 'None')
        try { $in.CopyTo($out) } finally { $out.Dispose() }
      } finally { $in.Dispose() }
    }
  } finally { $zip.Dispose() }
} finally { $memory.Dispose() }
`;

function verifiedExtraction(archive, tar, destination) {
  const options = { timeout: 120_000, windowsHide: true };
  if (process.platform !== "win32" || basename(archive) !== "uv.zip") {
    // GNU tar cannot infer gzip compression from stdin as it can from a named archive.
    const extract = archive.endsWith(".tar.gz") ? "-xzf" : "-xf";
    return run(tar, [extract, "-", "-C", destination], options);
  }
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return run(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(extractWindowsUv, "utf16le").toString("base64")],
    { ...options, env: { ...process.env, PRAXIS_UV_EXTRACT_DIRECTORY: destination } });
}

export async function extractVerifiedSetupArchive({ archive, verifyOwner }, tar, destination, limit, checksum, verifyDestination) {
  const verify = async () => {
    await verifyOwner();
    await verifyDestination?.();
  };
  return withVerifiedSetupArchive(archive, limit, checksum, verify, async (chunks) => {
    await prepareExtraction(destination, verifyDestination);
    const extraction = verifiedExtraction(archive, tar, destination);
    const input = pipeline(Readable.from(chunks), extraction.child.stdin);
    try { await Promise.all([input, extraction]); }
    catch (error) {
      extraction.child.kill();
      await Promise.allSettled([input, extraction]);
      throw error;
    }
  });
}

async function unpack(artifact, temporary, destination, tar, limit, verifyOwner, archives, label) {
  const previous = await archives?.read?.(basename(temporary));
  try {
    const candidates = Array.isArray(previous) ? previous : [previous].filter(Boolean);
    for (const candidate of candidates) {
      if (await extractVerifiedSetupArchive(candidate, tar, destination, limit, artifact.sha256, verifyOwner)) return;
    }
  } catch (error) {
    if (!label) throw error;
    throw new WorkerRuntimeStageError("Praxis could not safely extract the verified " + label + " archive.");
  }
  if (archives?.required) throw new WorkerRuntimeStageError("The reviewed " + label + " archive could not be verified against its pinned checksum.");
  await download(artifact, temporary, limit, verifyOwner, label);
  await prepareExtraction(destination, verifyOwner);
  try { await run(tar, ["-xf", temporary, "-C", destination], { timeout: 120_000, windowsHide: true }); }
  catch (error) {
    if (!label) throw error;
    throw new WorkerRuntimeStageError("Praxis could not extract the verified " + label + " archive.");
  }
}

async function tarExecutable() {
  const windowsSystem = process.env.SystemRoot && join(process.env.SystemRoot, "System32");
  const tar = await findExecutable("tar", [windowsSystem, "/usr/bin", "/bin"].filter(Boolean));
  if (!tar) throw new Error("The system archive tool could not be found.");
  return tar;
}

export async function bundleDesktopAxiom(workspace, destination) {
  const tar = await tarExecutable();
  const extracted = join(workspace, "axiom-distribution");
  await unpack({
    url: "https://github.com/DanielssonThomas/Axiom/releases/download/v1.0.0/axiom-v1.0.0-native-linux-x64.tar.gz",
    sha256: "3122dc6a0ceca3b3d7d96ddbe7076eb04f804862e7d4711a7a62dcfacca69060",
  }, join(workspace, "axiom-native.tar.gz"), extracted, tar, 1024 * 1024);
  const repository = join(extracted, "axiom-native", "hermes");
  const bundle = join(workspace, "axiom-hermes.tar");
  await run("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf",
    "--git-dir", repository, "archive", "--format=tar", "-o", bundle,
    "d13c176a257ec5c9589742f8401e9df8640053c1"], { timeout: 15_000, windowsHide: true });
  await mkdir(destination);
  await run(tar, ["-xf", bundle, "-C", destination], { timeout: 15_000, windowsHide: true });
  // The temporary directory itself may use a system alias, such as macOS /var.
  if (!await policyInstalled(await realpath(destination))) {
    throw new Error("The packaged Axiom policy does not match the qualified Hermes bundle.");
  }
}

const hermesSourceArtifact = {
  url: new URL(hermesRelease.revision, "https://codeload.github.com/NousResearch/hermes-agent/tar.gz/").href,
  sha256: hermesRelease.sha256,
};

// Compare these reviewed Windows package hashes to the pinned Hermes release lock after extracting source.
export const windowsWorkerArchivePins = Object.freeze({
  "hermes.tar.gz": Object.freeze({ sha256: hermesSourceArtifact.sha256, limit: 128 * 1024 * 1024 }),
  "uv.zip": Object.freeze({ sha256: "a38b8d1902b7cfbc76b423ba1bb456f623f42064cdc72628b6075b89afd1019a", limit: 64 * 1024 * 1024 }),
  "python.tar.gz": Object.freeze({ sha256: "60739023ce2d9dee1dfde665c73bc61735cd8ecc5e0277345f1dc0ba6c0fc9ba", limit: 128 * 1024 * 1024 }),
});

const previewPython = {
  // Desktop package targets from pm/lock.json at this exact Hermes revision.
  hermesRevision: "a428f5344f777ccafe389c79d5b09384abef1437",
  release: "20261021",
  version: "3.14.9",
  artifacts: {
    "darwin-arm64": ["aarch64-apple-darwin", "226d696642a8a53d03b4d5b255b1c319b1575a6d44bd723a953c9f507755e36a"],
    "darwin-x64": ["x86_64-apple-darwin", "600cf336dd007e7c72318214fd0708a56c555b516964175df4a748e4ff0487a2"],
    "linux-arm64": ["aarch64-unknown-linux-gnu", "847895ba727440b012207bb0192282d7e182eb991ae5c7bb5c35c6a12a99e732"],
    "linux-x64": ["x86_64-unknown-linux-gnu", "dfa4c5a40c47f338f41658017be550c72247c391e6bfb1fa4da03ebc8451abdf"],
    "win32-arm64": ["aarch64-pc-windows-msvc", "b7af5a4655fcf919f00ef9426f9737637de73062bf9953cc0c13e50e516f282a"],
    "win32-x64": ["x86_64-pc-windows-msvc", "60739023ce2d9dee1dfde665c73bc61735cd8ecc5e0277345f1dc0ba6c0fc9ba"],
  },
};

export async function bundleDesktopImportPython(workspace, destination) {
  if (previewPython.hermesRevision !== hermesRelease.revision) {
    throw new Error("Update the desktop preview Python pins from the selected Hermes lock.");
  }
  const platform = process.platform + "-" + process.arch;
  const entry = previewPython.artifacts[platform];
  if (!entry) throw new Error("No pinned Hermes import preview runtime covers this platform.");
  const [target, sha256] = entry;
  const release = previewPython.release;
  const filename = "cpython-" + previewPython.version + "+" + release + "-" + target + "-install_only.tar.gz";
  const url = "https://github.com/astral-sh/python-build-standalone/releases/download/" + release + "/" + filename;
  const tar = await tarExecutable();
  await unpack({ url, sha256 }, join(workspace, "hermes-import-python.tar.gz"), destination, tar, 128 * 1024 * 1024);
}

export function verifyReviewedHermesWorker(binary, probe) {
  return verifyWorkerPackage(binary, probe, conditionalTriageOwnerPin);
}

export function verifyRetainedWorkerOwner(binary, probe) {
  return verifyWorkerPackage(binary, probe, retainedWorkerOwnerPin);
}
async function verifyWorkerPackage(binary, probe, pin) {
  if (!supportsReviewedHermesWorker || !isAbsolute(binary)) return false;
  binary = resolve(binary);
  const scripts = dirname(binary);
  const source = dirname(dirname(scripts));
  if (basename(binary).toLowerCase() !== "hermes.exe" || basename(scripts) !== "Scripts" ||
      basename(dirname(scripts)) !== ".venv" || basename(source) !== hermesSourceDirectory(hermesRelease.revision)) return false;
  const helper = join(source, "praxis-hermes-triage-recovery.py");
  const python = join(scripts, "python.exe");
  try {
    const ownerPin = join(source, "praxis-hermes-owner.json");
    const stampPath = join(source, "install-stamp.json");
    const files = [binary, python, helper, source, ownerPin, stampPath];
    const physical = await Promise.all(files.map((path) => realpath(path)));
    if (physical.some((path, index) => path.toLowerCase() !== files[index].toLowerCase())) return false;
    if (createHash("sha256").update(await readFile(helper)).digest("hex") !== pin.helperSha256) return false;
    const installedPin = JSON.parse((await readFile(ownerPin, "utf8")).replace(/^\uFEFF/, ""));
    if (JSON.stringify(installedPin) !== JSON.stringify(pin)) return false;
    const stamp = JSON.parse((await readFile(stampPath, "utf8")).replace(/^\uFEFF/, ""));
    if (stamp.commit !== hermesRelease.revision || stamp.baseVersion !== hermesRelease.version ||
        stamp.displayVersion !== hermesRelease.version || stamp.updateMechanism !== "external") return false;
    const options = {
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HERMES_|UV_|PYTHON|VIRTUAL_ENV)/i.test(name))),
        HERMES_HOME: probe, HERMES_KANBAN_HOME: probe, HERMES_DISABLE_LAZY_INSTALLS: "1" },
      timeout: 15_000, maxBuffer: 8 * 1024, windowsHide: true,
    };
    const { stdout } = await run(binary, ["--version"], options);
    if (!stdout.split(/\r?\n/, 1)[0].startsWith(`Hermes Agent v${hermesRelease.version} (`)) return false;
    const capabilities = [
      ["--capability", "conditional-triage-v3"],
      ["--prepared-capability", "conditional-prepared-adoption-v1"],
      ["--archive-capability", "conditional-settled-archive-v1"],
      ["--message-capability", "conditional-worker-message-v1"],
      ["--stop-capability", "conditional-worker-stop-v1"],
    ];
    const results = await Promise.all(capabilities.map(async ([flag, capability]) => {
      const { stdout } = await run(python, ["-I", "-B", helper, flag], options);
      const observed = JSON.parse(stdout);
      return observed.capability === capability && observed.revision === hermesRelease.revision &&
        observed.packageRevision === pin.packageRevision &&
        observed.ownerSha256 === pin.sourceSha256["kanban_db.py"];
    }));
    return results.every(Boolean);
  } catch {
    return false;
  }
}

export async function downloadHermes(directory, progress = () => {}, verifyOwner, reuseArchive, offlineArchives) {
  const archives = offlineArchives ? { read: offlineArchives, required: true } : { read: reuseArchive };
  const tar = await tarExecutable();
  const sourceRoot = join(directory, "source");
  progress("downloadingHermes");
  await unpack(hermesSourceArtifact, join(directory, "hermes.tar.gz"), sourceRoot, tar, 128 * 1024 * 1024, verifyOwner, archives, "Hermes source");
  const source = join(sourceRoot, hermesSourceDirectory(hermesRelease.revision));
  const { packages } = JSON.parse(await readFile(join(source, "pm", "lock.json"), "utf8"));
  const platform = `${process.platform}-${process.arch}`;
  const conditionalOwner = supportsReviewedHermesWorker;
  verifyOwner?.();
  if (conditionalOwner) await prepareConditionalTriageOwner(source);
  const uvArtifact = packages.uv.artifacts[platform];
  const pythonArtifact = packages.python.artifacts[platform];
  if (!uvArtifact || !pythonArtifact) throw new Error("No pinned native Hermes runtime covers this platform.");

  if (offlineArchives && (platform !== "win32-x64" || uvArtifact.sha256 !== windowsWorkerArchivePins["uv.zip"].sha256 ||
      pythonArtifact.sha256 !== windowsWorkerArchivePins["python.tar.gz"].sha256)) {
    throw new WorkerRuntimeStageError("The selected archives do not match the pinned Windows Hermes release lock.");
  }
  const uvRoot = join(directory, "uv");
  const windows = process.platform === "win32";
  progress("downloadingPython");
  await unpack(uvArtifact, join(directory, windows ? "uv.zip" : "uv.tar.gz"), uvRoot, tar, 64 * 1024 * 1024, verifyOwner, archives, "uv");
  await unpack(pythonArtifact, join(directory, "python.tar.gz"), directory, tar, 128 * 1024 * 1024, verifyOwner, archives, "Python");
  const uv = await findExecutable("uv", [uvRoot, ...(await readdir(uvRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => join(uvRoot, entry.name))], false);
  if (!uv) throw new Error("The pinned uv launcher was not found.");
  const python = join(directory, "python", ...(windows ? ["python.exe"] : ["bin", "python3.14"]));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(UV_|PYTHON|VIRTUAL_ENV)/i.test(name))),
    UV_NO_CONFIG: "1", UV_CACHE_DIR: join(directory, "cache") };
  progress("installingDependencies");
  verifyOwner?.();
  try {
    await run(uv, ["sync", "--frozen", "--no-dev", "--python", python, "--no-python-downloads",
      "--extra", "messaging", "--extra", "mcp"], { cwd: source, env, timeout: 600_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
  } catch {
    throw new WorkerRuntimeStageError("Praxis could not install the pinned Hermes Python dependencies. Check access to the package index.");
  }
  const scripts = join(source, ".venv", windows ? "Scripts" : "bin");
  const launcher = join(scripts, windows ? "hermes.exe" : "hermes");
  if (conditionalOwner) {
    verifyOwner?.();
    const probe = join(directory, "owner-probe");
    const options = {
      env: { ...Object.fromEntries(Object.entries(env).filter(([name]) => !/^HERMES_/i.test(name))),
        HERMES_HOME: probe, HERMES_KANBAN_HOME: probe, HERMES_DISABLE_LAZY_INSTALLS: "1" },
      timeout: 15_000, maxBuffer: 8 * 1024, windowsHide: true,
    };
    // The verified release archive has no checkout metadata. Publish its identity in Hermes's native format.
    await run(join(scripts, "python.exe"), ["-I", "-B", join(source, "scripts", "write_install_stamp.py"),
      "--output", join(source, "install-stamp.json"), "--commit", hermesRelease.revision,
      "--base-version", hermesRelease.version, "--display-version", hermesRelease.version, "--distance", "0",
      "--source", "build", "--update-mechanism", "external", "--dirty"], { ...options, cwd: source });
    if (!(await verifyReviewedHermesWorker(launcher, probe))) {
      throw new WorkerRuntimeStageError("The installed Hermes launcher did not pass the reviewed owner capability checks.");
    }
  }
  return launcher;
}
