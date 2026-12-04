use reqwest::header::HeaderValue;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

#[derive(Default)]
pub(crate) struct OperatorSessions {
    credentials: Mutex<HashMap<&'static str, ScopedCredential>>,
    device: Option<PathBuf>,
}

#[derive(Default)]
struct ScopedCredential {
    revision: u64,
    authorization: Option<HeaderValue>,
}

impl ScopedCredential {
    fn replace(&mut self, authorization: Option<HeaderValue>) {
        self.revision += 1;
        self.authorization = authorization;
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceOperator {
    prepared: bool,
    manager_model_ready: bool,
    operator_token: String,
}

impl OperatorSessions {
    pub(crate) fn with_device(data: &Path) -> Self {
        Self {
            device: Some(data.join("connection.json")),
            ..Self::default()
        }
    }

    pub(crate) fn resolve(&self, token: &str) -> Option<HeaderValue> {
        if !token.is_empty() {
            return Self::authorization(token);
        }
        let path = self.device.as_ref()?;
        let metadata = fs::symlink_metadata(path).ok()?;
        if !metadata.is_file() || metadata.len() > 16 * 1024 {
            return None;
        }
        let record: DeviceOperator = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        if record.prepared && record.manager_model_ready {
            Self::authorization(&record.operator_token)
        } else {
            None
        }
    }

    pub(crate) fn authorization(raw: &str) -> Option<HeaderValue> {
        let token = raw.trim();
        if !(32..=256).contains(&token.len())
            || !token.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'-')
            })
        {
            return None;
        }
        let mut header = HeaderValue::from_str(&format!("Bearer {token}")).ok()?;
        header.set_sensitive(true);
        Some(header)
    }

    pub(crate) fn get(&self, scope: &'static str) -> Option<HeaderValue> {
        self.credentials
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(scope)
            .and_then(|current| current.authorization.clone())
    }

    pub(crate) fn remember(&self, scope: &'static str, authorization: HeaderValue) {
        self.credentials
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(scope)
            .or_default()
            .replace(Some(authorization));
    }

    pub(crate) fn revision(&self, scope: &'static str) -> u64 {
        self.credentials
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(scope)
            .map_or(0, |current| current.revision)
    }

    pub(crate) fn remember_if_current(
        &self,
        scope: &'static str,
        revision: u64,
        authorization: HeaderValue,
    ) -> bool {
        let mut credentials = self
            .credentials
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let current = credentials.entry(scope).or_default();
        if current.revision != revision {
            return false;
        }
        current.replace(Some(authorization));
        true
    }

    pub(crate) fn clear(&self, scope: &'static str) {
        self.credentials
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(scope)
            .or_default()
            .replace(None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_sensitive_and_scoped_until_cleared() {
        assert!(OperatorSessions::authorization("too short").is_none());
        assert!(OperatorSessions::authorization(&("a".repeat(32) + "\nextra")).is_none());
        let authorization = OperatorSessions::authorization(&"a".repeat(32)).unwrap();
        assert!(authorization.is_sensitive());

        let sessions = OperatorSessions::default();
        sessions.remember("fixture", authorization.clone());
        assert_eq!(sessions.get("fixture"), Some(authorization));
        assert!(sessions.get("other").is_none());
        sessions.clear("fixture");
        assert!(sessions.get("fixture").is_none());
    }

    #[test]
    fn late_automatic_workspace_result_preserves_a_new_explicit_credential() {
        let sessions = OperatorSessions::default();
        let automatic = OperatorSessions::authorization(&"a".repeat(32)).unwrap();
        let explicit = OperatorSessions::authorization(&"b".repeat(32)).unwrap();
        let earlier = sessions.revision("workspaces");
        sessions.remember("workspaces", explicit.clone());
        assert!(!sessions.remember_if_current("workspaces", earlier, automatic.clone()));
        assert_eq!(sessions.get("workspaces"), Some(explicit));
        sessions.clear("workspaces");
        assert!(!sessions.remember_if_current("workspaces", earlier, automatic.clone()));
        assert!(sessions.get("workspaces").is_none());
        assert!(sessions.remember_if_current(
            "workspaces",
            sessions.revision("workspaces"),
            automatic
        ));
    }
}
