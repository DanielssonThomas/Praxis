use crate::models::workspace_discovery::RegisteredRepository;
use crate::models::workspaces::SelectWorkspace;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Type)]
#[serde(tag = "action", content = "data", rename_all = "camelCase")]
pub(crate) enum RelocationRequest {
    Read(SelectWorkspace),
    Plan(RelocationSelection),
    Decide(RelocationDecision),
    Recover(RelocationRecovery),
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelocationSelection {
    id: String,
    repository_id: String,
    checkout_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelocationDecision {
    id: String,
    plan_id: String,
    digest: String,
    choice: MoveChoice,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MoveChoice {
    LeaveInPlace,
    Move,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelocationRecovery {
    id: String,
    plan_id: String,
    digest: String,
    choice: RecoveryChoice,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RecoveryChoice {
    Verify,
    Restore,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RelocationStatus {
    Review,
    Skipped,
    Moving,
    Recovery,
    Completed,
    Stale,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct RelocationWorktree {
    path: String,
    revision: String,
    branch: Option<String>,
    registered: bool,
    locked: bool,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelocationPlan {
    plan_id: String,
    digest: String,
    repository_id: String,
    checkout_id: String,
    name: String,
    alias: String,
    source: String,
    destination: String,
    revision: Option<String>,
    branch: Option<String>,
    linked: bool,
    worktrees: Vec<RelocationWorktree>,
    submodules: Vec<String>,
    references: Vec<String>,
    active_work: Vec<String>,
    blockers: Vec<String>,
    status: RelocationStatus,
    message: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct RelocationRegistry {
    plans: Vec<RelocationPlan>,
    repositories: Vec<RegisteredRepository>,
}

#[derive(Serialize, Type)]
#[serde(tag = "stage", content = "data", rename_all = "camelCase")]
pub(crate) enum RelocationResult {
    Registry(RelocationRegistry),
    Plan(Box<RelocationPlan>),
}
