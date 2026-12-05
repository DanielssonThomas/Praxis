use crate::models::manager_briefing::{BriefingConfirmation, BriefingReceipt, ManagerBriefing};
use crate::models::workflow_error::WorkflowError;
use crate::services::host_http::HostClient;
use crate::services::manager_briefing;
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use tauri::State;

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_manager_briefing(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
) -> Result<ManagerBriefing, WorkflowError> {
    manager_briefing::read_manager_briefing(&client, &host, &sessions).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn confirm_manager_briefing(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    request: BriefingConfirmation,
) -> Result<BriefingReceipt, WorkflowError> {
    manager_briefing::confirm_manager_briefing(&client, &host, &sessions, request).await
}
