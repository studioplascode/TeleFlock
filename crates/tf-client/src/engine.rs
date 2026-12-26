//! The app core: profiles, settings, per-host connections, app methods, forwarding of host
//! methods, notification policy, badge, and on Android when connections run (`lifecycle.rs`,
//! Keep me posted) and Tailscale in TeleFlock (`tailnet.rs`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tf_proto::{
    Answer, ApiError, AppCapabilities, AppEvent, AppInfo, AppMethod, ConnPhase, ConnStatus, Delivery, DeviceKind, Empty,
    HostKind, HostMethod, HostPreference, HostPreferenceValue, HostProfile, HostSaveParams, HostSecrets, HostState, HostStatusEntry, HostsListResult,
    NeedsKind, NeedsYou, Notification, NotifyKind, Presence, PresenceState, Settings, SshAuth, StatePatch, TunnelListResult, UiPresence,
    WslDistrosResult,
};
use tf_transport::TransportError;
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

use crate::conn::{self, ConnCmd, HostRt, HostView, Tracked};
use crate::deploy::{Artifacts, HOSTD_VERSION};
use crate::forward::{self, Forwards};
use crate::lifecycle::{Change, Hold, Lifecycle};
use crate::link::{Link, host_request_timeout, timeout_for};
use crate::platform::{BadgeState, NotifyStyle, Platform, SystemPresence};
use crate::presence;
use crate::recording::{self, Recordings};
use crate::secrets::{self, SecretStore};
use crate::settings::{alert_kinds, default_settings, in_quiet_hours, is_muted, local_minutes_now, quiet_phone, validate};
use crate::session_cache::SessionCache;
use crate::sessions::{self, AgentHint, SessionHost, Sessions};
use crate::state::{CacheRecord, apply_patches, counts};
use crate::tailnet::{self, Tailnet};
use crate::tunnel::Tunnels;
use crate::util::{invalid, now_ms, rand_id, read_json, to_value, write_atomic, write_json};

/// Engine configuration supplied by the embedder.
#[derive(Debug, Clone)]
pub struct EngineConfig {
    /// `hosts.json`, `settings.json`, `secrets.json`, `known_hosts`, `cache/<hostId>.json`,
    /// `sessions/<hostId>/<sessionId>.json.zst` (the session cache).
    pub data_dir: PathBuf,
    /// `windows` | `android` | `linux` | `macos` | `web`.
    pub platform_name: String,
    /// `teleflock-desktop` | `teleflock-android` | `teleflock-devserver`.
    pub client_app: String,
    /// App version (sent to tf-hostd in `hello`).
    pub version: String,
    /// Dev: a tf-hostd binary used for every host, or a dist dir `<triple>/tf-hostd[.exe]`.
    pub hostd_bins_override: Option<PathBuf>,
}

const EVENT_CAPACITY: usize = 8192;
/// Cached host states are written at most this often, and whenever a host disconnects (shutdown
/// included). Health samples alone never make the cache dirty.
const CACHE_FLUSH_EVERY: Duration = Duration::from_secs(60);
/// Changed session mirrors are written to the session cache on this tick (big ones less often,
/// see `sessions::persist_due`), and whenever they close, at a disconnect and at shutdown.
const SESSION_CACHE_EVERY: Duration = Duration::from_secs(15);
/// Coming back leaves a link alone that the host spoke on this recently: the ping loop watches it
/// anyway, and a live link hears a pong every `PING_EVERY` (15 s).
const FRESH: Duration = Duration::from_secs(20);
/// What was read here is told to a host again when it connects, this long: it sends nothing older
/// to an app that comes back.
const READ_KEPT: tf_proto::Millis = 24 * 3_600_000;
/// Questions reach a device together: all that waited until it was back, several that went unseen for
/// as long. One rings, and those that come within this long of it don't.
const ONE_RING: tf_proto::Millis = 10_000;
/// A quiet link gets this long to answer: a busy WSL VM is slow, not gone, and so is a phone on
/// poor reception or one just handed from Wi-Fi to cellular, where TCP takes seconds to get a lost
/// packet through. Closing such a link costs a whole new sign-in over the same bad connection.
const CHECK: Duration = Duration::from_secs(15);
/// tf-hostd drops a client it heard nothing from for this long (`tf-hostd`'s `SILENCE`)…
const HOST_GIVES_UP: Duration = Duration::from_secs(45);
/// …so a phone's link quiet for longer is almost surely gone: a short check, then connect again.
const GONE_CHECK: Duration = Duration::from_secs(5);

/// What made the embedder call [`Engine::resume`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resume {
    /// The desktop window got focus (often: every alt-tab).
    Focus,
    /// The app came back to the foreground (Android activity resume).
    Foreground,
    /// The network changed (Android).
    Network,
}

/// How long `why` gives a live link the host last spoke on `silent` ago to answer a ping
/// (`None`: no check).
fn resume_check(why: Resume, silent: Duration) -> Option<Duration> {
    match why {
        Resume::Foreground | Resume::Network if silent >= HOST_GIVES_UP => Some(GONE_CHECK),
        Resume::Focus | Resume::Foreground if silent < FRESH => None,
        _ => Some(CHECK),
    }
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct HostsFile {
    profiles: Vec<HostProfile>,
}

pub(crate) struct Inner {
    pub cfg: EngineConfig,
    platform: Arc<dyn Platform>,
    tx: broadcast::Sender<AppEvent>,
    /// Serializes stateful event emission with `subscribe_with_replay`.
    pub emit_lock: Mutex<()>,
    artifacts: Artifacts,
    profiles: Mutex<Vec<HostProfile>>,
    settings: Mutex<Settings>,
    hosts: Mutex<HashMap<String, Arc<HostRt>>>,
    tasks: Mutex<HashMap<String, JoinHandle<()>>>,
    pub tunnels: Tunnels,
    badge: Mutex<Option<BadgeState>>,
    /// When connections run: the app on screen, the grace, Keep me posted, holds (Android).
    lifecycle: Mutex<Lifecycle>,
    /// Wakes the lifecycle driver after an input (its next check may have moved) and when the
    /// engine goes.
    lifecycle_input: Arc<tokio::sync::Notify>,
    /// Tailscale in TeleFlock: the app's own Tailscale node (Android).
    pub(crate) tailnet: Tailnet,
    /// Serializes `hosts.json` / `settings.json` writes.
    io: tokio::sync::Mutex<()>,
    /// Password / key sign-in secrets (`secrets.json`), never part of the profiles.
    secrets: SecretStore,
    /// Bumped by [`Engine::page_closed`]; terminal opens that complete under an older epoch are
    /// released (a session open sees the close through its mirror, [`sessions::OpenTicket`]).
    page_epoch: std::sync::atomic::AtomicU64,
    /// For work started from sync entry points the embedder may call off the runtime
    /// (`resume`, `page_closed` from Tauri window/page callbacks).
    runtime: tokio::runtime::Handle,
    /// What the session mirrors persist (`data_dir/sessions`).
    session_cache: SessionCache,
    /// What the UI last reported (`app.presence`) and the presence last sent to hosts.
    presence: Mutex<PresenceInputs>,
    /// One presence refresh at a time, in the order read ([`presence::Refresh`]).
    presence_turns: presence::Refresh,
    /// When a question last rang here ([`Inner::rings`]).
    rang_at: Mutex<tf_proto::Millis>,
    /// Host-to-host forwarding: saved rules, offers, relayed streams (`forward.rs`).
    pub forwards: Forwards,
    /// Session recordings of this device (`recording/`).
    pub recordings: Arc<Recordings>,
    /// The TeleFlock Browser of this device (`browser/`).
    pub browser: crate::browser::Browser,
    /// On-device dictation: speech models and recognition sessions (`dictation/`).
    pub dictation: crate::dictation::Dictation,
    /// This device's power source (`power.rs`).
    pub power: Arc<crate::power::PowerHub>,
}

/// Inputs and output of this device's presence ([`presence`]).
#[derive(Default)]
struct PresenceInputs {
    ui: Option<UiPresence>,
    sent: Option<Presence>,
    /// The screen was locked when the system was last asked.
    locked: Option<bool>,
}

/// [`SessionHost`] of one host for the session mirrors.
struct EngineHost {
    inner: Arc<Inner>,
    rt: Arc<HostRt>,
}

impl SessionHost for EngineHost {
    fn host_id(&self) -> &str {
        &self.rt.id
    }

    fn sessions(&self) -> &Sessions {
        &self.rt.sessions
    }

    fn cache(&self) -> &SessionCache {
        &self.inner.session_cache
    }

    fn link(&self) -> Option<Arc<crate::link::Link>> {
        self.rt.link()
    }

    fn emit(&self, agent_id: &str, ev: tf_proto::SessionEvent) {
        self.inner.send(AppEvent::Session { host_id: self.rt.id.clone(), agent_id: agent_id.to_owned(), ev });
    }

    fn agent(&self, agent_id: &str) -> AgentHint {
        let v = self.rt.view.lock().unwrap();
        let agent = v.state.as_ref().and_then(|(_, s)| s.agents.iter().find(|a| a.id == agent_id));
        let omp = agent.and_then(|a| a.omp.as_ref());
        AgentHint {
            session_id: omp.and_then(|o| o.session_id.clone()),
            live: v.live && omp.is_some_and(|o| o.link == tf_proto::LinkState::Live),
            finished: v.live && agent.is_some_and(turn_ended),
            last_row: agent.filter(|_| v.live).and_then(|a| a.live.last_row.clone()),
        }
    }
}

/// Host state says `a`'s turn ended ([`AgentHint::finished`]): herdr no longer sees it working (its
/// card is in review or done, nothing waits on the user), and hostd's own copy of its session has
/// nothing at work (no tool call open, nothing streaming). The second half keeps a card that sits
/// in review while omp works (herdr without omp's integration never sees it working) from counting.
fn turn_ended(a: &tf_proto::Agent) -> bool {
    matches!(a.column, tf_proto::Column::Review | tf_proto::Column::Done) && a.live.tool.is_none() && !a.live.streaming && !a.live.thinking
}

/// The session mirrors' view of `rt`.
pub(crate) fn session_host(inner: &Arc<Inner>, rt: &Arc<HostRt>) -> Arc<dyn SessionHost> {
    Arc::new(EngineHost { inner: inner.clone(), rt: rt.clone() })
}

/// Handle to the app core. Cheap to clone.
#[derive(Clone)]
pub struct Engine {
    inner: Arc<Inner>,
}

fn not_found_host(id: &str) -> ApiError {
    ApiError::new("not_found", format!("unknown host `{id}`"))
}

fn safe_file_name(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

fn valid_ident(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

impl Inner {
    pub fn send(&self, ev: AppEvent) {
        let _ = self.tx.send(ev);
    }

    pub fn data_dir(&self) -> &Path {
        &self.cfg.data_dir
    }

    pub fn artifacts(&self) -> &Artifacts {
        &self.artifacts
    }

    pub fn profile(&self, id: &str) -> Option<HostProfile> {
        self.profiles.lock().unwrap().iter().find(|p| p.id == id).cloned()
    }

    pub(crate) fn host(&self, id: &str) -> Option<Arc<HostRt>> {
        self.hosts.lock().unwrap().get(id).cloned()
    }

    pub(crate) fn profiles(&self) -> Vec<HostProfile> {
        self.profiles.lock().unwrap().clone()
    }

    pub fn settings(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }

    pub fn device_name(&self) -> String {
        let s = self.settings.lock().unwrap().device_name.clone();
        if s.trim().is_empty() { self.platform.device_name() } else { s }
    }

    /// Mutates a host's status and emits `HostStatus` when it changed.
    pub fn update_status(&self, rt: &HostRt, f: impl FnOnce(&mut ConnStatus)) {
        let _g = self.emit_lock.lock().unwrap();
        let mut v = rt.view.lock().unwrap();
        let before = v.status.clone();
        f(&mut v.status);
        if v.status.phase != before.phase {
            v.status.since = now_ms();
        }
        if v.status.phase != ConnPhase::Online {
            // Only a connection that stands can be silent; the phase that ends it tells the rest.
            v.status.silent_since = None;
        }
        if !matches!(v.status.phase, ConnPhase::Deploying | ConnPhase::Starting | ConnPhase::Online) {
            v.status.hostd_update = None;
        }
        if v.status != before {
            self.send(AppEvent::HostStatus { host_id: rt.id.clone(), status: v.status.clone() });
        }
    }

    pub fn set_phase(&self, rt: &HostRt, phase: ConnPhase, message: Option<String>) {
        self.update_status(rt, |s| {
            s.phase = phase;
            s.message = message;
            s.paused = None;
            if !matches!(phase, ConnPhase::Reconnecting | ConnPhase::Error) {
                s.error = None;
                s.next_retry_at = None;
            }
            if phase != ConnPhase::AuthRequired {
                s.auth_url = None;
            }
            if phase != ConnPhase::HostKey {
                s.host_key = None;
            }
        });
    }

    /// Recomputes the needs/running totals over live hosts and informs the platform.
    pub fn refresh_badge(&self) {
        // Held to the end: two links' counts reach the platform in the order they were taken.
        let mut last = self.badge.lock().unwrap();
        let hosts: Vec<Arc<HostRt>> = self.hosts.lock().unwrap().values().cloned().collect();
        let mut b = BadgeState::default();
        for rt in hosts {
            let v = rt.view.lock().unwrap();
            if let (true, Some((_, s))) = (v.live, v.state.as_ref()) {
                let (n, r) = counts(s);
                b.needs += n;
                b.running += r;
            }
        }
        if *last != Some(b) {
            *last = Some(b);
            self.platform.set_badge(b);
        }
    }

    /// Feeds the lifecycle an input and acts on what it decides: parking closes every link and
    /// stops Tailscale in TeleFlock (hosts stay wanted), resuming connects them again.
    pub(crate) fn life(self: &Arc<Self>, input: impl FnOnce(&mut Lifecycle, tokio::time::Instant) -> Change) {
        let change = input(&mut self.lifecycle.lock().unwrap(), tokio::time::Instant::now());
        self.lifecycle_input.notify_one();
        self.apply(change);
    }

    /// Connections are parked (Android, in the background).
    pub(crate) fn parked(&self) -> bool {
        self.lifecycle.lock().unwrap().parked()
    }

    fn apply(self: &Arc<Self>, change: Change) {
        let hosts: Vec<Arc<HostRt>> = self.hosts.lock().unwrap().values().cloned().collect();
        match change {
            Change::None => {}
            Change::Park => {
                log::info!("in the background: closing host connections");
                for rt in hosts {
                    let _ = rt.cmd.send(ConnCmd::Pause);
                }
                let inner = self.clone();
                self.runtime.spawn(async move { tailnet::park(&inner).await });
            }
            Change::Resume => {
                log::info!("back: connecting hosts");
                let inner = self.clone();
                self.runtime.spawn(async move { tailnet::resume(&inner).await });
                for rt in hosts.into_iter().filter(|rt| rt.wanted.load(Ordering::SeqCst)) {
                    let _ = rt.cmd.send(ConnCmd::Connect);
                }
            }
        }
    }

    /// Keep me posted changed (`settings.set`, the tile, the notification's Stop): the shell holds
    /// or drops its background service, and connections stay or follow the app.
    fn keep_posted_changed(self: &Arc<Self>, on: bool) {
        if self.lifecycle.lock().unwrap().keep_posted() == on {
            return;
        }
        log::info!("Keep me posted {}", if on { "on" } else { "off" });
        self.platform.set_keep_posted(on);
        self.life(|l, now| l.set_keep_posted(on, now));
    }

    /// Saves and publishes settings (`settings.set`, [`Engine::set_keep_posted`]).
    async fn store_settings(self: &Arc<Self>, s: Settings) -> Result<(), ApiError> {
        {
            let _io = self.io.lock().await;
            write_json(&self.cfg.data_dir.join("settings.json"), &s).await?;
        }
        {
            let _g = self.emit_lock.lock().unwrap();
            *self.settings.lock().unwrap() = s.clone();
            self.send(AppEvent::Settings { settings: s.clone() });
        }
        self.keep_posted_changed(s.keep_posted);
        self.request_presence_refresh();
        Ok(())
    }

    fn cache_path(&self, host_id: &str) -> PathBuf {
        self.cfg.data_dir.join("cache").join(format!("{}.json", safe_file_name(host_id)))
    }

    /// Writes the host's state to the cache when it changed since the last write: compact JSON,
    /// serialized under the view lock rather than from a clone of the state.
    pub async fn flush_cache(&self, rt: &HostRt) {
        let bytes = {
            let mut v = rt.view.lock().unwrap();
            if !v.dirty {
                return;
            }
            v.dirty = false;
            match &v.state {
                Some((rev, state)) => serde_json::to_vec(&CacheRecord { rev: *rev, saved_at: now_ms(), state }),
                None => return,
            }
        };
        let written = match bytes {
            Ok(b) => write_atomic(&self.cache_path(&rt.id), &b).await.map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        if let Err(e) = written {
            log::warn!("cache {}: {e}", rt.id);
        }
    }

    /// Applies a full host state (initial snapshot, resync) and derives needs-you resolution.
    pub fn apply_snapshot(&self, rt: &HostRt, rev: u64, state: HostState) {
        {
            let _g = self.emit_lock.lock().unwrap();
            let mut v = rt.view.lock().unwrap();
            v.state = Some((rev, state.clone()));
            v.live = true;
            v.dirty = true;
            self.send(AppEvent::HostSnapshot { host_id: rt.id.clone(), rev, state });
        }
        self.refresh_badge();
        self.sync_needs(rt);
        crate::browser::host_changed(self, &rt.id);
    }

    /// Applies a state patch and derives needs-you resolution.
    pub fn apply_patch(&self, rt: &HostRt, rev: u64, ops: Vec<StatePatch>) {
        // A health sample alone (one every few seconds while connected) is not worth a write.
        let more_than_health = ops.iter().any(|op| !matches!(op, StatePatch::Health { .. }));
        {
            let _g = self.emit_lock.lock().unwrap();
            let mut v = rt.view.lock().unwrap();
            if let Some((r, s)) = v.state.as_mut() {
                apply_patches(s, ops.clone());
                *r = rev;
            }
            v.dirty |= more_than_health;
            self.send(AppEvent::HostPatch { host_id: rt.id.clone(), rev, ops });
        }
        self.refresh_badge();
        self.sync_needs(rt);
        if more_than_health {
            crate::browser::host_changed(self, &rt.id);
        }
    }

    /// Notification policy: always forward to the UI; reach the OS per settings, per-agent
    /// mute and quiet hours. A host that routes by presence says whether this device alerts
    /// (`alert: false`: another device is in use; it may escalate here later, `notifyAlert`); a
    /// device that does not share its presence alerts for everything, like older apps. While
    /// TeleFlock is in front of the user the OS gets nothing and the UI alerts instead (`in_app`).
    pub fn on_notify(&self, rt: &HostRt, n: Notification, alert: Option<bool>) {
        let alert = alert.filter(|_| presence::sharing(&self.settings()));
        self.take_in(rt, n, alert, false);
    }

    /// The host tells an app that connected what it may have missed: listed, without an alert on
    /// any device. One that waits for the user and alerted nobody follows as `notifyAlert`.
    pub fn on_missed(&self, rt: &HostRt, n: Notification) {
        self.take_in(rt, n, Some(false), true);
    }

    /// Lists `n`, alerts for it unless `alert` is `false`, and remembers it. One this app already
    /// has comes again after a reconnect, which changes nothing, or with a new text (the host merged
    /// a newer version of a presented document into it, or it waits for the user now): that
    /// changes in place without alerting again.
    fn take_in(&self, rt: &HostRt, mut n: Notification, alert: Option<bool>, missed: bool) {
        // Hosts before 0.10.2 report an agent that is silent while it works: nobody has to know.
        if n.kind == NotifyKind::Quiet {
            return;
        }
        // A browser request on a core without the browser: Deny only, in the OS and in the app.
        crate::browser::notification_for_device(self, &rt.id, &mut n);
        if let Some(changed) = rt.update_notification(&n) {
            if changed {
                self.send(AppEvent::Notify { host_id: rt.id.clone(), notification: n, alert: Some(false), in_app: None });
            }
            return;
        }
        let (mut style, in_app) = if alert == Some(false) { (None, None) } else { self.route_here(rt, &n) };
        // Live ones come to a phone together, too: a restarted tf-hostd announces every open question
        // again.
        if let Some(s) = &mut style
            && n.waits_for_user()
            && presence::device_kind(&self.settings(), &self.cfg.platform_name) == DeviceKind::Phone
        {
            s.sound &= self.rings();
        }
        // tf-hostd publishes the state carrying the request before notifying about it.
        let seen = n.kind == NotifyKind::Needs && request_pending(rt, &n) == Some(true);
        let secret = pending_needs(rt, &n, takes_secret);
        let read = rt.take_read_early(&n.id);
        let (posted, alerted) = (style.is_some(), style.is_some() || in_app.is_some());
        // Before the UI hears of it: a page that subscribes meanwhile gets it with the replay.
        rt.remember_notification(Tracked { n: n.clone(), posted, alerted, missed, seen, secret, read, resolved: false });
        self.send(AppEvent::Notify { host_id: rt.id.clone(), notification: n.clone(), alert, in_app });
        if read {
            self.send(AppEvent::NotifyDone { host_id: rt.id.clone(), ids: vec![n.id.clone()], resolved: false });
        }
        if let Some(style) = style {
            let profile = self.profile(&rt.id);
            self.platform.notify(profile.as_ref(), &n, style);
        }
    }

    /// The host picked this device to alert for notification `id` after all: nobody saw it on the
    /// device in use, or no app was connected when it came. Posted now (unless it was read or
    /// resolved meanwhile, this device alerted for it before, or TeleFlock is in front of the user),
    /// and the UI alerts for it. Of several that come together only the first, which the host sends
    /// for the one that waits longest, makes a sound and alerts in the UI.
    pub fn on_notify_alert(&self, rt: &HostRt, id: &str) {
        let Some(t) = rt.find_notification(id) else { return };
        if t.read || t.resolved || t.alerted {
            return;
        }
        let (style, in_app) = self.route_here(rt, &t.n);
        let wanted = self.wanted_here(&self.settings(), rt, &t.n);
        if wanted {
            rt.mark_alerted(id, style.is_some());
        }
        let rings = !wanted || self.rings();
        if let Some(style) = style {
            let profile = self.profile(&rt.id);
            self.platform.notify(profile.as_ref(), &t.n, NotifyStyle { sound: style.sound && rings, ..style });
        }
        if rings {
            self.send(AppEvent::Notify { host_id: rt.id.clone(), notification: t.n, alert: Some(true), in_app });
        }
    }

    /// Whether a question that reaches the user now makes a sound: not within [`ONE_RING`] of one
    /// that did. By the wall clock: a phone's monotonic one stands still while it sleeps.
    fn rings(&self) -> bool {
        let mut rang_at = self.rang_at.lock().unwrap();
        let now = now_ms();
        if (0..ONE_RING).contains(&(now - *rang_at)) {
            return false;
        }
        *rang_at = now;
        true
    }

    /// Read on another device (`notifyDone`): read here too, like a read in this app, without
    /// telling the host again.
    pub fn on_remote_read(&self, rt: &HostRt, ids: &[String]) {
        self.settle_read(rt, |n| ids.contains(&n.id));
    }

    /// Where this device shows `n`: how the OS does, or `Some(true)` when the OS would but the app
    /// is in front of the user, whose toast tells them instead.
    fn route_here(&self, rt: &HostRt, n: &Notification) -> (Option<NotifyStyle>, Option<bool>) {
        match self.os_style(rt, n) {
            Some(_) if self.in_front() => (None, Some(true)),
            style => (style, None),
        }
    }

    /// TeleFlock is what the user has in front of them: its page says the window has the focus,
    /// the system doesn't contradict it (a page can miss that its window lost the focus, and then
    /// alerts would go unseen) and the screen isn't locked.
    fn in_front(&self) -> bool {
        let focused = {
            let p = self.presence.lock().unwrap();
            p.locked != Some(true) && p.ui.as_ref().is_some_and(|ui| ui.visible && ui.focused)
        };
        focused && self.platform.in_front() != Some(false)
    }

    /// How `n` reaches the OS, or `None` when it stays in the app.
    fn os_style(&self, rt: &HostRt, n: &Notification) -> Option<NotifyStyle> {
        if !self.platform.supports_notifications() {
            return None;
        }
        let settings = self.settings();
        if !self.wanted_here(&settings, rt, n) {
            return None;
        }
        let quiet = in_quiet_hours(&settings, local_minutes_now());
        Some(NotifyStyle { sound: settings.notify_sound && !quiet, silent: quiet, reply: reply_allowed(rt, n) })
    }

    /// This device alerts for what `n` is about, and its agent isn't muted.
    fn wanted_here(&self, settings: &Settings, rt: &HostRt, n: &Notification) -> bool {
        n.wanted(&alert_kinds(settings, &self.cfg.platform_name)) && !is_muted(settings, &rt.id, &n.agent_id)
    }

    /// Needs-you notifications whose request left host state (answered anywhere, cancelled,
    /// replaced by a new request, agent stopped, archived or gone) are resolved: retracted from
    /// the OS and reported as `NotifyDone { resolved: true }`.
    fn sync_needs(&self, rt: &HostRt) {
        let mut done = Settled::default();
        {
            let mut v = rt.view.lock().unwrap();
            let HostView { state, live, notifications, .. } = &mut *v;
            let (true, Some((_, s))) = (*live, state.as_ref()) else { return };
            for t in notifications.iter_mut().filter(|t| t.n.kind == NotifyKind::Needs && !t.resolved) {
                match request_state(s, &t.n) {
                    Request::Pending => t.seen = true,
                    Request::Handled if !t.seen => {}
                    Request::Handled | Request::AgentGone => done.settle(t, true, true),
                }
            }
        }
        self.finish(rt, done, true);
    }

    /// Marks the matching unread notifications read; their OS notifications are retracted
    /// unless they ask about a request that is still pending. A host that routes by presence
    /// learns it: it stops escalating them and retracts them on its other devices.
    pub fn mark_read(&self, rt: &HostRt, matches: impl Fn(&Notification) -> bool) {
        let ids = self.settle_read(rt, matches);
        tell_read(rt, ids);
    }

    /// [`Self::mark_read`] without telling the host; returns the ids that became read.
    fn settle_read(&self, rt: &HostRt, matches: impl Fn(&Notification) -> bool) -> Vec<String> {
        let mut done = Settled::default();
        for t in rt.view.lock().unwrap().notifications.iter_mut().filter(|t| !t.read && matches(&t.n)) {
            let pending = t.n.kind == NotifyKind::Needs && !t.resolved;
            done.settle(t, false, !pending);
        }
        let ids = done.ids.clone();
        self.finish(rt, done, false);
        ids
    }

    /// The user dismissed the OS notification: it is gone there, and read in the app.
    pub fn os_dismissed(&self, rt: &HostRt, notification_id: &str) {
        let mut done = Settled::default();
        let known = {
            let mut v = rt.view.lock().unwrap();
            let t = v.notifications.iter_mut().find(|t| t.n.id == notification_id);
            t.map(|t| {
                (t.posted, t.missed) = (false, false);
                done.settle(t, false, false);
            })
            .is_some()
        };
        if !known {
            return self.read_early(rt, notification_id);
        }
        let ids = done.ids.clone();
        self.finish(rt, done, false);
        tell_read(rt, ids);
    }

    /// The user dealt in the OS with a notification this process hasn't heard of: an earlier one
    /// posted it. It is read, for the host too, and in the app once the host sends it.
    fn read_early(&self, rt: &HostRt, notification_id: &str) {
        rt.view.lock().unwrap().read_early.push(notification_id.to_string());
        tell_read(rt, vec![notification_id.to_string()]);
    }

    // ───────────────────────────── presence ─────────────────────────────

    /// What this device reports now: the UI's last report, the system's idle time and lock, the
    /// device settings. Not sharing it: always `idle`, so hosts never take this device for the
    /// one in use (it alerts for everything by itself).
    async fn current_presence(&self) -> Presence {
        let sys = presence::read_system(self.platform.clone(), presence::SYSTEM_DEADLINE).await;
        let ui = {
            let mut p = self.presence.lock().unwrap();
            p.locked = sys.locked;
            p.ui.clone().unwrap_or(UiPresence { visible: false, focused: false, input_at: None })
        };
        let settings = self.settings();
        let mut p = presence::compute(&ui, sys, &settings, &self.cfg.platform_name, self.platform.supports_notifications(), now_ms());
        if !presence::sharing(&settings) {
            p.state = PresenceState::Idle;
        }
        p
    }

    /// Live links to hosts that route by presence.
    fn presence_links(&self) -> Vec<Arc<Link>> {
        let hosts: Vec<Arc<HostRt>> = self.hosts.lock().unwrap().values().cloned().collect();
        hosts.iter().filter_map(|rt| rt.link()).filter(|l| l.features.presence).collect()
    }

    /// Re-evaluates this device's presence; a change (state, kind, system notifications) goes to
    /// every host that routes by it. Reading and sending happen in one turn, so hosts get the
    /// newest presence last.
    pub async fn refresh_presence(&self) {
        self.presence_turns
            .exclusive(async {
                let links = self.presence_links();
                if links.is_empty() {
                    return;
                }
                let p = self.current_presence().await;
                let changed = {
                    let mut s = self.presence.lock().unwrap();
                    let changed = presence::changed(s.sent.as_ref(), &p);
                    s.sent = Some(p.clone());
                    changed
                };
                if changed {
                    log::debug!("presence: {:?} ({:?})", p.state, p.device);
                    for link in links {
                        let _ = link.presence(&p);
                    }
                }
            })
            .await
    }

    /// Refreshes presence in the background, for request handlers that must not wait on the
    /// system (a desktop service that doesn't answer): requests while one is queued share it.
    fn request_presence_refresh(self: &Arc<Self>) {
        if self.presence_turns.claim() {
            let me = self.clone();
            tokio::spawn(async move { me.refresh_presence().await });
        }
    }

    /// A link to a host that routes by presence came up: it learns what was read here meanwhile,
    /// then this device's presence, which makes it alert for what nobody heard of.
    pub fn presence_link_up(self: &Arc<Self>, rt: &HostRt, link: &Arc<Link>) {
        if !link.features.presence {
            return;
        }
        let read = rt.read_here(now_ms() - READ_KEPT);
        if !read.is_empty() {
            let _ = link.notify_read(read);
        }
        let (me, link) = (self.clone(), link.clone());
        tokio::spawn(async move {
            me.presence_turns
                .exclusive(async {
                    let p = me.current_presence().await;
                    me.presence.lock().unwrap().sent = Some(p.clone());
                    let _ = link.presence(&p);
                })
                .await
        });
    }

    /// The host was removed: nothing of it may stay on screen.
    fn close_notifications(&self, rt: &HostRt) {
        let (mut resolved, mut read) = (Settled::default(), Settled::default());
        for t in rt.view.lock().unwrap().notifications.iter_mut() {
            if t.n.kind == NotifyKind::Needs && !t.resolved {
                resolved.settle(t, true, true);
            } else {
                read.settle(t, false, true);
            }
        }
        self.finish(rt, resolved, true);
        self.finish(rt, read, false);
    }

    fn finish(&self, rt: &HostRt, done: Settled, resolved: bool) {
        for n in &done.retract {
            self.platform.retract(&rt.id, n);
        }
        if !done.ids.is_empty() {
            self.send(AppEvent::NotifyDone { host_id: rt.id.clone(), ids: done.ids, resolved });
        }
    }

    fn capabilities(&self) -> AppCapabilities {
        let p = self.cfg.platform_name.as_str();
        AppCapabilities {
            local: matches!(p, "windows" | "linux" | "macos"),
            wsl: p == "windows",
            tunnels: true,
            notifications: self.platform.supports_notifications(),
            keep_posted: p == "android",
            tailnet: self.tailnet.available(),
        }
    }

    fn emit_profiles(&self) {
        let _g = self.emit_lock.lock().unwrap();
        let profiles = self.profiles.lock().unwrap().clone();
        self.send(AppEvent::Profiles { profiles });
    }

    fn emit_tunnels(&self) {
        let _g = self.emit_lock.lock().unwrap();
        self.send(AppEvent::Tunnels { tunnels: self.tunnels.list() });
    }

    async fn save_profiles(&self) -> Result<(), ApiError> {
        let _io = self.io.lock().await;
        let file = HostsFile { profiles: self.profiles.lock().unwrap().clone() };
        write_json(&self.cfg.data_dir.join("hosts.json"), &file).await
    }

    /// Saved sign-in secrets for connecting `profile` (none for Tailscale SSH and other kinds).
    pub(crate) async fn ssh_secrets(&self, profile: &HostProfile) -> Result<HostSecrets, ApiError> {
        if secrets::method(profile) == SshAuth::Tailscale {
            return Ok(HostSecrets::default());
        }
        self.secrets.get(&profile.id).await
    }
}

/// Notifications settled in one step: ids for `NotifyDone`, OS notifications to retract.
#[derive(Default)]
struct Settled {
    ids: Vec<String>,
    retract: Vec<Notification>,
}

impl Settled {
    fn settle(&mut self, t: &mut Tracked, resolved: bool, retract: bool) {
        if !t.read || (resolved && !t.resolved) {
            self.ids.push(t.n.id.clone());
        }
        t.read = true;
        t.resolved |= resolved;
        if retract && (t.posted || t.missed) {
            (t.posted, t.missed) = (false, false);
            self.retract.push(t.n.clone());
        }
    }
}

/// Tells a host that routes by presence which of its notifications this device read: it stops
/// escalating them and retracts them on its other devices. One that isn't connected hears of it with
/// the next link ([`Inner::presence_link_up`]).
fn tell_read(rt: &HostRt, ids: Vec<String>) {
    if ids.is_empty() {
        return;
    }
    if let Some(link) = rt.link().filter(|l| l.features.presence) {
        let _ = link.notify_read(ids);
    }
}

/// Which notifications an `app.notifyRead` reads: the listed ones (`ids`), else the host's or one
/// agent's. Opening an agent leaves its presented documents unread: one is read when its document
/// is opened (listed by id), or with the host's whole list.
fn read_by(p: &tf_proto::NotifyReadParams, n: &Notification) -> bool {
    let agent = p.agent_id.as_ref().is_none_or(|a| *a == n.agent_id);
    match &p.ids {
        Some(ids) => agent && ids.contains(&n.id),
        None => agent && (p.agent_id.is_none() || n.kind != NotifyKind::Presented),
    }
}

enum Request {
    Pending,
    /// The agent no longer waits on this request (answered, cancelled, replaced, stopped).
    Handled,
    /// The agent is gone or archived.
    AgentGone,
}

/// Where the request a needs-you notification asks about stands in host state.
fn request_state(s: &HostState, n: &Notification) -> Request {
    match s.agents.iter().find(|a| a.id == n.agent_id) {
        None => Request::AgentGone,
        Some(a) if a.archived => Request::AgentGone,
        Some(a) => match &a.needs {
            Some(needs) if needs.request_id == n.request_id => Request::Pending,
            _ => Request::Handled,
        },
    }
}

/// What opening a notification shows: the host's page it names (`HostPage::of`, with the
/// notification's id so the page can show what it is about), the presented document it names in
/// its agent's session (`Notification::presented`), else its agent.
fn open_event(host_id: &str, n: &Notification) -> AppEvent {
    if let Some(page) = tf_proto::HostPage::of(n) {
        return AppEvent::OpenPage { host_id: host_id.to_string(), page, notification_id: Some(n.id.clone()) };
    }
    match n.presented().filter(|_| !n.agent_id.is_empty()) {
        Some(name) => AppEvent::OpenPresented { host_id: host_id.to_string(), agent_id: n.agent_id.clone(), name: name.to_string() },
        None => AppEvent::OpenAgent { host_id: host_id.to_string(), agent_id: n.agent_id.clone() },
    }
}

/// Whether the request `n` asks about is still pending (`None` while the state is not live).
fn request_pending(rt: &HostRt, n: &Notification) -> Option<bool> {
    let v = rt.view.lock().unwrap();
    match (v.live, v.state.as_ref()) {
        (true, Some((_, s))) => Some(matches!(request_state(s, n), Request::Pending)),
        _ => None,
    }
}

/// Free text can answer this notification's pending request (else replies become prompts).
fn reply_allowed(rt: &HostRt, n: &Notification) -> bool {
    match n.kind {
        // The host's own (herdr is down) has nobody who reads one.
        _ if n.agent_id.is_empty() => false,
        NotifyKind::Finished | NotifyKind::Error | NotifyKind::Presented => true,
        NotifyKind::Info | NotifyKind::Quiet => false,
        NotifyKind::Needs => pending_needs(rt, n, text_answerable),
    }
}

/// Whether the agent's pending request is still the one `n` asks about, and `is` holds for it.
fn pending_needs(rt: &HostRt, n: &Notification, is: impl FnOnce(&NeedsYou) -> bool) -> bool {
    let v = rt.view.lock().unwrap();
    v.state
        .as_ref()
        .and_then(|(_, s)| s.agents.iter().find(|a| a.id == n.agent_id))
        .and_then(|a| a.needs.as_ref())
        .is_some_and(|needs| needs.request_id == n.request_id && is(needs))
}

/// Text typed into a notification can answer it. A form's number, date or address too: the app's
/// own field takes any text for them, and omp asks once more when it isn't one.
fn text_answerable(needs: &NeedsYou) -> bool {
    needs.answerable && (needs.allow_other || needs.kind == NeedsKind::Input) && !takes_secret(needs)
}

/// The answer is a secret the agent asks for, or the password of a form.
fn takes_secret(needs: &NeedsYou) -> bool {
    needs.secret.is_some() || needs.step.as_ref().and_then(|s| s.input.as_ref()).is_some_and(|i| i.kind == "password")
}

fn unknown_notification(id: &str) -> ApiError {
    ApiError::new("not_found", format!("unknown notification `{id}`"))
}

fn stale_request() -> ApiError {
    ApiError::new("stale", "this request was already handled").with_hint("Open the agent to see what it needs now")
}

/// Longest host group label (characters).
const MAX_GROUP_LEN: usize = 40;

fn validate_profile(mut p: HostProfile, platform: &str) -> Result<HostProfile, ApiError> {
    p.id = p.id.trim().to_string();
    if p.id.is_empty() {
        p.id = rand_id("h_");
    } else if !valid_ident(&p.id, 64) {
        return Err(invalid("id may only contain letters, digits, `-`, `_` and `.`"));
    }
    p.name = p.name.trim().to_string();
    if p.name.is_empty() {
        return Err(invalid("name is required"));
    }
    p.herdr_session = p.herdr_session.trim().to_string();
    if p.herdr_session.is_empty() {
        p.herdr_session = "default".into();
    }
    if !valid_ident(&p.herdr_session, 64) {
        return Err(invalid("herdrSession may only contain letters, digits, `-`, `_` and `.`"));
    }
    let trim = |o: Option<String>| o.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    p.address = trim(p.address);
    p.user = trim(p.user);
    p.distro = trim(p.distro);
    p.color = trim(p.color);
    // SSH sign-in: `tailscale` (the default) is stored as absent; other kinds have none.
    if p.kind != HostKind::TailscaleSsh || p.auth == Some(SshAuth::Tailscale) {
        p.auth = None;
    }
    p.key_path = trim(p.key_path).filter(|_| p.auth == Some(SshAuth::Key));
    if p.auth.is_some() && p.user.is_none() {
        return Err(invalid("user is required for password and key sign-in"));
    }
    // Host group (Dispatch Auto pool): inner whitespace collapsed, capped at a label's length.
    p.group = trim(p.group).map(|g| g.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MAX_GROUP_LEN).collect::<String>().trim_end().to_string());
    tidy_preference(&mut p);
    if p.port == Some(0) {
        return Err(invalid("port must be 1-65535"));
    }
    if p.relay_port.is_some_and(|r| r < 1024) {
        return Err(invalid("relayPort must be 1024-65535"));
    }
    match p.kind {
        HostKind::TailscaleSsh => {
            if p.address.is_none() {
                return Err(invalid("address is required for SSH hosts"));
            }
        }
        HostKind::Local => {
            if !matches!(platform, "windows" | "linux" | "macos") {
                return Err(ApiError::new("unsupported", "local hosts are only available in the desktop app"));
            }
        }
        HostKind::Wsl => {
            if platform != "windows" {
                return Err(ApiError::new("unsupported", "WSL hosts are only available in the Windows app"));
            }
            if p.distro.is_none() {
                return Err(invalid("distro is required for WSL hosts"));
            }
        }
        HostKind::Demo => {}
    }
    Ok(p)
}

/// Dispatch's Auto preference as saved: `normal` (the default) is absent, and a known value stays
/// only on a host in a group, since no other host is ever Auto's. A value this build does not know
/// (a newer app's) is kept as written, group or not: what it means is that app's to say.
fn tidy_preference(p: &mut HostProfile) {
    let drop = matches!(&p.preference, Some(HostPreferenceValue::Known(k)) if *k == HostPreference::Normal || p.group.is_none());
    if drop {
        p.preference = None;
    }
}

/// Save-time checks of the secrets a password / key host signs in with (`s`: as they will be
/// saved). A key file is read and checked on this device when connecting.
async fn check_secrets(p: &HostProfile, s: &HostSecrets) -> Result<(), ApiError> {
    match secrets::method(p) {
        SshAuth::Tailscale => Ok(()),
        SshAuth::Password if s.password.is_none() => Err(invalid("enter the password for password sign-in")),
        SshAuth::Password => Ok(()),
        SshAuth::Key if p.key_path.is_some() => Ok(()),
        SshAuth::Key => {
            let Some(text) = s.private_key.clone() else {
                return Err(invalid("choose a key file or import a private key for key sign-in"));
            };
            let passphrase = s.passphrase.clone();
            let checked = tokio::task::spawn_blocking(move || tf_transport::check_private_key(&text, passphrase.as_deref()))
                .await
                .map_err(|e| ApiError::new("internal", e.to_string()))?;
            checked.map(drop).map_err(|e| {
                let hint = e.hint();
                let mut api = invalid(match e {
                    TransportError::KeyPassphraseNeeded { .. } => "this private key is encrypted: enter its passphrase".to_string(),
                    TransportError::KeyPassphraseWrong { .. } => "wrong passphrase for this private key".to_string(),
                    TransportError::KeyUnreadable { detail, .. } => format!("this private key can't be used: {detail}"),
                    other => other.to_string(),
                });
                api.hint = hint;
                api
            })
        }
    }
}

/// Connection-relevant fields: a change forces a reconnect.
fn conn_key(p: &HostProfile) -> impl PartialEq + use<> {
    (p.kind, p.address.clone(), p.user.clone(), p.port, p.auth, p.key_path.clone(), p.distro.clone(), p.herdr_session.clone(), p.relay_port)
}

/// Opens Tailscale in TeleFlock's library (`Platform::tailnet_library`).
fn tailnet_loader(library: String) -> tailnet::Loader {
    Box::new(move || {
        #[cfg(all(feature = "tailnet", unix))]
        return tf_transport::tailnet::EmbeddedNode::load(&library)
            .map(|n| n as Arc<dyn tf_transport::TailnetNode>)
            .map_err(|e| e.to_string());
        #[cfg(not(all(feature = "tailnet", unix)))]
        Err(format!("this build of TeleFlock has no Tailscale node ({library})"))
    })
}

/// The lifecycle driver sleeps on its input: let it see the engine is gone.
impl Drop for Inner {
    fn drop(&mut self) {
        self.lifecycle_input.notify_one();
    }
}

impl Engine {
    /// Starts the engine: loads profiles, settings and cached host states, emits them, and
    /// connects auto-connect hosts. Must run inside a tokio runtime.
    pub async fn start(cfg: EngineConfig, platform: Arc<dyn Platform>) -> (Engine, broadcast::Receiver<AppEvent>) {
        let tailnet = platform.tailnet_library().map(tailnet_loader);
        Self::start_with(cfg, platform, tailnet).await
    }

    /// [`Engine::start`] with Tailscale in TeleFlock's node from `tailnet` (tests: a fake).
    pub(crate) async fn start_with(
        cfg: EngineConfig,
        platform: Arc<dyn Platform>,
        tailnet: Option<tailnet::Loader>,
    ) -> (Engine, broadcast::Receiver<AppEvent>) {
        let (tx, rx) = broadcast::channel(EVENT_CAPACITY);
        if let Err(e) = tokio::fs::create_dir_all(cfg.data_dir.join("cache")).await {
            log::error!("data dir {}: {e}", cfg.data_dir.display());
        }
        let mut settings = match read_json::<Value>(&cfg.data_dir.join("settings.json")).await {
            Ok(Some(mut v)) => {
                crate::settings::migrate(&mut v);
                serde_json::from_value(v).unwrap_or_else(|e| {
                    log::error!("settings.json: {e}; using default settings");
                    default_settings(String::new())
                })
            }
            Ok(None) => default_settings(String::new()),
            Err(e) => {
                log::error!("{e}; using default settings");
                default_settings(String::new())
            }
        };
        quiet_phone(&mut settings, &cfg.platform_name);
        if settings.device_name.trim().is_empty() {
            settings.device_name = platform.device_name();
        }
        let profiles = match read_json::<HostsFile>(&cfg.data_dir.join("hosts.json")).await {
            Ok(f) => f.unwrap_or_default().profiles,
            Err(e) => {
                log::error!("{e}; starting with no hosts");
                Vec::new()
            }
        };
        let artifacts = Artifacts { hostd_override: cfg.hostd_bins_override.clone() };
        let secrets = SecretStore::new(&cfg.data_dir);
        let session_cache = SessionCache::new(&cfg.data_dir, &cfg.platform_name);
        let forwards = Forwards::load(&cfg.data_dir).await;
        let recordings = Recordings::load(&cfg.data_dir).await;
        let browser = crate::browser::Browser::load(&cfg).await;
        let dictation = crate::dictation::Dictation::new(&cfg);
        let tailnet = Tailnet::new(&cfg.data_dir, tailnet);
        tailnet.load().await;
        let inner = Arc::new(Inner {
            cfg,
            platform,
            tx,
            emit_lock: Mutex::new(()),
            artifacts,
            profiles: Mutex::new(profiles.clone()),
            settings: Mutex::new(settings.clone()),
            hosts: Mutex::new(HashMap::new()),
            tasks: Mutex::new(HashMap::new()),
            tunnels: Tunnels::default(),
            badge: Mutex::new(None),
            lifecycle: Mutex::new(Lifecycle::new(settings.keep_posted)),
            lifecycle_input: Arc::default(),
            tailnet,
            io: tokio::sync::Mutex::new(()),
            secrets,
            page_epoch: std::sync::atomic::AtomicU64::new(0),
            runtime: tokio::runtime::Handle::current(),
            session_cache,
            presence: Mutex::new(PresenceInputs::default()),
            presence_turns: presence::Refresh::default(),
            rang_at: Mutex::default(),
            forwards,
            recordings,
            browser,
            dictation,
            power: Arc::default(),
        });
        let engine = Engine { inner: inner.clone() };
        forward::start(&inner);
        recording::start(&inner);
        crate::browser::start(&inner);
        crate::dictation::start(&inner);
        crate::power::start(&inner, inner.platform.clone());

        for p in &profiles {
            let cached = match read_json::<CacheRecord>(&inner.cache_path(&p.id)).await {
                Ok(c) => c.map(|c| (c.rev, c.state)),
                Err(e) => {
                    log::warn!("{e}");
                    None
                }
            };
            engine.spawn_host(&p.id, cached);
        }
        // Initial events (buffered in `rx` until the embedder reads them).
        for ev in engine.replay_locked() {
            inner.send(ev);
        }
        // Before the hosts: a host waiting for Tailscale in TeleFlock finds it starting.
        inner.platform.set_keep_posted(settings.keep_posted);
        tailnet::publish(&inner);
        tailnet::resume(&inner).await;
        for p in &profiles {
            if p.auto_connect && p.kind != HostKind::Demo {
                engine.send_cmd(&p.id, ConnCmd::Connect);
            }
        }

        // The lifecycle's own clock: the end of the background grace and of holds. Without one
        // pending it sleeps until the next input (no timer at all while parked or in front).
        let weak = Arc::downgrade(&inner);
        let input = inner.lifecycle_input.clone();
        tokio::spawn(async move {
            loop {
                let Some(next) = weak.upgrade().map(|i| i.lifecycle.lock().unwrap().next_check(tokio::time::Instant::now())) else {
                    break;
                };
                let notified = input.notified();
                match next {
                    Some(at) => {
                        tokio::select! {
                            _ = tokio::time::sleep_until(at) => {}
                            _ = notified => continue,
                        }
                    }
                    None => {
                        notified.await;
                        continue;
                    }
                }
                let Some(inner) = weak.upgrade() else { break };
                inner.life(|l, now| l.step(now));
            }
        });

        // Periodic cache flush.
        let weak = Arc::downgrade(&inner);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(CACHE_FLUSH_EVERY);
            loop {
                tick.tick().await;
                let Some(inner) = weak.upgrade() else { break };
                let hosts: Vec<Arc<HostRt>> = inner.hosts.lock().unwrap().values().cloned().collect();
                for rt in hosts {
                    inner.flush_cache(&rt).await;
                }
            }
        });
        // Changed session mirrors to the session cache; open ones left behind by a finished turn
        // are re-opened (`sessions::heal_due`).
        let weak = Arc::downgrade(&inner);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(SESSION_CACHE_EVERY);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let Some(inner) = weak.upgrade() else { break };
                let hosts: Vec<Arc<HostRt>> = inner.hosts.lock().unwrap().values().cloned().collect();
                for rt in hosts {
                    let host = session_host(&inner, &rt);
                    sessions::heal_due(&host);
                    sessions::persist_due(host).await;
                }
            }
        });
        // This device's presence: the system's idle time changes without any event.
        let weak = Arc::downgrade(&inner);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(presence::TICK);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let Some(inner) = weak.upgrade() else { break };
                inner.refresh_presence().await;
            }
        });
        (engine, rx)
    }

    fn spawn_host(&self, id: &str, cached: Option<(u64, tf_proto::HostState)>) -> Arc<HostRt> {
        let (rt, rx) = HostRt::new(id.to_string(), cached);
        let task = tokio::spawn(conn::run(Arc::downgrade(&self.inner), rt.clone(), rx));
        self.inner.hosts.lock().unwrap().insert(id.to_string(), rt.clone());
        self.inner.tasks.lock().unwrap().insert(id.to_string(), task);
        rt
    }

    fn send_cmd(&self, id: &str, cmd: ConnCmd) {
        if let Some(rt) = self.inner.host(id) {
            if matches!(cmd, ConnCmd::Connect | ConnCmd::Reconnect) {
                rt.wanted.store(true, Ordering::SeqCst);
            }
            let _ = rt.cmd.send(cmd);
        }
    }

    /// Current state as events. Caller holds `emit_lock`… or not (start-up only).
    fn replay_locked(&self) -> Vec<AppEvent> {
        let i = &self.inner;
        let profiles = i.profiles.lock().unwrap().clone();
        let mut out = vec![
            AppEvent::Profiles { profiles: profiles.clone() },
            AppEvent::Settings { settings: i.settings() },
            AppEvent::Tunnels { tunnels: i.tunnels.list() },
            AppEvent::Forwards { forwards: forward::list(i) },
            AppEvent::Browser { status: crate::browser::status(i) },
        ];
        if i.tailnet.available() {
            out.push(AppEvent::Tailnet { status: i.tailnet.status(&i.device_name()) });
        }
        out.extend(i.dictation.replay());
        out.extend(i.power.replay());
        for p in profiles {
            let Some(rt) = i.host(&p.id) else { continue };
            let v = rt.view.lock().unwrap();
            out.push(AppEvent::HostStatus { host_id: p.id.clone(), status: v.status.clone() });
            if let Some((rev, state)) = &v.state {
                out.push(AppEvent::HostSnapshot { host_id: p.id.clone(), rev: *rev, state: state.clone() });
            }
            // A page that loads has no notifications, one that lost events may show read ones.
            let (mut read, mut resolved) = (Vec::new(), Vec::new());
            for t in &v.notifications {
                match (t.read, t.resolved) {
                    (false, _) => out.push(AppEvent::Notify { host_id: p.id.clone(), notification: t.n.clone(), alert: Some(false), in_app: None }),
                    (true, false) => read.push(t.n.id.clone()),
                    (true, true) => resolved.push(t.n.id.clone()),
                }
            }
            for (ids, resolved) in [(read, false), (resolved, true)] {
                if !ids.is_empty() {
                    out.push(AppEvent::NotifyDone { host_id: p.id.clone(), ids, resolved });
                }
            }
        }
        out
    }

    /// Subscribes to events. Prefer [`Engine::subscribe_with_replay`] for new UI subscribers.
    pub fn subscribe(&self) -> broadcast::Receiver<AppEvent> {
        self.inner.tx.subscribe()
    }

    /// Atomically: the current state as events (profiles, settings, tunnels, and per host its
    /// status + latest snapshot, cached or live, and its unread notifications) plus a receiver for
    /// everything after it.
    /// On `RecvError::Lagged`, call again and resend the replay.
    pub fn subscribe_with_replay(&self) -> (Vec<AppEvent>, broadcast::Receiver<AppEvent>) {
        let _g = self.inner.emit_lock.lock().unwrap();
        let rx = self.inner.tx.subscribe();
        (self.replay_locked(), rx)
    }

    /// Injects an event into the stream (e.g. `OpenAgent` from a deep link, `AnswerNext`).
    pub fn emit(&self, ev: AppEvent) {
        self.inner.send(ev);
    }

    /// Terminal keystrokes (fast path; dropped when the host is offline).
    pub fn term_input(&self, host_id: &str, term_id: &str, data: String) {
        if let Some(link) = self.inner.host(host_id).and_then(|rt| rt.link()) {
            let _ = link.term_input(term_id, data);
        }
    }

    /// Window focus, foreground or network change: verify live links (focus and foreground only
    /// the ones the host has been quiet on, [`resume_check`]) and retry waiting hosts now. Nothing while
    /// connections are parked (a network change in the background).
    pub fn resume(&self, why: Resume) {
        if self.inner.parked() {
            return;
        }
        if why == Resume::Network {
            tailnet::network_changed(&self.inner);
        }
        let hosts: Vec<Arc<HostRt>> = self.inner.hosts.lock().unwrap().values().cloned().collect();
        for rt in hosts {
            if !rt.wanted.load(Ordering::SeqCst) {
                continue;
            }
            match rt.link() {
                Some(link) => {
                    if let Some(timeout) = resume_check(why, link.silent_for()) {
                        self.inner.runtime.spawn(async move { link.check(timeout).await });
                    }
                }
                None => {
                    let _ = rt.cmd.send(ConnCmd::Connect);
                }
            }
        }
    }

    /// Android: the whole app came to the screen (`true`) or left it (`false`): whatever TeleFlock
    /// activity is started, its preview window included. Leaving starts the background grace
    /// unless Keep me posted is on; coming back connects parked hosts at once.
    pub fn app_foreground(&self, on: bool) {
        self.inner.life(|l, now| l.set_foreground(on, now));
    }

    /// Android: the last activity finished (closed from recents, Back at the root): connections
    /// park at once unless Keep me posted is on.
    pub fn app_closed(&self) {
        self.inner.life(|l, now| l.close(now));
    }

    /// Keep me posted toggled outside the page (the Quick Settings tile, the notification's Stop):
    /// saved and published like `settings.set`.
    pub async fn set_keep_posted(&self, on: bool) -> Result<(), ApiError> {
        let mut s = self.inner.settings();
        if s.keep_posted == on {
            return Ok(());
        }
        s.keep_posted = on;
        self.inner.store_settings(s).await
    }

    /// Whether Keep me posted is on (the Android shell's tile and service follow it).
    pub fn keep_posted(&self) -> bool {
        self.inner.lifecycle.lock().unwrap().keep_posted()
    }

    /// Every session a UI has open, sent again as a `reset` of what its mirror holds: for a UI
    /// subscriber that lagged ([`Engine::subscribe_with_replay`] after `RecvError::Lagged`), whose
    /// replay carries host state but not the session events it lost (a transcript stayed frozen on
    /// a turn's first tool calls while the board went on). Each reset goes out under its mirror's
    /// lock, so it lands in order with that session's other events; other subscribers apply the
    /// same rows again.
    pub fn resend_sessions(&self) {
        let hosts: Vec<Arc<HostRt>> = self.inner.hosts.lock().unwrap().values().cloned().collect();
        for rt in hosts {
            sessions::resend(&session_host(&self.inner, &rt));
        }
    }

    /// The (single) UI that opened terminals and sessions is gone — webview reload or navigation
    /// in the Tauri shell. Closes every open terminal (releasing its control lease) and
    /// unsubscribes every session on every host; opens still in flight are released (terminals
    /// when they complete; sessions answer that they were closed, leaving nothing subscribed).
    /// Multi-client embedders (the devserver) track ownership per client instead.
    pub fn page_closed(&self) {
        self.inner.page_epoch.fetch_add(1, Ordering::SeqCst);
        // Until the next page reports, nobody shows toasts.
        self.inner.presence.lock().unwrap().ui = None;
        self.inner.dictation.page_closed();
        let hosts: Vec<Arc<HostRt>> = self.inner.hosts.lock().unwrap().values().cloned().collect();
        for rt in hosts {
            let terms: Vec<String> = rt.view.lock().unwrap().terms.drain().collect();
            let open = rt.sessions.page_closed();
            self.inner.runtime.spawn(sessions::persist_all(session_host(&self.inner, &rt)));
            let Some(link) = rt.link() else { continue };
            if terms.is_empty() && open.is_empty() {
                continue;
            }
            log::info!("host {}: page closed; releasing {} terminal(s), {} session(s)", rt.id, terms.len(), open.len());
            self.inner.runtime.spawn(async move {
                let close = async |method: &'static str, params: Value| {
                    if let Err(e) = link.request(method, params, timeout_for(method)).await {
                        log::debug!("{method} on page close: {}", e.message);
                    }
                };
                for agent in open {
                    // The page that came after it may have it open again by now.
                    if rt.sessions.is_closed(&agent) {
                        close("session.close", serde_json::json!({ "agentId": agent })).await;
                    }
                }
                for term in terms {
                    close("term.close", serde_json::json!({ "termId": term })).await;
                }
            });
        }
    }

    /// What the system says about its user, read as presence reads it: unknown when it does not
    /// answer in time.
    pub async fn system_presence(&self) -> SystemPresence {
        presence::read_system(self.inner.platform.clone(), presence::SYSTEM_DEADLINE).await
    }

    /// What runs in this app core that ending the app would cut off, as the log names it: an
    /// attached agent at work in the TeleFlock Browser, the browser in its own window, a
    /// host-to-host forward's streams, a recording, a dictation, the download of a browser or of a
    /// speech model. The desktop shell's unattended updates wait for it.
    pub fn in_use(&self) -> Option<&'static str> {
        let i = &self.inner;
        crate::browser::in_use(&crate::browser::status(i), now_ms())
            .or_else(|| forward::streaming(i).then_some("a forward between hosts with open streams"))
            .or_else(|| i.recordings.at_work().then_some("a recording"))
            .or_else(|| i.dictation.listening().then_some("a dictation"))
            .or_else(|| i.dictation.downloading().then_some("the download of a speech model"))
    }

    /// Stops all host connections and flushes caches, then stops the TeleFlock Browser. A
    /// recording that is recording stops its microphone and is finished at the next start.
    pub async fn shutdown(&self) {
        self.inner.dictation.shutdown();
        self.inner.recordings.shutdown().await;
        let tasks: Vec<JoinHandle<()>> = {
            for rt in self.inner.hosts.lock().unwrap().values() {
                let _ = rt.cmd.send(ConnCmd::Shutdown);
            }
            self.inner.tasks.lock().unwrap().drain().map(|(_, t)| t).collect()
        };
        for t in tasks {
            let _ = tokio::time::timeout(Duration::from_secs(5), t).await;
        }
        tailnet::shutdown(&self.inner).await;
        crate::browser::shutdown(&self.inner).await;
    }

    #[cfg(test)]
    pub(crate) fn inner(&self) -> &Arc<Inner> {
        &self.inner
    }

    /// Web origins whose pages may open the TeleFlock Browser's DevTools besides the app's own
    /// (the devserver's page, a dev build's webview); used from the browser's next start.
    pub fn allow_browser_origins(&self, origins: impl IntoIterator<Item = String>) {
        crate::browser::allow_origins(&self.inner, origins);
    }

    /// Calls an app method (`host_id` ignored) or forwards a host method to `host_id`.
    pub async fn call(&self, host_id: Option<&str>, method: &str, params: Value) -> Result<Value, ApiError> {
        if AppMethod::NAMES.contains(&method) {
            return self.app_call(AppMethod::parse(method, params)?).await;
        }
        if !HostMethod::NAMES.contains(&method) {
            return Err(ApiError::new("unknown_method", format!("unknown method `{method}`")));
        }
        let host_id = host_id.ok_or_else(|| invalid(format!("{method} requires a hostId")))?;
        self.host_call(host_id, method, params).await
    }

    async fn host_call(&self, host_id: &str, method: &str, params: Value) -> Result<Value, ApiError> {
        let rt = self.inner.host(host_id).ok_or_else(|| not_found_host(host_id))?;
        let req = HostMethod::parse(method, params.clone())?;
        // An answer to an agent's request for the browser is this device's to give.
        if let HostMethod::AgentAnswer(p) = &req
            && let Some(r) = crate::browser::route_answer(&self.inner, host_id, p).await
        {
            return r;
        }
        let host = session_host(&self.inner, &rt);
        if let HostMethod::SessionOpen(p) = &req {
            return self.session_open(host_id, &rt, &host, p).await;
        }
        let epoch = self.inner.page_epoch.load(Ordering::SeqCst);
        let link = match rt.link() {
            Some(l) => l,
            None => {
                // Answered by the app core while the host has no link: older rows the mirror
                // holds, and a close (nothing is subscribed without a link).
                match &req {
                    HostMethod::SessionHistory(p) => {
                        if let Some(page) = sessions::history_offline(&host, p) {
                            return Ok(page);
                        }
                    }
                    HostMethod::SessionClose(p) => {
                        sessions::closed(&host, &p.agent_id);
                        return Ok(serde_json::json!({}));
                    }
                    _ => {}
                }
                self.wait_link(host_id, &rt).await?
            }
        };
        if let HostMethod::SessionClose(p) = &req {
            sessions::closed(&host, &p.agent_id);
        }
        // Session history goes through the mirror (pages it holds are not fetched again).
        let result = match &req {
            HostMethod::SessionHistory(p) => sessions::history(&host, &link, p).await?,
            _ => link.request(method, params, host_request_timeout(&req)).await?,
        };
        // Record the terminals the page opened (checked under the view lock, like `page_closed`'s
        // drain); one opened while the page went away is released at once.
        let stale = || self.inner.page_epoch.load(Ordering::SeqCst) != epoch;
        let release = match req {
            HostMethod::TermOpen(_) => match result.get("termId").and_then(Value::as_str) {
                Some(id) => {
                    let mut v = rt.view.lock().unwrap();
                    if stale() {
                        Some(("term.close", serde_json::json!({ "termId": id })))
                    } else {
                        v.terms.insert(id.to_string());
                        None
                    }
                }
                None => None,
            },
            HostMethod::TermClose(p) => {
                rt.view.lock().unwrap().terms.remove(&p.term_id);
                None
            }
            _ => None,
        };
        if let Some((method, params)) = release {
            tokio::spawn(async move {
                let _ = link.request(method, params, timeout_for(method)).await;
            });
        }
        Ok(result)
    }

    /// `session.open`, through the agent's mirror (cache, delta re-opens). Its ticket is taken
    /// first: a close from then on (the UI's, a page close) wins over it, whatever it waits for
    /// (the host's link, its turn, the cache). While the host has no link, the copy the mirror or
    /// the session cache holds answers at once (opened with the host once it is online); with
    /// nothing held, the open waits for the link.
    async fn session_open(&self, host_id: &str, rt: &HostRt, host: &Arc<dyn SessionHost>, p: &tf_proto::SessionOpenParams) -> Result<Value, ApiError> {
        let ticket = sessions::OpenTicket::take(host, &p.agent_id);
        let link = match rt.link() {
            Some(l) => l,
            None => {
                if let Some(r) = sessions::open_offline(host, p, &ticket).await {
                    return r;
                }
                self.wait_link(host_id, rt).await?
            }
        };
        sessions::open(host, &link, p, &ticket).await
    }

    /// The host's link; a host that is deploying or starting tf-hostd is waited for (15 s).
    async fn wait_link(&self, host_id: &str, rt: &HostRt) -> Result<Arc<crate::link::Link>, ApiError> {
        if let Some(l) = rt.link() {
            return Ok(l);
        }
        let near = matches!(rt.status().phase, ConnPhase::Deploying | ConnPhase::Starting);
        if near && rt.wanted.load(Ordering::SeqCst) && rt.wait_online(Duration::from_secs(15)).await {
            return rt.link().ok_or_else(|| self.offline_error(host_id, rt));
        }
        Err(self.offline_error(host_id, rt))
    }

    fn offline_error(&self, host_id: &str, rt: &HostRt) -> ApiError {
        let name = self.inner.profile(host_id).map(|p| p.name).unwrap_or_else(|| host_id.to_string());
        let st = rt.status();
        let phase = serde_json::to_value(st.phase).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
        ApiError::new("not_connected", format!("{name} is not connected ({phase})"))
            .with_hint("Connect the host and try again")
            .retryable()
    }

    /// A tap on a notification, or its link (`teleflock://agent/<host>/<agent>?n=<id>`): opens what
    /// it is about ([`open_event`]) and reads it. One this process hasn't heard of was posted by an
    /// earlier one (Android keeps them after the app's process is gone): `agent_id`, the link's,
    /// opens then.
    pub fn open_notification(&self, host_id: &str, notification_id: &str, agent_id: Option<&str>) -> Result<(), ApiError> {
        let rt = self.inner.host(host_id).ok_or_else(|| not_found_host(host_id))?;
        let event = match (rt.find_notification(notification_id), agent_id) {
            (Some(t), _) => open_event(host_id, &t.n),
            (None, Some(agent)) => {
                self.inner.read_early(&rt, notification_id);
                AppEvent::OpenAgent { host_id: host_id.to_string(), agent_id: agent.to_string() }
            }
            (None, None) => return Err(unknown_notification(notification_id)),
        };
        self.inner.mark_read(&rt, |n| n.id == notification_id);
        self.emit(event);
        Ok(())
    }

    /// An answer or a reply given on a desktop's OS notification ([`notification_action`]). When it
    /// doesn't reach the agent, another notification says so: the first one is gone from the
    /// screen, and the user counts on the answer.
    ///
    /// [`notification_action`]: Self::notification_action
    pub async fn toast_action(&self, host_id: &str, notification_id: &str, action_id: Option<&str>, reply: Option<String>) -> Result<(), ApiError> {
        let result = self.notification_action(host_id, notification_id, action_id, reply.clone()).await;
        if let Err(e) = &result {
            self.not_sent(host_id, notification_id, reply, e);
        }
        result
    }

    /// Posts "Not sent to ana: ‹reason›", which opens the agent, whatever the notification settings
    /// say: it is about what the user did just now. A typed reply goes on in the agent's composer
    /// ([`AppEvent::KeepReply`]), unless it may be a secret: that is neither kept nor shown.
    fn not_sent(&self, host_id: &str, notification_id: &str, reply: Option<String>, e: &ApiError) {
        let i = &self.inner;
        let Some(rt) = i.host(host_id) else { return };
        // Unknown here: an earlier process posted it, maybe an app that took passwords this way.
        let (agent_id, secret) = rt.find_notification(notification_id).map_or((String::new(), true), |t| (t.n.agent_id, t.secret));
        let reply = reply.filter(|_| !secret && !agent_id.is_empty());
        let agent = rt.view.lock().unwrap().state.as_ref().and_then(|(_, s)| s.agents.iter().find(|a| a.id == agent_id).map(|a| a.name.clone()));
        let profile = i.profile(host_id);
        let to = agent.or_else(|| profile.as_ref().map(|p| p.name.clone())).unwrap_or_else(|| host_id.to_string());
        let body = match &reply {
            Some(_) => "Your reply is in its composer.".to_string(),
            None => e.hint.clone().unwrap_or_else(|| "Open the agent to answer there".into()),
        };
        let n = Notification {
            id: rand_id("n_"),
            at: now_ms(),
            kind: NotifyKind::Error,
            agent_id: agent_id.clone(),
            title: format!("Not sent to {to}: {}", e.message),
            body,
            request_id: None,
            actions: vec![],
            waits: Some(true),
        };
        rt.remember_notification(Tracked { n: n.clone(), posted: true, alerted: true, missed: false, seen: false, secret: false, read: false, resolved: false });
        i.send(AppEvent::Notify { host_id: host_id.to_string(), notification: n.clone(), alert: Some(false), in_app: None });
        let settings = i.settings();
        let sound = settings.notify_sound && !in_quiet_hours(&settings, local_minutes_now());
        i.platform.notify(profile.as_ref(), &n, NotifyStyle { sound, silent: false, reply: false });
        if let Some(text) = reply {
            self.emit(AppEvent::KeepReply { host_id: host_id.to_string(), agent_id, text });
        }
    }

    /// Routes an OS notification interaction: an action with an answer → `agent.answer`;
    /// `reply` text → free-text answer when the request accepts it, else `agent.prompt`;
    /// anything else → `AppEvent::OpenAgent` (and the notification becomes read). Answers to a
    /// needs-you notification whose request was already handled fail with `stale`: they never
    /// reach whatever the agent asks next. A secret is typed in the app only.
    pub async fn notification_action(
        &self,
        host_id: &str,
        notification_id: &str,
        action_id: Option<&str>,
        reply: Option<String>,
    ) -> Result<(), ApiError> {
        let rt = self.inner.host(host_id).ok_or_else(|| not_found_host(host_id))?;
        let Tracked { n, secret, .. } = rt.find_notification(notification_id).ok_or_else(|| unknown_notification(notification_id))?;

        let reply = reply.filter(|t| !t.trim().is_empty());
        // Apps before 0.10.3 offered a reply field for a form's password.
        if secret && reply.is_some() {
            return Err(ApiError::new("unsupported", "this question takes a secret").with_hint("Open the agent to type it there"));
        }
        let answer = match (&reply, action_id) {
            (Some(_), _) => None,
            (None, Some(aid)) => {
                let action = n
                    .actions
                    .iter()
                    .find(|a| a.id == aid)
                    .ok_or_else(|| ApiError::new("not_found", format!("unknown action `{aid}`")))?;
                match (&action.answer, &n.request_id) {
                    (Some(answer), Some(_)) => Some(answer.clone()),
                    _ => return self.open_notification(host_id, notification_id, None),
                }
            }
            (None, None) => return self.open_notification(host_id, notification_id, None),
        };
        // Answers and replies to a needs-you request must reach exactly that request.
        let guarded = n.kind == NotifyKind::Needs && n.request_id.is_some();
        let resolved = || rt.find_notification(notification_id).is_none_or(|t| t.resolved);
        if guarded && resolved() {
            return Err(stale_request());
        }
        // Answered from a notification in the background: connections stay (or come back) long
        // enough to deliver it, even when the grace ends meanwhile, then park again.
        self.inner.life(|l, now| l.hold(Hold::Answer, now + crate::lifecycle::GRACE, now));
        if rt.link().is_none() {
            self.send_cmd(host_id, ConnCmd::Connect);
            if !rt.wait_online(Duration::from_secs(30)).await {
                return Err(self.offline_error(host_id, &rt));
            }
        }
        // Again on the live state (connecting brought a fresh snapshot).
        if guarded && (resolved() || request_pending(&rt, &n) != Some(true)) {
            return Err(stale_request());
        }
        let (method, params) = match (answer, reply) {
            (Some(answer), _) => (
                "agent.answer",
                serde_json::json!({ "agentId": n.agent_id, "requestId": n.request_id, "answer": answer }),
            ),
            (None, Some(text)) => match &n.request_id {
                Some(req) if pending_needs(&rt, &n, text_answerable) => (
                    "agent.answer",
                    serde_json::json!({
                        "agentId": n.agent_id, "requestId": req,
                        "answer": Answer { choices: vec![], text: Some(text), cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None },
                    }),
                ),
                _ => (
                    "agent.prompt",
                    serde_json::json!({ "agentId": n.agent_id, "text": text, "images": [], "delivery": Delivery::Auto }),
                ),
            },
            (None, None) => unreachable!("handled above"),
        };
        self.host_call(host_id, method, params).await?;
        self.inner.mark_read(&rt, |x| x.id == n.id);
        Ok(())
    }

    /// The user dismissed (swiped away, closed) an OS notification: it becomes read in the app.
    pub fn notification_dismissed(&self, host_id: &str, notification_id: &str) {
        if let Some(rt) = self.inner.host(host_id) {
            self.inner.os_dismissed(&rt, notification_id);
        }
    }

    async fn app_call(&self, m: AppMethod) -> Result<Value, ApiError> {
        let i = &self.inner;
        match m {
            AppMethod::AppInfoReq(_) => to_value(&AppInfo {
                version: i.cfg.version.clone(),
                platform: i.cfg.platform_name.clone(),
                hostd_version: HOSTD_VERSION.to_string(),
                data_dir: i.cfg.data_dir.to_string_lossy().into_owned(),
                capabilities: i.capabilities(),
            }),
            AppMethod::AppOpenExternal(p) => {
                let url = p.url.trim();
                if !(url.starts_with("https://") || url.starts_with("http://")) {
                    return Err(invalid("only http(s) URLs can be opened"));
                }
                i.platform.open_external(url)?;
                to_value(&Empty {})
            }
            AppMethod::AppNotifyTest(_) => {
                if !i.platform.supports_notifications() {
                    return Err(ApiError::new("unsupported", "this app build cannot show OS notifications"));
                }
                let s = i.settings();
                let n = Notification {
                    id: rand_id("n_"),
                    at: now_ms(),
                    kind: NotifyKind::Info,
                    agent_id: String::new(),
                    title: "TeleFlock".into(),
                    body: "Notifications are working.".into(),
                    request_id: None,
                    actions: vec![],
                    waits: None,
                };
                i.platform.notify(None, &n, NotifyStyle { sound: s.notify_sound, silent: false, reply: false });
                to_value(&Empty {})
            }
            AppMethod::AppPresence(p) => {
                i.power.ui_visible(p.visible);
                i.presence.lock().unwrap().ui = Some(p);
                i.request_presence_refresh();
                to_value(&Empty {})
            }
            AppMethod::AppPowerReq(_) => to_value(&i.power.get().await?),
            AppMethod::AppNotifyRead(p) => {
                let rt = i.host(&p.host_id).ok_or_else(|| not_found_host(&p.host_id))?;
                i.mark_read(&rt, |n| read_by(&p, n));
                to_value(&Empty {})
            }
            AppMethod::AppUpdateStatus(_) | AppMethod::AppUpdateCheck(_) | AppMethod::AppUpdateInstall(_) => {
                // The Tauri shell answers these before they reach the engine (src-tauri/src/update).
                Err(ApiError::new("unsupported", "self-update is only available in the installed app"))
            }
            AppMethod::DictationOpenMicrophoneSettings(_) | AppMethod::DictationAllowWindowMicrophone(_) => {
                // The Tauri shell answers these on Windows and macOS (src-tauri/src/mic.rs): they act on
                // the system's settings and the app's window, which only it owns.
                Err(ApiError::new("unsupported", "only the desktop app on Windows and macOS changes the system's microphone settings"))
            }
            m @ (AppMethod::DictationModels(_)
            | AppMethod::DictationInstall(_)
            | AppMethod::DictationCancelInstall(_)
            | AppMethod::DictationRemove(_)
            | AppMethod::DictationSelect(_)
            | AppMethod::DictationSetLanguage(_)
            | AppMethod::DictationMicrophonesReq(_)
            | AppMethod::DictationSetMicrophone(_)
            | AppMethod::DictationMicrophoneAccessReq(_)
            | AppMethod::DictationStart(_)
            | AppMethod::DictationStop(_)
            | AppMethod::DictationCancel(_)) => i.dictation.call(m).await,
            AppMethod::HostsList(_) => {
                let profiles = i.profiles.lock().unwrap().clone();
                let statuses = profiles
                    .iter()
                    .filter_map(|p| i.host(&p.id).map(|rt| HostStatusEntry { host_id: p.id.clone(), status: rt.status() }))
                    .collect();
                to_value(&HostsListResult { profiles, statuses })
            }
            AppMethod::HostsSave(HostSaveParams { profile, secrets: update }) => {
                let p = validate_profile(profile, &i.cfg.platform_name)?;
                // Secrets first: a connect this save starts must find them.
                let saved = i.secrets.get(&p.id).await?;
                let next = secrets::merged(saved.clone(), update, &p);
                check_secrets(&p, &next).await?;
                i.secrets.put(&p.id, next).await?;
                let previous = {
                    let mut profiles = i.profiles.lock().unwrap();
                    match profiles.iter_mut().find(|x| x.id == p.id) {
                        Some(x) => Some(std::mem::replace(x, p.clone())),
                        None => {
                            profiles.push(p.clone());
                            None
                        }
                    }
                };
                if let Err(e) = i.save_profiles().await {
                    // Roll back the in-memory change and the secrets.
                    {
                        let mut profiles = i.profiles.lock().unwrap();
                        match &previous {
                            Some(old) => {
                                if let Some(x) = profiles.iter_mut().find(|x| x.id == p.id) {
                                    *x = old.clone();
                                }
                            }
                            None => profiles.retain(|x| x.id != p.id),
                        }
                    }
                    if let Err(se) = i.secrets.put(&p.id, saved).await {
                        log::error!("host {}: restoring its sign-in secrets failed: {}", p.id, se.message);
                    }
                    return Err(e);
                }
                i.emit_profiles();
                forward::profiles_changed(i);
                match previous {
                    None => {
                        let rt = self.spawn_host(&p.id, None);
                        {
                            let _g = i.emit_lock.lock().unwrap();
                            i.send(AppEvent::HostStatus { host_id: p.id.clone(), status: rt.status() });
                        }
                        if p.auto_connect && p.kind != HostKind::Demo {
                            self.send_cmd(&p.id, ConnCmd::Connect);
                        }
                    }
                    Some(old) => {
                        let rt = i.host(&p.id);
                        if conn_key(&old) != conn_key(&p) && rt.is_some_and(|rt| rt.wanted.load(Ordering::SeqCst)) {
                            if p.kind == HostKind::Demo {
                                self.send_cmd(&p.id, ConnCmd::Disconnect);
                            } else {
                                self.send_cmd(&p.id, ConnCmd::Reconnect);
                            }
                        }
                    }
                }
                to_value(&p)
            }
            AppMethod::HostsRemove(r) => {
                if i.profile(&r.host_id).is_none() {
                    return Err(not_found_host(&r.host_id));
                }
                // Secrets go first, so a removed host never leaves them behind.
                i.secrets.put(&r.host_id, HostSecrets::default()).await?;
                let existed = {
                    let mut profiles = i.profiles.lock().unwrap();
                    let n = profiles.len();
                    profiles.retain(|p| p.id != r.host_id);
                    profiles.len() != n
                };
                if !existed {
                    return Err(not_found_host(&r.host_id));
                }
                i.save_profiles().await?;
                let rt = i.hosts.lock().unwrap().remove(&r.host_id);
                let task = i.tasks.lock().unwrap().remove(&r.host_id);
                if let Some(rt) = rt {
                    i.close_notifications(&rt);
                    let _ = rt.cmd.send(ConnCmd::Shutdown);
                }
                if let Some(t) = task {
                    let _ = tokio::time::timeout(Duration::from_secs(5), t).await;
                }
                let _ = tokio::fs::remove_file(i.cache_path(&r.host_id)).await;
                i.session_cache.remove_host(&r.host_id).await;
                forward::host_removed(i, &r.host_id).await;
                if i.tunnels.close_host(&r.host_id) {
                    i.emit_tunnels();
                }
                i.emit_profiles();
                i.refresh_badge();
                to_value(&Empty {})
            }
            AppMethod::HostsConnect(r) => {
                let p = i.profile(&r.host_id).ok_or_else(|| not_found_host(&r.host_id))?;
                if p.kind == HostKind::Demo {
                    return Err(ApiError::new("unsupported", "demo hosts are simulated by the frontend"));
                }
                self.send_cmd(&r.host_id, ConnCmd::Connect);
                to_value(&Empty {})
            }
            AppMethod::HostsDisconnect(r) => {
                let rt = i.host(&r.host_id).ok_or_else(|| not_found_host(&r.host_id))?;
                let _ = rt.cmd.send(ConnCmd::Disconnect);
                if i.tunnels.close_host(&r.host_id) {
                    i.emit_tunnels();
                }
                to_value(&Empty {})
            }
            AppMethod::HostsTrustKey(r) => {
                let rt = i.host(&r.host_id).ok_or_else(|| not_found_host(&r.host_id))?;
                rt.approve_host_key(&r.fingerprint)?;
                self.send_cmd(&r.host_id, ConnCmd::Connect);
                to_value(&Empty {})
            }
            AppMethod::HostsTest(HostSaveParams { profile, secrets: trial }) => {
                let p = validate_profile(profile, &i.cfg.platform_name)?;
                // Secrets typed in the editor, over the saved ones of the same host.
                let s = secrets::merged(i.secrets.get(&p.id).await?, trial, &p);
                to_value(&crate::diag::run(i, p, s).await)
            }
            AppMethod::HostsSecretStatus(r) => {
                if i.profile(&r.host_id).is_none() {
                    return Err(not_found_host(&r.host_id));
                }
                to_value(&secrets::status(&i.secrets.get(&r.host_id).await?))
            }
            AppMethod::WslDistros(_) => {
                let distros = tf_transport::list_distros().await.map_err(ApiError::from)?;
                to_value(&WslDistrosResult { distros })
            }
            AppMethod::SettingsGet(_) => to_value(&i.settings()),
            AppMethod::SettingsSet(s) => {
                let mut s = validate(s)?;
                if s.device_name.is_empty() {
                    s.device_name = i.platform.device_name();
                }
                i.store_settings(s.clone()).await?;
                // The default tailnet name follows the device name.
                tailnet::publish(i);
                to_value(&s)
            }
            AppMethod::TailnetStatusReq(_) if i.tailnet.available() => to_value(&i.tailnet.status(&i.device_name())),
            AppMethod::TailnetSignIn(p) if i.tailnet.available() => to_value(&tailnet::sign_in(i, p).await?),
            AppMethod::TailnetSignOut(_) if i.tailnet.available() => to_value(&tailnet::sign_out(i).await?),
            AppMethod::TailnetSetDeviceName(p) if i.tailnet.available() => to_value(&tailnet::set_device_name(i, &p.device_name).await?),
            AppMethod::TailnetStatusReq(_) | AppMethod::TailnetSignIn(_) | AppMethod::TailnetSignOut(_) | AppMethod::TailnetSetDeviceName(_) => {
                Err(ApiError::new("unsupported", "Tailscale in TeleFlock is only available in the Android app"))
            }
            AppMethod::TunnelOpen(p) => {
                let rt = i.host(&p.host_id).ok_or_else(|| not_found_host(&p.host_id))?;
                let weak = Arc::downgrade(i);
                // A sign-in tunnel that closes by itself (its sign-in ended on the host, or its lease ran out) tells the app.
                let closed = move || {
                    if let Some(i) = weak.upgrade() {
                        i.emit_tunnels();
                    }
                };
                let info = i.tunnels.open(&rt, p, closed).await?;
                i.emit_tunnels();
                to_value(&info)
            }
            AppMethod::TunnelClose(r) => {
                if !i.tunnels.close(&r.tunnel_id) {
                    return Err(ApiError::new("not_found", format!("unknown tunnel `{}`", r.tunnel_id)));
                }
                i.emit_tunnels();
                to_value(&Empty {})
            }
            AppMethod::TunnelList(_) => to_value(&TunnelListResult { tunnels: i.tunnels.list() }),
            AppMethod::ForwardListReq(_) => to_value(&forward::list(i)),
            AppMethod::ForwardSave(p) => to_value(&forward::save(i, p.rule).await?),
            AppMethod::ForwardRemove(p) => to_value(&forward::remove(i, &p.id).await?),
            AppMethod::ForwardStop(p) => to_value(&forward::stop(i, &p.stream_id)?),
            m @ (AppMethod::BrowserStatusReq(_)
            | AppMethod::BrowserStart(_)
            | AppMethod::BrowserStop(_)
            | AppMethod::BrowserAttach(_)
            | AppMethod::BrowserDetach(_)
            | AppMethod::BrowserAnswer(_)
            | AppMethod::BrowserConfigReq(_)
            | AppMethod::BrowserConfigSet(_)
            | AppMethod::BrowserInstallEngine(_)
            | AppMethod::BrowserCancelInstall(_)
            | AppMethod::BrowserClearData(_)
            | AppMethod::BrowserStageFile(_)
            | AppMethod::BrowserRevealDownload(_)
            | AppMethod::BrowserRevealProfile(_)
            | AppMethod::BrowserTakeOver(_)
            | AppMethod::BrowserHandBack(_)
            | AppMethod::BrowserLendTab(_)
            | AppMethod::BrowserLockTab(_)
            | AppMethod::BrowserExtensionsReq(_)
            | AppMethod::BrowserExtensionInspect(_)
            | AppMethod::BrowserExtensionAdd(_)
            | AppMethod::BrowserExtensionRemove(_)
            | AppMethod::BrowserExtensionKeep(_)
            | AppMethod::BrowserExtensionAction(_)) => crate::browser::call(i, m).await,
            m @ (AppMethod::RecordingStart(_)
            | AppMethod::RecordingAppend(_)
            | AppMethod::RecordingPause(_)
            | AppMethod::RecordingResume(_)
            | AppMethod::RecordingStop(_)
            | AppMethod::RecordingListReq(_)
            | AppMethod::RecordingGet(_)
            | AppMethod::RecordingFrameReq(_)
            | AppMethod::RecordingRead(_)
            | AppMethod::RecordingUpdate(_)
            | AppMethod::RecordingRender(_)
            | AppMethod::RecordingRelease(_)
            | AppMethod::RecordingTranscribe(_)
            | AppMethod::RecordingDelete(_)) => i.recordings.call(m).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::fixtures::*;

    #[derive(Default)]
    pub(crate) struct TestPlatform {
        /// What `in_front` answers.
        pub front: Mutex<Option<bool>>,
        pub notified: Mutex<Vec<(Option<String>, Notification, NotifyStyle)>>,
        /// `(host_id, notification_id)` per `retract` call.
        pub retracted: Mutex<Vec<(String, String)>>,
        pub badges: Mutex<Vec<BadgeState>>,
        pub keep_posted: Mutex<Vec<bool>>,
    }
    impl TestPlatform {
        fn take_retracted(&self) -> Vec<String> {
            std::mem::take(&mut *self.retracted.lock().unwrap()).into_iter().map(|(_, id)| id).collect()
        }
    }
    impl Platform for TestPlatform {
        fn notify(&self, host: Option<&HostProfile>, n: &Notification, style: NotifyStyle) {
            self.notified.lock().unwrap().push((host.map(|h| h.id.clone()), n.clone(), style));
        }
        fn retract(&self, host_id: &str, n: &Notification) {
            self.retracted.lock().unwrap().push((host_id.to_string(), n.id.clone()));
        }
        fn open_external(&self, _: &str) -> Result<(), ApiError> {
            Ok(())
        }
        fn set_keep_posted(&self, on: bool) {
            self.keep_posted.lock().unwrap().push(on);
        }
        fn set_badge(&self, b: BadgeState) {
            self.badges.lock().unwrap().push(b);
        }
        fn in_front(&self) -> Option<bool> {
            *self.front.lock().unwrap()
        }
        fn device_name(&self) -> String {
            "test-device".into()
        }
    }

    fn cfg(dir: &Path) -> EngineConfig {
        EngineConfig {
            data_dir: dir.to_path_buf(),
            platform_name: "linux".into(),
            client_app: "teleflock-test".into(),
            version: "0.0.0".into(),
            hostd_bins_override: None,
        }
    }

    fn profile(kind: HostKind) -> HostProfile {
        HostProfile {
            id: String::new(),
            name: " Lab ".into(),
            kind,
            address: None,
            user: None,
            port: None,
            auth: None,
            key_path: None,
            distro: None,
            herdr_session: "".into(),
            color: None,
            auto_connect: false,
            relay_port: None,
            group: None,
            preference: None,
        }
    }

    /// Opening a notification shows the host page its `open:<page>` action names (the idle-shells
    /// summary), the presented document its `open:presented/…` action names in its agent's
    /// session, else its agent; an answer action never names a page or a document.
    #[test]
    fn open_routes_to_the_named_page() {
        let action = |id: &str, answer: Option<Answer>| tf_proto::NotifyAction { id: id.into(), label: "x".into(), answer };
        let n = |agent: &str, actions: Vec<tf_proto::NotifyAction>| Notification {
            id: "n1".into(),
            at: 0,
            kind: NotifyKind::Info,
            agent_id: agent.into(),
            title: "Closed 4 idle shells".into(),
            body: String::new(),
            request_id: None,
            actions,
            waits: None,
        };
        let shells = n("", vec![action("open:idleShells", None)]);
        assert_eq!(open_event("lab", &shells), AppEvent::OpenPage { host_id: "lab".into(), page: tf_proto::HostPage::IdleShells, notification_id: Some("n1".into()) });
        // A decision decide for me made: the Inbox, at that decision.
        let decided = n("a1", vec![action("open:decisions", None)]);
        assert_eq!(open_event("lab", &decided), AppEvent::OpenPage { host_id: "lab".into(), page: tf_proto::HostPage::Decisions, notification_id: Some("n1".into()) });
        assert_eq!(open_event("lab", &n("a1", vec![])), AppEvent::OpenAgent { host_id: "lab".into(), agent_id: "a1".into() });
        let answer = Answer { choices: vec!["y".into()], text: None, cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None };
        assert_eq!(open_event("lab", &n("a1", vec![action("open:idleShells", Some(answer)), action("open:other", None)])), AppEvent::OpenAgent { host_id: "lab".into(), agent_id: "a1".into() });
        // A document the agent presented: its session, showing that version.
        let presented = n("a1", vec![tf_proto::NotifyAction::open_presented("presented/q3-report-v2.html")]);
        assert_eq!(
            open_event("lab", &presented),
            AppEvent::OpenPresented { host_id: "lab".into(), agent_id: "a1".into(), name: "presented/q3-report-v2.html".into() }
        );
        assert_eq!(open_event("lab", &n("", vec![action("open:presented/x-v1.md", None)])), AppEvent::OpenAgent { host_id: "lab".into(), agent_id: String::new() }, "no agent, no session");
    }

    #[test]
    fn profile_validation() {
        let p = validate_profile(profile(HostKind::Local), "linux").unwrap();
        assert!(p.id.starts_with("h_"));
        assert_eq!(p.name, "Lab");
        assert_eq!(p.herdr_session, "default");
        assert_eq!(validate_profile(profile(HostKind::TailscaleSsh), "android").unwrap_err().code, "invalid_params");
        assert_eq!(validate_profile(profile(HostKind::Local), "android").unwrap_err().code, "unsupported");
        assert_eq!(validate_profile(profile(HostKind::Wsl), "linux").unwrap_err().code, "unsupported");
        let mut w = profile(HostKind::Wsl);
        w.distro = Some("Ubuntu".into());
        assert!(validate_profile(w, "windows").is_ok());
        let mut bad = profile(HostKind::Local);
        bad.herdr_session = "a b".into();
        assert!(validate_profile(bad, "linux").is_err());
        let mut g = profile(HostKind::Local);
        g.group = Some("  build   farm ".into());
        assert_eq!(validate_profile(g, "linux").unwrap().group.as_deref(), Some("build farm"));
        let mut g = profile(HostKind::Local);
        g.group = Some("   ".into());
        assert_eq!(validate_profile(g, "linux").unwrap().group, None);
        let mut g = profile(HostKind::Local);
        g.group = Some("x".repeat(100));
        assert_eq!(validate_profile(g, "linux").unwrap().group.map(|s| s.chars().count()), Some(MAX_GROUP_LEN));
        // Auto's preference: normal is kept as absent, and a known value only on a host in a group.
        use HostPreferenceValue::{Known, Unknown};
        let pref = |group: Option<&str>, preference: HostPreferenceValue| {
            let mut p = profile(HostKind::Local);
            p.group = group.map(Into::into);
            p.preference = Some(preference);
            validate_profile(p, "linux").unwrap().preference
        };
        assert_eq!(pref(Some("farm"), Known(HostPreference::Prefer)), Some(Known(HostPreference::Prefer)));
        assert_eq!(pref(Some("farm"), Known(HostPreference::ManualOnly)), Some(Known(HostPreference::ManualOnly)));
        assert_eq!(pref(Some("farm"), Known(HostPreference::Normal)), None);
        assert_eq!(pref(Some("   "), Known(HostPreference::LessOften)), None, "a blank group is no group");
        assert_eq!(pref(None, Known(HostPreference::Prefer)), None);
        // A newer app's value is kept as written, group or not, whatever JSON it is.
        assert_eq!(pref(Some("farm"), Unknown("sometimes".into())), Some(Unknown("sometimes".into())));
        assert_eq!(pref(None, Unknown("sometimes".into())), Some(Unknown("sometimes".into())));
        let weighted = serde_json::json!({ "mode": "weighted", "weight": 0.25 });
        assert_eq!(pref(Some("farm"), Unknown(weighted.clone())), Some(Unknown(weighted)));
        assert_eq!(pref(None, Unknown(3.into())), Some(Unknown(3.into())));
    }

    /// `hosts.json` of apps before 0.10.0 loads as written (no preference: every host normal), and
    /// saving one host leaves the others' entries as they were. A newer app's file loads as written
    /// too, a preference this build does not know included (a string or an object), and keeps it
    /// through saves here, so a downgrade and an upgrade round-trip it.
    #[tokio::test]
    async fn hosts_json_of_older_apps_loads_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let older = serde_json::json!({ "profiles": [
            { "id": "forge-k2j9d", "name": "forge", "kind": "tailscaleSsh", "address": "forge", "port": 22, "herdrSession": "default",
              "color": "#a99cc2", "autoConnect": false, "group": "build farm" },
            { "id": "studio-x1", "name": "studio-pc", "kind": "tailscaleSsh", "address": "100.64.0.7", "user": "aron", "port": 2222,
              "auth": "key", "keyPath": "~/.ssh/id_ed25519", "herdrSession": "work", "color": "#86b3aa", "autoConnect": false,
              "relayPort": 47467, "group": "build farm" },
            { "id": "lab", "name": "Lab", "kind": "local", "herdrSession": "default", "autoConnect": false }
        ]});
        std::fs::write(dir.path().join("hosts.json"), serde_json::to_vec_pretty(&older).unwrap()).unwrap();
        let platform = Arc::new(TestPlatform::default());
        let (engine, _rx) = Engine::start(cfg(dir.path()), platform.clone()).await;
        let list = engine.call(None, "hosts.list", serde_json::json!({})).await.unwrap();
        assert_eq!(list["profiles"], older["profiles"]);

        // Preferring forge rewrites the file with forge's preference and the others untouched.
        let mut forge = older["profiles"][0].clone();
        forge["preference"] = "prefer".into();
        engine.call(None, "hosts.save", forge.clone()).await.unwrap();
        let file: Value = serde_json::from_slice(&std::fs::read(dir.path().join("hosts.json")).unwrap()).unwrap();
        assert_eq!(file["profiles"], serde_json::json!([forge, older["profiles"][1], older["profiles"][2]]));
        engine.shutdown().await;
        drop(engine);

        // A newer app's file loads as written: preferences this build does not know (a string, an
        // object: neither fails the file), a value outside a group, an explicit `normal`.
        let mut newer = older.clone();
        newer["profiles"][0]["preference"] = "sometimes".into();
        newer["profiles"][1]["preference"] = serde_json::json!({ "weights": [2, 1] });
        newer["profiles"][2]["preference"] = "lessOften".into();
        newer["profiles"].as_array_mut().unwrap().push(serde_json::json!({ "id": "nas-7", "name": "nas", "kind": "tailscaleSsh", "address": "nas",
            "herdrSession": "default", "autoConnect": false, "group": "build farm", "preference": "normal" }));
        std::fs::write(dir.path().join("hosts.json"), serde_json::to_vec(&newer).unwrap()).unwrap();
        let (engine, _rx) = Engine::start(cfg(dir.path()), platform).await;
        let list = engine.call(None, "hosts.list", serde_json::json!({})).await.unwrap();
        assert_eq!(list["profiles"], newer["profiles"]);
        let saved = || serde_json::from_slice::<Value>(&std::fs::read(dir.path().join("hosts.json")).unwrap()).unwrap()["profiles"].clone();
        // Saving another host keeps them; forge saved as the editor sends it back keeps its unknown value.
        let mut studio = newer["profiles"][1].clone();
        studio["name"] = "studio".into();
        engine.call(None, "hosts.save", studio).await.unwrap();
        assert_eq!(saved()[1]["preference"], newer["profiles"][1]["preference"], "an object comes back as written");
        assert_eq!(saved()[0], newer["profiles"][0]);
        assert_eq!(saved()[2], newer["profiles"][2]);
        assert_eq!(saved()[3], newer["profiles"][3]);
        engine.call(None, "hosts.save", newer["profiles"][0].clone()).await.unwrap();
        assert_eq!(saved()[0]["preference"], "sometimes");
    }

    /// Coming back checks only links the host has been quiet on (a live one hears a pong every
    /// 15 s), a network change every link, and each gets 15 s; only a phone's link quiet for so long
    /// that tf-hostd dropped it gets 5 s.
    #[test]
    fn resume_checks() {
        let s = Duration::from_secs;
        assert_eq!(resume_check(Resume::Focus, s(0)), None);
        assert_eq!(resume_check(Resume::Focus, Duration::from_millis(19_999)), None);
        assert_eq!(resume_check(Resume::Focus, s(20)), Some(s(15)));
        assert_eq!(resume_check(Resume::Focus, s(600)), Some(s(15)));
        assert_eq!(resume_check(Resume::Foreground, s(0)), None);
        assert_eq!(resume_check(Resume::Foreground, s(20)), Some(s(15)));
        assert_eq!(resume_check(Resume::Network, s(0)), Some(s(15)));
        for why in [Resume::Foreground, Resume::Network] {
            assert_eq!(resume_check(why, s(44)), Some(s(15)));
            assert_eq!(resume_check(why, s(45)), Some(s(5)));
        }
    }

    /// The state cache is compact JSON, written when the state changed; health samples alone
    /// (every few seconds while connected) never cause a write.
    #[tokio::test]
    async fn cache_skips_health_only_patches() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, _platform, rt, _rx) = notify_host(dir.path()).await;
        let i = &engine.inner;
        let saved = || std::fs::read_to_string(i.cache_path("lab")).unwrap();
        i.apply_snapshot(&rt, 1, host_state());
        i.flush_cache(&rt).await;
        let first = saved();
        assert!(!first.contains('\n'), "compact: {first}");
        let health = tf_proto::HostHealth {
            at: 1,
            cpu_pct: 3.0,
            cores: 8,
            load1: 0.1,
            mem_used: 1,
            mem_total: 2,
            disk_free: 1,
            disk_total: 2,
            uptime_s: 9,
            disks: Vec::new(),
            swap_used: None,
            swap_total: None,
            io_wait: None,
            net_down: None,
            net_up: None,
            cpu_temp: None,
            agents: Vec::new(),
        };
        i.apply_patch(&rt, 2, vec![StatePatch::Health { health }]);
        i.flush_cache(&rt).await;
        assert_eq!(saved(), first, "a health sample alone is not written");
        i.apply_patch(&rt, 3, vec![StatePatch::Agent { id: "a1".into(), value: Some(agent("a1", tf_proto::Column::Running)) }]);
        i.flush_cache(&rt).await;
        let rec: CacheRecord = serde_json::from_str(&saved()).unwrap();
        assert_eq!((rec.rev, rec.state.agents.len()), (3, 1));
        assert!(rec.state.health.is_some(), "the health sample rides along with the next real change");
    }

    /// After an app restart, while the host is not online yet (connecting, deploying tf-hostd),
    /// a session the cache holds opens from it at once: the agent's session per the cached host
    /// state, its rows, no controls (each needs the host). Older rows the mirror holds page in,
    /// and a close needs no host either. A session nothing is held of still needs the host.
    #[tokio::test]
    async fn cached_sessions_open_while_the_host_is_offline() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, _platform, rt, mut rx) = notify_host(dir.path()).await;
        // The host state cached by the last run (not live), naming the agent's omp session.
        let mut cached = agent("a1", tf_proto::Column::Review);
        cached.omp = Some(
            serde_json::from_value(serde_json::json!({
                "sessionId": "s1", "link": "live", "bridge": true, "fast": false, "mode": "normal", "queue": { "steering": [], "followUp": [] }
            }))
            .unwrap(),
        );
        let mut st = host_state();
        st.agents = vec![cached, agent("a2", tf_proto::Column::Review)];
        rt.view.lock().unwrap().state = Some((7, st));
        let rows = (0..300).map(|i| crate::sessions::tests::user(&format!("u{i}"), "x")).collect();
        engine.inner.session_cache.store("lab", crate::session_cache::Saved::of(&crate::sessions::tests::data("s1", rows))).await;

        let open = serde_json::json!({ "agentId": "a1", "limit": 200 });
        let copy: tf_proto::SessionSnapshot = serde_json::from_value(engine.call(Some("lab"), "session.open", open).await.unwrap()).unwrap();
        assert_eq!(copy.items.len(), 200);
        assert_eq!((copy.items[0].id(), copy.items[199].id(), copy.cursor.as_deref()), ("u100", "u299", Some("u100")));
        assert!(!copy.meta.caps.prompt && !copy.meta.caps.model && copy.ui.is_none(), "no controls: {:?}", copy.meta.caps);
        let page = engine.call(Some("lab"), "session.history", serde_json::json!({ "agentId": "a1", "cursor": "u100", "limit": 50 })).await.unwrap();
        let page: tf_proto::HistoryPage = serde_json::from_value(page).unwrap();
        assert_eq!((page.items.len(), page.items[0].id(), page.cursor.as_deref()), (50, "u50", Some("u50")));
        engine.call(Some("lab"), "session.close", serde_json::json!({ "agentId": "a1" })).await.unwrap();
        assert!(!crate::sessions::tests::wanted(&rt.sessions, "a1"), "closed: not opened again once the host is online");
        let e = engine.call(Some("lab"), "session.open", serde_json::json!({ "agentId": "a2" })).await.unwrap_err();
        assert_eq!(e.code, "not_connected");
        // The copy is the open's answer; nothing else reached the UI.
        assert!(std::iter::from_fn(|| rx.try_recv().ok()).all(|e| !matches!(e, AppEvent::Session { .. })));
    }

    /// The self-heal's "host state says the turn ended" (`AgentHint::finished`): the card in
    /// review or done and hostd's own copy idle, from a live host. A card that sits in review
    /// while hostd still has a tool open or a reply streaming (herdr without omp's integration
    /// never sees omp working) does not count, nor does cached state from before the link.
    #[tokio::test]
    async fn the_heal_hears_a_turn_ended_from_live_host_state() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, _platform, rt, _rx) = notify_host(dir.path()).await;
        let host = session_host(&engine.inner, &rt);
        let finished = |a: tf_proto::Agent| {
            let mut st = host_state();
            st.agents = vec![a];
            engine.inner.apply_snapshot(&rt, 1, st);
            host.agent("a1").finished
        };
        let tool = tf_proto::ActiveTool { name: "wait".into(), label: "wait".into(), started_at: 1 };
        let mut at_work = agent("a1", tf_proto::Column::Review);
        at_work.live.tool = Some(tool);
        assert!(!finished(at_work), "hostd still has the `wait` open");
        let mut streaming = agent("a1", tf_proto::Column::Done);
        streaming.live.streaming = true;
        assert!(!finished(streaming));
        assert!(!finished(agent("a1", tf_proto::Column::Running)));
        assert!(!finished(agent("a1", tf_proto::Column::Needs)));
        assert!(finished(agent("a1", tf_proto::Column::Review)));
        assert!(finished(agent("a1", tf_proto::Column::Done)));
        rt.view.lock().unwrap().live = false;
        assert!(!host.agent("a1").finished, "cached state, not the host's word");
    }

    #[tokio::test]
    async fn app_methods_persist_and_replay() {
        let dir = tempfile::tempdir().unwrap();
        let platform = Arc::new(TestPlatform::default());
        let (engine, mut rx) = Engine::start(cfg(dir.path()), platform.clone()).await;
        assert!(matches!(rx.recv().await.unwrap(), AppEvent::Profiles { ref profiles } if profiles.is_empty()));
        assert!(matches!(rx.recv().await.unwrap(), AppEvent::Settings { ref settings } if settings.device_name == "test-device"));

        let info = engine.call(None, "app.info", serde_json::json!({})).await.unwrap();
        assert_eq!(info["capabilities"]["local"], true);
        assert_eq!(info["capabilities"]["wsl"], false);

        let saved = engine.call(None, "hosts.save", to_value(&profile(HostKind::Local)).unwrap()).await.unwrap();
        let id = saved["id"].as_str().unwrap().to_string();
        let list = engine.call(None, "hosts.list", serde_json::json!({})).await.unwrap();
        assert_eq!(list["profiles"][0]["name"], "Lab");
        assert_eq!(list["statuses"][0]["status"]["phase"], "idle");

        let mut s = default_settings("me".into());
        s.quiet_start = Some("22:00".into());
        s.quiet_end = Some("7:00".into());
        let r = engine.call(None, "settings.set", to_value(&s).unwrap()).await.unwrap();
        assert_eq!(r["quietEnd"], "07:00");
        assert_eq!(engine.call(None, "settings.get", serde_json::json!({})).await.unwrap()["deviceName"], "me");

        // Host methods need a connected host.
        let e = engine.call(Some(&id), "fs.home", serde_json::json!({})).await.unwrap_err();
        assert_eq!(e.code, "not_connected");
        assert_eq!(engine.call(None, "fs.home", serde_json::json!({})).await.unwrap_err().code, "invalid_params");
        assert_eq!(engine.call(None, "nope", serde_json::json!({})).await.unwrap_err().code, "unknown_method");
        assert_eq!(engine.call(Some("x"), "fs.home", serde_json::json!({})).await.unwrap_err().code, "not_found");
        let e = engine.call(None, "tunnel.open", serde_json::json!({"hostId": id, "port": 8080})).await.unwrap_err();
        assert_eq!(e.code, "not_connected");

        // Cached state is replayed as a (stale) snapshot after a restart.
        let mut st = host_state();
        st.agents.push(agent("a1", tf_proto::Column::Needs));
        write_json(
            &dir.path().join("cache").join(format!("{id}.json")),
            &CacheRecord { rev: 42, saved_at: 1, state: st },
        )
        .await
        .unwrap();
        engine.shutdown().await;
        drop(engine);

        let (engine2, _rx2) = Engine::start(cfg(dir.path()), platform.clone()).await;
        let (replay, _rx3) = engine2.subscribe_with_replay();
        let kinds: Vec<String> =
            replay.iter().map(|e| serde_json::to_value(e).unwrap()["type"].as_str().unwrap().to_string()).collect();
        // On-device dictation (feature `voice`, on in the desktop app and in workspace builds) adds its state.
        let mut want = vec!["profiles", "settings", "tunnels", "forwards", "browser"];
        if cfg!(feature = "voice") {
            want.push("dictation");
        }
        want.extend(["hostStatus", "hostSnapshot"]);
        assert_eq!(kinds, want);
        assert!(matches!(&replay[1], AppEvent::Settings { settings } if settings.quiet_start.as_deref() == Some("22:00")));
        assert!(matches!(&replay[3], AppEvent::Forwards { forwards } if forwards.rules.is_empty()));
        let n = replay.len();
        assert!(matches!(&replay[n - 2], AppEvent::HostStatus { status, .. } if status.phase == ConnPhase::Idle));
        assert!(matches!(&replay[n - 1], AppEvent::HostSnapshot { rev: 42, state, .. } if state.agents.len() == 1));

        engine2.call(None, "hosts.remove", serde_json::json!({"hostId": id})).await.unwrap();
        assert!(!dir.path().join("cache").join(format!("{id}.json")).exists());
        let list = engine2.call(None, "hosts.list", serde_json::json!({})).await.unwrap();
        assert!(list["profiles"].as_array().unwrap().is_empty());
    }

    async fn wait_event(
        rx: &mut broadcast::Receiver<AppEvent>,
        seen: &mut Vec<AppEvent>,
        pred: impl Fn(&AppEvent) -> bool,
    ) -> AppEvent {
        loop {
            let ev = tokio::time::timeout(Duration::from_secs(20), rx.recv())
                .await
                .unwrap_or_else(|_| panic!("timed out; seen: {seen:#?}"))
                .unwrap();
            seen.push(ev.clone());
            if pred(&ev) {
                return ev;
            }
        }
    }

    /// [`wait_event`], unless `seen` already holds a match: events that do not depend on each
    /// other (the host's first snapshot and the notification it carries, the `online` status)
    /// reach the channel in either order, so one that came early is not waited for again.
    async fn wait_seen(rx: &mut broadcast::Receiver<AppEvent>, seen: &mut Vec<AppEvent>, pred: impl Fn(&AppEvent) -> bool) {
        if !seen.iter().any(&pred) {
            wait_event(rx, seen, pred).await;
        }
    }

    fn phase_is(ev: &AppEvent, phase: ConnPhase) -> bool {
        matches!(ev, AppEvent::HostStatus { status, .. } if status.phase == phase)
    }

    /// Full connection lifecycle over the real Local transport against a scripted tf-hostd:
    /// deploy, attach args, snapshot/notify passthrough, badge, requests, notification
    /// actions, crash → backoff → reconnect with session re-open, disconnect, cache.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connection_lifecycle_with_scripted_hostd() {
        let home = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        // SAFETY: the only test that reads TF_HOSTD_HOME; set before any task reads it.
        unsafe { std::env::set_var("TF_HOSTD_HOME", home.path()) };
        let script = include_str!("testdata/fake-tf-hostd.py")
            .replace("@VERSION@", &crate::deploy::expected_version_line());
        let bin = data.path().join("fake-tf-hostd");
        std::fs::write(&bin, script).unwrap();
        let mut st = host_state();
        let mut a = agent("a1", tf_proto::Column::Needs);
        a.needs = Some(tf_proto::NeedsYou {
            kind: NeedsKind::Ask,
            request_id: Some("r1".into()),
            since: 0,
            title: "Question".into(),
            question: "Proceed?".into(),
            detail: None,
            options: vec![],
            multi: false,
            allow_other: true,
            allow_chat: false,
            command: None,
            answerable: true,
            context: None,
            step: None,
            browser: false,
            secret: None,
        });
        st.agents.push(a);
        st.agents.push(agent("a2", tf_proto::Column::Running));
        std::fs::write(home.path().join("state.json"), serde_json::to_vec(&st).unwrap()).unwrap();

        let platform = Arc::new(TestPlatform::default());
        let mut c = cfg(data.path());
        c.hostd_bins_override = Some(bin);
        let (engine, mut rx) = Engine::start(c, platform.clone()).await;
        let mut p = profile(HostKind::Local);
        p.id = "lab".into();
        p.herdr_session = "tf-lab".into();
        p.relay_port = Some(47999);
        engine.call(None, "hosts.save", to_value(&p).unwrap()).await.unwrap();
        engine.call(None, "hosts.connect", serde_json::json!({"hostId": "lab"})).await.unwrap();

        let mut seen = Vec::new();
        wait_event(&mut rx, &mut seen, |e| phase_is(e, ConnPhase::Online)).await;
        let phases: Vec<ConnPhase> = seen
            .iter()
            .filter_map(|e| match e {
                AppEvent::HostStatus { status, .. } => Some(status.phase),
                _ => None,
            })
            .collect();
        let mut dedup = phases.clone();
        dedup.dedup();
        assert_eq!(
            dedup,
            [ConnPhase::Idle, ConnPhase::Connecting, ConnPhase::Deploying, ConnPhase::Starting, ConnPhase::Online]
        );
        wait_seen(&mut rx, &mut seen, |e| matches!(e, AppEvent::HostSnapshot { rev: 1, state, .. } if state.agents.len() == 2)).await;
        wait_seen(&mut rx, &mut seen, |e| matches!(e, AppEvent::Notify { .. })).await;
        let log = std::fs::read_to_string(home.path().join("attach.log")).unwrap();
        assert_eq!(log.trim(), "attach --session tf-lab --relay-port 47999 --replace");
        assert!(std::fs::read_to_string(home.path().join("omp-overlay.yml")).unwrap().contains("127.0.0.1:47999"));
        assert!(home.path().join("ext/teleflock-bridge.ts").is_file());
        for _ in 0..50 {
            if !platform.notified.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        {
            let n = platform.notified.lock().unwrap();
            assert_eq!(n.len(), 1);
            assert_eq!(n[0].0.as_deref(), Some("lab"));
            assert!(n[0].2.reply, "ask with allowOther offers inline reply");
        }
        assert_eq!(platform.badges.lock().unwrap().last(), Some(&BadgeState { needs: 1, running: 1 }));

        // Tunnel through the Local transport to a loopback server.
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = server.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            while let Ok((mut s, _)) = server.accept().await {
                let _ = s.write_all(b"HTTP/1.0 200 OK\r\n\r\npreview").await;
            }
        });
        let tun = engine.call(None, "tunnel.open", serde_json::json!({"hostId": "lab", "port": port})).await.unwrap();
        let again = engine.call(None, "tunnel.open", serde_json::json!({"hostId": "lab", "port": port})).await.unwrap();
        assert_eq!(tun["tunnelId"], again["tunnelId"], "same target reuses the tunnel");
        wait_event(&mut rx, &mut seen, |e| matches!(e, AppEvent::Tunnels { tunnels } if tunnels.len() == 1)).await;
        let mut c = tokio::net::TcpStream::connect(("127.0.0.1", tun["localPort"].as_u64().unwrap() as u16)).await.unwrap();
        let mut body = String::new();
        tokio::io::AsyncReadExt::read_to_string(&mut c, &mut body).await.unwrap();
        assert!(body.ends_with("preview"), "{body}");
        engine.call(None, "tunnel.close", serde_json::json!({"tunnelId": tun["tunnelId"]})).await.unwrap();
        let list = engine.call(None, "tunnel.list", serde_json::json!({})).await.unwrap();
        assert!(list["tunnels"].as_array().unwrap().is_empty());
        // A sign-in's same-port tunnel to a host on this device would forward the port to itself (the
        // browser's redirect then waits until it times out): refused, nothing left listening.
        let looped = engine.call(None, "tunnel.open", serde_json::json!({"hostId": "lab", "port": port, "localPort": port})).await.unwrap_err();
        assert_eq!(looped.code, "invalid_params", "{looped:?}");
        assert!(engine.call(None, "tunnel.list", serde_json::json!({})).await.unwrap()["tunnels"].as_array().unwrap().is_empty());

        // Requests.
        let home_dir = engine.call(Some("lab"), "fs.home", serde_json::json!({})).await.unwrap();
        assert_eq!(home_dir["path"], "/fake");
        engine.call(Some("lab"), "session.open", serde_json::json!({"agentId": "a1"})).await.unwrap();
        let term = serde_json::json!({"target": {"kind": "pane", "paneId": "w1:p1"}, "cols": 80, "rows": 24, "mode": "control", "takeover": false});
        engine.call(Some("lab"), "term.open", term).await.unwrap();
        engine.term_input("lab", "t1", "ls\r".into());

        // Notification action → agent.answer → patch removes the needs agent → badge drops, and
        // the request's notification is resolved everywhere: OS retracted, UI told.
        engine.notification_action("lab", "n1", Some("yes"), None).await.unwrap();
        wait_event(&mut rx, &mut seen, |e| matches!(e, AppEvent::HostPatch { rev: 2, .. })).await;
        wait_event(&mut rx, &mut seen, |e| matches!(e, AppEvent::NotifyDone { ids, resolved: true, .. } if ids == &["n1"])).await;
        assert_eq!(*platform.retracted.lock().unwrap(), [("lab".to_string(), "n1".to_string())]);
        assert_eq!(platform.badges.lock().unwrap().last(), Some(&BadgeState { needs: 0, running: 1 }));
        // A second tap on the (stale) button answers nothing.
        let e = engine.notification_action("lab", "n1", Some("yes"), None).await.unwrap_err();
        assert_eq!(e.code, "stale");
        engine.notification_action("lab", "n1", None, None).await.unwrap();
        wait_event(&mut rx, &mut seen, |e| matches!(e, AppEvent::OpenAgent { agent_id, .. } if agent_id == "a1")).await;
        assert_eq!(platform.retracted.lock().unwrap().len(), 1, "already retracted");

        // Crash: the request fails, the term closes, backoff, reconnect, session re-open.
        let e = engine.call(Some("lab"), "host.health", serde_json::json!({})).await.unwrap_err();
        assert_eq!(e.code, "not_connected");
        wait_event(&mut rx, &mut seen, |e| matches!(e, AppEvent::Term { term_id, ev: tf_proto::TermEvent::Closed { .. }, .. } if term_id == "t1")).await;
        let ev = wait_event(&mut rx, &mut seen, |e| phase_is(e, ConnPhase::Reconnecting)).await;
        let AppEvent::HostStatus { status, .. } = ev else { unreachable!() };
        assert_eq!(status.attempt, 1);
        assert!(status.next_retry_at.is_some());
        assert!(status.message.unwrap().contains("exiting on request"));
        // Dismissed in the OS meanwhile: a notification an earlier process of the app had posted.
        engine.notification_dismissed("lab", "n0");
        wait_event(&mut rx, &mut seen, |e| phase_is(e, ConnPhase::Online)).await;
        wait_event(&mut rx, &mut seen, |e| {
            matches!(e, AppEvent::Session { agent_id, ev: tf_proto::SessionEvent::Ended { .. }, .. } if agent_id == "a1")
        })
        .await;
        let log = std::fs::read_to_string(home.path().join("attach.log")).unwrap();
        assert_eq!(log.lines().count(), 2, "second attach without re-upload");
        // The host heard what was read meanwhile, and its notification, sent again, is no news.
        let requests = std::fs::read_to_string(home.path().join("requests.log")).unwrap();
        assert!(requests.lines().any(|l| l == r#"{"method": "notifyRead", "params": ["n0"]}"#), "{requests}");
        assert_eq!(seen.iter().filter(|e| matches!(e, AppEvent::Notify { .. })).count(), 1);

        // Webview reload (Tauri): page_closed releases the page's terminals at tf-hostd.
        let term = serde_json::json!({"target": {"kind": "pane", "paneId": "w1:p1"}, "cols": 80, "rows": 24, "mode": "control", "takeover": false});
        let opened = engine.call(Some("lab"), "term.open", term).await.unwrap();
        let tid = opened["termId"].as_str().unwrap().to_string();
        engine.page_closed();
        let closed = |home: &Path| {
            std::fs::read_to_string(home.join("requests.log")).unwrap_or_default().lines().any(|l| {
                let v: Value = serde_json::from_str(l).unwrap();
                v["method"] == "term.close" && v["params"]["termId"] == tid.as_str()
            })
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !closed(home.path()) && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(closed(home.path()), "page_closed sends term.close for {tid}");
        assert!(engine.inner.host("lab").unwrap().view.lock().unwrap().terms.is_empty());

        // Android, closed without Keep me posted: the link closes at once and the host waits,
        // still wanted; a network change in the background leaves it alone; opening the app
        // connects it again.
        engine.app_closed();
        let ev = wait_event(&mut rx, &mut seen, |e| phase_is(e, ConnPhase::Offline)).await;
        let AppEvent::HostStatus { status, .. } = ev else { unreachable!() };
        assert_eq!((status.message.as_deref(), status.paused), (Some(crate::conn::PAUSED), Some(true)));
        let rt = engine.inner.host("lab").unwrap();
        assert!(rt.wanted.load(Ordering::SeqCst) && rt.link().is_none());
        engine.resume(Resume::Network);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(rt.status().phase, ConnPhase::Offline, "parked hosts ignore network changes");
        engine.app_foreground(true);
        wait_event(&mut rx, &mut seen, |e| phase_is(e, ConnPhase::Online)).await;

        engine.call(None, "hosts.disconnect", serde_json::json!({"hostId": "lab"})).await.unwrap();
        wait_event(&mut rx, &mut seen, |e| phase_is(e, ConnPhase::Offline)).await;
        assert!(engine.call(Some("lab"), "fs.home", serde_json::json!({})).await.is_err());
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(data.path().join("cache/lab.json").is_file());
        engine.shutdown().await;
    }

    #[test]
    fn quiet_hours_across_now() {
        let mut s = default_settings("d".into());
        let now = local_minutes_now();
        let fmt = |m: u16| format!("{:02}:{:02}", (m % 1440) / 60, (m % 1440) % 60);
        s.quiet_start = Some(fmt(now + 1439));
        s.quiet_end = Some(fmt(now + 2));
        assert!(in_quiet_hours(&s, local_minutes_now()));
    }

    /// Muted agents still reach the UI (`AppEvent::Notify`) but never the OS (no toast, no sound).
    #[tokio::test]
    async fn muted_agents_skip_os_notifications() {
        let dir = tempfile::tempdir().unwrap();
        let platform = Arc::new(TestPlatform::default());
        let (engine, _rx) = Engine::start(cfg(dir.path()), platform.clone()).await;
        let mut s = default_settings("d".into());
        s.muted_agents = vec!["lab::a1".into()];
        engine.call(None, "settings.set", to_value(&s).unwrap()).await.unwrap();
        let mut rx = engine.subscribe();
        let (rt, _cmd) = HostRt::new("lab".into(), None);
        let note = |agent: &str| Notification {
            id: format!("n-{agent}"),
            at: 1,
            kind: NotifyKind::Finished,
            agent_id: agent.into(),
            title: "t".into(),
            body: "b".into(),
            request_id: None,
            actions: vec![],
            waits: None,
        };
        engine.inner.on_notify(&rt, note("a1"), None);
        engine.inner.on_notify(&rt, note("a2"), None);
        let ids: Vec<String> = (0..2)
            .map(|_| match rx.try_recv().unwrap() {
                AppEvent::Notify { host_id, notification, .. } if host_id == "lab" => notification.agent_id,
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(ids, ["a1", "a2"]);
        let os = platform.notified.lock().unwrap();
        assert_eq!(os.len(), 1);
        assert_eq!(os[0].1.agent_id, "a2");
        assert!(rt.find_notification("n-a1").is_some(), "muted notifications stay actionable");
    }

    /// While TeleFlock's window has the focus, the UI is told to alert and the OS gets nothing. It
    /// gets the notification as soon as anything says the user isn't looking at the window: another
    /// window is in front (even if the page missed it), the screen is locked, the page is gone.
    /// What wouldn't have reached the OS anyway isn't the UI's to announce.
    #[tokio::test]
    async fn in_front_the_app_alerts_instead_of_the_system() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let mut n = 0;
        let mut arrive = |agent: &str, alert: Option<bool>| {
            n += 1;
            engine.inner.on_notify(&rt, note(&format!("n{n}"), NotifyKind::Finished, agent, None), alert);
            let in_app = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|e| match e {
                AppEvent::Notify { in_app, .. } => Some(in_app),
                _ => None,
            });
            (std::mem::take(&mut *platform.notified.lock().unwrap()).len(), in_app.expect("the UI always hears of it"))
        };
        let page = |visible: bool, focused: bool| engine.inner.presence.lock().unwrap().ui = Some(UiPresence { visible, focused, input_at: None });
        let (system, app) = ((1, None), (0, Some(true)));

        assert_eq!(arrive("a1", None), system, "no page has reported yet");
        page(true, true);
        assert_eq!(arrive("a1", None), app);
        assert_eq!(arrive("a1", Some(true)), app, "routed here");
        assert_eq!(arrive("a1", Some(false)), (0, None), "routed to another device");
        page(true, false);
        assert_eq!(arrive("a1", None), system, "shown beside the window in use");
        page(true, true);
        *platform.front.lock().unwrap() = Some(false);
        assert_eq!(arrive("a1", None), system, "the system knows better than the page");
        *platform.front.lock().unwrap() = Some(true);
        assert_eq!(arrive("a1", None), app);
        engine.inner.presence.lock().unwrap().locked = Some(true);
        assert_eq!(arrive("a1", None), system, "a locked screen shows no window");
        engine.inner.presence.lock().unwrap().locked = Some(false);
        let mut s = engine.inner.settings();
        s.muted_agents = vec!["lab::a2".into()];
        engine.call(None, "settings.set", to_value(&s).unwrap()).await.unwrap();
        assert_eq!(arrive("a2", None), (0, None), "muted");
        engine.page_closed();
        assert_eq!(arrive("a1", None), system, "the page is reloading");

        // Escalated here after another device didn't react: the same rule, and once.
        for (id, shown, posted) in [("later1", true, 0), ("later2", false, 1)] {
            page(shown, shown);
            engine.inner.on_notify(&rt, note(id, NotifyKind::Finished, "a1", None), Some(false));
            for _ in 0..2 {
                engine.inner.on_notify_alert(&rt, id);
            }
            assert_eq!(std::mem::take(&mut *platform.notified.lock().unwrap()).len(), posted, "page shown: {shown}");
        }
    }

    /// `Notify` events received so far: (id, alert, in_app).
    fn told(rx: &mut broadcast::Receiver<AppEvent>) -> Vec<(String, Option<bool>, Option<bool>)> {
        std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|e| match e {
                AppEvent::Notify { notification, alert, in_app, .. } => Some((notification.id, alert, in_app)),
                _ => None,
            })
            .collect()
    }

    /// What a host sends again to an app that connects is listed once, without a toast or a sound,
    /// also on a device that doesn't share its presence. What was read here stays read. It alerts
    /// when the host picks this device for it, once.
    #[tokio::test]
    async fn what_the_app_missed_is_listed_quietly_and_once() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let posted = || std::mem::take(&mut *platform.notified.lock().unwrap()).into_iter().map(|(_, n, _)| n.id).collect::<Vec<_>>();
        for share in [true, false] {
            *engine.inner.rang_at.lock().unwrap() = 0;
            let mut s = engine.inner.settings();
            s.share_presence = Some(share);
            engine.call(None, "settings.set", to_value(&s).unwrap()).await.unwrap();
            let [question, done, live] = ["question", "done", "live"].map(|id| format!("{id}-{share}"));
            let missed = [note(&question, NotifyKind::Needs, "a1", None), note(&done, NotifyKind::Finished, "a2", None)];
            for n in &missed {
                engine.inner.on_missed(&rt, n.clone());
            }
            assert_eq!(told(&mut rx), [(question.clone(), Some(false), None), (done.clone(), Some(false), None)], "sharing: {share}");
            engine.call(None, "app.notifyRead", serde_json::json!({"hostId": "lab", "ids": [&done]})).await.unwrap();
            assert_eq!(self::done(&mut rx), [(vec![done.clone()], false)]);
            // Connected again: the host sends them again, the read one too if it didn't hear of it.
            for n in &missed {
                engine.inner.on_missed(&rt, n.clone());
            }
            engine.inner.on_notify_alert(&rt, &done);
            assert!(told(&mut rx).is_empty() && posted().is_empty(), "sharing: {share}");
            for _ in 0..2 {
                engine.inner.on_notify_alert(&rt, &question);
            }
            assert_eq!((told(&mut rx), posted()), (vec![(question.clone(), Some(true), None)], vec![question]));
            // One that alerted when it came doesn't when the host, which can't know, escalates it.
            engine.inner.on_notify(&rt, note(&live, NotifyKind::Needs, "a3", None), Some(share));
            engine.inner.on_notify_alert(&rt, &live);
            assert_eq!(posted(), [live], "sharing: {share}");
            told(&mut rx);
        }
    }

    /// Questions that reach a phone together ring once: the first, which a host sends for the one that
    /// waits longest. The others are entries of their own without a sound, whichever host they are
    /// from, and only listed while the app is in front. One a minute later rings by itself. Live ones
    /// keep to it on a phone, not on a computer; finished turns switched on there don't count.
    #[tokio::test]
    async fn questions_that_come_together_ring_once() {
        let dir = tempfile::tempdir().unwrap();
        let platform = Arc::new(TestPlatform::default());
        let (phone, _rx) = Engine::start(EngineConfig { platform_name: "android".into(), ..cfg(dir.path()) }, platform.clone()).await;
        let mut s = phone.inner.settings();
        s.notify_finished = true;
        s.muted_agents = vec!["lab::muted".into()];
        phone.call(None, "settings.set", to_value(&s).unwrap()).await.unwrap();
        let ((rt, _cmd), (other, _cmd2)) = (HostRt::new("lab".into(), None), HostRt::new("other".into(), None));
        let mut rx = phone.subscribe();
        // The agents the system notifications are about, and how they came.
        let posted = |p: &TestPlatform| -> Vec<String> {
            let how = |s: NotifyStyle| if s.silent { "hidden" } else if s.sound { "rings" } else { "silent" };
            std::mem::take(&mut *p.notified.lock().unwrap()).into_iter().map(|(_, n, s)| format!("{} {}", n.agent_id, how(s))).collect()
        };
        // Unseen elsewhere, or with this phone away: listed, then alerted for.
        let late = |i: &Inner, rt: &HostRt, agent: &str| {
            i.on_notify(rt, note(agent, NotifyKind::Needs, agent, None), Some(false));
            i.on_notify_alert(rt, agent);
        };
        let live = |i: &Inner, kind, agent: &str| i.on_notify(&rt, note(agent, kind, agent, None), Some(true));
        let a_minute_later = || *phone.inner.rang_at.lock().unwrap() -= 60_000;
        let mut alerted = || told(&mut rx).into_iter().filter(|(_, alert, _)| *alert == Some(true)).map(|(id, _, in_app)| (id, in_app)).collect::<Vec<_>>();
        let i = &phone.inner;

        for agent in ["muted", "a1", "a2", "a3"] {
            late(i, &rt, agent);
        }
        assert_eq!(posted(&platform), ["a1 rings", "a2 silent", "a3 silent"], "a muted agent takes nobody's turn");
        assert_eq!(alerted(), [("muted".into(), None), ("a1".into(), None)], "the page shows none of a muted agent");
        a_minute_later();
        late(i, &rt, "a4");
        late(i, &other, "b1");
        assert_eq!(posted(&platform), ["a4 rings", "b1 silent"]);
        alerted();

        a_minute_later();
        i.presence.lock().unwrap().ui = Some(UiPresence { visible: true, focused: true, input_at: None });
        late(i, &rt, "a5");
        late(i, &rt, "a6");
        assert_eq!((posted(&platform), alerted()), (vec![], vec![("a5".into(), Some(true))]));
        i.presence.lock().unwrap().ui = None;

        a_minute_later();
        for (kind, agent) in [(NotifyKind::Finished, "f1"), (NotifyKind::Needs, "a7"), (NotifyKind::Needs, "a8"), (NotifyKind::Finished, "f2")] {
            live(i, kind, agent);
        }
        assert_eq!(posted(&platform), ["f1 rings", "a7 rings", "a8 silent", "f2 rings"]);
        phone.shutdown().await;

        let dir = tempfile::tempdir().unwrap();
        let (computer, platform, rt, _rx) = notify_host(dir.path()).await;
        for agent in ["c1", "c2"] {
            computer.inner.on_notify(&rt, note(agent, NotifyKind::Needs, agent, None), Some(true));
        }
        late(&computer.inner, &rt, "c3");
        late(&computer.inner, &rt, "c4");
        assert_eq!(posted(&platform), ["c1 rings", "c2 rings", "c3 rings", "c4 silent"]);
    }

    /// A page that loads, or one that lost events, gets what this process knows: the unread
    /// notifications, quietly, and which others are read.
    #[tokio::test]
    async fn a_page_that_loads_gets_the_unread_notifications() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, _platform, rt, _rx) = notify_host(dir.path()).await;
        let mut st = host_state();
        st.agents = vec![asking("a1", "r1")];
        engine.inner.apply_snapshot(&rt, 1, st);
        engine.inner.on_missed(&rt, note("missed", NotifyKind::Finished, "a2", None));
        engine.inner.on_notify(&rt, note("answered", NotifyKind::Needs, "a1", Some("r1")), Some(true));
        engine.inner.on_notify(&rt, note("read", NotifyKind::Finished, "a3", None), Some(true));
        engine.inner.on_notify(&rt, note("new", NotifyKind::Error, "a4", None), Some(true));
        engine.inner.apply_patch(&rt, 2, vec![upsert(agent("a1", tf_proto::Column::Running))]);
        engine.inner.mark_read(&rt, |n| n.id == "read");
        let (replay, _rx) = engine.subscribe_with_replay();
        let unread: Vec<_> = replay.iter().filter_map(|e| if let AppEvent::Notify { notification, alert, .. } = e { Some((notification.id.as_str(), *alert)) } else { None }).collect();
        assert_eq!(unread, [("missed", Some(false)), ("new", Some(false))]);
        let read: Vec<_> = replay.iter().filter_map(|e| if let AppEvent::NotifyDone { ids, resolved, .. } = e { Some((ids.concat(), *resolved)) } else { None }).collect();
        assert_eq!(read, [("read".to_string(), false), ("answered".to_string(), true)]);
    }

    /// Android keeps a notification after the app's process is gone. A tap on it opens the agent
    /// its link names, though the new process never heard of it, and it is read once the host sends
    /// it; so is one that was swiped away. One the new process lists leaves the OS when it is read.
    #[tokio::test]
    async fn a_notification_of_an_earlier_process_opens_its_agent() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        engine.open_notification("lab", "n1", Some("a1")).unwrap();
        engine.notification_dismissed("lab", "n2");
        let opened: Vec<AppEvent> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert_eq!(opened, [AppEvent::OpenAgent { host_id: "lab".into(), agent_id: "a1".into() }]);
        assert_eq!(rt.read_here(0), ["n1", "n2"], "what the host is told when it connects");
        for id in ["n1", "n2", "n3"] {
            engine.inner.on_missed(&rt, Notification { at: now_ms(), ..note(id, NotifyKind::Finished, "a1", None) });
        }
        assert_eq!(done(&mut rx), [(ids(&["n1"]), false), (ids(&["n2"]), false)]);
        assert_eq!(rt.read_here(0), ["n1", "n2"]);
        assert!(platform.take_retracted().is_empty());
        engine.inner.mark_read(&rt, |n| n.agent_id == "a1");
        assert_eq!(platform.take_retracted(), ["n3"]);
        // A page of a host is only known by the notification: nothing to open then.
        assert_eq!(engine.open_notification("lab", "n4", None).unwrap_err().code, "not_found");
        assert_eq!(engine.open_notification("gone", "n4", Some("a1")).unwrap_err().code, "not_found");
    }

    /// An answer or a reply given on a toast that doesn't reach the agent comes back as another
    /// notification, whatever is muted; the reply waits in the agent's composer. A plain click
    /// that fails to open anything says nothing.
    #[tokio::test]
    async fn an_answer_that_fails_on_a_toast_is_told() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let mut s = engine.inner.settings();
        (s.muted_agents, s.notify_errors) = (vec!["lab::a1".into()], false);
        engine.call(None, "settings.set", to_value(&s).unwrap()).await.unwrap();
        let mut st = host_state();
        st.agents = vec![tf_proto::Agent { name: "ana".into(), ..asking("a1", "r1") }];
        engine.inner.apply_snapshot(&rt, 1, st.clone());
        engine.inner.on_notify(&rt, note("n1", NotifyKind::Needs, "a1", Some("r1")), None);
        st.agents[0].needs = None;
        engine.inner.apply_snapshot(&rt, 2, st);
        while rx.try_recv().is_ok() {}

        assert_eq!(engine.toast_action("lab", "n1", Some("yes"), None).await.unwrap_err().code, "stale");
        assert_eq!(engine.toast_action("lab", "n1", None, Some("Use Postgres".into())).await.unwrap_err().code, "stale");
        let notices: Vec<_> = std::mem::take(&mut *platform.notified.lock().unwrap()).into_iter().map(|(_, n, _)| n).collect();
        let title = "Not sent to ana: this request was already handled";
        assert_eq!(notices.iter().map(|n| (n.title.as_str(), n.body.as_str())).collect::<Vec<_>>(), [(title, "Open the agent to see what it needs now"), (title, "Your reply is in its composer.")]);
        let events: Vec<AppEvent> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert_eq!(events.iter().filter(|e| matches!(e, AppEvent::Notify { alert: Some(false), .. })).count(), 2, "listed, without another toast in the window");
        assert_eq!(events.last(), Some(&AppEvent::KeepReply { host_id: "lab".into(), agent_id: "a1".into(), text: "Use Postgres".into() }));

        engine.open_notification("lab", &notices[1].id, None).unwrap();
        assert!(engine.open_notification("lab", "n9", None).is_err());
        assert!(platform.notified.lock().unwrap().is_empty());
        let opened = std::iter::from_fn(|| rx.try_recv().ok()).find(|e| matches!(e, AppEvent::OpenAgent { .. }));
        assert_eq!(opened, Some(AppEvent::OpenAgent { host_id: "lab".into(), agent_id: "a1".into() }));
    }

    /// A secret an agent asks for and a form's password are typed in the app: their notifications
    /// have no reply field, and what is typed into one an earlier version posted isn't sent, kept or
    /// shown, not even once the question is gone. A form's other fields take a reply.
    #[tokio::test]
    async fn no_secret_goes_through_a_notification() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let field = |id: &str, kind: &str| {
            let mut a = asking(id, id);
            let needs = a.needs.as_mut().unwrap();
            needs.kind = NeedsKind::Input;
            needs.step = Some(serde_json::from_value(serde_json::json!({ "index": 0, "total": 1, "canBack": false, "input": { "type": kind } })).unwrap());
            a
        };
        let mut asked = asking("secret", "secret");
        let needs = asked.needs.as_mut().unwrap();
        (needs.kind, needs.allow_other) = (NeedsKind::Confirm, false);
        needs.secret = Some(tf_proto::SecretAsk { name: Some("DB_PASSWORD".into()), reason: None, multiline: false });
        let mut st = host_state();
        st.agents = ["text", "textarea", "number", "date", "email", "url", "password"].map(|kind| field(kind, kind)).into();
        st.agents.push(asked);
        engine.inner.apply_snapshot(&rt, 1, st.clone());
        for a in &st.agents {
            engine.inner.on_notify(&rt, note(&a.id, NotifyKind::Needs, &a.id, Some(&a.id)), None);
        }
        let posted = std::mem::take(&mut *platform.notified.lock().unwrap());
        let without_reply: Vec<_> = posted.iter().filter(|(_, _, s)| !s.reply).map(|(_, n, _)| n.id.as_str()).collect();
        assert_eq!(without_reply, ["password", "secret"]);

        while rx.try_recv().is_ok() {}
        for id in ["password", "secret"] {
            assert_eq!(engine.toast_action("lab", id, None, Some("hunter2".into())).await.unwrap_err().code, "unsupported");
        }
        st.agents.clear();
        engine.inner.apply_snapshot(&rt, 2, st);
        for id in ["password", "secret", "unknown"] {
            engine.toast_action("lab", id, None, Some("hunter2".into())).await.unwrap_err();
        }
        let told = std::mem::take(&mut *platform.notified.lock().unwrap());
        assert_eq!((told.len(), told[0].1.title.as_str(), told[0].1.body.as_str()), (5, "Not sent to password: this question takes a secret", "Open the agent to type it there"));
        let events: Vec<AppEvent> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert!(!events.iter().any(|e| matches!(e, AppEvent::KeepReply { .. })));
        assert!(!format!("{told:?}{events:?}").contains("hunter2"));
    }

    /// A phone interrupts for what needs the user: a question, an agent that stopped and waits (at
    /// once, or once the host sees that nothing brings it on). A finished turn, a document, news and
    /// an error that passes are listed. The switches move there once: what the user turns on after
    /// the update survives the next start.
    #[tokio::test]
    async fn a_phone_alerts_only_for_what_needs_the_user() {
        let dir = tempfile::tempdir().unwrap();
        let mut old = default_settings("pixel".into());
        old.notify_presented = Some(true);
        std::fs::write(dir.path().join("settings.json"), serde_json::to_vec(&old).unwrap()).unwrap();
        let phone = || EngineConfig { platform_name: "android".into(), ..cfg(dir.path()) };
        let platform = Arc::new(TestPlatform::default());
        let (engine, _rx) = Engine::start(phone(), platform.clone()).await;
        let (rt, _cmd) = HostRt::new("lab".into(), None);
        let posted = || std::mem::take(&mut *platform.notified.lock().unwrap()).into_iter().map(|(_, n, _)| n.id).collect::<Vec<_>>();
        let about = |id: &str, kind, waits| Notification { waits, ..note(id, kind, "a1", None) };
        for (id, kind, waits) in [
            ("finished", NotifyKind::Finished, None),
            ("document", NotifyKind::Presented, None),
            ("news", NotifyKind::Info, None),
            ("passes", NotifyKind::Error, Some(false)),
            ("silent", NotifyKind::Quiet, None),
            ("question", NotifyKind::Needs, None),
            ("stopped", NotifyKind::Error, None),
            ("ended", NotifyKind::Info, Some(true)),
        ] {
            engine.inner.on_notify(&rt, about(id, kind, waits), None);
        }
        assert_eq!(posted(), ["question", "stopped", "ended"]);
        assert!(rt.find_notification("finished").is_some() && rt.find_notification("silent").is_none(), "listed, but for the silent agent of an older host");

        // The error did not pass: the host says so and alerts this phone.
        engine.inner.on_notify(&rt, about("passes", NotifyKind::Error, Some(true)), Some(false));
        assert!(posted().is_empty());
        engine.inner.on_notify_alert(&rt, "passes");
        assert_eq!(posted(), ["passes"]);

        let mut s = engine.inner.settings();
        assert_eq!(engine.inner.current_presence().await.alerts, Some(vec![NotifyKind::Needs, NotifyKind::Error]), "what hosts pick this phone for");
        s.notify_finished = true;
        engine.call(None, "settings.set", to_value(&s).unwrap()).await.unwrap();
        engine.shutdown().await;
        let (engine, _rx) = Engine::start(phone(), platform.clone()).await;
        engine.inner.on_notify(&rt, note("later", NotifyKind::Finished, "a1", None), None);
        assert_eq!(posted(), ["later"]);
        engine.shutdown().await;
    }

    /// A newer version of a presented document that the host merged into a notification this app
    /// has: the same id again changes it in place, quietly (no second OS notification, the UI told
    /// not to alert), and opening it shows the newer version.
    #[tokio::test]
    async fn an_updated_notification_changes_in_place_without_alerting() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let presented = |version: u32| Notification {
            id: "n1".into(),
            at: i64::from(version),
            kind: NotifyKind::Presented,
            agent_id: "a1".into(),
            title: "ana presented Q3 report".into(),
            body: format!("HTML page · version {version}"),
            request_id: None,
            actions: vec![tf_proto::NotifyAction::open_presented(&format!("presented/q3-report-v{version}.html"))],
            waits: None,
        };
        engine.inner.on_notify(&rt, presented(1), Some(true));
        engine.inner.on_notify(&rt, presented(2), Some(true));
        let told: Vec<(String, Option<bool>)> = std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|e| match e {
                AppEvent::Notify { notification, alert, .. } => Some((notification.body, alert)),
                _ => None,
            })
            .collect();
        assert_eq!(told, [("HTML page · version 1".to_string(), Some(true)), ("HTML page · version 2".to_string(), Some(false))]);
        assert_eq!(platform.notified.lock().unwrap().len(), 1, "posted to the OS once");
        assert_eq!(rt.view.lock().unwrap().notifications.iter().filter(|t| t.n.id == "n1").count(), 1);
        engine.notification_action("lab", "n1", None, None).await.unwrap();
        let opened = std::iter::from_fn(|| rx.try_recv().ok()).find(|e| matches!(e, AppEvent::OpenPresented { .. }));
        assert_eq!(opened, Some(AppEvent::OpenPresented { host_id: "lab".into(), agent_id: "a1".into(), name: "presented/q3-report-v2.html".into() }));
    }

    fn asking(id: &str, request: &str) -> tf_proto::Agent {
        let mut a = agent(id, tf_proto::Column::Needs);
        a.needs = Some(NeedsYou {
            kind: NeedsKind::Ask,
            request_id: Some(request.into()),
            since: 0,
            title: "Question".into(),
            question: "Proceed?".into(),
            detail: None,
            options: vec![],
            multi: false,
            allow_other: true,
            allow_chat: false,
            command: None,
            answerable: true,
            context: None,
            step: None,
            browser: false,
            secret: None,
        });
        a
    }

    fn note(id: &str, kind: NotifyKind, agent: &str, request: Option<&str>) -> Notification {
        let yes = Answer { choices: vec!["yes".into()], text: None, cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None };
        Notification {
            id: id.into(),
            at: 1,
            kind,
            agent_id: agent.into(),
            title: "t".into(),
            body: "b".into(),
            request_id: request.map(String::from),
            actions: match request {
                Some(_) => vec![tf_proto::NotifyAction { id: "yes".into(), label: "Yes".into(), answer: Some(yes) }],
                None => vec![],
            },
            waits: None,
        }
    }

    fn upsert(a: tf_proto::Agent) -> StatePatch {
        StatePatch::Agent { id: a.id.clone(), value: Some(a) }
    }

    /// `NotifyDone` events (ids, resolved) received so far.
    fn done(rx: &mut broadcast::Receiver<AppEvent>) -> Vec<(Vec<String>, bool)> {
        std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|e| match e {
                AppEvent::NotifyDone { host_id, ids, resolved } if host_id == "lab" => Some((ids, resolved)),
                _ => None,
            })
            .collect()
    }

    fn ids(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    /// A registered (never connected) host `lab` whose state the test drives directly.
    async fn notify_host(dir: &Path) -> (Engine, Arc<TestPlatform>, Arc<HostRt>, broadcast::Receiver<AppEvent>) {
        let platform = Arc::new(TestPlatform::default());
        let (engine, _rx) = Engine::start(cfg(dir), platform.clone()).await;
        let mut p = profile(HostKind::Local);
        p.id = "lab".into();
        engine.call(None, "hosts.save", to_value(&p).unwrap()).await.unwrap();
        let rt = engine.inner.host("lab").unwrap();
        let rx = engine.subscribe();
        (engine, platform, rt, rx)
    }

    /// Needs-you notifications follow host state: whoever resolves the request (another device,
    /// the omp TUI, cancel, a new question, the agent going away), every surface clears once.
    #[tokio::test]
    async fn needs_you_resolution_from_host_state() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let i = &engine.inner;
        let mut st = host_state();
        st.agents = vec![asking("a1", "r1"), asking("a2", "r2"), asking("a3", "r3"), asking("a4", "r4")];
        i.apply_snapshot(&rt, 1, st);
        for (id, a, r) in [("n1", "a1", "r1"), ("n2", "a2", "r2"), ("n3", "a3", "r3"), ("n4", "a4", "r4")] {
            i.on_notify(&rt, note(id, NotifyKind::Needs, a, Some(r)), None);
        }
        assert_eq!(platform.notified.lock().unwrap().len(), 4);
        assert!(done(&mut rx).is_empty());

        // Answered elsewhere (state only): a1 is running again.
        i.apply_patch(&rt, 2, vec![upsert(agent("a1", tf_proto::Column::Running))]);
        assert_eq!(platform.take_retracted(), ["n1"]);
        assert_eq!(done(&mut rx), [(ids(&["n1"]), true)]);

        // The request is replaced by a new one: the old notification goes, the new one stays.
        i.apply_patch(&rt, 3, vec![upsert(asking("a2", "r2b"))]);
        assert_eq!(platform.take_retracted(), ["n2"]);
        assert_eq!(done(&mut rx), [(ids(&["n2"]), true)]);
        i.on_notify(&rt, note("n2b", NotifyKind::Needs, "a2", Some("r2b")), None);
        i.apply_patch(&rt, 4, vec![upsert(asking("a4", "r4"))]);
        assert!(platform.take_retracted().is_empty(), "pending requests keep their notifications");
        assert!(done(&mut rx).is_empty());

        // The agent goes away, or is archived.
        i.apply_patch(&rt, 5, vec![StatePatch::Agent { id: "a3".into(), value: None }]);
        assert_eq!(platform.take_retracted(), ["n3"]);
        let mut archived = asking("a4", "r4");
        archived.archived = true;
        i.apply_patch(&rt, 6, vec![upsert(archived)]);
        assert_eq!(platform.take_retracted(), ["n4"]);
        assert_eq!(done(&mut rx), [(ids(&["n3"]), true), (ids(&["n4"]), true)]);

        // A newer notification of the same agent replaced n2b on the OS: resolving n2b must not
        // retract it.
        i.on_notify(&rt, note("f2", NotifyKind::Finished, "a2", None), None);
        i.apply_patch(&rt, 7, vec![upsert(agent("a2", tf_proto::Column::Review))]);
        assert!(platform.take_retracted().is_empty());
        assert_eq!(done(&mut rx), [(ids(&["n2b"]), true)]);

        // Stale buttons and replies fail safe (and never reach the host).
        let e = engine.notification_action("lab", "n1", Some("yes"), None).await.unwrap_err();
        assert_eq!(e.code, "stale");
        let e = engine.notification_action("lab", "n2", None, Some("go".into())).await.unwrap_err();
        assert_eq!(e.code, "stale");
    }

    /// Reading a notification in the app or the OS clears it everywhere; needs-you ones stay on
    /// the OS until their request is resolved.
    #[tokio::test]
    async fn read_and_dismissals_sync_across_surfaces() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let i = &engine.inner;
        let mut st = host_state();
        st.agents = vec![asking("a1", "r1"), agent("a2", tf_proto::Column::Review)];
        i.apply_snapshot(&rt, 1, st);
        i.on_notify(&rt, note("nN", NotifyKind::Needs, "a1", Some("r1")), None);
        i.on_notify(&rt, note("nF", NotifyKind::Finished, "a2", None), None);
        i.on_notify(&rt, note("nE", NotifyKind::Error, "a3", None), None);

        // Opened a2's session in the app.
        engine.call(None, "app.notifyRead", serde_json::json!({"hostId": "lab", "agentId": "a2"})).await.unwrap();
        assert_eq!(platform.take_retracted(), ["nF"]);
        assert_eq!(done(&mut rx), [(ids(&["nF"]), false)]);

        // Swiped away in the OS: read in the app, nothing left to retract.
        engine.notification_dismissed("lab", "nE");
        assert!(platform.take_retracted().is_empty());
        assert_eq!(done(&mut rx), [(ids(&["nE"]), false)]);

        // Read everything: the pending question stays on the OS …
        engine.call(None, "app.notifyRead", serde_json::json!({"hostId": "lab"})).await.unwrap();
        assert!(platform.take_retracted().is_empty());
        assert_eq!(done(&mut rx), [(ids(&["nN"]), false)]);
        // … until it is answered.
        i.apply_patch(&rt, 2, vec![upsert(agent("a1", tf_proto::Column::Running))]);
        assert_eq!(platform.take_retracted(), ["nN"]);
        assert_eq!(done(&mut rx), [(ids(&["nN"]), true)]);

        // Body tap on an OS notification: opens the agent, read and retracted.
        i.on_notify(&rt, note("nG", NotifyKind::Finished, "a2", None), None);
        engine.notification_action("lab", "nG", None, None).await.unwrap();
        assert_eq!(platform.take_retracted(), ["nG"]);
        let evs: Vec<AppEvent> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert!(evs.iter().any(|e| matches!(e, AppEvent::NotifyDone { ids, resolved: false, .. } if ids == &["nG"])));
        assert!(evs.iter().any(|e| matches!(e, AppEvent::OpenAgent { agent_id, .. } if agent_id == "a2")));
    }

    /// Opening an agent's session reads its notifications but not the documents it presented:
    /// one of those is read when its document is opened (listed by id), or with the whole list.
    #[tokio::test]
    async fn a_presented_document_stays_unread_until_it_is_opened() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, _platform, rt, mut rx) = notify_host(dir.path()).await;
        let i = &engine.inner;
        let mut st = host_state();
        st.agents = vec![agent("a2", tf_proto::Column::Running)];
        i.apply_snapshot(&rt, 1, st);
        i.on_notify(&rt, note("nF", NotifyKind::Finished, "a2", None), None);
        i.on_notify(&rt, note("nP", NotifyKind::Presented, "a2", None), None);
        i.on_notify(&rt, note("nQ", NotifyKind::Presented, "a2", None), None);

        // The session is open: the finished one is read, the documents wait.
        engine.call(None, "app.notifyRead", serde_json::json!({"hostId": "lab", "agentId": "a2"})).await.unwrap();
        assert_eq!(done(&mut rx), [(ids(&["nF"]), false)]);
        // One document opened: its notification alone.
        engine.call(None, "app.notifyRead", serde_json::json!({"hostId": "lab", "agentId": "a2", "ids": ["nP"]})).await.unwrap();
        assert_eq!(done(&mut rx), [(ids(&["nP"]), false)]);
        // The whole list read: the rest.
        engine.call(None, "app.notifyRead", serde_json::json!({"hostId": "lab"})).await.unwrap();
        assert_eq!(done(&mut rx), [(ids(&["nQ"]), false)]);
    }

    /// Removing a host takes its notifications off every surface.
    #[tokio::test]
    async fn removing_a_host_clears_its_notifications() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, platform, rt, mut rx) = notify_host(dir.path()).await;
        let mut st = host_state();
        st.agents = vec![asking("a1", "r1")];
        engine.inner.apply_snapshot(&rt, 1, st);
        engine.inner.on_notify(&rt, note("nN", NotifyKind::Needs, "a1", Some("r1")), None);
        engine.inner.on_notify(&rt, note("nF", NotifyKind::Finished, "a2", None), None);
        drop(rt);
        engine.call(None, "hosts.remove", serde_json::json!({"hostId": "lab"})).await.unwrap();
        assert_eq!(platform.take_retracted(), ["nN", "nF"]);
        assert_eq!(done(&mut rx), [(ids(&["nN"]), true), (ids(&["nF"]), false)]);
    }
}
