use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Clone, PartialEq, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DesktopUpdateTarget {
    pub(crate) version: String,
    pub(crate) revision: String,
    pub(crate) installer_sha256: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DesktopUpdateState {
    Current,
    Available,
    Unsupported,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DesktopUpdateInspection {
    pub(crate) installed_version: String,
    pub(crate) executable_sha256: String,
    pub(crate) state: DesktopUpdateState,
    pub(crate) target: Option<DesktopUpdateTarget>,
}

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
