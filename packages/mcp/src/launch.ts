import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { principalIdSchema } from "@praxis/contracts";
import { readSettings, settingsPath } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";
import { createPraxisMcpServer, managerOwnerBinding, mcpAuthoritySchema } from "./index.js";
import { MemoryError, ProjectMemory } from "./memory.js";
import { loadSkillValidator } from "./skills-axiom.js";
import { CuratedSkills } from "./skills.js";

type Startup = {
  authorityFile: string;
  config: ReturnType<typeof mcpAuthoritySchema.parse>;
  memory?: ProjectMemory;
};
type Options = Parameters<typeof createPraxisMcpServer>[0];
type ConfigureManagedTools = (source: {
  store: OperationalStore; database: string; authorityFile: string; board: NonNullable<Options["workspaceBoard"]>;
  managedOwner: boolean;
}) => Promise<(Pick<Options, "readDailyPlan" | "requestPreparedWorkerReview" | "requestWorkspaceStorageReview">
  & { close?: () => void }) | undefined>;

function managedNativeKey(path: string, origin: string, operatorDigest: string): string {
  const info = lstatSync(path);
  if (!info.isFile() || info.size > 1_048_576 || realpathSync.native(path) !== path) throw new Error("Unqualified managed connection.");
  const state = JSON.parse(readFileSync(path, "utf8"));
  if (state.schemaVersion !== 1 || state.prepared !== true || state.sharedCodexHome !== undefined ||
      typeof state.operatorToken !== "string" || createHash("sha256").update(state.operatorToken).digest("hex") !== operatorDigest ||
      origin !== `http://127.0.0.1:${state.manager?.port}/p/${state.managerProfile}` ||
      !/^[A-Za-z0-9_-]{43}$/.test(state.manager?.gateway)) throw new Error("Unqualified managed connection.");
  return state.manager.gateway;
}

async function manageMemory(args: string[], memory: ProjectMemory | undefined): Promise<void> {
  const [resource, operation, value] = args;
  try {
    if (resource !== "memory" || args.length !== 3 || !value || !["export", "prune"].includes(operation)) {
      throw new MemoryError("unavailable", "Use memory export <new-directory> or memory prune <YYYY-MM-DD>.");
    }
    if (!memory) throw new MemoryError("disabled", "Opt in by configuring a memory directory in the MCP authority file.");
    console.log(JSON.stringify(await (operation === "export" ? memory.export(value) : memory.prune(value))));
  } catch (error) {
    console.error(error instanceof MemoryError ? error.message : "The memory operation is unavailable. Check the path or cutoff date.");
    process.exitCode = 1;
  }
}

async function serve({ authorityFile, config, memory }: Startup, configureManagedTools?: ConfigureManagedTools): Promise<void> {
  const port = Number(process.env.PRAXIS_MCP_PORT ?? 3211);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Set PRAXIS_MCP_PORT to an integer from 0 to 65535.");
  const origin = process.env.PRAXIS_HERMES_ORIGIN;
  const apiKey = process.env.PRAXIS_HERMES_API_KEY;
  if (Boolean(origin) !== Boolean(apiKey)) throw new Error("Set both PRAXIS_HERMES_ORIGIN and PRAXIS_HERMES_API_KEY to enable native inspection.");

  const validate = config.skills && await loadSkillValidator(process.env.PRAXIS_AXIOM_ROOT ?? "");
  const database = resolve(config.database);
  const store = new OperationalStore(database);
  const loadGrants = () => {
    const current = mcpAuthoritySchema.parse(JSON.parse(readFileSync(authorityFile, "utf8")));
    if (resolve(current.database) !== database ||
        JSON.stringify([current.memory, current.skills]) !== JSON.stringify([config.memory, config.skills])) {
      throw new Error("The MCP authority target changed. Restart the service with the new configuration.");
    }
    return current.grants;
  };
  const skills = config.skills && validate && {
    service: new CuratedSkills({ directory: resolve(dirname(authorityFile), config.skills.directory), validate }),
    curatorPrincipalId: config.skills.curatorPrincipalId,
  };
  const path = settingsPath();
  const managedReporting = process.env.PRAXIS_MANAGED_REPORTING === '1';
  const root = process.env.PRAXIS_MANAGED_HOME;
  const home = process.env.PRAXIS_KANBAN_HERMES_HOME;
  const slug = process.env.PRAXIS_KANBAN_BOARD;
  const identity = process.env.PRAXIS_KANBAN_WORKTREE_IDENTITY;
  const managedBoard = managedReporting && root && home === resolve(root, 'hermes-manager') && slug
    ? { home, slug } : undefined;
  const workspaceManager = managedBoard
    ? principalIdSchema.safeParse(process.env.PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID).data : undefined;
  const workspaceBoard = managedBoard && identity && /^[0-9a-f]{64}$/.test(identity) ? { ...managedBoard, identity } : undefined;
  const activationSecret = process.env.PRAXIS_MANAGED_ACTIVATION_KEY;
  const managerConnection = root && origin && workspaceManager && workspaceBoard && activationSecret &&
    /^[a-f0-9]{64}$/.test(activationSecret) && database === resolve(root, "operations.sqlite") &&
    resolve(authorityFile) === resolve(root, "authority.json") ? resolve(root, "connection.json") : undefined;
  const ownerHandoff = managerConnection && workspaceManager && workspaceBoard && activationSecret ? {
    binding: managerOwnerBinding(resolve(authorityFile), database, workspaceBoard.identity, workspaceManager), secret: activationSecret,
  } : undefined;
  const runtime = origin && apiKey ? new HermesRuntime({ origin, apiKey: managerConnection && activationSecret
    ? () => managedNativeKey(managerConnection, origin, activationSecret) : apiKey }) : undefined;
  const managedTools = workspaceManager && workspaceBoard && configureManagedTools
    ? await configureManagedTools({ store, database, authorityFile: resolve(authorityFile), board: workspaceBoard,
      managedOwner: ownerHandoff !== undefined }).catch(() => undefined)
    : undefined;
  const server = createPraxisMcpServer({
    store, grants: config.grants, loadGrants, ownerHandoff, runtime, skills, managedReporting, managedBoard, workspaceManager, workspaceBoard,
    memory: { service: memory, enabled: async () => (await readSettings(path)).memory.enabled },
    settingsPath: path, readDailyPlan: managedTools?.readDailyPlan, requestPreparedWorkerReview: managedTools?.requestPreparedWorkerReview,
    requestWorkspaceStorageReview: managedTools?.requestWorkspaceStorageReview,
  });
  server.once("close", () => {
    managedTools?.close?.();
    skills?.service.close();
    store.close();
  });
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address !== null && typeof address !== "string") {
      console.log(`Praxis MCP at http://127.0.0.1:${address.port}/mcp`);
    }
  });
}

export async function runPraxisMcp(args: string[], configureManagedTools?: ConfigureManagedTools) {
  const authorityFile = process.env.PRAXIS_MCP_CONFIG_FILE;
  if (!authorityFile) throw new Error("Set PRAXIS_MCP_CONFIG_FILE to the user-owned MCP authority file.");
  const config = mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile, "utf8")));
  const memory = config.memory && new ProjectMemory(resolve(dirname(authorityFile), config.memory.directory));
  if (args.length === 0) await serve({ authorityFile, config, memory }, configureManagedTools);
  else await manageMemory(args, memory);
}
