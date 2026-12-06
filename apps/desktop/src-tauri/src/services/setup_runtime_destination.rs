use crate::models::ipc_error::{IpcError, IpcErrorCode};
use std::fs::File;
use std::path::Path;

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
