use crate::models::ipc_error::{IpcError, IpcErrorCode};
use crate::models::setup::{
    SetupCatalogRequest, SetupCodexRequest, SetupCodexStage, SetupCodexStatus, SetupInventory,
    SetupModelCatalog, SetupProgress, SetupProviderPage, SetupRequest,
};
use crate::services::browser;
use crate::services::setup_codex::{CodexLoginPlan, CodexSignIn};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;

const SETUP_OUTPUT_LIMIT: u64 = 256 * 1024;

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
        self.run(&["inspect"], None, |_| {})
    }

    pub(crate) fn apply(
        &self,
        request: SetupRequest,
        progress: impl FnMut(SetupProgress),
    ) -> Result<SetupInventory, IpcError> {
        if !request.approved {
            return Err(IpcError::new(
                IpcErrorCode::SetupFailed,
                "Approve the setup plan before Praxis makes changes.",
            ));
        }
        self.run(
            &["apply", "--approved", "--progress"],
            Some(&setup_input(&request.provider)?),
            progress,
        )
    }

    pub(crate) fn models(
        &self,
        request: SetupCatalogRequest,
    ) -> Result<SetupModelCatalog, IpcError> {
        self.run(&["models"], Some(&setup_input(&request)?), |_| {})
    }

    pub(crate) fn codex(
        &self,
        request: SetupCodexRequest,
        progress: impl FnMut(SetupProgress),
    ) -> Result<SetupCodexStatus, IpcError> {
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
                args.push("--progress");
                let plan: CodexLoginPlan = self.run(&args, None, progress)?;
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
        progress: impl FnMut(SetupProgress),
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
        let result = child
            .stdout
            .take()
            .ok_or_else(|| setup_failed(()))
            .and_then(|stdout| read_setup_output(stdout, progress));
        if result.is_err() {
            let _ = child.kill();
        }
        if !child.wait().map_err(setup_failed)?.success() {
            return Err(setup_failed(()));
        }
        result
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SetupOutput<T> {
    Progress {
        #[serde(rename = "setupProgress")]
        stage: SetupProgress,
    },
    Finished(T),
}

fn read_setup_output<T: DeserializeOwned>(
    stdout: impl Read,
    mut progress: impl FnMut(SetupProgress),
) -> Result<T, IpcError> {
    let mut output = BufReader::new(stdout).take(SETUP_OUTPUT_LIMIT + 1);
    let mut result = None;
    for line in (&mut output).lines() {
        if result.is_some() {
            return Err(setup_failed(()));
        }
        match serde_json::from_str(&line.map_err(setup_failed)?).map_err(setup_failed)? {
            SetupOutput::Progress { stage } => progress(stage),
            SetupOutput::Finished(data) => result = Some(data),
        }
    }
    if output.limit() == 0 {
        return Err(setup_failed(()));
    }
    result.ok_or_else(|| setup_failed(()))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_progress_precedes_the_result() {
        let output = b"{\"setupProgress\":\"downloadingHermes\"}\n{\"setupProgress\":\"preparingWorker\"}\n7\n";
        let mut stages = Vec::new();
        let result = read_setup_output::<u8>(&output[..], |stage| stages.push(stage)).unwrap();
        assert_eq!(
            stages,
            [
                SetupProgress::DownloadingHermes,
                SetupProgress::PreparingWorker
            ]
        );
        assert_eq!(result, 7);
    }

    #[test]
    fn setup_output_requires_one_final_result_within_the_limit() {
        let oversized = format!("{}7\n", " ".repeat(SETUP_OUTPUT_LIMIT as usize));
        for invalid in [
            "{\"setupProgress\":\"checkingHermes\"}\n",
            "7\n{\"setupProgress\":\"checkingHermes\"}\n",
            "{\"setupProgress\":\"unrecognized\"}\n7\n",
            &oversized,
        ] {
            assert!(read_setup_output::<u8>(invalid.as_bytes(), |_| {}).is_err());
        }
    }
}
