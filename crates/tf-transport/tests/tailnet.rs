//! SSH through a tailnet dialer (`ConnectOptions::tailnet`): the transport uses neither the OS
//! resolver nor OS TCP, trusts host keys by the address the dialer reports, and passes the
//! dialer's errors on unchanged. The dialer here is a fake that maps tailnet names to the
//! in-process SSH server on loopback.

mod support;

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use support::*;
use tf_transport::{
    Cmd, ConnPhase, ConnectOptions, NodeState, TAILNET_REFUSED, TailnetDialer, TailnetStream, TransportError, TransportEvent, connect,
};

/// Names → (the tailnet address the dialer reports, the test server it really connects to).
struct FakeTailnet {
    hosts: HashMap<String, (IpAddr, SocketAddr)>,
    fail: Option<TransportError>,
    dials: Mutex<Vec<(String, u16)>>,
}

impl FakeTailnet {
    fn new(name: &str, peer: &str, server: SocketAddr) -> Arc<Self> {
        Self::with(HashMap::from([(name.to_owned(), (peer.parse().unwrap(), server))]), None)
    }

    fn failing(e: TransportError) -> Arc<Self> {
        Self::with(HashMap::new(), Some(e))
    }

    fn with(hosts: HashMap<String, (IpAddr, SocketAddr)>, fail: Option<TransportError>) -> Arc<Self> {
        Arc::new(Self { hosts, fail, dials: Mutex::new(Vec::new()) })
    }
}

#[async_trait::async_trait]
impl TailnetDialer for FakeTailnet {
    async fn resolve(&self, host: &str) -> Result<IpAddr, TransportError> {
        self.hosts
            .get(host)
            .map(|h| h.0)
            .ok_or_else(|| TransportError::TailnetUnknownHost { host: host.into(), tailnet: Some("example.com".into()) })
    }

    async fn dial(&self, host: &str, port: u16, timeout: Duration) -> Result<TailnetStream, TransportError> {
        self.dials.lock().unwrap().push((host.to_owned(), port));
        if let Some(e) = &self.fail {
            return Err(e.clone());
        }
        let peer = self.resolve(host).await?;
        let server = self.hosts[host].1;
        let tcp = tokio::time::timeout(timeout, tokio::net::TcpStream::connect(server)).await.unwrap().unwrap();
        Ok(TailnetStream { stream: Box::new(tcp), peer })
    }
}

/// A Tailscale SSH host named `name` (an address the OS cannot resolve), default host-key policy.
fn tailnet_profile_opts(name: &str, dialer: Arc<FakeTailnet>, dir: &TempDir) -> (tf_transport::HostProfile, ConnectOptions) {
    let mut p = profile("127.0.0.1:22".parse().unwrap());
    p.address = Some(name.into());
    p.port = None;
    let mut o = ConnectOptions::new(dir.0.join("known_hosts"));
    o.connect_timeout = Duration::from_secs(3);
    o.handshake_timeout = Duration::from_secs(5);
    o.tailnet = Some(dialer);
    (p, o)
}

#[tokio::test(flavor = "multi_thread")]
async fn ssh_through_the_dialer() {
    let home = TempDir::new("home");
    let srv = TestServer::start(KEY_A, AuthMode::Accept, home.0.clone()).await;
    let dir = TempDir::new("kh");
    let fake = FakeTailnet::new("devbox.tail1234.ts.net", "100.101.1.5", srv.addr);
    let (p, o) = tailnet_profile_opts("devbox.tail1234.ts.net", fake.clone(), &dir);
    let ev = Events::new();

    let t = connect(&p, &o, ev.tx.clone()).await.expect("connect through the tailnet");
    let out = t.exec(&Cmd::new(["printf", "%s", "over the tailnet"])).await.unwrap();
    assert_eq!(out.stdout_str(), "over the tailnet");
    assert_eq!(*fake.dials.lock().unwrap(), [("devbox.tail1234.ts.net".to_owned(), 22)]);

    // The dialer's tailnet address vouched for the key: pinned without asking, under the name.
    ev.wait_for(T, |e| matches!(e, TransportEvent::Phase(ConnPhase::Connecting, Some(m)) if m.contains("through Tailscale in TeleFlock")))
        .await;
    ev.wait_for(T, |e| matches!(e, TransportEvent::Phase(ConnPhase::Connecting, Some(m)) if m.starts_with("Trusted new host key"))).await;
    let kh = std::fs::read_to_string(dir.0.join("known_hosts")).unwrap();
    assert!(kh.starts_with("devbox.tail1234.ts.net "), "{kh}");
    t.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn host_key_trust_follows_the_dialers_address() {
    let home = TempDir::new("home");
    let srv = TestServer::start(KEY_A, AuthMode::Accept, home.0.clone()).await;

    // Not a tailnet address (whatever the TCP peer is): the key needs the user's confirmation.
    let dir = TempDir::new("kh");
    let (p, o) = tailnet_profile_opts("devbox", FakeTailnet::new("devbox", "192.0.2.10", srv.addr), &dir);
    let err = connect(&p, &o, Events::new().tx.clone()).await.map(|_| ()).unwrap_err();
    assert!(matches!(&err, TransportError::HostKeyUnconfirmed { address, .. } if address == "192.0.2.10"), "{err:?}");

    // An IPv4-mapped tailnet address counts as the tailnet address it maps.
    let dir = TempDir::new("kh");
    let (p, o) = tailnet_profile_opts("devbox", FakeTailnet::new("devbox", "::ffff:100.101.1.5", srv.addr), &dir);
    connect(&p, &o, Events::new().tx.clone()).await.expect("mapped tailnet address trusted").close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn dialer_errors_pass_through() {
    let dir = TempDir::new("kh");
    for e in [
        TransportError::TailnetNotReady { state: NodeState::NeedsLogin },
        TransportError::TailnetUnknownHost { host: "devbox".into(), tailnet: Some("example.com".into()) },
        TransportError::TailnetDial { addr: "devbox:22".into(), detail: TAILNET_REFUSED.into() },
        TransportError::TailnetUnavailable("library missing".into()),
    ] {
        let (p, o) = tailnet_profile_opts("devbox", FakeTailnet::failing(e.clone()), &dir);
        let got = connect(&p, &o, Events::new().tx.clone()).await.map(|_| ()).unwrap_err();
        assert_eq!((got.code(), got.to_string(), got.hint()), (e.code(), e.to_string(), e.hint()));
    }
}

const T: Duration = Duration::from_secs(10);
