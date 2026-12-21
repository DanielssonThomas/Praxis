use crate::models::host_diagnostics::{HostFailureCause, HostFailurePhase};
use std::io::{self, BufRead, BufReader, Read};
use std::net::{Ipv4Addr, SocketAddrV4};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

const CHECK_INTERVAL: Duration = Duration::from_millis(80);
const STARTUP_LIMIT: Duration = Duration::from_secs(8);
// Two bounded owner proofs, a replacement probe and ordinary host initialization.
const UPGRADE_LIMIT: Duration = Duration::from_secs(45);
const UPGRADE_NOTICE: &str = "Praxis is restoring a verified managed MCP service.\n";
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
const READINESS_PREFIX: &str = "Praxis at http://127.0.0.1:";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LaunchStatus {
    Starting,
    Ready(SocketAddrV4),
    Failed(HostFailurePhase, HostFailureCause),
}

pub(crate) enum HostCommand {
    Retry,
    Reload(Sender<()>),
    Shutdown,
}

pub(crate) fn supervise(
    root: PathBuf,
    setup_data: PathBuf,
    commands: Receiver<HostCommand>,
    publish: impl Fn(LaunchStatus),
) {
    let mut child = launch(&root, &setup_data, &publish);
    loop {
        match commands.recv_timeout(CHECK_INTERVAL) {
            Ok(HostCommand::Shutdown) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(HostCommand::Retry) if child.is_none() => {
                child = launch(&root, &setup_data, &publish)
            }
            Ok(HostCommand::Reload(started)) => {
                publish(LaunchStatus::Starting);
                let _ = started.send(());
                if let Some(owned) = child.take() {
                    owned.stop();
                }
                child = launch(&root, &setup_data, &publish);
            }
            Ok(HostCommand::Retry) | Err(RecvTimeoutError::Timeout) => {}
        }
        if let Some(owned) = &mut child {
            let phase = if owned.readiness.is_some() {
                HostFailurePhase::Startup
            } else {
                HostFailurePhase::Running
            };
            match owned.check() {
                Ok(Some(address)) => publish(LaunchStatus::Ready(address)),
                Ok(None) => {}
                Err(message) => {
                    if let Some(owned) = child.take() {
                        owned.stop();
                    }
                    publish(LaunchStatus::Failed(phase, message));
                }
            }
        }
    }
    if let Some(owned) = child {
        owned.stop();
    }
}

fn launch(root: &Path, setup_data: &Path, publish: &impl Fn(LaunchStatus)) -> Option<OwnedHost> {
    publish(LaunchStatus::Starting);
    match OwnedHost::spawn(root, setup_data) {
        Ok(child) => Some(child),
        Err(message) => {
            publish(LaunchStatus::Failed(HostFailurePhase::Startup, message));
            None
        }
    }
}

type Readiness = Result<Option<SocketAddrV4>, HostFailureCause>;

struct OwnedHost {
    child: Child,
    started: Instant,
    startup_limit: Duration,
    readiness: Option<Receiver<Readiness>>,
}

impl OwnedHost {
    fn spawn(root: &Path, setup_data: &Path) -> Result<Self, HostFailureCause> {
        let node = root
            .join("bin")
            .join(format!("node{}", std::env::consts::EXE_SUFFIX));
        let entrypoint = root.join("app/dist/cli.js");
        if !node.is_file() || !entrypoint.is_file() {
            return Err(HostFailureCause::ResourcesMissing);
        }
        // Detached Node processes can outlive the window. Keep their executable outside the installer.
        #[cfg(windows)]
        let node = super::windows_runtime::stage_node(&node, &setup_data.with_file_name("runtime"))
            .map_err(|_| HostFailureCause::RuntimePreparation)?;
        let mut command = Command::new(node);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        command.env_remove("PRAXIS_WORKER_APPLICATION_HELPER");
        #[cfg(all(windows, target_arch = "x86_64"))]
        if let Ok(helper) = std::env::current_exe() {
            command.env("PRAXIS_WORKER_APPLICATION_HELPER", helper);
        }
        command
            .arg(entrypoint)
            .current_dir(root)
            .env("PRAXIS_DESKTOP_HOST", "1")
            .env("PRAXIS_MANAGED_HOME", setup_data)
            .env("PRAXIS_PORT", "0")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH");
        Self::start_child(&mut command)
    }

    fn start_child(command: &mut Command) -> Result<Self, HostFailureCause> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Stderr can contain credentials or private paths. Use the OS sink, not a log pipe.
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| HostFailureCause::Spawn)?;

        let output = child.stdout.take();
        let (send, receive) = mpsc::sync_channel(1);
        let reader = thread::Builder::new()
            .name("praxis-host-readiness".into())
            .spawn(move || {
                let Some(output) = output else { return };
                let mut output = BufReader::new(output);
                let mut line = String::new();
                let mut read = || {
                    line.clear();
                    output.by_ref().take(128).read_line(&mut line).ok()?;
                    Some(line.clone())
                };
                let first = read();
                let address = if first.as_deref() == Some(UPGRADE_NOTICE) {
                    let _ = send.send(Ok(None));
                    read()
                } else {
                    first
                };
                let parsed = address.as_deref().and_then(parse_readiness);
                let _ = send.send(parsed.map(Some).ok_or(HostFailureCause::Readiness));
                let _ = io::copy(&mut output, &mut io::sink());
            });
        let owned = Self {
            child,
            started: Instant::now(),
            startup_limit: STARTUP_LIMIT,
            readiness: Some(receive),
        };
        if reader.is_err() {
            owned.stop();
            return Err(HostFailureCause::Spawn);
        }
        Ok(owned)
    }

    fn check(&mut self) -> Result<Option<SocketAddrV4>, HostFailureCause> {
        match self.child.try_wait() {
            Ok(Some(status)) => {
                return Err(status
                    .code()
                    .map_or(HostFailureCause::Terminated, HostFailureCause::ExitCode));
            }
            Err(_) => return Err(HostFailureCause::Monitor),
            Ok(None) => {}
        }
        let Some(readiness) = &self.readiness else {
            return Ok(None);
        };
        match readiness.try_recv() {
            Ok(Ok(None)) => {
                self.startup_limit = UPGRADE_LIMIT;
                Ok(None)
            }
            Ok(Ok(Some(address))) => {
                self.readiness = None;
                Ok(Some(address))
            }
            Err(TryRecvError::Empty) if self.started.elapsed() < self.startup_limit => Ok(None),
            Err(TryRecvError::Empty) => Err(HostFailureCause::Timeout),
            // EOF can precede process termination. Keep polling for the real exit status.
            Ok(Err(_)) | Err(TryRecvError::Disconnected)
                if self.started.elapsed() < STARTUP_LIMIT =>
            {
                Ok(None)
            }
            Ok(Err(_)) | Err(TryRecvError::Disconnected) => Err(HostFailureCause::Readiness),
        }
    }

    fn stop(mut self) {
        // Closing stdin also asks Node to shut down if the desktop process is interrupted.
        drop(self.child.stdin.take());
        let began = Instant::now();
        while began.elapsed() < SHUTDOWN_GRACE {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(CHECK_INTERVAL),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn parse_readiness(line: &str) -> Option<SocketAddrV4> {
    let port: u16 = line
        .strip_prefix(READINESS_PREFIX)?
        .strip_suffix("/\n")?
        .parse()
        .ok()?;
    (port != 0).then(|| SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_output_child() {
        if std::env::var_os("PRAXIS_TEST_NOISY_HOST").is_none() {
            return;
        }
        use std::io::Write;
        let block = b"private-config=synthetic-secret".repeat(4096);
        for _ in 0..16 {
            io::stdout().write_all(&block).unwrap();
            io::stderr().write_all(&block).unwrap();
        }
        std::process::exit(37);
    }

    #[test]
    fn noisy_child_without_newlines_drains_and_reports_only_its_exit_code() {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "services::local_host::tests::oversized_output_child",
                "--nocapture",
            ])
            .env("PRAXIS_TEST_NOISY_HOST", "1");
        let mut host = OwnedHost::start_child(&mut command).unwrap();
        let cause = loop {
            match host.check() {
                Err(cause) => break cause,
                Ok(_) if host.started.elapsed() < STARTUP_LIMIT => thread::sleep(CHECK_INTERVAL),
                _ => {
                    host.stop();
                    panic!("noisy fixture did not exit in time");
                }
            }
        };
        host.stop();
        assert_eq!(cause, HostFailureCause::ExitCode(37));
    }

    #[cfg(windows)]
    #[test]
    fn child_exit_reports_its_status_before_readiness() {
        child_exit_reports_its_status(false);
    }

    #[cfg(windows)]
    #[test]
    fn child_exit_reports_its_status_after_readiness() {
        child_exit_reports_its_status(true);
    }

    #[cfg(windows)]
    fn child_exit_reports_its_status(ready: bool) {
        let mut child = Command::new("cmd.exe")
            .args(["/C", "exit", "37"])
            .stdin(Stdio::piped())
            .spawn()
            .expect("start fixture child");
        let status = child.wait().expect("wait for fixture child");
        assert_eq!(status.code(), Some(37));
        let (_send, receive) = mpsc::channel();
        let mut owned = OwnedHost {
            child,
            started: Instant::now(),
            startup_limit: STARTUP_LIMIT,
            readiness: if ready { None } else { Some(receive) },
        };
        let message = owned.check().expect_err("exit must be reported");
        assert_eq!(message, HostFailureCause::ExitCode(37));
    }

    #[test]
    fn readiness_accepts_only_a_loopback_address_and_nonzero_port() {
        assert_eq!(
            parse_readiness("Praxis at http://127.0.0.1:1234/\n"),
            Some(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 1234))
        );
        for invalid in [
            "Praxis at http://0.0.0.0:1234/\n",
            "Praxis at http://127.0.0.1:0/\n",
            "Praxis at http://127.0.0.1:65536/\n",
            "Praxis at http://127.0.0.1:1234/",
            "Praxis at http://127.0.0.1:1234/\nsecret",
        ] {
            assert_eq!(parse_readiness(invalid), None);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_verified_upgrade_can_signal_progress_before_the_real_address() {
        let mut command = Command::new("sh");
        command.args(["-c", "echo 'Praxis is restoring a verified managed MCP service.'; echo 'Praxis at http://127.0.0.1:1234/'; read -r reply"]);
        let mut host = OwnedHost::start_child(&mut command).unwrap();
        let address = loop {
            match host.check() {
                Ok(Some(address)) => break Some(address),
                Ok(None) if host.started.elapsed() < Duration::from_secs(2) => {
                    thread::sleep(CHECK_INTERVAL)
                }
                _ => break None,
            }
        };
        assert_eq!(host.startup_limit, UPGRADE_LIMIT);
        host.stop();
        assert_eq!(address, Some(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 1234)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_owned_child_without_a_readiness_reply_times_out() {
        let child = Command::new("sh")
            .args(["-c", "read -r reply"])
            .stdin(Stdio::piped())
            .spawn()
            .expect("start fixture child");
        let (_send, receive) = mpsc::channel();
        let mut owned = OwnedHost {
            child,
            started: Instant::now() - STARTUP_LIMIT,
            startup_limit: STARTUP_LIMIT,
            readiness: Some(receive),
        };
        let result = owned.check();
        owned.stop();
        assert_eq!(result, Err(HostFailureCause::Timeout));
    }
}
