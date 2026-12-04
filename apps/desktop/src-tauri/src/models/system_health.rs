use crate::models::host_diagnostics::HostFailureRecord;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HealthCheckId {
    Host,
    Manager,
    Workers,
    Provider,
    Board,
    Repositories,
    Worktrees,
    Approvals,
    Metering,
    Sync,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HealthState {
    Ready,
    Starting,
    Unavailable,
    Unconfigured,
    Disabled,
    Stale,
    Unverified,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HealthCheck {
    pub(crate) id: HealthCheckId,
    pub(crate) state: HealthState,
    pub(crate) checked_at: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) observed_at: Option<u32>,
}

#[derive(Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemHealth {
    pub(crate) version: String,
    pub(crate) channel: DesktopChannel,
    pub(crate) checks: Vec<HealthCheck>,
    pub(crate) last_host_failure: Option<HostFailureRecord>,
}

#[derive(Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum DesktopChannel {
    Development,
    Preview,
    Release,
}
