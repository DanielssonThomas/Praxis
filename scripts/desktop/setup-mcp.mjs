import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { managerMcpBuildProof, managerOwnerProof } from "@praxis/mcp";
import { fenceIdleManagedMcpOperations } from "@praxis/state";
import { run } from "./setup-downloads.mjs";
import { hermesEnvironment } from "../hermes/profile-setup.mjs";

const digest = /^[a-f0-9]{64}$/;
const entry = fileURLToPath(new URL("../../app/dist/managed-mcp.js", import.meta.url));
const marker = fileURLToPath(new URL("../../app/dist/managed-mcp-build", import.meta.url));

function exactProof(value, expected) {
  return typeof value === "string" && digest.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

async function requirePhysicalFile(path, limit) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit || await realpath(path) !== path) throw new Error("Unverified managed MCP package file.");
}

async function physicalFile(path, limit) {
  await requirePhysicalFile(path, limit);
  return readFile(path, "utf8");
}

export async function managedMcpPackage() {
  try {
    const build = (await physicalFile(marker, 65)).trimEnd();
    if (!digest.test(build) || !(await physicalFile(entry, 262_144)).includes(`"${build}"`)) return;
    return { build, entry };
  } catch { /* Missing or partly replaced packages cannot launch a verified service. */ }
}

export async function observeManagedMcp({ endpoint, credential, binding, key, expected }) {
  const challenge = randomBytes(32).toString("hex");
  try {
    const response = await fetch(endpoint, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(900),
      headers: { authorization: `Bearer ${credential}`, "x-praxis-owner-challenge": challenge, connection: "close" },
    });
    if (response.status !== 204 || !binding || !key) return { state: "blocked" };
    const build = response.headers.get("x-praxis-managed-build");
    const instance = response.headers.get("x-praxis-managed-instance");
    const pid = Number(response.headers.get("x-praxis-managed-pid"));
    const proof = response.headers.get("x-praxis-managed-proof");
    if (build || instance || pid || proof) {
      if (!digest.test(build ?? "") || !digest.test(instance ?? "") || !Number.isSafeInteger(pid) || pid <= 0 ||
          !exactProof(proof, managerMcpBuildProof(binding, key, challenge, { build, instance, pid }))) {
        return { state: "blocked" };
      }
      return { state: build === expected?.build ? "current" : "stale", evidence: { build, instance, pid } };
    }
    return exactProof(response.headers.get("x-praxis-owner-proof"), managerOwnerProof(binding, key, challenge))
      ? { state: "legacy" } : { state: "blocked" };
  } catch (error) {
    return { state: error.cause?.code === "ECONNREFUSED" ? "absent" : "blocked" };
  }
}

function workerCatalog(discovery, questions) {
  return [
    { name: "Praxis worker discovery", available: false, ...discovery },
    { name: "Praxis worker questions", available: false,
      description: "Question access is unknown. Check Activity for pending questions.", ...questions },
  ];
}

function currentOwner(observed) {
  const proof = observed?.evidence;
  return observed?.state === "current" && digest.test(proof?.build) && digest.test(proof?.instance) &&
    Number.isSafeInteger(proof?.pid) && proof.pid > 0 ? proof : undefined;
}

function questionEntry(access, names) {
  if (access === "not_granted") return {
    description: "Question access is not granted in this workspace. Check Activity for questions and review the Manager permissions.",
  };
  if (names.has("list_worker_reports")) {
    if (access === "request_review" && names.has("request_prepared_worker_review")) return {
      available: true, description: "Use list_worker_reports for the exact active session. Use request_prepared_worker_review to propose a reply for operator approval.",
    };
    if (access === "read_only" || access === "request_review") return {
      available: true, description: "Read-only access. Use list_worker_reports for the exact active session. Answer through Activity.",
    };
  }
  return { description: "The question owner is unavailable. Check Activity and reconnect the Manager before trying again." };
}

export async function refreshGatewayCatalog({ activation, build, observe, verify }) {
  try {
    if (!activation.catalogPending(build)) return "current";
    const original = currentOwner(await observe());
    if (!original || original.build !== build) return "unverified";
    await activation.refreshCatalog(build, async () => {
      if (!await verify()) return false;
      const owner = currentOwner(await observe());
      return owner?.build === original.build && owner.instance === original.instance && owner.pid === original.pid;
    });
    if (!activation.catalogPending(build)) return "current";
  } catch { /* Leave an interrupted handoff for the next verified startup. */ }
  return "unverified";
}

export async function readManagedWorkerCatalog({ endpoint, credential, observe, workspaceId, refresh }) {
  if (refresh === "pending") return workerCatalog({
    description: "Praxis is refreshing Manager tools after an update. Wait for the Manager to reconnect, then check /tools.",
  });
  if (refresh === "unverified") return workerCatalog({
    description: "Praxis could not verify the updated Manager tools. Finish any active turn, reopen Praxis and check /tools. Keep the existing conversation.",
  });
  const unavailable = () => workerCatalog({
    description: "Could not verify the current Praxis service. Check System health, reconnect and refresh /tools after the current turn.",
  });
  const denied = () => workerCatalog({
    description: "Worker access was denied. Ask the operator to check this Manager's permissions for the selected workspace, then refresh /tools.",
  });
  const invalid = () => workerCatalog({
    description: "The service returned an invalid worker access response. Check the installed version in System health.",
  });
  let client, owner, deadline, responseStatus;
  async function sameOwner() {
    const current = currentOwner(await observe());
    return current && owner && current.build === owner.build && current.instance === owner.instance && current.pid === owner.pid;
  }
  try {
    if (!credential || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/mcp$/.test(endpoint)) return unavailable();
    const url = new URL(endpoint);
    owner = currentOwner(await observe());
    if (!owner) return unavailable();

    deadline = AbortSignal.timeout(2500);
    client = new Client({ name: "praxis-manager-catalog", version: "1" });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${credential}` } },
      fetch: async (target, options) => {
        if (String(target) !== endpoint) throw new Error("Unexpected catalog endpoint.");
        const signal = options?.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
        const response = await fetch(target, { ...options, signal, redirect: "error" });
        if (options?.method === "POST") responseStatus = response.status;
        return response;
      },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    await client.connect(transport, { signal: deadline });
    const tools = await client.listTools({}, { signal: deadline });
    const names = new Set(tools.tools.map(tool => tool.name));
    const discovery = names.has("list_workspace_workers") && names.has("inspect_workspace_worker");
    const result = discovery && names.has("inspect_workspace_worker_access")
      ? await client.callTool({ name: "inspect_workspace_worker_access", arguments: {} }, undefined, { signal: deadline })
      : undefined;
    await client.close();
    client = undefined;
    if (!await sameOwner()) return unavailable();
    if (!discovery) return workerCatalog({
      description: "Worker tools are not registered for this Manager. Check the named profile in Setup, then reconnect and refresh /tools.",
    });
    if (!result) return workerCatalog({
      description: "This service cannot report workspace access. Check the installed version in System health, then refresh /tools.",
    });
    if (result.isError) {
      if (result.structuredContent?.code === "forbidden") return denied();
      return workerCatalog({ description: "Worker access is unavailable. Check System health and refresh /tools." });
    }
    const access = result.structuredContent;
    if (access?.selectionRequired) return workerCatalog({ description: "Select a workspace, then run /tools again." });
    if (typeof access?.workspaceId !== "string" || !access.workspaceId ||
        !["read_only", "request_review", "not_granted", "unavailable"].includes(access.questions?.access)) return invalid();
    if (access.workspaceId !== workspaceId) {
      const description = "The selected workspace changed. Check the selection and run /tools again.";
      return workerCatalog({ description }, { description });
    }
    return workerCatalog({ available: true,
      description: "The service offers list_workspace_workers and inspect_workspace_worker. Access in this session is unconfirmed. If Hermes reports a pre_tool_call timeout, wait for the pending check. Ask Manager to run these reads one at a time, starting with inspect_workspace_worker_access. If the shared Hermes check is unavailable, ask Manager to retry the same read once. If it still fails, check Activity. Keep this conversation open.",
    }, questionEntry(access.questions.access, names));
  } catch (error) {
    if (!owner || !await sameOwner().catch(() => false)) return unavailable();
    if (responseStatus === 401 || responseStatus === 403) return denied();
    if (deadline?.aborted) return workerCatalog({
      description: "The worker access check timed out. Wait for the current turn to finish, then refresh /tools. Check workers one at a time.",
    });
    if (error?.code === -32602 || error?.code === -32601) return invalid();
    return workerCatalog({
      description: "The worker tool connection failed. Check System health, then refresh /tools. Keep the current conversation open.",
    });
  } finally {
    await client?.close().catch(() => undefined);
  }
}

export async function withManagedMcpStartup(root, work) {
  if (await realpath(root) !== root) return;
  const guard = join(root, "setup-lock.sqlite");
  try { await requirePhysicalFile(guard, 1_048_576); }
  catch (error) { if (error.code !== "ENOENT") return; }
  const database = new DatabaseSync(guard, { timeout: 0 });
  try {
    database.exec("BEGIN IMMEDIATE");
    try { await lstat(join(root, ".setup.lock")); return; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return await work();
  } catch (error) {
    if (error.errcode !== 5) throw error;
  } finally { database.close(); }
}

export async function waitForManagedMcp(observe) {
  const deadline = Date.now() + 6_000;
  do {
    const status = await observe();
    if (status.state === "current") return true;
    if (status.state !== "absent") return false;
    await delay(100);
  } while (Date.now() < deadline);
  return false;
}

export async function recoverIdleManagedMcp({ root, state, python, releaseRoot, board, environment, key, observed, observe, verify, onPendingWork }) {
  if (process.platform !== "win32" || !["legacy", "stale"].includes(observed.state)) return false;
  const helper = fileURLToPath(new URL("../hermes/managed-mcp-owner.py", import.meta.url));
  const invoke = async (operation, expected, operations, independentlyOwnedCards) => {
    const input = JSON.stringify({ operation, expected, operations, independentlyOwnedCards,
      operationCount: operations?.length ?? 0, node: process.execPath, port: state.mcpPort, board, environment, key });
    if (Buffer.byteLength(input) > 4 * 1024 * 1024) return false;
    const processCall = run(python, ["-I", "-B", helper], { windowsHide: true, timeout: 14_000, maxBuffer: 8_192,
      env: { ...hermesEnvironment(state.sharedCodexHome ?? board.boardHome), HERMES_KANBAN_HOME: board.boardHome,
        ...(releaseRoot && { HERMES_INSTALL_ROOT: releaseRoot }) },
    });
    processCall.child.stdin.on("error", () => {});
    processCall.child.stdin.end(input);
    return JSON.parse((await processCall).stdout);
  };
  try {
    const owner = await invoke("observe");
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !/^\d{1,20}$/.test(owner.birth) ||
        (observed.evidence && owner.pid !== observed.evidence.pid)) return false;
    const current = await observe();
    if (JSON.stringify(current) !== JSON.stringify(observed)) return false;
    await delay(100);
    return await fenceIdleManagedMcpOperations(join(root, "operations.sqlite"), {
      board: environment.PRAXIS_KANBAN_WORKTREE_IDENTITY,
      onPendingWork,
      intakeBoard: createHash("sha256").update(JSON.stringify([board.boardHome, environment.PRAXIS_KANBAN_BOARD])).digest("hex"),
      async proveAndRetire(operations, independentlyOwnedCards) {
        return await verify() && await invoke("retire", owner, operations, independentlyOwnedCards) === true;
      },
    });
  } catch { return false; }
}
