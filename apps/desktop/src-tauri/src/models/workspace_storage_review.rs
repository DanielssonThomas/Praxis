use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum WorkspaceStorageReviewRequest {
    Read,
    Decide { decision: StorageReviewDecision },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StorageReviewDecision {
    pub(crate) workspace_id: String,
    pub(crate) receipt_id: String,
    pub(crate) digest: String,
    pub(crate) choice: StorageReviewChoice,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StorageReviewChoice {
    Approve,
    Deny,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkspaceStorageReviewView {
    pub(crate) workspace_id: String,
    pub(crate) receipts: Vec<StorageReviewReceipt>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StorageReviewReceipt {
    pub(crate) workspace_id: String,
    pub(crate) receipt_id: String,
    pub(crate) requested_by: String,
    pub(crate) digest: String,
    pub(crate) requested_at: String,
    pub(crate) state: StorageReviewState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) observation: Option<StorageReviewObservation>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StorageReviewState {
    Pending,
    Observing,
    Observed,
    Denied,
    Changed,
    Interrupted,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StorageReviewObservation {
    pub(crate) scan_id: String,
    pub(crate) status: StorageObservationStatus,
    pub(crate) measured_targets: u16,
    pub(crate) total_targets: u16,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StorageObservationStatus {
    Scanning,
    Partial,
    Complete,
}
