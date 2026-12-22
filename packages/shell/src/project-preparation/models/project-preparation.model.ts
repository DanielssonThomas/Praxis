import type { OperationalStore } from "@praxis/state";
import type { ProjectPreparationMode } from "@praxis/settings";
import type { captureNpmInventory } from "../npm-inventory.js";

export type Worker = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];

export type Readiness = NonNullable<Worker["projectReadiness"]>;

export type Phase = Readiness["phases"][number];

export type Application = NonNullable<Readiness["application"]>;

export type Input = {
  checkout: string; workspace: string; revision: string; mode: ProjectPreparationMode;
  previousNpmRevisions?: () => string[];
  runApplication?: (authorize: () => Promise<void>, budget: (cap: number) => number,
    progress: (receipt: Application) => void) => Promise<Application>;
  recordNpmInstall?: (inventory: Awaited<ReturnType<typeof captureNpmInventory>>) => void;
};

export type Progress = (result: Readiness) => void;
