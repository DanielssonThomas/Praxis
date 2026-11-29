use super::host_http::{HostClient, read_json, transport_error};
use super::workspaces::{rejected_credential, require_session};
use crate::models::project_knowledge::{
    KnowledgeFailure, ProjectKnowledgeRequest, ProjectKnowledgeView,
};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use reqwest::header::AUTHORIZATION;
use reqwest::{Method, StatusCode};
use std::time::Duration;

pub(crate) async fn execute(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: ProjectKnowledgeRequest,
) -> Result<ProjectKnowledgeView, WorkflowError> {
    let authorization = require_session(sessions)?;
    let path = match &operation {
        ProjectKnowledgeRequest::Read(_) => "/api/project-knowledge/read",
        ProjectKnowledgeRequest::Refresh(_) => "/api/project-knowledge/refresh",
        ProjectKnowledgeRequest::Confirm(_) => "/api/project-knowledge/confirm",
    };
    let request = client
        .request(host, Method::POST, path)?
        .header(AUTHORIZATION, authorization)
        .timeout(Duration::from_secs(18));
    let request = match operation {
        ProjectKnowledgeRequest::Read(body) => request.json(&body),
        ProjectKnowledgeRequest::Refresh(body) => request.json(&body),
        ProjectKnowledgeRequest::Confirm(body) => request.json(&body),
    };
    let response = request.send().await.map_err(transport_error)?;
    let status = response.status();
    if status == StatusCode::OK {
        return Ok(read_json(response, 2 * 1024 * 1024).await?);
    }
    let failure = read_json::<KnowledgeFailure>(response, 2_048)
        .await
        .unwrap_or_default();
    let (code, message) = match (status, failure.code.as_str()) {
        (StatusCode::UNAUTHORIZED, _) | (StatusCode::FORBIDDEN, "operator_required") => {
            sessions.clear("workspaces");
            return Err(rejected_credential());
        }
        (_, "disabled") => (
            WorkflowErrorCode::SetupRequired,
            "Enable engineering memory in Settings to view project knowledge.",
        ),
        (_, "source_unavailable") => (
            WorkflowErrorCode::Unavailable,
            "The registered revision could not be inspected. Check the checkout and local Git installation.",
        ),
        (_, "source_changed") => (
            WorkflowErrorCode::Conflict,
            "Refresh the affected sources before using this evidence.",
        ),
        (StatusCode::BAD_REQUEST, _) => (
            WorkflowErrorCode::InvalidInput,
            "Choose a registered repository and checkout.",
        ),
        (StatusCode::NOT_FOUND | StatusCode::CONFLICT, _) => (
            WorkflowErrorCode::Conflict,
            "The selected evidence or repository changed. Reload to see its current state.",
        ),
        _ => (
            WorkflowErrorCode::Unavailable,
            "Project knowledge is unavailable.",
        ),
    };
    Err(WorkflowError::new(code, message))
}
