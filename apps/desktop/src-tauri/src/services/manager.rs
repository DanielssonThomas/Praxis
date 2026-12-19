use crate::models::manager::{
    ManagerCatalogEntry, ManagerCatalogKind, ManagerFrame, ManagerHistory, ManagerTurnRequest,
};
use crate::models::manager_delegation::{ManagerDelegationRequest, ManagerDelegationView};
use crate::models::manager_workflow::{ManagerWorkflowRequest, ManagerWorkflowView};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::state::host::ManagedHost;
use crate::state::manager_stream::ManagerStreams;
use crate::state::operator::OperatorSessions;
use reqwest::{Method, Response, StatusCode, header::AUTHORIZATION};
use serde::Deserialize;
use std::time::Duration;

pub(crate) const SCOPE: &str = "manager";
const PATH: &str = "/api/manager/turn";
const GENERATION_HEADER: &str = "praxis-manager-generation";
const MAX_FRAME: usize = 128 * 1024;

pub(crate) async fn unlock(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    streams: &ManagerStreams,
    token: &str,
) -> Result<ManagerHistory, WorkflowError> {
    let authorization = sessions.resolve(token).ok_or_else(denied)?;
    let response = client
        .request(host, Method::GET, PATH)?
        .header(AUTHORIZATION, authorization.clone())
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(transport_error)?;
    let response = accepted(response)?;
    let generation = reset_generation(&response);
    let history = read_json(response, 1024 * 1024).await?;
    streams.observe_reset_generation(generation);
    sessions.remember(SCOPE, authorization);
    Ok(history)
}

pub(crate) async fn catalog(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    kind: ManagerCatalogKind,
) -> Result<Vec<ManagerCatalogEntry>, WorkflowError> {
    let authorization = sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Open Manager before checking its Hermes capabilities.",
        )
    })?;
    let path = match kind {
        ManagerCatalogKind::Skills => "/api/manager/catalog/skills",
        ManagerCatalogKind::Tools => "/api/manager/catalog/tools",
    };
    let response = client
        .request(host, Method::GET, path)?
        .header(AUTHORIZATION, authorization)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 4 * 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            sessions.clear(SCOPE);
            Err(denied())
        }
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Hermes could not report the current Manager catalog.",
        )),
    }
}

pub(crate) async fn workflow(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    request: ManagerWorkflowRequest,
) -> Result<ManagerWorkflowView, WorkflowError> {
    let authorization = sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Open Manager before reviewing workflows.",
        )
    })?;
    let response = client
        .request(host, Method::POST, "/api/manager/workflow")?
        .header(AUTHORIZATION, authorization)
        .json(&request)
        .timeout(Duration::from_secs(40))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED => {
            sessions.clear(SCOPE);
            Err(denied())
        }
        StatusCode::FORBIDDEN => Err(WorkflowError::new(
            WorkflowErrorCode::Denied,
            "This workflow is outside the current approval or task grant.",
        )),
        StatusCode::BAD_REQUEST => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Choose a valid workflow example or review revision.",
        )),
        StatusCode::CONFLICT | StatusCode::NOT_FOUND => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "The workflow review could not settle. Refresh evidence and check the remaining questions.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Workflow curation is unavailable. Check the local curation configuration and retry.",
        )),
    }
}

pub(crate) async fn delegation(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    request: ManagerDelegationRequest,
) -> Result<ManagerDelegationView, WorkflowError> {
    let scope = if request.workspace_preferences() {
        super::workspaces::SCOPE
    } else {
        SCOPE
    };
    let authorization = sessions.get(scope).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Open the workspace or Manager first.",
        )
    })?;
    let response = client
        .request(host, Method::POST, "/api/manager/delegation")?
        .header(AUTHORIZATION, authorization)
        .json(&request)
        .timeout(Duration::from_secs(45))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED => {
            sessions.clear(scope);
            Err(denied())
        }
        code => {
            #[derive(Deserialize)]
            struct Failure {
                code: String,
            }
            let reason = read_json::<Failure>(response, 4096)
                .await
                .ok()
                .map(|failure| failure.code);
            match reason.as_deref() {
                Some("collaboration_scope") => {
                    return Err(WorkflowError::new(
                        WorkflowErrorCode::InvalidInput,
                        "Review the collaboration roles, disjoint paths, and settled handoffs before trying again.",
                    ));
                }
                Some("collaboration_profile") => {
                    return Err(WorkflowError::new(
                        WorkflowErrorCode::InvalidInput,
                        "Select a worker profile with an effective local terminal tool and Git for collaboration.",
                    ));
                }
                _ => (),
            }
            let kind = match code {
                StatusCode::BAD_REQUEST => WorkflowErrorCode::InvalidInput,
                StatusCode::FORBIDDEN => WorkflowErrorCode::Denied,
                StatusCode::CONFLICT => WorkflowErrorCode::Conflict,
                _ => WorkflowErrorCode::Unavailable,
            };
            let detail = delegation_guidance(reason.as_deref());
            Err(WorkflowError::new(kind, detail))
        }
    }
}

fn delegation_guidance(reason: Option<&str>) -> &'static str {
    match reason {
        Some("profile_in_use") => {
            "The current profile is preparing an approved worker. Retry after dispatch or a confirmed failure in Activity."
        }
        Some("profile_required") => {
            "Choose a separate file-capable Hermes 0.23.5 profile on the managed dispatcher."
        }
        Some("scope_changed" | "invalidated") => {
            "The selected workspace, worker profile or approved source changed. Refresh and review the scope again."
        }
        Some("invalid_input") => {
            "Enter an exact Git ref, explicit acceptance criteria and allowed paths."
        }
        Some("collaboration_disabled") => {
            "Enable coordinated tasks in Workspace Settings before requesting a role."
        }
        _ => "Manager delegation is unavailable. Refresh and retry.",
    }
}

#[test]
fn profile_selection_explains_safe_retry_after_admission() {
    let guidance = delegation_guidance(Some("profile_in_use"));
    assert!(guidance.contains("preparing"));
    assert!(guidance.contains("after dispatch"));
    assert!(guidance.contains("Activity"));
    assert!(!delegation_guidance(Some("untrusted")).contains("untrusted"));
}

pub(crate) async fn reset(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    streams: &ManagerStreams,
) -> Result<(), WorkflowError> {
    let authorization = sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Open Manager with the operator token before resetting.",
        )
    })?;
    let _active = streams.claim().ok_or_else(reset_busy)?;
    let previous = streams.reset_generation();
    let mut request = client
        .request(host, Method::POST, "/api/manager/reset")?
        .header(AUTHORIZATION, authorization)
        .timeout(Duration::from_secs(25));
    if let Some(generation) = &previous {
        request = request
            .header(GENERATION_HEADER, generation.as_str())
            .header("idempotency-key", format!("desktop-reset-{generation}"));
    }
    let response = request.send().await.map_err(transport_error)?;
    match response.status() {
        StatusCode::NO_CONTENT => {
            let generation = reset_generation(&response);
            if previous.is_some() && generation.is_none() {
                return Err(WorkflowError::new(
                    WorkflowErrorCode::Unavailable,
                    "The reset receipt is unavailable. Reopen Manager to check the conversation.",
                ));
            }
            streams.advance_reset_generation(previous.as_deref(), generation);
            Ok(())
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            sessions.clear(SCOPE);
            streams.observe_reset_generation(None);
            Err(denied())
        }
        StatusCode::CONFLICT => {
            let reason = read_json::<ManagerConflict>(response, 1024)
                .await
                .ok()
                .and_then(|body| body.code);
            if reason.as_deref() == Some("reset_conflict") {
                return Err(WorkflowError::new(
                    WorkflowErrorCode::Conflict,
                    "The Manager conversation or workspace changed. Reopen Manager before resetting.",
                ));
            }
            Err(reset_busy())
        }
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The Manager conversation could not be reset. Try again.",
        )),
    }
}

fn reset_generation(response: &Response) -> Option<String> {
    let value = response.headers().get(GENERATION_HEADER)?.to_str().ok()?;
    (value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
    .then(|| value.to_owned())
}
fn reset_busy() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Busy,
        "Wait for the current Manager turn to settle before resetting.",
    )
}

pub(crate) async fn stream(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    streams: &ManagerStreams,
    request: ManagerTurnRequest,
    publish: impl FnMut(ManagerFrame) -> bool,
) -> Result<(), WorkflowError> {
    if !request.is_valid() {
        return Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Supply a valid manager turn.",
        ));
    }
    let authorization = sessions.get(SCOPE).ok_or_else(|| {
        WorkflowError::new(WorkflowErrorCode::Locked, "Open Manager before sending.")
    })?;
    let active = streams
        .claim()
        .ok_or_else(|| WorkflowError::new(WorkflowErrorCode::Busy, "Wait for the current turn."))?;
    let workspace_init = request.is_workspace_init();
    let request = client
        .request(host, Method::POST, PATH)?
        .header(AUTHORIZATION, authorization)
        .json(&request);
    tokio::select! {
        _ = active.disconnected() => Ok(()),
        result = async {
            let response = request.send().await.map_err(transport_error)?;
            if matches!(response.status(), StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
                sessions.clear(SCOPE);
            }
            if workspace_init && response.status() == StatusCode::CONFLICT {
                return Err(workspace_init_conflict(response).await);
            }
            stream_frames(accepted(response)?, publish).await
        } => result
    }
}

#[derive(Deserialize)]
struct ManagerConflict {
    code: Option<String>,
}

async fn workspace_init_conflict(response: Response) -> WorkflowError {
    let reason = read_json::<ManagerConflict>(response, 1024)
        .await
        .ok()
        .and_then(|body| body.code);
    if reason.as_deref() == Some("uncertain") {
        return WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "Hermes may already have accepted workspace /init. Praxis kept the attempt and will not send it again.",
        );
    }
    if reason.as_deref() == Some("retryable") {
        return WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Workspace /init could not start. Run /init to retry preparation or continue with Manager chat.",
        );
    }
    let message = match reason.as_deref() {
        Some("scope_changed") => {
            "The selected workspace changed. Reopen Manager to view its current state."
        }
        Some("not_ready") => "Finish repository registration before using workspace /init.",
        _ => "Praxis could not resume workspace /init.",
    };
    WorkflowError::new(WorkflowErrorCode::InvalidInput, message)
}

async fn stream_frames(
    mut response: Response,
    mut publish: impl FnMut(ManagerFrame) -> bool,
) -> Result<(), WorkflowError> {
    let mut pending = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        for line in chunk.split_inclusive(|byte| *byte == b'\n') {
            if line.len() > MAX_FRAME.saturating_sub(pending.len()) {
                return Err(interrupted());
            }
            pending.extend_from_slice(line);
            if pending.ends_with(b"\n") {
                let frame: ManagerFrame =
                    serde_json::from_slice(&pending).map_err(|_| interrupted())?;
                pending.clear();
                if matches!(frame, ManagerFrame::Error) {
                    return Err(interrupted());
                }
                let settled = frame.settled();
                if !publish(frame) || settled {
                    return Ok(());
                }
            }
        }
    }
    Err(interrupted())
}

fn accepted(response: Response) -> Result<Response, WorkflowError> {
    match response.status() {
        StatusCode::OK => Ok(response),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(denied()),
        StatusCode::LOCKED => Err(WorkflowError::new(
            WorkflowErrorCode::Busy,
            "Wait for the current Manager turn to settle, then reconnect.",
        )),
        StatusCode::SERVICE_UNAVAILABLE => Err(WorkflowError::new(
            WorkflowErrorCode::SetupRequired,
            "Configure the local operator and named Hermes manager.",
        )),
        StatusCode::BAD_REQUEST | StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "The manager could not accept this turn.",
        )),
        _ => Err(interrupted()),
    }
}

fn denied() -> WorkflowError {
    WorkflowError::new(WorkflowErrorCode::Denied, "The operator token was refused.")
}

fn interrupted() -> WorkflowError {
    WorkflowError::new(
        WorkflowErrorCode::Interrupted,
        "The manager stream was interrupted. Reconnect to continue.",
    )
}
