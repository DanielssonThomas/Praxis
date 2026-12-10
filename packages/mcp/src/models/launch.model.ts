import type { OperationalStore } from "@praxis/state";
import type { createPraxisMcpServer, mcpAuthoritySchema } from "../index.js";
import type { ProjectMemory } from "../memory.js";

export type Startup = {
  authorityFile: string;
  config: ReturnType<typeof mcpAuthoritySchema.parse>;
  memory?: ProjectMemory;
};

export type Options = Parameters<typeof createPraxisMcpServer>[0];

export type ManagedTools = Pick<Options, "readDailyPlan" | "readInstallationReports" | "requestPreparedWorkerReview" | "requestWorkspaceStorageReview" | "managedQuestions">
  & { close?: () => void };

export type ConfigureManagedTools = (source: {
  store: OperationalStore; database: string; authorityFile: string; board: NonNullable<Options["workspaceBoard"]>;
  managedOwner: boolean;
}) => Promise<ManagedTools | Options["readDailyPlan"]>;
