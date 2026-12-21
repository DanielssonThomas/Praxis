use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OverviewPreference {
    workspace_id: String,
    request_id: String,
    revision: u32,
    evidence: String,
    dismissed: bool,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewReplacement {
    session_id: String,
    run_id: String,
    page: u32,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct OverviewPreferenceReceipt {
    changed: bool,
}
