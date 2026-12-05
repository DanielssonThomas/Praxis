import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { HermesKanban } from "@praxis/kanban";
import { managerOwnerBinding, managerOwnerProof, mcpAuthoritySchema } from "@praxis/mcp";
import { readSettings, settingsPath } from "@praxis/settings";
import { parse } from "yaml";
import {
  activeDispatcherWorkerRuntime, approvedDispatcherWorkerRuntime, desktopDispatcherPlacement,
  managedDispatcherTransfer, managedSharedManagerOwner,
} from "./desktop-setup-dispatcher-transfer.mjs";
import { hermesPackageReleaseRoot, hermesPython, resolveHermesExecutable } from "./desktop-setup-hermes.mjs";
import { run } from "./desktop-setup-downloads.mjs";
import { disableManagedAutoDecomposition, installWorkspaceInitSkill, prepareManagerProfile } from "./desktop-setup-manager-profile.mjs";
import { installedPolicyDirectory, policyInstalled } from "./desktop-setup-policy.mjs";
import { hermesEnvironment } from "./hermes-profile-setup.mjs";
import { installedWorkerReporting, profileConnectionReceipt, readLocalFile, workerProfile, writeLocalFile } from "./desktop-setup-profiles.mjs";
import { ownsSharedCodexProfile, sharedCodexProfileDirectory } from "./desktop-setup-shared-codex.mjs";
import { managedManagerActivation } from "./desktop-manager-activation.mjs";

const managerPrincipal = "principal_praxis_manager";
const workerPrincipal = "principal_praxis_worker";
const token = () => randomBytes(32).toString("base64url");
const digest = (credential) => createHash("sha256").update(credential).digest("hex");
const localhost = (port) => `http://127.0.0.1:${port}`;
export const connectionFile = (root) => join(root, "connection.json");
export const managerHome = (root) => join(root, "hermes-manager");
export const workerHome = (root) => join(root, "hermes-worker");
export const managerOrigin = (state) => `${localhost(state.manager.port)}/p/${state.managerProfile}`;
export const mcpEndpoint = (state) => `${localhost(state.mcpPort)}/mcp`;
const managerProfileHome = (root, state) => state.sharedCodexHome
  ? sharedCodexProfileDirectory(state, state.managerProfile) : join(managerHome(root), "profiles", state.managerProfile);

export function managedKanbanEnvironment(root, state, executable, releaseRoot, board = process.env.PRAXIS_KANBAN_BOARD || "default") {
  const home = managerHome(root);
  const runtimeHome = state.sharedCodexHome ?? home;
  const owner = new HermesKanban({ home, runtimeHome, executable, board, releaseRoot });
  return {
    PRAXIS_KANBAN_HERMES_HOME: home,
    PRAXIS_KANBAN_HERMES_BIN: executable,
    PRAXIS_KANBAN_HERMES_RUNTIME_HOME: runtimeHome,
    PRAXIS_KANBAN_BOARD: board,
    PRAXIS_KANBAN_WORKTREE_IDENTITY: owner.worktreeBoard,
    ...(releaseRoot ? { PRAXIS_KANBAN_HERMES_RELEASE_ROOT: releaseRoot } : {}),
  };
}

export async function prepareManagerAccess(root, state, binary = state.binary) {
  const profile = managerProfileHome(root, state);
  await installWorkspaceInitSkill(profile).catch(() => {});
  return prepareManagerProfile(profile, state, async () => {
    if (!binary) return [];
    try {
      const python = await hermesPython(state.sharedCodexHome ?? managerHome(root), [binary]);
      if (!python) return [];
      const metadata = [
        "import json",
        "from hermes_cli.config_defaults import OPTIONAL_ENV_VARS",
        "print(json.dumps([name for name, meta in OPTIONAL_ENV_VARS.items() if meta.get('category') == 'tool']))",
      ].join("\n");
      const { stdout } = await run(python, ["-I", "-c", metadata], {
        env: hermesEnvironment(profile), timeout: 4_000, windowsHide: true, maxBuffer: 32 * 1024,
      });
      const values = JSON.parse(stdout);
      return Array.isArray(values) ? values : [];
    } catch { return []; }
  });
}

export function externalWorkspace() {
  return ["PRAXIS_HERMES_ORIGIN", "PRAXIS_HERMES_API_KEY", "PRAXIS_MCP_CONFIG_FILE", "PRAXIS_OPERATOR_TOKEN_DIGEST"]
    .some((name) => Boolean(process.env[name]));
}

function validCredentials(credential) {
  return credential && /^[A-Za-z0-9_-]{43}$/.test(credential.gateway) && /^[A-Za-z0-9_-]{43}$/.test(credential.mcp)
    && /^[A-Za-z0-9_-]{43}$/.test(credential.defaultGateway) && validPort(credential.port);
}

function validPort(port) { return Number.isInteger(port) && port > 1023 && port < 65536; }

export async function readConnection(root) {
  const content = await readLocalFile(connectionFile(root));
  if (content === undefined) return;
  const state = JSON.parse(content);
  if (state.schemaVersion !== 1 || typeof state.binary !== "string" || !isAbsolute(state.binary) ||
      (state.sharedCodexHome !== undefined && (typeof state.sharedCodexHome !== "string" || !isAbsolute(state.sharedCodexHome))) ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(state.managerProfile) ||
      ["default", workerProfile].includes(state.managerProfile) || state.managerProfile.length > 64 ||
      !/^[A-Za-z0-9_-]{43}$/.test(state.operatorToken) || !validCredentials(state.manager) ||
      !validCredentials(state.worker) || !validPort(state.mcpPort) ||
      new Set([state.mcpPort, state.manager.port, state.worker.port]).size !== 3 ||
      ![state.prepared, state.installWorker, state.managerModelReady, state.workerModelReady, state.portableHermes]
        .every((value) => typeof value === "boolean")) {
    throw new Error("The local connection file is invalid.");
  }
  return state;
}

async function reservePorts() {
  // Keep all three reservations open together so a port cannot appear twice in the plan.
  const servers = Array.from({ length: 3 }, () => createServer());
  try {
    return await Promise.all(servers.map(async (server) => {
      await once(server.listen(0, "127.0.0.1"), "listening");
      return server.address().port;
    }));
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

export async function newConnection(binary, managerProfile, portableHermes) {
  const [mcpPort, managerPort, workerPort] = await reservePorts();
  const credentials = (port) => ({ port, gateway: token(), defaultGateway: token(), mcp: token() });
  return {
    schemaVersion: 1, binary, managerProfile, installWorker: true, portableHermes, prepared: false, mcpPort,
    managerModelReady: false, workerModelReady: false, operatorToken: token(),
    manager: credentials(managerPort), worker: credentials(workerPort),
  };
}

export async function writeAuthority(root, state, addWorker = false) {
  const file = join(root, "authority.json");
  const principals = [[managerPrincipal, state.manager], ...(state.installWorker ? [[workerPrincipal, state.worker]] : [])];
  const grants = principals.map(([principalId, value]) => ({
    principalId, tokenDigest: digest(value.mcp), taskIds: [], sessions: [], actionKinds: [],
  }));
  const authority = mcpAuthoritySchema.parse({ schemaVersion: 1, database: join(root, "operations.sqlite"), grants });
  const existing = await readLocalFile(file);
  if (existing === undefined) {
    await writeFile(file, JSON.stringify(authority) + "\n", { flag: "wx", mode: 0o600 });
    return;
  }
  const prior = mcpAuthoritySchema.parse(JSON.parse(existing));
  const missing = grants.filter(({ principalId, tokenDigest }) =>
    !prior.grants.some((grant) => grant.principalId === principalId && grant.tokenDigest === tokenDigest));
  if (prior.database !== authority.database) throw new Error("The managed authority file does not match these profiles.");
  if (missing.length === 0) return;
  if (!addWorker || missing.length !== 1 || missing[0].principalId !== workerPrincipal ||
      prior.grants.some((grant) => grant.principalId === workerPrincipal || grant.tokenDigest === missing[0].tokenDigest)) {
    throw new Error("The managed authority file does not match these profiles.");
  }
  // A legacy manager-only server reads its grants at startup. Avoid restarting a service with work in progress.
  if (await mcpAvailable(state)) throw new Error("The manager-only authority is currently in use.");
  await writeLocalFile(file, JSON.stringify(mcpAuthoritySchema.parse({ ...prior, grants: [...prior.grants, ...missing] })) + "\n");
}

async function mcpAvailable(state) {
  try {
    const response = await fetch(mcpEndpoint(state), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(700),
      headers: { authorization: "Bearer " + state.manager.mcp, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "praxis-desktop", version: "1" },
      } }),
    });
    if (!response.ok) { await response.body?.cancel(); return false; }
    const value = await response.json();
    return value.result?.serverInfo?.name === "praxis";
  } catch { return false; }
}

export async function managedPolicyReady(root, state) {
  const profiles = [[state.managerProfile, managerHome(root)]];
  if (state.installWorker) profiles.push([workerProfile, workerHome(root)]);
  return (await Promise.all(profiles.map(async ([profile, home]) => {
    const directory = state.sharedCodexHome ? sharedCodexProfileDirectory(state, profile) : join(home, "profiles", profile);
    if (!await policyInstalled(installedPolicyDirectory(directory))) return false;
    try {
      const config = parse(await readLocalFile(join(directory, "config.yaml")), { maxAliasCount: 0, logLevel: "silent" });
      const { enabled, disabled } = config?.plugins ?? {};
      return Array.isArray(enabled) && enabled.includes("axiom") &&
        !(Array.isArray(disabled) && disabled.includes("axiom"));
    } catch {
      return false;
    }
  }))).every(Boolean);
}

function launch(program, args, env) {
  const service = spawn(program, args, { env, detached: true, windowsHide: true, stdio: "ignore" });
  service.once("error", () => {});
  service.unref();
}

async function gatewayAvailable(profile, credential) {
  try {
    const runtime = new HermesRuntime({ origin: `${localhost(credential.port)}/p/${profile}`, apiKey: credential.gateway });
    return (await runtime.capabilities(AbortSignal.timeout(700))).submission.available;
  } catch { return false; }
}

async function waitForGateway(profile, credential) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (await gatewayAvailable(profile, credential)) return true;
    await delay(250);
  }
  return false;
}

async function startGateway(binary, home, profile, credential, multiplex, kanbanHome, activation) {
  if (await gatewayAvailable(profile, credential)) return;
  activation?.verify();
  launch(binary, ["-p", multiplex ? "default" : profile, "gateway", "run"], {
    ...hermesEnvironment(home),
    PRAXIS_MANAGED_HOME: process.env.PRAXIS_MANAGED_HOME,
    API_SERVER_ENABLED: "true", API_SERVER_HOST: "127.0.0.1", API_SERVER_PORT: String(credential.port),
    HERMES_KANBAN_HOME: kanbanHome,
    ...(multiplex ? { API_SERVER_KEY: credential.defaultGateway } : {}),
    ...(activation?.intent && { PRAXIS_DISPATCHER_TRANSFER_INTENT: activation.intent }),
    ...(activation?.releaseRoot && { HERMES_INSTALL_ROOT: activation.releaseRoot }),
    AXIOM_HERMES_NODE: process.execPath,
  });
}

function workerProfileAuthority(binary, releaseRoot, runtimeHome, dispatcherHome, excluded, gatewayHomes, endpoint) {
  const script = fileURLToPath(new URL("./hermes-worker-qualification.py", import.meta.url));
  const profileDirectory = (name) => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 || excluded.includes(name)) throw Error("Invalid worker profile.");
    return join(realpathSync.native(runtimeHome), "profiles", name);
  };
  function identity(name) {
    try {
      const directory = profileDirectory(name);
      if (realpathSync.native(directory) !== directory || !lstatSync(directory).isDirectory()) return;
      const config = (path, optional = false) => {
        try {
          const info = lstatSync(path, { bigint: true });
          if (!info.isFile() || info.size > 256n * 1024n || realpathSync.native(path) !== path) throw Error("Unqualified worker config.");
          return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
        } catch (error) {
          if (optional && error.code === "ENOENT") return null;
          throw error;
        }
      };
      for (const home of gatewayHomes) {
        const path = join(home, "config.yaml");
        config(path);
        const settings = parse(readFileSync(path, "utf8"), { maxAliasCount: 0, logLevel: "silent" });
        if (settings?.kanban?.auto_decompose !== false) return;
      }
      return digest(JSON.stringify([binary, releaseRoot, dispatcherHome, directory,
        config(join(dispatcherHome, "config.yaml"), true), config(join(directory, "config.yaml")),
        config(join(directory, ".env"), true)]));
    } catch { return; }
  }
  return {
    matches(profile) { return identity(profile.name) === profile.identity; },
    reporting(profile) {
      try {
        if (!profile.identity || identity(profile.name) !== profile.identity) return;
        const directory = profileDirectory(profile.name);
        const credential = installedWorkerReporting(directory, realpathSync.native(runtimeHome), [...gatewayHomes, dispatcherHome], endpoint);
        if (identity(profile.name) === profile.identity) return credential;
      } catch { /* Missing, ambiguous and redirected installations cannot publish reporting authority. */ }
    },
    async qualify(name) {
      const before = identity(name);
      if (!before) return;
      try {
        const env = { ...hermesEnvironment(dispatcherHome), ...(releaseRoot ? { HERMES_INSTALL_ROOT: releaseRoot } : {}) };
        const python = await hermesPython(runtimeHome, [binary]);
        if (!python) return;
        const version = await run(binary, ["--version"], { env, timeout: 5_000, windowsHide: true, maxBuffer: 65_536 });
        if (!/\bHermes Agent\s+v?0\.23\.5\b/i.test(version.stdout)) return;
        const operation = run(python, ["-I", script], { env, timeout: 8_000, windowsHide: true, maxBuffer: 65_536 });
        operation.child.stdin.on("error", () => {});
        operation.child.stdin.end(JSON.stringify({ name, profile: profileDirectory(name) }));
        const { stdout } = await operation;
        const result = JSON.parse(stdout);
        if (result && identity(name) === before) return { name, ...result, identity: before };
      } catch { /* An unqualified runtime never participates in prepared delegation. */ }
    },
  };
}

function managedGatewayHomes(root, state) {
  const homes = [state.sharedCodexHome ? managerProfileHome(root, state) : managerHome(root)];
  if (state.installWorker) homes.push(state.sharedCodexHome ? sharedCodexProfileDirectory(state, workerProfile)
    : join(workerHome(root), "profiles", workerProfile));
  return homes;
}

export function managedWorkerAuthority(root, state, binary, releaseRoot) {
  const runtimeHome = state.sharedCodexHome ?? managerHome(root);
  const gatewayHomes = managedGatewayHomes(root, state);
  function authority() {
    try {
      const placement = desktopDispatcherPlacement(root, state);
      if (placement.pending || (placement.dedicated && !gatewayHomes[1])) return;
      return workerProfileAuthority(binary, releaseRoot, runtimeHome, gatewayHomes[placement.dedicated ? 1 : 0],
        ["default", state.managerProfile, workerProfile], gatewayHomes, mcpEndpoint(state));
    } catch { /* A missing or mismatched current dispatcher cannot qualify a Worker. */ }
  }
  return {
    matches: profile => authority()?.matches(profile) ?? false,
    reporting: profile => authority()?.reporting(profile),
    qualify: async name => authority()?.qualify(name),
  };
}

function createManagerActivation({ root, state, binary, releaseRoot, kanban, sharedOwner }) {
  const authority = join(root, "authority.json");
  const operatorDigest = digest(state.operatorToken);
  const ownerBinding = managerOwnerBinding(authority, join(root, "operations.sqlite"), kanban.PRAXIS_KANBAN_WORKTREE_IDENTITY, managerPrincipal);
  return managedManagerActivation({ root, home: managerHome(root), state, origin: managerOrigin(state),
    endpoint: mcpEndpoint(state), principalId: managerPrincipal, sharedOwner, parseAuthority: value => mcpAuthoritySchema.parse(value),
    async detachProof(credential) {
      const challenge = randomBytes(32).toString("hex");
      const response = await fetch(mcpEndpoint(state), { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1_500),
        headers: { authorization: "Bearer " + credential, "x-praxis-owner-challenge": challenge } });
      return response.status === 204 && response.headers.get("x-praxis-owner-proof") === managerOwnerProof(ownerBinding, operatorDigest, challenge);
    },
    async invoke(script, input) {
      const python = releaseRoot && await hermesPython(managerHome(root), [binary]);
      if (!python) return;
      const operation = run(python, ["-I", "-B", script], { env: {
        ...hermesEnvironment(managerHome(root)), HERMES_INSTALL_ROOT: releaseRoot,
      }, timeout: 15_000, windowsHide: true, maxBuffer: 8_192 });
      operation.child.stdin.on("error", () => {});
      operation.child.stdin.end(JSON.stringify(input));
      return JSON.parse((await operation).stdout);
    },
  });
}

function reviewedDispatcherRuntime(dispatcher) {
  try {
    const runtime = approvedDispatcherWorkerRuntime(dispatcher.root, dispatcher.state);
    return runtime && { executable: runtime.binary, releaseRoot: runtime.source,
      current: () => activeDispatcherWorkerRuntime(dispatcher, runtime) };
  } catch {
    return null;
  }
}

export async function sharedWorkerReviewOwner(root, state, executable, boardIdentity, operatorDigest) {
  if (!state.sharedCodexHome || digest(state.operatorToken) !== operatorDigest) return;
  const binary = await resolveHermesExecutable(state.binary);
  if (binary !== executable) return;
  const releaseRoot = await hermesPackageReleaseRoot(state.binary, binary);
  const kanban = managedKanbanEnvironment(root, state, binary, releaseRoot);
  if (kanban.PRAXIS_KANBAN_WORKTREE_IDENTITY !== boardIdentity) return;
  const dispatcher = { root, boardHome: managerHome(root), state, binary, releaseRoot };
  const sharedOwner = managedSharedManagerOwner(dispatcher);
  if (!sharedOwner) return;
  const activation = createManagerActivation({ root, state, binary, releaseRoot, kanban, sharedOwner });
  return { prove: activation.publishedSharedSuccessor, runtime: () => reviewedDispatcherRuntime(dispatcher) };
}

export async function restoreDesktopConnection(root, mirrorChanges) {
  if (externalWorkspace() || await readLocalFile(profileConnectionReceipt(root))) return;
  const state = await readConnection(root);
  if (!state?.prepared || !state.managerModelReady) return;
  const { policy } = await readSettings(settingsPath());
  if (policy.axiomEnabled && !await managedPolicyReady(root, state)) return;
  const sharedCodex = state.sharedCodexHome !== undefined;
  if (sharedCodex && (!await ownsSharedCodexProfile(state, state.managerProfile) ||
      !await ownsSharedCodexProfile(state, workerProfile))) return;
  // Hermes PM can publish a new environment between Praxis launches. Keep the persisted launcher stable.
  const binary = await resolveHermesExecutable(state.binary);
  const releaseRoot = await hermesPackageReleaseRoot(state.binary, binary);
  const startSharedGateway = (home, profile, credential, intent, verify, runtime) =>
    startGateway(runtime?.binary ?? binary, home, profile, credential, false, managerHome(root),
      { intent, verify, releaseRoot: runtime?.source ?? releaseRoot });
  const dispatcher = { root, boardHome: managerHome(root), state, binary, releaseRoot, startGateway: startSharedGateway };
  const transfer = managedDispatcherTransfer(dispatcher);
  const sharedOwner = managedSharedManagerOwner(dispatcher);
  const dispatcherPlacement = desktopDispatcherPlacement(root, state);
  const kanban = managedKanbanEnvironment(root, state, binary, releaseRoot ?? process.env.PRAXIS_KANBAN_HERMES_RELEASE_ROOT);
  const authority = join(root, "authority.json");
  const operatorDigest = digest(state.operatorToken);
  const activation = createManagerActivation({ root, state, binary, releaseRoot, kanban, sharedOwner });
  const activating = activation?.pending();
  // Apply defaults to the managed profile without interrupting its running gateway.
  if (!activating && !dispatcherPlacement.pending) await prepareManagerAccess(root, state, binary).catch(() => {});
  const guarded = dispatcherPlacement.pending || await Promise.all(managedGatewayHomes(root, state).map(disableManagedAutoDecomposition)).then(() => true, () => false);
  const access = {
    PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_HERMES_ORIGIN: managerOrigin(state),
    PRAXIS_HERMES_API_KEY: state.manager.gateway,
    PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: managerPrincipal,
  };
  // These detached services can serve ongoing Hermes work after the window closes.
  void (async () => {
    if (!await mcpAvailable(state)) {
      const cli = fileURLToPath(new URL("../app/dist/managed-mcp.js", import.meta.url));
      launch(process.execPath, guarded ? [cli, "--qualify-workers"] : [cli], {
        ...hermesEnvironment(managerHome(root)), ...access, ...kanban, PRAXIS_MANAGED_HOME: root,
        PRAXIS_MCP_PORT: String(state.mcpPort), PRAXIS_MANAGED_REPORTING: '1',
        ...(activation && { PRAXIS_MANAGED_ACTIVATION_KEY: operatorDigest }),
      });
    }
    if (activating || desktopDispatcherPlacement(root, state).pending) return;
    const home = (profile, dedicated) => sharedCodex ? sharedCodexProfileDirectory(state, profile) : dedicated;
    const kanbanHome = managerHome(root);
    const startup = { releaseRoot, verify() {
      if (desktopDispatcherPlacement(root, state).pending) throw new Error("A reviewed dispatcher transfer is still pending.");
    } };
    await startGateway(binary, home(state.managerProfile, managerHome(root)), state.managerProfile, state.manager, !sharedCodex, kanbanHome, startup);
    if (state.installWorker && state.workerModelReady) {
      // Hermes checks sibling gateways during startup. Let the Manager publish its profile before starting the Worker.
      if (sharedCodex && !await waitForGateway(state.managerProfile, state.manager)) return;
      const runtime = approvedDispatcherWorkerRuntime(root, state);
      if (runtime === null) return;
      await startGateway(runtime?.binary ?? binary, home(workerProfile, workerHome(root)), workerProfile, state.worker, false, kanbanHome, {
        releaseRoot: runtime?.source ?? releaseRoot,
        verify() {
          startup.verify();
          if (approvedDispatcherWorkerRuntime(root, state)?.identity !== runtime?.identity) {
            throw new Error("The approved dispatcher worker runtime changed.");
          }
        },
      });
    }
  })().catch(() => {});
  Object.assign(process.env, access, kanban, {
    PRAXIS_OPERATOR_TOKEN_DIGEST: operatorDigest,
    PRAXIS_KANBAN_HERMES_RECOVERY_ROOT: root,
  });
  const profileHome = managerProfileHome(root, state);
  const runtimeHome = state.sharedCodexHome ?? managerHome(root);
  const { readHeldJiraAdmission, startJiraMirror } = await import("./desktop-jira-mirror.mjs");
  startJiraMirror(root, mirrorChanges);
  async function managedSkills(request) {
    const python = await hermesPython(runtimeHome, [binary]);
    if (!python) throw new Error("The Hermes skills runtime is unavailable.");
    const script = fileURLToPath(new URL("./hermes-manager-skills.py", import.meta.url));
    const operation = run(python, ["-X", "utf8", "-I", script], {
      env: { ...hermesEnvironment(profileHome), HERMES_PLATFORM: "api_server" },
      ...(request?.name === "praxis-workspace-init" ? { cwd: profileHome } : {}),
      timeout: request ? 15_000 : 6_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    // Send arguments over stdin so chat text never appears in the process command line.
    operation.child.stdin.on("error", () => {});
    operation.child.stdin.end(JSON.stringify(request));
    const { stdout } = await operation;
    return JSON.parse(stdout);
  }

  return {
    enrollWorkspace: state.enrollWorkspace === true,
    workspaceManager: { principalId: managerPrincipal, board: { home: kanban.PRAXIS_KANBAN_HERMES_HOME,
      slug: kanban.PRAXIS_KANBAN_BOARD, identity: kanban.PRAXIS_KANBAN_WORKTREE_IDENTITY } },
    activation,
    ready: async () => {
      if (activation?.pending()) return false;
      const current = activation ? await readConnection(root) : state;
      return current ? mcpAvailable(current) : false;
    },
    async jiraAdmission(binding, expected) {
      const result = await readHeldJiraAdmission(root, binding, expected);
      return result.eligibleForApproval ? { receipt: result.receipt } : { refusal: result.message };
    },
    dispatcherTransfer: transfer,
    reviewedWorkerRuntime: () => reviewedDispatcherRuntime(dispatcher),
    workers: guarded ? managedWorkerAuthority(root, state, binary, releaseRoot) : undefined,
    async readManagerContext(sessionId) {
      const python = await hermesPython(runtimeHome, [binary]);
      if (!python) return;
      const script = fileURLToPath(new URL("./hermes-manager-context.py", import.meta.url));
      const { stdout } = await run(python, ["-I", script, sessionId], {
        env: hermesEnvironment(profileHome), timeout: 3_000, windowsHide: true, maxBuffer: 4_096,
      });
      return JSON.parse(stdout);
    },
    readManagerSkills: () => managedSkills(null),
    async renderManagerSkill(name, instruction, sessionId) {
      const result = await managedSkills({ name, instruction, sessionId });
      if (typeof result === "string" && result.length) return result;
      if (result === null) return null;
      throw new Error("Hermes returned an invalid skill turn.");
    },
  };
}
