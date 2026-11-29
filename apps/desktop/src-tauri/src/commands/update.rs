use crate::models::update::{DesktopUpdateProgress, DesktopUpdateResult};
use crate::models::workflow_error::WorkflowError;
use crate::services::update;
use crate::state::manager_stream::ManagerStreams;
use tauri::{AppHandle, State, ipc::Channel};

#[tauri::command]
#[specta::specta]
pub(crate) async fn update_desktop(
    app: AppHandle,
    streams: State<'_, ManagerStreams>,
    progress: Channel<DesktopUpdateProgress>,
) -> Result<DesktopUpdateResult, WorkflowError> {
    update::apply(&app, &streams, |stage| {
        let _ = progress.send(stage);
    })
    .await
}
