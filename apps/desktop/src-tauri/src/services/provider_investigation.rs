use crate::models::jira_investigation::{JiraConnection, JiraDecision, JiraInvestigation, JiraRun};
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
use serde::{Serialize, de::DeserializeOwned};
use std::time::Duration;

#[derive(Clone, Copy)]
enum Provider {
    GitHub,
    Jira(Option<JiraConnection>),
}

impl Provider {
    fn scope(self) -> &'static str {
        match self {
            Self::GitHub => "provider-investigation",
            Self::Jira(_) => "jira-investigation",
        }
    }

    fn path<D, R>(self, operation: &InvestigationAction<D, R>) -> (Method, &'static str) {
        use InvestigationAction::{Decide, Investigate, Read, Revoke, SetJiraMirror};
        match (self, operation) {
            (_, SetJiraMirror(_)) => (Method::POST, "/api/provider-investigation/jira/mirror"),
            (Self::GitHub, Read) => (Method::GET, "/api/provider-investigation"),
            (Self::GitHub, Decide(_)) => (Method::POST, "/api/provider-investigation/decision"),
            (Self::GitHub, Revoke(_)) => (Method::POST, "/api/provider-investigation/revoke"),
            (Self::GitHub, Investigate(_)) => {
                (Method::POST, "/api/provider-investigation/investigate")
            }
            (Self::Jira(_), Read) => (Method::GET, "/api/provider-investigation/jira"),
            (Self::Jira(_), Decide(_)) => {
                (Method::POST, "/api/provider-investigation/jira/decision")
            }
            (Self::Jira(_), Revoke(_)) => (Method::POST, "/api/provider-investigation/jira/revoke"),
            (Self::Jira(_), Investigate(_)) => {
                (Method::POST, "/api/provider-investigation/jira/investigate")
            }
        }
    }

    fn limits(self) -> (Duration, usize) {
        match self {
            Self::GitHub => (Duration::from_secs(12), 192 * 1024),
            Self::Jira(Some(JiraConnection::Bearer)) => (Duration::from_secs(20), 2 * 1024 * 1024),
            Self::Jira(_) => (Duration::from_secs(28), 2 * 1024 * 1024),
        }
    }
}

pub(crate) enum InvestigationAction<D, R> {
    Read,
    Decide(D),
    Revoke(InvestigationRevoke),
    SetJiraMirror(bool),
    Investigate(R),
}
pub(crate) type InvestigationOperation =
    InvestigationAction<InvestigationDecision, InvestigationRun>;
pub(crate) type JiraInvestigationOperation = InvestigationAction<JiraDecision, JiraRun>;

pub(crate) async fn unlock(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    credential: &str,
) -> Result<ProviderInvestigation, WorkflowError> {
    unlock_scope(
        client,
        host,
        sessions,
        credential,
        Provider::GitHub,
        InvestigationOperation::Read,
    )
    .await
}

pub(crate) async fn unlock_jira(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    credential: &str,
) -> Result<JiraInvestigation, WorkflowError> {
    unlock_scope(
        client,
        host,
        sessions,
        credential,
        Provider::Jira(None),
        JiraInvestigationOperation::Read,
    )
    .await
}

pub(crate) async fn execute(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: InvestigationOperation,
) -> Result<ProviderInvestigation, WorkflowError> {
    execute_scope(client, host, sessions, Provider::GitHub, operation).await
}

pub(crate) async fn execute_jira(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    operation: JiraInvestigationOperation,
    connection: Option<JiraConnection>,
) -> Result<JiraInvestigation, WorkflowError> {
    execute_scope(
        client,
        host,
        sessions,
        Provider::Jira(connection),
        operation,
    )
    .await
}

async fn unlock_scope<T: DeserializeOwned, D: Serialize, R: Serialize>(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    credential: &str,
    provider: Provider,
    operation: InvestigationAction<D, R>,
) -> Result<T, WorkflowError> {
    let authorization = sessions
        .resolve(credential)
        .ok_or_else(rejected_credential)?;
    let view = request(client, host, authorization.clone(), provider, operation).await?;
    sessions.remember(provider.scope(), authorization);
    Ok(view)
}

async fn execute_scope<T: DeserializeOwned, D: Serialize, R: Serialize>(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    provider: Provider,
    operation: InvestigationAction<D, R>,
) -> Result<T, WorkflowError> {
    let scope = provider.scope();
    let authorization = sessions.get(scope).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            match provider {
                Provider::GitHub => "Enter the operator credential to investigate GitHub sources.",
                Provider::Jira(_) => "Enter the operator credential to investigate Jira sources.",
            },
        )
    })?;
    let result = request(client, host, authorization, provider, operation).await;
    if result.as_ref().is_err_and(|error| error.is_denied()) {
        sessions.clear(scope);
    }
    result
}

async fn request<T: DeserializeOwned, D: Serialize, R: Serialize>(
    client: &HostClient,
    host: &ManagedHost,
    authorization: HeaderValue,
    provider: Provider,
    operation: InvestigationAction<D, R>,
) -> Result<T, WorkflowError> {
    let (method, path) = provider.path(&operation);
    let (timeout, response_limit) = provider.limits();
    let builder = client
        .request(host, method, path)?
        .header(AUTHORIZATION, authorization)
        .timeout(timeout);
    let builder = match provider {
        Provider::Jira(Some(connection)) => builder.query(&[("connection", connection)]),
        _ => builder,
    };
    let builder = match operation {
        InvestigationAction::Read => builder,
        InvestigationAction::SetJiraMirror(enabled) => builder.json(&enabled),
        InvestigationAction::Decide(value) => builder.json(&value),
        InvestigationAction::Revoke(value) => builder.json(&value),
        InvestigationAction::Investigate(value) => builder.json(&value),
    };
    let response = builder.send().await.map_err(transport_error)?;
    let status = response.status();
    if status == StatusCode::OK {
        return Ok(read_json(response, response_limit).await?);
    }
    let failure = read_json::<InvestigationFailure>(response, 1024)
        .await
        .unwrap_or_default();
    Err(response_error(status, &failure.code, provider))
}

fn response_error(status: StatusCode, reason: &str, provider: Provider) -> WorkflowError {
    let (code, message) = match (status, reason) {
        (StatusCode::UNAUTHORIZED, _) | (StatusCode::FORBIDDEN, "operator_required") => {
            return rejected_credential();
        }
        (StatusCode::FORBIDDEN, "denied") => (
            WorkflowErrorCode::Conflict,
            match provider {
                Provider::GitHub => "This read is outside the approved GitHub scope.",
                Provider::Jira(_) => "This read is outside the approved Jira scope.",
            },
        ),
        (StatusCode::BAD_REQUEST, _) => (
            WorkflowErrorCode::InvalidInput,
            match provider {
                Provider::GitHub => {
                    "Review the GitHub repository, issue number and selected read scope."
                }
                Provider::Jira(_) => {
                    "Review the Jira project ID, issue key or type ID and selected read scope."
                }
            },
        ),
        (StatusCode::CONFLICT, "site_unverified") => (
            WorkflowErrorCode::Conflict,
            "The configured Jira Cloud ID does not identify the approved site.",
        ),
        (StatusCode::CONFLICT, "selection_changed") => (
            WorkflowErrorCode::Conflict,
            "The selected workspace changed. Reload investigation settings.",
        ),
        (StatusCode::CONFLICT, "provider_failed") if matches!(provider, Provider::Jira(_)) => (
            WorkflowErrorCode::Conflict,
            "Jira returned a different work item or project. Review the approved resource.",
        ),
        (StatusCode::CONFLICT, _) => (
            WorkflowErrorCode::Conflict,
            "The approval or processing context changed. Review the current scope.",
        ),
        (_, "evidence_limit") => (
            WorkflowErrorCode::Unavailable,
            "The Jira profile reached the local evidence limit.",
        ),
        (_, "provider_failed") => (
            WorkflowErrorCode::Unavailable,
            match provider {
                Provider::GitHub => {
                    "GitHub could not read the approved resource. Check resource access and retry."
                }
                Provider::Jira(_) => {
                    "Jira could not read the approved resource. Check resource access and retry."
                }
            },
        ),
        (_, "provider_unavailable") => (
            WorkflowErrorCode::SetupRequired,
            match provider {
                Provider::GitHub => "The local GitHub connection is unavailable.",
                Provider::Jira(_) => "The local Jira connection is unavailable.",
            },
        ),
        _ => (
            WorkflowErrorCode::Unavailable,
            "The local investigation state could not be read.",
        ),
    };
    WorkflowError::new(code, message)
}

fn rejected_credential() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Denied,
        "The operator credential was refused.",
    )
}
