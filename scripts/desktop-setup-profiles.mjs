import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isMap, parse, parseDocument } from "yaml";
import { link, lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { installDesktopPolicy } from "./desktop-setup-policy.mjs";
import { hermesCommand, isPhysicalPath, prepareDedicatedRoot, present } from "./hermes-profile-setup.mjs";
import { ensureProfile, prepareManagerRoot } from "./install-hermes-manager.mjs";
import { installWorkerProfile } from "./install-hermes-worker.mjs";

export const workerProfile = "praxis-worker";

function installedToken(directory) {
  const file = join(directory, ".env");
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 262144 || realpathSync.native(file) !== file) throw Error("Unqualified credential file.");
    const text = readFileSync(file, "utf8");
    if ([...text.matchAll(/^\s*(?:export\s+)?PRAXIS_MCP_TOKEN\s*=/gm)].length > 1) throw Error("Ambiguous credential.");
    return parseEnv(text).PRAXIS_MCP_TOKEN;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Called only for a physically qualified profile. Never use inherited process credentials.
export function installedWorkerReporting(directory, runtimeHome, gatewayHomes, endpoint) {
  const settings = parse(readFileSync(join(directory, "config.yaml"), "utf8"), { maxAliasCount: 0, logLevel: "silent" });
  const connector = settings?.mcp_servers?.praxis;
  if (connector?.url !== endpoint || connector.headers?.Authorization !== "Bearer ${PRAXIS_MCP_TOKEN}" ||
      !["inspect_task", "inspect_worker", "report_worker"].every((name) => connector.tools?.include?.includes(name))) return;
  const token = installedToken(directory);
  if (!token || !/^[A-Za-z0-9._~-]{32,256}$/.test(token)) return;
  const profiles = join(runtimeHome, "profiles");
  const siblings = readdirSync(profiles, { withFileTypes: true });
  if (siblings.some((item) => item.isSymbolicLink())) return;
  const homes = new Set([runtimeHome, ...gatewayHomes, ...siblings.filter((item) => item.isDirectory()).map((item) => join(profiles, item.name))]);
  for (const other of homes) if (other !== directory && installedToken(other) === token) return;
  return { token, endpoint };
}

const providerEnvironment = Object.freeze({
  anthropic: "ANTHROPIC_API_KEY", custom: "OPENAI_API_KEY", deepseek: "DEEPSEEK_API_KEY",
  gemini: "GEMINI_API_KEY", groq: "GROQ_API_KEY", kimi: "KIMI_API_KEY", mistral: "MISTRAL_API_KEY",
  openai: "OPENAI_API_KEY", "openai-api": "OPENAI_API_KEY", openrouter: "OPENROUTER_API_KEY", xai: "XAI_API_KEY",
});
const managedModelKeys = ["PRAXIS_MODEL_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];

export async function readLocalFile(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 1_048_576) throw new Error("A setup file could not be read safely.");
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
}

export async function writeLocalFile(file, text, { beforeCommit, exclusive = false } = {}) {
  const temporary = file + "." + randomUUID();
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    if (beforeCommit) await beforeCommit();
    if (exclusive) await link(temporary, file);
    else await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function activatePolicy(native, directory, profile) {
  await installDesktopPolicy(directory);
  let plugins;
  try {
    const { stdout } = await native(["-p", profile, "config", "get", "plugins.enabled", "--json"]);
    plugins = JSON.parse(stdout);
  } catch (error) {
    if (!`${error.stdout ?? ""}\n${error.stderr ?? ""}`.includes("Config key not set: plugins.enabled")) throw error;
    plugins = [];
  }
  if (!Array.isArray(plugins)) throw new Error("Hermes could not read the enabled plugins.");
  if (!plugins.includes("axiom")) {
    await native(["-p", profile, "config", "set", "plugins.enabled", JSON.stringify([...plugins, "axiom"])]);
  }
}

export function validModelName(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._:/@+-]{0,159}$/i.test(value)
    && !/^sk-(?:ant-|proj-|svcacct-|admin-)/.test(value) && !value.split("/").some((part) => [".", ".."].includes(part));
}

export function cleanModel(model) {
  if (!model || typeof model !== "object" || typeof model.provider !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(model.provider) || model.provider === "auto" ||
      !validModelName(model.default)) return;
  const result = { provider: model.provider, default: model.default };
  if (model.base_url) {
    const url = URL.parse(model.base_url);
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    if (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return;
    result.base_url = model.base_url;
  }
  if (Number.isSafeInteger(model.context_length) && model.context_length > 0) result.context_length = model.context_length;
  if (["chat_completions", "codex_responses", "anthropic_messages"].includes(model.api_mode)) result.api_mode = model.api_mode;
  return result;
}

async function readModel(native, profile) {
  try { return JSON.parse((await native(["-p", profile, "config", "get", "model", "--json"])).stdout); }
  catch { return; }
}

export function validApiKey(key) {
  // The value is written as one quoted dotenv assignment, without shell or nested variable expansion.
  return typeof key === "string" && /^[!-~]{1,2048}$/.test(key) && !/["'\\$]/.test(key);
}

export function modelKey(model, environment) {
  const named = typeof model.api_key === "string" && /^\$\{([A-Z0-9_]+)\}$/.exec(model.api_key);
  const variable = named ? named[1] : providerEnvironment[model.provider];
  const key = named ? environment[variable] : model.api_key || environment[variable];
  return validApiKey(key) ? key : undefined;
}

export function localModel(model) {
  const hostname = model.base_url && URL.parse(model.base_url)?.hostname;
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
}

export async function providerReady(binary, home, profile) {
  const directory = join(home, "profiles", profile);
  if (!await present(directory)) return false;
  const original = await readModel(hermesCommand(binary, home), profile);
  const model = cleanModel(original);
  if (!model) return false;
  const environment = parseEnv(await readLocalFile(join(directory, ".env")) ?? "");
  if (modelKey(original, environment) || localModel(model)) return true;
  try {
    const auth = JSON.parse(await readLocalFile(join(directory, "auth.json")) ?? "{}");
    const stored = auth.providers?.[model.provider];
    const credentials = auth.credential_pool?.[model.provider];
    const hasToken = (value) => Boolean(value?.access_token || value?.accessToken || value?.api_key);
    return hasToken(stored) || hasToken(stored?.tokens) || (Array.isArray(credentials) && credentials.some(hasToken));
  } catch { return false; }
}

const profileFiles = ["config.yaml", ".env"];
const modelFields = ["provider", "default", "base_url", "context_length", "api_mode", "api_key"];
export const profileConnectionReceipt = (root) => join(root, "profile-connection-update.json");
const fingerprint = (content) => createHash("sha256").update(content).digest("hex");

async function readOwnedProfileFile(path) {
  if (!await isPhysicalPath(path)) throw new Error("A managed profile file was redirected.");
  const content = await readLocalFile(path);
  if (content === undefined) throw new Error("A managed profile file is missing.");
  return content;
}

function connectionFiles(profiles) {
  return profiles.flatMap(({ directory }) => profileFiles.map((name) => join(directory, name)));
}

function transactionFile(path, operation, role) { return `${path}.praxis-connection-${operation}.${role}`; }

function updateModelConfig(before, provider) {
  const document = parseDocument(before, { logLevel: "silent" });
  if (document.errors.length || !isMap(document.contents)) throw new Error("The managed Hermes configuration is invalid.");
  document.toJS({ maxAliasCount: 0 });
  if (provider.preserveModel) {
    if (!provider.key || document.getIn(["model", "api_key"]) === provider.model.api_key) return before;
    document.setIn(["model", "api_key"], provider.model.api_key);
  } else {
    if (!isMap(document.get("model", true))) document.set("model", {});
    for (const name of modelFields) {
      if (provider.model[name] === undefined) document.deleteIn(["model", name]);
      else document.setIn(["model", name], provider.model[name]);
    }
    if (provider.effort !== undefined) document.setIn(["agent", "reasoning_effort"], provider.effort);
  }
  return document.toString();
}

function updateModelEnv(before, provider) {
  const environment = parseEnv(before);
  const added = provider.key && environment[provider.key.name] !== provider.key.value
    ? [`${provider.key.name}=${JSON.stringify(provider.key.value)}`] : [];
  const removed = provider.preserveModel ? [] : managedModelKeys.filter((name) => name !== provider.key?.name && environment[name]);
  const names = new Set([...removed, ...added.map((line) => line.split("=", 1)[0])]);
  if (!names.size) return before;
  const preserved = before.split(/\r?\n/).filter((line) => !names.has(/^\s*(?:export\s+)?([A-Z_]+)\s*=/.exec(line)?.[1]));
  return [preserved.join("\n").trimEnd(), ...added, ""].join("\n");
}

// The Setup lock serializes updates. Backups remain in the owned profile/provider folders
// with their original file permissions. The durable receipt contains hashes, never contents.
export async function recoverOwnedProfileConnections(root, profiles) {
  const receiptPath = profileConnectionReceipt(root);
  const raw = await readLocalFile(receiptPath);
  if (raw === undefined) return;
  const files = connectionFiles(profiles);
  const receipt = JSON.parse(raw);
  if (!/^[\da-f-]{36}$/.test(receipt?.operation) || !["staging", "applying", "settled"].includes(receipt.phase) ||
      !Array.isArray(receipt.files) || receipt.files.length !== files.length ||
      files.some((path, index) => receipt.files[index]?.path !== fingerprint(path))) {
    throw new Error("The previous profile connection update has a different scope.");
  }

  if (receipt.phase === "applying") {
    const restore = await Promise.all(files.map(async (path, index) => {
      const expected = receipt.files[index];
      const current = await readOwnedProfileFile(path);
      if (fingerprint(current) === expected.before) return;
      if (fingerprint(current) !== expected.after) throw new Error("A managed profile changed since the previous connection update.");
      const backup = transactionFile(path, receipt.operation, "previous");
      const previous = await readOwnedProfileFile(backup);
      if (fingerprint(previous) !== expected.before) {
        throw new Error("A managed profile changed since the previous connection update.");
      }
      return { path, backup, current };
    }));
    for (const item of restore.filter(Boolean)) {
      const recovery = transactionFile(item.path, receipt.operation, "restore");
      await rm(recovery, { force: true });
      await link(item.backup, recovery);
      if (await readOwnedProfileFile(item.path) !== item.current) throw new Error("The managed profile changed during recovery.");
      await rename(recovery, item.path);
    }
  }

  for (const path of files) {
    if (!await isPhysicalPath(path)) throw new Error("A managed profile file was redirected.");
    for (const role of ["previous", "next", "restore"]) {
      await rm(transactionFile(path, receipt.operation, role), { force: true });
    }
  }
  await rm(receiptPath);
}

export async function updateOwnedProfileConnections(root, profiles, verify) {
  await recoverOwnedProfileConnections(root, profiles);
  const files = connectionFiles(profiles);
  const before = await Promise.all(files.map(readOwnedProfileFile));
  const after = profiles.flatMap(({ provider }, role) => [
    updateModelConfig(before[role * 2], provider), updateModelEnv(before[role * 2 + 1], provider),
  ]);
  const receipt = { operation: randomUUID(), phase: "staging", files: files.map((path, index) => ({
    path: fingerprint(path), before: fingerprint(before[index]), after: fingerprint(after[index]),
  })) };
  const publish = async (phase, beforeCommit) => {
    receipt.phase = phase;
    await writeLocalFile(profileConnectionReceipt(root), JSON.stringify(receipt), { beforeCommit });
  };

  await publish("staging");
  try {
    for (const [index, path] of files.entries()) {
      if (before[index] !== after[index]) {
        if (await readOwnedProfileFile(path) !== before[index]) throw new Error("The managed profile changed before the update.");
        await link(path, transactionFile(path, receipt.operation, "previous"));
        await writeFile(transactionFile(path, receipt.operation, "next"), after[index], { mode: 0o600, flag: "wx" });
      }
    }
    await publish("applying");
    for (const [index, path] of files.entries()) {
      if (before[index] === after[index]) continue;
      const staged = transactionFile(path, receipt.operation, "next");
      if (await readOwnedProfileFile(path) !== before[index] || await readOwnedProfileFile(staged) !== after[index]) {
        throw new Error("The managed profile changed during the update.");
      }
      await rename(staged, path);
    }
    await verify();
    await publish("settled", async () => {
      const current = await Promise.all(files.map(readOwnedProfileFile));
      if (current.some((content, index) => content !== after[index])) throw new Error("A managed profile changed before verification settled.");
    });
  } catch (error) {
    await recoverOwnedProfileConnections(root, profiles);
    throw error;
  }
  await recoverOwnedProfileConnections(root, profiles);
}
async function configureCredentials(native, directory, profile, credential, provider) {
  const file = join(directory, ".env");
  const existing = await readLocalFile(file) ?? "";
  const environment = parseEnv(existing);
  const values = { API_SERVER_KEY: credential.gateway, PRAXIS_MCP_TOKEN: credential.mcp };
  if (provider?.key) values[provider.key.name] = provider.key.value;
  const added = Object.entries(values).flatMap(([key, value]) => {
    if (environment[key] && environment[key] !== value && key !== provider?.key?.name) {
      throw new Error("A managed profile credential was changed outside Praxis.");
    }
    return environment[key] === value ? [] : [`${key}=${JSON.stringify(value)}`];
  });
  const removed = provider ? managedModelKeys.filter((key) => key !== provider.key?.name && environment[key]) : [];
  if (added.length || removed.length) {
    const names = new Set([...removed, ...added.map((line) => line.split("=", 1)[0])]);
    const preserved = existing.split(/\r?\n/)
      .filter((line) => !names.has(/^\s*(?:export\s+)?([A-Z_]+)\s*=/.exec(line)?.[1]));
    await writeLocalFile(file, [preserved.join("\n").trimEnd(), ...added, ""].join("\n"));
  }
  if (provider) await configureProfileModel(native, profile, provider);
}

export async function configureProfileModel(native, profile, provider) {
  await native(["-p", profile, "config", "set", "model", JSON.stringify(provider.model)]);
  if (provider.effort !== undefined) {
    await native(["-p", profile, "config", "set", "agent.reasoning_effort", provider.effort ?? "null"]);
  }
}

export async function provisionProfile(binary, home, profile, role, mcpOrigin, credential, useAxiom, provider, preserveModel) {
  const native = hermesCommand(binary, home);
  if (role === "manager") {
    await prepareManagerRoot(home);
    await ensureProfile(native, home, profile, mcpOrigin);
  } else {
    await prepareDedicatedRoot(home, ".praxis-worker-root", JSON.stringify({ owner: "praxis", schemaVersion: 1, profile }) + "\n");
    await installWorkerProfile(home, profile, binary, mcpOrigin);
  }
  const directory = join(home, "profiles", profile);
  if (!await isPhysicalPath(directory)) throw new Error("The managed profile directory was redirected.");
  const model = provider && !(preserveModel && await providerReady(binary, home, profile)) ? provider : undefined;
  await configureCredentials(native, directory, profile, credential, model);
  if (useAxiom) await activatePolicy(native, directory, profile);
}
