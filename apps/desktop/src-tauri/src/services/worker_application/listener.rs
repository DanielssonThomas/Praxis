use super::ownership::{Binding, Listener, rows};
use super::process::Handle;
use std::io;
use std::mem::{offset_of, size_of, zeroed};
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, FILETIME};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
use windows_sys::Win32::System::JobObjects::IsProcessInJob;
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};

fn connections(family: u32) -> io::Result<Vec<u32>> {
    let mut size = 0;
    unsafe {
        GetExtendedTcpTable(
            null_mut(),
            &mut size,
            0,
            family,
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
                family,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        } {
            0 => {
                if size as usize > data.len() * size_of::<u32>() {
                    break;
                }
                data.truncate(size as usize / size_of::<u32>());
                return Ok(data);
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
    const WORD: usize = size_of::<u32>();
    const V4_WIDTH: usize = size_of::<MIB_TCPROW_OWNER_PID>() / WORD;
    const V6_WIDTH: usize = size_of::<MIB_TCP6ROW_OWNER_PID>() / WORD;
    const V4_PORT: usize = offset_of!(MIB_TCPROW_OWNER_PID, dwLocalPort) / WORD;
    const V6_PORT: usize = offset_of!(MIB_TCP6ROW_OWNER_PID, dwLocalPort) / WORD;
    const V4_ADDRESS: usize = offset_of!(MIB_TCPROW_OWNER_PID, dwLocalAddr) / WORD;
    const V4_PID: usize = offset_of!(MIB_TCPROW_OWNER_PID, dwOwningPid) / WORD;

    // We publish exactly one IPv4 loopback endpoint. Another family using the
    // reserved port is ambiguous, including a dual-stack wildcard listener.
    let v6 = connections(u32::from(AF_INET6))?;
    if rows(&v6, V6_WIDTH)?.any(|row| u16::from_be(row[V6_PORT] as u16) == port) {
        return Ok(Binding::Conflict);
    }
    let v4 = connections(u32::from(AF_INET))?;
    let mut on_port = rows(&v4, V4_WIDTH)?.filter(|row| u16::from_be(row[V4_PORT] as u16) == port);
    let Some(listener) = on_port.next() else {
        return Ok(Binding::Pending);
    };
    if listener[V4_ADDRESS].to_ne_bytes() != [127, 0, 0, 1] || on_port.next().is_some() {
        return Ok(Binding::Conflict);
    }
    Ok(match fingerprint(job, listener[V4_PID])? {
        Some(listener) => Binding::Owned(listener),
        None => Binding::OutsideJob,
    })
}
