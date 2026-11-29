use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};

#[cfg(all(windows, target_arch = "x86_64"))]
pub(crate) async fn apply(
    updater: tauri_plugin_updater::Updater,
    feed: &reqwest::Url,
    current_version: String,
    streams: &crate::state::manager_stream::ManagerStreams,
    publish: impl Fn(crate::models::update::DesktopUpdateProgress),
) -> Result<crate::models::update::DesktopUpdateResult, WorkflowError> {
    use crate::models::update::{DesktopUpdateProgress, DesktopUpdateResult};

    let _reservation = streams.claim_update().ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Busy,
            "Wait for the current Manager turn or update to finish.",
        )
    })?;
    let Some(update) = updater.check().await.map_err(|_| check_error())? else {
        return Ok(DesktopUpdateResult {
            version: current_version,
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
        version: current_version,
    })
}

pub(crate) fn unsupported() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Unavailable,
        "/update is available in the installed Windows x64 preview.",
    )
}

#[cfg(all(windows, target_arch = "x86_64"))]
pub(crate) fn check_error() -> WorkflowError {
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
