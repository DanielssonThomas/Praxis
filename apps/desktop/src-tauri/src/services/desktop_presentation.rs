use crate::models::desktop_presentation::{PresentationOperation, PresentationState};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::services::workspaces;
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use reqwest::{Method, StatusCode, header::AUTHORIZATION};
use std::time::Duration;

const ROUTE: &str = "/api/desktop/presentation";
// The report contract permits 8,192 code units, including characters escaped in JSON.
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

pub(crate) async fn exchange(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: &PresentationOperation,
) -> Result<PresentationState, WorkflowError> {
    let operator =
        workspaces::require_session(sessions).or_else(|error| sessions.resolve("").ok_or(error))?;
    let response = client
        .request(host, Method::POST, ROUTE)?
        .header(AUTHORIZATION, operator)
        .json(operation)
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, MAX_RESPONSE_BYTES).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(denied()),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The desktop presentation channel is unavailable.",
        )),
    }
}

pub(crate) fn denied() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Denied,
        "Open the authorized Praxis workspace to receive presentations.",
    )
}
