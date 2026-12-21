import { Injectable, signal } from "@angular/core";
import { getVersion } from "@tauri-apps/api/app";
import { Channel, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { commands } from "../../generated/desktop-ipc";
import { DesktopReview } from "./desktop-review";
import type { DesktopAction, OverviewView, ReadFeature, ReadPhase } from "../../generated/desktop-ipc";
import type {
  DesktopUpdateProgress, ManagerFrame, ManagerTurnRequest, SetupCodexRequest, SetupProgress, SetupRequest,
} from "../../generated/desktop-ipc";

export type {
  ActivityCard, DecideActivityRequest, ManagerAction, ManagerCatalogEntry, ManagerCatalogKind, ManagerConnection, ManagerContext,
  ManagerFrame, ManagerMessage, ManagerResource, ManagerTurnRequest, ManagerWorkspaceInit,
  ManagerWorkflowRequest_Deserialize, ManagerWorkflowView_Serialize, WorkflowConcern, WorkflowProposal, WorkflowReviewState, WorkflowSource,
  OperationFeed, OperationObservation, OperatorDecision, OverviewPane, OverviewProjection, SessionControl, SessionControlRequest,
  OverviewView, PresentationOffer, PresentationOperation,
  SetupAgentImportChoice, SetupAgentImportPreview, SetupAgentImportSource, SetupCodexStatus, SetupConnectionTest, SetupEffort,
  SetupEnvironment, SetupInventory, SetupModelChoice, SetupProviderKind,
  SetupProgress, SetupProviderPage, UsageMeasurement, WorkflowError,
} from "../../generated/desktop-ipc";

// Keep read outcomes independent from the availability of their workspace history.
class ObservedRead {
  private retry?: { operationId: string; workspaceId: string; attempt: number };
  constructor(private readonly desktop: DesktopBridge, private readonly feature: ReadFeature) {}

  private get key() { return `praxis.read-retry.${this.feature}`; }
  private receipt() {
    try {
      const raw = localStorage.getItem(this.key);
      if (!raw || raw.length > 512) return this.retry;
      const value = JSON.parse(raw);
      if (typeof value?.operationId === "string" && value.operationId.startsWith(`operation_${this.feature}_`)
          && /^operation_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.operationId)
          && typeof value.workspaceId === "string" && /^workspace_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.workspaceId)
          && Number.isSafeInteger(value.attempt) && value.attempt > 0) {
        return { operationId: String(value.operationId), workspaceId: String(value.workspaceId), attempt: Number(value.attempt) };
      }
    } catch { /* Storage is optional; the host checks every continuation. */ }
    return this.retry;
  }

  async run<T>(read: () => Promise<{status: "ok"; data: T} | {status: "error"}>, mode: "local" | "review" = "local") {
    const previous = mode === "local" ? this.receipt() : undefined;
    const freshId = () => `operation_${this.feature}_${crypto.randomUUID()}`;
    let operationId = previous?.operationId ?? freshId();
    let attempt = previous ? previous.attempt + 1 : 1;
    const observe = async (phase: ReadPhase, workspaceId: string | null) => {
      try {
        const record = await this.desktop.observeRead({feature: this.feature, operationId, workspaceId, attempt, phase});
        return record.status === "ok" ? record.data : record.error.code === "conflict" ? false : undefined;
      } catch { return undefined; }
    };
    let workspaceId = await observe("begin", previous?.workspaceId ?? null);
    if (previous && workspaceId === false) {
      // The host rejected this continuation (e.g. workspace switched); start separately.
      operationId = freshId();
      attempt = 1;
      workspaceId = await observe("begin", null);
    }
    const result = await read().catch(() => ({status: "error" as const}));
    let details = workspaceId === null ? "No workspace selected. This attempt is local." : "Workspace Activity history unavailable.";
    let historyUnavailable = workspaceId !== null;
    if (typeof workspaceId === "string" && await observe(result.status === "ok" ? "success" : "unavailable", workspaceId) === workspaceId) {
      details = `Activity attempt ${attempt}: ${result.status === "ok" ? "completed" : "unavailable"}.`;
      historyUnavailable = false;
      if (mode === "local") {
        this.retry = result.status === "error" ? {operationId, workspaceId, attempt} : undefined;
        try {
          if (this.retry) localStorage.setItem(this.key, JSON.stringify(this.retry));
          else if (this.receipt()?.operationId === operationId) localStorage.removeItem(this.key);
        } catch { /* In-memory retry remains available. */ }
      }
    }
    return {result, details, historyUnavailable, workspaceId, operationId: !historyUnavailable && typeof workspaceId === "string" ? operationId : undefined};
  }
}

@Injectable({ providedIn: "root" })
export class DesktopBridge {
  private readonly workspaceChange = signal(0);
  readonly workspaceRevision = this.workspaceChange.asReadonly();
  observedRead(feature: ReadFeature) { return new ObservedRead(this, feature); }
  readonly available = isTauri();
  // Match the native Tauri defaults until the window reports its decorations.
  readonly customChromeByDefault = this.available && !/\bMacintosh\b/.test(navigator.userAgent);
  readonly getVersion = getVersion;
  readonly hostStatus = commands.hostStatus;
  readonly review = new DesktopReview(commands.reviewDesktopRequest,
    () => commands.setupCodexSignIn({ action: "recover" }, new Channel<SetupProgress>()));
  readonly hostDiagnostics = () => this.review.run("host_diagnostics", () => commands.hostDiagnostics(),
    result => result?.phase === "startup" ? "startup_problem" : result ? "runtime_problem" : "none");
  readonly inspectSystemHealth = commands.inspectSystemHealth;
  readonly exportSystemHealth = (checks: Parameters<typeof commands.exportSystemHealth>[0]) =>
    this.review.run("export_system_health", () => commands.exportSystemHealth(checks),
      value => value.status === "error" ? "failed" : value.data ? "saved" : "cancelled");
  readonly retryHost = () => this.review.run("retry_host", () => commands.retryHost(), async result => {
    if (result.status === "error") return "failed";
    for (let attempt = 0; attempt < 10; attempt++) {
      const observed = await commands.hostStatus().catch(() => undefined);
      if (observed?.status === "ok" && observed.data.stage === "ready") return "ready";
      await new Promise(resolve => setTimeout(resolve, 750));
    }
    return "interrupted";
  });
  readonly setupEnvironment = () => this.review.run("setup_environment", () => commands.setupEnvironment(),
    result => result.status === "ok" && result.data.os !== "other" ? result.data.os : "failed");
  readonly inspectSetup = () => this.review.run("inspect_setup", () => commands.inspectSetup(),
    result => result.status === "error" ? "failed" : result.data.hermesReady && result.data.managerReady &&
      result.data.workerReady && result.data.localAccessReady && !result.data.problem ? "ready" : "needs_setup");
  readonly pickHermesWorkerDestination = (archiveFor: string | null) =>
    this.review.run("pick_hermes_worker_destination", () => commands.pickHermesWorkerDestination(archiveFor),
      result => result.status === "error" ? "failed" : result.data ? "selected" : "cancelled");
  readonly reviewHermesRecovery = () => this.review.run("hermes_recovery", () => commands.hermesRecovery(false),
    result => result.status === "ok" ? result.data : "failed");
  readonly hermesRecovery = (approved: boolean) => approved ?
    this.review.run("hermes_recovery", () => commands.hermesRecovery(approved),
      result => result.status === "ok" ? result.data : "failed") : commands.hermesRecovery(false);
  readonly setupModelCatalog = (input: Parameters<typeof commands.setupModelCatalog>[0], explicit = false) =>
    !explicit ? commands.setupModelCatalog(input) : this.review.run("setup_model_catalog", () => commands.setupModelCatalog(input),
      result => result.status === "error" || !result.data.models.length ? "failed" : result.data.live ? "live" : "cached");
  readonly testSetupConnection = (input: Parameters<typeof commands.testSetupConnection>[0]) =>
    this.review.run("test_setup_connection", () => commands.testSetupConnection(input),
      result => result.status === "error" ? "failed" : ({
        usable: "connected", needsCredential: "needs_credential", needsSignIn: "needs_sign_in", unavailable: "unavailable",
      })[result.data.status]);
  readonly openSetupProviderPage = (page: Parameters<typeof commands.openSetupProviderPage>[0]) =>
    this.review.run("open_setup_provider_page", () => commands.openSetupProviderPage(page),
      result => result.status === "ok" ? "opened" : "failed");
  async currentAccess(action: DesktopAction) {
    const read = () => {
      switch (action) {
        case "lock_manager":
        case "unlock_manager": return this.readManagerBriefing();
        case "lock_overview":
        case "unlock_overview": return this.readOverview(1, "active");
        case "lock_activity":
        case "unlock_activity": return this.readActivity();
        case "lock_reports":
        case "unlock_reports": return this.readReports(30);
        case "kanban_lock":
        case "kanban_unlock": return this.kanbanList();
        case "unlock_workspace_registry": return this.readWorkspaceRegistry();
        case "unlock_provider_investigation": return this.readProviderInvestigation();
        case "unlock_jira_investigation": return this.readJiraInvestigation(null);
        default: return undefined;
      }
    };
    const result = await read();
    if (result?.status === "ok") return "open";
    const error = result?.error;
    if (error && (("code" in error && error.code === "locked") ||
      ("kind" in error && error.kind === "operator_required"))) return "locked";
    return "unknown";
  }

  readonly unlockManager = (input: Parameters<typeof commands.unlockManager>[0]) =>
    this.review.run("unlock_manager", () => commands.unlockManager(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly managerWorkflow = commands.managerWorkflow;
  readonly managerDelegation = commands.managerDelegation;
  readonly managerCatalog = commands.managerCatalog;
  readonly managerDispatcherTransfer = commands.managerDispatcherTransfer;
  readonly readManagerBriefing = commands.readManagerBriefing;
  readonly confirmManagerBriefing = commands.confirmManagerBriefing;
  readonly lockManager = () => this.review.localLock("lock_manager", () => commands.lockManager());
  readonly resetManager = commands.resetManager;
  readonly unlockOverview = (input: Parameters<typeof commands.unlockOverview>[0]) =>
    this.review.run("unlock_overview", () => commands.unlockOverview(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly lockOverview = () => this.review.localLock("lock_overview", () => commands.lockOverview());
  readonly readOverview = (page: number, view: OverviewView) => commands.readOverview({ page, view });
  readonly changeOverviewPreference = commands.changeOverviewPreference;
  readonly controlSession = commands.controlSession;
  readonly readDailyPlan = commands.readDailyPlan;
  readonly requestDailyDispatch = commands.requestDailyDispatch;
  readonly unlockActivity = (input: Parameters<typeof commands.unlockActivity>[0]) =>
    this.review.run("unlock_activity", () => commands.unlockActivity(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly lockActivity = () => this.review.localLock("lock_activity", () => commands.lockActivity());
  readonly readActivity = commands.readActivity;
  readonly readActivityOperations = (operationId?: string) => commands.readActivityOperations(operationId ?? null);
  readonly observeRead = commands.observeRead;
  readonly exchangeDesktopPresentation = commands.exchangeDesktopPresentation;
  readonly inspectActivity = commands.inspectActivity;
  readonly decideActivity = commands.decideActivity;
  readonly kanbanList = commands.kanbanList;
  readonly kanbanImportPreview = commands.kanbanImportPreview;
  readonly kanbanIntake = commands.kanbanIntake;
  readonly kanbanSaveForecast = commands.kanbanSaveForecast;
  readonly kanbanTicketExecution = commands.kanbanTicketExecution;
  readonly kanbanUnlock = (input: Parameters<typeof commands.kanbanUnlock>[0]) =>
    this.review.run("kanban_unlock", () => commands.kanbanUnlock(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly kanbanLock = () => this.review.localLock("kanban_lock", () => commands.kanbanLock());
  readonly kanbanLinkIssue = commands.kanbanLinkIssue;
  readonly kanbanOpenIssue = (input: Parameters<typeof commands.kanbanOpenIssue>[0]) =>
    this.review.run("kanban_open_issue", () => commands.kanbanOpenIssue(input),
      result => result.status === "ok" ? "opened" : "failed");
  readonly readSettings = commands.readSettings;
  readonly saveSettings = commands.saveSettings;
  readonly saveDisplayTheme = commands.saveDisplayTheme;
  readonly workspaceRepositoryDiscovery = commands.workspaceRepositoryDiscovery;
  readonly workspaceProjectKnowledge = commands.workspaceProjectKnowledge;
  readonly reviewMcpClients = commands.reviewMcpClients;
  readonly readWorkspaceRegistry = commands.readWorkspaceRegistry;
  readonly unlockWorkspaceRegistry = (input: Parameters<typeof commands.unlockWorkspaceRegistry>[0]) =>
    this.review.run("unlock_workspace_registry", () => commands.unlockWorkspaceRegistry(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly createWorkspace = commands.createWorkspace;
  readonly workspaceRelocation = commands.workspaceRelocation;
  readonly workspaceStorageReview = commands.workspaceStorageReview;
  readonly selectWorkspace = async (selection: Parameters<typeof commands.selectWorkspace>[0]) => {
    const result = await commands.selectWorkspace(selection);
    if (result.status === "ok") this.workspaceChange.update((revision) => revision + 1);
    return result;
  };
  readonly chooseWorkspaceOnboarding = commands.chooseWorkspaceOnboarding;
  readonly pickWorkspaceRoot = commands.pickWorkspaceRoot;
  readonly reviewFolder = () => this.review.run("pick_workspace_root", () => this.pickWorkspaceRoot(null),
    result => result.status === "error" ? "failed" : result.data ? "selected" : "cancelled");
  readonly reviewRead = (workspaceId: string | null) => this.review.run("observe_read",
    () => this.observedRead("preparation_preference").run(() => this.readSettings(), "review"),
    report => report.workspaceId !== workspaceId || !report.operationId ? "interrupted" :
      report.result.status === "ok" ? "recorded" : "failed");
  readonly readProviderInvestigation = commands.readProviderInvestigation;
  readonly unlockProviderInvestigation = (input: Parameters<typeof commands.unlockProviderInvestigation>[0]) =>
    this.review.run("unlock_provider_investigation", () => commands.unlockProviderInvestigation(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly decideProviderInvestigation = commands.decideProviderInvestigation;
  readonly revokeProviderInvestigation = commands.revokeProviderInvestigation;
  readonly runProviderInvestigation = commands.runProviderInvestigation;
  readonly setJiraMirrorEnabled = commands.setJiraMirrorEnabled;
  readonly readJiraInvestigation = commands.readJiraInvestigation;
  readonly unlockJiraInvestigation = (input: Parameters<typeof commands.unlockJiraInvestigation>[0]) =>
    this.review.run("unlock_jira_investigation", () => commands.unlockJiraInvestigation(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly decideJiraInvestigation = commands.decideJiraInvestigation;
  readonly revokeJiraInvestigation = commands.revokeJiraInvestigation;
  readonly runJiraInvestigation = commands.runJiraInvestigation;

  windowAction(action: "minimize" | "toggleMaximize" | "close"): Promise<void> {
    return getCurrentWindow()[action]();
  }

  async windowIsDecorated(): Promise<boolean> {
    return getCurrentWindow().isDecorated();
  }

  windowIsMaximized(): Promise<boolean> {
    return getCurrentWindow().isMaximized();
  }
  readonly unlockReports = (input: Parameters<typeof commands.unlockReports>[0]) =>
    this.review.run("unlock_reports", () => commands.unlockReports(input),
      result => result.status === "ok" ? "unlocked" : "failed");
  readonly lockReports = () => this.review.localLock("lock_reports", () => commands.lockReports());
  readonly readReports = commands.readReports;
  readonly saveReportPreferences = commands.saveReportPreferences;
  readonly clearReportHistory = commands.clearReportHistory;

  applySetup(request: SetupRequest, onProgress: (stage: SetupProgress) => void) {
    return this.review.run("apply_setup", () => commands.applySetup(request, new Channel(onProgress)),
      result => result.status === "error" ? "failed" : result.data.problem ? "needs_setup" : "applied");
  }

  setupCodexSignIn(request: SetupCodexRequest, onProgress?: (stage: SetupProgress) => void) {
    return this.review.codex(request, () => commands.setupCodexSignIn(request, new Channel(onProgress)));
  }

  managerTurn(request: ManagerTurnRequest, onFrame: (frame: ManagerFrame) => void) {
    const output = new Channel<ManagerFrame>();
    output.onmessage = onFrame;
    return commands.managerTurn(request, output);
  }

  readonly checkDesktopUpdate = commands.checkDesktopUpdate;

  updateDesktop(onProgress: (progress: DesktopUpdateProgress) => void,
    expected: Parameters<typeof commands.updateDesktop>[1] = null) {
    const progress = new Channel<DesktopUpdateProgress>();
    progress.onmessage = onProgress;
    return commands.updateDesktop(progress, expected);
  }
}
