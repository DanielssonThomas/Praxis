import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isWithin, rejectRedirects } from "../git-layout.js";

type ObjectData = Record<string, unknown>;
const mapping = (value: unknown): ObjectData => (value && typeof value === "object" && !Array.isArray(value)) ? value as ObjectData : {};
const dependencyGroups = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const relative = /^\.{1,2}(?:[/\\]|$)/;
const local = /^(?:file|link):/i;

async function ownsPath(checkout: string, parent: string, value: string) {
  const requested = decodeURIComponent(value.replace(local, "").replace(/^workspace:/i, ""));
  if (!requested || isAbsolute(requested) || /^[A-Za-z]:|^[/\\]|^~/.test(requested)) return false;
  const path = resolve(parent, requested);
  if (path === checkout || !isWithin(checkout, path)) return false;
  try {
    const info = await lstat(path);
    if (!info.isDirectory() && !(info.isFile() && /\.tgz$/i.test(path))) return false;
    await rejectRedirects(info.isFile() ? resolve(path, "..") : path);
    return await realpath(path) === path;
  } catch { return false; }
}

async function checkSpec(checkout: string, parent: string, value: unknown) {
  if (typeof value !== "string") return true;
  const workspacePath = value.startsWith("workspace:") && /^(?:\.|[/\\]|[A-Za-z]:)/.test(value.slice(10));
  if (local.test(value) || workspacePath || relative.test(value) || /^[/\\]|^[A-Za-z]:|^~/.test(value)) {
    return ownsPath(checkout, parent, value);
  }
  return true;
}

export async function qualifiesLocalDependencies(checkout: string, manager: "npm" | "pnpm", manifest: unknown, lockfile: unknown) {
  for (const group of dependencyGroups) {
    for (const spec of Object.values(mapping(mapping(manifest)[group]))) {
      if (!await checkSpec(checkout, checkout, spec)) return false;
    }
  }
  const lock = mapping(lockfile);
  if (manager === "npm") {
    for (const entry of Object.values(mapping(lock.packages))) {
      const data = mapping(entry);
      if (data.link === true) {
        if (typeof data.resolved !== "string" || !await ownsPath(checkout, checkout, data.resolved)) return false;
      } else if (!await checkSpec(checkout, checkout, data.resolved)) return false;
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
    if (typeof resolution.directory === "string" && !await ownsPath(checkout, checkout, resolution.directory)) return false;
  }
  return true;
}
