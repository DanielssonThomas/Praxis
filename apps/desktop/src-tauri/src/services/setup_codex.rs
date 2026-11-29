use crate::models::ipc_error::IpcError;
use crate::models::setup::{SetupCodexStage, SetupCodexStatus};
use crate::services::{
    browser,
    setup::{SetupLease, setup_failed},
};
use reqwest::Url;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(900);
const OBSERVE_EVERY: Duration = Duration::from_millis(250);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexLoginPlan {
    home: Option<PathBuf>,
    python: Option<PathBuf>,
    #[serde(default)]
    signed_in: bool,
    problem: Option<String>,
}

#[derive(Default)]
pub(crate) struct CodexSignIn(Mutex<SignIn>);

#[derive(Default)]
struct SignIn {
    closed: bool,
    preparing: Option<u32>,
    process: Option<Pending>,
    finished: Option<SetupCodexStatus>,
}

struct Pending {
    child: Child,
    progress: Arc<Mutex<LoginProgress>>,
    deadline: Instant,
    lease: SetupLease,
}

struct LoginProgress {
    status: SetupCodexStatus,
    url: Option<Url>,
}

impl Pending {
    fn stop(&mut self) -> Result<(), IpcError> {
        let mut progress = self.progress.lock().map_err(setup_failed)?;
        #[cfg(windows)]
        if !stop_venv_process_tree(&self.child) {
            return Err(setup_failed(()));
        }
        #[cfg(not(windows))]
        self.child.kill().map_err(setup_failed)?;
        self.child.wait().map_err(setup_failed)?;
        progress.status.stage = SetupCodexStage::Cancelled;
        progress.url = None;
        Ok(())
    }
}

#[cfg(windows)]
fn stop_venv_process_tree(child: &Child) -> bool {
    // The Windows venv launcher can own a separate Python process holding the browser callback.
    let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    Command::new(PathBuf::from(system_root).join("System32/taskkill.exe"))
        .args(["/pid", &child.id().to_string(), "/t", "/f"])
        .creation_flags(0x0800_0000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|exit| exit.success())
}

impl Drop for Pending {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) && self.stop().is_err() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

impl CodexSignIn {
    pub(crate) fn preparing(&self, attempt: u32) -> Result<(), IpcError> {
        let mut sign_in = self.0.lock().map_err(setup_failed)?;
        if sign_in.closed {
            return Err(setup_failed(()));
        }
        sign_in.preparing = Some(attempt);
        sign_in.finished = None;
        Ok(())
    }

    pub(crate) fn preparation_failed(&self, attempt: u32, problem: &str) {
        if let Ok(mut sign_in) = self.0.lock()
            && sign_in.preparing == Some(attempt)
        {
            settle_preparation(&mut sign_in, failed(attempt, problem));
        }
    }

    pub(crate) fn start(
        self: &Arc<Self>,
        plan: CodexLoginPlan,
        lease: SetupLease,
    ) -> Result<SetupCodexStatus, IpcError> {
        let mut sign_in = self.0.lock().map_err(setup_failed)?;
        let attempt = lease.id;
        if sign_in.closed || sign_in.preparing != Some(attempt) {
            return Err(setup_failed(()));
        }
        if let Some(problem) = plan.problem {
            return Ok(settle_preparation(&mut sign_in, failed(attempt, &problem)));
        }
        if plan.signed_in {
            return Ok(settle_preparation(
                &mut sign_in,
                status(SetupCodexStage::Complete, attempt),
            ));
        }
        let (Some(home), Some(python)) = (plan.home, plan.python) else {
            return Err(setup_failed(()));
        };
        if !home.is_absolute() || !python.is_absolute() {
            return Err(setup_failed(()));
        }
        let mut command = Command::new(python);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let mut child = command
            .args([
                "-I",
                "-u",
                "-X",
                "utf8",
                "-m",
                "hermes_cli.main",
                "-p",
                "default",
                "auth",
                "add",
                "openai-codex",
                "--type",
                "oauth",
                "--browser",
                "--no-browser",
            ])
            .env_clear()
            .envs(
                HERMES_ENV
                    .iter()
                    .filter_map(|key| std::env::var_os(key).map(|value| (key, value))),
            )
            .env("HERMES_HOME", home)
            .env("HERMES_DISABLE_LAZY_INSTALLS", "1")
            .env("HERMES_NO_SYSTEMD", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(setup_failed)?;
        let output = child.stdout.take().ok_or_else(|| setup_failed(()))?;
        let starting = status(SetupCodexStage::Pending, attempt);
        let progress = Arc::new(Mutex::new(LoginProgress {
            status: starting.clone(),
            url: None,
        }));
        let pending = Pending {
            child,
            progress: Arc::clone(&progress),
            deadline: Instant::now() + SIGN_IN_TIMEOUT,
            lease,
        };
        thread::spawn(move || read_progress(output, progress));
        sign_in.preparing = None;
        sign_in.process = Some(pending);
        self.monitor(attempt);
        Ok(starting)
    }

    fn monitor(self: &Arc<Self>, attempt: u32) {
        let owner = Arc::downgrade(self);
        thread::spawn(move || {
            while let Some(sign_in) = owner.upgrade() {
                if !sign_in.owns_process(attempt) {
                    break;
                }
                if sign_in
                    .status(attempt)
                    .is_ok_and(|status| status.stage != SetupCodexStage::Pending)
                {
                    break;
                }
                drop(sign_in);
                thread::sleep(OBSERVE_EVERY);
            }
        });
    }

    fn owns_process(&self, attempt: u32) -> bool {
        self.0.lock().is_ok_and(|sign_in| {
            sign_in
                .process
                .as_ref()
                .is_some_and(|pending| pending.lease.id == attempt)
        })
    }

    pub(crate) fn recover(&self) -> Result<SetupCodexStatus, IpcError> {
        let sign_in = self.0.lock().map_err(setup_failed)?;
        if let Some(attempt) = sign_in.preparing {
            return Ok(status(SetupCodexStage::Preparing, attempt));
        }
        if let Some(pending) = &sign_in.process {
            let attempt = pending.lease.id;
            drop(sign_in);
            return self.status(attempt);
        }
        Ok(sign_in
            .finished
            .clone()
            .unwrap_or_else(|| status(SetupCodexStage::Idle, 0)))
    }

    pub(crate) fn status(&self, attempt: u32) -> Result<SetupCodexStatus, IpcError> {
        self.poll(attempt, false)
    }

    pub(crate) fn cancel(&self, attempt: u32) -> Result<SetupCodexStatus, IpcError> {
        self.poll(attempt, true)
    }

    fn poll(&self, attempt: u32, cancel: bool) -> Result<SetupCodexStatus, IpcError> {
        let mut sign_in = self.0.lock().map_err(setup_failed)?;
        if !cancel && sign_in.preparing == Some(attempt) {
            return Ok(status(SetupCodexStage::Preparing, attempt));
        }
        let Some(pending) = &mut sign_in.process else {
            return sign_in
                .finished
                .as_ref()
                .filter(|status| status.attempt == Some(attempt))
                .cloned()
                .ok_or_else(|| setup_failed(()));
        };
        if pending.lease.id != attempt {
            return Err(setup_failed(()));
        }
        let result = match pending.child.try_wait().map_err(setup_failed)? {
            exit if Instant::now() >= pending.deadline => {
                if exit.is_none() {
                    pending.stop()?;
                }
                let mut expired = status(SetupCodexStage::Expired, attempt);
                expired.problem =
                    Some("The ChatGPT sign-in expired. Sign in again when you are ready.".into());
                expired
            }
            Some(exit) if exit.success() => status(SetupCodexStage::Complete, attempt),
            Some(_) => failed(
                attempt,
                "Hermes could not complete ChatGPT sign-in. Try signing in again.",
            ),
            None if cancel => {
                pending.stop()?;
                let mut cancelled = status(SetupCodexStage::Cancelled, attempt);
                cancelled.problem =
                    Some("ChatGPT sign-in was canceled. Sign in again when you are ready.".into());
                cancelled
            }
            None => {
                return Ok(pending
                    .progress
                    .lock()
                    .map_err(setup_failed)?
                    .status
                    .clone());
            }
        };
        sign_in.process = None;
        sign_in.finished = Some(result.clone());
        Ok(result)
    }

    pub(crate) fn open_browser(&self, attempt: u32) -> Result<SetupCodexStatus, IpcError> {
        let status = self.status(attempt)?;
        if status.stage != SetupCodexStage::Pending {
            return Ok(status);
        }
        let sign_in = self.0.lock().map_err(setup_failed)?;
        let pending = sign_in
            .process
            .as_ref()
            .filter(|pending| pending.lease.id == attempt)
            .ok_or_else(|| setup_failed(()))?;
        let mut progress = pending.progress.lock().map_err(setup_failed)?;
        open_auth_page(&mut progress);
        Ok(progress.status.clone())
    }

    pub(crate) fn close(&self) {
        if let Ok(mut sign_in) = self.0.lock() {
            sign_in.closed = true;
            sign_in.preparing = None;
            sign_in.process = None;
            sign_in.finished = None;
        }
    }
}

fn settle_preparation(sign_in: &mut SignIn, status: SetupCodexStatus) -> SetupCodexStatus {
    sign_in.preparing = None;
    sign_in.finished = Some(status.clone());
    status
}

fn status(stage: SetupCodexStage, attempt: u32) -> SetupCodexStatus {
    SetupCodexStatus {
        stage,
        attempt: (attempt != 0).then_some(attempt),
        can_open_browser: false,
        device_code: None,
        problem: None,
    }
}

fn failed(attempt: u32, problem: &str) -> SetupCodexStatus {
    SetupCodexStatus {
        problem: Some(problem.into()),
        ..status(SetupCodexStage::Failed, attempt)
    }
}

fn authorization_url(line: &str) -> Option<Url> {
    let url = Url::parse(line).ok()?;
    (url.scheme() == "https"
        && url.host_str() == Some("auth.openai.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && ((url.path() == "/oauth/authorize"
            && url.query_pairs().any(|(name, value)| {
                name == "redirect_uri" && value == "http://localhost:1455/auth/callback"
            }))
            || (url.path() == "/codex/device" && url.query().is_none())))
    .then_some(url)
}

fn open_auth_page(progress: &mut LoginProgress) {
    if progress.status.stage != SetupCodexStage::Pending {
        return;
    }
    progress.status.problem = match progress.url.as_ref() {
        Some(url) if browser::open(url.as_str()).is_ok() => None,
        _ => Some(
            "Praxis could not open your browser. Open ChatGPT in your browser to try again.".into(),
        ),
    };
}

fn read_progress(output: impl Read, progress: Arc<Mutex<LoginProgress>>) {
    let mut device_code_next = false;
    let mut opened = false;
    for line in BufReader::new(output.take(64 * 1024))
        .lines()
        .map_while(Result::ok)
    {
        let Ok(mut progress) = progress.lock() else {
            return;
        };
        if progress.status.stage != SetupCodexStage::Pending {
            return;
        }
        let line = line
            .trim()
            .trim_start_matches("\u{1b}[94m")
            .trim_end_matches("\u{1b}[0m");
        if device_code_next
            && (6..=24).contains(&line.len())
            && line
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'-')
        {
            progress.status.device_code = Some(line.into());
        }
        if let Some(url) = authorization_url(line) {
            progress.url = Some(url);
            progress.status.can_open_browser = true;
            if !opened {
                opened = true;
                open_auth_page(&mut progress);
            }
        }
        device_code_next = line == "2. Enter this code:";
    }
}

const HERMES_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HERMES_RUNTIME_DIR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
];

#[cfg(test)]
mod tests;
