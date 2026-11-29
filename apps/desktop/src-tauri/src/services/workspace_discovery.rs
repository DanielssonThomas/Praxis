use super::host_http::{HostClient, read_json, transport_error};
use super::workspaces::{rejected_credential, require_session};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::models::workspace_discovery::{DiscoveryRequest, DiscoveryResult};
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
    operation: DiscoveryRequest,
) -> Result<DiscoveryResult, WorkflowError> {
    let authorization = require_session(sessions)?;
    let result = match operation {
        DiscoveryRequest::Read(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/discovery",
            &body,
        )
        .await
        .map(DiscoveryResult::Registry),
        DiscoveryRequest::Scan(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/discovery/scan",
            &body,
        )
        .await
        .map(DiscoveryResult::Report),
        DiscoveryRequest::Cancel(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/discovery/cancel",
            &body,
        )
        .await
        .map(DiscoveryResult::Cancellation),
        DiscoveryRequest::Register(body) => request(
            client,
            host,
            authorization,
            "/api/workspaces/discovery/register",
            &body,
        )
        .await
        .map(DiscoveryResult::Registry),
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
        .timeout(Duration::from_secs(10))
        .json(body)
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 2 * 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(rejected_credential()),
        StatusCode::BAD_REQUEST => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Choose absolute folders or give the selected checkouts valid aliases.",
        )),
        StatusCode::NOT_FOUND | StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "Choose distinct aliases and select one folder for each Git checkout. Scan again if the workspace or a checkout changed.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The repository discovery request could not be completed.",
        )),
    }
}
