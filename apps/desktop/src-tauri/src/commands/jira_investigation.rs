use crate::models::jira_investigation::{JiraDecision, JiraInvestigation, JiraRun};
use crate::models::provider_investigation::InvestigationRevoke;
use crate::models::workflow_error::WorkflowError;
use crate::services::host_http::HostClient;
use crate::services::provider_investigation::{self, JiraInvestigationOperation};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use tauri::State;

#[tauri::command]
#[specta::specta]
pub(crate) async fn unlock_jira_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    credential: String,
) -> Result<JiraInvestigation, WorkflowError> {
    provider_investigation::unlock_jira(&client, &host, &sessions, &credential).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_jira_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<JiraInvestigation, WorkflowError> {
    provider_investigation::execute_jira(
        &client,
        &host,
        &sessions,
        JiraInvestigationOperation::Read,
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn decide_jira_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    decision: JiraDecision,
) -> Result<JiraInvestigation, WorkflowError> {
    provider_investigation::execute_jira(
        &client,
        &host,
        &sessions,
        JiraInvestigationOperation::Decide(decision),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn revoke_jira_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    revocation: InvestigationRevoke,
) -> Result<JiraInvestigation, WorkflowError> {
    provider_investigation::execute_jira(
        &client,
        &host,
        &sessions,
        JiraInvestigationOperation::Revoke(revocation),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn run_jira_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    run: JiraRun,
) -> Result<JiraInvestigation, WorkflowError> {
    provider_investigation::execute_jira(
        &client,
        &host,
        &sessions,
        JiraInvestigationOperation::Investigate(run),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn set_jira_mirror_enabled(
    enabled: bool,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<JiraInvestigation, WorkflowError> {
    provider_investigation::execute_jira(
        &client,
        &host,
        &sessions,
        JiraInvestigationOperation::SetJiraMirror(enabled),
    )
    .await
}
