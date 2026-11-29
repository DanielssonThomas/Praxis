use crate::models::provider_investigation::{
    InvestigationDecision, InvestigationRevoke, InvestigationRun, ProviderInvestigation,
};
use crate::models::workflow_error::WorkflowError;
use crate::services::host_http::HostClient;
use crate::services::provider_investigation::{self, InvestigationOperation};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use tauri::State;

#[tauri::command]
#[specta::specta]
pub(crate) async fn unlock_provider_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    credential: String,
) -> Result<ProviderInvestigation, WorkflowError> {
    provider_investigation::unlock(&client, &host, &sessions, &credential).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_provider_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<ProviderInvestigation, WorkflowError> {
    provider_investigation::execute(&client, &host, &sessions, InvestigationOperation::Read).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn decide_provider_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    decision: InvestigationDecision,
) -> Result<ProviderInvestigation, WorkflowError> {
    provider_investigation::execute(
        &client,
        &host,
        &sessions,
        InvestigationOperation::Decide(decision),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn revoke_provider_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    revocation: InvestigationRevoke,
) -> Result<ProviderInvestigation, WorkflowError> {
    provider_investigation::execute(
        &client,
        &host,
        &sessions,
        InvestigationOperation::Revoke(revocation),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn run_provider_investigation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    run: InvestigationRun,
) -> Result<ProviderInvestigation, WorkflowError> {
    provider_investigation::execute(
        &client,
        &host,
        &sessions,
        InvestigationOperation::Investigate(run),
    )
    .await
}
