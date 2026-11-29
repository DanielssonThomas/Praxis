use serde::Serialize;
use specta::Type;

#[derive(Serialize, Type)]
pub(crate) struct DesktopUpdateResult {
    pub(crate) version: String,
}

#[cfg_attr(not(all(windows, target_arch = "x86_64")), allow(dead_code))]
#[derive(Serialize, Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum DesktopUpdateProgress {
    Downloading { version: String },
    Installing { version: String },
}
