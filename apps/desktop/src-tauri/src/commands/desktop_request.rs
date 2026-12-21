use crate::models::desktop_request::{DesktopRequestResponse, DesktopRequestReview};
use crate::models::workflow_error::WorkflowError;
use crate::services::{desktop_request, host_http::HostClient};
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use tauri::{State, WebviewWindow};

#[tauri::command]
#[specta::specta]
pub(crate) async fn review_desktop_request(
    window: WebviewWindow,
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    operation: DesktopRequestReview,
) -> Result<DesktopRequestResponse, WorkflowError> {
    if window.label() != "main" {
        return Err(desktop_request::denied());
    }
    desktop_request::review(&client, &host, &sessions, &operation).await
}
