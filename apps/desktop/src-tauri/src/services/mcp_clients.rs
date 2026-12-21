use crate::models::mcp_clients::{McpClientResponse, McpClientReview};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::services::workspaces;
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use reqwest::{Method, StatusCode, header::AUTHORIZATION};
use std::time::Duration;

pub(crate) async fn review(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: &McpClientReview,
) -> Result<McpClientResponse, WorkflowError> {
    let operator = workspaces::require_session(sessions)?;
    let response = client
        .request(host, Method::POST, "/api/mcp/clients")?
        .header(AUTHORIZATION, operator)
        .json(operation)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(denied()),
        StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "The workspace or permissions changed. Review again.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Refresh connections and verify the current permissions.",
        )),
    }
}

pub(crate) fn denied() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Denied,
        "Unlock workspace access before reviewing connections.",
    )
}
