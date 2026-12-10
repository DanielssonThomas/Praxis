import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Track } from "./models/relocation-tools.model.js";

const permit = "praxis-relocation";
const python = "/usr/bin/python3";
const execute = promisify(execFile);
const windowsGate = '$ErrorActionPreference = "Stop"; if ([Console]::ReadLine() -ne "' + permit + '") { exit 2 }; ';
const pythonGate = 'if sys.stdin.readline().rstrip("\\n") != "' + permit + '": raise SystemExit(2)';
const linuxMove = [
  "import ctypes, os, sys",
  "rename = ctypes.CDLL(None, use_errno=True).renameat2",
  "rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]",
  "if len(sys.argv) == 1: raise SystemExit(0)",
  pythonGate,
  "# AT_FDCWD is -100 and RENAME_NOREPLACE is 1 on Linux.",
  "if rename(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1): raise SystemExit(1)",
].join("\n");

function windowsPowerShell(): string | undefined {
  const root = process.env.SystemRoot;
  return root && isAbsolute(root) ? join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : undefined;
}

function windowsArguments(script: string): string[] {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsGate + script, "utf16le").toString("base64")];
}

export async function relocationToolAvailable(): Promise<boolean> {
  const powershell = windowsPowerShell();
  try {
    if (process.platform === "win32" && powershell) await access(powershell);
    else if (process.platform === "linux") await execute(python, ["-I", "-S", "-c", linuxMove], { timeout: 3_000 });
    else return false;
    return true;
  } catch { return false; }
}

async function approvedCommand(program: string, args: string[], environment: NodeJS.ProcessEnv, track: Track): Promise<void> {
  const child = spawn(program, args, { env: environment, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  const completed = once(child, "exit");
  child.stdin.on("error", () => {}); // An early child exit can close the gate before its write is delivered.
  try {
    if (child.pid === undefined) {
      await completed;
      throw new Error("The relocation tool did not start.");
    }
    // A host can close while a subprocess is running. Persist its PID before it can change Git or disk.
    await track(child.pid);
    child.stdin.end(permit + "\n");
  } catch (error) {
    child.stdin.end();
    await completed.catch(() => {});
    throw error;
  }
  const [code] = await completed;
  if (code !== 0) throw new Error("The approved relocation command could not finish.");
}

export async function moveDirectory(source: string, destination: string, track: Track): Promise<void> {
  const powershell = windowsPowerShell();
  if (process.platform === "win32" && powershell) {
    const script = "[System.IO.Directory]::Move($env:PRAXIS_RELOCATION_SOURCE, $env:PRAXIS_RELOCATION_DESTINATION)";
    await approvedCommand(powershell, windowsArguments(script),
      { ...process.env, PRAXIS_RELOCATION_SOURCE: source, PRAXIS_RELOCATION_DESTINATION: destination }, track);
  } else if (process.platform === "linux") {
    await approvedCommand(python, ["-I", "-S", "-c", linuxMove, source, destination], process.env, track);
  } else {
    throw new Error("The no-replacement relocation tool is unavailable.");
  }
}

export async function repairWorktrees(git: string, owner: string, target: string | undefined,
  environment: NodeJS.ProcessEnv, track: Track): Promise<void> {
  const args = ["-C", owner, "-c", "core.fsmonitor=false", "worktree", "repair", ...(target ? [target] : [])];
  const script = `
    const { spawn } = require("node:child_process");
    const { createInterface } = require("node:readline");
    const input = createInterface({ input: process.stdin });
    process.exitCode = 2;
    input.once("line", (line) => {
      input.close();
      if (line !== ${JSON.stringify(permit)}) return;
      const [program, ...args] = process.argv.slice(1);
      const git = spawn(program, args, { stdio: "ignore", windowsHide: true });
      git.on("error", () => { process.exitCode = 1; });
      git.on("exit", (code) => { process.exitCode = code === 0 ? 0 : 1; });
    });
  `;
  const childEnvironment = { ...environment };
  delete childEnvironment.NODE_OPTIONS;
  await approvedCommand(process.execPath, ["--input-type=commonjs", "-e", script, "--", git, ...args], childEnvironment, track);
}
