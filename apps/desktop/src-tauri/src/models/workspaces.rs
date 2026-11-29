use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WorkspaceKind {
    Personal,
    Work,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WorkspaceMode {
    New,
    Existing,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WorkspaceStatus {
    Ready,
    Preparing,
    Waiting,
    Failed,
    Skipped,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceOnboarding {
    discovery: WorkspaceStatus,
    manager_init: WorkspaceStatus,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct WorkspaceLocations {
    checkouts: String,
    cache: String,
    knowledge: String,
    state: String,
    artifacts: String,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct WorkspaceSummary {
    id: String,
    name: String,
    kind: WorkspaceKind,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceDetail {
    schema_version: u8,
    id: String,
    name: String,
    kind: WorkspaceKind,
    mode: WorkspaceMode,
    root: String,
    onboarding: WorkspaceOnboarding,
    locations: WorkspaceLocations,
    root_status: WorkspaceStatus,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceRegistry {
    default_root: String,
    workspaces: Vec<WorkspaceSummary>,
    selected: Option<WorkspaceDetail>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateWorkspace {
    name: String,
    kind: WorkspaceKind,
    mode: WorkspaceMode,
    root: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(deny_unknown_fields)]
pub(crate) struct SelectWorkspace {
    id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WorkspaceDiscoveryDecision {
    Defer,
    Resume,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(deny_unknown_fields)]
pub(crate) struct ChooseWorkspaceOnboarding {
    id: String,
    decision: WorkspaceDiscoveryDecision,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct WorkspaceFailure {
    pub(crate) empty_folders_kept: bool,
    pub(crate) busy: bool,
}
