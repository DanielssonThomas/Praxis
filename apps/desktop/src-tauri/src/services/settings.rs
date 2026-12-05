use crate::models::settings::{DisplayTheme, PortableSettings};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::state::host::ManagedHost;
use reqwest::{Method, StatusCode};
use serde::{Serialize, de::DeserializeOwned};
use std::time::Duration;

const SETTINGS_PATH: &str = "/api/settings";
const TIMEOUT: Duration = Duration::from_secs(5);
const RESPONSE_LIMIT: usize = 16 * 1024;

pub(crate) async fn read(
    client: &HostClient,
    host: &ManagedHost,
) -> Result<PortableSettings, WorkflowError> {
    request::<PortableSettings, _>(client, host, Method::GET, None).await
}

pub(crate) async fn save(
    client: &HostClient,
    host: &ManagedHost,
    settings: PortableSettings,
) -> Result<PortableSettings, WorkflowError> {
    request(client, host, Method::PUT, Some(settings)).await
}

pub(crate) async fn save_theme(
    client: &HostClient,
    host: &ManagedHost,
    theme: DisplayTheme,
) -> Result<DisplayTheme, WorkflowError> {
    #[derive(Serialize)]
    struct ThemeChange {
        theme: DisplayTheme,
    }

    request(client, host, Method::PATCH, Some(ThemeChange { theme })).await
}

async fn request<Body: Serialize, Response: DeserializeOwned>(
    client: &HostClient,
    host: &ManagedHost,
    method: Method,
    body: Option<Body>,
) -> Result<Response, WorkflowError> {
    let builder = client
        .request(host, method, SETTINGS_PATH)?
        .timeout(TIMEOUT);
    let builder = match body {
        Some(body) => builder.json(&body),
        None => builder,
    };
    let response = builder.send().await.map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => Ok(read_json(response, RESPONSE_LIMIT).await?),
        StatusCode::BAD_REQUEST => Err(WorkflowError::new(
            WorkflowErrorCode::InvalidInput,
            "Check the portable settings values. The previous settings were kept.",
        )),
        _ => Err(WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "The local settings are unavailable. Check the settings file and its permissions.",
        )),
    }
}
