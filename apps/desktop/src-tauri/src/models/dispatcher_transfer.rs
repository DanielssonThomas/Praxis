use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(deny_unknown_fields)]
pub(crate) struct DispatcherTransferApproval {
    approved: bool,
    id: String,
    proof: String,
}

impl DispatcherTransferApproval {
    pub(crate) fn is_valid(&self) -> bool {
        self.approved
            && [&self.id, &self.proof].into_iter().all(|text| {
                text.len() == 64
                    && text
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            })
    }
}

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum DispatcherTransferView {
    Review {
        id: String,
        proof: String,
        #[serde(
            rename = "verifiedWorkerRuntime",
            skip_serializing_if = "Option::is_none"
        )]
        verified_worker_runtime: Option<bool>,
    },
    Pending {
        id: String,
        proof: String,
        #[serde(
            rename = "verifiedWorkerRuntime",
            skip_serializing_if = "Option::is_none"
        )]
        verified_worker_runtime: Option<bool>,
    },
    Complete {
        #[serde(
            rename = "verifiedWorkerRuntime",
            skip_serializing_if = "Option::is_none"
        )]
        verified_worker_runtime: Option<bool>,
    },
}
