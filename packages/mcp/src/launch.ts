import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { HermesRuntime } from "@praxis/hermes-runtime";
import { principalIdSchema } from "@praxis/contracts";
import { readSettings, settingsPath } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";
import { createPraxisMcpServer, managerOwnerBinding, mcpAuthoritySchema } from "./index.js";
import { managedNativeKey } from "./managed-native-key.js";
import { MemoryError, ProjectMemory } from "./memory.js";
import { loadSkillValidator } from "./skills-axiom.js";
import { CuratedSkills } from "./skills.js";

type Startup = {
  authorityFile: string;
  config: ReturnType<typeof mcpAuthoritySchema.parse>;
  memory?: ProjectMemory;
};
type Options = Parameters<typeof createPraxisMcpServer>[0];
type ManagedTools = Pick<Options, "readDailyPlan" | "readInstallationReports" | "requestPreparedWorkerReview" | "requestWorkspaceStorageReview" | "managedQuestions">
  & { close?: () => void };
type ConfigureManagedTools = (source: {
  store: OperationalStore; database: string; authorityFile: string; board: NonNullable<Options["workspaceBoard"]>;
  managedOwner: boolean;
}) => Promise<ManagedTools | Options["readDailyPlan"]>;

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

async function serve({ authorityFile, config, memory }: Startup, configureManagedTools?: ConfigureManagedTools,
  packagedBuild?: string): Promise<void> {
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
  const boundConnection = root && origin && workspaceManager && workspaceBoard && database === resolve(root, "operations.sqlite") &&
    resolve(authorityFile) === resolve(root, "authority.json") ? resolve(root, "connection.json") : undefined;
  const binding = boundConnection && workspaceManager && workspaceBoard
    ? managerOwnerBinding(resolve(authorityFile), database, workspaceBoard.identity, workspaceManager) : undefined;
  const ownerHandoff = binding && activationSecret && /^[a-f0-9]{64}$/.test(activationSecret)
    ? { binding, secret: activationSecret } : undefined;
  const managerConnection = ownerHandoff ? boundConnection : undefined;
  const buildKey = process.env.PRAXIS_MANAGED_MCP_KEY;
  const managedBuild = binding && packagedBuild && /^[a-f0-9]{64}$/.test(packagedBuild) && buildKey && /^[a-f0-9]{64}$/.test(buildKey)
    ? { binding, secret: buildKey, build: packagedBuild, instance: randomBytes(32).toString("hex") } : undefined;
  const runtime = origin && apiKey ? new HermesRuntime({ origin, apiKey: managerConnection && activationSecret
    ? () => managedNativeKey(managerConnection, origin, activationSecret) : apiKey }) : undefined;
  const configured = workspaceManager && workspaceBoard && configureManagedTools
    ? await configureManagedTools({ store, database, authorityFile: resolve(authorityFile), board: workspaceBoard,
      managedOwner: ownerHandoff !== undefined }).catch(() => undefined)
    : undefined;
  const managedTools: ManagedTools | undefined = typeof configured === "function" ? { readDailyPlan: configured } : configured;
  const server = createPraxisMcpServer({
    store, grants: config.grants, loadGrants, ownerHandoff, managedBuild, runtime, skills, managedReporting, managedBoard, workspaceManager, workspaceBoard,
    memory: { service: memory, enabled: async () => (await readSettings(path)).memory.enabled },
    settingsPath: path, readDailyPlan: managedTools?.readDailyPlan, requestPreparedWorkerReview: managedTools?.requestPreparedWorkerReview,
    readInstallationReports: managedTools?.readInstallationReports,
    managedQuestions: managedTools?.managedQuestions,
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

export async function runPraxisMcp(args: string[], configureManagedTools?: ConfigureManagedTools, packagedBuild?: string) {
  const authorityFile = process.env.PRAXIS_MCP_CONFIG_FILE;
  if (!authorityFile) throw new Error("Set PRAXIS_MCP_CONFIG_FILE to the user-owned MCP authority file.");
  const config = mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile, "utf8")));
  const memory = config.memory && new ProjectMemory(resolve(dirname(authorityFile), config.memory.directory));
  if (args.length === 0) await serve({ authorityFile, config, memory }, configureManagedTools, packagedBuild);
  else await manageMemory(args, memory);
}
