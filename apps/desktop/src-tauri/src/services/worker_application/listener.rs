use super::process::Handle;
use std::io;
use std::mem::{size_of, zeroed};
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, FILETIME};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
};
use windows_sys::Win32::Networking::WinSock::AF_INET;
use windows_sys::Win32::System::JobObjects::IsProcessInJob;
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Listener {
    pub(super) pid: u32,
    start: u64,
}

pub(super) enum Binding {
    Pending,
    Owned(Listener),
    Unowned,
}

fn connections() -> io::Result<Vec<MIB_TCPROW_OWNER_PID>> {
    let mut size = 0;
    unsafe {
        GetExtendedTcpTable(
            null_mut(),
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    for _ in 0..3 {
        if !(4..=8_388_608).contains(&size) {
            break;
        }
        let mut data = vec![0u32; (size as usize).div_ceil(size_of::<u32>())];
        match unsafe {
            GetExtendedTcpTable(
                data.as_mut_ptr().cast(),
                &mut size,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        } {
            0 => {
                let count = data[0] as usize;
                if count > (size as usize - size_of::<u32>()) / size_of::<MIB_TCPROW_OWNER_PID>() {
                    break;
                }
                let rows = data[1..].as_ptr().cast::<MIB_TCPROW_OWNER_PID>();
                // The API returns a count followed by that many initialized fixed-layout rows.
                return Ok(unsafe { std::slice::from_raw_parts(rows, count) }.to_vec());
            }
            ERROR_INSUFFICIENT_BUFFER => {}
            status => return Err(io::Error::from_raw_os_error(status as i32)),
        }
    }
    Err(io::Error::other(
        "the owned listener table could not be read",
    ))
}

fn fingerprint(job: &Handle, pid: u32) -> io::Result<Option<Listener>> {
    let process =
        Handle::from_raw(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })?;
    let mut member = 0;
    if unsafe { IsProcessInJob(process.0, job.0, &mut member) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if member == 0 {
        return Ok(None);
    }
    let (mut start, mut exit, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) =
        unsafe { zeroed() };
    if unsafe { GetProcessTimes(process.0, &mut start, &mut exit, &mut kernel, &mut user) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(Some(Listener {
        pid,
        start: (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime),
    }))
}

pub(super) fn binding(job: &Handle, port: u16) -> io::Result<Binding> {
    let rows = connections()?;
    let mut on_port = rows
        .iter()
        .filter(|row| u16::from_be(row.dwLocalPort as u16) == port);
    let Some(listener) = on_port.next() else {
        return Ok(Binding::Pending);
    };
    if listener.dwLocalAddr.to_ne_bytes() != [127, 0, 0, 1] || on_port.next().is_some() {
        return Ok(Binding::Unowned);
    }
    Ok(match fingerprint(job, listener.dwOwningPid)? {
        Some(listener) => Binding::Owned(listener),
        None => Binding::Unowned,
    })
}
