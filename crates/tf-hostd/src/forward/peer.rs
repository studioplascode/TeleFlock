//! Who connected to a forwarded port (Linux). Forwarded ports listen on 127.0.0.1, which every
//! account on the host can reach; only this user's processes may use them, and an agent's browser
//! port only that agent's. The connecting socket is in `/proc/net/tcp`: its row has the accepted
//! connection's peer as its local address and the listener as its remote one, with the user who
//! made it and the inode under which a process holds it (`/proc/<pid>/fd`).

use std::net::{SocketAddr, SocketAddrV4};

use crate::ops::scope;

/// A connecting socket.
#[derive(Debug, PartialEq)]
pub(crate) struct Peer {
    pub uid: u32,
    inode: u64,
}

/// The socket that connected from `peer` to `local` (an accepted connection's two ends), if the
/// table has it.
pub(crate) fn peer_of(peer: SocketAddr, local: SocketAddr) -> Option<Peer> {
    let (SocketAddr::V4(peer), SocketAddr::V4(local)) = (peer, local) else { return None };
    find(&std::fs::read_to_string("/proc/net/tcp").ok()?, peer, local)
}

/// The row whose local address is `from` and remote address `to`.
fn find(table: &str, from: SocketAddrV4, to: SocketAddrV4) -> Option<Peer> {
    let (from, to) = (hex(from), hex(to));
    table.lines().skip(1).find_map(|line| {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() > 9 && f[1].eq_ignore_ascii_case(&from) && f[2].eq_ignore_ascii_case(&to) {
            Some(Peer { uid: f[7].parse().ok()?, inode: f[9].parse().ok()? })
        } else {
            None
        }
    })
}

impl Peer {
    /// Whether process `root` or one below it holds this socket; `None`: `root` can't be looked into
    /// (it is gone).
    pub fn held_by(&self, root: u32) -> Option<bool> {
        let socket = format!("socket:[{}]", self.inode);
        let holds = |pid: u32| {
            let mut open = std::fs::read_dir(format!("/proc/{pid}/fd")).ok()?.flatten();
            Some(open.any(|fd| std::fs::read_link(fd.path()).is_ok_and(|to| to.as_os_str() == socket.as_str())))
        };
        // The table of processes only when it takes one: omp connects itself.
        Some(holds(root)? || scope::descendants(root, &scope::proc_table()).into_iter().skip(1).any(|pid| holds(pid) == Some(true)))
    }
}

/// An address as `/proc/net/tcp` prints it: the address's bytes read as a native u32, `%08X`,
/// then the port, `%04X`.
fn hex(a: SocketAddrV4) -> String {
    format!("{:08X}:{:04X}", u32::from_ne_bytes(a.ip().octets()), a.port())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_connecting_socket_is_found_with_its_owner() {
        let addr = |s: &str| s.parse::<SocketAddrV4>().unwrap();
        let (peer, listener) = (addr("127.0.0.1:51234"), addr("127.0.0.1:9222"));
        let (p, l) = (hex(peer), hex(listener));
        let row = |n: u32, local: &str, remote: &str, uid: u32| format!("  {n}: {local} {remote} 01 00000000:00000000 00:00000000 00000000 {uid:>5}        0 {n}0 1 0000000000000000 20 4 30 10 -1\n");
        let header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
        // The listener and the accepted socket belong to this daemon's user; the connecting
        // socket (peer → listener) to another one.
        let table = format!("{header}{}{}{}", row(0, &l, "00000000:0000", 1000), row(1, &l, &p, 1000), row(2, &p, &l, 1001));
        assert_eq!(find(&table, peer, listener), Some(Peer { uid: 1001, inode: 20 }));
        assert_eq!(find(&table, addr("127.0.0.1:51235"), listener), None, "no such connection");
        assert_eq!(hex(addr("127.0.0.1:8080")), format!("{:08X}:1F90", u32::from_ne_bytes([127, 0, 0, 1])));
    }

    /// The real tables: a connection this process makes is found as its own, and not as that of
    /// another one.
    #[test]
    fn a_connection_of_this_process_is_its_own() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let _client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (accepted, peer) = listener.accept().unwrap();
        let from = peer_of(peer, accepted.local_addr().unwrap()).expect("in the table");
        // SAFETY: geteuid cannot fail.
        assert_eq!(from.uid, unsafe { libc::geteuid() });
        assert_eq!(from.held_by(std::process::id()), Some(true));
        let mut other = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let held = from.held_by(other.id());
        other.kill().unwrap();
        other.wait().unwrap();
        assert_eq!(held, Some(false));
        assert_eq!(from.held_by(other.id()), None, "gone");
    }
}
