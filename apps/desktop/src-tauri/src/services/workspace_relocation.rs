use super::host_http::{HostClient, read_json, transport_error};
use super::workspaces::{rejected_credential, require_session};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::models::workspace_relocation::{RelocationRequest, RelocationResult};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use reqwest::header::{AUTHORIZATION, HeaderValue};
use reqwest::{Method, StatusCode};
use serde::{Serialize, de::DeserializeOwned};
use std::time::Duration;

pub(crate) async fn execute(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: RelocationRequest,
) -> Result<RelocationResult, WorkflowError> {
    let authorization = require_session(sessions)?;
    let result = match operation {
        RelocationRequest::Read(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/relocation",
            &body,
        )
        .await
        .map(RelocationResult::Registry),
        RelocationRequest::Plan(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/relocation/plan",
            &body,
        )
        .await
        .map(RelocationResult::Plan),
        RelocationRequest::Decide(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/relocation/decision",
            &body,
        )
        .await
        .map(RelocationResult::Plan),
        RelocationRequest::Recover(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/relocation/recover",
            &body,
        )
        .await
        .map(RelocationResult::Plan),
    };
    if result.as_ref().is_err_and(|error| error.is_denied()) {
        sessions.clear("workspaces");
    }
    result
}

async fn request<T: DeserializeOwned>(
    client: &HostClient,
    host: &ManagedHost,
    authorization: HeaderValue,
    path: &'static str,
    body: &impl Serialize,
) -> Result<T, WorkflowError> {
    let response = client
        .request(host, Method::POST, path)?
        .header(AUTHORIZATION, authorization)
        .timeout(Duration::from_secs(60))
        .json(body)
        .send()
        .await
        .map_err(transport_error)?;
    let (code, message) = match response.status() {
        StatusCode::OK => return Ok(read_json(response, 2 * 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(rejected_credential()),
        StatusCode::BAD_REQUEST => (
            WorkflowErrorCode::InvalidInput,
            "Choose the exact saved plan and a supported relocation action.",
        ),
        StatusCode::NOT_FOUND | StatusCode::CONFLICT => (
            WorkflowErrorCode::Conflict,
            "Reload the relocation plan and review its saved status before proceeding.",
        ),
        _ => (
            WorkflowErrorCode::Unavailable,
            "Praxis could not finish the relocation request. Reload the saved state.",
        ),
    };
    Err(WorkflowError::new(code, message))
}
