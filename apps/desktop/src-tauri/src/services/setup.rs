use crate::models::ipc_error::{IpcError, IpcErrorCode};
use crate::models::setup::{
    HermesRecoveryStatus, HermesWorkerDestinationReview, SetupCatalogRequest, SetupCodexRequest,
    SetupCodexStatus, SetupConnectionTest, SetupInventory, SetupModelCatalog, SetupProgress,
    SetupProviderPage, SetupRequest,
};
use crate::services::browser;
use crate::services::setup_codex::{CodexLoginPlan, CodexSignIn};
use crate::services::setup_runtime_destination::{hold_runtime_folder, unverified_folder};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::future::Future;
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const SETUP_OUTPUT_LIMIT: u64 = 256 * 1024;
const MANAGER_CONNECTION_TIMEOUT: Duration = Duration::from_secs(45);

pub(crate) async fn settle_manager<F>(
    _lease: SetupLease,
    mut connected: impl FnMut() -> F,
) -> Result<(), IpcError>
where
    F: Future<Output = bool> + Send,
{
    tokio::time::timeout(MANAGER_CONNECTION_TIMEOUT, async {
        while !connected().await {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .map_err(|_| {
        IpcError::new(
            IpcErrorCode::HostTimedOut,
            "Praxis could not connect to the Hermes Manager. Return to Setup and try again.",
        )
    })
}

#[derive(Clone)]
pub(crate) struct DesktopSetup {
    resources: PathBuf,
    data: PathBuf,
    codex: Arc<CodexSignIn>,
    operation: Arc<Mutex<SetupOperation>>,
    runtime_destination: Arc<Mutex<Option<RuntimeDestinationDraft>>>,
}

struct RuntimeDestinationDraft {
    directory: PathBuf,
    archive_directory: Option<PathBuf>,
    approval: String,
}

#[derive(Deserialize)]
struct RuntimeArchiveReview {
    review: Option<HermesWorkerDestinationReview>,
    problem: Option<RuntimeArchiveReviewProblem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum RuntimeArchiveReviewProblem {
    MissingArchive,
    InvalidArchive,
    OverlappingFolders,
    Unavailable,
}

#[derive(Default)]
struct SetupOperation {
    active: bool,
    id: u32,
}

pub(crate) struct SetupLease {
    operation: Arc<Mutex<SetupOperation>>,
    pub(crate) id: u32,
}

impl Drop for SetupLease {
    fn drop(&mut self) {
        if let Ok(mut operation) = self.operation.lock() {
            operation.active = false;
        }
    }
}

impl DesktopSetup {
    pub(crate) fn new(resources: PathBuf, data: PathBuf) -> Self {
        Self {
            resources,
            data,
            codex: Arc::default(),
            operation: Arc::default(),
            runtime_destination: Arc::default(),
        }
    }

    pub(crate) fn inspect(&self) -> Result<SetupInventory, IpcError> {
        let _lease = self.reserve()?;
        self.run(&["inspect"], None, |_| {})
    }

    pub(crate) fn review_worker_runtime_destination(
        &self,
        directory: String,
        archive_for: Option<String>,
    ) -> Result<HermesWorkerDestinationReview, IpcError> {
        let _lease = self.reserve()?;
        let path = PathBuf::from(&directory);
        let _folder = hold_runtime_folder(&path)?;
        let (review, destination, archive_directory) = if let Some(approval) = archive_for {
            let destination = self
                .runtime_destination
                .lock()
                .map_err(setup_failed)?
                .as_ref()
                .filter(|draft| draft.approval == approval)
                .map(|draft| draft.directory.clone())
                .ok_or_else(unverified_folder)?;
            let _destination_folder = hold_runtime_folder(&destination)?;
            let selection = serde_json::json!({ "directory": directory, "approval": approval });
            let result: RuntimeArchiveReview = self.run(
                &["review-worker-runtime-archives"],
                Some(&setup_input(&selection, 32_768)?),
                |_| {},
            )?;
            let review = result.review.ok_or_else(|| {
                IpcError::new(
                    IpcErrorCode::SetupFailed,
                    match result.problem {
                        Some(RuntimeArchiveReviewProblem::MissingArchive) => {
                            "The archive folder must contain hermes.tar.gz, uv.zip and python.tar.gz."
                        }
                        Some(RuntimeArchiveReviewProblem::InvalidArchive) => {
                            "A local release archive did not match its pinned checksum."
                        }
                        Some(RuntimeArchiveReviewProblem::OverlappingFolders) => {
                            "Choose separate folders for the local archives and runtime destination."
                        }
                        _ => "Praxis could not verify the local archive folder.",
                    },
                )
            })?;
            (review, destination, Some(path))
        } else {
            let review = self.run(
                &["review-worker-runtime-destination"],
                Some(&setup_input(&directory, 8192)?),
                |_| {},
            )?;
            (review, path, None)
        };
        let mut current = self.runtime_destination.lock().map_err(setup_failed)?;
        *current = review
            .approval
            .as_ref()
            .map(|approval| RuntimeDestinationDraft {
                directory: destination,
                archive_directory,
                approval: approval.clone(),
            });
        Ok(review)
    }

    pub(crate) fn hermes_recovery(&self, approved: bool) -> Result<HermesRecoveryStatus, IpcError> {
        let _lease = self.reserve()?;
        let args: &[&str] = if approved {
            &["recovery", "--approved"]
        } else {
            &["recovery"]
        };
        self.run(args, None, |_| {})
    }

    pub(crate) fn reserve(&self) -> Result<SetupLease, IpcError> {
        let mut operation = self.operation.lock().map_err(setup_failed)?;
        if operation.active {
            return Err(IpcError::new(
                IpcErrorCode::SetupBusy,
                "Praxis is already running a Setup operation. Wait for it to finish.",
            ));
        }
        operation.id = operation
            .id
            .checked_add(1)
            .ok_or_else(|| setup_failed(()))?;
        operation.active = true;
        Ok(SetupLease {
            operation: Arc::clone(&self.operation),
            id: operation.id,
        })
    }

    pub(crate) fn apply(
        &self,
        request: SetupRequest,
        progress: impl FnMut(SetupProgress),
    ) -> Result<(SetupInventory, SetupLease), IpcError> {
        if !request.approved {
            return Err(IpcError::new(
                IpcErrorCode::SetupFailed,
                "Approve the setup plan before Praxis makes changes.",
            ));
        }
        let lease = self.reserve()?;
        let _folder = if let Some(approval) = &request.hermes_worker_destination {
            let current = self.runtime_destination.lock().map_err(setup_failed)?;
            let draft = current
                .as_ref()
                .filter(|draft| &draft.approval == approval)
                .ok_or_else(unverified_folder)?;
            let mut folders = hold_runtime_folder(&draft.directory)?;
            if let Some(archive_directory) = &draft.archive_directory {
                folders.extend(hold_runtime_folder(archive_directory)?);
            }
            folders
        } else {
            Vec::new()
        };
        let limit = if request.hermes_worker_destination.is_some() {
            32_768
        } else {
            8192
        };
        let result = self.run(
            &["apply", "--approved", "--progress"],
            Some(&setup_input(&request, limit)?),
            progress,
        )?;
        Ok((result, lease))
    }

    pub(crate) fn models(
        &self,
        request: SetupCatalogRequest,
    ) -> Result<SetupModelCatalog, IpcError> {
        let _lease = self.reserve()?;
        self.run(&["models"], Some(&setup_input(&request, 4096)?), |_| {})
    }

    pub(crate) fn test_connection(
        &self,
        request: SetupCatalogRequest,
    ) -> Result<SetupConnectionTest, IpcError> {
        let _lease = self.reserve()?;
        self.run(
            &["test-connection"],
            Some(&setup_input(&request, 4096)?),
            |_| {},
        )
    }

    pub(crate) fn codex(
        &self,
        request: SetupCodexRequest,
        progress: impl FnMut(SetupProgress),
    ) -> Result<SetupCodexStatus, IpcError> {
        match request {
            SetupCodexRequest::Status { attempt } => self.codex.status(attempt),
            SetupCodexRequest::Recover => self.codex.recover(),
            SetupCodexRequest::Cancel { attempt } => self.codex.cancel(attempt),
            SetupCodexRequest::OpenBrowser { attempt } => self.codex.open_browser(attempt),
            SetupCodexRequest::Start {
                approved: true,
                install_hermes,
            } => self.start_codex(install_hermes.then_some("--install"), progress),
            SetupCodexRequest::Repair { approved: true } => {
                self.start_codex(Some("--repair"), progress)
            }
            SetupCodexRequest::Start {
                approved: false, ..
            }
            | SetupCodexRequest::Repair { approved: false } => Err(IpcError::new(
                IpcErrorCode::SetupFailed,
                "Approve the Hermes sign-in plan first.",
            )),
        }
    }

    fn start_codex(
        &self,
        option: Option<&str>,
        progress: impl FnMut(SetupProgress),
    ) -> Result<SetupCodexStatus, IpcError> {
        let lease = self.reserve()?;
        let attempt = lease.id;
        self.codex.preparing(attempt)?;
        let mut args = vec!["prepare-codex", "--approved"];
        args.extend(option);
        args.push("--progress");
        let result = self
            .run::<CodexLoginPlan>(&args, None, progress)
            .and_then(|plan| self.codex.start(plan, lease));
        if let Err(error) = &result {
            self.codex.preparation_failed(attempt, error.message);
        }
        result
    }

    pub(crate) fn stop_sign_in(&self) {
        self.codex.close();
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

fn setup_input(value: &impl Serialize, limit: usize) -> Result<Vec<u8>, IpcError> {
    let bytes = serde_json::to_vec(value).map_err(setup_failed)?;
    if bytes.len() <= limit {
        return Ok(bytes);
    }
    Err(IpcError::new(
        IpcErrorCode::SetupFailed,
        "The setup request is too large.",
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

    #[test]
    fn setup_service_rejects_overlapping_native_operations_before_launching_helpers() {
        let setup = DesktopSetup::new(PathBuf::new(), PathBuf::new());
        let lease = setup.reserve().unwrap();
        let approve = || SetupRequest {
            approved: true,
            provider: None,
            agent_import: None,
            connection_update: None,
            guided_worker: None,
            hermes_worker_runtime: None,
            hermes_worker_destination: None,
        };
        assert!(
            matches!(setup.apply(approve(), |_| {}), Err(error) if error.code == IpcErrorCode::SetupBusy)
        );
        assert!(matches!(setup.inspect(), Err(error) if error.code == IpcErrorCode::SetupBusy));
        assert!(matches!(
            setup.codex(SetupCodexRequest::Start { approved: true, install_hermes: false }, |_| {}),
            Err(error) if error.code == IpcErrorCode::SetupBusy
        ));
        drop(lease);
        assert!(
            matches!(setup.apply(approve(), |_| {}), Err(error) if error.code == IpcErrorCode::HostUnavailable)
        );
        assert!(
            setup.reserve().is_ok(),
            "failed preparation releases the lease"
        );
    }

    #[tokio::test]
    async fn another_native_apply_is_rejected_until_the_manager_connection_settles() {
        let setup = DesktopSetup::new(PathBuf::new(), PathBuf::new());
        let lease = setup.reserve().unwrap();
        let mut observations = 0;
        settle_manager(lease, || {
            observations += 1;
            let result = setup.apply(
                SetupRequest {
                    approved: true,
                    provider: None,
                    agent_import: None,
                    connection_update: None,
                    guided_worker: None,
                    hermes_worker_runtime: None,
                    hermes_worker_destination: None,
                },
                |_| {},
            );
            assert!(matches!(result, Err(error) if error.code == IpcErrorCode::SetupBusy));
            std::future::ready(observations == 2)
        })
        .await
        .unwrap();
        assert!(setup.reserve().is_ok());
    }
}
