import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const phases = new Set(["planned", "parked", "staged", "verified", "complete"]);
const ownerStates = new Set(["served", "parked", "parking", "serving"]);
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const safeDigest = /^[a-f0-9]{64}$/;
const digest = text => createHash("sha256").update(text).digest("hex");

const unavailable = () => new Error("The exact Manager activation could not be verified.");
const conflicting = () => new Error("A different Manager activation is already recorded.");

function sameRequest(left, right) {
  return left.key === right.key && left.generation === right.generation && left.scope === right.scope;
}

function ownerProof(owner) {
  return { binding: owner.binding, incarnation: owner.incarnation,
    ...(owner.dispatcher !== undefined && { dispatcher: owner.dispatcher }) };
}

function sameOwner(current, expected) {
  return current.binding === expected.binding && current.incarnation === expected.incarnation &&
    (expected.dispatcher === undefined || current.dispatcher === expected.dispatcher);
}

export function activateManagedManager(request, { journal, owner, credentials, verifyScope }) {
  return journal.withWriter(async () => {
    verifyScope();
    let transition = await journal.read();
    if (transition && !phases.has(transition.phase)) throw unavailable();
    if (transition && !sameRequest(transition.request, request)) {
      if (transition.request.key === request.key || transition.phase !== "complete") throw conflicting();
      transition = undefined;
    }
    const advance = async phase => {
      verifyScope();
      transition = { ...transition, phase };
      await journal.write(transition);
    };
    const observe = async (expected, allowSuccessor = false) => {
      const current = await owner.read(expected);
      verifyScope();
      if (!current || !ownerStates.has(current.state)) throw unavailable();
      if (expected && !sameOwner(current, expected) && (!allowSuccessor || current.state !== "served" ||
          current.dispatcher !== expected.dispatcher || owner.acceptSuccessor?.(expected, current) !== true)) throw unavailable();
      return current;
    };
    const requireOwner = async (state, proof = transition.owner) => {
      const live = await observe(proof);
      if (live.state !== state) throw unavailable();
    };
    if (!transition) {
      const observed = await observe();
      if (observed.state !== "served" || !observed.idle) throw unavailable();
      const credential = await credentials.prepare();
      transition = { request, owner: ownerProof(observed), credential };
      await advance("planned");
    }
    if (transition.phase === "planned") {
      const live = await observe(transition.owner);
      if (live.state === "served" || live.state === "parking") {
        if (!live.idle) throw unavailable();
        await owner.park(transition.owner, verifyScope);
      }
      await requireOwner("parked");
      await advance("parked");
    }
    if (transition.phase === "parked") {
      await requireOwner("parked");
      await credentials.stage(transition.credential, verifyScope);
      await requireOwner("parked");
      await advance("staged");
    }
    if (transition.phase === "staged") {
      let live = await observe(transition.owner, true);
      if (live.state === "parked" || live.state === "serving") {
        await owner.serve(transition.owner, verifyScope);
        live = await observe(transition.owner, true);
      }
      if (live.state !== "served" || !await credentials.verified(transition.credential)) throw unavailable();
      const successor = ownerProof(live);
      verifyScope();
      await owner.finish(successor, verifyScope);
      transition = { ...transition, successor };
      await advance("verified");
    }
    if (transition.phase === "verified") {
      if (!await credentials.verified(transition.credential)) throw unavailable();
      await requireOwner("served", transition.successor ?? transition.owner);
      await credentials.publish(transition.credential, verifyScope);
      await advance("complete");
    }
    const active = await observe();
    if (active.binding !== transition.owner.binding || active.state !== "served" || !await credentials.published()) throw unavailable();
    verifyScope();
    return { binding: transition.owner.binding, generation: request.generation };
  });
}

function readOwned(path, missing = false) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 1_048_576 || realpathSync.native(path) !== path) throw unavailable();
    return readFileSync(path, "utf8");
  } catch (error) {
    if (!missing || error.code !== "ENOENT") throw error;
  }
}

async function replaceOwned(path, before, after, verify) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, after, { mode: 0o600, flag: "wx", flush: true });
    if (readOwned(path, before === undefined) !== before) throw conflicting();
    verify?.();
    renameSync(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function credentialPair(value) {
  return value && tokenPattern.test(value.gateway) && tokenPattern.test(value.mcp);
}

function sameCredentials(left, right) {
  return left.gateway === right.gateway && left.mcp === right.mcp;
}

function journalFor(root, catalog = false) {
  const path = join(root, catalog ? "manager-catalog.json" : "manager-activation.json");
  const lockPath = join(root, "setup-lock.sqlite");
  const snapshot = () => {
    const contents = readOwned(path, true);
    if (!contents) return { contents, row: undefined };
    const row = JSON.parse(contents);
    if (row?.schemaVersion !== 1 || !phases.has(row.phase) || !row.request?.key ||
        !safeDigest.test(row.request.generation) || !safeDigest.test(row.request.scope) ||
        (row.owner?.dispatcher !== undefined && !safeDigest.test(row.owner.dispatcher)) ||
        (row.successor && (!safeDigest.test(row.successor.binding) || !safeDigest.test(row.successor.incarnation) ||
          row.successor.dispatcher !== row.owner?.dispatcher)) ||
        !safeDigest.test(row.owner?.binding) || !safeDigest.test(row.owner?.incarnation) ||
        (row.phase !== "complete" && (catalog ? typeof row.credential?.carry !== "boolean" :
          !(credentialPair(row.credential?.previous) && credentialPair(row.credential?.next))))) throw unavailable();
    return { contents, row };
  };
  return {
    read: () => snapshot().row,
    write(transition) {
      const { contents } = snapshot();
      const row = { ...transition, schemaVersion: 1 };
      if (row.phase === "complete") delete row.credential;
      return replaceOwned(path, contents, JSON.stringify(row) + "\n");
    },
    async withWriter(work) {
      if (realpathSync.native(root) !== root) throw unavailable();
      try {
        if (!lstatSync(lockPath).isFile() || realpathSync.native(lockPath) !== lockPath) throw unavailable();
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      const lock = new DatabaseSync(lockPath, { timeout: 0 });
      try {
        lock.exec("BEGIN IMMEDIATE");
        if (readOwned(join(root, ".setup.lock"), true) !== undefined) throw conflicting();
        return await work();
      } finally { lock.close(); }
    },
  };
}

function ownedConnection(path, expected) {
  const contents = readOwned(path);
  const state = JSON.parse(contents);
  if (state.schemaVersion !== 1 || state.prepared !== true || state.sharedCodexHome !== expected.sharedCodexHome ||
      state.binary !== expected.binary || state.managerProfile !== expected.managerProfile ||
      state.manager?.port !== expected.manager.port || state.mcpPort !== expected.mcpPort ||
      !credentialPair(state.manager)) throw unavailable();
  return { contents, state };
}

async function nativeStatus(origin, key) {
  const reply = await fetch(origin + "/v1/capabilities", { redirect: "error", signal: AbortSignal.timeout(1_500),
    headers: { authorization: "Bearer " + key } });
  await reply.body?.cancel();
  return reply.status;
}

async function detachedStatus(endpoint, key) {
  const reply = await fetch(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(1_500),
    headers: { authorization: "Bearer " + key, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "praxis-desktop", version: "1" },
    } }),
  });
  if (!reply.ok) {
    await reply.body?.cancel();
    return reply.status;
  }
  return (await reply.json()).result?.serverInfo?.name === "praxis" ? reply.status : undefined;
}

export function managedManagerActivation({ root, home, state, origin, endpoint, principalId, parseAuthority, detachProof, invoke, sharedOwner }) {
  if (state.sharedCodexHome !== undefined && !sharedOwner) return undefined;
  const connection = join(root, "connection.json");
  const authorityFile = join(root, "authority.json");
  const profileFile = join(state.sharedCodexHome ?? home, "profiles", state.managerProfile, ".env");
  const script = fileURLToPath(new URL("../hermes/manager-owner.py", import.meta.url));
  const journal = journalFor(root);
  const catalogInFlight = () => {
    if (!sharedOwner) return false;
    try {
      const row = journalFor(root, true).read();
      return !!row && row.phase !== "complete";
    } catch { return true; }
  };
  const readConnection = () => ownedConnection(connection, state);
  const binding = state.managerResetBinding ?? digest(origin + "\0" + state.manager.gateway);
  if (!safeDigest.test(binding)) throw unavailable();
  const checkProfile = (text, previous, next = previous) => {
    const values = parseEnv(text);
    const names = { API_SERVER_KEY: "gateway", PRAXIS_MCP_TOKEN: "mcp" };
    for (const [name, field] of Object.entries(names)) {
      const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`, "gm");
      if ([...text.matchAll(line)].length !== 1 || (values[name] !== previous[field] && values[name] !== next[field])) throw unavailable();
    }
  };
  const readAuthority = (previous, next = previous) => {
    const contents = readOwned(authorityFile);
    const config = parseAuthority(JSON.parse(contents));
    const manager = config.grants.find(grant => grant.principalId === principalId);
    if (config.database !== join(root, "operations.sqlite") || !manager ||
        (manager.tokenDigest !== digest(previous.mcp) && manager.tokenDigest !== digest(next.mcp))) throw unavailable();
    return { contents, config };
  };
  const native = async (operation, owner, intent) => {
    const result = await invoke(script, { profile: state.managerProfile, home, operation, owner, intent });
    if (!safeDigest.test(result?.binding) || !safeDigest.test(result?.incarnation)) return;
    return result;
  };
  const lifecycle = async (operation, proof, state, intent) => {
    const observed = await native(operation, proof, intent);
    if (observed?.state !== state || observed.binding !== proof.binding || observed.incarnation !== proof.incarnation) throw unavailable();
  };
  const credentials = {
    async prepare() {
      const { manager } = readConnection().state;
      const previous = { gateway: manager.gateway, mcp: manager.mcp };
      checkProfile(readOwned(profileFile), previous);
      readAuthority(previous);
      if (!await credentials.published()) throw unavailable();
      return { previous, next: { gateway: randomBytes(32).toString("base64url"), mcp: randomBytes(32).toString("base64url") } };
    },
    async stage({ previous, next }, verify) {
      if (!sameCredentials(readConnection().state.manager, previous)) throw conflicting();
      const before = readOwned(profileFile);
      checkProfile(before, previous, next);
      readAuthority(previous, next);
      const after = before.replace(/^\s*(?:export\s+)?API_SERVER_KEY\s*=.*$/m, `API_SERVER_KEY=${next.gateway}`)
        .replace(/^\s*(?:export\s+)?PRAXIS_MCP_TOKEN\s*=.*$/m, `PRAXIS_MCP_TOKEN=${next.mcp}`);
      if (before !== after) await replaceOwned(profileFile, before, after, verify);
      const { config, contents } = readAuthority(previous, next);
      const grants = config.grants.map(grant => grant.principalId === principalId ? { ...grant, tokenDigest: digest(next.mcp) } : grant);
      const updated = JSON.stringify(parseAuthority({ ...config, grants })) + "\n";
      if (updated !== contents) await replaceOwned(authorityFile, contents, updated, verify);
    },
    async verified({ previous, next }) {
      checkProfile(readOwned(profileFile), next);
      readAuthority(next);
      const statuses = await Promise.all([nativeStatus(origin, previous.gateway), nativeStatus(origin, next.gateway),
        detachedStatus(endpoint, previous.mcp), detachedStatus(endpoint, next.mcp)]);
      return statuses.every((status, index) => status === [401, 200, 401, 200][index]);
    },
    async publish({ previous, next }, verify) {
      const { contents, state: current } = readConnection();
      if (sameCredentials(current.manager, next)) return;
      if (!sameCredentials(current.manager, previous)) throw conflicting();
      const connection = { ...current, managerResetBinding: binding, manager: { ...current.manager, ...next } };
      await replaceOwned(join(root, "connection.json"), contents, JSON.stringify(connection) + "\n", verify);
    },
    async published() {
      const { manager } = readConnection().state;
      return await nativeStatus(origin, manager.gateway) === 200 && await detachProof(manager.mcp) &&
        await detachedStatus(endpoint, manager.mcp) === 200;
    },
  };
  return {
    binding,
    apiKey: () => readConnection().state.manager.gateway,
    pending: () => { const row = journal.read(); return row && row.phase !== "complete"; },
    // Hermes discovers the MCP schemas at gateway start. Keep a separate, credential-free
    // restart receipt so recovery never performs a Manager reset or replays a user turn.
    catalogInFlight,
    catalogPending(build) {
      const row = journalFor(root, true).read();
      return !row || row.phase !== "complete" || row.request.generation !== build;
    },
    async refreshCatalog(build, current) {
      if (!sharedOwner || !safeDigest.test(build)) throw unavailable();
      const catalog = journalFor(root, true);
      const connection = readConnection();
      let activation = journal.read();
      if (activation && activation.phase !== "complete") throw unavailable();
      const request = { key: "catalog-" + build, generation: build,
        scope: digest(JSON.stringify([connection.contents, activation?.request])) };
      const previous = activation?.request;
      const intent = previous ? digest(JSON.stringify([previous.key, previous.generation, previous.scope]))
        : digest(JSON.stringify([request.key, request.generation, request.scope]));
      const owner = sharedOwner(intent);
      const retained = owner.retainDispatcher();
      const profile = readOwned(profileFile);
      const authority = readAuthority(connection.state.manager).contents;
      checkProfile(profile, connection.state.manager);
      const verifyScope = () => {
        if (!retained?.() || readConnection().contents !== connection.contents || readOwned(profileFile) !== profile ||
            readOwned(authorityFile) !== authority || JSON.stringify(journal.read()) !== JSON.stringify(activation)) throw unavailable();
      };
      const verifyService = async () => {
        verifyScope();
        if (!await current()) throw unavailable();
        verifyScope();
      };
      const published = async () => {
        await verifyService();
        return credentials.published();
      };
      return activateManagedManager(request, { journal: catalog, verifyScope,
        owner: { ...owner,
          async park(expected, verify) {
            if (!await published()) throw unavailable();
            await owner.park(expected, verify);
          },
          async serve(expected, verify) {
            await verifyService();
            await owner.serve(expected, verify);
          },
        },
        credentials: {
          async prepare() {
            if (!await published()) throw unavailable();
            const live = await owner.read();
            if (live?.state !== "served" || !live.idle) throw unavailable();
            const carry = Boolean(activation?.successor?.dispatcher && live.intentOwner && sameOwner(live, activation.successor));
            return { carry };
          },
          async stage() { await verifyService(); },
          verified: published, published,
          async publish({ carry }, verify) {
            if (!carry) return;
            // Keep an existing approval bound to this exact verified successor. An unrelated
            // Manager or a replaced dispatcher can never acquire review authority here.
            const row = catalog.read();
            const live = await owner.read(row?.successor);
            if (row?.phase !== "verified" || !row.successor || !activation?.successor?.dispatcher ||
                !sameRequest(row.request, request) || live?.state !== "served" || !live.intentOwner ||
                !sameOwner(live, row.successor) || row.owner.dispatcher !== row.successor.dispatcher ||
                row.owner.binding !== row.successor.binding || row.owner.incarnation === row.successor.incarnation) throw unavailable();
            if (sameOwner(activation.successor, row.successor)) return;
            if (!sameOwner(activation.successor, row.owner)) throw unavailable();
            verify();
            const updated = { ...activation, successor: row.successor };
            await journal.write(updated);
            activation = updated;
          },
        },
      });
    },
    async eligible() {
      if (catalogInFlight()) return false;
      const owner = sharedOwner ? await sharedOwner().read() : await native("observe");
      return owner?.state === "served" && owner.idle && await credentials.published();
    },
    async publishedSharedSuccessor(tokenDigest) {
      if (!sharedOwner || !safeDigest.test(tokenDigest)) return;
      try {
        const record = journal.read();
        const connection = readConnection();
        if (record?.phase !== "complete" || !record.successor?.dispatcher ||
            record.successor.binding !== record.owner.binding ||
            record.successor.incarnation === record.owner.incarnation ||
            connection.state.managerResetBinding !== binding || digest(connection.state.manager.mcp) !== tokenDigest) return;
        const intent = digest(JSON.stringify([record.request.key, record.request.generation, record.request.scope]));
        const owner = sharedOwner(intent);
        const dispatcherCurrent = owner.retainDispatcher();
        if (!dispatcherCurrent) return;
        const [live, published] = await Promise.all([owner.read(record.successor), credentials.published()]);
        // The exact native process carries the intent from its reviewed start.
        if (!published || live?.state !== "served" || !live.intentOwner || !sameOwner(live, record.successor)) return;
        const retained = JSON.stringify(record);
        const current = () => {
          try {
            return dispatcherCurrent() && readConnection().contents === connection.contents &&
              JSON.stringify(journal.read()) === retained;
          } catch { return false; }
        };
        if (current()) return current;
      } catch { /* Missing or changed managed owner cannot authorize a worker review. */ }
    },
    activate(request, verifyScope) {
      if (catalogInFlight()) throw conflicting();
      const intent = digest(JSON.stringify([request.key, request.generation, request.scope]));
      const owner = sharedOwner ? sharedOwner(intent) : { read: () => native("observe", undefined, intent), park: proof => lifecycle("park", proof, "parked", intent),
        serve: proof => lifecycle("serve", proof, "served", intent), finish: proof => lifecycle("finish", proof, "served", intent) };
      return activateManagedManager(request, { journal, owner, credentials, verifyScope });
    },
  };
}
