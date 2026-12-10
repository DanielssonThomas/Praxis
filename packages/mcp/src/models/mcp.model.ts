import type { operationIdSchema } from "@praxis/contracts";
import type { WorkspaceId } from "@praxis/contracts";
import type { HermesRuntime } from "@praxis/hermes-runtime";
import type { ReportDays, ReportMetric } from "@praxis/settings";
import type { OperationalStore, StorageReviewReceipt, WorkerReviewManager } from "@praxis/state";
import type { ProjectMemory } from "../memory.js";
import type { CuratedSkills } from "../skills.js";
import type { ManagedQuestionTools, RequestPreparedWorkerReview } from "./prepared-worker-review.model.js";
import type { McpGrant } from "../index.js";

export type Grant = McpGrant;

export interface Options {
  managedReporting?: boolean;
  managedBoard?: { home: string; slug: string };
  workspaceManager?: string;
  workspaceBoard?: { home: string; slug: string; identity: string };
  store: OperationalStore;
  grants: unknown;
  loadGrants?: () => unknown;
  ownerHandoff?: { binding: string; secret: string };
  managedBuild?: { binding: string; secret: string; build: string; instance: string };
  runtime?: Pick<HermesRuntime, "inspectAssignment">;
  memory?: { service?: ProjectMemory; enabled: () => Promise<boolean> };
  skills?: { service: CuratedSkills; curatorPrincipalId: string };
  settingsPath?: string;
  requestPreparedWorkerReview?: RequestPreparedWorkerReview;
  managedQuestions?: ManagedQuestionTools;
  requestWorkspaceStorageReview?: (input: { workspaceId: WorkspaceId; receiptId: ReturnType<typeof operationIdSchema.parse>;
    manager: WorkerReviewManager }, authorize: () => void) => Promise<StorageReviewReceipt | undefined> | StorageReviewReceipt | undefined;
  readDailyPlan?: (workspaceId: WorkspaceId) => Promise<Record<string, unknown> | undefined>;
  readInstallationReports?: (days: ReportDays, metrics: ReportMetric[]) => Promise<Record<string, unknown>>;
}

export type ToolErrorCode = "forbidden" | "not_found" | "unavailable";

export type ToolOperation = () => Record<string, unknown> | Promise<Record<string, unknown>>;
