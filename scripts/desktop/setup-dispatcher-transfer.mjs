import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { linkSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMap, parseDocument } from "yaml";
import { applyDispatcherTransfer, reviewDispatcherTransfer } from "./dispatcher-transfer.mjs";
import { hermesPython, stagedHermesWorkerOwner } from "./setup-hermes.mjs";
import { readExternalRuntimeStage } from "./setup-runtime-destination.mjs";
import { run } from "./setup-downloads.mjs";
import { workerProfile } from "./setup-profiles.mjs";
import { ownsSharedCodexProfile, sharedCodexProfileDirectory } from "./setup-shared-codex.mjs";
import { hermesEnvironment } from "../hermes/profile-setup.mjs";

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

function workerRuntimeIdentity(root, binary, state, externalStage) {
  if (typeof binary !== "string" || !isAbsolute(binary)) throw unavailable();
  const stage = externalStage && readExternalRuntimeStage(root, state, externalStage);
  if (stage && stage.binary !== binary) throw unavailable();
  const child = relative(stage?.folder.directory ?? root, binary);
  if (!child || isAbsolute(child) || child === ".." || child.startsWith(".." + sep)) throw unavailable();
  const scripts = dirname(binary);
  const source = dirname(dirname(scripts));
  const python = join(scripts, "python.exe");
  const image = join(dirname(dirname(source)), "python", "python.exe");
  const paths = [binary, python, image, source, join(source, "install-stamp.json"),
    join(source, "praxis-hermes-owner.json"), join(source, "praxis-hermes-triage-recovery.py")];
  const files = paths.map(path => {
    const stat = lstatSync(path, { bigint: true });
    if (realpathSync.native(path) !== path || !stat.ino || (path === source ? !stat.isDirectory() : !stat.isFile())) throw unavailable();
    const identity = [path, stat.dev, stat.ino];
    if (path !== source) identity.push(stat.size, stat.mtimeNs, stat.ctimeNs);
    return identity.map(String);
  });
  return { binary, python, image, source,
    identity: createHash("sha256").update(JSON.stringify(stage ? [files, externalStage] : files)).digest("hex"),
    ...(stage && { externalStage }) };
}

function sealRuntime(root, state, row, runtime) {
  return createHmac("sha256", state.operatorToken).update(JSON.stringify([
    installationBinding(root, state), row.id, row.scope, row.proof, row.phase, row.owners, runtime,
  ])).digest("hex");
}

function journalRuntime(root, state, row) {
  if (!row?.workerRuntime) return;
  const runtime = workerRuntimeIdentity(root, row.runtimeBinary, state, row.runtimeExternalStage);
  if (runtime.identity !== row.workerRuntime || sealRuntime(root, state, row, runtime) !== row.runtimeSeal) throw unavailable();
  return runtime;
}

export function approvedDispatcherWorkerRuntime(root, state) {
  const row = readJournal(root, installationBinding(root, state));
  if (!row?.workerRuntime) return;
  if (row.phase !== "complete") return null;
  return journalRuntime(root, state, row);
}

export async function activeDispatcherWorkerRuntime({ root, boardHome, state, binary, releaseRoot }, expected) {
  try {
    const installation = installationBinding(root, state);
    const current = JSON.parse(readFile(join(root, "connection.json")));
    if (installationBinding(root, current) !== installation) return false;
    const row = readJournal(root, installation);
    const runtime = row?.phase === "complete" && journalRuntime(root, state, row);
    if (!runtime || runtime.identity !== expected.identity || !releaseRoot) return false;
    const python = await hermesPython(state.sharedCodexHome, [binary]);
    if (!python || !(await ownsSharedCodexProfile(state, workerProfile))) return false;
    const proved = await invokeNative(python, state, boardHome, releaseRoot, {
      operation: "observe-worker-runtime", home: state.sharedCodexHome, boardHome, board: row.owners.board,
      profiles: { worker: workerProfile }, ports: { worker: state.worker.port },
      workerBinding: row.owners.worker.binding, workerRuntime: runtime,
    });
    return proved === true && approvedDispatcherWorkerRuntime(root, state)?.identity === expected.identity;
  } catch {
    return false;
  }
}

function readJournal(root, installation) {
  const snapshot = readFile(journalPath(root), true);
  if (snapshot === undefined) return;
  const row = JSON.parse(snapshot);
  if (row.schemaVersion !== 1 || row.installation !== installation || !digest.test(row.id) || !digest.test(row.scope) || !digest.test(row.proof) ||
      !phases.has(row.phase) || !digest.test(row.owners?.board) ||
      (row.workerRuntime !== undefined && (!digest.test(row.workerRuntime) || !digest.test(row.runtimeSeal))) ||
      (row.workerRuntime === undefined && (row.runtimeBinary !== undefined || row.runtimeSeal !== undefined || row.runtimeExternalStage !== undefined)) ||
      (row.owners.queue !== undefined && !digest.test(row.owners.queue)) || !roles.every(role =>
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

function buildJournal(root, state, verify, installation, runtime) {
  const path = journalPath(root);
  const lockPath = join(root, "setup-lock.sqlite");
  let current;
  return {
    entry: () => current ?? readJournal(root, installation),
    read() { return current = readJournal(root, installation); },
    async write(row) {
      const sealed = { ...row, schemaVersion: 1, installation,
        ...(runtime && { runtimeBinary: runtime.binary, runtimeSeal: sealRuntime(root, state, row, runtime) }) };
      if (runtime?.externalStage) sealed.runtimeExternalStage = runtime.externalStage;
      await replaceFile(path, readFile(path, true), JSON.stringify(sealed) + "\n", verify);
      current = sealed;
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

async function invokeNative(python, state, boardHome, releaseRoot, request) {
  const script = fileURLToPath(new URL("../hermes/dispatcher-transfer.py", import.meta.url));
  const child = run(python, ["-I", "-B", script], {
    env: { ...hermesEnvironment(state.sharedCodexHome), HERMES_KANBAN_HOME: boardHome, HERMES_INSTALL_ROOT: releaseRoot },
    timeout: request.operation === "stop" ? 28_000 : 18_000, windowsHide: true, maxBuffer: 8_192,
  });
  child.child.stdin.on("error", () => {});
  child.child.stdin.end(JSON.stringify(request));
  return JSON.parse((await child).stdout);
}

async function waitReady(read, role, id, runtime) {
  const deadline = Date.now() + (runtime ? 65_000 : 25_000);
  do {
    const result = await read();
    if (result?.[role]?.state === "ready" && result[role].startIntent === id &&
        (!runtime || result[role].runtime === runtime.identity) &&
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
  return async (workspace, request) => {
    if (!digest.test(workspace?.binding) || !workspace.handover) throw unavailable();
    const snapshot = readFile(connection);
    const current = JSON.parse(snapshot);
    if (current.sharedCodexHome !== state.sharedCodexHome || current.managerProfile !== state.managerProfile ||
        current.binary !== state.binary || current.manager?.port !== state.manager.port || current.worker?.port !== state.worker.port ||
        current.operatorToken !== state.operatorToken) throw unavailable();
    const installation = installationBinding(root, current);
    const existing = readJournal(root, installation);
    const staged = existing ? undefined : await stagedHermesWorkerOwner(root, current);
    const runtime = existing ? journalRuntime(root, current, existing)
      : staged && workerRuntimeIdentity(root, staged.binary, current, staged.externalStage);
    const owners = roles.map(role => join(directories[role], ".praxis-codex-owner"));
    const ownerSnapshots = owners.map(path => readFile(path));
    function verify() {
      workspace.verify();
      if (readFile(connection) !== snapshot || owners.some((path, index) => readFile(path) !== ownerSnapshots[index])) throw unavailable();
      if (runtime && workerRuntimeIdentity(root, runtime.binary, current, runtime.externalStage).identity !== runtime.identity) throw unavailable();
    }
    const verified = await Promise.all(roles.map(role => ownsSharedCodexProfile(current, profiles[role])));
    if (!verified.every(Boolean)) throw unavailable();
    const python = await hermesPython(state.sharedCodexHome, [binary]);
    if (!python) throw unavailable();
    verify();
    const journal = buildJournal(root, current, verify, installation, runtime);
    async function runNative(operation, fields = {}) {
      const row = journal.entry();
      const ports = { manager: current.manager.port, worker: current.worker.port };
      const request = { operation, home: state.sharedCodexHome, boardHome, profiles, ports, originals: row?.owners,
        ...(runtime && { workerRuntime: runtime }), ...fields };
      verify();
      return invokeNative(python, current, boardHome, releaseRoot, request);
    }
    const native = {
      read: () => runNative("observe"),
      pause: (role, id) => replaceFile(join(directories[role], "ESTOP"), undefined, pauseBody(id), verify),
      async stop(role, id, { intent, observed }) {
        if (await runNative("stop", { role, intent: id, board: intent.owners.board, dispatcher: observed.dispatcher, queue: intent.owners.queue }) !== true) throw unavailable();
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
        const destination = role === "worker" ? runtime : undefined;
        await startGateway(directories[role], profiles[role], current[role], id, verify, destination);
        await waitReady(native.read, role, id, destination);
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
    }, native, workerRuntime: runtime?.identity };
    if (request) {
      if (!digest.test(request.id) || !digest.test(request.proof)) throw unavailable();
      await applyDispatcherTransfer({ ...request, scope: workspace.binding }, ports);
      return { status: "complete", ...(runtime && { verifiedWorkerRuntime: true }) };
    }
    const active = journal.entry();
    if (active) {
      if (active.scope !== workspace.binding) throw unavailable();
      return active.phase === "complete" ? { status: "complete", ...(runtime && { verifiedWorkerRuntime: true }) } :
        { status: "pending", id: active.id, proof: active.proof, ...(runtime && { verifiedWorkerRuntime: true }) };
    }
    const reviewed = await reviewDispatcherTransfer(workspace.binding, ports);
    return { status: "review", id: randomBytes(32).toString("hex"), proof: reviewed.proof, ...(runtime && { verifiedWorkerRuntime: true }) };
  };
}

export function managedSharedManagerOwner({ root, boardHome, state, binary, releaseRoot, startGateway }) {
  if (process.platform !== "win32" || !state.sharedCodexHome || !state.installWorker ||
      !state.managerModelReady || !state.workerModelReady || !releaseRoot) return;
  const profiles = { manager: state.managerProfile, worker: workerProfile };
  const ports = { manager: state.manager.port, worker: state.worker.port };
  const directory = sharedCodexProfileDirectory(state, profiles.manager);
  const marker = join(directory, "ESTOP");
  const installation = installationBinding(root, state);
  return intent => {
    async function readNative(expected, operation = "observe", verify = () => {}) {
      const row = readJournal(root, installation);
      if (row?.phase !== "complete") return;
      const runtime = journalRuntime(root, state, row);
      const current = JSON.parse(readFile(join(root, "connection.json")));
      if (installationBinding(root, current) !== installation) return;
      const ownership = await Promise.all(roles.map(role => ownsSharedCodexProfile(current, profiles[role])));
      if (!ownership.every(Boolean)) return;
      const python = await hermesPython(current.sharedCodexHome, [binary]);
      if (!python) return;
      const originals = expected ? { manager: expected } : undefined;
      verify();
      const native = await invokeNative(python, current, boardHome, releaseRoot, {
        operation, home: current.sharedCodexHome, boardHome, profiles, ports, originals, intent, role: "manager",
        board: row.owners.board, dispatcher: "worker", dispatcherIncarnation: expected?.dispatcher,
        ...(runtime && { workerRuntime: runtime }),
      });
      if (operation === "stop-manager") return native === true;
      if (native?.board !== row.owners.board || native.dispatcher !== "worker" ||
          native.manager.binding !== row.owners.manager.binding || native.manager.dispatch !== false ||
          native.worker.binding !== row.owners.worker.binding || native.worker.dispatch !== true ||
          native.worker.state !== "ready" || native.worker.pause !== undefined ||
          (runtime && native.worker.runtime !== runtime.identity) ||
          (native.manager.pause !== undefined && native.manager.pause !== intent)) return;
      return native;
    }
    function sameHandoff(current, expected) {
      return current?.binding === expected.binding && current?.incarnation === expected.incarnation &&
        current?.dispatcher === expected.dispatcher;
    }
    async function read(expected) {
      const native = await readNative(expected);
      if (!native) return;
      const { manager, worker } = native;
      const intentOwner = Boolean(intent && manager.startIntent === intent);
      const state = manager.state === "stopped" ? "parked" :
        manager.pause && !intentOwner ? "parking" : "served";
      return { binding: manager.binding, incarnation: manager.incarnation, dispatcher: worker.incarnation,
        state, idle: manager.idle, intentOwner };
    }

    return {
      read,
      retainDispatcher() {
        const row = readJournal(root, installation);
        if (row?.phase !== "complete") return;
        const runtime = journalRuntime(root, state, row);
        const retained = JSON.stringify(row);
        return () => {
          try {
            const current = readJournal(root, installation);
            return JSON.stringify(current) === retained && journalRuntime(root, state, current)?.identity === runtime?.identity;
          } catch { return false; }
        };
      },
      acceptSuccessor: (previous, current) => current.binding === previous.binding &&
        current.incarnation !== previous.incarnation && current.intentOwner,
      async park(expected, verify) {
        const owner = await read(expected);
        if (!sameHandoff(owner, expected) || !owner.idle ||
            !["served", "parking"].includes(owner.state)) throw unavailable();
        if (owner.state === "served" && !(owner.intentOwner && readFile(marker, true) === pauseBody(intent))) {
          await replaceFile(marker, undefined, pauseBody(intent), verify);
        }
        if (!await readNative(expected, "stop-manager", verify)) throw unavailable();
      },
      async serve(expected, verify) {
        const owner = await read(expected);
        if (!sameHandoff(owner, expected) || owner.state !== "parked") throw unavailable();
        verify();
        await startGateway(directory, state.managerProfile, state.manager, intent, verify);
        const deadline = Date.now() + 25_000;
        do {
          const current = await read(expected);
          verify();
          if (current?.state === "served" && current.intentOwner && current.dispatcher === expected.dispatcher &&
              current.binding === expected.binding && current.incarnation !== expected.incarnation) return;
          await delay(350);
        } while (Date.now() < deadline);
        throw unavailable();
      },
      async finish(expected, verify) {
        const owner = await read(expected);
        if (!sameHandoff(owner, expected) || owner.state !== "served" || !owner.intentOwner) throw unavailable();
        const body = readFile(marker, true);
        if (body === undefined) return;
        if (body !== pauseBody(intent)) throw unavailable();
        verify();
        unlinkSync(marker);
      },
    };
  };
}
