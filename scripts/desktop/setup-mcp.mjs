import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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

export async function recoverIdleManagedMcp({ root, state, python, releaseRoot, board, environment, key, observed, observe, verify }) {
  if (process.platform !== "win32" || !["legacy", "stale"].includes(observed.state)) return false;
  const helper = fileURLToPath(new URL("../hermes/managed-mcp-owner.py", import.meta.url));
  const invoke = async (operation, expected, operations, independentlyOwnedCards) => {
    const processCall = run(python, ["-I", "-B", helper], { windowsHide: true, timeout: 14_000, maxBuffer: 8_192,
      env: { ...hermesEnvironment(state.sharedCodexHome ?? board.boardHome), HERMES_KANBAN_HOME: board.boardHome,
        ...(releaseRoot && { HERMES_INSTALL_ROOT: releaseRoot }) },
    });
    processCall.child.stdin.on("error", () => {});
    processCall.child.stdin.end(JSON.stringify({ operation, expected, operations, independentlyOwnedCards,
      node: process.execPath, port: state.mcpPort, board, environment, key }));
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
      intakeBoard: createHash("sha256").update(JSON.stringify([board.boardHome, environment.PRAXIS_KANBAN_BOARD])).digest("hex"),
      async proveAndRetire(operations, independentlyOwnedCards) {
        return await verify() && await invoke("retire", owner, operations, independentlyOwnedCards) === true;
      },
    });
  } catch { return false; }
}
