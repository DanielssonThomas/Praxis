import { parse } from "yaml";
import { preparationDeadlineMessage } from "@praxis/mcp";
import { z } from "zod";
import { join } from "node:path";
import { readGitMetadata } from "../git-layout.js";
import { qualifiesLocalDependencies } from "./local-dependencies.js";
import { findManager, installedRuntimeMatches, npmArgumentParser, qualified, runtimeLibc, runtimeMatches } from "./tools.js";
import type { Manager } from "./models/tools.model.js";
import type { Project } from "./models/project.model.js";

const files = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock",
  "bun.lock", "bun.lockb", ".npmrc", "pnpm-workspace.yaml", ".node-version", ".nvmrc", ".tool-versions"] as const;
const foreign = ["yarn.lock", "bun.lock", "bun.lockb"] as const;
const scriptName = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;
const readyPath = z.string().max(200).regex(/^\/(?:[A-Za-z0-9_~.-]+\/?)*$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".."));
const declaration = z.object({
  packageManager: z.string().optional(),
  engines: z.object({ node: z.string().optional(), npm: z.string().optional(), pnpm: z.string().optional() }).optional(),
  os: z.array(z.string()).optional(),
  cpu: z.array(z.string()).optional(),
  libc: z.array(z.string()).optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  praxisPreparation: z.strictObject({
    verify: z.string().regex(scriptName).optional(),
    browsers: z.array(z.enum(["chromium", "firefox", "webkit"])).min(1).max(3).optional(),
    headlessChromium: z.boolean().optional(),
    application: z.strictObject({
      start: z.string().regex(scriptName),
      readyPath: readyPath.default("/"),
    }).optional(),
  }).refine(({ headlessChromium, browsers }) => !headlessChromium || browsers?.includes("chromium")).optional(),
});

export class PreparationUnavailable extends Error {}
export class PreparationDeadlineExceeded extends Error {
  constructor() { super(preparationDeadlineMessage); }
}

function missingFile(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function contents(checkout: string) {
  const entries = await Promise.all(files.map(async (name) => {
    try { return [name, await readGitMetadata(join(checkout, name), name.endsWith("lock.json") || name.endsWith("lock.yaml") ? 8 * 1024 * 1024 : 960_000)] as const; }
    catch (error) {
      if (missingFile(error)) return [name, undefined] as const;
      if (name === "bun.lockb") return [name, "present"] as const;
      throw new PreparationUnavailable("The project has unreadable, redirected or oversized dependency inputs.");
    }
  }));
  return Object.fromEntries(entries) as Record<typeof files[number], string | undefined>;
}

function acceptedValue(values: string[] | undefined, actual: string): boolean {
  if (!values || values.length === 0) return true;
  const positive = values.filter((value) => !value.startsWith("!"));
  return !values.includes("!" + actual) && (positive.length === 0 || positive.includes(actual) || positive.includes("any"));
}

function managerFor(input: Awaited<ReturnType<typeof contents>>, declared?: string): Manager | undefined {
  const npm = Boolean(input["package-lock.json"] || input["npm-shrinkwrap.json"]);
  const pnpm = Boolean(input["pnpm-lock.yaml"]);
  if (foreign.some((file) => input[file] !== undefined) || npm === pnpm) return;
  const selected = npm ? "npm" : "pnpm";
  if (declared && !declared.startsWith(selected + "@")) return;
  return selected;
}

export async function inspectProject(checkout: string, workspace: string) {
  const inputs = await contents(checkout);
  if (!inputs["package.json"]) throw new PreparationUnavailable("No root Node project manifest was found.");
  let parsed: z.infer<typeof declaration>;
  try { parsed = declaration.parse(JSON.parse(inputs["package.json"])); }
  catch { throw new PreparationUnavailable("The root project manifest has invalid preparation or runtime declarations."); }
  const manager = managerFor(inputs, parsed.packageManager);
  if (!manager) throw new PreparationUnavailable("Use an unambiguous npm or pnpm lockfile with its declared package manager.");
  return { checkout, workspace, manager, inputs, parsed };
}

export async function qualifyProject(project: Project) {
  const { checkout, workspace, manager, inputs, parsed } = project;
  const version = qualified[manager];
  if (parsed.packageManager && parsed.packageManager !== manager + "@" + version) {
    throw new PreparationUnavailable("The declared package manager version is outside the currently qualified range.");
  }
  const toolVersions = inputs[".tool-versions"]?.match(/^nodejs\s+([^#\r\n]+)/m)?.[1].trim();
  const runtimeHints = [parsed.engines?.node, inputs[".node-version"]?.trim(), inputs[".nvmrc"]?.trim(), toolVersions];
  const matches = await Promise.all(runtimeHints.map((hint) => runtimeMatches(hint, checkout, workspace)));
  if (!matches.every(Boolean) || !acceptedValue(parsed.os, process.platform) || !acceptedValue(parsed.cpu, process.arch) ||
      (parsed.libc?.length && (!runtimeLibc || !acceptedValue(parsed.libc, "glibc")))) {
    throw new PreparationUnavailable("The project requires a different Node runtime, operating system or architecture.");
  }
  if (!await runtimeMatches(parsed.engines?.[manager], checkout, workspace, version) || !await installedRuntimeMatches()) {
    throw new PreparationUnavailable("The declared package manager engine or packaged Node runtime is unavailable.");
  }
  // The download/cache location and process credentials are supplied by Praxis. Conflicting declarations use on-demand setup.
  const npmrc = inputs[".npmrc"] ?? "";
  if (/^\s*(?:cache|store-dir|virtual-store-dir|node-options|script-shell|userconfig|globalconfig|global|prefix|logs-dir|location)\s*=/im.test(npmrc) ||
      /^\s*[^#;\r\n]*(?:_auth(?:token)?|_password|password)\s*=/im.test(npmrc) || /\$\{[^}]+\}/.test(npmrc)) {
    throw new PreparationUnavailable("The project declares custom storage, script runtime or credential configuration. Prepare it on demand.");
  }
  if (manager === "pnpm") {
    let config;
    try { config = parse(inputs["pnpm-workspace.yaml"] ?? "") as Record<string, unknown> | null; }
    catch { throw new PreparationUnavailable("The pnpm workspace configuration is unavailable."); }
    if (config?.packageImportMethod !== "copy" || config.nodeLinker !== "isolated" ||
        config.enableGlobalVirtualStore !== false || config.sideEffectsCache !== false || config.verifyStoreIntegrity === false ||
        ["storeDir", "virtualStoreDir", "modulesDir", "globalVirtualStoreDir", "pnpmfile"].some((key) => key in config)) {
      throw new PreparationUnavailable("Download reuse needs declared pnpm copy mode, an isolated linker and disabled global and side-effect stores.");
    }
    if (await readGitMetadata(join(checkout, ".pnpmfile.cjs"), 1_000_000) !== undefined) {
      throw new PreparationUnavailable("This pnpm project uses custom install hooks. Prepare it on demand.");
    }
  }
  const tool = await findManager(manager, checkout, workspace);
  if (!tool) throw new PreparationUnavailable("The qualified " + manager + " " + version + " executable is unavailable.");
  const lockfile = manager === "npm" ? JSON.parse(inputs["npm-shrinkwrap.json"] ?? inputs["package-lock.json"]!)
    : parse(inputs["pnpm-lock.yaml"]!);
  const npm = manager === "npm" ? npmArgumentParser(tool) : undefined;
  if (!await qualifiesLocalDependencies(checkout, manager, JSON.parse(inputs["package.json"]!), lockfile, npm)) {
    throw new PreparationUnavailable("A local dependency leaves the checkout or uses an unqualified path. Prepare it on demand.");
  }
  const verify = parsed.praxisPreparation?.verify;
  if (verify && !Object.hasOwn(parsed.scripts ?? {}, verify)) {
    throw new PreparationUnavailable("The declared application verification script is missing from the project manifest.");
  }
  const application = parsed.praxisPreparation?.application;
  if (application && (!verify || !Object.hasOwn(parsed.scripts ?? {}, application.start) || verify === application.start)) {
    throw new PreparationUnavailable("The application needs distinct declared start and verification scripts.");
  }
  return { ...project, version, tool, verify, application, browsers: [...new Set(parsed.praxisPreparation?.browsers ?? [])],
    headlessChromium: parsed.praxisPreparation?.headlessChromium === true };
}

export async function projectInputsUnchanged(project: Project) {
  const current = await contents(project.checkout);
  return files.every((name) => current[name] === project.inputs[name]);
}
