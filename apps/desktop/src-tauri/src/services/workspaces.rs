use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::models::workspace_storage_review::{
    WorkspaceStorageReviewRequest, WorkspaceStorageReviewView,
};
use crate::models::workspaces::{
    ChooseWorkspaceOnboarding, CreateWorkspace, SelectWorkspace, WorkspaceFailure,
    WorkspaceRegistry,
};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use reqwest::header::{AUTHORIZATION, HeaderValue};
use reqwest::{Method, StatusCode};
use std::time::Duration;

pub(crate) const SCOPE: &str = "workspaces";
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
    let revision = credential.is_empty().then(|| sessions.revision(SCOPE));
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
    if let Some(revision) = revision {
        if !sessions.remember_if_current(SCOPE, revision, authorization) {
            return Err(WorkflowError::new(
                WorkflowErrorCode::Conflict,
                "Workspace access changed. Open the selected workspace and try again.",
            ));
        }
    } else {
        sessions.remember(SCOPE, authorization);
    }
    Ok(registry)
}

pub(crate) async fn execute(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: WorkspaceOperation,
) -> Result<WorkspaceRegistry, WorkflowError> {
    let result = request(client, host, require_session(sessions)?, operation).await;
    if result.as_ref().is_err_and(|error| error.is_denied()) {
        sessions.clear(SCOPE);
    }
    result
}

pub(crate) fn require_session(sessions: &OperatorSessions) -> Result<HeaderValue, WorkflowError> {
    sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Enter the operator credential to manage workspaces.",
        )
    })
}

pub(crate) async fn review_storage(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    request: WorkspaceStorageReviewRequest,
) -> Result<WorkspaceStorageReviewView, WorkflowError> {
    let method = match request {
        WorkspaceStorageReviewRequest::Read => Method::GET,
        WorkspaceStorageReviewRequest::Decide { .. } => Method::POST,
    };
    let builder = client
        .request(host, method, "/api/workspaces/storage/review")?
        .header(AUTHORIZATION, require_session(sessions)?)
        .timeout(Duration::from_secs(30));
    let builder = match request {
        WorkspaceStorageReviewRequest::Read => builder,
        WorkspaceStorageReviewRequest::Decide { decision } => builder.json(&decision),
    };
    let response = builder.send().await.map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, RESPONSE_LIMIT).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            sessions.clear(SCOPE);
            Err(rejected_credential())
        }
        StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "The storage observation review changed. Refresh the selected workspace.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The workspace storage review is unavailable.",
        )),
    }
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
    let status = response.status();
    if status == StatusCode::OK {
        return Ok(read_json(response, RESPONSE_LIMIT).await?);
    }
    let failure = read_json::<WorkspaceFailure>(response, 1024)
        .await
        .unwrap_or_default();
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(rejected_credential()),
        StatusCode::CONFLICT if failure.busy => Err(WorkflowError::new(
            WorkflowErrorCode::Busy,
            "Another workspace is being prepared. Retry when it finishes.",
        )),
        StatusCode::SERVICE_UNAVAILABLE if failure.empty_folders_kept => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The workspace selection could not be saved. Empty folders created for this attempt were kept. Restart Praxis and retry.",
        )),
        StatusCode::SERVICE_UNAVAILABLE => Err(WorkflowError::new(
            WorkflowErrorCode::SetupRequired,
            "The workspace registry is unavailable. Check the local operator setup.",
        )),
        StatusCode::BAD_REQUEST if failure.empty_folders_kept => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Praxis could not prepare the entire workspace. Empty folders created for this attempt were kept. Check the folder and retry.",
        )),
        StatusCode::BAD_REQUEST => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Enter a workspace name and choose a writable folder.",
        )),
        StatusCode::CONFLICT if failure.empty_folders_kept => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "Workspace registration changed during preparation. Empty folders created for this attempt were kept. Reload and retry.",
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

pub(super) fn rejected_credential() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Denied,
        "The operator credential was refused.",
    )
}
