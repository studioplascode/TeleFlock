//! End to end for the embedded Tailscale node (feature `tailnet`): a real Headscale, a second
//! tsnet node (`labpeer`) that forwards its tailnet port 22 to the in-process test SSH server,
//! and `EmbeddedNode` signing in (pre-auth key, a rejected key, the interactive URL approved with
//! `headscale auth register`), resolving, dialing, running SSH and signing out.
//!
//! Ignored by default: `scripts/lab/tailnet/lab.sh` builds everything, starts Headscale in the
//! lab and runs it with `--ignored`, passing the lab through `TF_TAILNET_LAB_*`.

#![cfg(all(feature = "tailnet", target_os = "linux"))]

mod support;

use std::ffi::{CStr, CString, c_char};
use std::net::IpAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

use support::*;
use tf_transport::tailnet::EmbeddedNode;
use tf_transport::{Cmd, ConnectOptions, NodeOptions, NodeState, NodeStatus, TailnetDialer, TailnetNode, TransportError, connect};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

struct Lab {
    lib: String,
    control: String,
    auth_key: String,
    headscale: Vec<String>,
    labpeer: PathBuf,
    dir: PathBuf,
}

fn lab() -> Lab {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k} is not set: run scripts/lab/tailnet/lab.sh"));
    Lab {
        lib: var("TF_TAILNET_LIB"),
        control: var("TF_TAILNET_LAB_CONTROL"),
        auth_key: var("TF_TAILNET_LAB_AUTHKEY"),
        headscale: var("TF_TAILNET_LAB_HEADSCALE").split(' ').map(str::to_owned).collect(),
        labpeer: var("TF_TAILNET_LAB_LABPEER").into(),
        dir: var("TF_TAILNET_LAB_DIR").into(),
    }
}

/// The library's process-wide goroutine count and stacks, read through its C API: opening an
/// open library again shares its Go runtime.
fn go_runtime(lib: &str) -> (i64, String) {
    let name = CString::new(lib).unwrap();
    // SAFETY: the library is already open (RTLD_NOLOAD); the symbols have these C signatures.
    unsafe {
        let h = libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_NOLOAD);
        assert!(!h.is_null(), "{lib} is not open");
        let count: extern "C" fn() -> i64 = std::mem::transmute(libc::dlsym(h, c"tf_tailnet_goroutines".as_ptr()));
        let stacks: extern "C" fn() -> *mut c_char = std::mem::transmute(libc::dlsym(h, c"tf_tailnet_stacks".as_ptr()));
        let free: extern "C" fn(*mut c_char) = std::mem::transmute(libc::dlsym(h, c"tf_tailnet_free_string".as_ptr()));
        let s = stacks();
        let text = CStr::from_ptr(s).to_string_lossy().into_owned();
        free(s);
        (count(), text)
    }
}

async fn wait_for(node: &EmbeddedNode, within: Duration, what: &str, f: impl Fn(&NodeStatus) -> bool) -> NodeStatus {
    let deadline = Instant::now() + within;
    let mut st = node.next_status(0, Duration::ZERO).await.unwrap();
    while !f(&st) {
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(!left.is_zero(), "{what}: not within {within:?}; last status: {st:?}");
        st = node.next_status(st.seq, left).await.unwrap();
    }
    st
}

fn opts(lab: &Lab, name: &str, auth_key: Option<&str>) -> NodeOptions {
    NodeOptions {
        dir: lab.dir.join(name),
        hostname: name.into(),
        auth_key: auth_key.map(str::to_owned),
        control_url: Some(lab.control.clone()),
    }
}

fn headscale(lab: &Lab, args: &[&str]) -> String {
    let out = std::process::Command::new(&lab.headscale[0]).args(&lab.headscale[1..]).args(args).output().unwrap();
    assert!(out.status.success(), "headscale {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Headscale: scripts/lab/tailnet/lab.sh"]
async fn headscale_lab() {
    let lab = lab();
    let home = TempDir::new("home");
    let srv = TestServer::start(KEY_A, AuthMode::Accept, home.0.clone()).await;

    // The far end: a tsnet node forwarding tailnet port 22 to the test SSH server.
    let mut peer = tokio::process::Command::new(&lab.labpeer)
        .args(["-control", &lab.control, "-hostname", "labpeer", "-forward", &srv.addr.to_string()])
        .arg("-dir")
        .arg(lab.dir.join("labpeer"))
        .env("TS_AUTHKEY", &lab.auth_key)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(std::fs::File::create(lab.dir.join("labpeer.log")).unwrap())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut ready = String::new();
    let mut lines = BufReader::new(peer.stdout.take().unwrap());
    tokio::time::timeout(Duration::from_secs(60), lines.read_line(&mut ready)).await.expect("labpeer did not come up").unwrap();
    let mut words = ready.split_whitespace().skip(1);
    let peer_ip: IpAddr = words.next().expect("ready line").parse().unwrap();
    let peer_fqdn = words.next().expect("ready line").to_owned();
    eprintln!("labpeer runs at {peer_ip} ({peer_fqdn})");

    // A: signs in with the pre-auth key.
    let a = EmbeddedNode::load(&lab.lib).unwrap();
    let (goroutines, _) = go_runtime(&lab.lib);
    a.start(opts(&lab, "phone-a", Some(&lab.auth_key))).await.unwrap();
    let st = wait_for(&a, Duration::from_secs(60), "A running", |s| s.state == NodeState::Running).await;
    eprintln!("A: {st:?}");
    let suffix = st.magic_dns_suffix.clone().expect("MagicDNS suffix");
    assert_eq!(st.dns_name.as_deref(), Some(format!("phone-a.{suffix}").as_str()));
    assert!(st.tailnet.is_some() && st.user.as_deref().is_some_and(|u| u.contains("lab")), "{st:?}");
    assert!(st.tags.is_empty() && st.auth_url.is_none() && st.error.is_none() && !st.expired, "{st:?}");
    assert!(st.ips.first().is_some_and(|ip| ip.is_ipv4() && tf_transport::is_tailnet_ip(*ip)), "{st:?}");
    assert!(st.key_expiry_ms.is_some_and(|ms| ms > 0), "Headscale sets node.expiry: {st:?}");

    // Names and addresses come from the netmap, never from the system resolver.
    for name in ["labpeer", "LabPeer", peer_fqdn.as_str(), peer_fqdn.trim_end_matches('.'), &peer_ip.to_string()] {
        assert_eq!(a.resolve(name).await.unwrap(), peer_ip, "{name}");
    }
    for name in ["nosuch", "localhost", "example.com", "100.64.99.99", "127.0.0.1"] {
        let e = a.resolve(name).await.unwrap_err();
        assert!(matches!(&e, TransportError::TailnetUnknownHost { host, tailnet: Some(_) } if host == name), "{name}: {e:?}");
    }

    // SSH to labpeer by its MagicDNS name: Tailscale SSH sign-in, the host key vouched for by the
    // tailnet address the node dialed.
    let kh = TempDir::new("kh");
    let mut p = profile(srv.addr);
    p.address = Some("labpeer".into());
    p.port = None;
    let mut o = ConnectOptions::new(kh.0.join("known_hosts"));
    o.tailnet = Some(a.clone());
    let ev = Events::new();
    let t = connect(&p, &o, ev.tx.clone()).await.expect("SSH over the tailnet");
    let out = t.exec(&Cmd::new(["printf", "%s", "hello through the tailnet"])).await.unwrap();
    assert_eq!(out.stdout_str(), "hello through the tailnet");
    let blob: Vec<u8> = (0..1024 * 1024u32).map(|i| (i % 251) as u8).collect();
    let out = t.exec(&Cmd::new(["sh", "-c", "wc -c"]).stdin(blob.clone())).await.unwrap();
    assert_eq!(out.stdout_str().trim(), blob.len().to_string());
    t.close().await;

    // A raw dial: the far end's banner arrives, a half-close reaches it, its close comes back.
    let mut s = a.dial("labpeer", 22, Duration::from_secs(10)).await.unwrap();
    assert_eq!(s.peer, peer_ip);
    let mut banner = [0u8; 8];
    s.stream.read_exact(&mut banner).await.unwrap();
    assert_eq!(&banner, b"SSH-2.0-");
    s.stream.shutdown().await.unwrap();
    let mut rest = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), s.stream.read_to_end(&mut rest)).await.expect("no EOF after the half-close").unwrap();

    // Nothing listens on port 2222 of labpeer.
    let e = a.dial("labpeer", 2222, Duration::from_secs(10)).await.unwrap_err();
    assert!(matches!(&e, TransportError::TailnetDial { detail, .. } if detail == tf_transport::TAILNET_REFUSED), "{e:?}");
    assert!(e.hint().unwrap().contains("tailscale set --ssh"));
    a.network_changed();

    // B: a rejected key leaves an error; the sign-in that follows runs without it and is approved
    // by the admin.
    let b = EmbeddedNode::load(&lab.lib).unwrap();
    b.start(opts(&lab, "phone-b", Some("0123456789abcdef0123456789abcdef0123456789abcdef"))).await.unwrap();
    let st = wait_for(&b, Duration::from_secs(30), "B rejected", |s| s.error.is_some()).await;
    assert_eq!(st.state, NodeState::NeedsLogin, "{st:?}");
    eprintln!("B with a bad key: {:?}", st.error);
    b.login().await.unwrap();
    let st = wait_for(&b, Duration::from_secs(30), "B sign-in URL", |s| s.auth_url.is_some()).await;
    let url = st.auth_url.clone().unwrap();
    assert!(url.starts_with(&lab.control), "{url}");
    assert_eq!(st.error, None);
    let auth_id = url.rsplit('/').next().unwrap();
    headscale(&lab, &["auth", "register", "--user", "lab", "--auth-id", auth_id]);
    let st = wait_for(&b, Duration::from_secs(60), "B running", |s| s.state == NodeState::Running).await;
    assert_eq!(st.auth_url, None);
    assert_eq!(b.resolve("phone-a").await.unwrap(), a.next_status(0, Duration::ZERO).await.unwrap().ips[0]);

    // B signs out: the coordination server forgets its key; its state then needs a sign-in.
    b.logout().await.unwrap();
    assert_eq!(b.next_status(0, Duration::ZERO).await.unwrap().state, NodeState::Stopped);
    b.start(opts(&lab, "phone-b", None)).await.unwrap();
    wait_for(&b, Duration::from_secs(30), "B signed out", |s| s.state == NodeState::NeedsLogin).await;
    eprintln!("headscale nodes after B's sign-out:\n{}", headscale(&lab, &["nodes", "list"]));

    // Stopping both leaves no goroutine of theirs running.
    a.stop().await;
    b.stop().await;
    drop((a, b, o));
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let (n, stacks) = go_runtime(&lab.lib);
        if n <= goroutines {
            break;
        }
        assert!(Instant::now() < deadline, "{n} goroutines left (had {goroutines}):\n{stacks}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    drop(peer.stdin.take()); // labpeer exits
    let _ = tokio::time::timeout(Duration::from_secs(10), peer.wait()).await;
}
