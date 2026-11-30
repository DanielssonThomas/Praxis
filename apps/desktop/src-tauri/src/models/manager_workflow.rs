use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum ManagerWorkflowRequest {
    List {
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace_id: Option<String>,
    },
    InspectExample {
        workspace_id: String,
        evidence_digest: String,
    },
    Propose {
        workspace_id: String,
        task_id: String,
        evidence_digest: String,
    },
    Review {
        workspace_id: String,
        finding_key: String,
        revision: u32,
    },
    Approve {
        workspace_id: String,
        finding_key: String,
        revision: u32,
        expected: WorkflowPublication,
        rationale: String,
    },
    Reject {
        workspace_id: String,
        finding_key: String,
        revision: u32,
        rationale: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerWorkflowView {
    workspace_id: Option<String>,
    enabled: bool,
    tasks: Vec<WorkflowTask>,
    examples: Vec<WorkflowExample>,
    inspected: Option<WorkflowInspection>,
    proposals: Vec<WorkflowProposal>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct WorkflowTask {
    id: String,
    title: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "provider",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum WorkflowSource {
    Github {
        repository: String,
        // The host validates the number as a JavaScript safe integer.
        #[specta(type = f64)]
        issue_number: u64,
    },
    Jira {
        site: String,
        project_id: String,
        issue_key: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowExample {
    source: WorkflowSource,
    evidence_digest: String,
    schema_digest: Option<String>,
    explicit_count: u32,
    inferred_count: u32,
    concerns: Vec<WorkflowConcern>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct WorkflowConcern {
    kind: WorkflowConcernKind,
    selectors: Vec<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkflowConcernKind {
    MissingRequirements,
    MissingField,
    AmbiguousField,
    Conflict,
    Incomplete,
    SchemaUnavailable,
    SchemaChanged,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowInspection {
    evidence_digest: String,
    claims: Vec<WorkflowClaim>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct WorkflowClaim {
    classification: WorkflowClassification,
    selector: String,
    text: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkflowClassification {
    Explicit,
    Inferred,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowProposal {
    finding_key: String,
    revision: u32,
    task_id: String,
    evidence_digest: String,
    stale: bool,
    approval: Option<WorkflowPublication>,
    decision: Option<WorkflowDecision>,
    rationale: Option<String>,
    skill: Option<WorkflowSkill>,
    review: Option<WorkflowReview>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkflowPublication {
    decision: WorkflowPublicationKind,
    skill_id: String,
    version: u32,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkflowPublicationKind {
    Create,
    Update,
    Reuse,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkflowDecision {
    Create,
    Update,
    Reuse,
    Reject,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowSkill {
    skill_id: String,
    version: u32,
    digest: String,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct WorkflowReview {
    state: WorkflowReviewState,
    result: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkflowReviewState {
    Queued,
    Active,
    Completed,
    Escalated,
    Held,
}
