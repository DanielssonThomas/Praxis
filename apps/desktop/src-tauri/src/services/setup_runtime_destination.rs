use crate::models::ipc_error::{IpcError, IpcErrorCode};
use crate::models::setup::HermesWorkerDestinationReview;
use serde::Deserialize;
use std::fs::File;
use std::path::{Path, PathBuf};

pub(super) struct RuntimeDestinationDraft {
    directory: PathBuf,
    archive_directory: Option<PathBuf>,
    approval: String,
}

#[derive(Deserialize)]
pub(super) struct RuntimeArchiveReview {
    review: Option<HermesWorkerDestinationReview>,
    problem: Option<RuntimeArchiveReviewProblem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum RuntimeArchiveReviewProblem {
    MissingArchive,
    InvalidArchive,
    OverlappingFolders,
    Unavailable,
}

pub(super) enum RuntimeFolderReview<'a> {
    Destination,
    Archives { approval: &'a str },
}

impl RuntimeArchiveReview {
    pub(super) fn into_review(self) -> Result<HermesWorkerDestinationReview, IpcError> {
        self.review.ok_or_else(|| {
            IpcError::new(
                IpcErrorCode::SetupFailed,
                match self.problem {
                    Some(RuntimeArchiveReviewProblem::MissingArchive) => {
                        "The archive folder must contain hermes.tar.gz, uv.zip and python.tar.gz."
                    }
                    Some(RuntimeArchiveReviewProblem::InvalidArchive) => {
                        "A local release archive did not match its pinned checksum."
                    }
                    Some(RuntimeArchiveReviewProblem::OverlappingFolders) => {
                        "Choose separate folders for the local archives and runtime destination."
                    }
                    _ => "Praxis could not verify the local archive folder.",
                },
            )
        })
    }
}

impl RuntimeDestinationDraft {
    pub(super) fn hold(&self, approval: &str) -> Result<Vec<File>, IpcError> {
        if self.approval != approval {
            return Err(unverified_folder());
        }
        let mut folders = hold_runtime_folder(&self.directory)?;
        if let Some(archive_directory) = &self.archive_directory {
            folders.extend(hold_runtime_folder(archive_directory)?);
        }
        Ok(folders)
    }
}

pub(super) fn review_runtime_folders(
    current: &mut Option<RuntimeDestinationDraft>,
    directory: &str,
    archive_for: Option<&str>,
    review: impl FnOnce(RuntimeFolderReview<'_>) -> Result<HermesWorkerDestinationReview, IpcError>,
) -> Result<HermesWorkerDestinationReview, IpcError> {
    let path = PathBuf::from(directory);
    let _folder = hold_runtime_folder(&path)?;
    let (review, directory, archive_directory) = if let Some(approval) = archive_for {
        let destination = current
            .as_ref()
            .filter(|draft| draft.approval == approval)
            .map(|draft| draft.directory.clone())
            .ok_or_else(unverified_folder)?;
        let _destination_folder = hold_runtime_folder(&destination)?;
        (
            review(RuntimeFolderReview::Archives { approval })?,
            destination,
            Some(path),
        )
    } else {
        (review(RuntimeFolderReview::Destination)?, path, None)
    };
    *current = review
        .approval
        .as_ref()
        .map(|approval| RuntimeDestinationDraft {
            directory,
            archive_directory,
            approval: approval.clone(),
        });
    Ok(review)
}

pub(super) fn unverified_folder() -> IpcError {
    IpcError::new(
        IpcErrorCode::SetupFailed,
        "Choose a physical folder on a local fixed drive before approving runtime staging.",
    )
}

#[cfg(windows)]
pub(super) fn hold_runtime_folder(path: &Path) -> Result<Vec<File>, IpcError> {
    use std::fs::OpenOptions;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
        GetDriveTypeW,
    };

    const DRIVE_FIXED: u32 = 3;
    if !path.is_absolute() {
        return Err(unverified_folder());
    }
    let parents: Vec<_> = path.ancestors().collect();
    let root = parents.last().ok_or_else(unverified_folder)?;
    let drive: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
    // The local drive string is owned and null-terminated for the duration of this call.
    if unsafe { GetDriveTypeW(drive.as_ptr()) } != DRIVE_FIXED {
        return Err(unverified_folder());
    }
    // File handles without delete sharing keep the selected directory and its parents
    // from being moved while the approved installer uses that path.
    parents
        .into_iter()
        .rev()
        .map(|parent| {
            let file = OpenOptions::new()
                .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(parent)
                .map_err(|_| unverified_folder())?;
            let metadata = file.metadata().map_err(|_| unverified_folder())?;
            if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            {
                return Err(unverified_folder());
            }
            Ok(file)
        })
        .collect()
}

#[cfg(not(windows))]
pub(super) fn hold_runtime_folder(_path: &Path) -> Result<Vec<File>, IpcError> {
    Err(unverified_folder())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn a_reviewed_folder_cannot_move_while_held() {
        let fixture = tempfile::tempdir().expect("create isolated runtime storage fixture");
        let chosen = fixture.path().join("chosen");
        let renamed = fixture.path().join("renamed");
        std::fs::create_dir(&chosen).expect("create selected folder");
        let handles = hold_runtime_folder(&chosen).expect("hold the reviewed local folder");
        assert!(std::fs::rename(&chosen, &renamed).is_err());
        assert!(chosen.is_dir());
        drop(handles);
        std::fs::rename(&chosen, &renamed)
            .expect("rename works after the approval releases its handles");
    }
}
