use crate::models::system_health::{
    DesktopChannel, HealthCheck, HealthCheckId, HealthState, SystemHealth,
};
use crate::services::host_http::{HostClient, read_json};
use crate::services::local_host::LaunchStatus;
use crate::state::host::ManagedHost;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::Path;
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
        channel: channel(&version),
        version,
        checks,
        last_host_failure: host.last_failure(),
    }
}

pub(crate) fn report_for_export(
    host: &ManagedHost,
    version: String,
    checks: Vec<HealthCheck>,
) -> Option<SystemHealth> {
    let (host_check, upstream) = checks.split_first()?;
    if host_check.id != HealthCheckId::Host || !matches_ids(upstream) {
        return None;
    }
    Some(SystemHealth {
        channel: channel(&version),
        version,
        checks,
        last_host_failure: host.last_failure(),
    })
}

pub(crate) fn save_report(destination: &Path, report: &SystemHealth) -> io::Result<()> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Export<'a> {
        schema_version: u8,
        #[serde(flatten)]
        report: &'a SystemHealth,
    }
    let bytes = serde_json::to_vec_pretty(&Export {
        schema_version: 1,
        report,
    })?;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?
        .write_all(&bytes)
}

fn channel(version: &str) -> DesktopChannel {
    if cfg!(debug_assertions) {
        DesktopChannel::Development
    } else if !version
        .split('+')
        .next()
        .is_some_and(|number| number.contains('-'))
    {
        DesktopChannel::Release
    } else {
        DesktopChannel::Preview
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::host_diagnostics::{HostFailureCause, HostFailurePhase, HostFailureRecord};

    #[test]
    fn export_serializes_only_the_closed_diagnostic_and_does_not_replace_a_file() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("diagnostic.json");
        let report = SystemHealth {
            version: "0.1.0".into(),
            channel: DesktopChannel::Development,
            checks: vec![entry(HealthCheckId::Host, HealthState::Unavailable, 123)],
            last_host_failure: Some(HostFailureRecord {
                unix_seconds: 123,
                phase: HostFailurePhase::Running,
                cause: HostFailureCause::ExitCode(17),
            }),
        };
        save_report(&destination, &report).unwrap();
        let saved = std::fs::read(&destination).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&saved).unwrap(),
            serde_json::json!({
                "schemaVersion": 1,
                "version": "0.1.0",
                "channel": "development",
                "checks": [{ "id": "host", "state": "unavailable", "checkedAt": 123 }],
                "lastHostFailure": { "unixSeconds": 123, "phase": "running", "cause": { "kind": "exitCode", "value": 17 } }
            })
        );
        assert_eq!(
            save_report(&destination, &report).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read(&destination).unwrap(), saved);
    }
}
