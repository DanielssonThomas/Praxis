use crate::models::settings::{DisplayTheme, PortableSettings};
use crate::models::workflow_error::WorkflowError;
use crate::services::host_http::HostClient;
use crate::services::settings;
use crate::state::host::ManagedHost;
use tauri::State;

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_settings(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
) -> Result<PortableSettings, WorkflowError> {
    settings::read(&client, &host).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn save_settings(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    settings: PortableSettings,
) -> Result<PortableSettings, WorkflowError> {
    settings::save(&client, &host, settings).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn save_display_theme(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    theme: DisplayTheme,
) -> Result<DisplayTheme, WorkflowError> {
    settings::save_theme(&client, &host, theme).await
}
