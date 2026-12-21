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

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperationObservationKind {
    Start,
    Progress,
    Success,
    Warning,
    Failure,
    Decision,
    Recovery,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperationStage {
    Preparation,
    Discovery,
    TicketIntake,
    Approval,
    Dispatch,
    BackgroundWork,
    Verification,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperationNextAction {
    Wait,
    Inspect,
    Retry,
    Approve,
    None,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperationReason {
    Unavailable,
    Timeout,
    InvalidInput,
    AccessDenied,
    Cancelled,
    Conflict,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OperationDetails {
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<OperationReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i32>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OperationObservation {
    sequence: String,
    operation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    attempt: u32,
    occurred_at: String,
    kind: OperationObservationKind,
    stage: OperationStage,
    next_action: OperationNextAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<OperationDetails>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OperationFeed {
    workspace_id: Option<String>,
    operations: Vec<OperationObservation>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ActivityDelegationRuntime {
    Codex,
    Hermes,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityRecord {
    request_id: String,
    actor_id: String,
    action: ActivityAction,
    target_name: Option<String>,
    delegation_runtime: Option<ActivityDelegationRuntime>,
    held_ticket: Option<ActivityHeldTicketReview>,
    question_review: Option<ActivityQuestionReview>,
    scope: Option<ActivityBoundScope>,
    ticket: Option<ActivityTicket>,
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
    delegation_runtime: Option<ActivityDelegationRuntime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    held_ticket: Option<ActivityHeldTicketReview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    question_review: Option<ActivityQuestionReview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope: Option<ActivityBoundScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ticket: Option<ActivityTicket>,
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
            delegation_runtime: record.delegation_runtime,
            held_ticket: record.held_ticket,
            question_review: record.question_review,
            scope: record.scope,
            ticket: record.ticket,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    acknowledged_run_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ActivityResumeBlockKind {
    NeedsInput,
    Transient,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityHeldTicketReview {
    native_id: String,
    title: String,
    ref_name: String,
    revision: String,
    allowed_paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    archive_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_review: Option<ActivityWorkerMessageReview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<ActivityDailyPlanReview>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityQuestionReview {
    native_id: String,
    run_id: String,
    question: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    acknowledged_run_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityWorkerMessageReview {
    run_id: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    acknowledged_run_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct ActivityDailyPlanReview {
    lane: String,
    ceiling: String,
    resources: Vec<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityBoundScope {
    workspace: String,
    repository: String,
    checkout: String,
    base: String,
    revision: String,
    profile: String,
    provider: String,
    model: String,
    owned_paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    worker_not_submitted: Option<bool>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityTicket {
    native_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    estimate: Option<ActivityEstimate>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct ActivityEstimate {
    currency: String,
    low: f64,
    high: f64,
    revision: u32,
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
