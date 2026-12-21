use crate::models::mcp_clients::{McpClientResponse, McpClientReview};
use crate::models::workflow_error::WorkflowError;
use crate::services::{host_http::HostClient, mcp_clients};
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use tauri::{State, WebviewWindow};

#[tauri::command]
#[specta::specta]
pub(crate) async fn review_mcp_clients(
    window: WebviewWindow,
    client: State<'_, HostClient>,
    host: State<'_, ManagedHost>,
    sessions: State<'_, OperatorSessions>,
    operation: McpClientReview,
) -> Result<McpClientResponse, WorkflowError> {
    if window.label() != "main" {
        return Err(mcp_clients::denied());
    }
    mcp_clients::review(&client, &host, &sessions, &operation).await
}
