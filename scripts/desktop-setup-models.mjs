import { fileURLToPath } from "node:url";
import { run } from "./desktop-setup-downloads.mjs";
import { validModelName } from "./desktop-setup-profiles.mjs";
import { hermesEnvironment } from "./hermes-profile-setup.mjs";

export const setupEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const standard = ["low", "medium", "high"];

function openAiEfforts(id) {
  const family = id.startsWith("ft:") ? id.split(":")[1] : id;
  if (/^(gpt-6(?:\.2|-astra)|gpt-6\.1-sol)/.test(family)) return [...standard, "xhigh", "max"];
  if (/^(gpt-6|gpt-5\.[4-9])/.test(family)) return ["none", ...standard, "xhigh", "max"];
  if (/^gpt-5\.[1-3]/.test(family)) return ["none", ...standard, "xhigh"];
  if (/^gpt-5/.test(family)) return ["minimal", ...standard];
  return /^o[1-9]/.test(family) ? standard : [];
}

function claudeEfforts(id, capability) {
  if (capability?.supported === false) return [];
  if (capability) return [...standard, "xhigh", "max"].filter((effort) => capability[effort]?.supported === true);
  if (/^claude-(fable|mythos|opus|sonnet|haiku)-5/.test(id)) return [...standard, "xhigh", "max"];
  if (/^claude-opus-4-[78]/.test(id)) return [...standard, "xhigh", "max"];
  if (/^claude-opus-4-6/.test(id)) return [...standard, "max"];
  return /^claude-(opus-4-5|sonnet-4-6)/.test(id) ? standard : [];
}

export function modelChoice(kind, id, effortCapability) {
  const efforts = kind === "anthropic" ? claudeEfforts(id, effortCapability)
    : ["openai", "hermesCodex"].includes(kind) ? openAiEfforts(id) : [];
  return { id, efforts };
}

export function openAiTextModel(id) {
  return /^(gpt-[3456]|o[1-9]|chatgpt-|ft:)/.test(id) &&
    !/(?:^|[-:])(image|realtime|audio|transcribe|tts|search|moderation)(?:[-:]|$)/.test(id);
}

export async function readCatalogBody(response) {
  const decoder = new TextDecoder();
  let contents = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 2_000_000) throw new Error("The received model catalog is too large.");
    contents += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(contents + decoder.decode());
}

async function runCodexProbe(python, home, action, timeout) {
  if (!python) return;
  const script = fileURLToPath(new URL("./hermes-codex-models.py", import.meta.url));
  try {
    const { stdout } = await run(python, ["-I", script, action], {
      env: hermesEnvironment(home), timeout, windowsHide: true, maxBuffer: 160_000,
    });
    return JSON.parse(stdout);
  } catch { /* Report an unavailable catalog without relaying Hermes diagnostic output. */ }
}

export async function hermesCodexSignInStatus(python, home) {
  return (await runCodexProbe(python, home, "status", 5000))?.signedIn === true;
}

export async function hermesCodexModelCatalog(python, home) {
  const catalog = await runCodexProbe(python, home, "models", 30_000);
  if (typeof catalog?.live !== "boolean" || !Array.isArray(catalog.models)) return;
  const models = new Map();
  for (const row of catalog.models) {
    if (!validModelName(row?.id) || !Array.isArray(row.efforts)) continue;
    models.set(row.id, { id: row.id, efforts: setupEfforts.filter((effort) => row.efforts.includes(effort)) });
  }
  if (models.size) return { live: catalog.live, models: [...models.values()] };
}
