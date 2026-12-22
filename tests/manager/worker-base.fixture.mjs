import { execFile as native } from "node:child_process";
import { registerHooks } from "node:module";
import { promisify } from "node:util";

const execute = promisify(native);
let probe;

export function execFile(...args) { return native(...args); }
execFile[promisify.custom] = async (executable, args, options) => {
  if (args.includes("rev-parse") && args.includes("--verify")) {
    probe.timeouts.push(options.timeout);
    if (probe.failures.includes(probe.timeouts.length)) {
      await probe.onFailure?.();
      throw Object.assign(new Error("private diagnostic and command"), { killed: true, signal: "SIGTERM" });
    }
  }
  return execute(executable, args, options);
};

export async function workerBaseProbe(failures) {
  const entry = new URL("../../packages/shell/dist/manager/delegation.js?base-test", import.meta.url);
  const dependency = new URL("../worker/worktree-git.js?base-test", entry);
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === entry.href && specifier === "../worker/worktree-git.js")
      return { url: dependency.href, shortCircuit: true };
    if (context.parentURL === dependency.href && specifier === "node:child_process")
      return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  } });
  try {
    probe = { timeouts: [], failures, routes: (await import(entry)).managerDelegationRoutesFromEnv };
    return probe;
  } finally { hook.deregister(); }
}
