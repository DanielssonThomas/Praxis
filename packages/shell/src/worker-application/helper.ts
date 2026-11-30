import { spawn, type ChildProcess } from "node:child_process";
import { realpath } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { rejectRedirects } from "../git-layout.js";

const reply = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal(["registered", "started", "waiting", "verifying", "verified", "closed"]) }),
  z.strictObject({ state: z.literal("owned"), pid: z.int().positive() }),
  z.strictObject({ state: z.literal("failed"), reason: z.string().max(64) }),
]);
type Reply = z.infer<typeof reply>;
type Request =
  | { command: "register"; closure: { path: string; nonce: string } }
  | { command: "start"; execution: { checkout: string; node: string; manager: string; startScript: string; verifyScript: string;
    port: number } }
  | { command: "observe" | "verify" | "close" };
const limit = 8_192;
const nativePath = promisify(realpath.native);

function ordinaryWindowsPath(path: string) {
  return path.replace(/^\\\\\?\\(?=[a-z]:\\)/i, "").replace(/^\\\\\?\\UNC\\/i, "\\\\");
}

export async function installedOwner() {
  const path = ordinaryWindowsPath(process.env.PRAXIS_WORKER_APPLICATION_HELPER ?? "");
  if (process.platform !== "win32" || process.arch !== "x64" || !path || !isAbsolute(path) || !/\.exe$/i.test(path)) return;
  try {
    await rejectRedirects(dirname(path));
    if ((await lstat(path)).isFile()) return ordinaryWindowsPath(await nativePath(path));
  } catch { /* This launch did not qualify a native owner. */ }
}

export class ApplicationOwner {
  private readonly child: ChildProcess;
  private readonly exited: Promise<boolean>;
  private pending?: { resolve: (reply: Reply) => void; reject: (error: Error) => void };
  private remainder = "";

  constructor(executable: string, checkout: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(executable, ["--praxis-worker-application"], {
      // The guardian must survive controller exit long enough to settle its Job and write the receipt.
      cwd: checkout, detached: true, windowsHide: true, env: { ...env, PRAXIS_PRIVATE_WORKER_APP: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.exited = new Promise((resolve) => {
      this.child.once("error", () => {
        this.pending?.reject(new Error("The native application owner failed to start."));
        if (this.child.pid === undefined) resolve(true);
      });
      // A clean exit can arrive before the flushed protocol acknowledgement drains.
      this.child.once("close", (code, signal) => {
        this.pending?.reject(new Error("The native application owner stopped."));
        resolve(code === 0 && signal === null);
      });
    });
    this.child.stdin?.on("error", () => this.pending?.reject(new Error("The native owner pipe closed.")));
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.receive(chunk));
  }

  get pid() { return this.child.pid; }

  private receive(chunk: string) {
    this.remainder += chunk;
    if (this.remainder.length > limit) {
      this.pending?.reject(new Error("The native application owner exceeded its protocol limit."));
      return;
    }
    const newline = this.remainder.indexOf("\n");
    if (newline < 0) return;
    const line = this.remainder.slice(0, newline);
    this.remainder = this.remainder.slice(newline + 1);
    const pending = this.pending;
    if (!pending) return;
    try { pending.resolve(reply.parse(JSON.parse(line))); }
    catch { pending.reject(new Error("The native application owner returned an invalid receipt.")); }
  }

  async send(request: Request): Promise<Reply> {
    if (!this.child.stdin || !this.pid || this.pending) throw new Error("The native application owner is unavailable.");
    const input = JSON.stringify(request);
    if (Buffer.byteLength(input) >= limit) throw new Error("The native application request exceeds its protocol limit.");
    let timer;
    try {
      return await new Promise<Reply>((resolve, reject) => {
        this.pending = { resolve, reject };
        timer = setTimeout(() => reject(new Error("The native owner response timed out.")), request.command === "close" ? 4_500 : 2_000);
        this.child.stdin!.write(input + "\n");
      });
    } finally {
      clearTimeout(timer);
      this.pending = undefined;
    }
  }

  async close(): Promise<boolean> {
    let acknowledged = false;
    if (this.pid === undefined) return this.exited;
    if (this.child.exitCode === null && this.child.signalCode === null) {
      acknowledged = (await this.send({ command: "close" }).catch(() => undefined))?.state === "closed";
      this.child.stdin?.end();
    }
    const settled = await Promise.race([this.exited, delay(1_500, undefined)]);
    if (settled !== undefined) return settled && acknowledged;
    // ChildProcess owns this exact guardian handle. Its Job handle closes when it exits.
    this.child.kill();
    await Promise.race([this.exited, delay(1_500, false)]);
    return false;
  }
}
