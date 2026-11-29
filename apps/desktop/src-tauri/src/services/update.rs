use crate::models::update::{DesktopUpdateProgress, DesktopUpdateResult};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::state::manager_stream::ManagerStreams;
use tauri::AppHandle;

#[cfg(all(windows, target_arch = "x86_64"))]
pub(crate) async fn apply(
    app: &AppHandle,
    streams: &ManagerStreams,
    publish: impl Fn(DesktopUpdateProgress),
) -> Result<DesktopUpdateResult, WorkflowError> {
    use std::time::Duration;
    use tauri::utils::{config::BundleType, platform::bundle_type};
    use tauri_plugin_updater::{Config, UpdaterExt};

    let Some(config) = app.config().plugins.0.get("updater") else {
        return Err(unsupported());
    };
    if bundle_type() != Some(BundleType::Nsis) {
        return Err(unsupported());
    }
    let config: Config = serde_json::from_value(config.clone()).map_err(|_| check_error())?;
    let [feed] = config.endpoints.as_slice() else {
        return Err(check_error());
    };
    if !config.require_signed_version || config.allow_downgrades {
        return Err(check_error());
    }
    let _reservation = streams.claim_update().ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Busy,
            "Wait for the current Manager turn or update to finish.",
        )
    })?;
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| check_error())?;
    let Some(update) = updater.check().await.map_err(|_| check_error())? else {
        return Ok(DesktopUpdateResult {
            version: app.package_info().version.to_string(),
        });
    };
    let expected = feed
        .join(&format!("Praxis_{}_x64-setup.exe", update.version))
        .map_err(|_| check_error())?;
    if update.download_url != expected {
        return Err(check_error());
    }
    let version = update.version.clone();
    publish(DesktopUpdateProgress::Downloading {
        version: version.clone(),
    });
    let package = update
        .download(|_, _| {}, || {})
        .await
        .map_err(download_error)?;
    publish(DesktopUpdateProgress::Installing { version });
    update.install(package).map_err(|_| {
        WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Could not start the Praxis installer. Try /update again.",
        )
    })?;
    Ok(DesktopUpdateResult {
        version: app.package_info().version.to_string(),
    })
}

#[cfg(not(all(windows, target_arch = "x86_64")))]
pub(crate) async fn apply(
    _app: &AppHandle,
    _streams: &ManagerStreams,
    _publish: impl Fn(DesktopUpdateProgress),
) -> Result<DesktopUpdateResult, WorkflowError> {
    Err(unsupported())
}

fn unsupported() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Unavailable,
        "/update is available in the installed Windows x64 preview.",
    )
}

#[cfg(all(windows, target_arch = "x86_64"))]
fn check_error() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Unavailable,
        "Could not check the Windows preview. Try /update again.",
    )
}

#[cfg(all(windows, target_arch = "x86_64"))]
fn download_error(error: tauri_plugin_updater::Error) -> WorkflowError {
    use tauri_plugin_updater::Error;

    let message = match error {
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => "The Praxis preview failed signature verification.",
        _ => "Could not download the Windows preview. Try /update again.",
    };
    WorkflowError::new(WorkflowErrorCode::Unavailable, message)
}
