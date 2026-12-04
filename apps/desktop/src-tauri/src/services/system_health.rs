use crate::models::system_health::{
    DesktopChannel, HealthCheck, HealthCheckId, HealthState, SystemHealth,
};
use crate::services::host_http::{HostClient, read_json};
use crate::services::local_host::LaunchStatus;
use crate::state::host::ManagedHost;
use reqwest::Method;
use serde::Deserialize;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const HOST_CHECKS: [HealthCheckId; 9] = [
    HealthCheckId::Manager,
    HealthCheckId::Workers,
    HealthCheckId::Provider,
    HealthCheckId::Board,
    HealthCheckId::Repositories,
    HealthCheckId::Worktrees,
    HealthCheckId::Approvals,
    HealthCheckId::Metering,
    HealthCheckId::Sync,
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HostHealth {
    checks: Vec<HealthCheck>,
}

pub(crate) async fn inspect(
    host: &ManagedHost,
    client: &HostClient,
    version: String,
) -> SystemHealth {
    let checked_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| u32::try_from(duration.as_secs()).ok())
        .unwrap_or_default();
    let host_state = match host.status() {
        LaunchStatus::Starting => HealthState::Starting,
        LaunchStatus::Ready(_) => HealthState::Ready,
        LaunchStatus::Failed(..) => HealthState::Unavailable,
    };
    let channel = if cfg!(debug_assertions) {
        DesktopChannel::Development
    } else if !version
        .split('+')
        .next()
        .is_some_and(|number| number.contains('-'))
    {
        DesktopChannel::Release
    } else {
        DesktopChannel::Preview
    };
    let mut checks = vec![entry(HealthCheckId::Host, host_state, checked_at)];
    let upstream = match host_state {
        HealthState::Ready => read_host(host, client).await,
        _ => None,
    };
    if let Some(report) = upstream.filter(|report| matches_ids(&report.checks)) {
        checks.extend(report.checks);
    } else {
        if host_state == HealthState::Ready {
            checks[0].state = HealthState::Unavailable;
        }
        checks.extend(HOST_CHECKS.map(|id| entry(id, HealthState::Unavailable, checked_at)));
    }
    SystemHealth {
        version,
        channel,
        checks,
        last_host_failure: host.last_failure(),
    }
}

fn matches_ids(checks: &[HealthCheck]) -> bool {
    checks.iter().map(|check| check.id).eq(HOST_CHECKS)
}

fn entry(id: HealthCheckId, state: HealthState, checked_at: u32) -> HealthCheck {
    HealthCheck {
        id,
        state,
        checked_at,
        observed_at: None,
    }
}

async fn read_host(host: &ManagedHost, client: &HostClient) -> Option<HostHealth> {
    let response = client
        .request(host, Method::GET, "/api/desktop/system-health")
        .ok()?
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    read_json(response, 4_096).await.ok()
}
