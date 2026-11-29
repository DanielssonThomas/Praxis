use super::*;
use crate::services::setup::DesktopSetup;

#[test]
fn cancellation_checks_the_attempt_and_reaps_its_owned_process() {
    let setup = DesktopSetup::new(PathBuf::new(), PathBuf::new());
    let (sign_in, attempt) =
        sign_in_fixture(&setup, Instant::now() + Duration::from_secs(30), false);
    assert!(sign_in.cancel(attempt + 1).is_err());
    assert_eq!(sign_in.recover().unwrap().stage, SetupCodexStage::Pending);
    assert!(setup.reserve().is_err());
    assert_eq!(
        sign_in.cancel(attempt).unwrap().stage,
        SetupCodexStage::Cancelled
    );
    assert_eq!(sign_in.recover().unwrap().stage, SetupCodexStage::Cancelled);
    assert!(
        setup.reserve().is_ok(),
        "verified cancellation releases the admission guard"
    );
}

fn sign_in_fixture(
    setup: &DesktopSetup,
    deadline: Instant,
    already_exited: bool,
) -> (Arc<CodexSignIn>, u32) {
    let lease = setup.reserve().unwrap();
    let attempt = lease.id;
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd.exe");
        command.args([
            "/d",
            "/q",
            "/c",
            if already_exited {
                "exit /b 0"
            } else {
                "set /p fixture="
            },
        ]);
        command.creation_flags(0x0800_0000);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("sh");
        command.args([
            "-c",
            if already_exited {
                "exit 0"
            } else {
                "read -r fixture"
            },
        ]);
        command
    };
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start disposable sign-in process");
    if already_exited {
        assert!(child.wait().unwrap().success());
    }
    let sign_in = Arc::new(CodexSignIn(Mutex::new(SignIn {
        process: Some(Pending {
            child,
            progress: Arc::new(Mutex::new(LoginProgress {
                status: status(SetupCodexStage::Pending, attempt),
                url: None,
            })),
            deadline,
            lease,
        }),
        ..SignIn::default()
    })));
    (sign_in, attempt)
}

#[test]
fn the_monitor_reaps_an_expired_sign_in_without_renderer_polling() {
    let setup = DesktopSetup::new(PathBuf::new(), PathBuf::new());
    let (sign_in, attempt) = sign_in_fixture(&setup, Instant::now(), false);
    sign_in.monitor(attempt);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(result) = sign_in.0.lock().unwrap().finished.clone() {
            assert_eq!(result.stage, SetupCodexStage::Expired);
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the native monitor did not settle the expired process"
        );
        thread::sleep(Duration::from_millis(10));
    }
    assert!(setup.reserve().is_ok());
}

#[test]
fn success_observed_after_the_deadline_cannot_complete_sign_in() {
    let setup = DesktopSetup::new(PathBuf::new(), PathBuf::new());
    let (sign_in, attempt) = sign_in_fixture(&setup, Instant::now(), true);
    assert_eq!(
        sign_in.status(attempt).unwrap().stage,
        SetupCodexStage::Expired
    );
    assert!(setup.reserve().is_ok());
}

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
