use crate::models::overview::{
    DailyDispatchReceipt, DailyDispatchRequest, DailyPlanView, OverviewPageRequest,
    OverviewPreference, OverviewPreferenceReceipt, OverviewProjection, OverviewView,
};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use reqwest::{
    Method, StatusCode,
    header::{AUTHORIZATION, HeaderValue},
};
use std::time::Duration;

pub(crate) const SCOPE: &str = "overview";
const PATH: &str = "/api/overview";

fn daily_operator(
    sessions: &OperatorSessions,
    from_manager: bool,
) -> Result<HeaderValue, WorkflowError> {
    let scope = if from_manager {
        super::manager::SCOPE
    } else {
        SCOPE
    };
    sessions.get(scope).ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Unlock the originating workspace view to use the Daily plan.",
        )
    })
}

pub(crate) async fn daily_plan(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    from_manager: bool,
) -> Result<DailyPlanView, WorkflowError> {
    let header = daily_operator(sessions, from_manager)?;
    let response = client
        .request(host, Method::GET, "/api/overview/daily-plan")?
        .header(AUTHORIZATION, header)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(denied()),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Daily plan observations unavailable.",
        )),
    }
}

pub(crate) async fn request_daily_dispatch(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    from_manager: bool,
    request: &DailyDispatchRequest,
) -> Result<DailyDispatchReceipt, WorkflowError> {
    let response = client
        .request(host, Method::POST, "/api/overview/daily-plan/dispatch")?
        .header(AUTHORIZATION, daily_operator(sessions, from_manager)?)
        .json(request)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 4096).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(denied()),
        StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "The Daily plan changed. Refresh it before requesting dispatch.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The Daily plan request is unavailable. Reopen Activity before trying again.",
        )),
    }
}

pub(crate) async fn change_preference(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    preference: &OverviewPreference,
) -> Result<OverviewPreferenceReceipt, WorkflowError> {
    let response = client
        .request(host, Method::POST, "/api/overview/preference")?
        .header(AUTHORIZATION, sessions.get(SCOPE).ok_or_else(denied)?)
        .json(preference)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 4096).await?),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(denied()),
        StatusCode::CONFLICT => Err(WorkflowError::new(
            WorkflowErrorCode::Conflict,
            "This attempt changed or needs attention. Review the refreshed session.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The display change could not be confirmed. Refresh Overview before trying again.",
        )),
    }
}

pub(crate) async fn unlock(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    token: &str,
) -> Result<OverviewProjection, WorkflowError> {
    let authorization = sessions.resolve(token).ok_or_else(denied)?;
    let overview = request(client, host, Some(authorization.clone()), None).await?;
    sessions.remember(SCOPE, authorization);
    Ok(overview)
}

pub(crate) async fn read(
    client: &HostClient,
    host: &ManagedHost,
    sessions: &OperatorSessions,
    page: Option<&OverviewPageRequest>,
) -> Result<OverviewProjection, WorkflowError> {
    request(client, host, sessions.get(SCOPE), page).await
}

async fn request(
    client: &HostClient,
    host: &ManagedHost,
    authorization: Option<HeaderValue>,
    page: Option<&OverviewPageRequest>,
) -> Result<OverviewProjection, WorkflowError> {
    let first = OverviewPageRequest {
        page: 1,
        view: Some(OverviewView::Active),
    };
    let mut request = client
        .request(host, Method::GET, PATH)?
        .query(page.unwrap_or(&first));
    if let Some(header) = &authorization {
        request = request.header(AUTHORIZATION, header.clone());
    }
    let response = request
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, 1024 * 1024).await?),
        StatusCode::UNAUTHORIZED if authorization.is_none() => Err(WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Open Overview with the operator token.",
        )),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(denied()),
        StatusCode::BAD_REQUEST => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Supply a positive whole Overview page number.",
        )),
        StatusCode::NOT_FOUND => Err(WorkflowError::new(
            WorkflowErrorCode::SetupRequired,
            "Configure Hermes and local authority to open Overview.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The native worker overview is unavailable. Reconnect to retry.",
        )),
    }
}

fn denied() -> WorkflowError {
    WorkflowError::new(WorkflowErrorCode::Denied, "The operator token was refused.")
}
