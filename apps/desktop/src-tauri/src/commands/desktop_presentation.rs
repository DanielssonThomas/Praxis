use crate::models::desktop_presentation::{PresentationOperation, PresentationState};
use crate::models::workflow_error::WorkflowError;
use crate::services::{desktop_presentation, host_http::HostClient};
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use tauri::{State, WebviewWindow};

#[tauri::command]
#[specta::specta]
pub(crate) async fn exchange_desktop_presentation(
    window: WebviewWindow,
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    operation: PresentationOperation,
) -> Result<PresentationState, WorkflowError> {
    if window.label() != "main" {
        return Err(desktop_presentation::denied());
    }
    desktop_presentation::exchange(&client, &host, &sessions, &operation).await
}
