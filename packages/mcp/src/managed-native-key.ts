import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

function unqualified(): never {
  throw new Error("Unqualified managed connection.");
}

function qualifiedSharedHome(home: unknown): boolean {
  if (home === undefined) return true;
  if (typeof home !== "string" || !isAbsolute(home)) return false;
  try {
    return lstatSync(home).isDirectory() && realpathSync.native(home) === home;
  } catch {
    return false;
  }
}

export function managedNativeKey(path: string, origin: string, operatorDigest: string): string {
  const info = lstatSync(path);
  if (!info.isFile() || info.size > 1_048_576 || realpathSync.native(path) !== path) unqualified();
  const state = JSON.parse(readFileSync(path, "utf8"));
  if (state.schemaVersion !== 1 || state.prepared !== true || !qualifiedSharedHome(state.sharedCodexHome) ||
      typeof state.operatorToken !== "string" || createHash("sha256").update(state.operatorToken).digest("hex") !== operatorDigest ||
      origin !== `http://127.0.0.1:${state.manager?.port}/p/${state.managerProfile}` ||
      !/^[A-Za-z0-9_-]{43}$/.test(state.manager?.gateway)) unqualified();
  return state.manager.gateway;
}
