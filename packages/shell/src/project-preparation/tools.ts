import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isWithin, readGitMetadata, rejectRedirects } from "../git-layout.js";

export type Manager = "npm" | "pnpm";
export const qualified = { npm: "11.19.1", pnpm: "11.25.0" } as const;
const execute = promisify(execFile);

const system = /^(systemroot|windir|systemdrive|comspec|pathext|processor_architecture|number_of_processors)$/i;
const nodeDirectory = dirname(process.execPath);
const searchPath = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
const applicationDirectory = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]$/, "");
const installedHost = basename(applicationDirectory) === "app" && basename(dirname(applicationDirectory)) === "host";
const resourceNpm = join(dirname(applicationDirectory), "bin", "node_modules", "npm", "bin", "npm-cli.js");

export function preparationEnvironment(workdir: string, workspace: string, personalData: string) {
  const path = [nodeDirectory, ...searchPath.filter((directory) => !isWithin(workspace, directory) && !isWithin(workdir, directory))];
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => system.test(key))),
    PATH: [...new Set(path)].join(delimiter),
    HOME: personalData, USERPROFILE: personalData, LOCALAPPDATA: personalData, APPDATA: personalData,
    XDG_CACHE_HOME: personalData, XDG_CONFIG_HOME: personalData, PNPM_HOME: personalData,
    TEMP: personalData, TMP: personalData, TMPDIR: personalData,
    NPM_CONFIG_USERCONFIG: join(personalData, "user.npmrc"),
    NPM_CONFIG_GLOBALCONFIG: join(personalData, "global.npmrc"),
    NPM_CONFIG_UPDATE_NOTIFIER: "false", COREPACK_ENABLE_NETWORK: "0",
  };
}

function executableCandidates(manager: Manager): string[] {
  if (manager === "npm" && installedHost) return [resourceNpm];
  const script = manager === "npm" ? "npm-cli.js" : "pnpm.mjs";
  const explicit = manager === "pnpm" ? process.env.PRAXIS_PROJECT_PNPM_CLI : undefined;
  return [...(explicit && isAbsolute(explicit) ? [explicit] : []), ...[nodeDirectory, ...searchPath].flatMap((bin) => [
    join(bin, "node_modules", manager, "bin", script),
    join(dirname(bin), "lib", "node_modules", manager, "bin", script),
    ...(process.platform === "win32" ? [] : [join(bin, manager)]),
  ])];
}

export async function findManager(manager: Manager, checkout: string, workspace: string) {
  for (const candidate of executableCandidates(manager)) {
    try {
      const cli = await realpath(candidate);
      if (candidate === resourceNpm && installedHost) {
        if (cli !== candidate) continue;
        await rejectRedirects(dirname(cli));
      }
      if (isWithin(checkout, cli) || isWithin(workspace, cli) || !(await lstat(cli)).isFile()) continue;
      const data = JSON.parse((await readGitMetadata(join(dirname(dirname(cli)), "package.json"), 64 * 1024)) ?? "{}");
      if (data.name === manager && data.version === qualified[manager]) return cli;
    } catch { /* Another trusted installation may provide the requested version. */ }
  }
}

export async function runtimeMatches(engines: unknown, checkout: string, workspace: string): Promise<boolean> {
  if (engines === undefined) return true;
  if (typeof engines !== "string" || engines.length > 128) return false;
  const cli = await findManager("npm", checkout, workspace);
  if (!cli) return engines.replace(/^v/, "") === process.versions.node;
  try {
    const semver: { satisfies(version: string, range: string): boolean } = createRequire(cli)("semver");
    return semver.satisfies(process.versions.node, engines);
  } catch { return false; }
}

export async function runTool(cli: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number) {
  try {
    const result = await execute(process.execPath, [cli, ...args], { cwd, env, windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024 });
    return { ok: true, stdout: result.stdout };
  } catch { return { ok: false, stdout: "" }; }
}
