use crate::models::desktop_request::{DesktopRequestResponse, DesktopRequestReview};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::services::workspaces;
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use reqwest::{Method, StatusCode, header::AUTHORIZATION};
use std::time::Duration;

const ROUTE: &str = "/api/desktop/requests/native";
// The host lists at most 24 active requests. No user arguments or file choices cross this route.
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

pub(crate) async fn review(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: &DesktopRequestReview,
) -> Result<DesktopRequestResponse, WorkflowError> {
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
            "Desktop review is unavailable. Refresh the request before continuing.",
        )),
    }
}

pub(crate) fn denied() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Denied,
        "Check desktop access before reviewing native requests.",
    )
}
