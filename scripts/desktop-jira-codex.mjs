import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
export async function connectJira(codex) {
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
  const child = spawn(codex, ["app-server"], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const pending = new Map();
  let next = 0;
  function close() {
    child.kill();
    for (const p of pending.values())
      p.reject(new Error("Codex connection closed."));
    pending.clear();
  }
  child.on("error", close);
  child.on("exit", close);
  child.stdin.on("error", close);
  createInterface({ input: child.stdout }).on("line", (line) => {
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
