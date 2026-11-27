use crate::models::ipc_error::{IpcError, IpcErrorCode};
use crate::models::setup::{SetupInventory, SetupRequest};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

#[derive(Clone)]
pub(crate) struct DesktopSetup {
    resources: PathBuf,
    data: PathBuf,
}

impl DesktopSetup {
    pub(crate) fn new(resources: PathBuf, data: PathBuf) -> Self {
        Self { resources, data }
    }

    pub(crate) fn inspect(&self) -> Result<SetupInventory, IpcError> {
        self.run(&["inspect"])
    }

    pub(crate) fn apply(&self, request: SetupRequest) -> Result<SetupInventory, IpcError> {
        if !request.approved {
            return Err(IpcError::new(
                IpcErrorCode::SetupFailed,
                "Approve the setup plan before Praxis makes changes.",
            ));
        }
        let mut arguments = vec!["apply", "--approved"];
        if request.install_worker {
            arguments.push("--worker");
        }
        if request.reuse_provider {
            arguments.push("--reuse-provider");
        }
        self.run(&arguments)
    }

    fn run(&self, arguments: &[&str]) -> Result<SetupInventory, IpcError> {
        let executable = self
            .resources
            .join("bin")
            .join(format!("node{}", std::env::consts::EXE_SUFFIX));
        let script = self.resources.join("setup/desktop-setup.mjs");
        if !executable.is_file() || !script.is_file() {
            return Err(IpcError::new(
                IpcErrorCode::HostUnavailable,
                "The packaged Praxis setup resources are missing. Repair the installation and try again.",
            ));
        }
        let mut command = Command::new(executable);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let output = command
            .arg(script)
            .args(arguments)
            .env("PRAXIS_MANAGED_HOME", &self.data)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .current_dir(&self.resources)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(setup_failed)?;
        if !output.status.success() || output.stdout.len() > 16 * 1024 {
            return Err(setup_failed(()));
        }
        serde_json::from_slice(&output.stdout).map_err(setup_failed)
    }
}

pub(crate) fn setup_failed(_: impl Sized) -> IpcError {
    IpcError::new(
        IpcErrorCode::SetupFailed,
        "Praxis could not read the local setup. Check the installation and try again.",
    )
}
