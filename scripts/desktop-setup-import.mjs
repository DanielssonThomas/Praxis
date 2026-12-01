import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import { isPhysicalPath } from "./hermes-profile-setup.mjs";
import { readLocalFile, writeLocalFile } from "./desktop-setup-profiles.mjs";

const execute = promisify(execFile);
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const approvalFile = (root) => join(root, "agent-import.json");
const vendoredImporter = fileURLToPath(new URL("./vendor/hermes-agent-importers/", import.meta.url));
const pythonHelper = fileURLToPath(new URL("./hermes-agent-import.py", import.meta.url));
const packagedPython = fileURLToPath(new URL(process.platform === "win32"
  ? "./import/python/python.exe" : "./import/python/bin/python3.14", import.meta.url));

const previewProblem = "Praxis could not preview existing agent setup. Scan again or turn off the import to continue.";
const staleProblem = "The agent import preview changed. Review the current selection and approve Setup again.";
const closedProblem = "Praxis already saved an agent import choice for this Setup.";
const maxSelections = 112;
const isFingerprint = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export class AgentImportError extends Error {}

function configuredPath(key, fallback) {
  const configured = process.env[key];
  return isAbsolute(configured ?? "") ? configured : fallback;
}

function localPath(path) {
  return process.platform !== "win32" || /^[a-z]:[\\/]/i.test(path);
}

function sourceRoots() {
  const home = homedir();
  return [
    { agent: "codex", path: configuredPath("CODEX_HOME", join(home, ".codex")) },
    { agent: "claudeCode", path: configuredPath("CLAUDE_CONFIG_DIR", join(home, ".claude")) },
  ].filter(({ path }) => localPath(path));
}

async function folderPresent(path) {
  try {
    const info = await lstat(path);
    return info.isDirectory() || info.isSymbolicLink();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function physicalOrMissing(path) {
  try {
    return await isPhysicalPath(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (await lstat(path).catch((failure) => {
      if (failure.code !== "ENOENT") throw failure;
    })) return false;
    return dirname(path) !== path && physicalOrMissing(dirname(path));
  }
}

async function targetFacts(target) {
  try {
    if (!localPath(target.path) || !await physicalOrMissing(target.path)) return { ...target, blocked: true };
    const file = join(target.path, "config.yaml");
    const text = await readLocalFile(file);
    const config = text === undefined ? {} : parse(text, { maxAliasCount: 0, logLevel: "silent" }) ?? {};
    if (typeof config !== "object" || Array.isArray(config)) return { ...target, blocked: true };
    const servers = config.mcp_servers;
    const memoryLimit = config.memory?.memory_char_limit;
    return {
      ...target, blocked: false,
      servers: ["praxis", ...(servers && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : [])],
      memoryLimit: Number.isSafeInteger(memoryLimit) && memoryLimit > 0 ? Math.min(memoryLimit, 128_000) : 2200,
    };
  } catch {
    return { ...target, blocked: true };
  }
}

function choiceIsValid(choice) {
  return choice && isFingerprint(choice.id) && typeof choice.enabled === "boolean" &&
    Array.isArray(choice.selectedIds) && choice.selectedIds.length <= maxSelections &&
    choice.selectedIds.every((id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id)) &&
    new Set(choice.selectedIds).size === choice.selectedIds.length && (choice.enabled || choice.selectedIds.length === 0);
}

function canonicalChoice(choice) {
  return { id: choice.id, enabled: choice.enabled, selectedIds: choice.selectedIds.toSorted() };
}

async function approvalHistory(root) {
  const raw = await readLocalFile(approvalFile(root));
  if (raw === undefined) return [];
  try {
    const record = JSON.parse(raw);
    if (record.schemaVersion !== 1 || !Array.isArray(record.plans) || record.plans.length > 32 ||
        !record.plans.every((plan) => isFingerprint(plan?.fingerprint) && choiceIsValid(plan.choice))) throw new Error();
    return record.plans;
  } catch {
    throw new AgentImportError("Praxis could not read the saved agent import choice. Repair the local Setup data to continue.");
  }
}

async function runImporter({ targets, sources, snapshot, selected }) {
  // A package uses its bundled interpreter. Development fixtures may supply an owned interpreter.
  const python = await isPhysicalPath(packagedPython).catch(() => false) && (await lstat(packagedPython).catch(() => undefined))?.isFile()
    ? packagedPython : process.env.PRAXIS_IMPORT_PYTHON;
  if (!isAbsolute(python ?? "") || !await isPhysicalPath(python)) throw new Error();
  const facts = await Promise.all(targets.map(targetFacts));
  const request = join(snapshot, "request.json");
  await writeFile(request, JSON.stringify({ sources, targets: facts, selected }), { mode: 0o600 });
  const { stdout } = await execute(python, ["-I", "-B", pythonHelper, vendoredImporter, snapshot, request], {

    windowsHide: true, timeout: 15_000, maxBuffer: selected ? 4 * 1024 * 1024 : 256 * 1024,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
  });
  return JSON.parse(stdout);
}

async function capture({ root, targets }, use) {
  const sources = sourceRoots();
  const prior = (await approvalHistory(root)).at(-1) ?? null;
  let snapshot;
  let plan = { sources: [], fingerprints: [], problem: null };
  try {
    if ((await Promise.all(sources.map(({ path }) => folderPresent(path)))).some(Boolean)) {
      snapshot = await mkdtemp(join(await realpath(tmpdir()), "praxis-agent-import-"));
      plan = await runImporter({ targets, sources, snapshot, selected: null });
    }
  } catch {
    plan = { sources: [], fingerprints: [], problem: previewProblem };
  }
  try {
    const publicSources = plan.sources.map(({ id, items }) => ({ id, items }));
    const fingerprint = digest([targets, plan.fingerprints, plan.problem]);
    // A changed source receives a fresh review identity even when it returns to an older snapshot.
    const matched = prior?.fingerprint === fingerprint;
    const id = matched ? prior.choice.id : digest([fingerprint, prior?.choice.id ?? null]);
    const changed = prior?.choice.enabled && !matched;
    const preview = { id, sources: publicSources, choice: changed ? null : prior?.choice ?? null,
      problem: plan.problem ?? (changed ? staleProblem : null) };
    return await use({ preview, fingerprint, snapshot, unavailable: Boolean(plan.problem) });
  } finally {
    if (snapshot) await rm(snapshot, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function inspectAgentImport(context) {
  return capture(context, ({ preview }) => preview);
}

function eligibleIds(preview) {
  return new Set(preview.sources.flatMap(({ items }) =>
    items.flatMap(({ targets }) => targets.filter(({ status }) => status === "eligible").map(({ id }) => id))));
}

export async function approveAgentImport({ root, targets, choice }) {
  const history = await approvalHistory(root);
  const prior = history.at(-1)?.choice ?? null;
  if (choice === null || choice === undefined) return prior;
  if (!choiceIsValid(choice)) throw new AgentImportError("Review the agent import choices and approve Setup again.");
  const approved = canonicalChoice(choice);
  const repeated = prior && JSON.stringify(prior) === JSON.stringify(approved);
  if (repeated && !approved.enabled) return prior;
  if (prior && !repeated && (!prior.enabled || prior.id === approved.id)) throw new AgentImportError(closedProblem);
  return capture({ root, targets }, async ({ preview, fingerprint, unavailable }) => {
    if (approved.id !== preview.id || (approved.enabled && unavailable)) throw new AgentImportError(staleProblem);
    if (repeated) return prior;
    const eligible = eligibleIds(preview);
    if (approved.selectedIds.some((id) => !eligible.has(id))) throw new AgentImportError(staleProblem);
    if (history.length >= 32) throw new AgentImportError("Praxis could not save another revised agent import selection.");
    await writeLocalFile(approvalFile(root), JSON.stringify({ schemaVersion: 1, plans: [...history, { fingerprint, choice: approved }] }) + "\n");
    return approved;
  });
}

export async function withApprovedAgentImport({ root, targets, approval }, publish) {
  if (!approval?.enabled || approval.selectedIds.length === 0) return publish([]);
  return capture({ root, targets }, async ({ preview, snapshot, unavailable }) => {
    if (!snapshot || unavailable || approval.id !== preview.id) throw new AgentImportError(staleProblem);
    const { artifacts } = await runImporter({ targets, sources: [], snapshot, selected: approval.selectedIds });
    return publish(artifacts);
  });
}
