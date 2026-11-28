#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) fn open(url: &str) -> Result<(), ()> {
    let mut opener = browser_command();
    opener
        .arg(url)
        .env_clear()
        .envs(
            DESKTOP_ENV
                .iter()
                .filter_map(|key| std::env::var_os(key).map(|value| (key, value))),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = opener.spawn().map_err(|_| ())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err(()),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(());
            }
        }
    }
}

#[cfg(windows)]
fn browser_command() -> Command {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let mut command = Command::new(std::path::PathBuf::from(root).join("System32/rundll32.exe"));
    command
        .arg("url.dll,FileProtocolHandler")
        .creation_flags(0x0800_0000);
    command
}

#[cfg(target_os = "macos")]
fn browser_command() -> Command {
    Command::new("/usr/bin/open")
}

#[cfg(not(any(windows, target_os = "macos")))]
fn browser_command() -> Command {
    let mut command = Command::new("gio");
    command.arg("open");
    command
}

// Pass desktop session details to the URI handler without inheriting provider credentials.
const DESKTOP_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "DISPLAY",
    "XAUTHORITY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "XDG_CONFIG_DIRS",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_TYPE",
    #[cfg(windows)]
    "SYSTEMROOT",
    #[cfg(windows)]
    "USERPROFILE",
    #[cfg(windows)]
    "LOCALAPPDATA",
    #[cfg(windows)]
    "APPDATA",
    #[cfg(windows)]
    "TEMP",
];
