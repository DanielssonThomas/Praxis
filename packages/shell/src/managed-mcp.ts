import { isAbsolute, resolve } from "node:path";
import { HermesKanban } from "@praxis/kanban";
import { runPraxisMcp } from "@praxis/mcp/launch";
import { settingsPath } from "@praxis/settings";
import { readInstallationReports } from "./report-projection.js";
import { readAuthoritativeDailyPlan } from "./daily-plan/dispatch.js";
import { readDailyPlanInsight } from "./daily-plan/insight.js";
import { HermesWorktreeService } from "./hermes-worktrees.js";
import { managerReviewFence } from "./worker/review-scope.js";
import { WorkerQuestions } from "./worker/questions.js";
import type { DesktopRuntime } from "./models/managed-mcp.model.js";

// The package assembler embeds the build before the entry can be launched.
const packagedBuild = "praxis-managed-mcp-development";

await runPraxisMcp([], async ({ store, database, authorityFile, board: registered, managedOwner }) => {
  const root = process.env.PRAXIS_MANAGED_HOME;
  const executable = process.env.PRAXIS_KANBAN_HERMES_BIN;
  if (!root || !isAbsolute(root) || !executable || !isAbsolute(executable) ||
      database !== resolve(root, "operations.sqlite") || authorityFile !== resolve(root, "authority.json")) return;
  const setup: DesktopRuntime = await import(new URL("../../setup/desktop/setup-runtime.mjs", import.meta.url).href);
  const state = await setup.readConnection(root);
  if (!state?.prepared || !state.managerModelReady || setup.managerOrigin(state) !== process.env.PRAXIS_HERMES_ORIGIN) return;
  const releaseRoot = process.env.PRAXIS_KANBAN_HERMES_RELEASE_ROOT || undefined;
  const activationSecret = process.env.PRAXIS_MANAGED_ACTIVATION_KEY;
  const shared = managedOwner && activationSecret
    ? await setup.sharedWorkerReviewOwner(root, state, executable, registered.identity, activationSecret) : undefined;
  const board = new HermesKanban({ home: registered.home, board: registered.slug, executable, releaseRoot,
    runtimeHome: process.env.PRAXIS_KANBAN_HERMES_RUNTIME_HOME, reviewedRuntime: shared?.runtime });
  if (board.worktreeBoard !== registered.identity) return;
  const workers = process.argv[2] === "--qualify-workers" ? setup.managedWorkerAuthority(root, state, executable, releaseRoot) : undefined;
  const review = managedOwner && activationSecret
    ? new HermesWorktreeService(undefined, authorityFile, database, activationSecret, board, undefined, undefined, undefined, shared?.prove) : undefined;
  const storageFence = managedOwner && activationSecret ? managerReviewFence(authorityFile, database, activationSecret, shared?.prove) : undefined;
  return {
    readDailyPlan: (workspaceId) => readDailyPlanInsight(store, workspaceId, () => readAuthoritativeDailyPlan(store, database, board, workers)),
    requestPreparedWorkerReview: review?.requestPreparedWorkerReview,
    readInstallationReports: (days, metrics) => readInstallationReports(store, settingsPath(), days, metrics),
    managedQuestions: review?.questions ?? new WorkerQuestions(store, board),
    requestWorkspaceStorageReview: storageFence && (async (input, authorize) => {
      const current = await storageFence.prepare(input.manager, input.workspaceId, "storage");
      authorize();
      if (current) return store.workspaceStorageReviews.submit(input, current);
    }),
    close: () => review?.close(),
  };
}, packagedBuild);
