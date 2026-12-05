import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { policyInstalled } from "./desktop-setup-policy.mjs";
import { conditionalTriageOwnerPin, prepareConditionalTriageOwner } from "./vendor/hermes-owner-recovery/package.mjs";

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

async function download(artifact, target, limit, verifyOwner) {
  const url = new URL(artifact.url);
  if (url.protocol !== "https:" || !["github.com", "codeload.github.com"].includes(url.hostname)
      || !/^[0-9a-f]{64}$/.test(artifact.sha256)) throw new Error("Invalid pinned setup download.");
  const response = await fetch(url, { signal: AbortSignal.timeout(240_000) });
  if (!response.ok || !response.body || new URL(response.url).protocol !== "https:") {
    throw new Error("The pinned setup download is unavailable.");
  }
  verifyOwner?.();
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(response.body, new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > limit) return callback(new Error("The setup archive exceeded its expected size."));
      hash.update(chunk);
      callback(null, chunk);
    },
  }), createWriteStream(target, { flags: "wx", mode: 0o600 }));
  if (hash.digest("hex") !== artifact.sha256) throw new Error("The setup archive checksum did not match.");
}

async function unpack(artifact, temporary, destination, tar, limit, verifyOwner) {
  await download(artifact, temporary, limit, verifyOwner);
  verifyOwner?.();
  await mkdir(destination, { recursive: true, mode: 0o700 });
  if (verifyOwner && await realpath(destination) !== destination) throw new Error("The runtime extraction directory changed.");
  await run(tar, ["-xf", temporary, "-C", destination], { timeout: 120_000, windowsHide: true });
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

export async function verifyReviewedHermesWorker(binary, probe) {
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
    if (createHash("sha256").update(await readFile(helper)).digest("hex") !== conditionalTriageOwnerPin.helperSha256) return false;
    const installedPin = JSON.parse((await readFile(ownerPin, "utf8")).replace(/^\uFEFF/, ""));
    if (JSON.stringify(installedPin) !== JSON.stringify(conditionalTriageOwnerPin)) return false;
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
        observed.packageRevision === conditionalTriageOwnerPin.packageRevision &&
        observed.ownerSha256 === conditionalTriageOwnerPin.sourceSha256["kanban_db.py"];
    }));
    return results.every(Boolean);
  } catch {
    return false;
  }
}

export async function downloadHermes(directory, progress = () => {}, verifyOwner) {
  const tar = await tarExecutable();
  const sourceRoot = join(directory, "source");
  progress("downloadingHermes");
  await unpack(hermesSourceArtifact, join(directory, "hermes.tar.gz"), sourceRoot, tar, 128 * 1024 * 1024, verifyOwner);
  const source = join(sourceRoot, hermesSourceDirectory(hermesRelease.revision));
  const { packages } = JSON.parse(await readFile(join(source, "pm", "lock.json"), "utf8"));
  const platform = `${process.platform}-${process.arch}`;
  const conditionalOwner = supportsReviewedHermesWorker;
  verifyOwner?.();
  if (conditionalOwner) await prepareConditionalTriageOwner(source);
  const uvArtifact = packages.uv.artifacts[platform];
  const pythonArtifact = packages.python.artifacts[platform];
  if (!uvArtifact || !pythonArtifact) throw new Error("No pinned native Hermes runtime covers this platform.");

  const uvRoot = join(directory, "uv");
  const windows = process.platform === "win32";
  progress("downloadingPython");
  await unpack(uvArtifact, join(directory, windows ? "uv.zip" : "uv.tar.gz"), uvRoot, tar, 64 * 1024 * 1024, verifyOwner);
  await unpack(pythonArtifact, join(directory, "python.tar.gz"), directory, tar, 128 * 1024 * 1024, verifyOwner);
  const uv = await findExecutable("uv", [uvRoot, ...(await readdir(uvRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => join(uvRoot, entry.name))], false);
  if (!uv) throw new Error("The pinned uv launcher was not found.");
  const python = join(directory, "python", ...(windows ? ["python.exe"] : ["bin", "python3.14"]));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(UV_|PYTHON|VIRTUAL_ENV)/i.test(name))),
    UV_NO_CONFIG: "1", UV_CACHE_DIR: join(directory, "cache") };
  progress("installingDependencies");
  verifyOwner?.();
  await run(uv, ["sync", "--frozen", "--no-dev", "--python", python, "--no-python-downloads",
    "--extra", "messaging", "--extra", "mcp"], { cwd: source, env, timeout: 600_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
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
      throw new Error("The downloaded Hermes launcher and owner capabilities did not match the reviewed package.");
    }
  }
  return launcher;
}
