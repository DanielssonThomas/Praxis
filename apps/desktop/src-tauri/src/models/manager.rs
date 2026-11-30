use crate::models::presentation::{
    SessionSnapshot, SessionStatus, SessionSummary, TaskSummary, UsageMeasurement,
};
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ManagerTurnRequest {
    turn_id: String,
    prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    intent: Option<WorkspaceInitIntent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
}

impl ManagerTurnRequest {
    pub(crate) fn is_valid(&self) -> bool {
        let mut id = self.turn_id.bytes();
        id.next().is_some_and(|byte| byte.is_ascii_alphanumeric())
            && self.turn_id.len() <= 128
            && id.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
            && !self.prompt.trim().is_empty()
            && self.prompt.len() <= 4_096
            && self.intent.is_some() == self.workspace_id.is_some()
    }

    pub(crate) fn is_workspace_init(&self) -> bool {
        self.intent.is_some()
    }
}

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum ManagerFrame {
    Snapshot {
        snapshot: SessionSnapshot,
        usage: UsageMeasurement,
        resources: Option<Vec<ManagerResource>>,
        #[serde(default)]
        actions: Vec<ManagerAction>,
        context: Option<ManagerContext>,
    },
    Error,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ManagerAction {
    InspectTask,
    InspectWorker,
    ReportWorker,
    RequestAction,
    SearchWeb,
    ReadWeb,
    ReadFile,
    SearchFiles,
    EditFile,
    RunCommand,
    Delegate,
    RunTool,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ContextCapacitySource {
    Configured,
    Estimated,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerContext {
    used_tokens: Option<u32>,
    capacity_tokens: Option<u32>,
    capacity_source: Option<ContextCapacitySource>,
    compacted: Option<bool>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerHistory {
    messages: Vec<ManagerMessage>,
    context: Option<ManagerContext>,
    workspace_init: Option<ManagerWorkspaceInit>,
    #[serde(default)]
    workspace_history: Vec<ManagerMessage>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkspaceInitIntent {
    Initial,
    Refresh,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkspaceInitState {
    Eligible,
    Preparing,
    Retryable,
    Running,
    Ready,
    Skipped,
    Waiting,
    Failed,
    Uncertain,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagerWorkspaceInit {
    workspace_id: String,
    state: WorkspaceInitState,
    can_refresh: bool,
    intent: Option<WorkspaceInitIntent>,
    turn_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ManagerCatalogKind {
    Skills,
    Tools,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct ManagerCatalogEntry {
    name: String,
    description: String,
    available: bool,
}

impl ManagerFrame {
    pub(crate) fn settled(&self) -> bool {
        matches!(self, Self::Snapshot { snapshot, .. } if snapshot.status.is_settled())
    }
}

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum ManagerResource {
    Task {
        task: TaskSummary,
    },
    Session {
        session: SessionSummary,
        status: Option<SessionStatus>,
    },
    Unavailable {
        resource: ResourceKind,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ResourceKind {
    Task,
    Session,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ManagerRole {
    User,
    Assistant,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct ManagerMessage {
    role: ManagerRole,
    text: String,
}
