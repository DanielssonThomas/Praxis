use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DesktopOs {
    Windows,
    Linux,
    MacOS,
    Other,
}

#[derive(Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetupEnvironment {
    os: DesktopOs,
    architecture: &'static str,
    host_directory: String,
}

impl SetupEnvironment {
    pub(crate) fn native(host_directory: String) -> Self {
        let os = match std::env::consts::OS {
            "windows" => DesktopOs::Windows,
            "linux" => DesktopOs::Linux,
            "macos" => DesktopOs::MacOS,
            _ => DesktopOs::Other,
        };
        let architecture = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            other => other,
        };
        Self {
            os,
            architecture,
            host_directory,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HostStage {
    Starting,
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ManagerRecovery {
    Previous,
    UpgradeWork,
    Unverified,
    Reopen,
    Repair,
    Pending,
    Probe,
    Capabilities,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ManagerConnection {
    Unconfigured,
    Unavailable,
    Connected,
}

#[derive(Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostStatus {
    stage: HostStage,
    node_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    manager_connection: Option<ManagerConnection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) manager_recovery: Option<ManagerRecovery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_operator: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_enrollment_pending: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_after_ms: Option<u16>,
}

impl HostStatus {
    pub(crate) fn manager_connected(&self) -> bool {
        self.manager_connection == Some(ManagerConnection::Connected)
    }

    pub(crate) fn starting() -> Self {
        Self {
            stage: HostStage::Starting,
            node_version: None,
            manager_connection: None,
            manager_recovery: None,
            device_operator: None,
            workspace_enrollment_pending: None,
            retry_after_ms: Some(250),
        }
    }

    pub(crate) fn ready(
        node_version: String,
        manager_connection: ManagerConnection,
        device_operator: Option<bool>,
        workspace_enrollment_pending: Option<bool>,
    ) -> Self {
        Self {
            stage: HostStage::Ready,
            node_version: Some(node_version),
            manager_connection: Some(manager_connection),
            manager_recovery: None,
            device_operator,
            workspace_enrollment_pending,
            retry_after_ms: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ipc_error::{IpcError, IpcErrorCode};
    use serde_json::{json, to_value};

    #[test]
    fn the_wire_shape_preserves_stage_casing_node_nullability_and_optional_retry() {
        assert_eq!(
            to_value(HostStatus::starting()).unwrap(),
            json!({"stage": "starting", "nodeVersion": null, "retryAfterMs": 250})
        );
        assert_eq!(
            to_value(HostStatus::ready(
                "24.22.3".into(),
                ManagerConnection::Connected,
                None,
                None,
            ))
            .unwrap(),
            json!({"stage": "ready", "nodeVersion": "24.22.3", "managerConnection": "connected"})
        );
    }

    #[test]
    fn retry_milliseconds_fit_in_a_javascript_safe_integer() {
        let value = HostStatus {
            retry_after_ms: Some(u16::MAX),
            ..HostStatus::starting()
        };
        assert_eq!(to_value(value).unwrap()["retryAfterMs"], json!(65_535));
    }

    #[test]
    fn structured_error_codes_use_the_documented_wire_spelling() {
        let error = IpcError::new(
            IpcErrorCode::HostUnavailable,
            "The local Praxis host stopped.",
        );
        assert_eq!(
            to_value(error).unwrap(),
            json!({"code": "host_unavailable", "message": "The local Praxis host stopped."})
        );
    }
}
