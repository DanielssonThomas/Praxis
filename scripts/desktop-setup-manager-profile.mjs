import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { parseEnv } from "node:util";
import { isMap, parseDocument } from "yaml";
import { readLocalFile, workerProfile, writeLocalFile } from "./desktop-setup-profiles.mjs";
import { existingHermesHomes } from "./desktop-setup-providers.mjs";
import { isPhysicalPath } from "./hermes-profile-setup.mjs";

const toolSettings = ["tools", "custom_toolsets", "terminal", "browser", "web", "vision", "image_gen",
  "video", "tts", "code_execution", "delegation", "secrets"];
const fingerprint = (value) => value === undefined ? undefined : createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safeName = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
const record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const names = (value) => Array.isArray(value) && value.every((name) => typeof name === "string") ? value : undefined;

async function configFile(directory) {
  const text = await readLocalFile(join(directory, "config.yaml"));
  if (text === undefined) return;
  const parsed = parseDocument(text, { logLevel: "silent" });
  if (parsed.errors.length || !isMap(parsed.contents)) throw new Error("Hermes profile configuration is invalid.");
  return parsed;
}

async function sourceProfile(state, target) {
  for (const home of state.sharedCodexHome ? [state.sharedCodexHome] : existingHermesHomes()) {
    const active = basename(dirname(home)).toLowerCase() === "profiles" ? undefined
      : (await readLocalFile(join(home, "active_profile")).catch(() => undefined))?.trim();
    const selected = safeName(active) && !["default", state.managerProfile, workerProfile].includes(active)
      ? join(home, "profiles", active) : home;
    if (!relative(target, selected) || [state.managerProfile, workerProfile].includes(basename(selected))) continue;
    if (!await isPhysicalPath(selected).catch(() => false)) continue;
    const config = await configFile(selected);
    if (config || await isPhysicalPath(join(selected, "skills")).catch(() => false)) {
      return { home: selected, config: config?.toJS({ maxAliasCount: 0 }) ?? {} };
    }
  }
}

function desiredSettings(source, current, applied) {
  const inherited = new Map();
  const set = (path, value) => { if (value !== undefined) inherited.set(JSON.stringify(path), value); };
  const config = source?.config ?? {};
  const selection = record(config.platform_toolsets);
  const api = names(selection.api_server);
  const cli = names(selection.cli) ?? ["hermes-cli"];
  const inheritedPlatform = JSON.stringify(["platform_toolsets", "api_server"]);
  if (!current.has("toolsets") || current.hasIn(["platform_toolsets", "api_server"]) || applied.fields?.[inheritedPlatform]) {
    set(["platform_toolsets", "api_server"], api ?? (cli.length ? [...new Set([...cli, "kanban"])] : cli));
  }
  if (!source) return inherited;
  for (const key of toolSettings) set([key], config[key]);
  for (const key of ["disabled_toolsets", "disabled_tools"]) set(["agent", key], config.agent?.[key]);
  for (const [server, settings] of Object.entries(record(config.mcp_servers))) {
    if (safeName(server) && server !== "praxis") set(["mcp_servers", server], settings);
  }
  set(["skills", "disabled"], config.skills?.disabled);
  const disabled = record(config.skills?.platform_disabled);
  set(["skills", "platform_disabled", "api_server"], disabled.api_server ?? disabled.cli);
  return inherited;
}

function reconcile(previous, desired, read, set, remove) {
  const updated = {};
  for (const name of new Set([...Object.keys(record(previous)), ...desired.keys()])) {
    const current = read(name);
    const prior = previous?.[name];
    const next = desired.get(name);
    if (current !== undefined && (!prior || (fingerprint(current) !== prior && fingerprint(current) !== fingerprint(next)))) continue;
    if (next === undefined) {
      if (current !== undefined) remove(name);
    } else {
      updated[name] = fingerprint(next);
      if (current === undefined || updated[name] !== fingerprint(current)) set(name, next);
    }
  }
  return updated;
}

const protectedVariable = /^(?:PRAXIS_|API_SERVER_|AXIOM_|HERMES_(?:HOME|RUNTIME_|KANBAN_|MANAGED_|PROFILE_)|NODE_|PYTHON|PATH$|HOME$|SYSTEMROOT$)/;

async function mergeToolEnvironment(directory, source, settings, previous, toolVariables) {
  const sourceEnv = source ? parseEnv(await readLocalFile(join(source.home, ".env")) ?? "") : {};
  const wanted = new Map();
  for (const [, key] of JSON.stringify(settings).matchAll(/\$\{([A-Z][A-Z0-9_]*)(?=[:}])/g)) {
    if (!protectedVariable.test(key) && Object.hasOwn(sourceEnv, key)) wanted.set(key, sourceEnv[key]);
  }
  if (Object.keys(sourceEnv).some((key) => !wanted.has(key) && !protectedVariable.test(key))) {
    for (const key of await toolVariables()) {
      if (/^[A-Z][A-Z0-9_]*$/.test(key) && !protectedVariable.test(key) && Object.hasOwn(sourceEnv, key)) {
        wanted.set(key, sourceEnv[key]);
      }
    }
  }
  const file = join(directory, ".env");
  const text = await readLocalFile(file) ?? "";
  const environment = parseEnv(text);
  const changed = new Map();
  const updated = reconcile(previous, wanted, (key) => environment[key],
    (key, value) => changed.set(key, value), (key) => changed.set(key, undefined));
  if (changed.size) {
    const preserved = text.split(/\r?\n/).filter((line) => !changed.has(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1]));
    const added = [...changed].flatMap(([key, value]) => value === undefined ? [] : [key + "=" + JSON.stringify(value)]);
    await writeLocalFile(file, [preserved.join("\n").trimEnd(), ...added, ""].filter(Boolean).join("\n") + "\n");
  }
  return updated;
}

function linkSkillDirectories(config, source, previous) {
  const path = ["skills", "external_dirs"];
  const existing = config.getIn(path);
  const directories = names(existing?.toJSON?.());
  if (existing !== undefined && !directories) return [];
  const local = (directories ?? []).filter((directory) => !previous.includes(directory));
  const linked = source ? [...new Set([join(source.home, "skills"), ...(names(source.config.skills?.external_dirs) ?? [])])]
    .filter((directory) => !local.includes(directory)) : [];
  const combined = [...local, ...linked];
  if (JSON.stringify(combined) !== JSON.stringify(directories ?? [])) config.setIn(path, combined);
  return linked;
}

export async function prepareManagerProfile(directory, state, toolVariables) {
  if (!await isPhysicalPath(directory).catch(() => false)) return;
  const config = await configFile(directory);
  if (!config) return;
  const source = await sourceProfile(state, directory);
  const receipt = join(directory, ".praxis-profile-settings.json");
  const previous = JSON.parse(await readLocalFile(receipt) ?? "{}");
  const desired = desiredSettings(source, config, previous);
  const before = config.toString();
  const pathOf = (key) => JSON.parse(key);
  const fields = reconcile(previous.fields, desired, (key) => {
    const value = config.getIn(pathOf(key));
    return value?.toJSON?.() ?? value;
  }, (key, value) => config.setIn(pathOf(key), value), (key) => config.deleteIn(pathOf(key)));
  const linkedSkills = linkSkillDirectories(config, source, names(previous.linkedSkills) ?? []);
  const nativeSettings = config.toJS({ maxAliasCount: 0 });
  const env = await mergeToolEnvironment(directory, source,
    Object.entries(nativeSettings).filter(([key]) => key === "mcp_servers" || toolSettings.includes(key)), previous.env, toolVariables);
  const after = config.toString();
  if (after !== before) await writeLocalFile(join(directory, "config.yaml"), after);
  const updated = { fields, env, linkedSkills };
  if (JSON.stringify(updated) !== JSON.stringify(previous)) await writeLocalFile(receipt, JSON.stringify(updated) + "\n");
}

export async function disableManagedAutoDecomposition(directory) {
  if (!await isPhysicalPath(directory)) throw new Error("The managed Hermes gateway directory changed.");
  const file = join(directory, "config.yaml");
  const before = await readLocalFile(file);
  const document = parseDocument(before ?? "", { logLevel: "silent" });
  if (document.errors.length || !isMap(document.contents)) throw new Error("The managed gateway configuration is invalid.");
  const path = ["kanban", "auto_decompose"];
  if (document.getIn(path) === false) return;
  document.setIn(path, false);
  await writeLocalFile(file, document.toString(), { async beforeCommit() {
    if (!await isPhysicalPath(directory) || await readLocalFile(file) !== before) {
      throw new Error("The managed gateway configuration changed.");
    }
  } });
}

export async function installWorkspaceInitSkill(directory) {
  await installManagedSkill(directory, "praxis-workspace-init", "praxis-workspace-init.md");
  await installManagedSkill(directory, "ticket", "hermes-manager-skill-ticket.md");
}

async function installManagedSkill(directory, name, asset) {
  for (const target of [join(directory, "skills"), join(directory, "skills", name)]) {
    if (!await isPhysicalPath(dirname(target))) return;
    try { await mkdir(target, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (!await isPhysicalPath(target)) return;
  }
  const source = await readFile(new URL(asset, import.meta.url));
  const file = join(directory, "skills", name, "SKILL.md");
  // An existing local skill with this reserved name is never overwritten.
  try { await writeFile(file, source, { mode: 0o600, flag: "wx" }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
}
