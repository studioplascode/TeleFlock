//! Tailscale in TeleFlock: an embedded userspace Tailscale node the app dials tailnet hosts
//! through, without the system Tailscale app or a VPN.
//!
//! Always compiled: the seam the SSH transport dials through ([`TailnetDialer`]) and the node as
//! the app core drives it ([`TailnetNode`]). Feature `tailnet` (unix): [`EmbeddedNode`], the node
//! itself, a Go tsnet build (`crates/tf-transport/tailnet/`) loaded with `dlopen`.

use std::net::IpAddr;
use std::path::PathBuf;
use std::time::Duration;

use crate::{BoxedStream, TransportError};

#[cfg(all(feature = "tailnet", unix))]
mod embedded;
#[cfg(all(feature = "tailnet", unix))]
pub use embedded::EmbeddedNode;

/// A TCP stream through the tailnet.
pub struct TailnetStream {
    pub stream: BoxedStream,
    /// The tailnet address the stream is connected to. The SSH host-key policy judges this
    /// address, as it judges the peer address of an OS socket.
    pub peer: IpAddr,
}

impl std::fmt::Debug for TailnetStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TailnetStream").field("peer", &self.peer).finish_non_exhaustive()
    }
}

/// Dials tailnet hosts through the embedded node instead of the OS network.
#[async_trait::async_trait]
pub trait TailnetDialer: Send + Sync {
    /// Tailnet address of `host` (MagicDNS short name, FQDN with or without the trailing dot, or a
    /// 100.64/10 / fd7a:115c:a1e0::/48 address), from the node's netmap. Never the system DNS.
    async fn resolve(&self, host: &str) -> Result<IpAddr, TransportError>;
    /// TCP stream to `host:port` through the tailnet; `peer` = the resolved tailnet address
    /// (host-key policy). `timeout` bounds resolve and connect together.
    async fn dial(&self, host: &str, port: u16, timeout: Duration) -> Result<TailnetStream, TransportError>;
}

/// The embedded node, as the app core drives it.
#[async_trait::async_trait]
pub trait TailnetNode: TailnetDialer {
    /// Starts the node (returns once started; progress arrives in `next_status`). Starting a
    /// started node restarts it with `opts`.
    async fn start(&self, opts: NodeOptions) -> Result<(), TransportError>;
    /// The status once its `seq` is above `after`, or the current one after `wait` (same seq).
    async fn next_status(&self, after: u64, wait: Duration) -> Result<NodeStatus, TransportError>;
    /// Interactive sign-in: a fresh `auth_url` arrives in the status.
    async fn login(&self) -> Result<(), TransportError>;
    /// Logs the node out at the control server, then stops it (the caller deletes `dir`).
    async fn logout(&self) -> Result<(), TransportError>;
    /// Stops the node (state kept). No goroutine of it keeps running.
    async fn stop(&self);
    /// The device's network changed (Wi-Fi ↔ mobile data, new address): re-check interfaces and
    /// paths now. Android tells the app, not the node, so the node would only notice minutes
    /// later. Returns at once; does nothing while the node is stopped.
    fn network_changed(&self) {}
}

/// How to start the node. Debug output redacts the auth key.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct NodeOptions {
    /// Node state (keys, prefs, netmap cache). The caller creates it with mode 0700.
    pub dir: PathBuf,
    /// Device name shown in the tailnet (MagicDNS name unless an admin renamed the device).
    pub hostname: String,
    /// Signs a node in that is not signed in yet. Used for this start only, never stored.
    pub auth_key: Option<String>,
    /// Coordination server, e.g. a Headscale URL. `None`: Tailscale's.
    pub control_url: Option<String>,
}

impl std::fmt::Debug for NodeOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeOptions")
            .field("dir", &self.dir)
            .field("hostname", &self.hostname)
            .field("auth_key", &self.auth_key.as_ref().map(|_| "<redacted>"))
            .field("control_url", &self.control_url)
            .finish()
    }
}

/// Where the node is, as reported by [`TailnetNode::next_status`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NodeStatus {
    /// Grows with every change; equal seqs mean equal statuses.
    pub seq: u64,
    pub state: NodeState,
    /// Interactive sign-in: the URL the user opens to sign the node in.
    pub auth_url: Option<String>,
    /// Display name of the tailnet (e.g. `example.com` or `user@github`).
    pub tailnet: Option<String>,
    /// MagicDNS suffix without dots at either end, e.g. `tail1234.ts.net`.
    pub magic_dns_suffix: Option<String>,
    /// This node's MagicDNS name without the trailing dot.
    pub dns_name: Option<String>,
    /// This node's tailnet addresses (IPv4 first).
    pub ips: Vec<IpAddr>,
    /// Login name of the node's owner; `None` for a tagged node.
    pub user: Option<String>,
    /// ACL tags of the node (a tagged node belongs to its tags, not to a user).
    pub tags: Vec<String>,
    /// When the node key expires (ms since the Unix epoch); `None`: never (expiry disabled).
    pub key_expiry_ms: Option<i64>,
    /// The node key has expired: the node must sign in again.
    pub expired: bool,
    /// The latest error, e.g. a rejected auth key; cleared once the node runs.
    pub error: Option<String>,
}

/// The node's backend state.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum NodeState {
    /// Not started, or stopped.
    #[default]
    Stopped,
    /// Started and connecting to the coordination server.
    Starting,
    /// Needs a sign-in: an auth key or the interactive `auth_url`.
    NeedsLogin,
    /// Signed in; a tailnet admin must approve the device.
    NeedsMachineAuth,
    /// Connected to the tailnet.
    Running,
}

impl std::fmt::Display for NodeState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::NeedsLogin => "not signed in",
            Self::NeedsMachineAuth => "waiting for approval by a tailnet admin",
            Self::Running => "running",
        })
    }
}
