//! Per-host connection runtime (architecture §5.2): the phase state machine with backoff,
//! deploy, `tf-hostd attach`, the protocol link, and the client-side view of the host
//! (status, last state, notifications, session mirrors, open terminals).

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use tf_proto::{
    ApiError, AppEvent, ClientInfo, ClientMsg, ConnPhase, ConnStatus, HostKeyInfo, HostKind, HostProfile, HostState, HostdUpdate, Millis,
    Notification, PROTOCOL_VERSION, ServerMsg, StatePatch, TermEvent,
};
use tf_transport::{
    Cmd, ConnectOptions, HostKeyDecision, HostKeyPolicy, Transport, TransportError, TransportEvent, WslKeepalive,
};
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;

use crate::deploy::{self, HOSTD_VERSION, Plan, Sent};
use crate::engine::{Inner, session_host};
use crate::link::{Link, LinkSink};
use crate::sessions::{self, Sessions};
use crate::util::now_ms;

pub(crate) enum ConnCmd {
    /// Connect if idle; retry now if waiting in backoff.
    Connect,
    /// Drop the current attempt/link and connect again now (profile changed).
    Reconnect,
    Disconnect,
    /// Close the link and wait, still wanted, for `Connect` (the app went to the background:
    /// `lifecycle.rs`).
    Pause,
    Shutdown,
}

/// The status line of a host whose connection is parked in the background.
pub(crate) const PAUSED: &str = "Paused while TeleFlock is in the background";

/// Client-side view of one host, guarded by `HostRt::view`.
pub(crate) struct HostView {
    pub status: ConnStatus,
    /// Last known state and its revision (live while `live`, else cached/stale).
    pub state: Option<(u64, HostState)>,
    pub live: bool,
    /// State changed since the last cache write.
    pub dirty: bool,
    /// Recent notifications (`notification_action`, cross-surface read/resolved sync).
    pub notifications: VecDeque<Tracked>,
    /// Notifications opened or dismissed in the OS that this process hasn't heard of: an earlier one
    /// posted them (Android). They are read as soon as the host sends them.
    pub read_early: Vec<String>,
    pub terms: HashSet<String>,
    /// Fingerprint the user confirmed with `hosts.trustKey`; consumed by the next attempt.
    pub approved_key: Option<String>,
}

/// A remembered notification and where it still demands attention.
#[derive(Debug, Clone)]
pub(crate) struct Tracked {
    pub n: Notification,
    /// Shown by the OS right now: posted, and not replaced (one per agent), retracted or
    /// dismissed since.
    pub posted: bool,
    /// This device alerted for it, in the OS or with the toast in the app: it does so once.
    pub alerted: bool,
    /// The host sent it to an app that may have missed it (`notify` with `missed`). An earlier
    /// process may have posted it, so the OS may show it still.
    pub missed: bool,
    /// Needs-you: the request was seen pending in host state, so its absence later means it
    /// was resolved (and not that the state has not caught up yet).
    pub seen: bool,
    /// Needs-you: what answers it is a secret, or a form's password.
    pub secret: bool,
    pub read: bool,
    /// Needs-you: the request was handled (answered anywhere, cancelled, agent gone).
    pub resolved: bool,
}

pub(crate) struct HostRt {
    pub id: String,
    pub cmd: mpsc::UnboundedSender<ConnCmd>,
    pub view: Mutex<HostView>,
    pub link: Mutex<Option<Arc<Link>>>,
    pub transport: Mutex<Option<Arc<dyn Transport>>>,
    pub online: watch::Sender<bool>,
    /// The user wants this host connected.
    pub wanted: AtomicBool,
    /// What the app core keeps of the sessions the UI opens on this host.
    pub sessions: Sessions,
}

/// Holds a busy host's day: what the host sends again after a reconnect (its unread ones of the
/// last 24 h, 100 at most) is recognized here.
const NOTIFICATION_RING: usize = 400;
/// Our own codes that end auto-reconnect; `deploy_failed`: the host can't run the setup (deploy.rs).
const FATAL_CODES: &[&str] =
    &["unsupported", "version_mismatch", "deploy_failed", "invalid_params", "not_found", "permission_denied", "auth_denied"];
/// `TransportError::HostKeyUnconfirmed`: fatal, but parks in `hostKey` instead of `error`.
const HOST_KEY_UNCONFIRMED: &str = "transport.hostKeyUnconfirmed";

fn idle_status() -> ConnStatus {
    ConnStatus {
        phase: ConnPhase::Idle,
        since: now_ms(),
        latency_ms: None,
        auth_url: None,
        message: None,
        error: None,
        attempt: 0,
        next_retry_at: None,
        last_online_at: None,
        hostd_version: None,
        hostd_update: None,
        host_key: None,
        app_tailnet: None,
        paused: None,
        silent_since: None,
    }
}

/// The host's connection is parked in the background ([`ConnCmd::Pause`]).
fn show_paused(eng: &Inner, rt: &HostRt) {
    eng.update_status(rt, |s| {
        s.phase = ConnPhase::Offline;
        s.message = Some(PAUSED.into());
        s.paused = Some(true);
        s.error = None;
        s.next_retry_at = None;
        s.auth_url = None;
        s.host_key = None;
    });
}

/// Host key policy for one connect attempt: tailnet addresses are trusted on first use
/// (Tailscale authenticates the node); any other address needs the fingerprint the user
/// confirmed (`approved`).
pub(crate) fn host_key_policy(approved: Option<String>) -> HostKeyPolicy {
    HostKeyPolicy::new(move |c| {
        if tf_transport::is_tailnet_ip(c.address) || approved.as_deref() == Some(c.fingerprint.as_str()) {
            HostKeyDecision::Trust
        } else {
            HostKeyDecision::Confirm
        }
    })
}

/// Reconnect delay for the n-th consecutive failure (1, 2, 4 … 30 s, +0–20 % jitter).
pub fn backoff(attempt: u32) -> Duration {
    let base = 1u64 << attempt.saturating_sub(1).min(5);
    let base = base.min(30) as f64;
    Duration::from_millis((base * 1000.0 * (1.0 + rand::random::<f64>() * 0.2)) as u64)
}

/// Permanent failures stop auto-reconnect (`error` phase) until the user retries: our own
/// non-retryable codes above, and every non-retryable `transport.*` error (host key
/// mismatch, not Tailscale SSH, auth denied, WSL/spawn/config problems).
pub fn is_fatal(e: &ApiError) -> bool {
    !e.retryable && (FATAL_CODES.contains(&e.code.as_str()) || e.code.starts_with("transport."))
}

impl HostRt {
    pub fn new(id: String, cached: Option<(u64, HostState)>) -> (Arc<Self>, mpsc::UnboundedReceiver<ConnCmd>) {
        let (cmd, rx) = mpsc::unbounded_channel();
        let rt = Arc::new(HostRt {
            id,
            cmd,
            view: Mutex::new(HostView {
                status: idle_status(),
                state: cached,
                live: false,
                dirty: false,
                notifications: VecDeque::new(),
                read_early: Vec::new(),
                terms: HashSet::new(),
                approved_key: None,
            }),
            link: Mutex::new(None),
            transport: Mutex::new(None),
            online: watch::channel(false).0,
            wanted: AtomicBool::new(false),
            sessions: Sessions::default(),
        });
        (rt, rx)
    }

    pub fn link(&self) -> Option<Arc<Link>> {
        self.link.lock().unwrap().clone().filter(|l| !l.is_closed())
    }

    pub fn transport(&self) -> Option<Arc<dyn Transport>> {
        self.transport.lock().unwrap().clone()
    }

    pub fn status(&self) -> ConnStatus {
        self.view.lock().unwrap().status.clone()
    }

    /// Waits until the link is online (or the timeout passes).
    pub async fn wait_online(&self, timeout: Duration) -> bool {
        let mut rx = self.online.subscribe();
        tokio::time::timeout(timeout, rx.wait_for(|o| *o)).await.is_ok_and(|r| r.is_ok())
    }

    pub fn find_notification(&self, id: &str) -> Option<Tracked> {
        self.view.lock().unwrap().notifications.iter().find(|t| t.n.id == id).cloned()
    }

    /// Remembers a notification. A posted one replaces the OS notification of the same agent
    /// (`Platform::notify` keeps one per agent), so older ones are no longer shown.
    pub fn remember_notification(&self, t: Tracked) {
        let mut v = self.view.lock().unwrap();
        if t.posted && !t.n.agent_id.is_empty() {
            for old in v.notifications.iter_mut().filter(|o| o.n.agent_id == t.n.agent_id) {
                old.posted = false;
            }
        }
        if v.notifications.len() == NOTIFICATION_RING {
            v.notifications.pop_front();
        }
        v.notifications.push_back(t);
    }

    /// The host sent a notification it sent before: the remembered one keeps its state (read,
    /// posted) and takes a new text (a newer version of a presented document). Whether that
    /// changed it; `None`: it isn't known here.
    pub fn update_notification(&self, n: &Notification) -> Option<bool> {
        let mut v = self.view.lock().unwrap();
        let t = v.notifications.iter_mut().find(|t| t.n.id == n.id)?;
        let changed = t.n != *n;
        if changed {
            t.n = n.clone();
        }
        Some(changed)
    }

    /// This device alerts for notification `id` after the fact (an escalation). In the OS
    /// (`posted`) it replaces the notification of its agent, like a fresh one.
    pub fn mark_alerted(&self, id: &str, posted: bool) {
        let mut v = self.view.lock().unwrap();
        let Some(t) = v.notifications.iter_mut().find(|t| t.n.id == id) else { return };
        t.alerted = true;
        if !posted {
            return;
        }
        let agent = t.n.agent_id.clone();
        for t in v.notifications.iter_mut() {
            if t.n.id == id {
                t.posted = true;
            } else if !agent.is_empty() && t.n.agent_id == agent {
                t.posted = false;
            }
        }
    }

    /// Whether the user dealt with notification `id` in the OS before this process heard of it
    /// ([`HostView::read_early`]).
    pub fn take_read_early(&self, id: &str) -> bool {
        let mut v = self.view.lock().unwrap();
        let at = v.read_early.iter().position(|x| x == id);
        at.map(|i| v.read_early.swap_remove(i)).is_some()
    }

    /// What was read here since `since`, whether the host heard of it or not.
    pub fn read_here(&self, since: Millis) -> Vec<String> {
        let v = self.view.lock().unwrap();
        let read = v.notifications.iter().filter(|t| t.read && !t.resolved && t.n.at >= since).map(|t| &t.n.id);
        read.chain(&v.read_early).cloned().collect()
    }

    /// `hosts.trustKey`: accept the key awaiting confirmation (phase `hostKey`) when the
    /// fingerprint matches what the user was shown. The caller then connects again.
    pub fn approve_host_key(&self, fingerprint: &str) -> Result<(), ApiError> {
        let mut v = self.view.lock().unwrap();
        let pending = match (&v.status.phase, &v.status.host_key) {
            (ConnPhase::HostKey, Some(k)) => k.fingerprint.clone(),
            _ => return Err(ApiError::new("invalid_params", "no host key is waiting for confirmation on this host")),
        };
        if pending != fingerprint.trim() {
            return Err(ApiError::new("invalid_params", "the fingerprint does not match the host key awaiting confirmation")
                .with_hint("The host presented a different key; reconnect and compare the fingerprint again."));
        }
        v.approved_key = Some(pending);
        Ok(())
    }
}

/// Bridges the link's pushes into engine state and events.
struct Sink {
    inner: Weak<Inner>,
    rt: Weak<HostRt>,
    /// [`Link::id`] of the link this sink serves, once established.
    link_id: AtomicU64,
}

impl LinkSink for Sink {
    fn snapshot(&self, rev: u64, state: HostState) {
        let (Some(inner), Some(rt)) = (self.inner.upgrade(), self.rt.upgrade()) else { return };
        inner.apply_snapshot(&rt, rev, state);
    }

    fn patch(&self, rev: u64, ops: Vec<StatePatch>) {
        let (Some(inner), Some(rt)) = (self.inner.upgrade(), self.rt.upgrade()) else { return };
        inner.apply_patch(&rt, rev, ops);
    }

    fn push(&self, msg: ServerMsg) {
        let (Some(inner), Some(rt)) = (self.inner.upgrade(), self.rt.upgrade()) else { return };
        let host_id = rt.id.clone();
        match msg {
            ServerMsg::Pulse { at, pulses } => inner.send(AppEvent::Pulse { host_id, at, pulses }),
            ServerMsg::Session { agent_id, ev, seq } => {
                let link = match self.link_id.load(Ordering::SeqCst) {
                    0 => rt.link().map_or(0, |l| l.id),
                    id => id,
                };
                sessions::on_event(&session_host(&inner, &rt), link, agent_id, ev, seq);
            }
            ServerMsg::Term { term_id, ev } => {
                if matches!(ev, TermEvent::Closed { .. }) {
                    rt.view.lock().unwrap().terms.remove(&term_id);
                }
                inner.send(AppEvent::Term { host_id, term_id, ev })
            }
            ServerMsg::Notify { notification, missed: Some(true), .. } => inner.on_missed(&rt, notification),
            ServerMsg::Notify { notification, alert, .. } => inner.on_notify(&rt, notification, alert),
            ServerMsg::NotifyAlert { id } => inner.on_notify_alert(&rt, &id),
            ServerMsg::NotifyDone { ids, .. } => inner.on_remote_read(&rt, &ids),
            ServerMsg::FwdOffered { states } => crate::forward::on_offered(&inner, &host_id, states),
            ServerMsg::Fwd { sid, ev } => {
                // Only from the link this sink serves (a stale one is closing).
                let Some(link) = rt.link() else { return };
                let served = self.link_id.load(Ordering::SeqCst);
                if served == 0 || served == link.id {
                    // Agents' connections to this app's browser; the rest is relayed.
                    if let Some(ev) = crate::browser::on_fwd(&inner, &host_id, &link, sid, ev) {
                        crate::forward::on_fwd(&inner, &host_id, &link, sid, ev);
                    }
                }
            }
            ServerMsg::BrowserDetached { agent_id, reason } => crate::browser::on_detached(&inner, &host_id, &agent_id, &reason),
            _ => {}
        }
    }

    fn latency(&self, ms: u32) {
        let (Some(inner), Some(rt)) = (self.inner.upgrade(), self.rt.upgrade()) else { return };
        inner.update_status(&rt, |s| s.latency_ms = Some(ms));
    }

    fn silent(&self, since: Option<Millis>) {
        let (Some(inner), Some(rt)) = (self.inner.upgrade(), self.rt.upgrade()) else { return };
        inner.update_status(&rt, |s| {
            if let (None, Some(at)) = (since, s.silent_since) {
                log::info!("host {}: answers again after {:.1} s of silence", rt.id, (now_ms() - at) as f64 / 1000.0);
            }
            s.silent_since = since;
        });
    }
}

enum Outcome {
    Ended(Result<String, ApiError>, Option<Instant>),
    Cmd(Option<ConnCmd>),
}

/// A process holding a WSL distro up (seam over [`WslKeepalive`] for tests).
pub(crate) trait Holding {
    fn is_running(&mut self) -> bool;
}

impl Holding for WslKeepalive {
    fn is_running(&mut self) -> bool {
        WslKeepalive::is_running(self)
    }
}

/// Keeps a WSL host's distro running from its first connect attempt until the host is no longer
/// wanted: reconnects and backoff would otherwise leave WSL without a client long enough to stop
/// the distro, and tf-hostd, herdr and every agent with it ([`WslKeepalive`]).
pub(crate) struct DistroHold<H, F> {
    start: F,
    /// The held distro (`None`: the default one) and the process holding it.
    held: Option<(Option<String>, H)>,
}

impl<H: Holding, F: FnMut(Option<&str>) -> Result<H, TransportError>> DistroHold<H, F> {
    pub fn new(start: F) -> Self {
        Self { start, held: None }
    }

    /// Before each connect attempt: holds a WSL profile's distro, starting the hold again when it
    /// ended and moving it when the distro changed; other kinds hold nothing.
    pub fn attempt(&mut self, host: &str, p: &HostProfile) {
        if p.kind != HostKind::Wsl {
            self.held = None;
            return;
        }
        if let Some((distro, h)) = &mut self.held
            && *distro == p.distro
            && h.is_running()
        {
            return;
        }
        self.held = None;
        let name = p.distro.as_deref().unwrap_or("the default distro");
        match (self.start)(p.distro.as_deref()) {
            Ok(h) => {
                log::info!("host {host}: keeping WSL {name} running between connections");
                self.held = Some((p.distro.clone(), h));
            }
            Err(e) => log::warn!("host {host}: keeping WSL {name} running failed: {e}"),
        }
    }

    /// The host is no longer wanted (disconnect, a permanent error, removal, quit): WSL may stop
    /// the distro again.
    pub fn release(&mut self) {
        self.held = None;
    }
}

/// Host task: runs until `Shutdown` (or the engine is dropped).
pub(crate) async fn run(inner: Weak<Inner>, rt: Arc<HostRt>, mut rx: mpsc::UnboundedReceiver<ConnCmd>) {
    let mut attempt: u32 = 0;
    let mut hold = DistroHold::new(WslKeepalive::start);
    // Parked in the background: wanted, but waiting for `Connect`.
    let mut paused = false;
    loop {
        if !rt.wanted.load(Ordering::SeqCst) || paused {
            if !rt.wanted.load(Ordering::SeqCst) {
                hold.release();
            }
            match rx.recv().await {
                None | Some(ConnCmd::Shutdown) => break,
                Some(ConnCmd::Connect | ConnCmd::Reconnect) => {
                    rt.wanted.store(true, Ordering::SeqCst);
                    paused = false;
                    attempt = 0;
                }
                Some(ConnCmd::Pause) => continue,
                Some(ConnCmd::Disconnect) => {
                    // Cancel on the host key card, or Disconnect while parked: `offline`.
                    if (paused || rt.status().phase == ConnPhase::HostKey)
                        && let Some(eng) = inner.upgrade()
                    {
                        rt.wanted.store(false, Ordering::SeqCst);
                        paused = false;
                        rt.view.lock().unwrap().approved_key = None;
                        eng.set_phase(&rt, ConnPhase::Offline, Some("Disconnected".into()));
                    }
                    continue;
                }
            }
        }
        let Some(eng) = inner.upgrade() else { break };
        let Some(profile) = eng.profile(&rt.id) else { break };
        hold.attempt(&rt.id, &profile);
        let online_at: Arc<Mutex<Option<Instant>>> = Arc::default();
        // The attempt runs in its own task so a panic in a lower layer becomes a retryable
        // error instead of killing this state machine.
        let mut task = {
            let (eng, rt, online_at) = (eng.clone(), rt.clone(), online_at.clone());
            tokio::spawn(async move { connect_and_serve(&eng, &rt, &profile, attempt, online_at).await })
        };
        let outcome = loop {
            tokio::select! {
                r = &mut task => {
                    let r = r.unwrap_or_else(|e| {
                        log::error!("host {}: connection task failed: {e}", rt.id);
                        Err(ApiError::new("internal", format!("connection task failed: {e}")).retryable())
                    });
                    break Outcome::Ended(r, *online_at.lock().unwrap());
                }
                c = rx.recv() => match c {
                    Some(ConnCmd::Connect) => continue,
                    other => {
                        task.abort();
                        let _ = (&mut task).await;
                        break Outcome::Cmd(other);
                    }
                },
            }
        };
        teardown(&eng, &rt).await;
        match outcome {
            Outcome::Cmd(None | Some(ConnCmd::Shutdown)) => break,
            Outcome::Cmd(Some(ConnCmd::Disconnect)) => {
                rt.wanted.store(false, Ordering::SeqCst);
                eng.set_phase(&rt, ConnPhase::Offline, Some("Disconnected".into()));
            }
            Outcome::Cmd(Some(ConnCmd::Pause)) => {
                paused = true;
                show_paused(&eng, &rt);
            }
            Outcome::Cmd(Some(_)) => attempt = 0,
            Outcome::Ended(result, online) => {
                if online.is_some_and(|t| t.elapsed() >= Duration::from_secs(60)) {
                    attempt = 0;
                }
                let error = match result {
                    Ok(reason) => ApiError::new("not_connected", reason).retryable(),
                    Err(e) => e,
                };
                if is_fatal(&error) {
                    rt.wanted.store(false, Ordering::SeqCst);
                    // An unconfirmed host key waits in `hostKey` for `hosts.trustKey`.
                    let phase = if error.code == HOST_KEY_UNCONFIRMED { ConnPhase::HostKey } else { ConnPhase::Error };
                    eng.update_status(&rt, |s| {
                        s.phase = phase;
                        s.message = Some(error.message.clone());
                        s.error = Some(error.clone());
                        s.next_retry_at = None;
                        s.auth_url = None;
                    });
                    continue;
                }
                attempt += 1;
                let delay = backoff(attempt);
                let retry_at = now_ms() + delay.as_millis() as Millis;
                log::info!("host {}: {} (retry {attempt} in {:?})", rt.id, error, delay);
                eng.update_status(&rt, |s| {
                    s.phase = ConnPhase::Reconnecting;
                    s.message = Some(error.message.clone());
                    s.error = Some(error.clone());
                    s.attempt = attempt;
                    s.next_retry_at = Some(retry_at);
                    s.auth_url = None;
                });
                drop(eng);
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    c = rx.recv() => match c {
                        None | Some(ConnCmd::Shutdown) => break,
                        Some(ConnCmd::Disconnect) => {
                            rt.wanted.store(false, Ordering::SeqCst);
                            if let Some(eng) = inner.upgrade() {
                                eng.set_phase(&rt, ConnPhase::Offline, Some("Disconnected".into()));
                            }
                        }
                        Some(ConnCmd::Pause) => {
                            paused = true;
                            if let Some(eng) = inner.upgrade() {
                                show_paused(&eng, &rt);
                            }
                        }
                        Some(ConnCmd::Connect | ConnCmd::Reconnect) => {}
                    },
                }
            }
        }
    }
    if let Some(eng) = inner.upgrade() {
        teardown(&eng, &rt).await;
    }
}

/// Closes link + transport, ends open terminals, marks state stale, flushes the caches.
async fn teardown(eng: &Arc<Inner>, rt: &Arc<HostRt>) {
    drop_link(eng, rt, "disconnected");
    let transport = rt.transport.lock().unwrap().take();
    if let Some(t) = transport {
        // Bounded: never let a wedged transport block the host task.
        let _ = tokio::time::timeout(Duration::from_secs(3), t.close()).await;
    }
    eng.refresh_badge();
    eng.flush_cache(rt).await;
    // Bounded like the transport close: a slow disk must not hold up a reconnect.
    let _ = tokio::time::timeout(Duration::from_secs(5), sessions::persist_all(session_host(eng, rt))).await;
}

/// Closes the link to tf-hostd (the transport stays), ends open terminals, marks state stale.
fn drop_link(eng: &Inner, rt: &HostRt, reason: &str) {
    let link = rt.link.lock().unwrap().take();
    if let Some(link) = link {
        link.bye();
        link.close(reason);
    }
    rt.sessions.link_down();
    rt.online.send_replace(false);
    let terms: Vec<String> = {
        let mut v = rt.view.lock().unwrap();
        v.live = false;
        v.terms.drain().collect()
    };
    for term_id in terms {
        eng.send(AppEvent::Term {
            host_id: rt.id.clone(),
            term_id,
            ev: TermEvent::Closed { reason: "connection lost".into() },
        });
    }
}

fn transport_err(e: tf_transport::TransportError) -> ApiError {
    e.into()
}

/// How long a host whose older tf-hostd could serve is given to take the new one first: a quick connection is
/// done by then and connects once instead of twice.
const SOON: Duration = Duration::from_secs(5);
/// How long after the host's first word it is clear whether it will be ([`SOON`]).
const SOON_KNOWN: Duration = Duration::from_millis(1500);
/// How long the switch to the new tf-hostd waits for a moment without requests: longer than the longest may take
/// (`link::WORKTREE_TIMEOUT`). The older one's end is theirs too: a commit whose hooks run, a worktree on its way.
const SETTLES: Duration = Duration::from_secs(15 * 60);
/// Pauses before a failed update is tried again while the older tf-hostd serves (the last one repeats).
const RETRY_UPDATE: [Duration; 3] = [Duration::from_secs(30), Duration::from_secs(120), Duration::from_secs(600)];

/// Shows how far this app's tf-hostd is.
fn show_sent(eng: &Weak<Inner>, rt: &Weak<HostRt>) -> impl Fn(Sent) + Send + Sync + 'static {
    let (eng, rt) = (eng.clone(), rt.clone());
    move |s| {
        let (Some(eng), Some(rt)) = (eng.upgrade(), rt.upgrade()) else { return };
        let left_ms = s.left.map(|d| d.as_millis().min(Millis::MAX as u128) as Millis);
        eng.update_status(&rt, |st| {
            st.hostd_update = Some(HostdUpdate { version: HOSTD_VERSION.into(), sent: s.bytes, total: s.total, left_ms, error: None });
        });
    }
}

/// This app's tf-hostd on its way to a host that an older one serves meanwhile. Ends with its owner, the connection:
/// the host keeps what arrived, and the next one goes on from there.
struct Update {
    task: JoinHandle<()>,
    sent: watch::Receiver<Option<Sent>>,
}

impl Drop for Update {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Update {
    fn start(eng: &Arc<Inner>, rt: &Arc<HostRt>, t: Arc<dyn Transport>, kind: HostKind, relay_port: u16, mut plan: Plan) -> Self {
        let (tx, sent) = watch::channel(None);
        let (weng, wrt) = (Arc::downgrade(eng), Arc::downgrade(rt));
        let artifacts = eng.artifacts().clone();
        let task = tokio::spawn(async move {
            let show = show_sent(&weng, &wrt);
            let progress = move |s| {
                show(s);
                tx.send_replace(Some(s));
            };
            let mut pauses = RETRY_UPDATE.into_iter();
            let mut pause = RETRY_UPDATE[0];
            loop {
                let Err(e) = plan.carry_out(&*t, &progress).await else { return };
                if let Ok(p) = deploy::plan(&*t, kind, relay_port, &artifacts).await {
                    let missed = std::mem::replace(&mut plan, p);
                    // Another device brought it meanwhile, or the attempt of an earlier connection got there after all.
                    if missed.brings_hostd() && !plan.brings_hostd() {
                        continue;
                    }
                }
                let (Some(eng), Some(rt)) = (weng.upgrade(), wrt.upgrade()) else { return };
                log::warn!("host {}: {} serves on, bringing tf-hostd {HOSTD_VERSION} failed: {e}", rt.id, plan.installed);
                let gone = is_fatal(&e);
                eng.update_status(&rt, |s| {
                    let u = s.hostd_update.get_or_insert(HostdUpdate { version: HOSTD_VERSION.into(), sent: 0, total: 0, left_ms: None, error: None });
                    u.left_ms = None;
                    u.error = Some(e);
                });
                drop((eng, rt));
                if gone {
                    // It fails the same way every time; the next connection looks again.
                    std::future::pending::<()>().await;
                }
                pause = pauses.next().unwrap_or(pause);
                tokio::time::sleep(pause).await;
                // Another device may have brought one meanwhile.
                match deploy::plan(&*t, kind, relay_port, &artifacts).await {
                    Ok(p) => plan = p,
                    Err(e) => log::warn!("looking at the host again failed: {e}"),
                }
            }
        });
        Update { task, sent }
    }

    /// Waits for it on a quick connection; whether it is there.
    async fn soon(&mut self) -> bool {
        let started = Instant::now();
        let mut heard = None;
        loop {
            if tokio::time::timeout(Duration::from_millis(250), &mut self.task).await.is_ok() {
                return true;
            }
            let sent = *self.sent.borrow();
            if sent.is_some() {
                heard.get_or_insert_with(Instant::now);
            }
            let known = heard.is_some_and(|h| h.elapsed() >= SOON_KNOWN) || started.elapsed() > SOON;
            if known && sent.and_then(|s| s.left).is_none_or(|l| started.elapsed() + l > SOON) {
                return false;
            }
        }
    }

    /// Resolves once it is there (once: `None`, or asked again, never).
    async fn arrived(update: Option<&mut Update>) {
        match update {
            Some(u) if !u.task.is_finished() => {
                if (&mut u.task).await.is_err() {
                    std::future::pending().await
                }
            }
            Some(_) => {}
            None => std::future::pending().await,
        }
    }
}

/// Why the app is done with a link to tf-hostd.
enum Served {
    /// The connection or tf-hostd ended (the reason).
    Ended(String),
    /// This app's own tf-hostd is there and takes over.
    Updated,
}

async fn connect_and_serve(
    eng: &Arc<Inner>,
    rt: &Arc<HostRt>,
    profile: &HostProfile,
    attempt: u32,
    online_at: Arc<Mutex<Option<Instant>>>,
) -> Result<String, ApiError> {
    if profile.kind == HostKind::Demo {
        return Err(ApiError::new("unsupported", "demo hosts are simulated by the frontend"));
    }
    let via_tailnet = eng.tailnet.routes(profile);
    eng.update_status(rt, |s| {
        s.phase = ConnPhase::Connecting;
        s.message = Some(if attempt > 0 { format!("Reconnecting (retry {attempt})…") } else { "Connecting…".into() });
        s.attempt = attempt;
        s.next_retry_at = None;
        s.auth_url = None;
        s.host_key = None;
        s.app_tailnet = via_tailnet.then_some(true);
        s.paused = None;
    });

    // Transport events → status.
    let (ev_tx, mut ev_rx) = mpsc::channel::<TransportEvent>(32);
    let lost: Arc<Lost> = Arc::default();
    {
        let inner = Arc::downgrade(eng);
        let rtw = Arc::downgrade(rt);
        let lost = lost.clone();
        tokio::spawn(async move {
            while let Some(ev) = ev_rx.recv().await {
                let (Some(eng), Some(rt)) = (inner.upgrade(), rtw.upgrade()) else { break };
                match ev {
                    TransportEvent::Phase(phase, msg) => eng.update_status(&rt, |s| {
                        if matches!(s.phase, ConnPhase::Connecting | ConnPhase::Authenticating | ConnPhase::AuthRequired) {
                            s.phase = phase;
                            if msg.is_some() {
                                s.message = msg;
                            }
                            if phase != ConnPhase::AuthRequired {
                                s.auth_url = None;
                            }
                        }
                    }),
                    TransportEvent::AuthUrl(url) => eng.update_status(&rt, |s| {
                        s.phase = ConnPhase::AuthRequired;
                        s.message = Some("Tailscale needs you to re-authenticate".into());
                        s.auth_url = Some(url);
                    }),
                    TransportEvent::Latency(ms) => eng.update_status(&rt, |s| s.latency_ms = Some(ms)),
                    TransportEvent::Closed(Some(reason)) => {
                        *lost.1.lock().unwrap() = Some(reason);
                        lost.0.notify_one();
                    }
                    TransportEvent::Closed(None) => {}
                }
            }
        });
    }

    let mut opts = ConnectOptions::new(eng.data_dir().join("known_hosts"));
    opts.secrets = eng.ssh_secrets(profile).await?;
    opts.host_key_policy = host_key_policy(rt.view.lock().unwrap().approved_key.take());
    if via_tailnet {
        // Tailscale in TeleFlock: no OS DNS or sockets; the node resolves and dials.
        opts.tailnet = Some(crate::tailnet::ready(eng, |w| crate::tailnet::show_wait(eng, rt, w)).await?);
        // Back from waiting for the node (its sign-in page included).
        eng.update_status(rt, |s| {
            s.phase = ConnPhase::Connecting;
            s.auth_url = None;
        });
    }
    let transport = tf_transport::connect(profile, &opts, ev_tx).await.map_err(|e| {
        if let TransportError::HostKeyUnconfirmed { address, algorithm, fingerprint, .. } = &e {
            // `run` moves to `hostKey`; the card shows this until `hosts.trustKey`.
            let info = HostKeyInfo { address: address.clone(), algorithm: algorithm.clone(), fingerprint: fingerprint.clone() };
            eng.update_status(rt, |s| s.host_key = Some(info));
        }
        transport_err(e)
    })?;
    *rt.transport.lock().unwrap() = Some(transport.clone());

    eng.set_phase(rt, ConnPhase::Deploying, Some("Checking host…".into()));
    let relay_port = profile.relay_port.unwrap_or(tf_proto::DEFAULT_RELAY_PORT);
    let plan = deploy::plan(&*transport, profile.kind, relay_port, eng.artifacts()).await?;
    let (hostd, newer) = (plan.hostd.clone(), plan.newer);
    if newer {
        log::info!("host {}: {} is newer than this app's tf-hostd; using it", rt.id, plan.installed);
    }
    if plan.brings_hostd() {
        eng.update_status(rt, |s| s.message = Some(uploading()));
    }
    let mut update = None;
    if plan.stand_in() {
        let installed = plan.installed.clone();
        let mut u = Update::start(eng, rt, transport.clone(), profile.kind, relay_port, plan);
        if !u.soon().await {
            log::info!("host {}: {installed} serves until tf-hostd {HOSTD_VERSION} is there", rt.id);
            update = Some(u);
        }
    } else {
        plan.carry_out(&*transport, &show_sent(&Arc::downgrade(eng), &Arc::downgrade(rt))).await?;
    }

    loop {
        // A daemon of another build goes on after an upload, also one whose connection ended before this.
        let replace = !newer && update.is_none();
        let served = serve(eng, rt, profile, &*transport, &hostd, replace, update.as_mut(), &online_at, &lost).await;
        match (served, &mut update) {
            (Ok(Served::Ended(reason)), _) => return Ok(reason),
            (Ok(Served::Updated), _) => log::info!("host {}: tf-hostd {HOSTD_VERSION} is there and takes over", rt.id),
            // The older tf-hostd doesn't get along with this app after all.
            (Err(e), u @ Some(_)) if !transport_lost(&lost) => {
                log::warn!("host {}: waiting for tf-hostd {HOSTD_VERSION}, the installed one fails: {e}", rt.id);
                // In front from here, from where it is: its errors are the connection's again.
                *u = None;
                eng.set_phase(rt, ConnPhase::Deploying, Some(uploading()));
                let plan = deploy::plan(&*transport, profile.kind, relay_port, eng.artifacts()).await?;
                plan.carry_out(&*transport, &show_sent(&Arc::downgrade(eng), &Arc::downgrade(rt))).await?;
            }
            (Err(e), _) => return Err(e),
        }
        update = None;
        drop_link(eng, rt, "tf-hostd is updated");
    }
}

fn uploading() -> String {
    format!("Uploading tf-hostd {HOSTD_VERSION}…")
}

/// Set (with the reason) and notified when the transport reports that it was lost.
type Lost = (Notify, Mutex<Option<String>>);

fn transport_lost(lost: &Lost) -> bool {
    lost.1.lock().unwrap().is_some()
}

/// Attaches to tf-hostd at `hostd` and serves the app until the link ends, or until this app's own tf-hostd (`update`)
/// is there to take over.
#[allow(clippy::too_many_arguments)]
async fn serve(
    eng: &Arc<Inner>,
    rt: &Arc<HostRt>,
    profile: &HostProfile,
    transport: &dyn Transport,
    hostd: &str,
    replace: bool,
    mut update: Option<&mut Update>,
    online_at: &Mutex<Option<Instant>>,
    lost: &Lost,
) -> Result<Served, ApiError> {
    eng.set_phase(rt, ConnPhase::Starting, Some("Starting tf-hostd…".into()));
    if update.is_none() {
        eng.update_status(rt, |s| s.hostd_update = None);
    }
    let mut argv = vec![hostd.to_string(), "attach".into(), "--session".into(), profile.herdr_session.clone()];
    if let Some(p) = profile.relay_port {
        argv.extend(["--relay-port".into(), p.to_string()]);
    }
    if replace {
        argv.push("--replace".into());
    }
    let mut child = transport.spawn(&Cmd::new(argv)).await.map_err(transport_err)?;
    let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        return Err(ApiError::new("internal", "tf-hostd attach has no stdio"));
    };
    let hello = ClientMsg::Hello {
        protocol: PROTOCOL_VERSION,
        client: ClientInfo {
            app: eng.cfg.client_app.clone(),
            version: eng.cfg.version.clone(),
            platform: eng.cfg.platform_name.clone(),
            device: eng.device_name(),
            features: Some(crate::link::hello_features(eng.browser.available())),
        },
        herdr_session: profile.herdr_session.clone(),
    };
    let sink = Arc::new(Sink { inner: Arc::downgrade(eng), rt: Arc::downgrade(rt), link_id: AtomicU64::new(0) });
    let link = tokio::select! {
        link = Link::establish(stdin, stdout, child.stderr.take(), hello, sink.clone()) => link?,
        () = Update::arrived(update.as_deref_mut()) => return Ok(Served::Updated),
    };
    sink.link_id.store(link.id, Ordering::SeqCst);
    *rt.link.lock().unwrap() = Some(link.clone());
    *online_at.lock().unwrap() = Some(Instant::now());
    let hostd_version = link.hostd_version.clone();
    log::info!("host {}: online (tf-hostd {}, client {}, {:?})", rt.id, hostd_version, link.client_id, link.features);
    eng.update_status(rt, |s| {
        s.phase = ConnPhase::Online;
        s.message = None;
        s.error = None;
        s.attempt = 0;
        s.next_retry_at = None;
        s.auth_url = None;
        s.last_online_at = Some(now_ms());
        s.hostd_version = Some(hostd_version);
    });
    rt.online.send_replace(true);
    // A host ≥ 0.7.0 routes notifications to the device in use: tell it what this one is doing.
    eng.presence_link_up(rt, &link);
    tokio::spawn(sessions::reopen(session_host(eng, rt), link.clone()));
    // Forwarding: offers to this host as a from-host, and its rules' status.
    crate::forward::link_up(eng, &rt.id, &link);
    // The TeleFlock Browser: requests on its board, attachments made again.
    crate::browser::link_up(eng, &rt.id, &link);

    let served = tokio::select! {
        r = link.closed() => Served::Ended(r),
        st = child.wait() => match st {
            Ok(st) => {
                let tail = link.stderr_tail();
                Served::Ended(format!("tf-hostd attach exited (code {:?}){}", st.code, if tail.is_empty() { String::new() } else { format!(": {tail}") }))
            }
            Err(e) => Served::Ended(ApiError::from(e).message),
        },
        _ = lost.0.notified() => Served::Ended(lost.1.lock().unwrap().clone().unwrap_or_else(|| "connection lost".into())),
        () = async {
            Update::arrived(update).await;
            // Between two things the user does, if there is a moment.
            link.settled(Duration::from_secs(1), SETTLES).await;
        } => Served::Updated,
    };
    if let Served::Ended(reason) = &served {
        link.close(reason);
    }
    // Dropping the child kills `attach` if it is still running.
    drop(child);
    Ok(served)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_schedule() {
        for (attempt, base) in [(1u32, 1u64), (2, 2), (3, 4), (4, 8), (5, 16), (6, 30), (7, 30), (20, 30)] {
            let d = backoff(attempt).as_millis() as u64;
            assert!(d >= base * 1000 && d <= base * 1200, "attempt {attempt}: {d}ms");
        }
    }

    #[test]
    fn fatality() {
        assert!(is_fatal(&ApiError::new("unsupported", "x")));
        assert!(!is_fatal(&ApiError::new("unsupported", "x").retryable()));
        assert!(!is_fatal(&ApiError::new("timeout", "x")));
        assert!(is_fatal(&ApiError::new("transport.hostKeyMismatch", "x")));
        assert!(!is_fatal(&ApiError::new("transport.timeout", "x").retryable()));
    }

    /// The status says since when a host is silent: one event when that starts, one when the host is
    /// heard again or the connection ends.
    #[tokio::test]
    async fn silence_shows_in_the_status_until_it_ends() {
        struct Nowhere;
        impl crate::Platform for Nowhere {
            fn notify(&self, _: Option<&HostProfile>, _: &Notification, _: crate::NotifyStyle) {}
            fn open_external(&self, _: &str) -> Result<(), ApiError> {
                Ok(())
            }
            fn set_badge(&self, _: crate::BadgeState) {}
            fn device_name(&self) -> String {
                "test".into()
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let cfg = crate::EngineConfig {
            data_dir: dir.path().to_path_buf(),
            platform_name: "linux".into(),
            client_app: "teleflock-test".into(),
            version: "0.0.0".into(),
            hostd_bins_override: None,
        };
        let (engine, _rx) = crate::Engine::start(cfg, Arc::new(Nowhere)).await;
        let (inner, mut rx) = (engine.inner(), engine.subscribe());
        let (rt, _cmd) = HostRt::new("lab".into(), None);
        let sink = Sink { inner: Arc::downgrade(inner), rt: Arc::downgrade(&rt), link_id: AtomicU64::new(0) };
        let mut told = || {
            let events = std::iter::from_fn(|| rx.try_recv().ok());
            events.filter_map(|e| if let AppEvent::HostStatus { status, .. } = e { Some((status.phase, status.silent_since)) } else { None }).collect::<Vec<_>>()
        };
        inner.set_phase(&rt, ConnPhase::Online, None);
        sink.silent(Some(7));
        assert_eq!(told(), [(ConnPhase::Online, None), (ConnPhase::Online, Some(7))]);
        sink.silent(None);
        assert_eq!(told(), [(ConnPhase::Online, None)]);
        sink.silent(Some(9));
        inner.set_phase(&rt, ConnPhase::Reconnecting, None);
        assert_eq!(told(), [(ConnPhase::Online, Some(9)), (ConnPhase::Reconnecting, None)]);
    }

    /// A WSL host's distro is held by one process across every attempt, held again when that
    /// process ended, moved with a distro change, and let go for other kinds, on release (not
    /// wanted any more) and with the host task.
    #[test]
    fn distro_hold_lifecycle() {
        // Fake keepalive `i`: running while `live[i]`; dropping it kills it.
        struct Fake(usize, Arc<Mutex<Vec<bool>>>);
        impl Holding for Fake {
            fn is_running(&mut self) -> bool {
                self.1.lock().unwrap()[self.0]
            }
        }
        impl Drop for Fake {
            fn drop(&mut self) {
                self.1.lock().unwrap()[self.0] = false;
            }
        }
        let live: Arc<Mutex<Vec<bool>>> = Arc::default();
        let started: Arc<Mutex<Vec<Option<String>>>> = Arc::default();
        let fail = Arc::new(AtomicBool::new(false));
        let mut hold = {
            let (live, started, fail) = (live.clone(), started.clone(), fail.clone());
            DistroHold::new(move |distro: Option<&str>| {
                if fail.load(Ordering::SeqCst) {
                    return Err(TransportError::Wsl("wsl.exe could not be started".into()));
                }
                started.lock().unwrap().push(distro.map(String::from));
                let mut l = live.lock().unwrap();
                l.push(true);
                Ok(Fake(l.len() - 1, live.clone()))
            })
        };
        let wsl = |distro: &str| HostProfile {
            id: "h".into(),
            name: "h".into(),
            kind: HostKind::Wsl,
            address: None,
            user: None,
            port: None,
            auth: None,
            key_path: None,
            distro: Some(distro.into()),
            herdr_session: "default".into(),
            color: None,
            auto_connect: false,
            relay_port: None,
            group: None,
            preference: None,
        };
        let live_now = || live.lock().unwrap().clone();

        // Attempts and backoff: one process.
        for _ in 0..3 {
            hold.attempt("h", &wsl("Ubuntu"));
        }
        assert_eq!(*started.lock().unwrap(), [Some("Ubuntu".to_string())]);
        assert_eq!(live_now(), [true]);
        // It ended (`wsl --terminate`): the next attempt holds the distro again.
        live.lock().unwrap()[0] = false;
        hold.attempt("h", &wsl("Ubuntu"));
        assert_eq!(live_now(), [false, true]);
        // Another distro: the old hold goes.
        hold.attempt("h", &wsl("Debian"));
        assert_eq!(live_now(), [false, false, true]);
        assert_eq!(started.lock().unwrap()[2].as_deref(), Some("Debian"));
        // Not WSL any more.
        hold.attempt("h", &HostProfile { kind: HostKind::Local, distro: None, ..wsl("Debian") });
        assert_eq!(live_now(), [false, false, false]);
        // Disconnect, a permanent error, removal.
        hold.attempt("h", &wsl("Ubuntu"));
        hold.release();
        assert_eq!(live_now(), [false, false, false, false]);
        // A failed start holds nothing; the next attempt tries again, and the task's end lets go.
        fail.store(true, Ordering::SeqCst);
        hold.attempt("h", &wsl("Ubuntu"));
        fail.store(false, Ordering::SeqCst);
        hold.attempt("h", &wsl("Ubuntu"));
        assert_eq!(live_now(), [false, false, false, false, true]);
        drop(hold);
        assert_eq!(live_now(), [false; 5]);
    }
}
