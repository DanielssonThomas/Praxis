use crate::models::provider_investigation::{
    InvestigationAvailability, InvestigationContext, InvestigationDecisionKind,
    InvestigationStatus, InvestigationWorkspace,
};
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum JiraResource {
    #[serde(rename = "jira_issue")]
    Issue {
        project_id: String,
        issue_key: String,
    },
    #[serde(rename = "jira_fields")]
    Fields {
        project_id: String,
        issue_type_id: String,
    },
    #[serde(rename = "jira_transitions")]
    Transitions {
        project_id: String,
        issue_key: String,
    },
    #[serde(rename = "jira_links")]
    Links {
        project_id: String,
        issue_key: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum JiraOperation {
    #[serde(rename = "read_jira_issue")]
    Issue,
    #[serde(rename = "read_jira_fields")]
    Fields,
    #[serde(rename = "read_jira_transitions")]
    Transitions,
    #[serde(rename = "read_jira_links")]
    Links,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum JiraProvider {
    Jira,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum JiraConnection {
    Bearer,
    AtlassianMcp,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct JiraDecision {
    workspace_id: String,
    provider: JiraProvider,
    site: String,
    context_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection_revision: Option<String>,
    decision: InvestigationDecisionKind,
    resources: Vec<JiraResource>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct JiraRun {
    workspace_id: String,
    consent_id: String,
    context_id: String,
    operation: JiraOperation,
    resource: JiraResource,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraConsent {
    schema_version: u8,
    id: String,
    workspace_id: String,
    provider: JiraProvider,
    site: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection: Option<JiraConnection>,
    context: InvestigationContext,
    resources: Vec<JiraResource>,
    operations: Vec<JiraOperation>,
    status: InvestigationStatus,
    decided_at: String,
    revoked_at: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct JiraNamedId {
    id: String,
    name: String,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct JiraProject {
    id: String,
    key: String,
    name: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraFieldSchema {
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    items: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct JiraFieldEvidence {
    id: String,
    name: Option<String>,
    schema: Option<JiraFieldSchema>,
    // Arbitrary Jira JSON can contain unfamiliar ADF nodes and custom field shapes.
    #[specta(type = specta_typescript::Unknown)]
    value: serde_json::Value,
    truncated: bool,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum JiraRequirementKind {
    Explicit,
    Inferred,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraRequirement {
    kind: JiraRequirementKind,
    field_id: String,
    text: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum JiraQuestionKind {
    AmbiguousField,
    Conflict,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct JiraQuestion {
    kind: JiraQuestionKind,
    fields: Vec<String>,
    text: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraIssueSnapshot {
    id: String,
    key: String,
    url: String,
    observed_at: String,
    project: JiraProject,
    issue_type: JiraNamedId,
    status: JiraNamedId,
    fields: Vec<JiraFieldEvidence>,
    fields_omitted: bool,
    requirements: Vec<JiraRequirement>,
    questions: Vec<JiraQuestion>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum JiraAvailability {
    Available,
    PermissionDenied,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum JiraAdministrativeContext {
    Unknown,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct JiraMetadataField {
    id: String,
    name: Option<String>,
    schema: Option<JiraFieldSchema>,
    required: Option<bool>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraMetadata {
    project_id: String,
    issue_type_id: String,
    url: String,
    observed_at: String,
    availability: JiraAvailability,
    page_complete: bool,
    administrative_context: JiraAdministrativeContext,
    fields: Vec<JiraMetadataField>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct JiraTransition {
    id: String,
    name: String,
    to: JiraNamedId,
    available: Option<bool>,
    fields: Vec<JiraMetadataField>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraTransitionSnapshot {
    project_id: String,
    issue_key: String,
    status: JiraNamedId,
    url: String,
    observed_at: String,
    principal: String,
    availability: JiraAvailability,
    transitions: Vec<JiraTransition>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct JiraLink {
    id: String,
    relationship: Option<String>,
    url: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraLinkSnapshot {
    project_id: String,
    issue_key: String,
    url: String,
    observed_at: String,
    availability: JiraAvailability,
    links: Vec<JiraLink>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum JiraSchemaSource {
    Issue,
    CreateMetadata,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraSchemaChange {
    project_id: String,
    issue_type_id: String,
    field_id: String,
    source: JiraSchemaSource,
    url: String,
    observed_at: String,
    before: JiraFieldSchema,
    after: JiraFieldSchema,
    previous_url: String,
    previously_observed_at: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JiraInvestigation {
    mirror_status: Option<String>,
    mirror_enabled: Option<bool>,
    workspace: Option<InvestigationWorkspace>,
    provider: JiraProvider,
    site: Option<String>,
    principal: String,
    connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection: Option<JiraConnection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    connections: Option<Vec<JiraConnection>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection_revision: Option<String>,
    context: InvestigationContext,
    model_assisted: InvestigationAvailability,
    can_investigate: bool,
    consent: Option<JiraConsent>,
    issues: Vec<JiraIssueSnapshot>,
    metadata: Vec<JiraMetadata>,
    transitions: Vec<JiraTransitionSnapshot>,
    links: Vec<JiraLinkSnapshot>,
    schema_changes: Vec<JiraSchemaChange>,
}
