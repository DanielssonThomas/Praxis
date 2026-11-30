mod listener;
mod process;

use listener::{Binding, Listener};
use process::{Handle, launch, new_job, settle_job};
use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::{self, BufRead, Read, Write};
use std::path::PathBuf;

pub(crate) const ARGUMENT: &str = "--praxis-worker-application";
const LIMIT: u64 = 8192;

pub(crate) fn run_if_requested() {
    if requested() {
        std::process::exit(run());
    }
}

fn requested() -> bool {
    let mut args = std::env::args_os().skip(1);
    args.next().is_some_and(|argument| argument == ARGUMENT)
        && args.next().is_none()
        && std::env::var_os("PRAXIS_PRIVATE_WORKER_APP").is_some_and(|flag| flag == "1")
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Register { closure: ClosureTarget },
    Start { execution: Execution },
    Observe,
    Verify,
    Close,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Execution {
    checkout: PathBuf,
    node: PathBuf,
    manager: PathBuf,
    start_script: String,
    verify_script: String,
    port: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClosureTarget {
    path: PathBuf,
    nonce: String,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum Reply {
    Registered,
    Started,
    Waiting,
    Owned { pid: u32 },
    Verifying,
    Verified,
    Closed,
    Failed { reason: &'static str },
}

struct Session {
    execution: Execution,
    job: Handle,
    app: Handle,
    listener: Option<Listener>,
    verifier: Option<Handle>,
}

#[derive(Serialize)]
struct Closure<'a> {
    pid: u32,
    nonce: &'a str,
}

impl ClosureTarget {
    fn valid(&self) -> bool {
        self.path.is_absolute()
            && self.nonce.len() == 36
            && self
                .nonce
                .bytes()
                .all(|ch| ch.is_ascii_hexdigit() || ch == b'-')
    }

    fn write(&self) -> io::Result<()> {
        let mut proof = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&self.path)?;
        serde_json::to_writer(
            &mut proof,
            &Closure {
                pid: std::process::id(),
                nonce: &self.nonce,
            },
        )?;
        proof.sync_all()
    }
}

fn name_allowed(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b':' | b'_' | b'-'))
}

impl Session {
    fn start(execution: Execution) -> io::Result<Self> {
        if execution.port < 1024
            || !execution.checkout.is_absolute()
            || !execution.checkout.is_dir()
            || !execution.node.is_absolute()
            || !execution.node.is_file()
            || !execution.manager.is_absolute()
            || !execution.manager.is_file()
            || !name_allowed(&execution.start_script)
            || !name_allowed(&execution.verify_script)
        {
            return Err(io::Error::other("unsupported worker application inputs"));
        }
        let job = new_job()?;
        // Even a previously known loopback listener is foreign until this launch owns it.
        if !matches!(listener::binding(&job, execution.port)?, Binding::Pending) {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "worker port is occupied",
            ));
        }
        let app = launch(
            &job,
            &execution.node,
            &execution.manager,
            &execution.checkout,
            &execution.start_script,
            None,
        )?;
        Ok(Self {
            execution,
            job,
            app,
            listener: None,
            verifier: None,
        })
    }

    fn ownership(&mut self) -> Result<Option<Listener>, &'static str> {
        match listener::binding(&self.job, self.execution.port)
            .map_err(|_| "listener_unverified")?
        {
            Binding::Pending if self.listener.is_none() => {
                match self.app.exit_code().map_err(|_| "application_stopped")? {
                    None => Ok(None),
                    Some(_) => Err("application_stopped"),
                }
            }
            Binding::Owned(listener) if self.listener.is_none_or(|prior| prior == listener) => {
                if self
                    .app
                    .exit_code()
                    .map_err(|_| "application_stopped")?
                    .is_some()
                {
                    return Err("application_stopped");
                }
                self.listener = Some(listener);
                Ok(Some(listener))
            }
            Binding::Unowned if self.listener.is_none() => Err("bind_conflict"),
            _ => Err("listener_changed"),
        }
    }

    fn handle(&mut self, request: Request) -> Result<Reply, &'static str> {
        match request {
            Request::Observe => {
                let listener = self.ownership()?;
                if let Some(verifier) = &self.verifier {
                    return match verifier.exit_code().map_err(|_| "verification_failed")? {
                        Some(0) => Ok(Reply::Verified),
                        Some(_) => Err("verification_failed"),
                        None => Ok(Reply::Verifying),
                    };
                }
                Ok(listener.map_or(Reply::Waiting, |value| Reply::Owned { pid: value.pid }))
            }
            Request::Verify if self.verifier.is_none() && self.listener.is_some() => {
                if self.ownership()?.is_none() {
                    return Err("listener_unverified");
                }
                let execution = &self.execution;
                let endpoint = format!("http://127.0.0.1:{}", execution.port);
                let verifier = launch(
                    &self.job,
                    &execution.node,
                    &execution.manager,
                    &execution.checkout,
                    &execution.verify_script,
                    Some(&endpoint),
                )
                .map_err(|_| "verification_failed")?;
                self.verifier = Some(verifier);
                Ok(Reply::Verifying)
            }
            _ => Err("invalid_protocol"),
        }
    }
}

fn close(session: Option<Session>, closure: Option<ClosureTarget>) -> io::Result<()> {
    if let Some(session) = session {
        settle_job(&session.job)?;
    }
    closure.map_or(Ok(()), |target| target.write())
}

fn run() -> i32 {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut session = None;
    let mut closure = None;
    let mut started = false;
    loop {
        let mut line = Vec::new();
        match (&mut stdin).take(LIMIT).read_until(b'\n', &mut line) {
            Ok(0) => {
                return if close(session, closure).is_ok() {
                    0
                } else {
                    2
                };
            }
            Ok(_) if line.last() == Some(&b'\n') => {}
            _ => {
                let _ = close(session, closure);
                return 2;
            }
        }
        let Ok(request) = serde_json::from_slice::<Request>(&line) else {
            let _ = close(session, closure);
            return 2;
        };
        let closing = matches!(request, Request::Close);
        let reply = match request {
            Request::Close => close(session.take(), closure.take())
                .map(|()| Reply::Closed)
                .map_err(|_| "job_cleanup_unverified"),
            Request::Register { closure: target } if closure.is_none() && target.valid() => {
                closure = Some(target);
                Ok(Reply::Registered)
            }
            Request::Start { execution } if closure.is_some() && !started => {
                started = true;
                match Session::start(execution) {
                    Ok(owned) => {
                        session = Some(owned);
                        Ok(Reply::Started)
                    }
                    Err(error) if error.kind() == io::ErrorKind::AddrInUse => Err("bind_conflict"),
                    Err(_) => Err("application_start_failed"),
                }
            }
            request => session
                .as_mut()
                .ok_or("invalid_protocol")
                .and_then(|owned| owned.handle(request)),
        };
        let result = reply.unwrap_or_else(|reason| Reply::Failed { reason });
        if serde_json::to_writer(&mut stdout, &result).is_err()
            || writeln!(stdout).is_err()
            || stdout.flush().is_err()
        {
            let _ = close(session, closure);
            return 2;
        }
        if closing {
            return 0;
        }
    }
}
