use crate::models::manager_briefing::{BriefingConfirmation, BriefingReceipt, ManagerBriefing};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::services::manager::SCOPE;
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use reqwest::{Method, RequestBuilder, StatusCode, header::AUTHORIZATION};
use serde::de::DeserializeOwned;
use std::time::Duration;

pub(crate) async fn read_manager_briefing(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
) -> Result<ManagerBriefing, WorkflowError> {
    let request = client.request(host, Method::GET, "/api/manager/briefing")?;
    execute(request, sessions).await
}

pub(crate) async fn confirm_manager_briefing(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    request: BriefingConfirmation,
) -> Result<BriefingReceipt, WorkflowError> {
    let action = client.request(host, Method::POST, "/api/manager/briefing/confirm")?;
    execute(action.json(&request), sessions).await
}

async fn execute<T: DeserializeOwned>(
    request: RequestBuilder,
    sessions: &OperatorSessions,
) -> Result<T, WorkflowError> {
    let authorization = sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Open Manager to read its briefing.",
        )
    })?;
    let response = request
        .header(AUTHORIZATION, authorization)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 16 * 1024).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(WorkflowError::new(
            WorkflowErrorCode::Denied,
            "Reopen Manager to review the current workspace.",
        )),
        StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "The proposal changed. Read the current Manager briefing.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The Manager briefing is unavailable.",
        )),
    }
}
