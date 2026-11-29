use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::models::workspaces::{
    ChooseWorkspaceOnboarding, CreateWorkspace, SelectWorkspace, WorkspaceRegistry,
};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use reqwest::header::{AUTHORIZATION, HeaderValue};
use reqwest::{Method, StatusCode};
use std::time::Duration;

const SCOPE: &str = "workspaces";
const TIMEOUT: Duration = Duration::from_secs(10);
const RESPONSE_LIMIT: usize = 128 * 1024;

pub(crate) enum WorkspaceOperation {
    Read,
    Create(CreateWorkspace),
    Select(SelectWorkspace),
    Choose(ChooseWorkspaceOnboarding),
}

pub(crate) async fn unlock(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    credential: &str,
) -> Result<WorkspaceRegistry, WorkflowError> {
    let authorization = sessions
        .resolve(credential)
        .ok_or_else(rejected_credential)?;
    let registry = request(
        client,
        host,
        authorization.clone(),
        WorkspaceOperation::Read,
    )
    .await?;
    sessions.remember(SCOPE, authorization);
    Ok(registry)
}

pub(crate) async fn execute(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: WorkspaceOperation,
) -> Result<WorkspaceRegistry, WorkflowError> {
    let authorization = sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Enter the operator credential to manage workspaces.",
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
    operation: WorkspaceOperation,
) -> Result<WorkspaceRegistry, WorkflowError> {
    let (method, path) = match &operation {
        WorkspaceOperation::Read => (Method::GET, "/api/workspaces"),
        WorkspaceOperation::Create(_) => (Method::POST, "/api/workspaces/create"),
        WorkspaceOperation::Select(_) => (Method::POST, "/api/workspaces/select"),
        WorkspaceOperation::Choose(_) => (Method::POST, "/api/workspaces/onboarding"),
    };
    let builder = client
        .request(host, method, path)?
        .header(AUTHORIZATION, authorization)
        .timeout(TIMEOUT);
    let builder = match operation {
        WorkspaceOperation::Read => builder,
        WorkspaceOperation::Create(workspace) => builder.json(&workspace),
        WorkspaceOperation::Select(selection) => builder.json(&selection),
        WorkspaceOperation::Choose(choice) => builder.json(&choice),
    };
    let response = builder.send().await.map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, RESPONSE_LIMIT).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(rejected_credential()),
        StatusCode::SERVICE_UNAVAILABLE => Err(WorkflowError::new(
            WorkflowErrorCode::SetupRequired,
            "The workspace registry is unavailable. Check the local operator setup.",
        )),
        StatusCode::BAD_REQUEST => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Enter a workspace name and choose a writable folder.",
        )),
        StatusCode::NOT_FOUND | StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "The workspace state conflicts with this request. Choose a different folder or reload.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The workspace request could not be completed.",
        )),
    }
}

fn rejected_credential() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Denied,
        "The operator credential was refused.",
    )
}
