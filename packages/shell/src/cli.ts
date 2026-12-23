import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApprovalError } from "@praxis/approvals";
import type { TaskDelegation } from "@praxis/approvals";
import { approvalRoutesFromEnv } from "@praxis/approvals/http";
import { workspaceIdSchema } from "@praxis/contracts";
import { kanbanRoutesFromEnv } from "@praxis/kanban/http";
import type { ReviewedWorkerRuntime } from "@praxis/kanban";
import { readTicketEstimate } from "./ticket-forecast-queue.js";
import { readSettings, settingsPath } from "@praxis/settings";
import { serveSettings } from "@praxis/settings/http";
import { CodexDelegationError, codexDelegationFromEnv } from "./codex-delegation/index.js";
import { hermesWorktreesFromEnv } from "./hermes-worktrees.js";
import type { ReadHeldJiraAdmission } from "./models/hermes-worktrees.model.js";
import { managerForegroundFromEnv } from "./manager/foreground.js";
import type { ReadHermesTurnReceipt } from "@praxis/hermes-runtime";
import { ManagerBriefing } from "./manager/briefing.js";
import { dispatcherTransferRoutes } from "./manager/dispatcher-transfer.js";
import type { DesktopDispatcherTransfer } from "./manager/models/dispatcher-transfer.model.js";
import type { ManagedManagerActivation } from "./manager/models/foreground.model.js";
import { createDailyPlanDelegation, managerDelegationRoutesFromEnv } from "./manager/delegation.js";
import type { WorkerProfileAuthority } from "./manager/models/delegation.model.js";
import { readManagerInitSettings } from "./manager/onboarding.js";
import type { ManagerInitDependencies } from "./manager/models/onboarding.model.js";
import type { RenderManagerSkill } from "./manager/models/skill-command.model.js";
import { overviewRoutesFromEnv } from "./overview-server.js";
import { reportsRoutesFromEnv } from "./reports-server.js";
import { workspaceRoutesFromEnv } from "./workspace/index.js";
import { providerInvestigationRoutesFromEnv } from "./provider-investigation/index.js";
import { managerKnowledgeBriefing, projectKnowledgeRoutesFromEnv } from "./project-knowledge.js";

import { desktopSystemHealth } from "./system-health.js";
import { desktopRequestRoutes } from "./desktop-requests.js";
import { desktopPresentationRoutes } from "./desktop-presentation.js";
import { mirrorChanges } from "./jira/investigation.js";
import { verifyJiraMcpIntake } from "./jira/mcp-import.js";
import type { LoadJiraMcpImport } from "./jira/models/mcp-import.model.js";

import type { ManagerWorkspaceAccess, ReadManagerWorkerCatalog } from "./manager/models/resources.model.js";
import type { ProveSharedManagerReview } from "./worker/models/review-scope.model.js";

const desktopLaunch = process.env.PRAXIS_DESKTOP_HOST === "1";
const desktopConnection: {
  enrollWorkspace?: boolean;
  workspaceManager?: ManagerWorkspaceAccess;
  activation?: ManagedManagerActivation & { publishedSharedSuccessor?: ProveSharedManagerReview };
  ready(): Promise<boolean>;
  managerRecovery(): "previous" | "upgradeWork" | "unverified" | "reopen" | "repair" | "pending" | undefined;
  readManagerContext(sessionId: string): Promise<unknown>;
  readManagerSkills(): Promise<unknown>;
  readManagerWorkerCatalog?: ReadManagerWorkerCatalog;
  readManagerTurnReceipt?: ReadHermesTurnReceipt;
  renderManagerSkill: RenderManagerSkill;
  workers?: WorkerProfileAuthority;
  jiraAdmission?: ReadHeldJiraAdmission;
  dispatcherTransfer?: DesktopDispatcherTransfer;
  reviewedWorkerRuntime?(): ReviewedWorkerRuntime | null | undefined;
} | undefined = desktopLaunch && process.env.PRAXIS_MANAGED_HOME
  ? await import(new URL("../../setup/desktop/setup-runtime.mjs", import.meta.url).href)
    .then(({ restoreDesktopConnection }) => restoreDesktopConnection(process.env.PRAXIS_MANAGED_HOME, mirrorChanges,
      () => console.log("Praxis is restoring a verified managed MCP service.")))
    .catch(() => undefined)
  : undefined;
const port = Number(process.env.PRAXIS_PORT ?? 3210);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("Set PRAXIS_PORT to an integer from 0 to 65535.");
}

const config = settingsPath();
const managerMemoryChoice = () => readManagerInitSettings(config).memory.enabled;
const codex = await codexDelegationFromEnv();
const managedHome = process.env.PRAXIS_MANAGED_HOME;
const loadJiraMcp: LoadJiraMcpImport | undefined = desktopLaunch && managedHome ? async () => {
  const { readDesktopJiraImport } = await import(new URL("../../setup/desktop/jira-import.mjs", import.meta.url).href);
  return readDesktopJiraImport(managedHome);
} : undefined;
const providerInvestigation = providerInvestigationRoutesFromEnv(loadJiraMcp);
const hermesWorktrees = await hermesWorktreesFromEnv(desktopConnection?.workers, providerInvestigation?.workflow,
  desktopConnection?.jiraAdmission, desktopConnection?.reviewedWorkerRuntime, desktopConnection?.activation?.publishedSharedSuccessor,
  loadJiraMcp && ((store, target) => verifyJiraMcpIntake(loadJiraMcp, store, target, false)));
async function enrolledRuntime(request: Parameters<TaskDelegation["preview"]>[0]) {
  if (!hermesWorktrees || !await hermesWorktrees.applies(request)) return codex;
  if (await codex?.applies(request)) throw new ApprovalError("invalidated", "The task is enrolled in two worker runtimes.");
  return hermesWorktrees;
}
const activity = await approvalRoutesFromEnv((codex || hermesWorktrees) && {
  authorizesLocal: (request) => hermesWorktrees?.authorizesLocal(request) ?? false,
  selectedWorkerChanged: (request) => hermesWorktrees?.selectedWorkerChanged(request) ?? false,
  localVisibility: (request) => hermesWorktrees?.localVisibility(request),
  reconcilePreparedAction: (request) => hermesWorktrees?.reconcilePreparedAction(request),
  reconcileReviewedArchive: (request) => hermesWorktrees?.reconcileReviewedArchive(request),
  async reconcileReviewedStop(request) { return hermesWorktrees?.reconcileReviewedStop(request); },
  reconcileReviewedMessage: (request) => hermesWorktrees?.reconcileReviewedMessage(request),
  reconcileDailyDispatch: (request) => hermesWorktrees?.reconcileDailyDispatch(request),
  managedForDisplay: (request) => hermesWorktrees?.managedForDisplay(request),
  async hermesSessionForDisplay(request) {
    try {
      if (hermesWorktrees && await enrolledRuntime(request) === hermesWorktrees) {
        return await hermesWorktrees.hermesSessionForDisplay(request);
      }
    } catch { return undefined; }
  },
  async codexSessionForDisplay(request) {
    try {
      if (codex && await enrolledRuntime(request) === codex) return await codex.sessionForDisplay(request);
    } catch { return undefined; }
  },
  async preview(request) {
    try {
      return (await enrolledRuntime(request))?.preview(request);
    } catch { return undefined; }
  },
  async execute(request, scopeDigest, authorize) {
    try {
      const runtime = await enrolledRuntime(request);
      if (!runtime) throw new ApprovalError("invalidated", "The configured task runtime changed.");
      authorize?.();
      return await runtime.execute(request, scopeDigest, authorize);
    } catch (error) {
      if (error instanceof CodexDelegationError && error.code === "invalidated") {
        throw new ApprovalError("invalidated", error.message);
      }
      throw error;
    }
  },
}, desktopConnection?.activation?.apiKey);
const kanban = await kanbanRoutesFromEnv(async () => readTicketEstimate(await readSettings(config).then(s => s.budgets).catch(() => undefined)),
  hermesWorktrees && ((workspaceId, tasks, page) => hermesWorktrees.retainedTicketExecution(workspaceId, tasks,
    async () => await activity?.list() ?? [], page)),
  hermesWorktrees && ((request) => hermesWorktrees.ticketExecutionAction(request)),
  loadJiraMcp && ((store, target, confirm) => verifyJiraMcpIntake(loadJiraMcp, store, target, confirm)));
const overview = await overviewRoutesFromEnv(activity?.list, codex && (() => codex.list()), hermesWorktrees && (() => hermesWorktrees.list()),
  hermesWorktrees && {
    preview: authorizeJournal => hermesWorktrees.dailyDispatchPreview(authorizeJournal),
    reconcile: () => hermesWorktrees.refreshDailyDispatch(),
    confirm: (draft) => hermesWorktrees.confirmDailyDispatch(draft),
    request: ({ planned, revision, profile: _profile, ...draft }, submissionId, store, database, verify, commit) =>
      createDailyPlanDelegation(draft, planned, revision, submissionId, store, database, verify, {
        workers: desktopConnection?.workers,
        reviewHeldTicket: (workspaceId, ticket) => hermesWorktrees.reviewHeldTicket(workspaceId, ticket),
      }, commit),
  }, desktopConnection?.activation?.apiKey, hermesWorktrees && ((...args) => hermesWorktrees.observeAttempt(...args)));
const workspaces = workspaceRoutesFromEnv(desktopConnection?.activation?.publishedSharedSuccessor);
const dispatcherTransfer = dispatcherTransferRoutes(process.env.PRAXIS_OPERATOR_TOKEN_DIGEST,
  workspaces?.resetScope, desktopConnection?.dispatcherTransfer);
const managerDelegation = managerDelegationRoutesFromEnv({
  inspect: activity?.inspect, decide: activity?.decide,
  reportingBoard: hermesWorktrees?.reportingBoard,
  pairedStop: hermesWorktrees && ((input, paired) => hermesWorktrees.requestPairedStop(input, paired)),
  pairedStopStatus: hermesWorktrees && (record => hermesWorktrees.pairedStopStatus(record)),
  questions: hermesWorktrees && ((input, verify, paired) => hermesWorktrees.operatorQuestions(input, verify, paired)),
  telemetry: hermesWorktrees && ((...args) => hermesWorktrees.telemetry(...args)),
  workers: desktopConnection?.workers,
  workflows: providerInvestigation?.workflow,
  refresh: hermesWorktrees && ((workspaceId, planId) => hermesWorktrees.refreshManaged(workspaceId, planId)),
  changingActiveProfile: hermesWorktrees && ((workspaceId, identity) => hermesWorktrees.changingActiveProfile(workspaceId, identity)),
  activity: activity?.list,
  retryVerification: hermesWorktrees && ((requestId, workspaceId, runId) => hermesWorktrees.retryVerification(requestId, workspaceId, runId)),
  operatorStop: hermesWorktrees && ((input, verify) => hermesWorktrees.requestOperatorStop(input, verify)),
  requestResume: hermesWorktrees && ((input, verify) => hermesWorktrees.requestResume(input, verify)),
  reviewHeldTicket: hermesWorktrees && ((workspaceId, selection) => hermesWorktrees.reviewHeldTicket(workspaceId, selection)),
});
const managerInit: ManagerInitDependencies | undefined = desktopConnection && workspaces && {
  async load() {
    if (!await desktopConnection.ready()) return;
    const workspace = await workspaces.desktopSelectedForManager();
    if (!workspace) return;
    const { registry, selected, ready, verify } = workspace;
    const { id, mode, onboarding } = selected;
    const refreshAllowed = ready && onboarding.discovery === "ready" && registry.repositoriesFor(id).length > 0;
    return {
      workspaceId: id,
      available: ready,
      initialAllowed: desktopConnection.enrollWorkspace === true && mode === "new"
        && refreshAllowed && onboarding.managerInit === "waiting",
      refreshAllowed,
      skipped: onboarding.discovery === "skipped",
      verify,
      briefing(signal, batch, verifyCurrent) {
        return managerKnowledgeBriefing(registry, id, managerMemoryChoice, verifyCurrent, signal, batch);
      },
      complete(outcome) {
        const prior = registry.requireSelected(id).onboarding.managerInit;
        const status = outcome === "completed" ? "ready" : "failed";
        if (prior !== status && prior !== "ready") registry.recordMilestone(id, "managerInit", prior, status, true);
      },
    };
  },
};
const managerForeground = managerForegroundFromEnv(
  config, overview && (references => overview.readManagerResources(references, desktopConnection?.workspaceManager)),
  desktopConnection?.readManagerContext, desktopConnection?.readManagerSkills, desktopConnection?.renderManagerSkill,
  managerInit, workspaces?.resetScope, desktopConnection?.activation, workspaces && new ManagerBriefing(config, {
    async scope() {
      const { binding, handover, verify } = await workspaces.resetScope();
      if (!handover) return;
      return { workspaceId: workspaceIdSchema.parse(handover.workspaceId), anchor: binding, repositoryCount: handover.repositories,
        initialization: handover.initialization, verify };
    },
    preview: async () => hermesWorktrees?.dailyDispatchPreview(),
    review: overview?.briefingReview,
  }), desktopConnection?.readManagerWorkerCatalog, desktopConnection?.readManagerTurnReceipt,
);
const reports = await reportsRoutesFromEnv(config);
const projectKnowledge = projectKnowledgeRoutesFromEnv();
const assets = new Map([
  ["/", { url: new URL("../web/index.html", import.meta.url), type: "text/html; charset=utf-8" }],
  ["/assets/shell.css", { url: new URL("../web/shell.css", import.meta.url), type: "text/css; charset=utf-8" }],
  ["/assets/manager-chat.js", { url: new URL("./manager-chat.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/manager-cards.js", { url: new URL("./manager-cards.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/work-card.js", { url: new URL("./work-card.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/shell.js", { url: new URL("./browser.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/activity.js", { url: new URL("./activity.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/kanban.js", { url: new URL("./kanban.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/overview.js", { url: new URL("./overview.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/reports.js", { url: new URL("./reports.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/assets/chart.js", {
    url: new URL("./chart.umd.min.js", import.meta.resolve("chart.js")),
    type: "text/javascript; charset=utf-8",
  }],
]);

async function managerHealth() {
  const result = await managerForeground.connection(async () => desktopConnection?.ready());
  if (result === "unconfigured") return { managerConnection: result } as const;
  // A concurrent observation may have found a changed owner while the selected profile was rechecked.
  const recovery = desktopConnection?.managerRecovery();
  if (recovery) return { managerConnection: "unavailable", managerRecovery: recovery } as const;
  if (result === "connected") return { managerConnection: result } as const;
  return { managerConnection: "unavailable", managerRecovery: result } as const;
}

async function managerStatus() {
  return (await managerHealth()).managerConnection;
}

const systemHealth = desktopLaunch && desktopSystemHealth({
  managerStatus, workspaces, workers: desktopConnection?.workers, settingsFile: config,
  worktreesEnabled: Boolean(hermesWorktrees), approvalsEnabled: Boolean(activity),
  boardEnabled: Boolean(kanban), reportsEnabled: Boolean(reports),
});
const presentation = desktopLaunch && desktopPresentationRoutes(config, workspaces, managerStatus, hermesWorktrees?.questions);
const desktopRequests = desktopLaunch && desktopRequestRoutes(workspaces);

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (systemHealth && await systemHealth(request, response)) return;
  if (presentation && await presentation.serve(request, response)) return;
  if (desktopRequests && await desktopRequests(request, response)) return;
  if (desktopLaunch && request.url === "/api/desktop/status") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    const [health, enrollment] = await Promise.all([
      managerHealth(),
      desktopConnection?.enrollWorkspace
        ? workspaces?.desktopEnrollmentPending().catch(() => true) ?? true
        : undefined,
    ]);
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    }).end(JSON.stringify({
      protocolVersion: 1, nodeVersion: process.versions.node, ...health,
      ...(desktopConnection ? { deviceOperator: true } : {}),
      ...(enrollment === undefined ? {} : { workspaceEnrollmentPending: enrollment }),
    }));
    return;
  }
  if (await serveSettings(request, response, config)) return;
  if (await activity?.serve(request, response)) return;
  if (await kanban?.serve(request, response)) return;
  if (await overview?.serve(request, response)) return;
  if (await managerDelegation?.serve(request, response)) return;
  if (await dispatcherTransfer(request, response)) return;
  if (await managerForeground.serve(request, response)) return;
  if (await reports?.serve(request, response)) return;
  if (await workspaces?.serve(request, response)) return;
  if (await providerInvestigation?.serve(request, response)) return;
  if (await projectKnowledge?.serve(request, response)) return;
  const path = request.url?.split("?")[0] ?? "";
  const asset = assets.get(path);
  if (asset === undefined) {
    response.writeHead(404).end("Page not found.");
    return;
  }
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET" }).end("Method not allowed.");
    return;
  }
  const body = await readFile(asset.url);
  const payload = path === "/"
    ? body.toString("utf8")
      .replace('data-manager="unavailable"', `data-manager="${await managerForeground.available() ? "available" : "unavailable"}"`)
      .replace('data-activity="unavailable"', `data-activity="${activity === undefined ? "unavailable" : "available"}"`)
      .replace('data-kanban="unavailable"', `data-kanban="${kanban === undefined ? "unavailable" : "available"}"`)
      .replace('data-overview="unavailable"', `data-overview="${overview === undefined ? "unavailable" : "available"}"`)
      .replace('data-reports="unavailable"', `data-reports="${reports === undefined ? "unavailable" : "available"}"`)
    : body;
  response.writeHead(200, {
    "Content-Type": asset.type,
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
  }).end(payload);
}

const server = createServer((request, response) => {
  activity?.observe(request, response);
  void serve(request, response).catch(() => {
    if (response.headersSent) response.destroy();
    else response.writeHead(500).end("Praxis is unavailable.");
  });
});
// Detached Codex writes at settlement. Replay its journal on startup; Hermes
// can finish independently at any time, including while this host was down.
async function observeJob(name: "hermes_usage" | "accounting" | "codex" | "worktrees", job: () => unknown) {
  if (activity) return activity.runBackground(name, job);
  try { await job(); }
  catch { console.warn(`Praxis background job unavailable: ${name}.`); }
}
function collectHermes() {
  if (overview) void observeJob("hermes_usage", () => overview.collectUsage());
  if (hermesWorktrees) void observeJob("accounting", () => hermesWorktrees.collectCompletionActuals());
}
const accounting = (hermesWorktrees || overview) && setInterval(collectHermes, 5_000).unref();
server.once("close", async () => {
  clearInterval(accounting);
  await activity?.close();
  kanban?.close();
  overview?.close();
  codex?.close();
  hermesWorktrees?.close();
  managerDelegation?.close();
  reports?.close();
  if (presentation) presentation.close();
  workspaces?.close();
  providerInvestigation?.close();
  projectKnowledge?.close();
});
server.listen(port, "127.0.0.1", () => {
  collectHermes();
  if (codex) void observeJob("codex", () => codex.list());
  if (hermesWorktrees) void observeJob("worktrees", () => hermesWorktrees.list());
  const address = server.address();
  if (address !== null && typeof address !== "string") {
    console.log(`Praxis at http://127.0.0.1:${address.port}/`);
  }
});

if (desktopLaunch) {
  // The desktop owns the other end of this private pipe, including if it crashes.
  process.stdin.once("end", () => {
    server.close();
    server.closeAllConnections();
  });
  process.stdin.resume();
}
