use super::overview::WorkerApplicationReceipt;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum ManagerDelegationRequest {
    List {
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace_id: Option<String>,
    },
    ReadProfile {
        workspace_id: String,
    },
    SelectProfile {
        workspace_id: String,
        profile: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preserve_existing: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_identity: Option<String>,
    },
    RetryVerification {
        workspace_id: String,
        request_id: String,
        run_id: String,
    },
    RequestResume {
        workspace_id: String,
        request_id: String,
        run_id: String,
        submission_id: String,
        guidance: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        blocking_answer: Option<ManagerBlockingAnswer>,
    },
    SelectCollaboration {
        workspace_id: String,
        enabled: bool,
        capacity: u32,
    },
    CreateCollaboration {
        workspace_id: String,
        submission_id: String,
        repository_id: String,
        checkout_id: String,
        base: String,
        objective: String,
        acceptance: Vec<String>,
        coordinator: String,
        workers: Vec<CollaborationWorkerInput>,
    },
    RequestCollaborationAttempt {
        workspace_id: String,
        plan_id: String,
        role_id: String,
        submission_id: String,
    },
    RecordCollaborationEntry {
        workspace_id: String,
        plan_id: String,
        entry_kind: CollaborationEntryKind,
        text: String,
    },
    Create {
        workspace_id: String,
        submission_id: String,
        repository_id: String,
        checkout_id: String,
        base: String,
        objective: String,
        acceptance: Vec<String>,
        owned_paths: Vec<String>,
        dependencies: Vec<String>,
        uncertainties: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        requires_terminal_git: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        workflow: Option<Box<DelegationWorkflowSelection>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        held_ticket: Option<HeldTicketSelection>,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HeldTicketSelection {
    board: String,
    native_id: String,
}

impl ManagerDelegationRequest {
    pub(crate) fn workspace_preferences(&self) -> bool {
        matches!(
            self,
            Self::ReadProfile { .. }
                | Self::SelectProfile { .. }
                | Self::SelectCollaboration { .. }
        )
    }
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ManagerProfileIssue {
    ReportingReserved,
    ReporterUnavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ManagerDelegationAvailability {
    WorkspaceRequired,
    RuntimeUnavailable,
    ProfileRequired,
    CheckoutRequired,
    Ready,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerDelegationView {
    workspace_id: Option<String>,
    availability: ManagerDelegationAvailability,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_issue: Option<ManagerProfileIssue>,
    checkouts: Vec<ManagerDelegationCheckout>,
    profile: Option<PreparedWorkerProfile>,
    requests: Vec<ManagerDelegationReceipt>,
    #[serde(default)]
    workflows: Vec<DelegationWorkflowReference>,
    created: Option<ManagerDelegationReceipt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume_request_id: Option<String>,
    collaboration: Option<CollaborationPreferences>,
    #[serde(default)]
    collaborations: Vec<CollaborationPlan>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerDelegationCheckout {
    repository_id: String,
    checkout_id: String,
    alias: String,
    path: String,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct PreparedWorkerProfile {
    name: String,
    provider: String,
    model: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerDelegationReceipt {
    request_id: String,
    title: String,
    task_id: String,
    session_id: String,
    base: String,
    revision: String,
    branch: Option<String>,
    native_id: Option<String>,
    stage: String,
    approval_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt_detail: Option<String>,
    retention: Option<String>,
    result: Option<ManagerDelegationResult>,
    workflow: Option<DelegationWorkflowAdoption>,
    collaboration: Option<CollaborationAttemptReference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume_review: Option<ManagerResumeReview>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerResumeReview {
    role: String,
    run_id: String,
    reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocking_question: Option<ManagerBlockingQuestion>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ManagerBlockingAnswer {
    question_id: String,
    text: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerBlockingQuestion {
    id: String,
    text: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CollaborationWorkerInput {
    name: String,
    objective: String,
    owned_paths: Vec<String>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct CollaborationPreferences {
    enabled: bool,
    capacity: u32,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollaborationPlan {
    id: String,
    objective: String,
    base: String,
    revision: String,
    acceptance: Vec<String>,
    coordinator: CollaborationRole,
    workers: Vec<CollaborationRole>,
    entries: Vec<CollaborationEntry>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollaborationRole {
    id: String,
    name: String,
    objective: String,
    owned_paths: Vec<String>,
    can_request: bool,
    attempts: Vec<CollaborationAttempt>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CollaborationAttemptPhase {
    Requested,
    Reserved,
    Failed,
    Settled,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollaborationAttempt {
    request_id: String,
    number: u32,
    phase: CollaborationAttemptPhase,
    detail: Option<String>,
    handoff: Option<CollaborationHandoff>,
    task: Option<ManagerDelegationReceipt>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollaborationAttemptReference {
    plan_id: String,
    role_id: String,
    number: u32,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollaborationHandoff {
    native_task_id: String,
    run_id: String,
    commit: String,
    source_identity: String,
    changed_paths: Vec<String>,
    current: bool,
    entries: Vec<CollaborationEntry>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CollaborationEntryKind {
    Fact,
    Decision,
    Message,
    Evidence,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollaborationEntry {
    kind: CollaborationEntryKind,
    text: String,
    recorded_at: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DelegationWorkflowSelection {
    finding_key: String,
    revision: u32,
    skill_digest: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DelegationWorkflowSkill {
    skill_id: String,
    version: u32,
    digest: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DelegationWorkflowReference {
    finding_key: String,
    revision: u32,
    skill: DelegationWorkflowSkill,
    evidence_digest: String,
    explicit_selectors: Vec<String>,
    explicit_count: u32,
    inferred_count: u32,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DelegationWorkflowAdoption {
    #[serde(flatten)]
    reference: DelegationWorkflowReference,
    current: bool,
    context: String,
    inference: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ManagerDelegationResultStatus {
    Verifying,
    Complete,
    ReviewRequired,
    Interrupted,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerDelegationResult {
    run_id: String,
    status: ManagerDelegationResultStatus,
    detail: String,
    #[serde(default)]
    retry_available: bool,
    summary: Option<String>,
    changed_paths: Option<Vec<String>>,
    source_identity: Option<String>,
    application: Option<WorkerApplicationReceipt>,
}

#[cfg(test)]
mod tests {
    use super::ManagerDelegationRequest;
    use serde_json::json;

    #[test]
    fn terminal_git_is_an_explicit_optional_delegation_requirement() {
        let mut input = json!({
            "kind":"create", "workspaceId":"workspace_fixture", "submissionId":"fixture",
            "repositoryId":"repo", "checkoutId":"checkout", "base":"refs/heads/main",
            "objective":"Check the marker", "acceptance":["Review marker"], "ownedPaths":["marker.txt"],
            "dependencies":[], "uncertainties":[]
        });
        for flag in [None, Some(true), Some(false)] {
            if let Some(value) = flag {
                input["requiresTerminalGit"] = json!(value);
            }
            let request: ManagerDelegationRequest = serde_json::from_value(input.clone()).unwrap();
            assert_eq!(serde_json::to_value(request).unwrap(), input);
        }
        input["requiresTerminalGit"] = json!("true");
        assert!(serde_json::from_value::<ManagerDelegationRequest>(input).is_err());
    }
}
