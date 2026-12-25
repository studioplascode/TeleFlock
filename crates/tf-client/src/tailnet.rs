//! Tailscale in TeleFlock (architecture §5.1, §5.2): the Android app's own userspace Tailscale
//! node, so hosts connect without the system's Tailscale VPN. Signed in once (the browser's
//! sign-in page, or an auth key used for that registration only and never stored), it runs while
//! connections run (`lifecycle.rs`): started with the app and at every return, stopped when they
//! park. Hosts that sign in with Tailscale SSH, and SSH hosts addressed by a tailnet IP or the
//! tailnet's MagicDNS name, dial through it once it is set up; signed out, they use the device's
//! network as before.
//!
//! Files under `<data_dir>/tailnet/`: `config.json` (device name, control server, signed in) and
//! `node/`, the node's own state (its keys), 0700. Nothing here ever holds the auth key.

use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use tf_proto::{ApiError, AppEvent, ConnPhase, HostKind, HostProfile, SshAuth, TailnetSignInParams, TailnetState, TailnetStatus};
use tf_transport::{NodeOptions, NodeState, NodeStatus, TailnetDialer, TailnetNode};
use tokio::sync::watch;

use crate::conn::{ConnCmd, HostRt};
use crate::engine::Inner;
use crate::lifecycle::Hold;
use crate::util::{invalid, read_json, write_json};

/// How long a sign-in in the browser may take while TeleFlock is in the background.
const SIGN_IN_HOLD: Duration = Duration::from_secs(10 * 60);
/// How long a host waits for a starting node before its attempt fails (and is retried).
const START_WAIT: Duration = Duration::from_secs(45);
/// How long an auth key sign-in may take to reach the tailnet.
const KEY_WAIT: Duration = Duration::from_secs(45);
/// How long `tailnet.signIn` waits for the sign-in page's address.
const URL_WAIT: Duration = Duration::from_secs(20);
/// The status watch wakes this rarely when nothing happens: the node wakes it on every change
/// and on stop, so a long wait costs nothing.
const WATCH_WAIT: Duration = Duration::from_secs(15 * 60);
/// A host waiting for the node gets this code: retryable while it starts, final when someone must
/// act (sign in, approve); hosts failed with it connect again once the node runs.
pub(crate) const NOT_READY: &str = "transport.tailnetNotReady";
const MAX_NAME: usize = 63;

/// Opens the node's library on first use (dlopen on Android; a fake in tests).
pub(crate) type Loader = Box<dyn Fn() -> Result<Arc<dyn TailnetNode>, String> + Send + Sync>;

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    /// Name on the tailnet; absent: from the device name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    control_url: Option<String>,
    /// The node registered once: its state holds its keys, and it starts with the app.
    #[serde(default)]
    signed_in: bool,
}

#[derive(Default)]
struct State {
    config: Config,
    /// Started and not stopped since.
    running: bool,
    /// What the node reported last while running.
    node: Option<NodeStatus>,
    /// The user started a sign-in that has not reached the tailnet yet.
    signing_in: bool,
    /// Why the last start or sign-in failed.
    error: Option<String>,
    /// Bumped by every start and stop: a status watch of an older start ends.
    generation: u64,
}

pub(crate) struct Tailnet {
    dir: PathBuf,
    loader: Option<Loader>,
    node: OnceLock<Result<Arc<dyn TailnetNode>, String>>,
    state: Mutex<State>,
    /// The status last published; hosts waiting for the node watch it.
    status: watch::Sender<TailnetStatus>,
    /// One start, stop, sign-in or sign-out at a time.
    ops: tokio::sync::Mutex<()>,
}

fn unavailable() -> ApiError {
    ApiError::new("unsupported", "Tailscale in TeleFlock is only available in the Android app")
}

/// A tailnet host name: lowercase letters, digits and dashes, at most 63, no dash at either end.
pub(crate) fn host_name(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.truncate(MAX_NAME);
    out.trim_end_matches('-').to_string()
}

/// The name a device gets unless the user chose one: TeleFlock's node is a device of its own on
/// the tailnet, next to the phone's Tailscale app, so it says what it is.
fn default_name(device: &str) -> String {
    let name = host_name(&format!("teleflock-{device}"));
    if name == "teleflock" { "teleflock-android".into() } else { name }
}

fn check_control_url(url: &str) -> Result<(), ApiError> {
    let ok = (url.starts_with("https://") || url.starts_with("http://")) && url.len() <= 512 && !url.chars().any(char::is_whitespace);
    if ok { Ok(()) } else { Err(invalid("the control server must be an http(s) address")) }
}

impl Tailnet {
    pub(crate) fn new(data_dir: &std::path::Path, loader: Option<Loader>) -> Self {
        let dir = data_dir.join("tailnet");
        Self {
            dir,
            loader,
            node: OnceLock::new(),
            state: Mutex::new(State::default()),
            status: watch::channel(TailnetStatus {
                state: TailnetState::Unavailable,
                device_name: String::new(),
                auth_url: None,
                tailnet: None,
                dns_name: None,
                ips: Vec::new(),
                user: None,
                tags: Vec::new(),
                key_expiry: None,
                expired: false,
                error: None,
                control_url: None,
            })
            .0,
            ops: tokio::sync::Mutex::new(()),
        }
    }

    /// The Android core: `AppCapabilities.tailnet`.
    pub(crate) fn available(&self) -> bool {
        self.loader.is_some()
    }

    /// Reads `config.json` (at engine start).
    pub(crate) async fn load(&self) {
        if !self.available() {
            return;
        }
        match read_json::<Config>(&self.dir.join("config.json")).await {
            Ok(c) => self.state.lock().unwrap().config = c.unwrap_or_default(),
            Err(e) => log::warn!("tailnet: {}", e.message),
        }
    }

    fn node_dir(&self) -> PathBuf {
        self.dir.join("node")
    }

    /// The node, its library opened on first use.
    fn node(&self) -> Result<Arc<dyn TailnetNode>, ApiError> {
        let loader = self.loader.as_ref().ok_or_else(unavailable)?;
        self.node.get_or_init(loader).clone().map_err(|e| ApiError::new("transport.tailnetUnavailable", e))
    }

    /// Set up (signed in, or a sign-in under way): hosts it carries dial through it.
    pub(crate) fn enabled(&self) -> bool {
        let st = self.state.lock().unwrap();
        self.available() && (st.config.signed_in || st.signing_in)
    }

    /// Whether `p` connects through the node: hosts signing in with Tailscale SSH, and SSH hosts
    /// whose address is a tailnet IP or a name under the tailnet's MagicDNS domain.
    pub(crate) fn routes(&self, p: &HostProfile) -> bool {
        if p.kind != HostKind::TailscaleSsh || !self.enabled() {
            return false;
        }
        match p.auth {
            None | Some(SshAuth::Tailscale) => true,
            Some(_) => p.address.as_deref().is_some_and(|a| self.on_tailnet(a)),
        }
    }

    fn on_tailnet(&self, address: &str) -> bool {
        let a = address.trim().trim_end_matches('.').to_ascii_lowercase();
        if let Ok(ip) = a.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() {
            return tf_transport::is_tailnet_ip(ip);
        }
        let suffix = self.state.lock().unwrap().node.as_ref().and_then(|n| n.magic_dns_suffix.clone());
        a.ends_with(".ts.net") || suffix.is_some_and(|s| a.ends_with(&format!(".{}", s.trim_end_matches('.').to_ascii_lowercase())))
    }

    fn hostname(&self, st: &State, device: &str) -> String {
        st.config.device_name.clone().unwrap_or_else(|| default_name(device))
    }

    fn compute(&self, st: &State, device: &str) -> TailnetStatus {
        let node = st.node.as_ref().filter(|_| st.running);
        let loaded = self.node.get().map(|r| r.as_ref().map(drop));
        let (state, load_error) = match loaded {
            _ if !self.available() => (TailnetState::Unavailable, None),
            Some(Err(e)) => (TailnetState::Unavailable, Some(e.clone())),
            _ if !st.config.signed_in && !st.signing_in => (TailnetState::SignedOut, None),
            _ if !st.running => (if st.error.is_some() { TailnetState::Error } else { TailnetState::Stopped }, None),
            _ => match node.map(|n| n.state) {
                None | Some(NodeState::Stopped | NodeState::Starting) => (TailnetState::Starting, None),
                Some(NodeState::NeedsLogin) => (TailnetState::NeedsLogin, None),
                Some(NodeState::NeedsMachineAuth) => (TailnetState::NeedsApproval, None),
                Some(NodeState::Running) => (TailnetState::Running, None),
            },
        };
        let mut ips: Vec<IpAddr> = node.map(|n| n.ips.clone()).unwrap_or_default();
        ips.sort_by_key(IpAddr::is_ipv6);
        TailnetStatus {
            state,
            device_name: self.hostname(st, device),
            auth_url: node.and_then(|n| n.auth_url.clone()).filter(|_| state == TailnetState::NeedsLogin),
            tailnet: node.and_then(|n| n.tailnet.clone()),
            dns_name: node.and_then(|n| n.dns_name.clone()).map(|d| d.trim_end_matches('.').to_string()),
            ips: ips.iter().map(IpAddr::to_string).collect(),
            user: node.and_then(|n| n.user.clone()),
            tags: node.map(|n| n.tags.clone()).unwrap_or_default(),
            key_expiry: node.and_then(|n| n.key_expiry_ms),
            // Asked to sign in again after it was in: the key expired (or the device was removed).
            expired: state == TailnetState::NeedsLogin
                && (node.is_some_and(|n| n.expired) || (st.config.signed_in && !st.signing_in)),
            error: load_error.or_else(|| st.error.clone()).or_else(|| node.and_then(|n| n.error.clone())),
            control_url: st.config.control_url.clone(),
        }
    }

    pub(crate) fn status(&self, device: &str) -> TailnetStatus {
        self.compute(&self.state.lock().unwrap(), device)
    }

    async fn save(&self) {
        let config = self.state.lock().unwrap().config.clone();
        if let Err(e) = write_json(&self.dir.join("config.json"), &config).await {
            log::warn!("tailnet: {}", e.message);
        }
    }
}

/// Recomputes the status; tells the UI (`AppEvent::Tailnet`) and the waiting hosts when it changed.
pub(crate) fn publish(inner: &Arc<Inner>) {
    let t = &inner.tailnet;
    if !t.available() {
        return;
    }
    let device = inner.device_name();
    let _g = inner.emit_lock.lock().unwrap();
    let status = t.status(&device);
    let changed = t.status.send_if_modified(|s| {
        let changed = *s != status;
        *s = status.clone();
        changed
    });
    if changed {
        inner.send(AppEvent::Tailnet { status });
    }
}

/// Wipes the node's state: a fresh registration next time.
async fn wipe(t: &Tailnet) {
    match tokio::fs::remove_dir_all(t.node_dir()).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => log::warn!("tailnet: removing the node's state: {e}"),
    }
}

/// Starts the node (state kept; `auth_key` only for a registration). Caller holds `ops`.
async fn start(inner: &Arc<Inner>, node: &Arc<dyn TailnetNode>, auth_key: Option<String>) -> Result<(), ApiError> {
    let t = &inner.tailnet;
    let device = inner.device_name();
    let (opts, generation) = {
        let mut st = t.state.lock().unwrap();
        st.generation += 1;
        st.node = None;
        st.error = None;
        let opts = NodeOptions { dir: t.node_dir(), hostname: t.hostname(&st, &device), auth_key, control_url: st.config.control_url.clone() };
        (opts, st.generation)
    };
    if let Err(e) = crate::util::private_dir(&opts.dir) {
        return Err(ApiError::new("io_error", format!("Tailscale in TeleFlock can't keep its state: {e}")));
    }
    log::info!("tailnet: starting as {}", opts.hostname);
    match node.start(opts).await {
        Ok(()) => {
            t.state.lock().unwrap().running = true;
            publish(inner);
            tokio::spawn(watch_node(Arc::downgrade(inner), node.clone(), generation));
            Ok(())
        }
        Err(e) => {
            let e = ApiError::from(e);
            t.state.lock().unwrap().error = Some(e.message.clone());
            publish(inner);
            Err(e)
        }
    }
}

/// Stops the node. Caller holds `ops`.
async fn stop(inner: &Arc<Inner>, node: &Arc<dyn TailnetNode>) {
    let t = &inner.tailnet;
    {
        let mut st = t.state.lock().unwrap();
        if !st.running {
            return;
        }
        st.running = false;
        st.generation += 1;
    }
    node.stop().await;
    log::info!("tailnet: stopped");
    publish(inner);
}

/// Follows the node's status while this start lasts.
async fn watch_node(inner: Weak<Inner>, node: Arc<dyn TailnetNode>, generation: u64) {
    let mut seq = 0;
    loop {
        let next = node.next_status(seq, WATCH_WAIT).await;
        let Some(inner) = inner.upgrade() else { return };
        if inner.tailnet.state.lock().unwrap().generation != generation {
            return;
        }
        match next {
            Ok(s) if s.seq == seq => {}
            Ok(s) => {
                seq = s.seq;
                on_status(&inner, s);
            }
            Err(e) => {
                log::warn!("tailnet: status: {e}");
                inner.tailnet.state.lock().unwrap().error = Some(ApiError::from(e).message);
                publish(&inner);
                return;
            }
        }
    }
}

fn on_status(inner: &Arc<Inner>, s: NodeStatus) {
    let t = &inner.tailnet;
    let (signed_in_now, running_now) = {
        let mut st = t.state.lock().unwrap();
        let was_running = st.node.as_ref().is_some_and(|n| n.state == NodeState::Running);
        let running = s.state == NodeState::Running;
        let registered = matches!(s.state, NodeState::Running | NodeState::NeedsMachineAuth);
        let signed_in_now = registered && st.signing_in;
        if signed_in_now {
            st.signing_in = false;
            st.config.signed_in = true;
        }
        if running {
            st.error = None;
        }
        st.node = Some(s);
        (signed_in_now, running && !was_running)
    };
    if signed_in_now {
        log::info!("tailnet: signed in");
        inner.life(|l, now| l.release(Hold::SignIn, now));
        // Saved before anyone hears of it: a sign-in the app reports is one the next start knows.
        let inner = inner.clone();
        tokio::spawn(async move {
            inner.tailnet.save().await;
            publish(&inner);
            if running_now {
                on_running(&inner, true);
            }
        });
        return;
    }
    publish(inner);
    if running_now {
        on_running(inner, false);
    }
}

/// The node reached the tailnet: hosts that failed waiting for it connect again, and right after
/// a sign-in the hosts it carries move over to it from the device's network.
fn on_running(inner: &Arc<Inner>, signed_in_now: bool) {
    for p in inner.profiles() {
        let Some(rt) = inner.host(&p.id) else { continue };
        let status = rt.status();
        let waited = status.phase == ConnPhase::Error && status.error.as_ref().is_some_and(|e| e.code == NOT_READY);
        if waited {
            rt.wanted.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = rt.cmd.send(ConnCmd::Connect);
        } else if signed_in_now
            && rt.wanted.load(std::sync::atomic::Ordering::SeqCst)
            && status.app_tailnet != Some(true)
            && inner.tailnet.routes(&p)
        {
            let _ = rt.cmd.send(ConnCmd::Reconnect);
        }
    }
}

/// Connections park: the node stops. A sign-in that ran out of time ends here too.
pub(crate) async fn park(inner: &Arc<Inner>) {
    let t = &inner.tailnet;
    let Ok(node) = t.node() else { return };
    let _op = t.ops.lock().await;
    {
        let mut st = t.state.lock().unwrap();
        if st.signing_in {
            st.signing_in = false;
            if !st.config.signed_in {
                st.error = Some("The sign-in wasn't finished in time. Sign in again.".into());
            }
        }
    }
    stop(inner, &node).await;
}

/// Connections run again (the app's start, a return to it, Keep me posted turned on, a hold):
/// the node starts when it is set up.
pub(crate) async fn resume(inner: &Arc<Inner>) {
    let t = &inner.tailnet;
    if !t.available() || !t.state.lock().unwrap().config.signed_in {
        return;
    }
    let Ok(node) = t.node() else {
        publish(inner);
        return;
    };
    let _op = t.ops.lock().await;
    if inner.parked() || t.state.lock().unwrap().running {
        return;
    }
    if let Err(e) = start(inner, &node, None).await {
        log::warn!("tailnet: start failed: {}", e.message);
    }
}

/// The app core shuts down: the node stops (its state stays for the next start).
pub(crate) async fn shutdown(inner: &Arc<Inner>) {
    let t = &inner.tailnet;
    let Some(Ok(node)) = t.node.get().cloned() else { return };
    let _op = t.ops.lock().await;
    stop(inner, &node).await;
}

/// The device's network changed: the running node re-checks its paths now (Android tells only
/// the app).
pub(crate) fn network_changed(inner: &Inner) {
    let t = &inner.tailnet;
    if t.state.lock().unwrap().running
        && let Some(Ok(node)) = t.node.get()
    {
        node.network_changed();
    }
}

/// What a connection waits for while the node gets ready.
pub(crate) enum Waiting<'a> {
    Starting,
    /// The user signs in in the browser (the sign-in page, once known).
    SigningIn(Option<&'a str>),
}

/// Shows [`ready`]'s wait in a host's status: the sign-in page as the host's own (`authRequired`).
pub(crate) fn show_wait(inner: &Inner, rt: &HostRt, w: Waiting<'_>) {
    inner.update_status(rt, |st| match w {
        Waiting::Starting => {
            st.phase = ConnPhase::Connecting;
            st.message = Some("Tailscale (in TeleFlock): connecting…".into());
            st.auth_url = None;
        }
        Waiting::SigningIn(url) => {
            st.phase = ConnPhase::AuthRequired;
            st.message = Some("Tailscale (in TeleFlock): signing in".into());
            st.auth_url = url.map(str::to_owned);
        }
    });
}

/// Waits until the node can carry a connection, reporting the wait: starting the node when it is
/// off (an answer from a notification while parked), the sign-in page while the user signs in.
/// Fails when someone must act first (sign in again, approve the device).
pub(crate) async fn ready(inner: &Arc<Inner>, mut report: impl FnMut(Waiting<'_>)) -> Result<Arc<dyn TailnetDialer>, ApiError> {
    let t = &inner.tailnet;
    let node = t.node()?;
    if !t.state.lock().unwrap().running {
        let _op = t.ops.lock().await;
        if !t.state.lock().unwrap().running {
            start(inner, &node, None).await?;
        }
    }
    let mut rx = t.status.subscribe();
    let deadline = tokio::time::Instant::now() + START_WAIT;
    loop {
        let s = rx.borrow_and_update().clone();
        let signing_in = t.state.lock().unwrap().signing_in;
        let device = &s.device_name;
        let wait = match s.state {
            TailnetState::Running => return Ok(node as Arc<dyn TailnetDialer>),
            TailnetState::NeedsLogin if signing_in => {
                report(Waiting::SigningIn(s.auth_url.as_deref()));
                None
            }
            TailnetState::NeedsLogin => {
                return Err(not_ready(
                    if s.expired { "This device's sign-in to Tailscale in TeleFlock expired" } else { "Tailscale in TeleFlock isn't signed in" },
                    format!("Sign in again under Settings → Connections. To stop it expiring, turn off key expiry for {device} in the Tailscale admin console."),
                    false,
                ));
            }
            TailnetState::NeedsApproval => {
                return Err(not_ready(
                    &format!("{device} waits for approval on the tailnet"),
                    format!("An admin of the tailnet approves {device} in the Tailscale admin console (Machines)."),
                    false,
                ));
            }
            TailnetState::Error => {
                return Err(not_ready(
                    &format!("Tailscale in TeleFlock failed: {}", s.error.as_deref().unwrap_or("unknown error")),
                    "TeleFlock tries again; check this device's internet connection.".into(),
                    true,
                ));
            }
            TailnetState::SignedOut | TailnetState::Unavailable => {
                return Err(not_ready("Tailscale in TeleFlock was signed out", "TeleFlock connects again over this device's network.".into(), true));
            }
            TailnetState::Starting | TailnetState::Stopped => {
                report(Waiting::Starting);
                Some(deadline)
            }
        };
        let changed = match wait {
            Some(deadline) => tokio::time::timeout_at(deadline, rx.changed()).await,
            None => Ok(rx.changed().await),
        };
        match changed {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return Err(ApiError::new("internal", "the engine is shutting down")),
            Err(_) => {
                return Err(not_ready("Tailscale in TeleFlock is still connecting", "TeleFlock tries again in a moment.".into(), true));
            }
        }
    }
}

fn not_ready(message: &str, hint: String, retryable: bool) -> ApiError {
    let mut e = ApiError::new(NOT_READY, message).with_hint(hint);
    e.retryable = retryable;
    e
}

/// `tailnet.signIn`.
pub(crate) async fn sign_in(inner: &Arc<Inner>, p: TailnetSignInParams) -> Result<TailnetStatus, ApiError> {
    let t = &inner.tailnet;
    let node = t.node()?;
    let device_name = match p.device_name.as_deref().map(str::trim) {
        Some("") | None => None,
        Some(n) => match host_name(n) {
            name if name.is_empty() => return Err(invalid("the device name needs letters or digits")),
            name => Some(name),
        },
    };
    let control_url = match p.control_url.as_deref().map(str::trim) {
        None => None,
        Some("") => Some(None),
        Some(u) => {
            check_control_url(u)?;
            Some(Some(u.trim_end_matches('/').to_string()))
        }
    };
    let key = p.auth_key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    if key.as_ref().is_some_and(|k| k.len() > 512 || k.chars().any(char::is_whitespace)) {
        return Err(invalid("that doesn't look like an auth key"));
    }
    let _op = t.ops.lock().await;
    let fresh = {
        let mut st = t.state.lock().unwrap();
        if let Some(n) = device_name {
            st.config.device_name = Some(n);
        }
        let server_changed = control_url.as_ref().is_some_and(|u| *u != st.config.control_url);
        if let Some(u) = control_url {
            st.config.control_url = u;
        }
        if server_changed {
            st.config.signed_in = false;
        }
        // An auth key always registers a new device; so does a sign-in without a saved one.
        key.is_some() || !st.config.signed_in
    };
    t.save().await;
    if fresh {
        stop(inner, &node).await;
        wipe(t).await;
        let mut st = t.state.lock().unwrap();
        st.config.signed_in = false;
        st.error = None;
    }
    t.state.lock().unwrap().signing_in = true;
    publish(inner);
    match key {
        Some(key) => sign_in_with_key(inner, &node, key).await,
        None => sign_in_interactive(inner, &node).await,
    }
}

async fn sign_in_with_key(inner: &Arc<Inner>, node: &Arc<dyn TailnetNode>, key: String) -> Result<TailnetStatus, ApiError> {
    let t = &inner.tailnet;
    let mut rx = t.status.subscribe();
    if let Err(e) = start(inner, node, Some(key)).await {
        t.state.lock().unwrap().signing_in = false;
        publish(inner);
        return Err(e);
    }
    let outcome = tokio::time::timeout(KEY_WAIT, async {
        loop {
            let s = rx.borrow_and_update().clone();
            match (s.state, s.error.clone()) {
                (TailnetState::Running | TailnetState::NeedsApproval, _) => return Ok(s),
                (TailnetState::NeedsLogin | TailnetState::Error, Some(why)) => return Err(why),
                _ => {}
            }
            if rx.changed().await.is_err() {
                return Err("the engine is shutting down".into());
            }
        }
    })
    .await
    .unwrap_or_else(|_| Err("the tailnet didn't answer in time".into()));
    match outcome {
        Ok(s) => Ok(s),
        Err(why) => {
            stop(inner, node).await;
            wipe(t).await;
            {
                let mut st = t.state.lock().unwrap();
                st.signing_in = false;
                st.error = Some(format!("Signing in with that auth key failed: {why}"));
            }
            publish(inner);
            Err(ApiError::new("tailnet_sign_in_failed", format!("Signing in with that auth key failed: {why}"))
                .with_hint("Check that the key is valid, not used up (one-off keys work once) and not expired; create a new one under Settings → Keys in the Tailscale admin console."))
        }
    }
}

async fn sign_in_interactive(inner: &Arc<Inner>, node: &Arc<dyn TailnetNode>) -> Result<TailnetStatus, ApiError> {
    let t = &inner.tailnet;
    inner.life(|l, now| l.hold(Hold::SignIn, now + SIGN_IN_HOLD, now));
    let mut rx = t.status.subscribe();
    let started = if t.state.lock().unwrap().running { Ok(()) } else { start(inner, node, None).await };
    if let Err(e) = started.and(node.login().await.map_err(ApiError::from)) {
        t.state.lock().unwrap().signing_in = false;
        inner.life(|l, now| l.release(Hold::SignIn, now));
        publish(inner);
        return Err(e);
    }
    let _ = tokio::time::timeout(URL_WAIT, async {
        loop {
            let s = rx.borrow_and_update().clone();
            if s.auth_url.is_some() || !matches!(s.state, TailnetState::Starting | TailnetState::NeedsLogin) {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    })
    .await;
    Ok(t.status(&inner.device_name()))
}

/// `tailnet.signOut`: logs the device out at the control server (its key is expired there) and
/// deletes its state. Hosts it carried connect again over the device's network.
pub(crate) async fn sign_out(inner: &Arc<Inner>) -> Result<TailnetStatus, ApiError> {
    let t = &inner.tailnet;
    let node = t.node()?;
    let _op = t.ops.lock().await;
    let registered = {
        let st = t.state.lock().unwrap();
        st.config.signed_in || st.node.as_ref().is_some_and(|n| matches!(n.state, NodeState::Running | NodeState::NeedsMachineAuth))
    };
    if registered {
        let was_running = t.state.lock().unwrap().running;
        if !was_running && start(inner, &node, None).await.is_err() {
            log::warn!("tailnet: signing out offline: the device stays listed on the tailnet until removed there");
        }
        match tokio::time::timeout(Duration::from_secs(15), node.logout()).await {
            Ok(Ok(())) => log::info!("tailnet: logged out"),
            Ok(Err(e)) => log::warn!("tailnet: logout: {e}"),
            Err(_) => log::warn!("tailnet: logout timed out"),
        }
    }
    stop(inner, &node).await;
    wipe(t).await;
    {
        let mut st = t.state.lock().unwrap();
        st.config.signed_in = false;
        st.signing_in = false;
        st.error = None;
        st.node = None;
    }
    t.save().await;
    inner.life(|l, now| l.release(Hold::SignIn, now));
    publish(inner);
    for p in inner.profiles() {
        if let Some(rt) = inner.host(&p.id)
            && rt.wanted.load(std::sync::atomic::Ordering::SeqCst)
            && rt.status().app_tailnet == Some(true)
        {
            let _ = rt.cmd.send(ConnCmd::Reconnect);
        }
    }
    Ok(t.status(&inner.device_name()))
}

/// `tailnet.setDeviceName`: applies at the node's next start, so a running node restarts.
pub(crate) async fn set_device_name(inner: &Arc<Inner>, name: &str) -> Result<TailnetStatus, ApiError> {
    let t = &inner.tailnet;
    let node = t.node()?;
    let name = host_name(name);
    if name.is_empty() {
        return Err(invalid("the device name needs letters or digits"));
    }
    let _op = t.ops.lock().await;
    let restart = {
        let mut st = t.state.lock().unwrap();
        st.config.device_name = Some(name);
        st.running && !st.signing_in
    };
    t.save().await;
    if restart {
        stop(inner, &node).await;
        start(inner, &node, None).await?;
    }
    publish(inner);
    Ok(t.status(&inner.device_name()))
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;
    use crate::engine::{Engine, EngineConfig};
    use crate::platform::{BadgeState, NotifyStyle, Platform};
    use tf_transport::{TailnetStream, TransportError};

    #[test]
    fn host_names() {
        assert_eq!(host_name("Pixel 9 Pro"), "pixel-9-pro");
        assert_eq!(host_name("  --Ünïcode__phone--  "), "n-code-phone");
        assert_eq!(host_name("x".repeat(80).as_str()).len(), 63);
        assert_eq!(default_name("Pixel 9"), "teleflock-pixel-9");
        assert_eq!(default_name("📱"), "teleflock-android");
    }

    /// A node that signs in with the key `good` or after [`Fake::approve`] of its sign-in page,
    /// keeps that across starts (its "state"), and records what the app core asked of it.
    #[derive(Default)]
    struct Fake {
        status: Mutex<NodeStatus>,
        changed: tokio::sync::Notify,
        calls: Mutex<Vec<String>>,
        registered: AtomicBool,
    }

    impl Fake {
        fn set(&self, f: impl FnOnce(&mut NodeStatus)) {
            let mut s = self.status.lock().unwrap();
            f(&mut s);
            s.seq += 1;
            self.changed.notify_waiters();
        }
        fn call(&self, c: String) {
            self.calls.lock().unwrap().push(c);
        }
        fn calls(&self) -> Vec<String> {
            std::mem::take(&mut *self.calls.lock().unwrap())
        }
        fn running(&self) {
            self.set(|s| {
                *s = NodeStatus {
                    seq: s.seq,
                    state: NodeState::Running,
                    tailnet: Some("example.com".into()),
                    magic_dns_suffix: Some("tail1234.ts.net".into()),
                    dns_name: Some("teleflock-pixel-9.tail1234.ts.net".into()),
                    ips: vec!["fd7a:115c:a1e0::1".parse().unwrap(), "100.100.1.2".parse().unwrap()],
                    user: Some("ana@example.com".into()),
                    ..NodeStatus::default()
                }
            });
        }
        /// The user finished the sign-in in the browser.
        fn approve(&self) {
            self.registered.store(true, Ordering::SeqCst);
            self.running();
        }
    }

    #[async_trait::async_trait]
    impl TailnetDialer for Fake {
        async fn resolve(&self, host: &str) -> Result<IpAddr, TransportError> {
            match host {
                "box" => Ok("100.64.0.7".parse().unwrap()),
                _ => Err(TransportError::TailnetUnknownHost { host: host.into(), tailnet: Some("example.com".into()) }),
            }
        }
        async fn dial(&self, host: &str, port: u16, _: Duration) -> Result<TailnetStream, TransportError> {
            Err(TransportError::TailnetDial { addr: format!("{host}:{port}"), detail: tf_transport::TAILNET_TIMED_OUT.into() })
        }
    }

    #[async_trait::async_trait]
    impl TailnetNode for Fake {
        async fn start(&self, opts: NodeOptions) -> Result<(), TransportError> {
            self.call(format!("start {} key={}", opts.hostname, opts.auth_key.as_deref().unwrap_or("-")));
            match opts.auth_key.as_deref() {
                Some("good") => {
                    self.registered.store(true, Ordering::SeqCst);
                    self.running();
                }
                Some(_) => self.set(|s| {
                    s.state = NodeState::NeedsLogin;
                    s.error = Some("invalid key: unable to validate API key".into());
                }),
                None if self.registered.load(Ordering::SeqCst) => self.running(),
                None => self.set(|s| s.state = NodeState::NeedsLogin),
            }
            Ok(())
        }
        async fn next_status(&self, after: u64, wait: Duration) -> Result<NodeStatus, TransportError> {
            let deadline = tokio::time::Instant::now() + wait;
            loop {
                let changed = self.changed.notified();
                {
                    let s = self.status.lock().unwrap();
                    if s.seq > after {
                        return Ok(s.clone());
                    }
                }
                if tokio::time::timeout_at(deadline, changed).await.is_err() {
                    return Ok(self.status.lock().unwrap().clone());
                }
            }
        }
        async fn login(&self) -> Result<(), TransportError> {
            self.call("login".into());
            self.set(|s| {
                s.state = NodeState::NeedsLogin;
                s.auth_url = Some("https://login.example.com/a/1".into());
            });
            Ok(())
        }
        async fn logout(&self) -> Result<(), TransportError> {
            self.call("logout".into());
            self.registered.store(false, Ordering::SeqCst);
            Ok(())
        }
        async fn stop(&self) {
            self.call("stop".into());
            self.set(|s| *s = NodeStatus { seq: s.seq, ..NodeStatus::default() });
        }
    }

    struct Phone;
    impl Platform for Phone {
        fn notify(&self, _: Option<&HostProfile>, _: &tf_proto::Notification, _: NotifyStyle) {}
        fn open_external(&self, _: &str) -> Result<(), ApiError> {
            Ok(())
        }
        fn set_badge(&self, _: BadgeState) {}
        fn device_name(&self) -> String {
            "Pixel 9".into()
        }
    }

    async fn start(dir: &std::path::Path, fake: &Arc<Fake>) -> Engine {
        let cfg = EngineConfig {
            data_dir: dir.to_path_buf(),
            platform_name: "android".into(),
            client_app: "teleflock-test".into(),
            version: "0.0.0".into(),
            hostd_bins_override: None,
        };
        let node: Arc<dyn TailnetNode> = fake.clone();
        let loader: Loader = Box::new(move || Ok(node.clone()));
        Engine::start_with(cfg, Arc::new(Phone), Some(loader)).await.0
    }

    async fn status(engine: &Engine) -> TailnetStatus {
        serde_json::from_value(engine.call(None, "tailnet.status", serde_json::json!({})).await.unwrap()).unwrap()
    }

    /// Waits (briefly) until the published status satisfies `f`.
    async fn until(engine: &Engine, f: impl Fn(&TailnetStatus) -> bool) -> TailnetStatus {
        for _ in 0..200 {
            let s = status(engine).await;
            if f(&s) {
                return s;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("status never matched: {:?}", status(engine).await);
    }

    fn ssh(auth: Option<SshAuth>, address: &str) -> HostProfile {
        HostProfile {
            id: "h".into(),
            name: "h".into(),
            kind: HostKind::TailscaleSsh,
            address: Some(address.into()),
            user: Some("ana".into()),
            port: None,
            auth,
            key_path: None,
            distro: None,
            herdr_session: "default".into(),
            color: None,
            auto_connect: false,
            relay_port: None,
            group: None,
            preference: None,
        }
    }

    /// An auth key signs the device in once and is never written anywhere; the next start (a new
    /// app process) comes up from the node's own state, without it.
    #[tokio::test]
    async fn an_auth_key_signs_in_once_and_is_never_kept() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake::default());
        let engine = start(dir.path(), &fake).await;
        let s = status(&engine).await;
        assert_eq!((s.state, s.device_name.as_str()), (TailnetState::SignedOut, "teleflock-pixel-9"));
        assert!(fake.calls().is_empty(), "signed out: no node");
        let info = engine.call(None, "app.info", serde_json::json!({})).await.unwrap();
        assert_eq!((info["capabilities"]["tailnet"].as_bool(), info["capabilities"]["keepPosted"].as_bool()), (Some(true), Some(true)));

        let s: TailnetStatus = serde_json::from_value(
            engine.call(None, "tailnet.signIn", serde_json::json!({"authKey": " good ", "deviceName": "Ana's Phone"})).await.unwrap(),
        )
        .unwrap();
        assert_eq!(s.state, TailnetState::Running);
        assert_eq!(s.device_name, "ana-s-phone");
        assert_eq!(s.ips, ["100.100.1.2", "fd7a:115c:a1e0::1"], "IPv4 first");
        assert_eq!(s.dns_name.as_deref(), Some("teleflock-pixel-9.tail1234.ts.net"));
        assert_eq!(fake.calls(), ["start ana-s-phone key=good"]);
        let config = std::fs::read_to_string(dir.path().join("tailnet/config.json")).unwrap();
        assert!(config.contains("\"signedIn\": true") && !config.contains("good"), "{config}");
        engine.shutdown().await;
        assert_eq!(fake.calls(), ["stop"]);
        drop(engine);

        let engine = start(dir.path(), &fake).await;
        assert_eq!(fake.calls(), ["start ana-s-phone key=-"]);
        until(&engine, |s| s.state == TailnetState::Running).await;
        engine.shutdown().await;
    }

    /// A key the tailnet refuses leaves nothing behind: signed out, the reason shown, no state.
    #[tokio::test]
    async fn a_refused_key_leaves_the_device_signed_out() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake::default());
        let engine = start(dir.path(), &fake).await;
        let e = engine.call(None, "tailnet.signIn", serde_json::json!({"authKey": "tskey-auth-old"})).await.unwrap_err();
        assert_eq!(e.code, "tailnet_sign_in_failed");
        assert!(e.message.contains("invalid key"), "{}", e.message);
        assert!(e.hint.is_some());
        let s = status(&engine).await;
        assert_eq!(s.state, TailnetState::SignedOut);
        assert!(s.error.as_deref().is_some_and(|m| m.contains("invalid key")));
        assert_eq!(fake.calls(), ["start teleflock-pixel-9 key=tskey-auth-old", "stop"]);
        assert!(!dir.path().join("tailnet/node").exists(), "a failed registration leaves no state");
        assert!(!engine.inner().tailnet.routes(&ssh(None, "box")), "hosts keep the device's network");
        let e = engine.call(None, "tailnet.signIn", serde_json::json!({"authKey": "two words"})).await.unwrap_err();
        assert_eq!(e.code, "invalid_params");
        engine.shutdown().await;
    }

    /// The browser sign-in: the page's address comes back to open; hosts wait for it (showing
    /// it), and once signed in the device stays signed in.
    #[tokio::test]
    async fn the_browser_sign_in_completes_when_the_user_returns() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake::default());
        let engine = start(dir.path(), &fake).await;
        let s: TailnetStatus = serde_json::from_value(engine.call(None, "tailnet.signIn", serde_json::json!({})).await.unwrap()).unwrap();
        assert_eq!(s.state, TailnetState::NeedsLogin);
        assert_eq!(s.auth_url.as_deref(), Some("https://login.example.com/a/1"));
        assert!(!s.expired);
        assert_eq!(fake.calls(), ["start teleflock-pixel-9 key=-", "login"]);
        let inner = engine.inner().clone();
        assert!(inner.tailnet.routes(&ssh(None, "box")), "a sign-in under way carries Tailscale SSH hosts");
        let waiting = tokio::spawn({
            let inner = inner.clone();
            async move {
                let mut urls = Vec::new();
                let r = ready(&inner, |w| {
                    if let Waiting::SigningIn(url) = w {
                        urls.push(url.map(str::to_owned));
                    }
                })
                .await;
                (r.map(drop), urls)
            }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        fake.approve();
        let (r, urls) = waiting.await.unwrap();
        r.unwrap();
        assert_eq!(urls, [Some("https://login.example.com/a/1".to_string())], "hosts show the sign-in page");
        let s = until(&engine, |s| s.state == TailnetState::Running).await;
        assert_eq!(s.user.as_deref(), Some("ana@example.com"));
        let config = std::fs::read_to_string(dir.path().join("tailnet/config.json")).unwrap();
        assert!(config.contains("\"signedIn\": true"), "{config}");
        engine.shutdown().await;
    }

    /// Which hosts the node carries once signed in: Tailscale SSH hosts always; key and password
    /// hosts only by a tailnet address (100.x, fd7a:…, the tailnet's MagicDNS names).
    #[tokio::test]
    async fn the_node_carries_tailscale_ssh_and_tailnet_addresses() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake::default());
        let engine = start(dir.path(), &fake).await;
        engine.call(None, "tailnet.signIn", serde_json::json!({"authKey": "good"})).await.unwrap();
        let t = &engine.inner().tailnet;
        assert!(t.routes(&ssh(None, "box")));
        assert!(t.routes(&ssh(Some(SshAuth::Tailscale), "anything")));
        for tailnet_address in ["100.101.102.103", "fd7a:115c:a1e0::9", "box.tail1234.ts.net.", "Box.Other.TS.NET", "[100.64.0.1]"] {
            assert!(t.routes(&ssh(Some(SshAuth::Key), tailnet_address)), "{tailnet_address}");
        }
        for elsewhere in ["box", "192.168.1.4", "example.com", "8.8.8.8"] {
            assert!(!t.routes(&ssh(Some(SshAuth::Password), elsewhere)), "{elsewhere}");
        }
        let mut wsl = ssh(None, "box");
        wsl.kind = HostKind::Wsl;
        assert!(!t.routes(&wsl));
        engine.shutdown().await;
    }

    /// The node follows the connections: it stops when they park in the background and starts
    /// again when TeleFlock comes back; Keep me posted keeps it running.
    #[tokio::test]
    async fn the_node_stops_and_starts_with_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake::default());
        let engine = start(dir.path(), &fake).await;
        engine.call(None, "tailnet.signIn", serde_json::json!({"authKey": "good"})).await.unwrap();
        fake.calls();
        engine.app_closed();
        until(&engine, |s| s.state == TailnetState::Stopped).await;
        assert_eq!(fake.calls(), ["stop"]);
        engine.app_foreground(true);
        until(&engine, |s| s.state == TailnetState::Running).await;
        assert_eq!(fake.calls(), ["start teleflock-pixel-9 key=-"]);
        engine.set_keep_posted(true).await.unwrap();
        engine.app_closed();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(fake.calls().is_empty(), "kept posted: the node runs on");
        assert_eq!(status(&engine).await.state, TailnetState::Running);
        engine.set_keep_posted(false).await.unwrap();
        until(&engine, |s| s.state == TailnetState::Stopped).await;
        engine.shutdown().await;
    }

    /// An expired key or a device waiting for approval fails a host's connection with what to do
    /// (no retries until then); a starting node is waited for.
    #[tokio::test]
    async fn hosts_learn_what_the_node_needs() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake::default());
        let engine = start(dir.path(), &fake).await;
        engine.call(None, "tailnet.signIn", serde_json::json!({"authKey": "good"})).await.unwrap();
        let inner = engine.inner().clone();
        fake.set(|s| {
            s.state = NodeState::NeedsLogin;
            s.expired = true;
        });
        until(&engine, |s| s.state == TailnetState::NeedsLogin && s.expired).await;
        let e = ready(&inner, |_| {}).await.map(drop).unwrap_err();
        assert_eq!(e.code, NOT_READY);
        assert!(!e.retryable && e.message.contains("expired"), "{e:?}");
        assert!(e.hint.as_deref().is_some_and(|h| h.contains("Settings → Connections")));
        fake.set(|s| {
            s.state = NodeState::NeedsMachineAuth;
            s.expired = false;
        });
        until(&engine, |s| s.state == TailnetState::NeedsApproval).await;
        let e = ready(&inner, |_| {}).await.map(drop).unwrap_err();
        assert!(!e.retryable && e.hint.as_deref().is_some_and(|h| h.contains("admin console")), "{e:?}");
        fake.set(|s| s.state = NodeState::Starting);
        until(&engine, |s| s.state == TailnetState::Starting).await;
        let waiting = tokio::spawn({
            let inner = inner.clone();
            async move { ready(&inner, |_| {}).await.map(drop) }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished());
        fake.running();
        waiting.await.unwrap().unwrap();
        engine.shutdown().await;
    }

    /// Sign out logs the device out at the control server and deletes its keys from the phone.
    #[tokio::test]
    async fn sign_out_deletes_the_device_state() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake::default());
        let engine = start(dir.path(), &fake).await;
        engine.call(None, "tailnet.signIn", serde_json::json!({"authKey": "good"})).await.unwrap();
        std::fs::write(dir.path().join("tailnet/node/tailscaled.state"), "{}").unwrap();
        fake.calls();
        let s: TailnetStatus = serde_json::from_value(engine.call(None, "tailnet.signOut", serde_json::json!({})).await.unwrap()).unwrap();
        assert_eq!(s.state, TailnetState::SignedOut);
        assert_eq!(fake.calls(), ["logout", "stop"]);
        assert!(!dir.path().join("tailnet/node").exists());
        assert!(!engine.inner().tailnet.routes(&ssh(None, "box")));
        engine.shutdown().await;
    }
}
