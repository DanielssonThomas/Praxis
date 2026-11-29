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
    #[cfg(all(windows, target_arch = "x86_64"))]
    {
        use std::time::Duration;
        use tauri::utils::{config::BundleType, platform::bundle_type};
        use tauri_plugin_updater::{Config, UpdaterExt};

        let Some(config) = app.config().plugins.0.get("updater") else {
            return Err(update::unsupported());
        };
        if bundle_type() != Some(BundleType::Nsis) {
            return Err(update::unsupported());
        }
        let config: Config =
            serde_json::from_value(config.clone()).map_err(|_| update::check_error())?;
        let [feed] = config.endpoints.as_slice() else {
            return Err(update::check_error());
        };
        if !config.require_signed_version || config.allow_downgrades {
            return Err(update::check_error());
        }
        let updater = app
            .updater_builder()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|_| update::check_error())?;
        let version = app.package_info().version.to_string();
        update::apply(updater, feed, version, &streams, |stage| {
            let _ = progress.send(stage);
        })
        .await
    }
    #[cfg(not(all(windows, target_arch = "x86_64")))]
    {
        let _ = (app, streams, progress);
        Err(update::unsupported())
    }
}
