use crate::models::ipc_error::IpcError;
use serde::{Deserialize, Deserializer, Serialize, de::Error as _};
use specta::Type;
use std::fmt::{self, Display};

const MAX_SAFE_JSON_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(transparent)]
pub(crate) struct IssueNumber(#[specta(type = specta_typescript::Number)] u64);

impl<'de> Deserialize<'de> for IssueNumber {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let number = u64::deserialize(deserializer)?;
        if number == 0 || number > MAX_SAFE_JSON_INTEGER {
            return Err(D::Error::custom(
                "Expected a positive JavaScript-safe integer.",
            ));
        }
        Ok(Self(number))
    }
}

impl Display for IssueNumber {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum IssueProvider {
    Github,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub(crate) struct KanbanIssue {
    pub(crate) provider: IssueProvider,
    pub(crate) repository: String,
    pub(crate) number: IssueNumber,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KanbanIssueTarget {
    pub(crate) native_id: String,
    pub(crate) repository: String,
    pub(crate) number: IssueNumber,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanLinkReceipt {
    pub(crate) task_id: String,
    pub(crate) issue: KanbanIssue,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanTaskIdentity {
    pub(crate) id: String,
    pub(crate) title: String,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanTask {
    pub(crate) native_id: String,
    pub(crate) task: KanbanTaskIdentity,
    pub(crate) status: String,
    pub(crate) assignee: Option<String>,
    pub(crate) links: Vec<KanbanIssue>,
    #[serde(default)]
    pub(crate) estimate: Vec<KanbanEstimateSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) forecast_edit: Option<KanbanForecastEdit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) execution: Option<KanbanTicketExecution>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanTicketExecution {
    workspace_id: String,
    board: String,
    can_prepare: bool,
    admission_status: String,
    worker: Option<KanbanTicketWorker>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanTicketWorker {
    request_id: String,
    stage: String,
    run_id: Option<String>,
    branch: Option<String>,
    retention: Option<String>,
    retention_reason: Option<String>,
    verification: Vec<KanbanTicketVerification>,
    retry_run_id: Option<String>,
    interactive_preview_run_id: Option<String>,
    archive_run_id: Option<String>,
    stop_run_id: Option<String>,
    message_run_id: Option<String>,
    held_review: Option<KanbanHeldWorkerReview>,
    archive_request_id: Option<String>,
    archive_state: Option<String>,
    archive_receipt: Option<KanbanArchiveReceipt>,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanHeldWorkerReview {
    run_id: String,
    reason: String,
    unavailable: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanTicketVerification {
    attempt: u32,
    run_id: String,
    status: String,
    detail: String,
    cleanup: Option<String>,
    source_identity: Option<String>,
    preview_available: bool,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanArchiveReceipt {
    operation: String,
    digest: String,
    card: String,
    #[specta(type = specta_typescript::Number)]
    run: u64,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum KanbanExecutionRequest {
    Preview {
        workspace_id: String,
        board: String,
        native_id: String,
        run_id: String,
        attempt: u32,
    },
    Retry {
        workspace_id: String,
        board: String,
        native_id: String,
        run_id: String,
    },
    OpenPreview {
        workspace_id: String,
        board: String,
        native_id: String,
        run_id: String,
    },
    ClosePreview {
        workspace_id: String,
        board: String,
        native_id: String,
        run_id: String,
        preview_id: String,
    },
    Archive {
        workspace_id: String,
        board: String,
        native_id: String,
        run_id: String,
        submission_id: String,
    },
    Stop {
        workspace_id: String,
        board: String,
        native_id: String,
        run_id: String,
        submission_id: String,
    },
    Message {
        workspace_id: String,
        board: String,
        native_id: String,
        run_id: String,
        submission_id: String,
        message: String,
    },
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum KanbanExecutionReceipt {
    Preview { png_base64: String },
    Retry,
    OpenPreview { preview_id: String },
    ClosePreview,
    Archive { request_id: String },
    Stop { request_id: String },
    Message { request_id: String },
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanForecastEdit {
    workspace_id: String,
    board: String,
    expected_revision: u32,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KanbanForecastRequest {
    workspace_id: String,
    board: String,
    card_id: String,
    expected_revision: u32,
    request_id: String,
    basis: String,
    ranges: KanbanForecastRanges,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KanbanForecastRanges {
    active_minutes: KanbanForecastRange,
    elapsed_minutes: KanbanForecastRange,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_tokens: Option<KanbanForecastRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_tokens: Option<KanbanForecastRange>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(deny_unknown_fields)]
struct KanbanForecastRange {
    low: f64,
    high: f64,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanForecastReceipt {
    native_id: String,
    revision: u32,
}

#[derive(Debug, Serialize, Deserialize, Type)]
pub(crate) struct KanbanEstimateSection {
    pub(crate) heading: String,
    pub(crate) rows: Vec<KanbanEstimateRow>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
pub(crate) struct KanbanEstimateRow {
    pub(crate) label: String,
    pub(crate) value: String,
}

#[derive(Debug, Deserialize, Serialize, Type)]
pub(crate) struct KanbanProvider {
    pub(crate) available: bool,
    pub(crate) reason: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
pub(crate) struct KanbanBoard {
    pub(crate) tasks: Vec<KanbanTask>,
    pub(crate) provider: KanbanProvider,
    #[serde(
        rename = "selectedWorkspaceId",
        skip_serializing_if = "Option::is_none"
    )]
    selected_workspace_id: Option<String>,
    #[serde(rename = "firstTicket", skip_serializing_if = "Option::is_none")]
    first_ticket: Option<FirstTicket>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FirstTicket {
    workspace_id: String,
    board: String,
    receipt_id: String,
    request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    native_id: Option<String>,
}

#[derive(Debug, Serialize, Type)]
#[serde(tag = "kind", content = "details", rename_all = "snake_case")]
pub(crate) enum KanbanError {
    Host(IpcError),
    SetupRequired,
    OperatorRequired,
    ScopeUnavailable,
    InvalidIssue,
    InvalidForecast,
    ForecastStale,
    IssueNotFound,
    ProviderDenied,
    BoardUnavailable,
    BrowserUnavailable,
    TicketExecutionUnavailable,
    PreviewBrowserUnavailable,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(
    tag = "provider",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum IntakeSource {
    Github {
        site: String,
        repository: String,
        issue_number: IssueNumber,
    },
    Jira {
        site: String,
        project_id: String,
        issue_key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        connection: Option<crate::models::jira_investigation::JiraConnection>,
    },
}

impl IntakeSource {
    fn existing_atlassian_sign_in(&self) -> bool {
        matches!(
            self,
            Self::Jira {
                connection: Some(crate::models::jira_investigation::JiraConnection::AtlassianMcp),
                ..
            }
        )
    }
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImportTarget {
    workspace_id: String,
    source: IntakeSource,
}

impl ImportTarget {
    pub(crate) fn existing_atlassian_sign_in(&self) -> bool {
        self.source.existing_atlassian_sign_in()
    }
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportPreview {
    url: String,
    issue_id: String,
    title: String,
    explicit: Vec<String>,
    inferred: Vec<String>,
    missing: Vec<String>,
    revision: String,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HeldIntakeRequest {
    workspace_id: String,
    request_id: String,
    title: String,
    requirements: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<IntakeSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_run: Option<bool>,
}

impl HeldIntakeRequest {
    pub(crate) fn existing_atlassian_sign_in(&self) -> bool {
        self.source
            .as_ref()
            .is_some_and(IntakeSource::existing_atlassian_sign_in)
    }
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HeldRecoveryRequest {
    action: HeldRecoveryAction,
    workspace_id: String,
    request_id: String,
    digest: String,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum HeldRecoveryAction {
    Recover,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FirstTicketRecoveryRequest {
    action: FirstTicketRecoveryAction,
    workspace_id: String,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FirstTicketRecoveryAction {
    ResumeFirstTicket,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(untagged)]
pub(crate) enum HeldIntakeOperation {
    Recovery(HeldRecoveryRequest),
    FirstTicketRecovery(FirstTicketRecoveryRequest),
    Submit(HeldIntakeRequest),
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HeldTicket {
    board: String,
    native_id: String,
    task_id: String,
}

#[derive(Debug, Deserialize, Serialize, Type)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum HeldReceipt {
    Pending {
        receipt_id: String,
    },
    Saved {
        receipt_id: String,
        open_ticket: HeldTicket,
    },
}

impl From<IpcError> for KanbanError {
    fn from(error: IpcError) -> Self {
        Self::Host(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_str, json, to_value};

    #[test]
    fn issue_numbers_keep_the_full_exact_node_range() {
        for value in ["1", "4294967296", "9007199254740991"] {
            let number = from_str::<IssueNumber>(value).unwrap();
            assert_eq!(number.to_string(), value);
            assert_eq!(serde_json::to_string(&number).unwrap(), value);
        }
        for value in [
            "0",
            "-1",
            "5.5",
            "9007199254740992",
            "18446744073709551615",
            "\"42\"",
        ] {
            assert!(from_str::<IssueNumber>(value).is_err());
        }
    }

    #[test]
    fn board_projection_reads_the_existing_node_shape_and_exports_nulls() {
        let board: KanbanBoard = serde_json::from_value(json!({
            "tasks": [{
                "nativeId": "t_01234567", "task": { "schemaVersion": 1, "id": "task_1", "title": "Task" },
                "status": "ready", "assignee": null,
                "links": [{ "provider": "github", "repository": "fixture/project", "number": 42 }]
            }],
            "provider": { "available": true }
        })).unwrap();
        let wire = to_value(board).unwrap();
        assert_eq!(wire["tasks"][0]["assignee"], json!(null));
        assert_eq!(wire["tasks"][0]["links"][0]["number"], json!(42));
        assert_eq!(wire["provider"]["reason"], json!(null));
    }
}
