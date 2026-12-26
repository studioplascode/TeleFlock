//! Notifications that find you (architecture §3.21).
//!
//! * **Presence.** Every app past its hello is a [`presence::Device`]; apps that negotiated
//!   `presence` report what their user is doing (`active`, `idle`, `away`, phone or desktop).
//! * **Routing.** The state store hands each notification to [`Notifier::post`] instead of
//!   broadcasting it: every app still gets it (the in-app list stays complete), but presence apps
//!   are told whether to alert (`notify.alert`): the device in use, else the phones ([`route`]),
//!   never one whose settings switch it off (`Presence::alerts`: a phone's leave only what waits
//!   for the user). Older apps alert by themselves, as before. A kind older apps cannot parse
//!   (`presented`) goes only to apps that negotiated `notifyKinds`.
//! * **What waits for the user** (`Notification::waits_for_user`): a question, an agent that
//!   stopped and won't go on by itself. An agent's error says so only once it didn't pass by itself
//!   ([`Notifier::watch_error`]): omp tries the provider again, auto-resume goes on after a limit.
//! * **Presented documents.** An agent presenting a document live notifies once per version; a
//!   newer version of a document whose notification is still unread, soon after it, updates that
//!   notification in place (same id, no new alert) instead of posting another.
//! * **Escalation.** A notification that waits for the user, that nobody read within the policy's
//!   delay and whose cause is still there (the request pending, the agent still stopped), alerts the
//!   escalation devices (`notifyAlert`) and the push channels that want unseen ones. With no phone
//!   connected it waits for one.
//! * **An app that comes back** (`Notifier::client_attached`) is told which notifications were read
//!   or settled meanwhile (`notifyDone`) and gets the unread ones it may have missed, silently. When
//!   it first reports its presence, it alerts for what waited for a device ([`Notifier::alert_late`]).
//!   The ledger outlives the daemon ([`ledger`]).
//! * **Retraction.** An app that marks notifications read (`notifyRead`) stops their escalation;
//!   the other apps are told (`notifyDone`) and retract them, ntfy clears its copy, a webhook gets
//!   a `done` event. Answered requests leave host state, which every app already follows.
//! * **Push.** Channels in `<home>/notify.json` ([`store`]) deliver from the daemon itself when no
//!   app is connected, when nobody saw a notification in time, or always ([`push`]), at most a
//!   burst of 5 and then one per 20 s each; the rest leaves as one summary. With a channel on,
//!   [`start`] brings up the boards of the herdr sessions this host knows when the daemon starts,
//!   so a restarted tf-hostd pushes before any app connects.

mod ledger;
pub mod ops;
pub mod presence;
pub mod push;
pub mod route;
pub mod store;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

use tf_proto::autoresume::AutoResumeStatus;
use tf_proto::host::ServerMsg;
use tf_proto::{
    Agent, ApiError, Column, Millis, NotifyConfig, NotifyKind, NotifyPolicy, NotifyTestParams, NotifyTestResult, Notification, Presence,
    PushChannelSave, PushKind, PushResult, PushWhen,
};

use crate::clients::{line_of, ClientHandle};
use crate::state::StateHandle;
use crate::util::{new_id, now_ms};
use ledger::{Entry, Ledger};
pub use presence::PresenceSummary;
use presence::Device;
use push::{Bucket, Event, Http, Message, Origin, Reason};
use route::Candidate;
use store::{NotifyFile, StoredChannel};

/// An app that comes back gets the newest of what it missed, this many at most.
const MISSED_MAX: usize = 100;
/// The ledger's file is written at most this often.
const SAVE_EVERY: Duration = Duration::from_secs(1);
/// After a restart of the daemon the board, the bridges and the apps are back within this long: what
/// waited before it goes on no earlier.
const RESTART_SETTLES: Duration = Duration::from_secs(30);
/// Rate-limited notifications kept for the next summary; older ones are only counted.
const BACKLOG_CAP: usize = 20;
/// A push that failed for a reason that may pass (no connection, 429, an error of the service) is
/// tried again after each of these pauses.
const PUSH_AGAIN: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(30), Duration::from_secs(120)];
/// A channel test at most this often.
const TEST_EVERY: Duration = Duration::from_secs(3);
/// How often a pushed notification's cause is checked (answered elsewhere → retracted).
const WATCH_EVERY: Duration = Duration::from_secs(5);
/// Pushed notifications and agents' errors are followed this long at most.
const WATCH_FOR: Duration = Duration::from_secs(24 * 3600);
/// An agent that stands still this long after an error, with nothing to bring it on, waits for the
/// user: omp starts its own retry at once, an auto-resume ticket takes a look at the accounts'
/// usage first.
const ERROR_SETTLES: Duration = Duration::from_secs(30);
/// A newer version of a presented document within this long of its still unread notification
/// updates that notification instead of posting another.
const PRESENTED_MERGE_MS: Millis = 5 * 60_000;

/// The daemon's notification router (one per daemon, cheap to clone).
#[derive(Clone)]
pub struct Notifier {
    inner: Arc<Inner>,
}

struct Inner {
    /// The settings, held only to read, copy or swap them: routing takes this lock while the board
    /// waits for it, so nothing writes the file meanwhile.
    cfg: Mutex<NotifyFile>,
    /// `notify.json`, locked by who changes the settings until they are saved.
    cfg_file: Mutex<PathBuf>,
    devices: Mutex<HashMap<String, Device>>,
    ledger: Mutex<Ledger>,
    /// The ledger's file, locked from the copy of the ledger to the rename: an older state never
    /// replaces a newer one.
    ledger_file: Mutex<PathBuf>,
    /// The ledger changed.
    changed: Notify,
    chans: Mutex<HashMap<String, ChanState>>,
    http: Http,
    host: String,
    cancel: CancellationToken,
}

/// Per push channel, in memory.
struct ChanState {
    bucket: Bucket,
    backlog: Vec<(Message, String)>,
    dropped: usize,
    flushing: bool,
    /// ntfy: the notification each sequence shows now (a newer one of the agent replaced it).
    shows: HashMap<String, String>,
    last_test: Option<Instant>,
}

impl ChanState {
    fn new() -> ChanState {
        ChanState { bucket: Bucket::new(Instant::now()), backlog: Vec::new(), dropped: 0, flushing: false, shows: HashMap::new(), last_test: None }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// The daemon's part (`daemon::async_main`): the ledger's file follows its changes, and with a push
/// channel on, the boards of the herdr sessions this host knows (whose herdr server runs) come up at
/// once, so their notifications are pushed although no app connected since the daemon started.
pub fn start(daemon: &Arc<crate::daemon::Daemon>) {
    tokio::spawn(daemon.notify.clone().keep_saved());
    if !lock(&daemon.notify.inner.cfg).channels.iter().any(|c| c.enabled) {
        return;
    }
    let known: Vec<String> = daemon.persist.read(|p| p.sessions.keys().filter(|s| !crate::herdr_health::dropped(s)).cloned().collect());
    let daemon = daemon.clone();
    tokio::spawn(async move {
        for session in known {
            let name = (session != "default").then_some(session.as_str());
            let running = match tf_herdr::HerdrClient::discover(name).await {
                Ok(h) => h.ping().await.is_ok(),
                Err(_) => false,
            };
            if !running {
                debug!(session, "push: herdr server not running; nothing to watch");
                continue;
            }
            match daemon.ctx_for(&session).await {
                Ok(_) => info!(session, "push: watching the session"),
                Err(e) => warn!(session, "push: cannot open the session: {}", e.message),
            }
        }
    });
}

/// Whether what `n` is about still holds on `session`'s board; `None` while that can't say
/// (tf-hostd just started and hasn't read herdr's agents yet).
fn holds(state: &StateHandle, session: &str, n: &Notification) -> Option<bool> {
    let agent = state.agent(&n.agent_id);
    if agent.is_none() && !n.agent_id.is_empty() && state.omp_sessions_in_use().is_none() {
        return None;
    }
    let herdr_up = crate::herdr_health::current(session).is_some_and(|h| h.is_up());
    Some(still_relevant(agent.as_ref(), n, herdr_up))
}

/// Whether what `n` is about still holds (`agent`: its agent in host state now).
fn still_relevant(agent: Option<&Agent>, n: &Notification, herdr_up: bool) -> bool {
    if n.agent_id.is_empty() {
        if n.id.starts_with(crate::memory::ID) {
            return crate::memory::is_short();
        }
        // The host's own error that waits for the user is herdr's outage (`crate::herdr_health`).
        return !(herdr_up && n.kind == NotifyKind::Error && n.waits_for_user());
    }
    // PR feedback's notifications hold while what they announced waits, a parked agent's too.
    if let Some(r) = n.request_id.as_deref().filter(|r| crate::prfeedback::owns(r)) {
        return agent.is_some() && crate::prfeedback::still_waits(r);
    }
    let Some(a) = agent else { return false };
    if let Some(p) = &a.parked {
        // One that ended by itself waits for Continue; any other parked one is done.
        return !a.archived && p.ended.is_some() && n.waits == Some(true);
    }
    if a.archived {
        return false;
    }
    match n.kind {
        NotifyKind::Needs => match &n.request_id {
            Some(r) => a.needs.as_ref().and_then(|x| x.request_id.as_ref()) == Some(r),
            None => a.column == Column::Needs,
        },
        NotifyKind::Error => a.column != Column::Running,
        NotifyKind::Finished => matches!(a.column, Column::Review | Column::Done),
        NotifyKind::Info | NotifyKind::Presented | NotifyKind::Quiet => true,
    }
}

/// `n` for an app that only lists it.
fn listed(n: &Notification) -> ServerMsg {
    ServerMsg::Notify { notification: n.clone(), alert: Some(false), missed: None }
}

/// How long nobody may see a notification before it escalates.
fn delay(policy: &NotifyPolicy) -> Duration {
    Duration::from_secs(u64::from(policy.escalate_after_s))
}

/// Something brings a stopped agent on without the user: omp's own retry, or auto-resume (that
/// still means to).
fn goes_on(a: &Agent) -> bool {
    a.omp.as_ref().is_some_and(|o| o.retry.is_some()) || a.auto_resume.as_ref().is_some_and(|r| r.root && r.status != AutoResumeStatus::Manual)
}

impl Notifier {
    /// Loads `<home>/notify.json`; deliveries use the host's `curl`.
    pub fn load(home: &std::path::Path, cancel: CancellationToken) -> Notifier {
        let path = store::path(home);
        let cfg = store::load(&path);
        Notifier::with(path, cfg, push::curl(), crate::ops::host::hostname(), cancel)
    }

    /// `path`: `notify.json`; the ledger's `notifications.json` lies beside it.
    pub fn with(path: PathBuf, cfg: NotifyFile, http: Http, host: String, cancel: CancellationToken) -> Notifier {
        let ledger_file = path.with_file_name("notifications.json");
        Notifier {
            inner: Arc::new(Inner {
                cfg: Mutex::new(cfg),
                cfg_file: Mutex::new(path),
                devices: Mutex::new(HashMap::new()),
                ledger: Mutex::new(Ledger::load(&ledger_file, now_ms())),
                ledger_file: Mutex::new(ledger_file),
                changed: Notify::new(),
                chans: Mutex::new(HashMap::new()),
                http,
                host,
                cancel,
            }),
        }
    }

    // ───────────────────────────── ledger ─────────────────────────────

    /// Changes the ledger, whose file follows ([`keep_saved`](Self::keep_saved)).
    fn change_ledger<R>(&self, f: impl FnOnce(&mut Ledger) -> R) -> R {
        let r = f(&mut lock(&self.inner.ledger));
        self.inner.changed.notify_one();
        r
    }

    /// The cause of entry `id` is gone.
    fn resolve(&self, id: &str) {
        self.change_ledger(|l| {
            if let Some(e) = l.entries.get_mut(id) {
                e.resolved = true;
            }
        });
    }

    /// Writes the ledger's file (blocking).
    pub fn save_now(&self) {
        let file = lock(&self.inner.ledger_file);
        let bytes = lock(&self.inner.ledger).encode(now_ms());
        if let Err(e) = crate::paths::write_atomic(&file, &bytes) {
            warn!("write {}: {e}", file.display());
        }
    }

    /// Writes the ledger's file after its changes, until the daemon stops.
    async fn keep_saved(self) {
        loop {
            tokio::select! {
                _ = self.inner.changed.notified() => {}
                _ = self.inner.cancel.cancelled() => return,
            }
            let me = self.clone();
            let _ = tokio::task::spawn_blocking(move || me.save_now()).await;
            tokio::time::sleep(SAVE_EVERY).await;
        }
    }

    /// `session`'s board is up after a restart of the daemon: what its notifications were waiting
    /// for goes on, no earlier than [`RESTART_SETTLES`] from now. An escalation that was ahead, an
    /// agent's error that may still pass, pushed copies to take back.
    pub fn resume(&self, state: &StateHandle, session: &str) {
        let kept: Vec<Entry> = lock(&self.inner.ledger).oldest_first().filter(|e| e.session == session && e.read_by.is_none() && !e.resolved).cloned().collect();
        let now = now_ms();
        for e in kept {
            if let Some(at) = e.escalate_at.filter(|_| e.open()) {
                let left = Duration::from_millis(u64::try_from(at - now).unwrap_or(0));
                self.arm_escalation(state, &e.n.id, left.max(RESTART_SETTLES));
            }
            if e.n.agent_id.is_empty() {
                continue;
            }
            if e.open() && e.n.kind == NotifyKind::Error && e.n.waits == Some(false) {
                let (me, st, id) = (self.clone(), state.clone(), e.n.id.clone());
                tokio::spawn(async move { me.watch_error(&st, &id).await });
            }
            if !e.pushed.is_empty() {
                let (me, st, id) = (self.clone(), state.clone(), e.n.id);
                tokio::spawn(async move {
                    tokio::time::sleep(RESTART_SETTLES).await;
                    me.watch_cause(&st, &id).await;
                });
            }
        }
    }

    // ───────────────────────────── devices ─────────────────────────────

    /// An app attached to `session` (after its snapshot): it gets that session's notifications from
    /// now on. It may still show some that were read or settled while it was away: those go, and it
    /// is told what it missed ([`catch_up`](Self::catch_up)).
    pub fn client_attached(&self, state: &StateHandle, session: &str, client: &ClientHandle) {
        let device = Device { client: client.clone(), session: session.to_string(), presence: None, caught_up: false };
        lock(&self.inner.devices).insert(client.id().to_string(), device);
        if !client.features().presence {
            return;
        }
        let done: Vec<String> = {
            let l = lock(&self.inner.ledger);
            l.oldest_first().filter(|e| e.session == session && (e.read_by.is_some() || e.resolved)).map(|e| e.n.id.clone()).collect()
        };
        if !done.is_empty() {
            client.send(ServerMsg::NotifyDone { ids: done, by: None });
        }
        self.catch_up(state, client);
    }

    pub fn client_detached(&self, client_id: &str) {
        lock(&self.inner.devices).remove(client_id);
    }

    /// `presence` from an app.
    pub fn presence_changed(&self, state: &StateHandle, client: &ClientHandle, presence: Presence) {
        let (first, session) = {
            let mut devices = lock(&self.inner.devices);
            let Some(d) = devices.get_mut(client.id()) else { return };
            debug!(client = %client.id(), state = ?presence.state, device = ?presence.device, "presence");
            (d.presence.replace(presence).is_none(), d.session.clone())
        };
        self.catch_up(state, client);
        if first {
            self.alert_late(state, &session);
        }
    }

    /// Sends `client` what it may have missed, once and silently: the newest [`MISSED_MAX`] of its
    /// session's notifications nobody has seen and whose cause isn't gone, oldest first. An app
    /// that would alert for them gets none ([`Device::lists_missed`]).
    fn catch_up(&self, state: &StateHandle, client: &ClientHandle) {
        let session = {
            let mut devices = lock(&self.inner.devices);
            let Some(d) = devices.get_mut(client.id()).filter(|d| !d.caught_up && d.lists_missed()) else { return };
            d.caught_up = true;
            d.session.clone()
        };
        let (now, every_kind) = (now_ms(), client.features().notify_kinds);
        let mut missed: Vec<Notification> = {
            let l = lock(&self.inner.ledger);
            l.oldest_first().filter(|e| e.session == session && e.missable(now) && (every_kind || e.n.kind.known_to_every_app())).map(|e| e.n.clone()).collect()
        };
        missed.retain(|n| holds(state, &session, n) != Some(false));
        let over = missed.len().saturating_sub(MISSED_MAX);
        for notification in missed.into_iter().skip(over) {
            client.send(ServerMsg::Notify { notification, alert: Some(false), missed: Some(true) });
        }
    }

    /// An app of `session` told for the first time what its user is doing. What waits for the user
    /// and no app alerted for (none was connected when it came) is routed as if it came now; an
    /// escalation that found no phone goes on. The one that waits longest goes first: of several
    /// that reach a device together, the app rings for the first.
    fn alert_late(&self, state: &StateHandle, session: &str) {
        let (now, policy) = (now_ms(), self.policy());
        let late: Vec<Entry> = {
            let l = lock(&self.inner.ledger);
            let due = |e: &Entry| e.rang_on.is_empty() || (e.owed && policy.escalate_after_s > 0);
            l.oldest_first().filter(|e| e.session == session && !e.test && e.missable(now) && e.n.waits_for_user() && due(e)).cloned().collect()
        };
        for e in late.into_iter().filter(|e| holds(state, session, &e.n) == Some(true)) {
            if !e.rang_on.is_empty() {
                let to = self.escalate_now(&e);
                if !to.is_empty() {
                    info!(session, id = %e.n.id, ?to, "notification unseen: escalated to a device that came back");
                }
                continue;
            }
            let (open, decision) = self.candidates(session, &e.n, |cands| route::route(&policy, true, cands));
            let targets: Vec<ClientHandle> = open.into_iter().filter(|c| decision.alert.iter().any(|a| a == c.id())).collect();
            // Of two devices that come back at once, one alerts.
            if self.alert_now(&e.n, &targets, |e| e.open() && e.rang_on.is_empty()) {
                info!(session, agent = %e.n.agent_id, id = %e.n.id, alerted = targets.len(), "notify: nobody was told yet: {}", e.n.title);
                if decision.escalate_later {
                    self.arm_escalation(state, &e.n.id, delay(&policy));
                }
            }
        }
    }

    /// What the apps of `session` say about their users (for features that act when nobody is
    /// around, e.g. automatic answers).
    pub fn presence(&self, session: &str) -> PresenceSummary {
        let devices = lock(&self.inner.devices);
        presence::summarize(devices.values().filter(|d| d.session == session && !d.client.is_closed()), now_ms())
    }

    pub fn any_app_connected(&self, session: &str) -> bool {
        self.presence(session).apps > 0
    }

    /// Open apps of `session`.
    fn clients_in(&self, session: &str) -> Vec<ClientHandle> {
        lock(&self.inner.devices).values().filter(|d| d.session == session && !d.client.is_closed()).map(|d| d.client.clone()).collect()
    }

    /// Open apps of `session`, and what `choose` makes of them as candidates to alert for `n`.
    fn candidates<R>(&self, session: &str, n: &Notification, choose: impl FnOnce(&[Candidate]) -> R) -> (Vec<ClientHandle>, R) {
        let devices = lock(&self.inner.devices);
        let open: Vec<&Device> = devices.values().filter(|d| d.session == session && !d.client.is_closed()).collect();
        let cands: Vec<Candidate> = open.iter().map(|d| Candidate::new(&d.client, d.presence.as_ref(), n)).collect();
        let chosen = choose(&cands);
        (open.iter().map(|d| d.client.clone()).collect(), chosen)
    }

    fn policy(&self) -> NotifyPolicy {
        lock(&self.inner.cfg).policy.clone()
    }

    // ───────────────────────────── routing ─────────────────────────────

    /// Routes a notification of `session` to its apps (`sinks`: the store's clients, which all got
    /// the snapshot already). Called with the store's lock held: sends and spawns, never waits.
    pub fn post(&self, state: &StateHandle, session: &str, sinks: &[ClientHandle], mut n: Notification, agent_name: Option<String>) {
        // An app older than the kind would drop the message, and the device it was to alert with it.
        let capable: Vec<ClientHandle>;
        let sinks = if n.kind.known_to_every_app() {
            sinks
        } else {
            capable = sinks.iter().filter(|c| c.features().notify_kinds).cloned().collect();
            &capable[..]
        };
        if n.kind == NotifyKind::Presented && self.merge_presented(session, sinks, &n) {
            return;
        }
        let may_pass = n.kind == NotifyKind::Error && n.waits.is_none() && !n.agent_id.is_empty();
        if may_pass {
            n.waits = Some(false);
        }
        let (id, escalatable) = (n.id.clone(), n.waits_for_user());
        self.post_with(state, session, sinks, n, agent_name, escalatable, false);
        if may_pass {
            let (me, st) = (self.clone(), state.clone());
            tokio::spawn(async move { me.watch_error(&st, &id).await });
        }
    }

    /// Follows an agent's error until the agent works again, or its notification was read or
    /// replaced by a newer one of the agent; or until it stands still and nothing brings it on:
    /// then the user is needed ([`needs_user`](Self::needs_user)).
    async fn watch_error(&self, state: &StateHandle, id: &str) {
        let until = Instant::now() + WATCH_FOR;
        let mut wait = ERROR_SETTLES;
        while Instant::now() < until {
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.inner.cancel.cancelled() => return,
            }
            wait = WATCH_EVERY;
            let (session, n) = {
                let l = lock(&self.inner.ledger);
                match l.entries.get(id) {
                    Some(e) if e.open() => (e.session.clone(), e.n.clone()),
                    _ => return,
                }
            };
            match holds(state, &session, &n) {
                Some(true) => {}
                Some(false) => return,
                None => continue,
            }
            if !state.with_agents(|all| all.iter().any(|a| a.id == n.agent_id && goes_on(a))) {
                self.needs_user(state, id);
                return;
            }
        }
    }

    /// The error of entry `id` didn't pass: it waits for the user from now on. The apps learn it
    /// (the same notification again, `alert: false`), the devices the routing picks alert unless
    /// they did, and it escalates and is pushed like a question.
    fn needs_user(&self, state: &StateHandle, id: &str) {
        let updated = self.change_ledger(|l| {
            l.entries.get_mut(id).map(|e| {
                e.n.waits = Some(true);
                (e.session.clone(), e.n.clone(), e.alerted.clone())
            })
        });
        let Some((session, n, alerted)) = updated else { return };
        let policy = self.policy();
        let (open, decision) = self.candidates(&session, &n, |cands| route::route(&policy, true, cands));
        let offline = open.is_empty();
        // An app before 0.9.1 takes the same id for another notification.
        let told = open.into_iter().filter(|c| c.features().notify_kinds);
        let (targets, others): (Vec<ClientHandle>, Vec<ClientHandle>) =
            told.partition(|c| decision.alert.iter().any(|a| a == c.id()) && !alerted.iter().any(|a| a == c.id()));
        if let Some(line) = line_of(&listed(&n)) {
            for c in &others {
                c.send_line(line.clone(), false);
            }
        }
        self.alert_now(&n, &targets, Entry::open);
        info!(session, agent = %n.agent_id, id, alerted = targets.len(), "notify: the agent stands still: {}", n.title);
        if decision.escalate_later {
            self.arm_escalation(state, id, delay(&policy));
        }
        self.push_new(state, id, offline);
    }

    /// `n` alerts on `targets`, which only listed it so far, if its entry is `still` to be alerted
    /// for (asked and marked under one lock). It goes first: an app that attached after it came may
    /// not know its id, and cannot alert for that.
    fn alert_now(&self, n: &Notification, targets: &[ClientHandle], still: impl FnOnce(&Entry) -> bool) -> bool {
        let marked = !targets.is_empty()
            && self.change_ledger(|l| {
                let Some(e) = l.entries.get_mut(&n.id).filter(|e| still(e)) else { return false };
                e.alerted.extend(targets.iter().map(|c| c.id().to_string()));
                e.rang_on.extend(targets.iter().map(|c| c.info().device.clone()));
                true
            });
        if marked {
            for line in [listed(n), ServerMsg::NotifyAlert { id: n.id.clone() }].iter().filter_map(line_of) {
                for c in targets {
                    c.send_line(line.clone(), false);
                }
            }
        }
        marked
    }

    /// Entry `id` escalates `after` from now ([`escalate`](Self::escalate)); this replaces the time
    /// it had.
    fn arm_escalation(&self, state: &StateHandle, id: &str, after: Duration) {
        let timer = self.change_ledger(|l| {
            let e = l.entries.get_mut(id)?;
            e.escalate_at = Some(now_ms() + after.as_millis() as Millis);
            e.owed = false;
            e.timer += 1;
            Some(e.timer)
        });
        let Some(timer) = timer else { return };
        let (me, st, eid) = (self.clone(), state.clone(), id.to_string());
        tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(after) => me.escalate(&st, &eid, timer),
                _ = me.inner.cancel.cancelled() => {}
            }
        });
    }

    /// Pushes entry `id` to the channels that don't wait for it to go unseen (`offline`: no app is
    /// connected, so nobody will see it).
    fn push_new(&self, state: &StateHandle, id: &str, offline: bool) {
        self.push_matching(state, id, |when| match when {
            PushWhen::Always => Some(Reason::Always),
            PushWhen::Offline | PushWhen::Unseen if offline => Some(Reason::Offline),
            _ => None,
        });
    }

    /// A presented document already notified about (`true`: nothing to post). The same snapshot
    /// again (a resync replayed its call) is dropped. A newer version of a document whose
    /// notification of this agent is unread and at most [`PRESENTED_MERGE_MS`] old updates that
    /// notification on the apps: the same id with the new text and action, `alert: false` (no
    /// toast, sound or system notification again, no push), so it opens the newest version.
    fn merge_presented(&self, session: &str, sinks: &[ClientHandle], n: &Notification) -> bool {
        let Some(name) = n.presented() else { return false };
        let of_agent = |e: &Entry| e.session == session && e.n.agent_id == n.agent_id && e.n.kind == NotifyKind::Presented && !e.test;
        if lock(&self.inner.ledger).entries.values().any(|e| of_agent(e) && e.n.presented() == Some(name)) {
            debug!(session, agent = %n.agent_id, name, "notify: presented again (a replayed call), skipped");
            return true;
        }
        let slug = presented_slug(name);
        let updated = self.change_ledger(|l| {
            let e = l
                .entries
                .values_mut()
                .filter(|e| of_agent(e) && e.read_by.is_none() && !e.resolved && n.at - e.n.at <= PRESENTED_MERGE_MS)
                .filter(|e| e.n.presented().map(presented_slug) == Some(slug))
                .max_by_key(|e| e.n.at)?;
            e.n = Notification { id: e.n.id.clone(), ..n.clone() };
            let updated = e.n.clone();
            l.order.retain(|id| *id != updated.id);
            l.order.push_back(updated.id.clone());
            Some(updated)
        });
        let Some(updated) = updated else { return false };
        if let Some(line) = line_of(&listed(&updated)) {
            for c in sinks {
                c.send_line(line.clone(), false);
            }
        }
        info!(session, agent = %n.agent_id, id = %updated.id, apps = sinks.len(), "notify: {} (updated)", updated.title);
        true
    }

    /// Returns the names of the devices that alert at once.
    #[allow(clippy::too_many_arguments)]
    fn post_with(&self, state: &StateHandle, session: &str, sinks: &[ClientHandle], n: Notification, agent_name: Option<String>, escalatable: bool, test: bool) -> Vec<String> {
        let policy = self.policy();
        let decision = {
            let devices = lock(&self.inner.devices);
            let cands: Vec<Candidate> = sinks.iter().map(|c| Candidate::new(c, devices.get(c.id()).and_then(|d| d.presence.as_ref()), &n)).collect();
            route::route(&policy, escalatable, &cands)
        };
        let line = |alert| line_of(&ServerMsg::Notify { notification: n.clone(), alert, missed: None });
        let (legacy, yes, no) = (line(None), line(Some(true)), line(Some(false)));
        let (mut alerted, mut names) = (Vec::new(), Vec::new());
        for c in sinks {
            // Older apps alert for every notification by themselves.
            let (l, alerting) = if !c.features().presence {
                (&legacy, true)
            } else if decision.alert.iter().any(|a| a == c.id()) {
                (&yes, true)
            } else {
                (&no, false)
            };
            if alerting {
                alerted.push(c.id().to_string());
                names.push(c.info().device.clone());
            }
            if let Some(l) = l {
                c.send_line(l.clone(), false);
            }
        }
        info!(session, agent = %n.agent_id, kind = ?n.kind, apps = sinks.len(), alerted = alerted.len(), escalate = decision.escalate_later, "notify: {}", n.title);

        let id = n.id.clone();
        self.change_ledger(|l| {
            if !n.agent_id.is_empty() {
                for e in l.entries.values_mut().filter(|e| e.session == session && e.n.agent_id == n.agent_id) {
                    e.superseded = true;
                }
            }
            let entry = Entry {
                session: session.to_string(),
                n,
                agent_name,
                alerted,
                rang_on: names.clone(),
                read_by: None,
                escalate_at: None,
                timer: 0,
                owed: false,
                superseded: false,
                resolved: false,
                test,
                pushed: Vec::new(),
            };
            l.put(entry, now_ms());
        });
        if decision.escalate_later {
            self.arm_escalation(state, &id, delay(&policy));
        }
        self.push_new(state, &id, sinks.is_empty());
        names
    }

    /// Escalation timer `timer` of entry `id` fired.
    fn escalate(&self, state: &StateHandle, id: &str, timer: u32) {
        let unseen = self.change_ledger(|l| {
            let e = l.entries.get_mut(id).filter(|e| e.timer == timer)?;
            e.escalate_at = None;
            e.open().then(|| e.clone())
        });
        let Some(e) = unseen else { return };
        if holds(state, &e.session, &e.n) == Some(false) {
            self.resolve(id);
            debug!(id, "escalation dropped: handled meanwhile");
            return;
        }
        let to = self.escalate_now(&e);
        info!(session = %e.session, id, ?to, "notification unseen: escalated");
        let any_app = !self.clients_in(&e.session).is_empty();
        self.push_matching(state, id, |when| match when {
            PushWhen::Unseen | PushWhen::Always => Some(Reason::Unseen),
            PushWhen::Offline if !any_app => Some(Reason::Offline),
            PushWhen::Offline => None,
        });
    }

    /// The escalation devices that are connected and haven't alerted for `e` do: their names. Until a
    /// phone has it ([`route::escalated`]) the escalation is owed to the next app that comes
    /// ([`alert_late`](Self::alert_late)).
    fn escalate_now(&self, e: &Entry) -> Vec<String> {
        let policy = self.policy();
        let (open, (ids, through)) = self.candidates(&e.session, &e.n, |cands| {
            let had: Vec<String> = cands.iter().filter(|c| c.had(&e.alerted, &e.rang_on)).map(|c| c.id.to_string()).collect();
            let ids = route::escalation_targets(&policy, cands, &had);
            let through = route::escalated(&policy, cands, &had, &ids);
            (ids, through)
        });
        let targets: Vec<ClientHandle> = open.into_iter().filter(|c| ids.iter().any(|i| i == c.id())).collect();
        // Two devices that come back at once each ask for both: the second finds them alerted.
        let alerted = self.alert_now(&e.n, &targets, |now| now.open() && now.alerted.len() == e.alerted.len());
        self.change_ledger(|l| {
            if let Some(e) = l.entries.get_mut(&e.n.id) {
                e.owed = !through;
            }
        });
        if alerted { targets.iter().map(|c| c.info().device.clone()).collect() } else { Vec::new() }
    }

    /// `notifyRead` from an app: stop escalating, retract everywhere else.
    pub fn notify_read(&self, client: &ClientHandle, ids: Vec<String>) {
        let by = client.info().device.clone();
        let Some(session) = lock(&self.inner.devices).get(client.id()).map(|d| d.session.clone()) else { return };
        let mut fresh = Vec::new();
        let mut retract = Vec::new();
        self.change_ledger(|l| {
            for id in ids.into_iter().take(500) {
                let Some(e) = l.entries.get_mut(&id).filter(|e| e.session == session && e.read_by.is_none()) else { continue };
                e.read_by = Some(by.clone());
                if !e.pushed.is_empty() && !e.resolved {
                    retract.push(id.clone());
                }
                fresh.push(id);
            }
        });
        if fresh.is_empty() {
            return;
        }
        debug!(session, by, n = fresh.len(), "notifications read");
        if let Some(line) = line_of(&ServerMsg::NotifyDone { ids: fresh, by: Some(by.clone()) }) {
            for c in self.clients_in(&session).iter().filter(|c| c.id() != client.id() && c.features().presence) {
                c.send_line(line.clone(), false);
            }
        }
        for id in retract {
            self.retract(&id, "read", Some(by.clone()));
        }
    }

    /// Notifications of `session` that another act on a device made read (`by`): a decision of
    /// decide for me reviewed (§3.23). Every presence app of the session marks them read and
    /// retracts them (`notifyDone`, the acting one included: it did not read them as
    /// notifications), their escalation stops and pushed copies are taken back. Unlike
    /// [`notify_read`](Self::notify_read) it also names ids the ledger no longer holds: the apps
    /// may still list them.
    pub fn read_everywhere(&self, session: &str, ids: Vec<String>, by: &str) {
        if ids.is_empty() {
            return;
        }
        let mut retract = Vec::new();
        self.change_ledger(|l| {
            for id in &ids {
                let Some(e) = l.entries.get_mut(id).filter(|e| e.session == session && e.read_by.is_none()) else { continue };
                e.read_by = Some(by.to_string());
                if !e.pushed.is_empty() && !e.resolved {
                    retract.push(id.clone());
                }
            }
        });
        debug!(session, by, n = ids.len(), "notifications read by a review");
        if let Some(line) = line_of(&ServerMsg::NotifyDone { ids, by: Some(by.to_string()) }) {
            for c in self.clients_in(session).iter().filter(|c| c.features().presence) {
                c.send_line(line.clone(), false);
            }
        }
        for id in retract {
            self.retract(&id, "read", Some(by.to_string()));
        }
    }

    /// The notifications of agent `agent_id` since `since` are about work that was taken back (`by`,
    /// `crate::ops::undo`): read everywhere.
    pub fn read_since(&self, session: &str, agent_id: &str, since: Millis, by: &str) {
        let about = |e: &Entry| e.session == session && e.n.agent_id == agent_id && e.n.at >= since && e.read_by.is_none();
        let ids = lock(&self.inner.ledger).entries.values().filter(|e| about(e)).map(|e| e.n.id.clone()).collect();
        self.read_everywhere(session, ids, by);
    }

    // ───────────────────────────── push ─────────────────────────────

    /// Pushes entry `id` to every enabled channel whose `when` gives a reason (and takes its kind)
    /// and that did not get it yet.
    fn push_matching(&self, state: &StateHandle, id: &str, why: impl Fn(PushWhen) -> Option<Reason>) {
        let channels: Vec<StoredChannel> = lock(&self.inner.cfg).channels.iter().filter(|c| c.enabled).cloned().collect();
        if channels.is_empty() {
            return;
        }
        // Picked and marked under one lock: an escalation racing the post never pushes twice.
        let picked = self.change_ledger(|l| {
            let e = l.entries.get_mut(id)?;
            let msgs: Vec<(String, Message)> = channels
                .iter()
                .filter(|c| (e.test || e.n.wanted(&c.kinds)) && !e.pushed.iter().any(|(ch, _)| *ch == c.id))
                .filter_map(|c| why(c.when).map(|r| (c.id.clone(), Message::new(&e.n, e.agent_name.as_deref(), c.private, r))))
                .collect();
            let seq = msgs.first()?.1.seq(&e.session);
            let watch = e.pushed.is_empty() && !e.n.agent_id.is_empty();
            e.pushed.extend(msgs.iter().map(|(c, _)| (c.clone(), seq.clone())));
            Some((msgs, seq, e.session.clone(), watch))
        });
        let Some((msgs, seq, session, watch)) = picked else { return };
        for (ch, m) in msgs {
            let me = self.clone();
            let (session, seq) = (session.clone(), seq.clone());
            tokio::spawn(async move { me.deliver(&ch, m, session, seq).await });
        }
        if watch {
            let (me, st, eid) = (self.clone(), state.clone(), id.to_string());
            tokio::spawn(async move { me.watch_cause(&st, &eid).await });
        }
    }

    /// Follows a pushed notification until it is read or its cause is gone (answered elsewhere,
    /// the agent working again): then its pushed copies are retracted. A newer notification of the
    /// same agent does not end the watch: it replaces the older one in the apps, but a push channel
    /// that did not take it (an `unseen` channel while an app is connected) still shows the older.
    async fn watch_cause(&self, state: &StateHandle, id: &str) {
        let until = Instant::now() + WATCH_FOR;
        while Instant::now() < until {
            tokio::select! {
                _ = tokio::time::sleep(WATCH_EVERY) => {}
                _ = self.inner.cancel.cancelled() => return,
            }
            let (session, n) = {
                let l = lock(&self.inner.ledger);
                match l.entries.get(id) {
                    Some(e) if e.read_by.is_none() && !e.resolved => (e.session.clone(), e.n.clone()),
                    _ => return,
                }
            };
            if holds(state, &session, &n) == Some(false) {
                self.resolve(id);
                self.retract(id, "answered", None);
                return;
            }
        }
    }

    /// Takes a pushed notification back where the service allows: ntfy clears it (when its
    /// sequence still shows it), a webhook gets `done`. Pushover cannot retract.
    fn retract(&self, id: &str, reason: &'static str, by: Option<String>) {
        let (session, pushed) = {
            let l = lock(&self.inner.ledger);
            let Some(e) = l.entries.get(id) else { return };
            (e.session.clone(), e.pushed.clone())
        };
        for (ch_id, seq) in pushed {
            let Some(ch) = self.channel(&ch_id) else { continue };
            let origin = Origin { host: self.inner.host.clone(), session: session.clone() };
            let req = match ch.kind {
                PushKind::Pushover => continue,
                PushKind::Ntfy => {
                    let mut chans = lock(&self.inner.chans);
                    let st = chans.entry(ch.id.clone()).or_insert_with(ChanState::new);
                    if st.shows.get(&seq).map(String::as_str) != Some(id) {
                        continue;
                    }
                    st.shows.remove(&seq);
                    push::ntfy_clear(&ch, &seq)
                }
                PushKind::Webhook => push::webhook(&ch, &origin, Event::Done { id, reason, by: by.as_deref() }, now_ms() / 1000, &new_id("d")),
            };
            let Ok(req) = req else { continue };
            let (http, name, secrets) = (self.inner.http.clone(), ch.name.clone(), ch.secrets());
            tokio::spawn(async move {
                match http(req).await {
                    Ok(r) if (200..300).contains(&r.status) => debug!(channel = %name, "push retracted"),
                    Ok(r) => debug!(channel = %name, status = r.status, "push retraction refused: {}", push::scrub(&r.body, &secrets)),
                    Err(e) => debug!(channel = %name, "push retraction failed: {}", push::scrub(&e, &secrets)),
                }
            });
        }
    }

    /// Push channel `id`, while it is on.
    fn channel(&self, id: &str) -> Option<StoredChannel> {
        lock(&self.inner.cfg).channels.iter().find(|c| c.id == id && c.enabled).cloned()
    }

    /// Sends `m` through channel `ch_id`, or queues it for a summary when the channel is over its
    /// rate limit.
    async fn deliver(&self, ch_id: &str, m: Message, session: String, seq: String) {
        let queued = {
            let mut chans = lock(&self.inner.chans);
            let st = chans.entry(ch_id.to_string()).or_insert_with(ChanState::new);
            if st.bucket.take(Instant::now()) {
                false
            } else {
                if st.backlog.len() < BACKLOG_CAP {
                    st.backlog.push((m.clone(), session.clone()));
                } else {
                    st.dropped += 1;
                }
                let start = !st.flushing;
                st.flushing = true;
                if start {
                    let (me, ch) = (self.clone(), ch_id.to_string());
                    tokio::spawn(async move { me.flush(&ch).await });
                }
                true
            }
        };
        if queued {
            debug!(channel = ch_id, "push rate-limited: queued for a summary");
            return;
        }
        let origin = Origin { host: self.inner.host.clone(), session };
        self.send_through(ch_id, &origin, Single::One(&m, &seq)).await;
    }

    /// Sends a rate-limited channel's backlog as one summary whenever a token is free again.
    async fn flush(&self, ch_id: &str) {
        loop {
            let wait = {
                let mut chans = lock(&self.inner.chans);
                let Some(st) = chans.get_mut(ch_id) else { return };
                st.bucket.wait(Instant::now())
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.inner.cancel.cancelled() => return,
            }
            let (items, dropped) = {
                let mut chans = lock(&self.inner.chans);
                let Some(st) = chans.get_mut(ch_id) else { return };
                if !st.bucket.take(Instant::now()) {
                    continue;
                }
                if st.backlog.is_empty() {
                    st.flushing = false;
                    return;
                }
                let dropped = std::mem::take(&mut st.dropped);
                (std::mem::take(&mut st.backlog), dropped)
            };
            let session = items.last().map(|(_, s)| s.clone()).unwrap_or_default();
            let origin = Origin { host: self.inner.host.clone(), session };
            let msgs: Vec<Message> = items.into_iter().map(|(m, _)| m).collect();
            self.send_through(ch_id, &origin, Single::Many(&msgs, dropped)).await;
        }
    }

    /// Sends `what` through channel `ch_id`. What failed for a reason that may pass goes out again
    /// after each pause of [`PUSH_AGAIN`], as long as the channel is on and nobody saw what it is
    /// about. What didn't get through counts as not pushed: its escalation pushes it.
    async fn send_through(&self, ch_id: &str, origin: &Origin, what: Single<'_>) {
        let ids: Vec<&str> = what.messages().iter().map(|m| m.id.as_str()).collect();
        let delivery = new_id("d");
        let mut pauses = PUSH_AGAIN.iter();
        while let Some(ch) = self.channel(ch_id) {
            let (res, may_pass) = self.send(&ch, origin, what, &delivery).await;
            if self.record(&ch, res, false).await.ok {
                return;
            }
            let Some(pause) = pauses.next().filter(|_| may_pass) else { break };
            tokio::select! {
                _ = tokio::time::sleep(*pause) => {}
                _ = self.inner.cancel.cancelled() => break,
            }
            let l = lock(&self.inner.ledger);
            if !ids.iter().any(|id| l.entries.get(*id).is_some_and(Entry::open)) {
                break;
            }
        }
        self.change_ledger(|l| {
            for id in ids {
                if let Some(e) = l.entries.get_mut(id) {
                    e.pushed.retain(|(c, _)| c != ch_id);
                }
            }
        });
    }

    /// One attempt, `delivery` naming the message it is for. A failure says whether it may pass.
    async fn send(&self, ch: &StoredChannel, origin: &Origin, what: Single<'_>, delivery: &str) -> (PushResult, bool) {
        let req = match (ch.kind, what) {
            (PushKind::Ntfy, Single::One(m, _)) => push::ntfy_publish(ch, origin, m),
            (PushKind::Ntfy, Single::Many(ms, dropped)) => push::ntfy_publish(ch, origin, &push::summary(ms, dropped)),
            (PushKind::Pushover, Single::One(m, _)) => push::pushover(ch, origin, m),
            (PushKind::Pushover, Single::Many(ms, dropped)) => push::pushover(ch, origin, &push::summary(ms, dropped)),
            (PushKind::Webhook, Single::One(m, _)) => push::webhook(ch, origin, Event::Notification(m), now_ms() / 1000, delivery),
            (PushKind::Webhook, Single::Many(ms, _)) => push::webhook(ch, origin, Event::Batch(ms), now_ms() / 1000, delivery),
        };
        let secrets = ch.secrets();
        let fail = |status, error: String| PushResult { at: now_ms(), ok: false, status, error: Some(push::scrub(&error, &secrets)), test: false };
        let req = match req {
            Ok(r) => r,
            Err(e) => return (fail(None, e), false),
        };
        match (self.inner.http)(req).await {
            Ok(r) if (200..300).contains(&r.status) => {
                if let (PushKind::Ntfy, Single::One(m, seq)) = (ch.kind, what)
                    && m.reason != Reason::Test
                {
                    lock(&self.inner.chans).entry(ch.id.clone()).or_insert_with(ChanState::new).shows.insert(seq.to_string(), m.id.clone());
                }
                (PushResult { at: now_ms(), ok: true, status: Some(r.status), error: None, test: false }, false)
            }
            Ok(r) => {
                let may_pass = r.status == 429 || r.status >= 500;
                (fail(Some(r.status), if r.body.trim().is_empty() { format!("HTTP {}", r.status) } else { r.body }), may_pass)
            }
            Err(e) => (fail(None, e), true),
        }
    }

    /// Stores an attempt's outcome as the channel's `last` (and logs it without details).
    async fn record(&self, ch: &StoredChannel, mut res: PushResult, test: bool) -> PushResult {
        res.test = test;
        if res.ok {
            info!(channel = %ch.name, kind = ?ch.kind, test, "pushed");
        } else {
            warn!(channel = %ch.name, kind = ?ch.kind, test, status = ?res.status, "push failed: {}", res.error.as_deref().unwrap_or_default());
        }
        let (me, id, last) = (self.clone(), ch.id.clone(), res.clone());
        let save = move || {
            let file = lock(&me.inner.cfg_file);
            let next = {
                let mut cfg = lock(&me.inner.cfg);
                let Some(c) = cfg.channels.iter_mut().find(|c| c.id == id) else { return };
                c.last = Some(last);
                cfg.clone()
            };
            if let Err(e) = store::save(&file, &next) {
                warn!("{e}");
            }
        };
        let _ = tokio::task::spawn_blocking(save).await;
        res
    }

    // ───────────────────────────── notify.* ─────────────────────────────

    pub fn config(&self, session: &str, me: &str) -> NotifyConfig {
        let (policy, channels) = {
            let cfg = lock(&self.inner.cfg);
            (cfg.policy.clone(), cfg.channels.iter().map(StoredChannel::view).collect())
        };
        let devices = lock(&self.inner.devices);
        let mut list: Vec<(&String, &Device)> = devices.iter().filter(|(_, d)| d.session == session && !d.client.is_closed()).collect();
        list.sort_by(|a, b| a.0.cmp(b.0));
        NotifyConfig { policy, channels, devices: list.into_iter().map(|(id, d)| d.view(id == me)).collect() }
    }

    /// Changes the settings, once they are saved (blocking).
    fn change(&self, f: impl FnOnce(&mut NotifyFile) -> Result<(), ApiError>) -> Result<(), ApiError> {
        let file = lock(&self.inner.cfg_file);
        let mut next = lock(&self.inner.cfg).clone();
        f(&mut next)?;
        store::save(&file, &next)?;
        *lock(&self.inner.cfg) = next;
        Ok(())
    }

    pub fn set_policy(&self, p: NotifyPolicy) -> Result<(), ApiError> {
        store::validate_policy(&p)?;
        self.change(|f| {
            f.policy = p;
            Ok(())
        })?;
        info!(policy = ?self.policy(), "notification policy changed");
        Ok(())
    }

    pub fn save_channel(&self, s: PushChannelSave) -> Result<String, ApiError> {
        let mut id = String::new();
        self.change(|f| {
            id = store::save_channel(&mut f.channels, s, || new_id("pc"))?;
            Ok(())
        })?;
        info!(channel = %id, "push channel saved");
        Ok(id)
    }

    pub fn remove_channel(&self, id: &str) -> Result<(), ApiError> {
        self.change(|f| {
            let before = f.channels.len();
            f.channels.retain(|c| c.id != id);
            if f.channels.len() == before {
                return Err(ApiError::new("not_found", format!("no push channel `{id}`")));
            }
            Ok(())
        })?;
        lock(&self.inner.chans).remove(id);
        info!(channel = %id, "push channel removed");
        Ok(())
    }

    /// `notify.test`: a test push through one channel, or a test notification routed like a real
    /// one (to the apps of `session`).
    pub async fn test(&self, state: &StateHandle, session: &str, p: NotifyTestParams) -> Result<NotifyTestResult, ApiError> {
        let host = self.inner.host.clone();
        let Some(ch_id) = p.channel_id else {
            let n = Notification {
                id: new_id("n"),
                at: now_ms(),
                kind: NotifyKind::Info,
                agent_id: String::new(),
                title: format!("Test from {host}"),
                body: "Routing works: this alert went to the device you are using.".into(),
                request_id: None,
                actions: Vec::new(),
                // Routed as what the user must see: a phone takes it too.
                waits: Some(true),
            };
            let sinks = self.clients_in(session);
            let alerted = self.post_with(state, session, &sinks, n, None, p.escalate, true);
            return Ok(NotifyTestResult { push: None, alerted });
        };
        let ch = lock(&self.inner.cfg).channels.iter().find(|c| c.id == ch_id).cloned().ok_or_else(|| ApiError::new("not_found", format!("no push channel `{ch_id}`")))?;
        {
            let mut chans = lock(&self.inner.chans);
            let st = chans.entry(ch.id.clone()).or_insert_with(ChanState::new);
            if st.last_test.is_some_and(|t| t.elapsed() < TEST_EVERY) {
                return Err(ApiError::new("busy", "a test just went out; try again in a few seconds").retryable());
            }
            st.last_test = Some(Instant::now());
        }
        let n = Notification {
            id: new_id("t"),
            at: now_ms(),
            kind: NotifyKind::Info,
            agent_id: String::new(),
            title: "TeleFlock test".into(),
            body: format!("Push notifications from {host} work."),
            request_id: None,
            actions: Vec::new(),
            waits: None,
        };
        let m = Message::new(&n, None, false, Reason::Test);
        let origin = Origin { host, session: session.to_string() };
        let (res, _) = self.send(&ch, &origin, Single::One(&m, ""), &new_id("d")).await;
        Ok(NotifyTestResult { push: Some(self.record(&ch, res, true).await), alerted: Vec::new() })
    }
}

/// One message or a summary of several (with how many more were dropped).
#[derive(Clone, Copy)]
enum Single<'a> {
    One(&'a Message, &'a str),
    Many(&'a [Message], usize),
}

impl<'a> Single<'a> {
    fn messages(self) -> &'a [Message] {
        match self {
            Single::One(m, _) => std::slice::from_ref(m),
            Single::Many(ms, _) => ms,
        }
    }
}

/// The document of a presented snapshot name (`presented/q3-report-v2.html` → `q3-report`): its
/// versions share it.
fn presented_slug(name: &str) -> &str {
    let file = name.strip_prefix("presented/").unwrap_or(name);
    let stem = file.rsplit_once('.').map_or(file, |(stem, _)| stem);
    stem.rsplit_once("-v").map_or(stem, |(slug, _)| slug)
}

#[cfg(test)]
mod tests;
