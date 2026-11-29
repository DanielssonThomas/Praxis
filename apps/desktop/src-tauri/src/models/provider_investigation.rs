use crate::models::kanban::{IssueNumber, IssueProvider};
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum InvestigationResource {
    Issue {
        repository: String,
        #[serde(rename = "issueNumber")]
        issue_number: IssueNumber,
    },
    Repository {
        repository: String,
    },
    IssueTypes {
        repository: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum InvestigationOperation {
    ReadIssue,
    SampleIssues,
    ReadIssueTypes,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum InvestigationProcessor {
    Local,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct InvestigationContext {
    id: String,
    provider: InvestigationProcessor,
    model: (),
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum InvestigationDecisionKind {
    Approve,
    Decline,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InvestigationDecision {
    workspace_id: String,
    provider: IssueProvider,
    site: String,
    context_id: String,
    decision: InvestigationDecisionKind,
    resources: Vec<InvestigationResource>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InvestigationRevoke {
    workspace_id: String,
    consent_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InvestigationRun {
    workspace_id: String,
    consent_id: String,
    context_id: String,
    operation: InvestigationOperation,
    resource: InvestigationResource,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct InvestigationWorkspace {
    id: String,
    name: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum InvestigationStatus {
    Approved,
    Declined,
    Revoked,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InvestigationConsent {
    schema_version: u8,
    id: String,
    workspace_id: String,
    provider: IssueProvider,
    site: String,
    context: InvestigationContext,
    resources: Vec<InvestigationResource>,
    operations: Vec<InvestigationOperation>,
    status: InvestigationStatus,
    decided_at: String,
    revoked_at: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum IssueSection {
    Requirements,
    AcceptanceCriteria,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum IssueState {
    Open,
    Closed,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InvestigationEvidence {
    repository: String,
    issue_number: IssueNumber,
    url: String,
    body_available: bool,
    sections: Vec<IssueSection>,
    has_checklist: bool,
    labels: Vec<String>,
    state: Option<IssueState>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum InvestigationAvailability {
    Available,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InvestigationMetadata {
    repository: String,
    url: String,
    availability: InvestigationAvailability,
    issue_types: Vec<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum InvestigationUnknown {
    WorkflowRules,
    IssueFieldSchema,
    RequirementsLocation,
    MissingIssueBody,
    MissingIssueTypes,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProviderInvestigation {
    workspace: Option<InvestigationWorkspace>,
    provider: IssueProvider,
    site: String,
    connected: bool,
    context: InvestigationContext,
    model_assisted: InvestigationAvailability,
    can_investigate: bool,
    consent: Option<InvestigationConsent>,
    evidence: Vec<InvestigationEvidence>,
    metadata: Vec<InvestigationMetadata>,
    empty_samples: Vec<String>,
    unknowns: Vec<InvestigationUnknown>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct InvestigationFailure {
    pub(crate) code: String,
}
