import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { axiomDigest } from "./desktop-setup-downloads.mjs";
import { hermesCommand, isPhysicalPath, prepareDedicatedRoot, present } from "./hermes-profile-setup.mjs";
import { ensureProfile, prepareManagerRoot } from "./install-hermes-manager.mjs";
import { installWorkerProfile } from "./install-hermes-worker.mjs";

export const workerProfile = "praxis-worker";
export const bundledPolicy = fileURLToPath(new URL("./axiom/", import.meta.url));
const providerEnvironment = {
  anthropic: "ANTHROPIC_API_KEY", custom: "OPENAI_API_KEY", deepseek: "DEEPSEEK_API_KEY",
  gemini: "GEMINI_API_KEY", groq: "GROQ_API_KEY", kimi: "KIMI_API_KEY", mistral: "MISTRAL_API_KEY",
  openai: "OPENAI_API_KEY", openrouter: "OPENROUTER_API_KEY", xai: "XAI_API_KEY",
};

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

export async function writeLocalFile(file, text) {
  const temporary = file + "." + randomUUID();
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function policyInstalled(directory) {
  const manifest = await readLocalFile(join(directory, "axiom-bundle.json"));
  return manifest !== undefined && JSON.parse(manifest).digest === axiomDigest;
}

async function activatePolicy(native, directory, profile) {
  const target = join(directory, "plugins", "axiom");
  if (!await policyInstalled(bundledPolicy)) throw new Error("The bundled Axiom policy is missing.");
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  if (!await isPhysicalPath(dirname(target))) throw new Error("The profile plugin folder was redirected.");
  if (!await present(target)) {
    const stage = join(directory, `.praxis-policy-${randomUUID()}`);
    try {
      await cp(bundledPolicy, stage, { recursive: true, errorOnExist: true, force: false });
      await rename(stage, target);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  if (!await isPhysicalPath(target) || !await policyInstalled(target)) throw new Error("An existing profile has a different Axiom policy.");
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

function cleanModel(model) {
  if (!model || typeof model !== "object" || typeof model.provider !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(model.provider) || model.provider === "auto" ||
      typeof model.default !== "string" || !model.default.trim()) return;
  const result = { provider: model.provider, default: model.default };
  if (model.base_url) {
    const url = URL.parse(model.base_url);
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    if (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return;
    result.base_url = model.base_url;
  }
  if (Number.isSafeInteger(model.context_length) && model.context_length > 0) result.context_length = model.context_length;
  return result;
}

async function readModel(native, profile) {
  try { return JSON.parse((await native(["-p", profile, "config", "get", "model", "--json"])).stdout); }
  catch { return; }
}

function modelKey(model, environment) {
  const named = typeof model.api_key === "string" && /^\$\{([A-Z0-9_]+)\}$/.exec(model.api_key);
  const key = named ? environment[named[1]] : model.api_key || environment[providerEnvironment[model.provider]];
  return typeof key === "string" && /^[!-~]{1,2048}$/.test(key) ? key : undefined;
}

function localModel(model) {
  const hostname = model.base_url && URL.parse(model.base_url)?.hostname;
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
}

function existingHermesHomes() {
  if (isAbsolute(process.env.HERMES_HOME ?? "")) return [process.env.HERMES_HOME];
  const windows = process.platform === "win32";
  const preferred = windows && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "hermes") : join(homedir(), ".hermes");
  return [...new Set([preferred, join(homedir(), ".hermes")])];
}

export async function existingProviderSettings() {
  for (const source of existingHermesHomes()) {
    const file = await lstat(join(source, "config.yaml")).catch(() => undefined);
    if (file?.isFile() && file.size > 0 && file.size <= 1_048_576) return true;
  }
  return false;
}

export async function reusableProvider(binary) {
  for (const source of existingHermesHomes()) {
    const config = await readLocalFile(join(source, "config.yaml")).catch(() => undefined);
    if (!config) continue;
    const staging = await mkdtemp(join(await realpath(tmpdir()), "praxis-model-discovery-"));
    try {
      // Read the existing model under a disposable Hermes home so the native parser cannot change the original profile.
      await writeFile(join(staging, "config.yaml"), config, { mode: 0o600, flag: "wx" });
      const original = await readModel(hermesCommand(binary, staging), "default");
      const model = cleanModel(original);
      if (!model) continue;
      const environment = parseEnv(await readLocalFile(join(source, ".env")) ?? "");
      const key = modelKey(original, environment);
      if (!key && !localModel(model)) continue;
      // OAuth refresh grants and unrelated settings stay in their original profile.
      return { model: { ...model, ...(key ? { api_key: "${PRAXIS_MODEL_KEY}" } : {}) }, key };
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
  }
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

async function configureCredentials(native, directory, profile, credential, provider) {
  const file = join(directory, ".env");
  const existing = await readLocalFile(file) ?? "";
  const environment = parseEnv(existing);
  const values = { API_SERVER_KEY: credential.gateway, PRAXIS_MCP_TOKEN: credential.mcp };
  if (provider?.key) values.PRAXIS_MODEL_KEY = provider.key;
  const added = Object.entries(values).flatMap(([key, value]) => {
    if (environment[key] && environment[key] !== value) throw new Error("A managed profile credential was changed outside Praxis.");
    return environment[key] === value ? [] : [`${key}=${JSON.stringify(value)}`];
  });
  if (added.length) await writeLocalFile(file, [existing.trimEnd(), ...added, ""].join("\n"));
  if (provider) await native(["-p", profile, "config", "set", "model", JSON.stringify(provider.model)]);
}

export async function provisionProfile(binary, home, profile, role, mcpOrigin, credential, useAxiom, provider) {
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
  const model = provider && !await providerReady(binary, home, profile) ? provider : undefined;
  await configureCredentials(native, directory, profile, credential, model);
  if (useAxiom) await activatePolicy(native, directory, profile);
}
