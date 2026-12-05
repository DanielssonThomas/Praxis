use crate::models::dispatcher_transfer::{DispatcherTransferApproval, DispatcherTransferView};
use crate::models::manager::{
    ManagerCatalogEntry, ManagerCatalogKind, ManagerFrame, ManagerHistory, ManagerTurnRequest,
};
use crate::models::manager_delegation::{ManagerDelegationRequest, ManagerDelegationView};
use crate::models::manager_workflow::{ManagerWorkflowRequest, ManagerWorkflowView};
use crate::models::workflow_error::WorkflowError;
use crate::services::{dispatcher_transfer, host_http::HostClient, manager};
use crate::state::{host::ManagedHost, manager_stream::ManagerStreams, operator::OperatorSessions};
use tauri::{State, ipc::Channel};

#[tauri::command]
#[specta::specta]
pub(crate) async fn unlock_manager(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    streams: State<'_, ManagerStreams>,
    token: String,
) -> Result<ManagerHistory, WorkflowError> {
    manager::unlock(&client, &host, &sessions, &streams, &token).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn manager_catalog(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    kind: ManagerCatalogKind,
) -> Result<Vec<ManagerCatalogEntry>, WorkflowError> {
    manager::catalog(&client, &host, &sessions, kind).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn manager_workflow(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    request: ManagerWorkflowRequest,
) -> Result<ManagerWorkflowView, WorkflowError> {
    manager::workflow(&client, &host, &sessions, request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn manager_delegation(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    request: ManagerDelegationRequest,
) -> Result<ManagerDelegationView, WorkflowError> {
    manager::delegation(&client, &host, &sessions, request).await
}

#[tauri::command]
#[specta::specta]
pub(crate) fn lock_manager(
    sessions: State<'_, OperatorSessions>,
    streams: State<'_, ManagerStreams>,
) {
    sessions.clear(manager::SCOPE);
    streams.observe_reset_generation(None);
    streams.disconnect();
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn reset_manager(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    streams: State<'_, ManagerStreams>,
) -> Result<(), WorkflowError> {
    manager::reset(&client, &host, &sessions, &streams).await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn manager_turn(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    streams: State<'_, ManagerStreams>,
    request: ManagerTurnRequest,
    output: Channel<ManagerFrame>,
) -> Result<(), WorkflowError> {
    manager::stream(&client, &host, &sessions, &streams, request, |frame| {
        output.send(frame).is_ok()
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn manager_dispatcher_transfer(
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    approval: Option<DispatcherTransferApproval>,
) -> Result<DispatcherTransferView, WorkflowError> {
    dispatcher_transfer::transfer(&client, &host, &sessions, approval).await
}
