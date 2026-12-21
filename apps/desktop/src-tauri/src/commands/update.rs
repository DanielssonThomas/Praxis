use crate::models::update::{
    DesktopUpdateInspection, DesktopUpdateProgress, DesktopUpdateResult, DesktopUpdateState,
    DesktopUpdateTarget,
};
use crate::models::workflow_error::WorkflowError;
use crate::services::update;
use crate::state::manager_stream::ManagerStreams;
use tauri::{AppHandle, State, ipc::Channel};

#[cfg(all(windows, target_arch = "x86_64"))]
fn configured(
    app: &AppHandle,
) -> Result<Option<(tauri_plugin_updater::Updater, reqwest::Url)>, WorkflowError> {
    use std::time::Duration;
    use tauri::utils::{config::BundleType, platform::bundle_type};
    use tauri_plugin_updater::{Config, UpdaterExt};

    let Some(config) = app.config().plugins.0.get("updater") else {
        return Ok(None);
    };
    if bundle_type() != Some(BundleType::Nsis) {
        return Ok(None);
    }
    let config: Config =
        serde_json::from_value(config.clone()).map_err(|_| update::check_error())?;
    let [feed] = config.endpoints.as_slice() else {
        return Err(update::check_error());
    };
    if !config.require_signed_version || config.allow_downgrades || feed.scheme() != "https" {
        return Err(update::check_error());
    }
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| update::check_error())?;
    Ok(Some((updater, feed.clone())))
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn check_desktop_update(
    app: AppHandle,
) -> Result<DesktopUpdateInspection, WorkflowError> {
    let executable_sha256 = tauri::async_runtime::spawn_blocking(update::executable_sha256)
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(update::check_error)?;
    #[cfg(all(windows, target_arch = "x86_64"))]
    let (state, target) = match configured(&app) {
        Ok(Some((updater, feed))) => match update::check(&updater, &feed).await {
            Ok(Some((_, target))) => (DesktopUpdateState::Available, Some(target)),
            Ok(None) => (DesktopUpdateState::Current, None),
            Err(_) => (DesktopUpdateState::Unavailable, None),
        },
        Ok(None) => (DesktopUpdateState::Unsupported, None),
        Err(_) => (DesktopUpdateState::Unavailable, None),
    };
    #[cfg(not(all(windows, target_arch = "x86_64")))]
    let (state, target) = (DesktopUpdateState::Unsupported, None);
    Ok(DesktopUpdateInspection {
        installed_version: app.package_info().version.to_string(),
        executable_sha256,
        state,
        target,
    })
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn update_desktop(
    app: AppHandle,
    streams: State<'_, ManagerStreams>,
    progress: Channel<DesktopUpdateProgress>,
    expected: Option<DesktopUpdateTarget>,
) -> Result<DesktopUpdateResult, WorkflowError> {
    #[cfg(all(windows, target_arch = "x86_64"))]
    {
        let (updater, feed) = configured(&app)?.ok_or_else(update::unsupported)?;
        let version = app.package_info().version.to_string();
        update::apply(updater, &feed, version, expected, &streams, |stage| {
            let _ = progress.send(stage);
        })
        .await
    }
    #[cfg(not(all(windows, target_arch = "x86_64")))]
    {
        let _ = (app, streams, progress, expected);
        Err(update::unsupported())
    }
}
