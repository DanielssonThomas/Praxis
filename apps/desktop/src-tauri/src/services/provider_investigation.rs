use crate::models::provider_investigation::{
    InvestigationDecision, InvestigationFailure, InvestigationRevoke, InvestigationRun,
    ProviderInvestigation,
};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use reqwest::header::{AUTHORIZATION, HeaderValue};
use reqwest::{Method, StatusCode};
use std::time::Duration;

const SCOPE: &str = "provider-investigation";
const TIMEOUT: Duration = Duration::from_secs(12);
const RESPONSE_LIMIT: usize = 192 * 1024;

pub(crate) enum InvestigationOperation {
    Read,
    Decide(InvestigationDecision),
    Revoke(InvestigationRevoke),
    Investigate(InvestigationRun),
}

pub(crate) async fn unlock(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    credential: &str,
) -> Result<ProviderInvestigation, WorkflowError> {
    let authorization = sessions
        .resolve(credential)
        .ok_or_else(rejected_credential)?;
    let view = request(
        client,
        host,
        authorization.clone(),
        InvestigationOperation::Read,
    )
    .await?;
    sessions.remember(SCOPE, authorization);
    Ok(view)
}

pub(crate) async fn execute(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: InvestigationOperation,
) -> Result<ProviderInvestigation, WorkflowError> {
    let authorization = sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Enter the operator credential to investigate GitHub sources.",
        )
    })?;
    let result = request(client, host, authorization, operation).await;
    if result.as_ref().is_err_and(|error| error.is_denied()) {
        sessions.clear(SCOPE);
    }
    result
}

async fn request(
    client: &HostClient,
    host: &ManagedHost,
    authorization: HeaderValue,
    operation: InvestigationOperation,
) -> Result<ProviderInvestigation, WorkflowError> {
    let (method, path) = match &operation {
        InvestigationOperation::Read => (Method::GET, "/api/provider-investigation"),
        InvestigationOperation::Decide(_) => (Method::POST, "/api/provider-investigation/decision"),
        InvestigationOperation::Revoke(_) => (Method::POST, "/api/provider-investigation/revoke"),
        InvestigationOperation::Investigate(_) => {
            (Method::POST, "/api/provider-investigation/investigate")
        }
    };
    let builder = client
        .request(host, method, path)?
        .header(AUTHORIZATION, authorization)
        .timeout(TIMEOUT);
    let builder = match operation {
        InvestigationOperation::Read => builder,
        InvestigationOperation::Decide(value) => builder.json(&value),
        InvestigationOperation::Revoke(value) => builder.json(&value),
        InvestigationOperation::Investigate(value) => builder.json(&value),
    };
    let response = builder.send().await.map_err(transport_error)?;
    let status = response.status();
    if status == StatusCode::OK {
        return Ok(read_json(response, RESPONSE_LIMIT).await?);
    }
    let failure = read_json::<InvestigationFailure>(response, 1024)
        .await
        .unwrap_or_default();
    let (code, message) = match (status, failure.code.as_str()) {
        (StatusCode::UNAUTHORIZED, _) | (StatusCode::FORBIDDEN, "operator_required") => {
            return Err(rejected_credential());
        }
        (StatusCode::FORBIDDEN, "denied") => (
            WorkflowErrorCode::Conflict,
            "This read is outside the approved GitHub scope.",
        ),
        (StatusCode::BAD_REQUEST, _) => (
            WorkflowErrorCode::InvalidInput,
            "Review the GitHub repository, issue number and selected read scope.",
        ),
        (StatusCode::CONFLICT, "selection_changed") => (
            WorkflowErrorCode::Conflict,
            "The selected workspace changed. Reload investigation settings.",
        ),
        (StatusCode::CONFLICT, _) => (
            WorkflowErrorCode::Conflict,
            "The approval or processing context changed. Review the current scope.",
        ),
        (_, "provider_failed") => (
            WorkflowErrorCode::Unavailable,
            "GitHub could not read the approved resource. Check resource access and retry.",
        ),
        (_, "provider_unavailable") => (
            WorkflowErrorCode::SetupRequired,
            "The local GitHub connection is unavailable.",
        ),
        _ => (
            WorkflowErrorCode::Unavailable,
            "The local investigation state could not be read.",
        ),
    };
    Err(WorkflowError::new(code, message))
}

fn rejected_credential() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Denied,
        "The operator credential was refused.",
    )
}
