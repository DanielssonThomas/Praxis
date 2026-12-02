use crate::models::host_diagnostics::HostFailureRecord;
use crate::services::host_diagnostics::HostDiagnostics;
use crate::services::local_host::{self, HostCommand, LaunchStatus};
use std::io;
use std::net::SocketAddrV4;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::thread::{self, JoinHandle};

pub(crate) struct ManagedHost {
    diagnostics: Arc<HostDiagnostics>,
    commands: SyncSender<HostCommand>,
    status: Arc<RwLock<LaunchStatus>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl ManagedHost {
    pub(crate) fn start(root: PathBuf, setup_data: PathBuf) -> io::Result<Self> {
        let (commands, receive) = mpsc::sync_channel(1);
        let status = Arc::new(RwLock::new(LaunchStatus::Starting));
        let observed = Arc::clone(&status);
        let diagnostics = Arc::new(HostDiagnostics::open(
            setup_data.with_file_name("host-failure.json"),
        ));
        let history = Arc::clone(&diagnostics);
        let worker = thread::Builder::new()
            .name("praxis-host-supervisor".into())
            .spawn(move || {
                local_host::supervise(root, setup_data, receive, |status| {
                    if let LaunchStatus::Failed(phase, cause) = status {
                        history.record(phase, cause);
                    }
                    *observed.write().unwrap_or_else(PoisonError::into_inner) = status;
                });
            })?;
        Ok(Self {
            diagnostics,
            commands,
            status,
            worker: Mutex::new(Some(worker)),
        })
    }

    pub(crate) fn last_failure(&self) -> Option<HostFailureRecord> {
        self.diagnostics.last()
    }

    pub(crate) fn endpoint(&self) -> Option<SocketAddrV4> {
        match self.status() {
            LaunchStatus::Ready(address) => Some(address),
            _ => None,
        }
    }

    pub(crate) fn retry(&self) -> Result<(), &'static str> {
        match self.commands.try_send(HostCommand::Retry) {
            Ok(()) | Err(TrySendError::Full(_)) => Ok(()),
            Err(TrySendError::Disconnected(_)) => Err("The local Praxis host could not restart."),
        }
    }

    pub(crate) fn reload(&self) -> Result<Receiver<()>, &'static str> {
        let (started, receive) = mpsc::channel();
        self.commands
            .try_send(HostCommand::Reload(started))
            .map_err(|_| "Praxis prepared the connection. Retry the local host to connect.")?;
        Ok(receive)
    }

    pub(crate) fn shutdown(&self) {
        let _ = self.commands.send(HostCommand::Shutdown);
        let worker = self
            .worker
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(worker) = worker {
            let _ = worker.join();
        }
    }

    pub(crate) fn status(&self) -> LaunchStatus {
        *self.status.read().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for ManagedHost {
    fn drop(&mut self) {
        self.shutdown();
    }
}
