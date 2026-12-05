use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "availability", rename_all = "snake_case")]
pub(crate) enum ManagerBriefing {
    Current,
    Unconfigured,
    Briefing {
        reason: BriefingReason,
        day: String,
        zone: String,
        handover: BriefingHandover,
        proposal: Option<Box<BriefingProposal>>,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BriefingReason {
    NewDay,
    Inactivity,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BriefingHandover {
    workspace_id: String,
    repository_count: u32,
    initialization: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BriefingProposal {
    title: String,
    ticket_id: String,
    expires_at: String,
    generation: Option<String>,
    proposal_id: String,
    preview_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "decision",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum BriefingConfirmation {
    Yes {
        proposal_id: String,
        preview_id: String,
        generation: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BriefingReceipt {
    request_id: String,
}
