import { createHash, randomBytes, randomUUID } from "node:crypto";
import { linkSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMap, parseDocument } from "yaml";
import { applyDispatcherTransfer, reviewDispatcherTransfer } from "./desktop-dispatcher-transfer.mjs";
import { hermesPython } from "./desktop-setup-hermes.mjs";
import { run } from "./desktop-setup-downloads.mjs";
import { workerProfile } from "./desktop-setup-profiles.mjs";
import { ownsSharedCodexProfile, sharedCodexProfileDirectory } from "./desktop-setup-shared-codex.mjs";
import { hermesEnvironment } from "./hermes-profile-setup.mjs";

const digest = /^[a-f0-9]{64}$/;
const phases = new Set(["planned", "paused", "drained", "configured", "worker_ready", "ready", "published", "complete"]);
const roles = ["manager", "worker"];
const journalPath = root => join(root, "dispatcher-transfer.json");
const unavailable = () => new Error("Praxis could not prove an idle, managed Hermes dispatcher transfer.");
const pauseBody = id => JSON.stringify({ reason: "praxis-dispatcher-transfer:" + id }) + "\n";

function readFile(path, optional = false) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1_048_576 || realpathSync.native(path) !== path) throw unavailable();
    return readFileSync(path, "utf8");
  } catch (error) {
    if (!optional || error.code !== "ENOENT") throw error;
  }
}

function installationBinding(root, state) {
  return createHash("sha256").update(JSON.stringify([root, state.sharedCodexHome, state.binary,
    state.managerProfile, state.manager?.port, state.worker?.port, state.operatorToken])).digest("hex");
}

function readJournal(root, installation) {
  const snapshot = readFile(journalPath(root), true);
  if (!snapshot) return;
  const row = JSON.parse(snapshot);
  if (row.schemaVersion !== 1 || row.installation !== installation || !digest.test(row.id) || !digest.test(row.scope) || !digest.test(row.proof) ||
      !phases.has(row.phase) || !digest.test(row.owners?.board) || !roles.every(role =>
        digest.test(row.owners?.[role]?.binding) && digest.test(row.owners?.[role]?.incarnation))) throw unavailable();
  return row;
}

export function desktopDispatcherPlacement(root, state) {
  const row = readJournal(root, installationBinding(root, state));
  return { pending: Boolean(row && row.phase !== "complete"), dedicated: row?.phase === "complete" };
}

async function replaceFile(path, expected, updated, validate) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, updated, { mode: 0o600, flag: "wx", flush: true });
    if (readFile(path, expected === undefined) !== expected) throw unavailable();
    validate();
    if (expected === undefined) linkSync(temporary, path);
    else renameSync(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function buildJournal(root, verify, installation) {
  const path = journalPath(root);
  const lockPath = join(root, "setup-lock.sqlite");
  let current;
  return {
    entry: () => current ?? readJournal(root, installation),
    read() { return current = readJournal(root, installation); },
    async write(row) {
      await replaceFile(path, readFile(path, true), JSON.stringify({ ...row, schemaVersion: 1, installation }) + "\n", verify);
      current = row;
    },
    async withWriter(work) {
      if (realpathSync.native(root) !== root) throw unavailable();
      try {
        if (!lstatSync(lockPath).isFile() || realpathSync.native(lockPath) !== lockPath) throw unavailable();
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      const lock = new DatabaseSync(lockPath, { timeout: 0 });
      try {
        lock.exec("BEGIN IMMEDIATE");
        if (readFile(join(root, ".setup.lock"), true) !== undefined) throw unavailable();
        return await work();
      } finally { lock.close(); }
    },
  };
}

async function waitReady(read, role, id) {
  const deadline = Date.now() + 25_000;
  do {
    const result = await read();
    if (result?.[role]?.state === "ready" && result[role].startIntent === id &&
        (role === "manager" || result.dispatcher === "worker")) return;
    await delay(350);
  } while (Date.now() < deadline);
  throw unavailable();
}

export function managedDispatcherTransfer({ root, boardHome, state, binary, releaseRoot, startGateway }) {
  if (process.platform !== "win32" || !state.sharedCodexHome || !state.installWorker ||
      !state.managerModelReady || !state.workerModelReady || !releaseRoot) return;
  const profiles = { manager: state.managerProfile, worker: workerProfile };
  const directories = Object.fromEntries(roles.map(role => [role, sharedCodexProfileDirectory(state, profiles[role])]));
  const connection = join(root, "connection.json");
  const script = fileURLToPath(new URL("./hermes-dispatcher-transfer.py", import.meta.url));
  return async (workspace, request) => {
    if (!digest.test(workspace?.binding) || !workspace.handover) throw unavailable();
    const snapshot = readFile(connection);
    const current = JSON.parse(snapshot);
    if (current.sharedCodexHome !== state.sharedCodexHome || current.managerProfile !== state.managerProfile ||
        current.manager?.port !== state.manager.port || current.worker?.port !== state.worker.port ||
        current.operatorToken !== state.operatorToken) throw unavailable();
    const owners = roles.map(role => join(directories[role], ".praxis-codex-owner"));
    const ownerSnapshots = owners.map(path => readFile(path));
    function verify() {
      workspace.verify();
      if (readFile(connection) !== snapshot || owners.some((path, index) => readFile(path) !== ownerSnapshots[index])) throw unavailable();
    }
    const verified = await Promise.all(roles.map(role => ownsSharedCodexProfile(current, profiles[role])));
    if (!verified.every(Boolean)) throw unavailable();
    const python = await hermesPython(state.sharedCodexHome, [binary]);
    if (!python) throw unavailable();
    verify();
    const journal = buildJournal(root, verify, installationBinding(root, current));
    async function runNative(operation, fields = {}) {
      const row = journal.entry();
      const ports = { manager: current.manager.port, worker: current.worker.port };
      const request = { operation, home: state.sharedCodexHome, boardHome, profiles, ports, originals: row?.owners, ...fields };
      verify();
      const child = run(python, ["-I", "-B", script], {
        env: { ...hermesEnvironment(state.sharedCodexHome), HERMES_KANBAN_HOME: boardHome, HERMES_INSTALL_ROOT: releaseRoot },
        timeout: 18_000, windowsHide: true, maxBuffer: 8_192,
      });
      child.child.stdin.on("error", () => {});
      child.child.stdin.end(JSON.stringify(request));
      return JSON.parse((await child).stdout);
    }
    const native = {
      read: () => runNative("observe"),
      pause: (role, id) => replaceFile(join(directories[role], "ESTOP"), undefined, pauseBody(id), verify),
      async stop(role, id, { intent, observed }) {
        if (await runNative("stop", { role, intent: id, board: intent.owners.board, dispatcher: observed.dispatcher }) !== true) throw unavailable();
      },
      async configure() {
        for (const role of roles) {
          const file = join(directories[role], "config.yaml");
          const original = readFile(file);
          const document = parseDocument(original, { logLevel: "silent" });
          if (document.errors.length || !isMap(document.contents)) throw unavailable();
          const setting = ["kanban", "dispatch_in_gateway"];
          const desired = role === "worker";
          if (document.getIn(setting) === desired) continue;
          document.setIn(setting, desired);
          await replaceFile(file, original, document.toString(), verify);
        }
      },
      async start(role, id) {
        verify();
        await startGateway(directories[role], profiles[role], current[role], id, verify);
        await waitReady(native.read, role, id);
      },
      publish() { verify(); },
      resume(role, id) {
        const path = join(directories[role], "ESTOP");
        if (readFile(path) !== pauseBody(id)) throw unavailable();
        verify();
        unlinkSync(path);
      },
    };
    const ports = { journal, verifyScope: scope => {
      if (scope !== workspace.binding) throw unavailable();
      verify();
    }, native };
    if (request) {
      if (!digest.test(request.id) || !digest.test(request.proof)) throw unavailable();
      await applyDispatcherTransfer({ ...request, scope: workspace.binding }, ports);
      return { status: "complete" };
    }
    const active = journal.entry();
    if (active) {
      if (active.scope !== workspace.binding) throw unavailable();
      return active.phase === "complete" ? { status: "complete" } :
        { status: "pending", id: active.id, proof: active.proof };
    }
    const reviewed = await reviewDispatcherTransfer(workspace.binding, ports);
    return { status: "review", id: randomBytes(32).toString("hex"), proof: reviewed.proof };
  };
}
