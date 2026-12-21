use crate::models::overview::{
    DailyDispatchReceipt, DailyDispatchRequest, DailyPlanView, OverviewPageRequest,
    OverviewPreference, OverviewPreferenceReceipt, OverviewProjection,
};
use crate::models::session_control::{SessionControl, SessionControlRequest};
use crate::models::workflow_error::WorkflowError;
use crate::services::{host_http::HostClient, overview, session_control};
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use tauri::State;

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_daily_plan(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    from_manager: bool,
) -> Result<DailyPlanView, WorkflowError> {
    overview::daily_plan(&client, &host, &sessions, from_manager).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn request_daily_dispatch(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    from_manager: bool,
    request: DailyDispatchRequest,
) -> Result<DailyDispatchReceipt, WorkflowError> {
    overview::request_daily_dispatch(&client, &host, &sessions, from_manager, &request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn unlock_overview(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    token: String,
) -> Result<OverviewProjection, WorkflowError> {
    overview::unlock(&client, &host, &sessions, &token).await
}

#[tauri::command]
#[specta::specta]
pub(crate) fn lock_overview(sessions: State<'_, OperatorSessions>) {
    sessions.clear(overview::SCOPE);
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_overview(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    request: Option<OverviewPageRequest>,
) -> Result<OverviewProjection, WorkflowError> {
    overview::read(&client, &host, &sessions, request.as_ref()).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn change_overview_preference(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    request: OverviewPreference,
) -> Result<OverviewPreferenceReceipt, WorkflowError> {
    overview::change_preference(&client, &host, &sessions, &request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn control_session(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    request: SessionControlRequest,
) -> Result<SessionControl, WorkflowError> {
    session_control::operate(&client, &host, &sessions, &request).await
}
