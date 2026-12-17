//! Windows' side of [`super::ports`]: the host's listening TCP sockets, each with the process that
//! created it and when it was bound (iphlpapi `GetExtendedTcpTable`), and a process's start time and
//! user (`GetProcessTimes`, its token's user SID).

use std::io;
use std::mem::offset_of;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, FILETIME, NO_ERROR};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCP6ROW_OWNER_MODULE, MIB_TCP6TABLE_OWNER_MODULE, MIB_TCPROW_OWNER_MODULE, MIB_TCPTABLE_OWNER_MODULE,
    TCP_TABLE_OWNER_MODULE_LISTENER,
};
use windows_sys::Win32::Networking::WinSock::{ADDRESS_FAMILY, AF_INET, AF_INET6};
use windows_sys::Win32::Security::EqualSid;
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

use crate::secure::{token_user_sid, Owned};

/// Calls a table may take to read while it outgrows the buffer each one sizes.
const TRIES: usize = 8;

/// A listening TCP socket of the host.
pub struct Socket {
    pub port: u16,
    pub ip: IpAddr,
    /// The process that created it. The socket keeps this pid after that process hands it on and
    /// exits, and a later process may reuse it.
    pub pid: u32,
    /// When it was bound, as a FILETIME (100 ns since 1601); none where the table doesn't say
    /// (Windows before 10 may not, Wine never does).
    pub bound_at: Option<u64>,
}

/// The host's listening TCP sockets, IPv4's and IPv6's, every user's, from the tables that say
/// when each was bound (`TCP_TABLE_OWNER_MODULE_LISTENER`).
pub fn listening() -> Result<Vec<Socket>, String> {
    let mut sockets = rows(AF_INET, offset_of!(MIB_TCPTABLE_OWNER_MODULE, table), |r: &MIB_TCPROW_OWNER_MODULE| {
        socket(IpAddr::V4(Ipv4Addr::from(r.dwLocalAddr.to_ne_bytes())), r.dwLocalPort, r.dwOwningPid, r.liCreateTimestamp)
    })
    .map_err(|e| format!("GetExtendedTcpTable, IPv4: {e}"))?;
    let ipv6 = rows(AF_INET6, offset_of!(MIB_TCP6TABLE_OWNER_MODULE, table), |r: &MIB_TCP6ROW_OWNER_MODULE| {
        socket(IpAddr::V6(Ipv6Addr::from(r.ucLocalAddr)), r.dwLocalPort, r.dwOwningPid, r.liCreateTimestamp)
    })
    .map_err(|e| format!("GetExtendedTcpTable, IPv6: {e}"))?;
    sockets.extend(ipv6);
    Ok(sockets)
}

/// A row's socket: its port in network byte order in the low 16 bits of `port`, `bound_at` 0 where
/// the table doesn't say.
fn socket(ip: IpAddr, port: u32, pid: u32, bound_at: i64) -> Socket {
    Socket { port: u16::from_be(port as u16), ip, pid, bound_at: u64::try_from(bound_at).ok().filter(|&t| t != 0) }
}

/// The rows of family `af`'s listener table, each as `socket` reads it: the table is a u32 row
/// count, then its rows of `R` from `offset`.
fn rows<R>(af: ADDRESS_FAMILY, offset: usize, socket: impl Fn(&R) -> Socket) -> io::Result<Vec<Socket>> {
    // u64s keep the rows' 8-byte fields aligned.
    let mut buf: Vec<u64> = Vec::new();
    let mut size = 0u32;
    for _ in 0..TRIES {
        let table = if buf.is_empty() { std::ptr::null_mut() } else { buf.as_mut_ptr().cast() };
        // SAFETY: `table` is null with `size` 0 (a size query), else `buf`, which holds `size` bytes.
        match unsafe { GetExtendedTcpTable(table, &mut size, 0, u32::from(af), TCP_TABLE_OWNER_MODULE_LISTENER, 0) } {
            NO_ERROR => {
                let bytes = buf.len() * 8;
                if bytes < offset {
                    return Ok(Vec::new());
                }
                // SAFETY: `buf` holds the row count (`offset` ≥ 4 bytes) at its start, 8-aligned.
                let count = unsafe { buf.as_ptr().cast::<u32>().read() } as usize;
                let count = count.min((bytes - offset) / size_of::<R>());
                // SAFETY: `count` rows of `R` fit in `buf` from `offset`, which the table's layout
                // aligns for `R` (8 at most, as `buf` is), and any bytes are a valid row.
                let rows = unsafe { std::slice::from_raw_parts(buf.as_ptr().cast::<u8>().add(offset).cast::<R>(), count) };
                return Ok(rows.iter().map(socket).collect());
            }
            ERROR_INSUFFICIENT_BUFFER => buf = vec![0; (size as usize).div_ceil(8)],
            e => return Err(io::Error::from_raw_os_error(e as i32)),
        }
    }
    Err(io::Error::other("the table kept outgrowing its buffer"))
}

/// When process `pid` started, as a FILETIME, and whether it runs as the user whose SID is `me`;
/// none where it can't be opened or read.
pub fn process(pid: u32, me: &[u8]) -> Option<(u64, bool)> {
    let process = open(pid)?;
    let started = started_of(&process)?;
    let user = token_user_sid(process.0).ok()?;
    // SAFETY: both hold whole SIDs, copied out of a TOKEN_USER.
    Some((started, unsafe { EqualSid(user.as_ptr() as _, me.as_ptr() as _) } != 0))
}

/// When process `pid` started, as a FILETIME; none where it can't be opened or read.
pub fn started(pid: u32) -> Option<u64> {
    started_of(&open(pid)?)
}

fn open(pid: u32) -> Option<Owned> {
    // SAFETY: a query-only open; `Owned` closes the handle.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    (!handle.is_null()).then(|| Owned(handle))
}

fn started_of(process: &Owned) -> Option<u64> {
    let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    // SAFETY: a process handle with query access and four writable FILETIMEs.
    if unsafe { GetProcessTimes(process.0, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return None;
    }
    Some(u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime))
}
