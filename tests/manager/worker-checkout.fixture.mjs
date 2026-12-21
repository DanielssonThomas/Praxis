import { execFile as native } from "node:child_process";
import { registerHooks } from "node:module";
import { promisify } from "node:util";

const execute = promisify(native);
let current;

// Exercise a real isolated checkout, then simulate whether the configured deadline would
// accept its completion. A child can populate the directory even after its parent timed out.
export function execFile(...args) { return native(...args); }
execFile[promisify.custom] = async (executable, args, options) => {
  const checkout = args.some((arg, index) => arg === "worktree" && args[index + 1] === "add");
  (checkout ? current.creations : current.probes).push(options.timeout);
  const result = await execute(executable, args, options);
  if (checkout) {
    await current.afterCreation?.();
    if (current.duration >= options.timeout) {
      throw Object.assign(new Error("private checkout diagnostics"), { killed: true, signal: "SIGTERM" });
    }
  }
  return result;
};

export async function checkoutDuration(duration) {
  const entry = new URL("../../packages/shell/dist/hermes-worktrees.js?checkout-test", import.meta.url);
  const dependency = new URL("./worker/worktree-git.js?checkout-test", entry);
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === entry.href && specifier === "./worker/worktree-git.js") {
      return { url: dependency.href, shortCircuit: true };
    }
    if (context.parentURL === dependency.href && specifier === "node:child_process") {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  } });
  try {
    current = { duration, creations: [], probes: [], service: (await import(entry)).HermesWorktreeService };
    return current;
  } finally { hook.deregister(); }
}
