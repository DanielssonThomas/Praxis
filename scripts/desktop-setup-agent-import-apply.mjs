import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import { readLocalFile, writeLocalFile } from "./desktop-setup-profiles.mjs";
import { AgentImportError, withApprovedAgentImport } from "./desktop-setup-import.mjs";
import { isPhysicalPath } from "./hermes-profile-setup.mjs";

const categoryNames = new Set(["codex-imports", "claude-code-imports"]);
const component = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const memoryDelimiter = "\n§\n";
const memoryLimit = 2200;
const receiptPath = (root) => join(root, "agent-import-receipt.json");

class ImportProblem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function conflict(message) {
  throw new ImportProblem("conflict", message);
}

function failed(message) {
  throw new ImportProblem("failed", message);
}

async function entryInfo(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function requirePhysicalDirectory(path) {
  if (!(await entryInfo(path))?.isDirectory() || !await isPhysicalPath(path)) {
    failed("The Hermes profile or its content directory is missing or redirected. Check the directory and retry.");
  }
}

async function prepareDirectory(path) {
  await requirePhysicalDirectory(dirname(path));
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  await requirePhysicalDirectory(path);
}

async function readProfileFile(file) {
  const info = await entryInfo(file);
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) {
    conflict("A Hermes profile file is linked or unsupported. Restore a regular file and retry.");
  }
  return readLocalFile(file);
}

async function verifyTarget({ role, targetPath }) {
  if (!["manager", "worker"].includes(role) || typeof targetPath !== "string" || !isAbsolute(targetPath)) {
    failed("The selected target no longer identifies a Praxis Hermes profile. Refresh the preview.");
  }
  await requirePhysicalDirectory(targetPath);
  const marker = join(targetPath, ".praxis-" + role + "-seeded");
  if (await readProfileFile(marker) !== "1\n") {
    failed("The selected Hermes profile is outside Praxis setup. Refresh the preview.");
  }
}

async function readProfileConfig(profile) {
  const file = join(profile, "config.yaml");
  const before = await readProfileFile(file);
  if (before === undefined) failed("The Hermes profile configuration is missing. Prepare the profile and retry.");
  const document = parseDocument(before, { logLevel: "silent" });
  if (document.errors.length || !isMap(document.contents)) {
    conflict("The existing Hermes profile configuration could not be read. Repair it and retry.");
  }
  return { file, before, document };
}

async function writeIfCurrent(file, before, after) {
  try {
    await writeLocalFile(file, after, {
      exclusive: before === undefined,
      async beforeCommit() {
        await requirePhysicalDirectory(dirname(file));
        if (await readProfileFile(file) !== before) {
          conflict("The Hermes profile changed during import. Review the current profile and retry.");
        }
      },
    });
  } catch (error) {
    if (error.code === "EEXIST") conflict("The Hermes profile changed during import. Review the current profile and retry.");
    throw error;
  }
}

function mcpDefinition(server, authorization) {
  if (!server || typeof server !== "object" || Array.isArray(server) ||
    !Object.keys(server).every((key) => ["url", "command", "args", "cwd", "auth", "enabled", "transport"].includes(key))) {
    failed("The reviewed MCP definition could not be safely imported. Refresh the preview.");
  }
  const { url, command, args, cwd, transport, enabled } = server;
  if (Boolean(url) === Boolean(command)) failed("Choose an MCP server with exactly one supported transport.");
  if (![null, undefined, "oauth", "credentials"].includes(authorization)) {
    failed("The reviewed MCP authorization could not be recognized. Refresh the preview.");
  }
  if (url) {
    const endpoint = typeof url === "string" && URL.parse(url);
    if (!endpoint || !["https:", "http:"].includes(endpoint.protocol) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname))) {
      failed("Use a supported MCP endpoint without embedded credentials or URL parameters, then review the import again.");
    }
  }
  if (command && (typeof command !== "string" ||
    (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== "string"))) ||
    (cwd !== undefined && typeof cwd !== "string"))) {
    failed("The reviewed MCP command could not be safely imported. Refresh the preview.");
  }
  const definition = url ? { url, ...(transport === "sse" ? { transport } : {}) }
    : { command, ...(args?.length ? { args } : {}), ...(cwd ? { cwd } : {}) };
  if (authorization === "oauth") {
    if (!url) failed("OAuth requires an HTTP MCP server. Review the source configuration.");
    definition.auth = "oauth";
  }
  if (authorization || enabled === false) definition.enabled = false;
  return definition;
}

async function applyServer(item) {
  if (item.role !== "manager") conflict("This worker's scoped Praxis tools cannot include third-party MCP servers.");
  if (!component.test(item.name) || item.name.toLowerCase() === "praxis") {
    conflict("This MCP server name is reserved or incompatible with the Hermes profile.");
  }
  const desired = mcpDefinition(item.artifact?.server, item.authorization);
  const { file, before, document } = await readProfileConfig(item.targetPath);
  const servers = document.get("mcp_servers", true);
  if (servers !== undefined && !isMap(servers) && !(isScalar(servers) && servers.value === null)) {
    conflict("The profile's existing MCP settings are not an editable map. Review them and retry.");
  }

  const found = isMap(servers) ? servers.items.filter(({ key }) =>
    isScalar(key) && String(key.value).toLowerCase() === item.name.toLowerCase()) : [];
  if (found.length) {
    if (found.length === 1 && found[0].key.value === item.name && isMap(found[0].value) &&
      isDeepStrictEqual(found[0].value.toJSON(), desired)) {
      return { status: "unchanged" };
    }
    conflict("An MCP server with this name already exists. Review the existing definition and retry.");
  }

  if (isScalar(servers)) document.set("mcp_servers", {});
  document.setIn(["mcp_servers", item.name], desired);
  const text = document.toString();
  await writeIfCurrent(file, before, before.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text);
  return { status: "applied" };
}

function normalizedEntry(value) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

async function applyMemory(item) {
  if (item.role !== "manager") conflict("Global memory and instructions are outside this worker's Praxis role.");
  const entries = item.artifact?.entries;
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string" || /\r?\n§\r?\n/.test(entry))) {
    failed("The reviewed memory entries could not be safely imported. Refresh the preview.");
  }
  const { document } = await readProfileConfig(item.targetPath);
  const configured = document.getIn(["memory", "memory_char_limit"]);
  const limit = Number.isSafeInteger(configured) && configured >= 0 ? configured : memoryLimit;
  const directory = join(item.targetPath, "memories");
  await prepareDirectory(directory);
  const file = join(directory, "MEMORY.md");
  const before = await readProfileFile(file);
  const existing = (before ?? "").replaceAll("\r\n", "\n");
  const newline = before?.includes("\r\n") ? "\r\n" : "\n";
  const seen = new Set(existing.split(memoryDelimiter).map(normalizedEntry));
  const added = [];
  let length = [...existing.replace(/\n$/, "")].length;
  let needsDelimiter = Boolean(existing);
  let overflow = 0;
  for (const incoming of entries) {
    const entry = incoming.trim().replaceAll("\r\n", "\n");
    const normalized = normalizedEntry(entry);
    if (!normalized || seen.has(normalized)) continue;
    const candidateLength = length + (needsDelimiter ? memoryDelimiter.length : 0) + [...entry].length;
    if (candidateLength > limit) {
      overflow += 1;
    } else {
      length = candidateLength;
      needsDelimiter = true;
      seen.add(normalized);
      added.push(entry);
    }
  }
  if (added.length) {
    const original = before ?? "";
    const separator = original ? (original.endsWith("\n") ? "" : newline) + "§" + newline : "";
    const imported = added.join(memoryDelimiter).replaceAll("\r\n", "\n").replaceAll("\n", newline);
    await writeIfCurrent(file, before, original + separator + imported + newline);
  }
  if (overflow) {
    return {
      status: added.length ? "partial" : "failed",
      message: "Some entries exceed the Hermes profile's memory limit. Trim existing memory or increase its configured limit, then retry.",
    };
  }
  return { status: added.length ? "applied" : "unchanged" };
}

async function skillDigest(directory) {
  await requirePhysicalDirectory(directory);
  const hash = createHash("sha256");
  let bytes = 0;
  let count = 0;
  async function visit(path, prefix, depth) {
    if (depth > 12) failed("The skill directory is too deeply nested.");
    const entries = (await readdir(path)).sort();
    const seen = new Set();
    for (const entry of entries) {
      const file = join(path, entry);
      const relative = prefix + entry;
      const canonical = entry.toLowerCase();
      if (seen.has(canonical) || /[. ]$/.test(entry) || windowsDevice.test(entry) || ++count > 512) {
        failed("The skill contains conflicting names, unsupported paths, or too many files.");
      }
      seen.add(canonical);
      const info = await lstat(file);
      if (info.isDirectory()) {
        hash.update(JSON.stringify(["directory", relative]));
        await visit(file, relative + "/", depth + 1);
      } else if (info.isFile() && info.nlink === 1 && (bytes += info.size) <= 16 * 1024 * 1024) {
        const content = await readFile(file);
        hash.update(JSON.stringify(["file", relative, content.length])).update(content);
      } else {
        failed("The skill contains a redirected path, unsupported file, or too much data.");
      }
    }
  }
  await visit(directory, "", 0);
  return hash.digest("hex");
}

async function publishSkill(source, destination, profile, digest) {
  // Stage outside the scanned skills tree on the same volume so failed copies never expose partial skills.
  const stage = await mkdtemp(join(profile, ".praxis-agent-import-"));
  try {
    const staged = join(stage, "skill");
    await cp(source, staged, { recursive: true, force: false, errorOnExist: true });
    if (await skillDigest(staged) !== digest) {
      failed("The reviewed skill changed during import. Refresh the preview.");
    }
    await requirePhysicalDirectory(dirname(destination));
    if (await entryInfo(destination)) conflict("A skill with this name already exists. Review the local copy and retry.");
    await rename(staged, destination);
  } finally {
    if (await isPhysicalPath(stage).catch(() => false)) {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }
}

async function applySkill(item) {
  const { category, directory } = item.artifact ?? {};
  if (!categoryNames.has(category) || !component.test(item.name) ||
    item.name.endsWith(".") || windowsDevice.test(item.name) || item.name.toLowerCase().startsWith("praxis-")) {
    conflict("This skill name is reserved or incompatible with the Hermes profile.");
  }
  const digest = await skillDigest(directory);
  if (!(await entryInfo(join(directory, "SKILL.md")))?.isFile()) failed("The reviewed skill has no readable SKILL.md.");
  const skills = join(item.targetPath, "skills");
  await prepareDirectory(skills);
  const categoryDirectory = join(skills, category);
  await prepareDirectory(categoryDirectory);
  const destination = join(categoryDirectory, item.name);
  const collisions = (await readdir(categoryDirectory)).filter((name) => name.toLowerCase() === item.name.toLowerCase());
  if (collisions.length) {
    const identical = collisions.length === 1 && collisions[0] === item.name &&
      await skillDigest(destination).catch(() => null) === digest;
    if (identical) return { status: "unchanged" };
    conflict("A skill with this name already exists. Review the local copy and retry.");
  }
  await publishSkill(directory, destination, item.targetPath, digest);
  return { status: "applied" };
}

const operations = new Map([
  ["skill", applySkill], ["mcp", applyServer], ["memory", applyMemory], ["instructions", applyMemory],
]);

export async function applyApprovedAgentImport({ items }) {
  const results = [];
  for (const item of items) {
    const { id, name, role, kind, authorization = null } = item;
    const result = { id, name, role, kind, authorization };
    try {
      await verifyTarget(item);
      const operation = operations.get(kind);
      if (!operation) failed("The reviewed item type cannot be imported. Refresh the preview.");
      if (!item.artifact) failed(item.problem ?? "The reviewed item could not be prepared. Refresh the preview and retry.");
      const { status, message = null } = await operation(item);
      results.push({ ...result, status, message });
    } catch (error) {
      results.push({
        ...result,
        status: error instanceof ImportProblem ? error.status : "failed",
        message: error instanceof ImportProblem ? error.message
          : "Praxis could not write the selected Hermes profile. Check its files and permissions, then retry.",
      });
    }
  }
  return results;
}

const receiptStatuses = new Set(["applied", "unchanged", "conflict", "failed", "partial"]);

export async function readAgentImportReceipt(root) {
  try {
    const text = await readProfileFile(receiptPath(root));
    if (!text) return null;
    const { id, items } = JSON.parse(text);
    if (typeof id !== "string" || !Array.isArray(items) || items.some((item) =>
      typeof item?.id !== "string" || typeof item.name !== "string" ||
      !["manager", "worker"].includes(item.role) || !operations.has(item.kind) ||
      !receiptStatuses.has(item.status) || ![null, "oauth", "credentials"].includes(item.authorization) ||
      (item.message !== null && typeof item.message !== "string"))) return null;
    return { id, items: items.map(({ id, name, role, kind, status, message, authorization }) =>
      ({ id, name, role, kind, status, message, authorization })) };
  } catch {
    return null;
  }
}

export async function writeAgentImportReceipt(root, id, items) {
  await requirePhysicalDirectory(root);
  const file = receiptPath(root);
  await writeIfCurrent(file, await readProfileFile(file), JSON.stringify({ id, items }) + "\n");
}

export async function applySetupAgentImport({ root, targets, approval }) {
  const previous = await readAgentImportReceipt(root);
  const outcomes = new Map(previous?.id === approval.id ? previous.items
    .filter(({ status }) => ["applied", "unchanged"].includes(status))
    .map((item) => [item.id, item]) : []);
  const selectedIds = approval.selectedIds.filter((id) => !outcomes.has(id));
  if (!selectedIds.length) return;
  const remaining = new Set(selectedIds);
  const results = await withApprovedAgentImport({ root, targets, approval: { ...approval, selectedIds } }, async (items) => {
    if (items.length !== remaining.size || items.some(({ id }) => !remaining.delete(id))) {
      throw new AgentImportError("Praxis could not prepare the reviewed import selections. Review the current preview and retry.");
    }
    return applyApprovedAgentImport({ items });
  });
  for (const result of results) outcomes.set(result.id, result);
  await writeAgentImportReceipt(root, approval.id, approval.selectedIds.map((id) => outcomes.get(id)));
}
