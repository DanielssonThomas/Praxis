use super::workspace_discovery::RegisteredRepository;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "action", content = "data", rename_all = "camelCase")]
pub(crate) enum ProjectKnowledgeRequest {
    Read(ReadProjectKnowledge),
    Refresh(RefreshProjectKnowledge),
    Confirm(ConfirmProjectKnowledge),
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReadProjectKnowledge {
    workspace_id: String,
    repository_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RefreshProjectKnowledge {
    workspace_id: String,
    repository_id: String,
    checkout_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConfirmProjectKnowledge {
    workspace_id: String,
    repository_id: String,
    checkout_id: String,
    fingerprint: String,
    fact_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectKnowledgeView {
    workspace: KnowledgeWorkspace,
    repositories: Vec<RegisteredRepository>,
    inspection: Option<KnowledgeInspection>,
    facts: Vec<KnowledgeFact>,
    superseded: Vec<SupersededKnowledge>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct KnowledgeWorkspace {
    id: String,
    name: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeInspection {
    repository_id: String,
    checkout_id: String,
    commit: String,
    fingerprint: String,
    inspected_at: String,
    fresh: bool,
    needs_refresh: bool,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SupersededKnowledge {
    commit: String,
    inspected_at: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeFact {
    id: String,
    category: KnowledgeFactCategory,
    status: KnowledgeFactStatus,
    summary: String,
    source: KnowledgeSource,
    target_repository_id: Option<String>,
    target_source: Option<KnowledgeTargetSource>,
    confirmation: Option<KnowledgeConfirmation>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum KnowledgeFactCategory {
    Purpose,
    Alias,
    Technology,
    Readme,
    Policy,
    Skill,
    Hook,
    Verification,
    Convention,
    Relationship,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum KnowledgeFactStatus {
    Declared,
    Observed,
    Inferred,
    Confirmed,
    Unknown,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeConfirmation {
    prior_status: KnowledgeFactStatus,
    confirmed_at: String,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct KnowledgeSource {
    commit: String,
    path: Option<String>,
    blob: Option<String>,
    history: Vec<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeTargetSource {
    repository_id: String,
    checkout_id: String,
    source: KnowledgeSource,
}

#[derive(Default, Deserialize)]
pub(crate) struct KnowledgeFailure {
    pub(crate) code: String,
}
