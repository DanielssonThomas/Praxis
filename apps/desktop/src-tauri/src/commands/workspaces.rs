use crate::models::project_knowledge::{ProjectKnowledgeRequest, ProjectKnowledgeView};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::models::workspace_discovery::{DiscoveryRequest, DiscoveryResult};
use crate::models::workspace_relocation::{RelocationRequest, RelocationResult};
use crate::models::workspace_storage_review::{
    WorkspaceStorageReviewRequest, WorkspaceStorageReviewView,
};
use crate::models::workspaces::{
    ChooseWorkspaceOnboarding, CreateWorkspace, SelectWorkspace, WorkspaceRegistry,
};
use crate::services::host_http::HostClient;
use crate::services::project_knowledge;
use crate::services::workspace_discovery;
use crate::services::workspace_relocation;
use crate::services::workspaces::{self, WorkspaceOperation};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use std::path::Path;
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

#[tauri::command]
#[specta::specta]
pub(crate) async fn workspace_relocation(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    request: RelocationRequest,
) -> Result<RelocationResult, WorkflowError> {
    workspace_relocation::execute(&client, &host, &sessions, request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn workspace_storage_review(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    request: WorkspaceStorageReviewRequest,
) -> Result<WorkspaceStorageReviewView, WorkflowError> {
    workspaces::review_storage(&client, &host, &sessions, request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn workspace_repository_discovery(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    request: DiscoveryRequest,
) -> Result<DiscoveryResult, WorkflowError> {
    workspace_discovery::execute(&client, &host, &sessions, request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn workspace_project_knowledge(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    request: ProjectKnowledgeRequest,
) -> Result<ProjectKnowledgeView, WorkflowError> {
    project_knowledge::execute(&client, &host, &sessions, request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn unlock_workspace_registry(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    credential: String,
) -> Result<WorkspaceRegistry, WorkflowError> {
    workspaces::unlock(&client, &host, &sessions, &credential).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn read_workspace_registry(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
) -> Result<WorkspaceRegistry, WorkflowError> {
    workspaces::execute(&client, &host, &sessions, WorkspaceOperation::Read).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn create_workspace(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    workspace: CreateWorkspace,
) -> Result<WorkspaceRegistry, WorkflowError> {
    workspaces::execute(
        &client,
        &host,
        &sessions,
        WorkspaceOperation::Create(workspace),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn select_workspace(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    selection: SelectWorkspace,
) -> Result<WorkspaceRegistry, WorkflowError> {
    workspaces::execute(
        &client,
        &host,
        &sessions,
        WorkspaceOperation::Select(selection),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn choose_workspace_onboarding(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
    sessions: State<'_, OperatorSessions>,
    choice: ChooseWorkspaceOnboarding,
) -> Result<WorkspaceRegistry, WorkflowError> {
    workspaces::execute(
        &client,
        &host,
        &sessions,
        WorkspaceOperation::Choose(choice),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn pick_workspace_root(
    window: WebviewWindow,
    sessions: State<'_, OperatorSessions>,
    directory: Option<String>,
) -> Result<Option<String>, WorkflowError> {
    workspaces::require_session(&sessions)?;
    let mut picker = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose a workspace folder");
    if let Some(directory) = directory
        .as_deref()
        .map(Path::new)
        .filter(|path| path.is_absolute())
    {
        picker = picker.set_directory(directory);
    }
    let (send, receive) = oneshot::channel();
    picker.pick_folder(move |selection| {
        let _ = send.send(selection);
    });
    let selection = receive.await.map_err(|_| {
        WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Praxis could not open the folder picker.",
        )
    })?;
    selection
        .map(|path| {
            path.into_path()
                .ok()
                .and_then(|path| path.into_os_string().into_string().ok())
                .ok_or_else(|| {
                    WorkflowError::new(
                        WorkflowErrorCode::InvalidInput,
                        "Choose a local folder with a supported path.",
                    )
                })
        })
        .transpose()
}
