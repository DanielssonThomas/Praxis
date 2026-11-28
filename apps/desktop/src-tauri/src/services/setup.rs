use crate::models::ipc_error::{IpcError, IpcErrorCode};
use crate::models::setup::{
    SetupCatalogRequest, SetupCodexRequest, SetupCodexStage, SetupCodexStatus, SetupInventory,
    SetupModelCatalog, SetupProviderPage, SetupRequest,
};
use crate::services::browser;
use crate::services::setup_codex::{CodexLoginPlan, CodexSignIn};
use serde::{Serialize, de::DeserializeOwned};
use std::io::Write;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;

#[derive(Clone)]
pub(crate) struct DesktopSetup {
    resources: PathBuf,
    data: PathBuf,
    codex: Arc<CodexSignIn>,
}

impl DesktopSetup {
    pub(crate) fn new(resources: PathBuf, data: PathBuf) -> Self {
        Self {
            resources,
            data,
            codex: Arc::default(),
        }
    }

    pub(crate) fn inspect(&self) -> Result<SetupInventory, IpcError> {
        self.run(&["inspect"], None)
    }

    pub(crate) fn apply(&self, request: SetupRequest) -> Result<SetupInventory, IpcError> {
        if !request.approved {
            return Err(IpcError::new(
                IpcErrorCode::SetupFailed,
                "Approve the setup plan before Praxis makes changes.",
            ));
        }
        self.run(
            &["apply", "--approved"],
            Some(&setup_input(&request.provider)?),
        )
    }

    pub(crate) fn models(
        &self,
        request: SetupCatalogRequest,
    ) -> Result<SetupModelCatalog, IpcError> {
        self.run(&["models"], Some(&setup_input(&request)?))
    }

    pub(crate) fn codex(&self, request: SetupCodexRequest) -> Result<SetupCodexStatus, IpcError> {
        match request {
            SetupCodexRequest::Status => self.codex.status(),
            SetupCodexRequest::Cancel => self.codex.stop(false),
            SetupCodexRequest::Start {
                approved: true,
                install_hermes,
            } => {
                let status = self.codex.status()?;
                if status.stage == SetupCodexStage::Pending {
                    return Ok(status);
                }
                let mut args = vec!["prepare-codex", "--approved"];
                if install_hermes {
                    args.push("--install");
                }
                let plan: CodexLoginPlan = self.run(&args, None)?;
                self.codex.start(plan)
            }
            SetupCodexRequest::Start {
                approved: false, ..
            } => Err(IpcError::new(
                IpcErrorCode::SetupFailed,
                "Approve the Hermes sign-in plan first.",
            )),
        }
    }

    pub(crate) fn stop_sign_in(&self) {
        let _ = self.codex.stop(true);
    }

    fn run<T: DeserializeOwned>(
        &self,
        arguments: &[&str],
        selection: Option<&[u8]>,
    ) -> Result<T, IpcError> {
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
        let mut child = command
            .arg(script)
            .args(arguments)
            .env("PRAXIS_MANAGED_HOME", &self.data)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .current_dir(&self.resources)
            .stdin(if selection.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(setup_failed)?;
        // Keep provider credentials out of command-line arguments and the child environment.
        if let Some(selection) = selection {
            let sent = child
                .stdin
                .take()
                .ok_or(())
                .and_then(|mut pipe| pipe.write_all(selection).map_err(|_| ()));
            if sent.is_err() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(setup_failed(()));
            }
        }
        let output = child.wait_with_output().map_err(setup_failed)?;
        if !output.status.success() || output.stdout.len() > 256 * 1024 {
            return Err(setup_failed(()));
        }
        serde_json::from_slice(&output.stdout).map_err(setup_failed)
    }
}

fn setup_input(value: &impl Serialize) -> Result<Vec<u8>, IpcError> {
    let bytes = serde_json::to_vec(value).map_err(setup_failed)?;
    if bytes.len() <= 4096 {
        return Ok(bytes);
    }
    Err(IpcError::new(
        IpcErrorCode::SetupFailed,
        "The provider setup input is too long.",
    ))
}

pub(crate) fn open_provider_page(page: SetupProviderPage) -> Result<(), IpcError> {
    let url = match page {
        SetupProviderPage::OpenAiKeys => "https://platform.openai.com/api-keys",
        SetupProviderPage::OpenAiCredits => {
            "https://developers.openai.com/api/docs/guides/chatgpt-api-credits"
        }
        SetupProviderPage::AnthropicKeys => "https://platform.claude.com/settings/keys",
        SetupProviderPage::AnthropicCredits => {
            "https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers"
        }
    };
    browser::open(url).map_err(|_| {
        IpcError::new(
            IpcErrorCode::SetupFailed,
            "Praxis could not open the provider’s website in your browser.",
        )
    })
}

pub(crate) fn setup_failed(_: impl Sized) -> IpcError {
    IpcError::new(
        IpcErrorCode::SetupFailed,
        "Praxis could not read the local setup. Check the installation and try again.",
    )
}
