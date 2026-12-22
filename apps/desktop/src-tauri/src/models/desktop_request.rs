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
    Receipt(Box<DesktopRequestReceipt>),
}

#[cfg(test)]
mod tests {
    use super::DesktopRequestResponse;
    use serde_json::json;

    #[test]
    fn desktop_request_lists_and_receipts_keep_the_existing_wire_shape() {
        let receipt = json!({
            "submissionId": "fixture",
            "workspaceId": "workspace_example",
            "action": "host_diagnostics",
            "actor": "Local operator",
            "createdAt": 1000.0,
            "expiresAt": 60000.0,
            "status": "pending",
            "outcome": null,
            "update": null,
            "nextAction": "Review in Praxis Desktop."
        });
        let page = json!({ "items": [receipt.clone()] });
        for value in [receipt.clone(), page, json!({ "items": [] })] {
            let response: DesktopRequestResponse = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(serde_json::to_value(response).unwrap(), value);
        }

        let mut malformed = receipt;
        malformed["unrecognized"] = json!(true);
        assert!(serde_json::from_value::<DesktopRequestResponse>(malformed).is_err());
    }
}
