import { Injectable } from "@angular/core";
import { getVersion } from "@tauri-apps/api/app";
import { Channel, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { commands } from "../../generated/desktop-ipc";
import type {
  DesktopUpdateProgress, ManagerFrame, ManagerTurnRequest, SetupCodexRequest, SetupProgress, SetupRequest,
} from "../../generated/desktop-ipc";

export type {
  ActivityCard, DecideActivityRequest, ManagerAction, ManagerCatalogEntry, ManagerCatalogKind, ManagerConnection, ManagerContext,
  ManagerFrame, ManagerMessage, ManagerResource, ManagerTurnRequest, ManagerWorkspaceInit,
  ManagerWorkflowRequest_Deserialize, ManagerWorkflowView_Serialize, WorkflowConcern, WorkflowProposal, WorkflowReviewState, WorkflowSource,
  OperatorDecision, OverviewPane, OverviewProjection, SessionControl, SessionControlRequest,
  SetupAgentImportChoice, SetupAgentImportPreview, SetupAgentImportSource, SetupCodexStatus, SetupEffort,
  SetupEnvironment, SetupInventory, SetupModelChoice, SetupProviderKind,
  SetupProgress, SetupProviderPage, UsageMeasurement, WorkflowError,
} from "../../generated/desktop-ipc";

@Injectable({ providedIn: "root" })
export class DesktopBridge {
  readonly available = isTauri();
  readonly getVersion = getVersion;
  readonly hostStatus = commands.hostStatus;
  readonly hostDiagnostics = commands.hostDiagnostics;
  readonly retryHost = commands.retryHost;
  readonly setupEnvironment = commands.setupEnvironment;
  readonly inspectSetup = commands.inspectSetup;
  readonly setupModelCatalog = commands.setupModelCatalog;
  readonly openSetupProviderPage = commands.openSetupProviderPage;
  readonly unlockManager = commands.unlockManager;
  readonly managerWorkflow = commands.managerWorkflow;
  readonly managerDelegation = commands.managerDelegation;
  readonly managerCatalog = commands.managerCatalog;
  readonly lockManager = commands.lockManager;
  readonly resetManager = commands.resetManager;
  readonly unlockOverview = commands.unlockOverview;
  readonly lockOverview = commands.lockOverview;
  readonly readOverview = (page?: number) => commands.readOverview(page === undefined ? null : { page });
  readonly controlSession = commands.controlSession;
  readonly readDailyPlan = commands.readDailyPlan;
  readonly unlockActivity = commands.unlockActivity;
  readonly lockActivity = commands.lockActivity;
  readonly readActivity = commands.readActivity;
  readonly inspectActivity = commands.inspectActivity;
  readonly decideActivity = commands.decideActivity;
  readonly kanbanList = commands.kanbanList;
  readonly kanbanImportPreview = commands.kanbanImportPreview;
  readonly kanbanIntake = commands.kanbanIntake;
  readonly kanbanUnlock = commands.kanbanUnlock;
  readonly kanbanLock = commands.kanbanLock;
  readonly kanbanLinkIssue = commands.kanbanLinkIssue;
  readonly kanbanOpenIssue = commands.kanbanOpenIssue;
  readonly readSettings = commands.readSettings;
  readonly saveSettings = commands.saveSettings;
  readonly workspaceRepositoryDiscovery = commands.workspaceRepositoryDiscovery;
  readonly workspaceProjectKnowledge = commands.workspaceProjectKnowledge;
  readonly readWorkspaceRegistry = commands.readWorkspaceRegistry;
  readonly unlockWorkspaceRegistry = commands.unlockWorkspaceRegistry;
  readonly createWorkspace = commands.createWorkspace;
  readonly workspaceRelocation = commands.workspaceRelocation;
  readonly selectWorkspace = commands.selectWorkspace;
  readonly chooseWorkspaceOnboarding = commands.chooseWorkspaceOnboarding;
  readonly pickWorkspaceRoot = commands.pickWorkspaceRoot;
  readonly readProviderInvestigation = commands.readProviderInvestigation;
  readonly unlockProviderInvestigation = commands.unlockProviderInvestigation;
  readonly decideProviderInvestigation = commands.decideProviderInvestigation;
  readonly revokeProviderInvestigation = commands.revokeProviderInvestigation;
  readonly runProviderInvestigation = commands.runProviderInvestigation;
  readonly setJiraMirrorEnabled = commands.setJiraMirrorEnabled;
  readonly readJiraInvestigation = commands.readJiraInvestigation;
  readonly unlockJiraInvestigation = commands.unlockJiraInvestigation;
  readonly decideJiraInvestigation = commands.decideJiraInvestigation;
  readonly revokeJiraInvestigation = commands.revokeJiraInvestigation;
  readonly runJiraInvestigation = commands.runJiraInvestigation;

  windowAction(action: "minimize" | "toggleMaximize" | "close"): Promise<void> {
    return getCurrentWindow()[action]();
  }

  windowIsMaximized(): Promise<boolean> {
    return getCurrentWindow().isMaximized();
  }
  readonly unlockReports = commands.unlockReports;
  readonly lockReports = commands.lockReports;
  readonly readReports = commands.readReports;
  readonly saveReportPreferences = commands.saveReportPreferences;
  readonly clearReportHistory = commands.clearReportHistory;

  applySetup(request: SetupRequest, onProgress: (stage: SetupProgress) => void) {
    return commands.applySetup(request, new Channel(onProgress));
  }

  setupCodexSignIn(request: SetupCodexRequest, onProgress?: (stage: SetupProgress) => void) {
    return commands.setupCodexSignIn(request, new Channel(onProgress));
  }

  managerTurn(request: ManagerTurnRequest, onFrame: (frame: ManagerFrame) => void) {
    const output = new Channel<ManagerFrame>();
    output.onmessage = onFrame;
    return commands.managerTurn(request, output);
  }

  updateDesktop(onProgress: (progress: DesktopUpdateProgress) => void) {
    const progress = new Channel<DesktopUpdateProgress>();
    progress.onmessage = onProgress;
    return commands.updateDesktop(progress);
  }
}
