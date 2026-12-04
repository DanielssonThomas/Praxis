use crate::models::presentation::SessionSnapshot;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReadFeature {
    ManagerSkills,
    PreparationPreference,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReadPhase {
    Begin,
    Success,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReadObservation {
    pub feature: ReadFeature,
    operation_id: String,
    workspace_id: Option<String>,
    attempt: u32,
    phase: ReadPhase,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityRecord {
    request_id: String,
    actor_id: String,
    action: ActivityAction,
    target_name: Option<String>,
    resume_review: Option<ActivityResumeReview>,
    #[serde(flatten)]
    phase: ActivityPhase,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityCard {
    request_id: String,
    actor_id: String,
    action: ActivityAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume_review: Option<ActivityResumeReview>,
    phase: ActivityPhase,
}

impl From<ActivityRecord> for ActivityCard {
    fn from(record: ActivityRecord) -> Self {
        Self {
            request_id: record.request_id,
            actor_id: record.actor_id,
            action: record.action,
            target_name: record.target_name,
            resume_review: record.resume_review,
            phase: record.phase,
        }
    }
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityResumeReview {
    role: String,
    run_id: String,
    native_id: String,
    reason: String,
    block_kind: ActivityResumeBlockKind,
    guidance: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    jira_issue_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ActivityResumeBlockKind {
    NeedsInput,
    Transient,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct ActivityAction {
    kind: String,
    target: ActivityTarget,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct ActivityTarget {
    kind: ActivityTargetKind,
    id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ActivityTargetKind {
    Session,
    Task,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "state",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum ActivityPhase {
    Processing,
    Attention {
        approval: ApprovalReference,
        expires_at: String,
    },
    Resolved {
        native: SessionSnapshot,
    },
    Denied,
    Expired {
        reason: String,
    },
    Invalidated {
        reason: String,
    },
    Refused {
        reason: String,
    },
    Uncertain {
        reason: String,
    },
    Escalated {
        reason: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct ApprovalReference {
    id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InspectActivityRequest {
    request_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DecideActivityRequest {
    request_id: String,
    approval_id: String,
    decision: OperatorDecision,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperatorDecision {
    Approve,
    Deny,
}
