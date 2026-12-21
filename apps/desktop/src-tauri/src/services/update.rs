use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};

#[cfg(any(test, all(windows, target_arch = "x86_64")))]
use crate::models::update::DesktopUpdateTarget;
use sha2::{Digest, Sha256};

pub(crate) fn executable_sha256() -> std::io::Result<String> {
    let mut file = std::fs::File::open(std::env::current_exe()?)?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

// Match only manifests produced by windows-preview.mjs. Never render remote notes.
#[cfg(any(test, all(windows, target_arch = "x86_64")))]
fn target(version: &str, notes: &str) -> Option<DesktopUpdateTarget> {
    let (build, attempt) = version.strip_prefix("0.1.1-preview.")?.split_once('.')?;
    let decimal = |value: &str| !value.is_empty() && value.bytes().all(|c| c.is_ascii_digit());
    if version.len() > 64
        || !decimal(build)
        || (build.starts_with('0') && build != "0")
        || !decimal(attempt)
        || attempt.starts_with('0')
    {
        return None;
    }
    let (revision, hash) = notes
        .strip_prefix(&format!(
            "Windows x64 preview {version}\n\nSource revision `"
        ))?
        .strip_suffix("`.")?
        .split_once("`\n\nInstaller SHA-256 `")?;
    let hex = |s: &str, n: usize| {
        s.len() == n
            && s.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    };
    (hex(revision, 40) && hex(hash, 64)).then(|| DesktopUpdateTarget {
        version: version.to_owned(),
        revision: revision.to_owned(),
        installer_sha256: hash.to_owned(),
    })
}

#[cfg(any(test, all(windows, target_arch = "x86_64")))]
fn verify_package(review: &DesktopUpdateTarget, bytes: &[u8]) -> Result<(), WorkflowError> {
    if format!("{:x}", Sha256::digest(bytes)) != review.installer_sha256 {
        return Err(WorkflowError::new(
            WorkflowErrorCode::Denied,
            "The installer does not match the reviewed SHA-256. Check for updates again.",
        ));
    }
    Ok(())
}

#[cfg(all(windows, target_arch = "x86_64"))]
pub(crate) async fn check(
    updater: &tauri_plugin_updater::Updater,
    feed: &reqwest::Url,
) -> Result<Option<(tauri_plugin_updater::Update, DesktopUpdateTarget)>, WorkflowError> {
    let Some(update) = updater.check().await.map_err(|_| check_error())? else {
        return Ok(None);
    };
    let review = target(&update.version, update.body.as_deref().unwrap_or_default())
        .ok_or_else(check_error)?;
    let expected = feed
        .join(&format!("Praxis_{}_x64-setup.exe", update.version))
        .map_err(|_| check_error())?;
    if update.download_url != expected {
        return Err(check_error());
    }
    Ok(Some((update, review)))
}

#[cfg(all(windows, target_arch = "x86_64"))]
pub(crate) async fn apply(
    updater: tauri_plugin_updater::Updater,
    feed: &reqwest::Url,
    current_version: String,
    expected: Option<DesktopUpdateTarget>,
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
    let Some((update, review)) = check(&updater, feed).await? else {
        if expected.is_some() {
            return Err(check_error());
        }
        return Ok(DesktopUpdateResult {
            version: current_version,
        });
    };
    if expected
        .as_ref()
        .is_some_and(|expected| expected != &review)
    {
        return Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "The Windows preview changed. Check the update again before installing.",
        ));
    }
    let version = update.version.clone();
    publish(DesktopUpdateProgress::Downloading {
        version: version.clone(),
    });
    let package = update
        .download(|_, _| {}, || {})
        .await
        .map_err(download_error)?;
    verify_package(&review, &package)?;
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

pub(crate) fn check_error() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Unavailable,
        "Could not check the Windows preview. Try /update again.",
    )
}

#[cfg(all(windows, target_arch = "x86_64"))]
fn download_error(error: tauri_plugin_updater::Error) -> WorkflowError {
    use tauri_plugin_updater::Error;

    match error {
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => WorkflowError::new(
            WorkflowErrorCode::Denied,
            "The Praxis preview failed signature verification.",
        ),
        _ => WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Could not download the Windows preview. Try /update again.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_matching_preview_and_download_can_be_installed() {
        let version = "0.1.1-preview.9.1";
        let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let revision = "a".repeat(40);
        let notes = format!(
            "Windows x64 preview {version}\n\nSource revision `{revision}`\n\nInstaller SHA-256 `{hash}`."
        );
        let Some(review) = target(version, &notes) else {
            panic!("matching preview missing")
        };
        assert_eq!(review.installer_sha256, hash);
        assert!(verify_package(&review, b"abc").is_ok());
        assert!(verify_package(&review, b"abd").is_err());
        assert!(target("0.1.1-preview.9.2", &notes).is_none());
        assert!(target(version, &notes.replace(hash, "private")).is_none());
        assert!(target(version, &notes.replace(&revision, "../wrong")).is_none());
        assert!(target(version, &format!("{notes} unexpected")).is_none());
        for malformed in [
            "0.1.1-preview.00.1",
            "0.1.1-preview.0.0",
            "0.1.1-preview.1.2.3",
            "0.1.1",
        ] {
            assert!(target(malformed, &notes.replace(version, malformed)).is_none());
        }
    }
}
