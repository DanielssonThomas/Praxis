import { execFile, spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const execute = promisify(execFile);
const packageFamily = "OpenAI.Codex_2p2nqsd0c76g0";
const storePublisher = "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B";
const storeDirectory = /^[a-z]:\\(?:Program Files\\)?WindowsApps\\OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(x64|arm64)__2p2nqsd0c76g0$/i;
const storeResources = win32.join("app", "resources", "codex.exe");

async function registeredCodexPackages() {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error("Windows system directory is unavailable.");
  const shell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$packages = @(Get-AppxPackage -Name 'OpenAI.Codex' -PackageTypeFilter Main | ForEach-Object {",
    "[PSCustomObject]@{ name = $_.Name; family = $_.PackageFamilyName; publisher = $_.Publisher;",
    "fullName = $_.PackageFullName; architecture = ([string]$_.Architecture).ToLowerInvariant();",
    "signatureKind = [string]$_.SignatureKind; status = [string]$_.Status; installLocation = $_.InstallLocation }",
    "})",
    "ConvertTo-Json -InputObject $packages -Compress",
  ].join("\n");
  try {
    const { stdout } = await execute(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, timeout: 8_000, maxBuffer: 128 * 1024,
    });
    const packages = JSON.parse(stdout);
    if (!Array.isArray(packages)) throw new Error("Expected package registrations.");
    return packages;
  } catch {
    throw new Error("Windows could not verify the registered Codex Store package.");
  }
}

async function installedExecutable(path) {
  try {
    const resolved = await realpath(path);
    if ((await stat(resolved)).isFile()) return resolved;
  } catch { /* Missing or inaccessible files cannot establish the registered owner. */ }
}

export async function resolveJiraCodex(configured, {
  platform = process.platform, architecture = process.arch,
  registrations = registeredCodexPackages, physicalExecutable = installedExecutable,
} = {}) {
  if (platform !== "win32" || typeof configured !== "string") return configured;
  const normalized = win32.normalize(configured);
  if (!normalized.toLowerCase().endsWith("\\" + storeResources.toLowerCase())) return configured;
  const configuredDirectory = normalized.slice(0, -storeResources.length - 1);
  const configuredPackage = storeDirectory.exec(configuredDirectory);
  if (!configuredPackage) return configured;
  if (configuredPackage[1].toLowerCase() !== architecture) {
    throw new Error("The configured Codex Store architecture differs from the host.");
  }

  const packages = (await registrations()).filter((candidate) => {
    if (!candidate || candidate.name !== "OpenAI.Codex" || candidate.family !== packageFamily ||
        candidate.publisher !== storePublisher || candidate.architecture !== architecture ||
        candidate.signatureKind !== "Store" || candidate.status !== "Ok" ||
        typeof candidate.installLocation !== "string") return false;
    const directory = win32.normalize(candidate.installLocation);
    const match = storeDirectory.exec(directory);
    return match?.[1].toLowerCase() === architecture &&
      win32.basename(directory).toLowerCase() === String(candidate.fullName).toLowerCase();
  });
  if (packages.length !== 1) throw new Error("The registered Codex Store package could not be established.");
  const exact = win32.join(packages[0].installLocation, storeResources);
  const executable = await physicalExecutable(exact);
  if (!executable || win32.normalize(executable).toLowerCase() !== exact.toLowerCase()) {
    throw new Error("The registered Codex Store executable is unavailable.");
  }
  return executable;
}

export async function connectJira(codex, { signal, maxLineBytes } = {}) {
  const executable = await resolveJiraCodex(codex);
  signal?.throwIfAborted();
  const env = Object.fromEntries(
    [
      "PATH",
      "Path",
      "HOME",
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "TEMP",
      "TMP",
      "SystemRoot",
      "CODEX_HOME",
      "COMSPEC",
      "PATHEXT",
      "PROGRAMFILES",
      "ProgramFiles(x86)",
    ]
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  const child = spawn(executable, ["app-server"], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const pending = new Map();
  let next = 0;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    child.kill();
    for (const p of pending.values())
      p.reject(new Error("Codex connection closed."));
    pending.clear();
  }
  child.on("error", close);
  child.on("exit", close);
  child.stdin.on("error", close);
  signal?.addEventListener("abort", close, { once: true });
  if (maxLineBytes) {
    let remaining = 0;
    child.stdout.on("data", bytes => {
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        if (remaining + end - start > maxLineBytes) return close();
        start = end + 1;
        remaining = 0;
      }
      remaining += bytes.length - start;
      if (remaining > maxLineBytes) close();
    });
  }
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (closed) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.error)
      p.reject(new Error("Codex could not complete " + p.method + "."));
    else p.resolve(msg.result);
  });
  async function rpc(method, params) {
    if (closed) throw new Error("Codex connection closed.");
    const id = ++next;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        timer = setTimeout(
          () => reject(new Error("Timed out: " + method)),
          45000,
        );
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "praxis", version: "1" },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized"}\n');
    const { thread } = await rpc("thread/start", {
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    return {
      close,
      async call(tool, args) {
        const r = await rpc("mcpServer/tool/call", {
          threadId: thread.id,
          server: "atlassian",
          tool,
          arguments: args,
        });
        if (r.isError) throw new Error("Atlassian rejected " + tool + ".");
        const content =
          r.structuredContent ??
          JSON.parse(r.content.find((c) => c.type === "text").text);
        return content.data ?? content;
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
