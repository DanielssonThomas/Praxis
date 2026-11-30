use std::ffi::{OsStr, OsString, c_void};
use std::fs::OpenOptions;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::thread::sleep;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    UpdateProcThreadAttribute, WaitForSingleObject,
};

pub(super) struct Handle(pub(super) HANDLE);

impl Handle {
    pub(super) fn from_raw(handle: HANDLE) -> io::Result<Self> {
        if handle.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }

    pub(super) fn exit_code(&self) -> io::Result<Option<u32>> {
        match unsafe { WaitForSingleObject(self.0, 0) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                checked(unsafe { GetExitCodeProcess(self.0, &mut code) })?;
                Ok(Some(code))
            }
            _ => Err(io::Error::last_os_error()),
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn checked(value: i32) -> io::Result<()> {
    if value == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(super) fn new_job() -> io::Result<Handle> {
    let job = Handle::from_raw(unsafe { CreateJobObjectW(null(), null()) })?;
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    checked(unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast::<c_void>(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    })?;
    Ok(job)
}

fn active_processes(job: &Handle) -> io::Result<u32> {
    let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
    checked(unsafe {
        QueryInformationJobObject(
            job.0,
            JobObjectBasicAccountingInformation,
            (&raw mut info).cast(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            null_mut(),
        )
    })?;
    Ok(info.ActiveProcesses)
}

pub(super) fn settle_job(job: &Handle) -> io::Result<()> {
    if active_processes(job)? == 0 {
        return Ok(());
    }
    checked(unsafe { TerminateJobObject(job.0, 1) })?;
    let deadline = Instant::now() + Duration::from_secs(3);
    while active_processes(job)? != 0 {
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "owned application processes remain active",
            ));
        }
        sleep(Duration::from_millis(25));
    }
    Ok(())
}

struct Attributes {
    _storage: Vec<usize>,
    list: LPPROC_THREAD_ATTRIBUTE_LIST,
}

impl Attributes {
    fn new() -> io::Result<Self> {
        let mut size = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size) };
        if size == 0 || size > 65_536 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        checked(unsafe { InitializeProcThreadAttributeList(list, 2, 0, &mut size) })?;
        Ok(Self {
            _storage: storage,
            list,
        })
    }

    fn set_handle(&self, attribute: u32, handle: &HANDLE) -> io::Result<()> {
        checked(unsafe {
            UpdateProcThreadAttribute(
                self.list,
                0,
                attribute as usize,
                (handle as *const HANDLE).cast(),
                size_of::<HANDLE>(),
                null_mut(),
                null(),
            )
        })
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.list) };
    }
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain([0]).collect()
}

fn append_quoted(output: &mut Vec<u16>, value: &OsStr) {
    let slash = u16::from(b'\\');
    let quote = u16::from(b'"');
    output.push(quote);
    let mut slashes = 0;
    for ch in value.encode_wide() {
        if ch == slash {
            slashes += 1;
        } else {
            let count = if ch == quote {
                2 * slashes + 1
            } else {
                slashes
            };
            output.extend(std::iter::repeat_n(slash, count));
            output.push(ch);
            slashes = 0;
        }
    }
    output.extend(std::iter::repeat_n(slash, 2 * slashes));
    output.push(quote);
}

fn environment(application_url: Option<&str>) -> Vec<u16> {
    let mut variables: Vec<_> = std::env::vars_os()
        .filter(|(name, _)| {
            !name.eq_ignore_ascii_case("PRAXIS_APPLICATION_URL")
                && !name.eq_ignore_ascii_case("PRAXIS_PRIVATE_WORKER_APP")
        })
        .collect();
    if let Some(url) = application_url {
        variables.push(("PRAXIS_APPLICATION_URL".into(), url.into()));
    }
    variables.sort_unstable_by_key(|(name, _)| name.to_string_lossy().to_ascii_uppercase());
    let mut block = Vec::new();
    for (name, value) in variables {
        let mut entry = OsString::from(name);
        entry.push("=");
        entry.push(value);
        block.extend(wide(&entry));
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

pub(super) fn launch(
    job: &Handle,
    node: &Path,
    manager: &Path,
    checkout: &Path,
    script: &str,
    ready_url: Option<&str>,
) -> io::Result<Handle> {
    // The private protocol and approved project's process output must have separate handles.
    let sink = OpenOptions::new().read(true).write(true).open("NUL")?;
    let sink_handle = sink.as_raw_handle();
    checked(unsafe {
        SetHandleInformation(sink_handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
    })?;
    let attributes = Attributes::new()?;
    attributes.set_handle(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job.0)?;
    attributes.set_handle(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &sink_handle)?;
    let mut info: STARTUPINFOEXW = unsafe { zeroed() };
    info.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    info.StartupInfo.hStdInput = sink_handle;
    info.StartupInfo.hStdOutput = sink_handle;
    info.StartupInfo.hStdError = sink_handle;
    info.lpAttributeList = attributes.list;

    let mut command = Vec::new();
    for argument in [
        node.as_os_str(),
        manager.as_os_str(),
        OsStr::new("run"),
        OsStr::new(script),
    ] {
        if !command.is_empty() {
            command.push(u16::from(b' '));
        }
        append_quoted(&mut command, argument);
    }
    command.push(0);
    let program = wide(node.as_os_str());
    let directory = wide(checkout.as_os_str());
    let environment = environment(ready_url);
    let mut process: PROCESS_INFORMATION = unsafe { zeroed() };
    checked(unsafe {
        CreateProcessW(
            program.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            environment.as_ptr().cast(),
            directory.as_ptr(),
            &info.StartupInfo,
            &mut process,
        )
    })?;
    let _thread = Handle::from_raw(process.hThread)?;
    Handle::from_raw(process.hProcess)
}
