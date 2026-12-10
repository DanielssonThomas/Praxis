import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isWithin, rejectRedirects } from "../git-layout.js";
import type { NpmPackageArg } from "./models/tools.model.js";
import type { ObjectData } from "./models/local-dependencies.model.js";

const isRecord = (value: unknown): value is ObjectData => Boolean(value && typeof value === "object" && !Array.isArray(value));
const mapping = (value: unknown): ObjectData => isRecord(value) ? value : {};
const dependencyGroups = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const relative = /^\.{1,2}(?:[/\\]|$)/;
const local = /^(?:file|link):/i;

async function privatePath(checkout: string, path: string, expected?: "directory" | "file") {
  if (path === checkout || !isWithin(checkout, path)) return false;
  try {
    const info = await lstat(path);
    const directory = info.isDirectory() && expected !== "file";
    const archive = info.isFile() && expected !== "directory" && /\.(?:tgz|tar\.gz|tar)$/i.test(path);
    if (!directory && !archive) return false;
    await rejectRedirects(info.isFile() ? resolve(path, "..") : path);
    return await realpath(path) === path;
  } catch { return false; }
}

async function relativePath(checkout: string, parent: string, requested: string, expected?: "directory") {
  if (!requested || isAbsolute(requested) || /^[A-Za-z]:|^[/\\]|^~/.test(requested)) return false;
  return privatePath(checkout, resolve(parent, requested), expected);
}

async function pnpmPath(checkout: string, parent: string, value: string) {
  const requested = value.replace(local, "").replace(/^workspace:/i, "");
  if (/%[a-f0-9]{2}/i.test(requested)) return false;
  return relativePath(checkout, parent, requested);
}

async function checkSpec(checkout: string, parent: string, value: unknown, npm?: NpmPackageArg) {
  if (typeof value !== "string") return true;
  if (/^git\+file:/i.test(value)) return false;
  if (npm) {
    try {
      const parsed = npm(value, parent);
      if (parsed.type === "file" || parsed.type === "directory") {
        return typeof parsed.fetchSpec === "string" && await privatePath(checkout, parsed.fetchSpec, parsed.type);
      }
    } catch { return false; }
    return true;
  }
  const workspacePath = value.startsWith("workspace:") && /^(?:\.|[/\\]|[A-Za-z]:)/.test(value.slice(10));
  if (local.test(value) || workspacePath || relative.test(value) || /^[/\\]|^[A-Za-z]:|^~/.test(value)) {
    return pnpmPath(checkout, parent, value);
  }
  return true;
}

function packageLocation(name: string) {
  return name === "" || (!/[:\\\u0000-\u001f]/u.test(name) &&
    name.split("/").every((segment) => segment && segment !== "." && segment !== ".."));
}

export async function qualifiesLocalDependencies(checkout: string, manager: "npm" | "pnpm", manifest: unknown,
  lockfile: unknown, npm?: NpmPackageArg) {
  if (manager === "npm" && !npm) return false;
  for (const group of dependencyGroups) {
    for (const spec of Object.values(mapping(mapping(manifest)[group]))) {
      if (!await checkSpec(checkout, checkout, spec, npm)) return false;
    }
  }
  const lock = mapping(lockfile);
  if (manager === "npm") {
    if ((lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) || !isRecord(lock.packages) ||
        !isRecord(lock.packages[""])) return false;
    for (const [name, data] of Object.entries(lock.packages)) {
      if (!packageLocation(name) || !isRecord(data)) return false;
      if (data.link === true) {
        // Arborist uses this relative lock location literally when constructing a Link.
        if (typeof data.resolved !== "string" || !await relativePath(checkout, checkout, data.resolved, "directory")) return false;
      } else if (!await checkSpec(checkout, checkout, data.resolved, npm)) return false;
    }
    return true;
  }
  for (const [name, entry] of Object.entries(mapping(lock.importers))) {
    const parent = resolve(checkout, name);
    if (!isWithin(checkout, parent)) return false;
    for (const group of dependencyGroups) {
      for (const dependency of Object.values(mapping(mapping(entry)[group]))) {
        const data = mapping(dependency);
        if (!await checkSpec(checkout, parent, data.specifier) ||
            !await checkSpec(checkout, typeof data.version === "string" && data.version.startsWith("file:") ? checkout : parent, data.version)) return false;
      }
    }
  }
  for (const [name, entry] of Object.entries(mapping(lock.packages))) {
    const path = name.match(/@((?:file|link):.+)$/)?.[1];
    if (path && !await checkSpec(checkout, checkout, path)) return false;
    const resolution = mapping(mapping(entry).resolution);
    if (!await checkSpec(checkout, checkout, resolution.tarball)) return false;
    if (typeof resolution.directory === "string" && !await pnpmPath(checkout, checkout, resolution.directory)) return false;
  }
  return true;
}
