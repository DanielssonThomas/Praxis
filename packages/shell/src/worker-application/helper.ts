import { spawn, type ChildProcess } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const reply = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal(["started", "waiting", "verifying", "verified", "closed"]) }),
  z.strictObject({ state: z.literal("owned"), pid: z.int().positive() }),
  z.strictObject({ state: z.literal("failed"), reason: z.string().max(64) }),
]);
type Reply = z.infer<typeof reply>;
type Request =
  | { command: "start"; execution: { checkout: string; node: string; manager: string; startScript: string; verifyScript: string;
    port: number; closurePath: string; closureNonce: string } }
  | { command: "observe" | "verify" | "close" };
const limit = 8_192;

export async function installedOwner() {
  const path = process.env.PRAXIS_WORKER_APPLICATION_HELPER;
  if (process.platform !== "win32" || process.arch !== "x64" || !path || !isAbsolute(path) || !/\.exe$/i.test(path)) return;
  try {
    if ((await lstat(path)).isFile() && await realpath(path) === path) return path;
  } catch { /* This launch did not qualify a native owner. */ }
}

export class ApplicationOwner {
  private readonly child: ChildProcess;
  private readonly exited: Promise<boolean>;
  private pending?: { resolve: (reply: Reply) => void; reject: (error: Error) => void };
  private remainder = "";

  constructor(executable: string, checkout: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(executable, ["--praxis-worker-application"], {
      cwd: checkout, windowsHide: true, env: { ...env, PRAXIS_PRIVATE_WORKER_APP: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.exited = new Promise((resolve) => {
      this.child.once("error", () => {
        this.pending?.reject(new Error("The native application owner failed to start."));
        resolve(this.child.pid === undefined);
      });
      this.child.once("exit", () => {
        this.pending?.reject(new Error("The native application owner stopped."));
        resolve(true);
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
    if (await Promise.race([this.exited, delay(1_500, false)])) return acknowledged;
    // ChildProcess owns this exact guardian handle. Its Job handle closes when it exits.
    this.child.kill();
    await Promise.race([this.exited, delay(1_500, false)]);
    return false;
  }
}
