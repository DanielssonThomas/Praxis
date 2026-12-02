use crate::models::host_diagnostics::{HostFailureCause, HostFailurePhase, HostFailureRecord};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::PathBuf;
use std::sync::{PoisonError, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: usize = 256;

// One supervisor writes; IPC readers see the most recent failure even if storage is unavailable.
pub(crate) struct HostDiagnostics {
    path: PathBuf,
    last: RwLock<Option<HostFailureRecord>>,
}

impl HostDiagnostics {
    pub(crate) fn open(path: PathBuf) -> Self {
        let last = File::open(&path).ok().and_then(|file| {
            let mut bytes = Vec::new();
            file.take(MAX_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .ok()?;
            if bytes.len() > MAX_BYTES {
                return None;
            }
            serde_json::from_slice(&bytes).ok()
        });
        Self {
            path,
            last: RwLock::new(last),
        }
    }

    pub(crate) fn last(&self) -> Option<HostFailureRecord> {
        *self.last.read().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn record(&self, phase: HostFailurePhase, cause: HostFailureCause) {
        let record = HostFailureRecord {
            unix_seconds: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs()
                .try_into()
                .unwrap_or(u32::MAX),
            phase,
            cause,
        };
        *self.last.write().unwrap_or_else(PoisonError::into_inner) = Some(record);
        let _ = self.persist(record);
    }

    fn persist(&self, record: HostFailureRecord) -> io::Result<()> {
        let bytes = serde_json::to_vec(&record)?;
        if bytes.len() > MAX_BYTES {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let temp = self.path.with_extension("tmp");
        fs::write(&temp, bytes)?;
        fs::rename(temp, &self.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_replace_only_the_last_failure_and_restart_reads_it() {
        let dir = std::env::temp_dir().join(format!("praxis-host-history-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("failure.json");
        fs::write(&path, "synthetic-private-config".repeat(4096)).unwrap();
        let history = HostDiagnostics::open(path.clone());
        assert_eq!(history.last(), None);
        for code in 1..=37 {
            history.record(HostFailurePhase::Startup, HostFailureCause::ExitCode(code));
        }
        let saved = fs::read(&path).unwrap();
        assert!(saved.len() <= MAX_BYTES);
        assert!(!String::from_utf8_lossy(&saved).contains("synthetic-private-config"));
        let entry = HostDiagnostics::open(path).last().unwrap();
        assert_eq!(entry.cause, HostFailureCause::ExitCode(37));
        assert!(entry.unix_seconds > 0);
        fs::remove_dir_all(dir).unwrap();
    }
}
