use crate::models::kanban::{
    KanbanBoard, KanbanError, KanbanExecutionReceipt, KanbanExecutionRequest,
    KanbanForecastReceipt, KanbanForecastRequest, KanbanIssueTarget, KanbanLinkReceipt,
};
use crate::services::host_http::HostClient;
use crate::services::kanban::{KanbanService, open_issue_in_browser};
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use std::time::Duration;
use tauri::State;

const SCOPE: &str = "kanban";
const JIRA_VERIFICATION_TIMEOUT: Duration = Duration::from_secs(28);
const JIRA_HELD_CREATION_TIMEOUT: Duration = Duration::from_secs(36);

use crate::models::kanban::{HeldIntakeOperation, HeldReceipt, ImportPreview, ImportTarget};

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_import_preview(
    target: ImportTarget,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<ImportPreview, KanbanError> {
    let timeout = target
        .existing_atlassian_sign_in()
        .then_some(JIRA_VERIFICATION_TIMEOUT);
    KanbanService::new(&client, &host)
        .post_intake(
            sessions.get(SCOPE),
            "/api/kanban/import-preview",
            target,
            2 * 1024 * 1024,
            timeout,
        )
        .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_intake(
    request: HeldIntakeOperation,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<HeldReceipt, KanbanError> {
    let (path, timeout) = match &request {
        HeldIntakeOperation::Recovery(_) => (
            "/api/kanban/intake-recovery",
            Some(JIRA_VERIFICATION_TIMEOUT),
        ),
        HeldIntakeOperation::FirstTicketRecovery(_) => ("/api/kanban/intake-recovery", None),
        HeldIntakeOperation::Submit(submission) => (
            "/api/kanban/intake",
            submission
                .existing_atlassian_sign_in()
                .then_some(JIRA_HELD_CREATION_TIMEOUT),
        ),
    };
    KanbanService::new(&client, &host)
        .post_intake(sessions.get(SCOPE), path, request, 2048, timeout)
        .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_save_forecast(
    request: KanbanForecastRequest,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<KanbanForecastReceipt, KanbanError> {
    KanbanService::new(&client, &host)
        .save_forecast(sessions.get(SCOPE), request)
        .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_ticket_execution(
    request: KanbanExecutionRequest,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<KanbanExecutionReceipt, KanbanError> {
    KanbanService::new(&client, &host)
        .ticket_execution(sessions.get(SCOPE), request)
        .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_list(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<KanbanBoard, KanbanError> {
    let result = KanbanService::new(&client, &host)
        .list(sessions.get(SCOPE))
        .await;
    if matches!(result, Err(KanbanError::OperatorRequired)) {
        sessions.clear(SCOPE);
    }
    result
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_unlock(
    credential: String,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<KanbanBoard, KanbanError> {
    let authorization = sessions
        .resolve(&credential)
        .ok_or(KanbanError::OperatorRequired)?;
    drop(credential);
    let board = KanbanService::new(&client, &host)
        .list(Some(authorization.clone()))
        .await?;
    sessions.remember(SCOPE, authorization);
    Ok(board)
}

#[tauri::command]
#[specta::specta]
pub(crate) fn kanban_lock(sessions: State<'_, OperatorSessions>) {
    sessions.clear(SCOPE);
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_link_issue(
    target: KanbanIssueTarget,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<KanbanLinkReceipt, KanbanError> {
    KanbanService::new(&client, &host)
        .link(sessions.get(SCOPE), target)
        .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn kanban_open_issue(
    target: KanbanIssueTarget,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<(), KanbanError> {
    let url = KanbanService::new(&client, &host)
        .verified_url(sessions.get(SCOPE), &target)
        .await?;
    tauri::async_runtime::spawn_blocking(move || open_issue_in_browser(url))
        .await
        .map_err(|_| KanbanError::BrowserUnavailable)?
}
