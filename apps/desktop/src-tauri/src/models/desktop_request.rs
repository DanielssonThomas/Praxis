use crate::models::update::DesktopUpdateInspection;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DesktopAction {
    HostDiagnostics,
    ExportSystemHealth,
    ExportReport,
    CheckDesktopUpdate,
    UpdateDesktop,
    RetryHost,
    SetupEnvironment,
    InspectSetup,
    PickHermesWorkerDestination,
    HermesRecovery,
    ApplySetup,
    SetupModelCatalog,
    TestSetupConnection,
    SetupCodexSignIn,
    OpenSetupProviderPage,
    UnlockManager,
    LockManager,
    UnlockOverview,
    LockOverview,
    UnlockActivity,
    LockActivity,
    KanbanUnlock,
    KanbanLock,
    UnlockReports,
    LockReports,
    UnlockWorkspaceRegistry,
    UnlockProviderInvestigation,
    UnlockJiraInvestigation,
    KanbanOpenIssue,
    PickWorkspaceRoot,
    ExchangeDesktopPresentation,
    ObserveRead,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum DesktopRequestReview {
    List,
    Decline {
        submission_id: String,
        workspace_id: Option<String>,
        action: DesktopAction,
    },
    Begin {
        submission_id: String,
        workspace_id: Option<String>,
        action: DesktopAction,
        claim_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        update: Option<DesktopUpdateInspection>,
    },
    Finish {
        submission_id: String,
        workspace_id: Option<String>,
        action: DesktopAction,
        claim_id: String,
        outcome: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DesktopRequester {
    name: String,
    reference: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DesktopRequestReceipt {
    submission_id: String,
    workspace_id: Option<String>,
    action: DesktopAction,
    actor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    requester: Option<DesktopRequester>,
    created_at: f64,
    expires_at: f64,
    status: String,
    outcome: Option<String>,
    update: Option<DesktopUpdateInspection>,
    next_action: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(untagged)]
pub(crate) enum DesktopRequestResponse {
    Pending { items: Vec<DesktopRequestReceipt> },
    Receipt(DesktopRequestReceipt),
}
