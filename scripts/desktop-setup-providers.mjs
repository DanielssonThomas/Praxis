import { lstat, opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { findExecutables } from "./desktop-setup-downloads.mjs";
import { cleanModel, localModel, modelKey, readLocalFile, validApiKey, validModelName } from "./desktop-setup-profiles.mjs";
import { isPhysicalPath, present } from "./hermes-profile-setup.mjs";
import { modelChoice, openAiTextModel, readCatalogBody, setupEfforts } from "./desktop-setup-models.mjs";

const windows = process.platform === "win32";
const openaiModels = { managerModel: "gpt-6.2-sol", workerModel: "gpt-6.1-terra" };
const hosted = {
  openai: {
    provider: "openai-api", origin: "https://api.openai.com", variable: "OPENAI_API_KEY",
    endpointVariable: "OPENAI_BASE_URL", ...openaiModels,
  },
  anthropic: {
    provider: "anthropic", origin: "https://api.anthropic.com", variable: "ANTHROPIC_API_KEY",
    endpointVariable: "ANTHROPIC_BASE_URL", managerModel: "claude-opus-5-5", workerModel: "claude-sonnet-5-5",
  },
};

const local = {
  ollama: { origin: "http://127.0.0.1:11434", catalog: "/api/tags" },
  lmstudio: { origin: "http://127.0.0.1:1234", catalog: "/v1/models" },
};

export class SetupProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function installedAgentTools() {
  const directories = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  if (windows && process.env.APPDATA) directories.push(join(process.env.APPDATA, "npm"));
  const suffixes = windows ? [".exe", ".cmd"] : [""];
  const candidates = [["codex", "codex"], ["claude", "claudeCode"]];
  return (await Promise.all(candidates.map(async ([name, label]) =>
    (await findExecutables(name, directories, true, suffixes)).length ? label : null))).filter(Boolean);
}

export async function likelyWorkspaceProjects(workspace = join(homedir(), "workspace")) {
  const looksLikeGit = async (directory) => {
    const marker = join(directory, ".git");
    const entry = await lstat(marker).catch(() => undefined);
    return Boolean((entry?.isDirectory() || entry?.isFile()) && await isPhysicalPath(marker));
  };
  try {
    if (!await isPhysicalPath(workspace)) return 0;
    if (await looksLikeGit(workspace)) return 1;
    let examined = 0;
    let detected = 0;
    for await (const entry of await opendir(workspace)) {
      if (examined++ === 64) break;
      if (entry.isDirectory() && await looksLikeGit(join(workspace, entry.name))) detected += 1;
    }
    return detected;
  } catch { return 0; }
}

export function existingHermesHomes() {
  if (isAbsolute(process.env.HERMES_HOME ?? "")) return [process.env.HERMES_HOME];
  const fallback = join(homedir(), ".hermes");
  return windows && process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "hermes"), fallback] : [fallback];
}

export function hermesRoots() {
  return [...new Set(existingHermesHomes().map((home) => basename(dirname(home)).toLowerCase() === "profiles"
    ? dirname(dirname(home)) : home))];
}

export async function detectHermesCodexSignIn(nativeStatus) {
  const saved = (home, root) => present(join(home, "auth.json"))
    .then((exists) => exists && nativeStatus(home, root)).catch(() => false);
  let found = false;
  for (const home of existingHermesHomes()) {
    const parent = dirname(home);
    const namedHome = basename(parent).toLowerCase() === "profiles";
    const root = namedHome ? dirname(parent) : home;
    if (await saved(root, root)) {
      found = true;
      if (root !== dirname(root) && await isPhysicalPath(root).catch(() => false)) {
        return { found, sharedHome: root };
      }
    }
    if (namedHome) {
      found ||= await saved(home, root);
      continue;
    }
    const active = (await readLocalFile(join(home, "active_profile")).catch(() => undefined))?.trim();
    if (active && active !== "default" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(active)) {
      const named = join(home, "profiles", active);
      if (await isPhysicalPath(named).catch(() => false)) found ||= await saved(named, root);
    }
  }
  return { found, sharedHome: undefined };
}

function existingModel(config) {
  const model = config?.model;
  if (!model?.provider?.startsWith?.("custom:")) return model;
  const name = model.provider.slice(7).toLowerCase().replaceAll(" ", "-");
  const entries = Array.isArray(config.custom_providers) ? config.custom_providers : [];
  const custom = entries.find((entry) => typeof entry?.name === "string" &&
    entry.name.toLowerCase().replaceAll(" ", "-") === name);
  if (!custom) return;
  return { ...model, provider: "custom", base_url: model.base_url ?? custom.base_url ?? custom.api,
    api_key: model.api_key ?? custom.api_key, api_mode: model.api_mode ?? custom.api_mode ?? custom.transport };
}

async function existingHermesModel(homes = existingHermesHomes(), managed = false) {
  for (const source of homes) {
    try {
      if (managed && !await isPhysicalPath(source)) continue;
      const configText = await readLocalFile(join(source, "config.yaml"));
      if (!configText) continue;
      const config = parse(configText, { maxAliasCount: 0, logLevel: "silent" });
      const original = existingModel(config);
      const model = cleanModel(original);
      if (!model || model.provider === "openai-codex") continue;
      const environment = parseEnv(await readLocalFile(join(source, ".env")) ?? "");
      // A custom endpoint can reuse its own configured key. Environment keys for a hosted API stay bound to that API.
      const local = localModel(model);
      const key = modelKey(original, environment) ?? (managed || local ? undefined : directKeyForModel(model, process.env));
      const repairable = managed && Object.values(hosted).some((preset) =>
        preset.provider === model.provider && officialEndpoint(model.base_url, preset.origin));
      if ((!key && !local && !repairable) || model.default === key) continue;
      const effort = config.agent?.reasoning_effort;
      return { model, key, effort: setupEfforts.includes(effort) ? effort : null };
    } catch {
      // Unreadable files and YAML aliases in an existing install leave manual provider choice available.
    }
  }
}

export async function savedWorkerModel(directory) {
  return existingHermesModel([directory], true);
}

async function existingProfileChoices(homes, prepared) {
  if (prepared) {
    const [manager, worker] = await Promise.all([
      existingHermesModel([prepared.manager], true), existingHermesModel([prepared.worker], true),
    ]);
    return manager && worker ? { manager, worker } : undefined;
  }
  const profile = await existingHermesModel(homes);
  return profile && { manager: profile, worker: profile };
}

function existingModelChoices({ manager, worker }) {
  const models = new Map();
  for (const { model, effort } of [manager, worker]) {
    const efforts = models.get(model.default) ?? new Set();
    if (effort) efforts.add(effort);
    models.set(model.default, efforts);
  }
  return [...models].map(([id, efforts]) => ({ id, efforts: [...efforts] }));
}

function sharesCredential({ manager, worker }) {
  const endpoint = ({ model }) => JSON.stringify([model.provider, model.base_url ?? null, model.api_mode ?? null]);
  return endpoint(manager) === endpoint(worker);
}

function officialEndpoint(value, origin) {
  return !value || URL.parse(value)?.origin === origin;
}

function directKeyForModel(model, environment) {
  const preset = Object.values(hosted).find(({ provider }) => provider === model.provider);
  if (!preset || !officialEndpoint(model.base_url, preset.origin) ||
      !officialEndpoint(environment[preset.endpointVariable], preset.origin)) return;
  const key = environment[preset.variable];
  if (validApiKey(key)) return key;
}

function hostedKey(kind, existing) {
  const preset = hosted[kind];
  const key = process.env[preset.variable];
  if (validApiKey(key) && officialEndpoint(process.env[preset.endpointVariable], preset.origin)) return key;
  if (existing?.model.provider === preset.provider && officialEndpoint(existing.model.base_url, preset.origin)) return existing.key;
}

async function localCatalog(kind, request = fetch) {
  const { origin, catalog } = local[kind];
  try {
    const response = await request(origin + catalog, { redirect: "error", signal: AbortSignal.timeout(850) });
    if (!response.ok) { await response.body?.cancel(); return []; }
    const data = await readCatalogBody(response);
    const rows = kind === "ollama" ? data.models : data.data;
    if (!Array.isArray(rows)) return [];
    const names = rows.flatMap((row) => {
      if (row?.remote_host || row?.remote_model) return [];
      const name = kind === "ollama" ? row?.name : row?.id;
      return validModelName(name) && !name.endsWith(":cloud") ? [name] : [];
    });
    return [...new Set(names)].slice(0, 1000);
  } catch { return []; }
}

function providerOption(kind, managerModel, workerModel, { managerEffort = null, workerEffort = null,
  models = [...new Set([managerModel, workerModel])].map((id) => modelChoice(kind, id)), credentialDetected = false } = {}) {
  return { kind, managerModel, workerModel, managerEffort, workerEffort, models, credentialDetected };
}

export async function setupProviderOptions(request = fetch, sharedCodexHome, { homes, prepared } = {}) {
  const existing = await existingProfileChoices(homes, prepared);
  const options = [];
  if (existing) options.push(providerOption("existingHermes", existing.manager.model.default, existing.worker.model.default, {
    managerEffort: existing.manager.effort, workerEffort: existing.worker.effort,
    credentialDetected: Boolean(existing.manager.key || existing.worker.key),
    models: existingModelChoices(existing),
  }));
  options.push(providerOption("hermesCodex", openaiModels.managerModel, openaiModels.workerModel, {
    managerEffort: "high", workerEffort: "medium", credentialDetected: Boolean(sharedCodexHome),
  }));
  for (const [kind, { managerModel, workerModel }] of Object.entries(hosted)) {
    options.push(providerOption(kind, managerModel, workerModel, {
      managerEffort: "high", workerEffort: "medium", credentialDetected: Boolean(hostedKey(kind, existing?.manager)),
    }));
  }
  const localOptions = await Promise.all(Object.keys(local).map(async (kind) => {
    const models = await localCatalog(kind, request);
    return models.length ? providerOption(kind, models[0], models[0], { models: models.map((id) => modelChoice(kind, id)) }) : null;
  }));
  return [...options, ...localOptions.filter(Boolean)];
}

function providerHeaders(kind, key, catalog = false) {
  return kind === "anthropic" ? { "x-api-key": key, "anthropic-version": catalog ? "2026-10-21" : "2023-06-01" }
    : { authorization: "Bearer " + key };
}

export async function hostedModelCatalog(kind, apiKey, request = fetch, homes) {
  if (!Object.hasOwn(hosted, kind)) throw new SetupProviderError("Choose an API provider to load its models.");
  const key = apiKey ?? hostedKey(kind, await existingHermesModel(homes));
  if (!validApiKey(key)) throw new SetupProviderError("Enter an API key to load the available models.", "needsCredential");
  const { origin } = hosted[kind];
  const models = new Map();
  const deadline = AbortSignal.timeout(12_000);
  let cursor;
  do {
    const url = new URL(origin + "/v1/models");
    if (kind === "anthropic") url.search = new URLSearchParams({ limit: "1000", ...(cursor ? { after_id: cursor } : {}) });
    const response = await request(url.href, { headers: providerHeaders(kind, key, true), redirect: "error", signal: deadline });
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) {
        throw new SetupProviderError("The provider rejected the API key. Check the key and try again.", "needsCredential");
      }
      throw new Error("The provider catalog is unavailable.");
    }
    const catalog = await readCatalogBody(response);
    if (!Array.isArray(catalog.data)) throw new Error("The provider did not return a model catalog.");
    for (const row of catalog.data) {
      if (!validModelName(row?.id) || (kind === "openai" && !openAiTextModel(row.id))) continue;
      models.set(row.id, modelChoice(kind, row.id, row.capabilities?.effort));
      if (models.size > 1000) throw new Error("The provider catalog is too large.");
    }
    const next = kind === "anthropic" && catalog.has_more ? catalog.last_id : undefined;
    if (next && (next === cursor || !validModelName(next))) throw new Error("The provider returned an invalid catalog cursor.");
    cursor = next;
  } while (cursor);
  if (!models.size) throw new SetupProviderError("The provider returned no compatible models for this account.");
  return [...models.values()];
}

const unavailable = (message) => ({ status: "unavailable", models: [], message });
const usable = (models) => ({ status: "usable", models, message: null });

export async function probeExistingHermes(existing, apiKey, request) {
  if (!existing) return unavailable("Praxis could not find a usable existing Hermes configuration. Scan again or select a provider.");
  const { model, effort } = existing;
  const key = apiKey ?? existing.key;
  if (apiKey != null && !validApiKey(apiKey)) {
    return { status: "needsCredential", models: [], message: "Enter a valid replacement API key." };
  }
  const supported = Object.keys(hosted).find((provider) => hosted[provider].provider === model.provider &&
    officialEndpoint(model.base_url, hosted[provider].origin));
  if (supported) {
    if (!key) return { status: "needsCredential", models: [], message: "Enter a replacement API key to test the saved models." };
    await verifyHostedModels(hosted[supported], [model.default], key, request);
  } else if (localModel(model)) {
    const catalog = new URL(model.base_url);
    catalog.pathname = catalog.pathname.replace(/\/$/, "") + "/models";
    const response = await request(catalog.href, {
      ...(key && { headers: { authorization: "Bearer " + key } }),
      redirect: "error", signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) {
        return { status: "needsCredential", models: [], message: "The local model service rejected the API key. Replace it and retry." };
      }
      return unavailable("Praxis could not reach the existing local model service. Retry the check.");
    }
    const available = await readCatalogBody(response);
    if (!Array.isArray(available.data) || !available.data.some((row) => row?.id === model.default)) {
      return unavailable("The existing Hermes model is absent from the local service. Select an available model.");
    }
  } else {
    return unavailable("This Hermes connection uses a provider Praxis cannot test directly. Select a supported provider to verify its models.");
  }
  return usable([{ id: model.default, efforts: effort ? [effort] : [] }]);
}

export async function testSetupProviderConnection({ kind, apiKey }, request = fetch, checkCodex, { homes, prepared } = {}) {
  try {
    if (kind === "hermesCodex") {
      const current = await checkCodex?.();
      if (!current) return { status: "needsSignIn", models: [], message: "Sign in with ChatGPT through Hermes, then test again." };
      return current.live && current.models.length ? usable(current.models)
        : unavailable("Hermes could not verify the account’s models. Retry the check or repair the sign-in.");
    }
    if (Object.hasOwn(local, kind)) {
      const models = await localCatalog(kind, request);
      return models.length ? usable(models.map((id) => modelChoice(kind, id)))
        : unavailable("No local models were reachable. Start the model service, then retry.");
    }
    if (kind === "existingHermes") {
      return await probeProfileChoices(await existingProfileChoices(homes, prepared), apiKey, request);
    }
    return usable(await hostedModelCatalog(kind, apiKey, request, homes));
  } catch (error) {
    if (error instanceof SetupProviderError) {
      return { status: error.status ?? "unavailable", models: [], message: error.message };
    }
    return unavailable("Praxis could not test this connection. Retry the check.");
  }
}

async function probeProfileChoices(existing, apiKey, request) {
  if (!existing) return probeExistingHermes(undefined, apiKey, request);
  if (apiKey != null && !sharesCredential(existing)) {
    return unavailable("The saved profiles use different connections. Select a provider before replacing their keys.");
  }
  const distinct = new Set([existing.manager, existing.worker]);
  const results = await Promise.all([...distinct].map((profile) => probeExistingHermes(profile, apiKey, request)));
  return results.find(({ status }) => status !== "usable") ?? usable(existingModelChoices(existing));
}

async function verifyHostedModels(preset, names, key, request) {
  const headers = preset.provider === "anthropic"
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { authorization: "Bearer " + key };
  const results = await Promise.all([...new Set(names)].map(async (name) => {
    try {
      const response = await request(preset.origin + "/v1/models/" + encodeURIComponent(name), {
        headers, redirect: "error", signal: AbortSignal.timeout(8_000),
      });
      await response.body?.cancel();
      return response.status;
    } catch { return null; }
  }));
  if (results.every((status) => status === 200)) return;
  if (results.includes(401)) {
    throw new SetupProviderError("The provider rejected the API key. Check the key and try again.", "needsCredential");
  }
  if (results.includes(403) || results.includes(404)) {
    throw new SetupProviderError("The API key could not read one of the selected models. Check model access and Models read permission.");
  }
  throw new SetupProviderError("Praxis could not check the provider’s models. Check the connection and try again.");
}

function chosenEffort(value, fallback) {
  if (value === null) return null;
  const effort = value ?? fallback;
  if (!setupEfforts.includes(effort)) throw new SetupProviderError("Choose a supported effort for each profile.");
  return effort;
}

export async function selectedSetupProfiles(selection, request = fetch, codex, { homes, prepared, requireLive = false } = {}) {
  if (selection.kind === "existingHermes") {
    const existing = await existingProfileChoices(homes, prepared);
    if (!existing || selection.managerModel !== existing.manager.model.default || selection.workerModel !== existing.worker.model.default) {
      throw new SetupProviderError("The detected Hermes configuration changed. Scan again and select a provider.");
    }
    const supplied = selection.apiKey;
    if (supplied != null || requireLive) {
      const observed = await probeProfileChoices(existing, supplied, request);
      if (observed.status !== "usable") throw new SetupProviderError(observed.message, observed.status);
    }
    const scope = ({ model, effort, key }) => {
      const profile = { model: { ...model }, effort, ...(requireLive && { preserveModel: true }) };
      const selectedKey = supplied ?? key;
      if (selectedKey) {
        profile.key = { name: "PRAXIS_MODEL_KEY", value: selectedKey };
        profile.model.api_key = "${PRAXIS_MODEL_KEY}";
      }
      return profile;
    };
    return { manager: scope(existing.manager), worker: scope(existing.worker) };
  }

  const { kind, managerModel, workerModel, apiKey } = selection;
  if (![managerModel, workerModel].every(validModelName)) throw new SetupProviderError("Enter a valid model ID for each profile.");
  if (kind === "hermesCodex") {
    const sharedHome = codex?.sharedHome;
    if (!sharedHome) throw new SetupProviderError("The shared Hermes Codex sign-in is unavailable. Scan again and check the provider.");
    if (apiKey != null) throw new SetupProviderError("Select the Hermes sign-in for Codex subscription access.");
    const managerEffort = chosenEffort(selection.managerEffort, "high");
    const workerEffort = chosenEffort(selection.workerEffort, "medium");
    const catalog = await codex.models();
    if (requireLive && !catalog?.live) {
      throw new SetupProviderError("Hermes could not verify the current account’s model choices. Refresh the models before updating the connection.");
    }
    if (catalog?.live) {
      for (const [id, effort] of [[managerModel, managerEffort], [workerModel, workerEffort]]) {
        const model = catalog.models.find((option) => option.id === id);
        if (!model || (effort && !model.efforts.includes(effort))) {
          throw new SetupProviderError("The Codex account no longer offers a selected model or effort. Refresh the models and try again.");
        }
      }
    }
    const profile = (model, effort) => ({ model: { provider: "openai-codex", default: model }, effort });
    return { sharedCodexHome: sharedHome, manager: profile(managerModel, managerEffort), worker: profile(workerModel, workerEffort) };
  }
  if (Object.hasOwn(local, kind)) {
    const models = await localCatalog(kind, request);
    if (![managerModel, workerModel].every((model) => models.includes(model))) {
      throw new SetupProviderError("A selected local model is no longer available. Start the local model server and scan again.");
    }
    const profile = (model) => ({ model: { provider: "custom", default: model, base_url: local[kind].origin + "/v1" } });
    return { manager: profile(managerModel), worker: profile(workerModel) };
  }

  if (!Object.hasOwn(hosted, kind)) {
    throw new SetupProviderError("Choose a model provider and a supported Worker effort.");
  }
  const preset = hosted[kind];
  const key = apiKey ?? hostedKey(kind, await existingHermesModel(homes));
  if (!validApiKey(key)) throw new SetupProviderError("Enter an API key for the selected provider.");
  await verifyHostedModels(preset, [managerModel, workerModel], key, request);
  const profile = (model, effort) => ({
    model: { provider: preset.provider, default: model, base_url: preset.origin + "/v1" },
    key: { name: preset.variable, value: key }, effort,
  });
  return {
    manager: profile(managerModel, chosenEffort(selection.managerEffort, "high")),
    worker: profile(workerModel, chosenEffort(selection.workerEffort, "medium")),
  };
}
