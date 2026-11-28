use crate::models::ipc_error::IpcError;
use crate::models::setup::{SetupCodexStage, SetupCodexStatus};
use crate::services::{browser, setup::setup_failed};
use reqwest::Url;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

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
    process: Option<Pending>,
    finished: Option<SetupCodexStatus>,
}

struct Pending {
    child: Child,
    status: Arc<Mutex<SetupCodexStatus>>,
    deadline: Instant,
}

impl Pending {
    fn stop(&mut self) {
        if let Ok(mut progress) = self.status.lock() {
            *progress = status(SetupCodexStage::Idle);
        }
        #[cfg(windows)]
        stop_venv_process_tree(&self.child);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(windows)]
fn stop_venv_process_tree(child: &Child) {
    // The Windows venv launcher can own a separate Python process holding the browser callback.
    let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let _ = Command::new(PathBuf::from(system_root).join("System32/taskkill.exe"))
        .args(["/pid", &child.id().to_string(), "/t", "/f"])
        .creation_flags(0x0800_0000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

impl Drop for Pending {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            self.stop();
        }
    }
}

impl CodexSignIn {
    pub(crate) fn start(&self, plan: CodexLoginPlan) -> Result<SetupCodexStatus, IpcError> {
        let mut sign_in = self.0.lock().map_err(setup_failed)?;
        if sign_in.closed {
            return Err(setup_failed(()));
        }
        if let Some(pending) = &sign_in.process {
            return Ok(pending.status.lock().map_err(setup_failed)?.clone());
        }
        if let Some(problem) = plan.problem {
            return Ok(failed(&problem));
        }
        if plan.signed_in {
            return Ok(status(SetupCodexStage::Complete));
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
        let starting = status(SetupCodexStage::Pending);
        let progress = Arc::new(Mutex::new(starting.clone()));
        let pending = Pending {
            child,
            status: Arc::clone(&progress),
            deadline: Instant::now() + Duration::from_secs(900),
        };
        std::thread::spawn(move || read_progress(output, progress));
        sign_in.process = Some(pending);
        sign_in.finished = None;
        Ok(starting)
    }

    pub(crate) fn status(&self) -> Result<SetupCodexStatus, IpcError> {
        let mut sign_in = self.0.lock().map_err(setup_failed)?;
        let Some(pending) = &mut sign_in.process else {
            return Ok(sign_in
                .finished
                .clone()
                .unwrap_or_else(|| status(SetupCodexStage::Idle)));
        };
        let result = match pending.child.try_wait().map_err(setup_failed)? {
            Some(exit) if exit.success() => status(SetupCodexStage::Complete),
            Some(_) => failed("Hermes could not complete ChatGPT sign-in. Try signing in again."),
            None if Instant::now() < pending.deadline => {
                return Ok(pending.status.lock().map_err(setup_failed)?.clone());
            }
            None => failed("The ChatGPT sign-in expired. Start again when you are ready."),
        };
        sign_in.process = None;
        sign_in.finished = Some(result.clone());
        Ok(result)
    }

    pub(crate) fn stop(&self, closing: bool) -> Result<SetupCodexStatus, IpcError> {
        let mut sign_in = self.0.lock().map_err(setup_failed)?;
        sign_in.closed |= closing;
        sign_in.process = None;
        sign_in.finished = None;
        Ok(status(SetupCodexStage::Idle))
    }
}

fn status(stage: SetupCodexStage) -> SetupCodexStatus {
    SetupCodexStatus {
        stage,
        device_code: None,
        problem: None,
    }
}

fn failed(problem: &str) -> SetupCodexStatus {
    SetupCodexStatus {
        problem: Some(problem.into()),
        ..status(SetupCodexStage::Failed)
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

fn read_progress(output: impl Read, progress: Arc<Mutex<SetupCodexStatus>>) {
    let mut device_code_next = false;
    let mut opened = false;
    for line in BufReader::new(output.take(64 * 1024))
        .lines()
        .map_while(Result::ok)
    {
        if !progress
            .lock()
            .is_ok_and(|status| status.stage == SetupCodexStage::Pending)
        {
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
            && let Ok(mut status) = progress.lock()
        {
            status.device_code = Some(line.into());
        }
        if !opened && let Some(url) = authorization_url(line) {
            opened = true;
            if browser::open(url.as_str()).is_err()
                && let Ok(mut status) = progress.lock()
            {
                status.problem =
                    Some("Praxis could not open your browser. Cancel and try again.".into());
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
mod tests {
    use super::authorization_url;

    #[test]
    fn browser_targets_are_limited_to_the_hermes_codex_flow() {
        assert!(authorization_url("https://auth.openai.com/codex/device").is_some());
        let authorize = "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
        assert!(authorization_url(authorize).is_some());
        for invalid in [
            authorize.replace("localhost", "example.org"),
            "https://auth.openai.com.example.org/codex/device".into(),
            "https://auth.openai.com/codex/device?other=secret".into(),
            "https://example.org/codex/device".into(),
        ] {
            assert!(authorization_url(&invalid).is_none());
        }
    }
}
