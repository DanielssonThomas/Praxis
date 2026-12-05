use crate::models::dispatcher_transfer::{DispatcherTransferApproval, DispatcherTransferView};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::services::manager::SCOPE;
use crate::state::{host::ManagedHost, operator::OperatorSessions};
use reqwest::{Method, StatusCode, header::AUTHORIZATION};
use std::time::Duration;

const PATH: &str = "/api/manager/dispatcher-transfer";

pub(crate) async fn transfer(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    approval: Option<DispatcherTransferApproval>,
) -> Result<DispatcherTransferView, WorkflowError> {
    let authorization = sessions
        .get(SCOPE)
        .or_else(|| sessions.resolve(""))
        .ok_or_else(|| {
            WorkflowError::new(
                WorkflowErrorCode::Locked,
                "Open the local operator connection before reviewing native dispatch.",
            )
        })?;
    let request = if let Some(approval) = approval {
        if !approval.is_valid() {
            return Err(WorkflowError::new(
                WorkflowErrorCode::InvalidInput,
                "Review and explicitly approve this exact dispatcher transfer.",
            ));
        }
        client.request(host, Method::POST, PATH)?.json(&approval)
    } else {
        client.request(host, Method::GET, PATH)?
    };
    let response = request
        .header(AUTHORIZATION, authorization)
        .timeout(Duration::from_secs(180))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 4096).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            sessions.clear(SCOPE);
            Err(WorkflowError::new(
                WorkflowErrorCode::Locked,
                "Open Manager again to review the local dispatcher.",
            ))
        }
        StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "Check the selected workspace. Wait for both Hermes profiles and all prepared work to settle, then refresh the review.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "This setup could not qualify a managed dispatcher transfer.",
        )),
    }
}
