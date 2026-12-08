use crate::models::kanban::{
    KanbanBoard, KanbanError, KanbanExecutionReceipt, KanbanExecutionRequest,
    KanbanForecastReceipt, KanbanForecastRequest, KanbanIssueTarget, KanbanLinkReceipt,
};
use crate::services::browser;
use crate::services::host_http::{HostClient, read_json, transport_error};
use crate::state::host::ManagedHost;
use reqwest::{
    Method, RequestBuilder, StatusCode, Url,
    header::{AUTHORIZATION, HeaderValue},
};
use serde::Deserialize;
use std::time::Duration;

const BOARD_PATH: &str = "/api/kanban";
const LINK_PATH: &str = "/api/kanban/link";
const FORECAST_PATH: &str = "/api/kanban/forecast";
const EXECUTION_PATH: &str = "/api/kanban/execution";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const BOARD_LIMIT: usize = 16 * 1024 * 1024;
const LINK_LIMIT: usize = 2 * 1024;

pub(crate) struct KanbanService<'a> {
    client: &'a HostClient,
    host: &'a ManagedHost,
}

impl<'a> KanbanService<'a> {
    pub(crate) fn new(client: &'a HostClient, host: &'a ManagedHost) -> Self {
        Self { client, host }
    }

    pub(crate) async fn list(
        &self,
        authorization: Option<HeaderValue>,
    ) -> Result<KanbanBoard, KanbanError> {
        let response = self
            .request(Method::GET, BOARD_PATH, authorization)?
            .send()
            .await
            .map_err(transport_error)?;
        match response.status() {
            StatusCode::OK => Ok(read_json(response, BOARD_LIMIT).await?),
            StatusCode::UNAUTHORIZED => Err(KanbanError::OperatorRequired),
            StatusCode::FORBIDDEN => Err(KanbanError::ScopeUnavailable),
            StatusCode::NOT_FOUND => Err(KanbanError::SetupRequired),
            _ => Err(KanbanError::BoardUnavailable),
        }
    }

    pub(crate) async fn link(
        &self,
        authorization: Option<HeaderValue>,
        target: KanbanIssueTarget,
    ) -> Result<KanbanLinkReceipt, KanbanError> {
        let response = self
            .request(Method::POST, LINK_PATH, authorization)?
            .json(&target)
            .send()
            .await
            .map_err(transport_error)?;
        match response.status() {
            StatusCode::OK => Ok(read_json(response, LINK_LIMIT).await?),
            StatusCode::UNAUTHORIZED => Err(KanbanError::OperatorRequired),
            StatusCode::BAD_REQUEST => Err(KanbanError::InvalidIssue),
            StatusCode::NOT_FOUND => Err(KanbanError::IssueNotFound),
            StatusCode::FORBIDDEN => {
                // The existing host distinguishes provider and operator rejection by its typed code.
                let rejection: HostRejection = read_json(response, LINK_LIMIT).await?;
                if rejection.code.as_deref() == Some("unauthorized") {
                    Err(KanbanError::ProviderDenied)
                } else {
                    Err(KanbanError::ScopeUnavailable)
                }
            }
            _ => Err(KanbanError::BoardUnavailable),
        }
    }

    pub(crate) async fn post_intake<T: serde::Serialize, R: serde::de::DeserializeOwned>(
        &self,
        authorization: Option<HeaderValue>,
        path: &'static str,
        payload: T,
        limit: usize,
        timeout: Option<Duration>,
    ) -> Result<R, KanbanError> {
        let authorization = authorization.ok_or(KanbanError::OperatorRequired)?;
        let response = self
            .request(Method::POST, path, Some(authorization))?
            .timeout(timeout.unwrap_or(REQUEST_TIMEOUT))
            .json(&payload)
            .send()
            .await
            .map_err(transport_error)?;
        match response.status() {
            StatusCode::OK | StatusCode::ACCEPTED => Ok(read_json(response, limit).await?),
            StatusCode::UNAUTHORIZED => Err(KanbanError::OperatorRequired),
            StatusCode::FORBIDDEN => Err(KanbanError::ScopeUnavailable),
            StatusCode::BAD_REQUEST => Err(KanbanError::InvalidIssue),
            StatusCode::NOT_FOUND => Err(KanbanError::IssueNotFound),
            _ => Err(KanbanError::BoardUnavailable),
        }
    }

    pub(crate) async fn save_forecast(
        &self,
        authorization: Option<HeaderValue>,
        request: KanbanForecastRequest,
    ) -> Result<KanbanForecastReceipt, KanbanError> {
        let authorization = authorization.ok_or(KanbanError::OperatorRequired)?;
        let response = self
            .request(Method::POST, FORECAST_PATH, Some(authorization))?
            .json(&request)
            .send()
            .await
            .map_err(transport_error)?;
        match response.status() {
            StatusCode::OK => Ok(read_json(response, LINK_LIMIT).await?),
            StatusCode::UNAUTHORIZED => Err(KanbanError::OperatorRequired),
            StatusCode::FORBIDDEN => Err(KanbanError::ScopeUnavailable),
            StatusCode::BAD_REQUEST => Err(KanbanError::InvalidForecast),
            StatusCode::CONFLICT => Err(KanbanError::ForecastStale),
            StatusCode::NOT_FOUND => Err(KanbanError::IssueNotFound),
            _ => Err(KanbanError::BoardUnavailable),
        }
    }

    pub(crate) async fn ticket_execution(
        &self,
        authorization: Option<HeaderValue>,
        request: KanbanExecutionRequest,
    ) -> Result<KanbanExecutionReceipt, KanbanError> {
        let reply = self
            .post_intake(
                authorization.clone(),
                EXECUTION_PATH,
                &request,
                3 * 1024 * 1024,
                None,
            )
            .await
            .map_err(|error| match error {
                KanbanError::InvalidIssue
                | KanbanError::IssueNotFound
                | KanbanError::BoardUnavailable => KanbanError::TicketExecutionUnavailable,
                other => other,
            })?;
        match (request, reply) {
            (
                KanbanExecutionRequest::Preview { .. },
                HostExecutionReply::Preview { png_base64 },
            ) => Ok(KanbanExecutionReceipt::Preview { png_base64 }),
            (KanbanExecutionRequest::Retry { .. }, HostExecutionReply::Retry) => {
                Ok(KanbanExecutionReceipt::Retry)
            }
            (KanbanExecutionRequest::ClosePreview { .. }, HostExecutionReply::ClosePreview) => {
                Ok(KanbanExecutionReceipt::ClosePreview)
            }
            (
                KanbanExecutionRequest::Archive { .. },
                HostExecutionReply::Archive { request_id },
            ) => Ok(KanbanExecutionReceipt::Archive { request_id }),
            (
                KanbanExecutionRequest::ReleaseMerged { .. },
                HostExecutionReply::ReleaseMerged {
                    release_id,
                    retention,
                },
            ) => Ok(KanbanExecutionReceipt::ReleaseMerged {
                release_id,
                retention,
            }),
            (KanbanExecutionRequest::Stop { .. }, HostExecutionReply::Stop { request_id }) => {
                Ok(KanbanExecutionReceipt::Stop { request_id })
            }
            (
                KanbanExecutionRequest::Message { .. },
                HostExecutionReply::Message { request_id },
            ) => Ok(KanbanExecutionReceipt::Message { request_id }),
            (
                KanbanExecutionRequest::OpenPreview {
                    workspace_id,
                    board,
                    native_id,
                    run_id,
                },
                HostExecutionReply::OpenPreview {
                    preview_id,
                    endpoint,
                },
            ) => {
                let opened = match owned_preview_url(&endpoint) {
                    Some(url) => tokio::task::spawn_blocking(move || browser::open(url.as_str()))
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .is_some(),
                    None => false,
                };
                if opened {
                    return Ok(KanbanExecutionReceipt::OpenPreview { preview_id });
                }
                let _ = self
                    .post_intake::<_, HostExecutionReply>(
                        authorization,
                        EXECUTION_PATH,
                        KanbanExecutionRequest::ClosePreview {
                            workspace_id,
                            board,
                            native_id,
                            run_id,
                            preview_id,
                        },
                        LINK_LIMIT,
                        None,
                    )
                    .await;
                Err(KanbanError::PreviewBrowserUnavailable)
            }
            _ => Err(KanbanError::BoardUnavailable),
        }
    }

    pub(crate) async fn verified_url(
        &self,
        authorization: Option<HeaderValue>,
        target: &KanbanIssueTarget,
    ) -> Result<Url, KanbanError> {
        let board = self.list(authorization).await?;
        verified_issue_url(board, target)
    }

    fn request(
        &self,
        method: Method,
        path: &'static str,
        authorization: Option<HeaderValue>,
    ) -> Result<RequestBuilder, KanbanError> {
        let request =
            self.client
                .request(self.host, method, path)?
                .timeout(if path == EXECUTION_PATH {
                    Duration::from_secs(100)
                } else {
                    REQUEST_TIMEOUT
                });
        Ok(match authorization {
            Some(authorization) => request.header(AUTHORIZATION, authorization),
            None => request,
        })
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum HostExecutionReply {
    Preview {
        png_base64: String,
    },
    Retry,
    OpenPreview {
        preview_id: String,
        endpoint: String,
    },
    ClosePreview,
    Archive {
        request_id: String,
    },
    ReleaseMerged {
        release_id: String,
        retention: String,
    },
    Stop {
        request_id: String,
    },
    Message {
        request_id: String,
    },
}

fn owned_preview_url(endpoint: &str) -> Option<Url> {
    let url = Url::parse(endpoint).ok()?;
    let port = url.port()?;
    (port >= 1024
        && endpoint == format!("http://127.0.0.1:{port}")
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1"))
    .then_some(url)
}

#[derive(Deserialize)]
struct HostRejection {
    code: Option<String>,
}

fn verified_issue_url(board: KanbanBoard, target: &KanbanIssueTarget) -> Result<Url, KanbanError> {
    let issue = board
        .tasks
        .into_iter()
        .find(|task| task.native_id == target.native_id)
        .and_then(|task| {
            task.links.into_iter().find(|issue| {
                issue.repository == target.repository && issue.number == target.number
            })
        })
        .ok_or(KanbanError::IssueNotFound)?;

    let (owner, repository) = issue
        .repository
        .split_once('/')
        .ok_or(KanbanError::InvalidIssue)?;
    if !valid_repository(owner, repository) {
        return Err(KanbanError::InvalidIssue);
    }
    let mut url = Url::parse("https://github.com").map_err(|_| KanbanError::BrowserUnavailable)?;
    url.path_segments_mut()
        .map_err(|_| KanbanError::BrowserUnavailable)?
        .push(owner)
        .push(repository)
        .push("issues")
        .push(&issue.number.to_string());
    Ok(url)
}

fn valid_repository(owner: &str, repository: &str) -> bool {
    (1..=39).contains(&owner.len())
        && owner.as_bytes()[0].is_ascii_alphanumeric()
        && owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && (1..=100).contains(&repository.len())
        && !matches!(repository, "." | "..")
        && repository
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub(crate) fn open_issue_in_browser(url: Url) -> Result<(), KanbanError> {
    browser::open(url.as_str()).map_err(|_| KanbanError::BrowserUnavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preview_open_accepts_only_the_owned_http_loopback_origin() {
        assert!(owned_preview_url("http://127.0.0.1:61002").is_some());
        for endpoint in [
            "http://127.0.0.1:61002/foreign",
            "http://127.0.0.1:61002?other",
            "http://user@127.0.0.1:61002",
            "https://127.0.0.1:61002",
            "http://localhost:61002",
            "http://127.0.0.1:80",
            "http://192.0.2.10:61002",
        ] {
            assert!(owned_preview_url(endpoint).is_none());
        }
    }

    #[test]
    fn opens_only_the_exact_issue_already_present_on_the_selected_task() {
        fn board(repository: &str) -> KanbanBoard {
            serde_json::from_value(json!({
                "tasks": [{
                    "nativeId": "t_01234567",
                    "task": { "id": "task_1", "title": "Fixture" },
                    "assignee": null, "status": "ready",
                    "links": [{ "provider": "github", "repository": repository, "number": 42 }],
                }],
                "provider": { "available": true }
            }))
            .unwrap()
        }

        let mut target: KanbanIssueTarget = serde_json::from_value(json!({
            "nativeId": "t_01234567", "repository": "fixture/project", "number": 42
        }))
        .unwrap();
        assert_eq!(
            verified_issue_url(board("fixture/project"), &target)
                .unwrap()
                .as_str(),
            "https://github.com/fixture/project/issues/42"
        );
        assert!(matches!(
            verified_issue_url(board("other/project"), &target),
            Err(KanbanError::IssueNotFound)
        ));
        target.repository = "fixture/..".into();
        assert!(matches!(
            verified_issue_url(board("fixture/.."), &target),
            Err(KanbanError::InvalidIssue)
        ));
    }
}
