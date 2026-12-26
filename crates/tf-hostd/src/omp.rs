//! omp data plane (architecture §3.4 `omp.rs`): one session replica per omp session, served by
//! TeleFlock's bridge (≥ 2.0: live frames + the session file, see [`crate::feed`]) or, for
//! sessions without one, by a `tf_collab::Guest` in omp's collab room on the embedded relay.
//!
//! Shared by every herdr session of the daemon. Session events are delivered to
//! subscribed clients directly from here (ordered with the snapshot under one lock,
//! coalesced to one flush per 50 ms); board-level changes are announced on a
//! broadcast channel that each state store consumes.
//!
//! Link lifecycle (architecture §3.4): a bridge that announces `caps.live` serves its session and
//! no room of it is joined; when it goes away (or its live feed does not start) the replica stays
//! (`connecting`, `bridgeLost`), omp's session file serves it, and no room of that omp process is
//! joined for [`BRIDGE_MEMORY`]. Rooms of sessions without such a bridge are joined; a failed join is retried with backoff (2 s doubling
//! to 60 s) for as long as the room is published, with join timeouts that grow after each timeout
//! ([`JoinTimeouts::escalated`]) and a room reset once joins keep timing out
//! ([`RESET_AFTER_TIMEOUTS`]). Only failures retrying cannot fix show as `error` /
//! `unsupported`; everything else stays `connecting` with the precise reason (`linkReason`) and
//! the last failure as `linkError`.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use tokio::sync::{broadcast, watch, Notify};
// Every timer here runs on tokio's clock, so tests can pause it (bridge return, join grace).
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tracing::{debug, error, info, warn};

use tf_collab::{
    Access, AgentCmdKind, EndReason, Guest, GuestError, GuestEvent, HostEntry, ImageContent, JoinTimeouts, Registry,
    RegistryError, Relay, RelayConfig, RelayIdentity, Replica, Signal, UiReply,
};
use tf_collab::replica::{LiveRow, RowNote};
use tf_proto::methods::Delivery;
use tf_proto::session::{AppendField, HistoryPage, SessionEvent, SessionHave, SessionMeta, SessionSnapshot, TreeInfo, UiRequest};
use tf_proto::model::{
    Answer, ContextUsage, CostInfo, DiffStat, GoalInfo, LinkReason, LinkState, LinkVia, Liveness, ModelRef, NeedsYou, OmpMode,
    PulseKind, QueueInfo, SetupIssue, Severity, SubagentSummary, ThinkingLevel, TodoSummary, UsageTotals,
};
use tf_proto::{ApiError, Millis};

use crate::bridge::{BridgeCaps, BridgeError, BridgeHandle};
use crate::clients::ClientHandle;
use crate::load_turns::{Turn, Turns};
use crate::sends::Unsent;
use crate::sync::{Fanout, Tree};
use crate::state::persist::Persist;
use crate::util::{local_day, now_ms};

/// Display name of TeleFlock's guest in omp rooms.
pub const GUEST_NAME: &str = "TeleFlock";
/// One flush of session events per 50 ms (architecture §3.3).
const FLUSH_EVERY: Duration = Duration::from_millis(50);
/// At most one `meta` event per session this often; the latest state always goes out, the ones
/// in between are folded into it.
const META_EVERY: Duration = Duration::from_millis(500);
/// How long an app that shows the session tree is taken to look at it; it says so again meanwhile
/// ([`OmpSession::watch_tree`]).
const TREE_LOOK: Duration = Duration::from_secs(30);
/// The session tree is fetched no more often than this while omp works: omp goes through the whole
/// session for it, and a turn moves it on every few seconds.
const TREE_EVERY: Duration = if cfg!(test) { Duration::from_millis(500) } else { Duration::from_secs(5) };
const POLL_EVERY: Duration = Duration::from_millis(1500);
/// A failed join is retried after 2 s, doubled per consecutive failure up to 60 s (±25 %), for as
/// long as the room stays published: a slow host is never given up on.
const JOIN_BACKOFF_BASE: Duration = Duration::from_secs(2);
const JOIN_BACKOFF_MAX: Duration = Duration::from_secs(60);
/// A failure record outlives its registry row this long, so a host that misses polls while busy
/// keeps its backoff and its escalated join timeouts.
const FAILURE_FORGET: Duration = Duration::from_secs(120);
/// From this many consecutive joins (or reconnects) of one room that timed out waiting for the
/// host, hostd resets the room before the next try: the relay closes the host's connection, omp
/// reconnects within ~1 s and the room starts over without any per-guest state. Seen in the
/// field: a resumed session whose room let every join time out for hours, until a relay restart
/// (which is the same reset for every room) fixed it at once.
pub const RESET_AFTER_TIMEOUTS: u32 = 2;
/// How long an omp process that will share (started with TeleFlock's overlay, or global sharing
/// on) shows as `connecting` before its first room appears; a slow host needs minutes to start
/// omp. After that it is `notShared`.
const ROOM_WAIT: Duration = Duration::from_secs(300);
/// Our relay drops a silent peer after this long. omp's event loop (which also answers pings)
/// can block for over a minute while it serializes a large session on a slow machine; a dead
/// loopback peer closes its socket, so silence never needs a short timeout here.
const RELAY_IDLE: Duration = Duration::from_secs(180);
/// A session whose bridge (≥ 2.0) went away keeps its replica and waits at least this long for it
/// to come back (an extension reload, a hostd restart) before it is dropped for an omp that exited.
pub const BRIDGE_RETURN: Duration = Duration::from_secs(10);
/// A room is joined only once it was listed this long, unless the bridge of its omp process is
/// known to lack the data plane: bridges reconnect within 5 s of a hostd restart, and a room
/// whose session the bridge serves must not be joined (a join makes omp serialize the session).
const JOIN_GRACE: Duration = Duration::from_secs(8);
/// A session whose bridge is gone, with no room to fall back to, is dropped once its omp process
/// is gone (Unix), or after this long.
pub(crate) const DETACHED_FORGET: Duration = Duration::from_secs(600);
/// No collab room of an omp process whose TeleFlock bridge (≥ 2.0) was connected within this long
/// is joined: a join makes omp serialize the whole session, which an omp that leaves its bridge
/// unanswered can least afford (and it can feed what starved the bridge). omp's session file serves
/// such a session meanwhile ([`crate::settle`]); after this long without a bridge its room may.
pub(crate) const BRIDGE_MEMORY: Duration = DETACHED_FORGET;
/// For this long after tf-hostd started, an omp session with neither a room nor a bridge reads
/// as starting, not unshared: bridges reconnect within ~5 s of a restart (a global copy serves
/// omp processes TeleFlock did not start), and the panes' processes are read in the meantime.
const STARTUP_GRACE: Duration = JOIN_GRACE;

/// Board-relevant change announced to the state stores.
#[derive(Debug, Clone)]
pub enum OmpUpdate {
    /// Meta, liveness, ui or link of this omp session changed.
    Changed { session_id: String },
    Pulses { session_id: String, pulses: Vec<(PulseKind, u32)> },
    Signals { session_id: String, signals: Vec<Signal> },
    /// Registry rows or link states changed (re-map agents).
    Registry,
}

/// What the board needs about one omp session. Rebuilt for every agent on each board rebuild
/// (several a second while agents stream): summaries instead of the session's lists and tree.
#[derive(Debug, Clone)]
pub struct OmpView {
    pub session_id: String,
    pub pid: u32,
    pub link: LinkState,
    pub link_error: Option<String>,
    pub link_reason: Option<LinkReason>,
    pub link_via: Option<LinkVia>,
    pub meta: BoardMeta,
    pub live: Liveness,
    pub needs: Option<NeedsYou>,
    pub streaming: bool,
    pub first_prompt: Option<String>,
    /// The replica is inside a turn (`agent_start` … `agent_end`).
    pub turn_active: bool,
    /// Nothing of the reply the model works on arrived so far (`Replica::awaiting_reply`).
    pub awaiting_reply: bool,
    /// The newest reply's first and newest event (`Replica::heard`).
    pub heard: Option<(Millis, Millis)>,
    /// omp compacts the session by its own events (`Replica::compaction`).
    pub compaction: Option<tf_proto::CompactionRun>,
    /// When the newest conversation row started (`Replica::last_turn_row_at`): idle recaps older
    /// than this are out of date.
    pub last_turn_row_at: Option<Millis>,
    /// omp is waiting to retry a provider error (`Replica::retry_wait`).
    pub retry: Option<tf_proto::RetryWait>,
    /// The last run ended in a provider-side failure and nothing runs since (`Replica::tail_error`).
    pub tail_error: Option<String>,
    /// omp's F5 has a turn to run again (`Replica::tail_retryable`, `OmpInfo.retryable`).
    pub retryable: bool,
    /// The newest message sent, unless a newer one is on its way (`OmpInfo.undo`).
    pub undo: Option<tf_proto::UndoPoint>,
    /// A `write` of a `cfg://` URL running in the session: omp's settings approval, unless a
    /// session grant answers it at once (`state::build::legacy_cfg_wait`).
    pub cfg_write: Option<crate::state::build::CfgWrite>,
}

/// The session meta facts an agent card shows ([`MetaOverlay::board`]).
#[derive(Debug, Clone)]
pub struct BoardMeta {
    pub session_id: Option<String>,
    pub session_file: Option<String>,
    pub title: Option<String>,
    pub model: Option<ModelRef>,
    pub thinking: Option<ThinkingLevel>,
    pub fast: bool,
    pub mode: OmpMode,
    pub goal: Option<GoalInfo>,
    pub context: Option<ContextUsage>,
    pub cost: Option<CostInfo>,
    pub queue: QueueInfo,
    pub started_at: Option<Millis>,
    pub todos: Option<TodoSummary>,
    pub subagents: Option<SubagentSummary>,
    pub diff: Option<DiffStat>,
}

/// A message sent this long ago without its row landing is not waited for any more
/// ([`OmpView::undo`]): omp dropped it, or it became no message (a command).
const SENT_LANDS: Millis = 30_000;

/// What a session tree was fetched for: the raw omp leaf, and the step-caption count (a caption
/// changes labels without moving the leaf).
#[derive(Debug, Clone, PartialEq, Eq)]
struct TreeKey {
    leaf: Option<String>,
    rev: Option<u64>,
}

impl TreeKey {
    fn of(state: &crate::bridge::CtlState) -> TreeKey {
        TreeKey { leaf: state.leaf_id.clone(), rev: state.tree_rev }
    }
}

pub(crate) struct SessionState {
    pub(crate) replica: Replica,
    pub(crate) link: LinkState,
    pub(crate) link_error: Option<String>,
    /// Why the link is in its state (`OmpInfo.linkReason`; `None` while live on its normal path).
    pub(crate) link_reason: Option<LinkReason>,
    /// What serves (or is being brought up for) the session.
    pub(crate) link_via: Option<LinkVia>,
    /// The bridge feed or collab guest feeding the replica.
    pub(crate) transport: Transport,
    /// The bridge that served the session went away, or its live feed did not start, at this time
    /// (the session file serves it meanwhile; collab only after [`BRIDGE_MEMORY`]); `bye`: omp said
    /// it was shutting down.
    pub(crate) bridge_lost: Option<(Instant, bool)>,
    /// No collab room serves the session (its guest ended, or hostd never managed to join its
    /// room) since this time: omp's session file keeps the copy current meanwhile (the settle
    /// watchdog follows it, [`crate::settle`]), and a join of the room takes the session back.
    pub(crate) room_lost: Option<Instant>,
    /// The bridge feed driver running for the session: `(connection, token)` ([`crate::feed`]).
    pub(crate) driver: Option<(u64, u64)>,
    /// That driver's task, so the settle watchdog can start a stuck one over.
    pub(crate) driver_task: Option<tokio::task::AbortHandle>,
    /// What the settle watchdog asked of the live source, and the source's last resync
    /// ([`crate::settle::Asked`]).
    pub(crate) settle: crate::settle::Asked,
    /// omp's session file, as the bridge named it (subagent transcripts live next to it).
    pub(crate) session_file: Option<std::path::PathBuf>,
    /// The row notes persisted for the session ([`crate::notes`]) were handed to the replica.
    notes_loaded: bool,
    pending: Vec<SessionEvent>,
    last_flush: Instant,
    /// When the armed flush timer fires (one at a time, see [`schedule_flush`]).
    flush_at: Option<Instant>,
    last_cost: Option<CostInfo>,
    first_prompt: Option<String>,
    overlay: MetaOverlay,
    /// The session tree from the bridge (`getTree`), as somebody last looked at it
    /// ([`OmpSession::refresh_tree`]).
    tree: Option<Arc<TreeInfo>>,
    tree_for: Option<TreeKey>,
    /// Until when an app shows it.
    tree_watched: Option<Instant>,
    /// A fetch of it runs, or waits for its time; when the last one ended.
    tree_fetching: bool,
    tree_fetched: Option<Instant>,
    /// Bumped whenever `tree` changes; `tree_sent` is the value the last `meta` or reset carried.
    tree_rev: u64,
    tree_sent: u64,
    /// Subscribers are owed a `meta` (replica or overlay change): it goes out, rebuilt from the
    /// latest state, with the first flush [`META_EVERY`] allows.
    meta_due: bool,
    meta_sent_at: Option<Instant>,
    /// When TeleFlock last sent the session a message: its row is at least this new once it lands
    /// ([`SENT_LANDS`]). `None` again once that message was taken back.
    pub(crate) sent_at: Option<Millis>,
}

/// What a session's subscribers are due ([`SessionState::take_due`]).
struct Due {
    events: Vec<SessionEvent>,
    /// The lengths now of the fields its `append`s extended ([`crate::sync::field_len`]).
    lens: Vec<(String, AppendField, Option<u64>)>,
    tree: Option<Arc<TreeInfo>>,
    tree_rev: u64,
    /// The `meta` (overlay applied, without tree), and whether the tree changed since the last one.
    meta: Option<(SessionMeta, bool)>,
}

impl Due {
    fn send(self, to: &mut Fanout) {
        let tree = Tree { tree: self.tree.as_deref(), rev: self.tree_rev };
        to.send_events(&self.events, tree, &|id, field| self.lens.iter().find(|(i, f, _)| i == id && *f == field).and_then(|(.., len)| *len));
        if let Some((meta, tree_changed)) = &self.meta {
            to.send_meta(meta, tree, *tree_changed);
        }
    }
}

impl SessionState {
    /// Claims the next fetch of the session tree when omp (at rest: `idle`) is no longer at what
    /// the cached one was fetched for, and says how long it waits. One at a time: whoever has it
    /// looks again afterwards.
    fn claim_tree(&mut self, now: &TreeKey, idle: bool) -> Option<Duration> {
        if self.tree_fetching || self.tree_for.as_ref() == Some(now) {
            return None;
        }
        self.tree_fetching = true;
        // At rest only the user moves it, who wants to see it move.
        let last = self.tree_fetched.filter(|_| !idle);
        Some(last.map_or(Duration::ZERO, |t| (t + TREE_EVERY).saturating_duration_since(Instant::now())))
    }

    pub(crate) fn new(replica: Replica) -> SessionState {
        SessionState {
            replica,
            link: LinkState::Connecting,
            link_error: None,
            link_reason: None,
            link_via: None,
            transport: Transport::Detached,
            bridge_lost: None,
            room_lost: None,
            driver: None,
            driver_task: None,
            settle: crate::settle::Asked::default(),
            session_file: None,
            notes_loaded: false,
            pending: Vec::new(),
            last_flush: Instant::now(),
            flush_at: None,
            last_cost: None,
            first_prompt: None,
            overlay: MetaOverlay::default(),
            tree: None,
            tree_for: None,
            tree_watched: None,
            tree_fetching: false,
            tree_fetched: None,
            tree_rev: 0,
            tree_sent: 0,
            meta_due: false,
            meta_sent_at: None,
            sent_at: None,
        }
    }

    /// The newest message sent to the session; `None` while a newer one is on its way still.
    pub(crate) fn undo_point(&self, now: Millis) -> Option<tf_proto::UndoPoint> {
        let u = self.replica.last_sent().filter(|u| self.sent_at.is_none_or(|sent| u.at >= sent || now - sent > SENT_LANDS))?;
        Some(tf_proto::UndoPoint { id: u.id.clone(), at: u.at })
    }

    /// When pending events or an owed `meta` are next due (`None`: nothing to send).
    fn next_flush(&self) -> Option<Instant> {
        let events = (!self.pending.is_empty()).then(|| self.last_flush + FLUSH_EVERY);
        let meta = self.meta_due.then(|| self.meta_sent_at.map_or(self.last_flush, |t| t + META_EVERY));
        events.into_iter().chain(meta).min()
    }

    /// Takes what the subscribers are due: the pending events, appends to the same row merged, then
    /// the owed `meta` when [`META_EVERY`] allows (else it stays owed: [`schedule_flush`] times it).
    /// `nobody` listens: a `session.open` starts from a fresh snapshot.
    fn take_due(&mut self, nobody: bool) -> Due {
        self.last_flush = Instant::now();
        let (events, meta_changed) = coalesce(std::mem::take(&mut self.pending));
        self.meta_due |= meta_changed;
        let mut due = Due { events, lens: Vec::new(), tree: self.tree.clone(), tree_rev: self.tree_rev, meta: None };
        if nobody {
            self.meta_due = false;
            due.events.clear();
            return due;
        }
        let live = self.link == LinkState::Live;
        for ev in &mut due.events {
            match ev {
                // The tree goes out with it (`Fanout::send_events`).
                SessionEvent::Reset { snapshot } => {
                    self.overlay.apply(&mut snapshot.meta, live);
                    self.tree_sent = self.tree_rev;
                }
                SessionEvent::Append { id, field, .. } if !due.lens.iter().any(|(i, f, _)| i == id && f == field) => {
                    let len = self.replica.item(id).and_then(|i| crate::sync::field_len(i, *field));
                    due.lens.push((id.clone(), *field, len));
                }
                SessionEvent::Ended { .. } => self.meta_due = false,
                _ => {}
            }
        }
        if self.meta_due && self.meta_sent_at.is_none_or(|t| t.elapsed() >= META_EVERY) {
            self.meta_due = false;
            self.meta_sent_at = Some(Instant::now());
            let mut meta = self.replica.meta().clone();
            self.overlay.apply(&mut meta, live);
            // Plain subscribers of apps that keep their tree get it only when it changed; older ones in
            // every meta; `sessionSync` ones as a patch when it changed.
            due.meta = Some((meta, self.tree_rev != self.tree_sent));
            self.tree_sent = self.tree_rev;
        }
        due
    }

    pub(crate) fn link_status(&self) -> LinkStatus {
        LinkStatus { state: self.link, reason: self.link_reason, via: self.link_via, error: self.link_error.clone() }
    }

    /// Sets the link; `true` when anything the board shows changed.
    pub(crate) fn set_link(&mut self, link: LinkStatus) -> bool {
        if self.link_status() == link {
            return false;
        }
        self.link = link.state;
        self.link_reason = link.reason;
        self.link_via = link.via;
        self.link_error = link.error;
        true
    }
}

/// What feeds a session's replica right now.
pub(crate) enum Transport {
    /// Nothing (yet, or any more): the bridge is being brought up, or it went away.
    Detached,
    /// A guest in omp's collab room.
    Collab(CollabRoom),
    /// TeleFlock's bridge: its live feed plus the session file ([`crate::feed`]); `token` tells
    /// its driver from a later one, `caps` what the bridge's data plane can do.
    Bridge { token: u64, caps: BridgeCaps },
}

pub(crate) struct CollabRoom {
    pub(crate) guest: Guest,
    pub(crate) instance_id: String,
    pub(crate) generation: u64,
    /// Relay room id (for a room reset when reconnects keep timing out).
    pub(crate) room_id: String,
    /// Tells this guest's pump from a later one.
    pub(crate) token: u64,
}

/// A process-unique id for a transport (a guest's pump, a bridge feed driver).
pub(crate) fn next_token() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// A session's link as the board shows it (`OmpInfo.link`, `linkReason`, `linkVia`, `linkError`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkStatus {
    pub state: LinkState,
    pub reason: Option<LinkReason>,
    pub via: Option<LinkVia>,
    pub error: Option<String>,
}

impl LinkStatus {
    pub fn new(state: LinkState, reason: Option<LinkReason>, via: Option<LinkVia>, error: Option<String>) -> LinkStatus {
        LinkStatus { state, reason, via, error }
    }

    pub fn live(via: LinkVia) -> LinkStatus {
        Self::new(LinkState::Live, None, Some(via), None)
    }

    pub fn connecting(reason: LinkReason, via: Option<LinkVia>, error: impl Into<String>) -> LinkStatus {
        Self::new(LinkState::Connecting, Some(reason), via, Some(error.into()))
    }

    pub fn not_shared(reason: LinkReason, error: impl Into<String>) -> LinkStatus {
        Self::new(LinkState::NotShared, Some(reason), None, Some(error.into()))
    }
}

/// One omp session: its replica, subscribers and link, fed by a bridge or a collab guest.
pub struct OmpSession {
    pub session_id: String,
    /// The omp process (a bridge `hello` or the room's registry row).
    pid: AtomicU32,
    st: Mutex<SessionState>,
    closed: AtomicBool,
    /// Wakes the collab journal reader (turn boundaries, prompts, snapshots).
    journal_kick: Notify,
    /// Wakes the bridge feed driver: subscribe again now (`agent.connect`, a new connection).
    pub(crate) feed_kick: Notify,
    /// Clients subscribed to the session (`session.open`), and what each was sent. Locked before the
    /// session's state ([`Self::lock`]), never while that is held: what goes out is taken from the
    /// state in one go, then hashed and copied for each of them under this lock alone
    /// ([`Self::flush_after`]), 40 ms for the rows of a `reset` of a session of long outputs.
    fanout: Mutex<Fanout>,
    /// Held while a message is taken back (`crate::ops::undo`): one at a time.
    pub(crate) undoing: Arc<tokio::sync::Mutex<()>>,
    /// How many loads of the whole session from a live source run now ([`OmpSession::loading`]).
    loads: watch::Sender<usize>,
    /// [`Self::awaited`], until a load is in place.
    awaited: Arc<AtomicBool>,
    /// A load is in place ([`Loaded::take_over`]), or the session ended.
    filled: Notify,
    pub(crate) bridge: BridgeHandle,
}

/// A load of the whole session from a live source: under way until this drops.
pub(crate) struct Loading(watch::Sender<usize>);

impl Drop for Loading {
    fn drop(&mut self) {
        self.0.send_modify(|n| *n -= 1);
    }
}

/// What carries a session's controls right now ([`OmpSession::route`]).
enum Route {
    Bridge(BridgeCaps),
    Collab(Guest),
}

impl OmpSession {
    /// A session nothing feeds yet; [`crate::feed::attach`] or [`join`] gives it its transport.
    pub(crate) fn new(session_id: &str, pid: u32, persist: &Persist, bridge: BridgeHandle) -> OmpSession {
        let mut replica = Replica::new(session_id.to_owned());
        for (id, slots) in persist.read(|d| d.originals.get(session_id).cloned()).unwrap_or_default() {
            replica.keep_originals(&id, slots);
        }
        OmpSession {
            session_id: session_id.to_owned(),
            pid: AtomicU32::new(pid),
            st: Mutex::new(SessionState::new(replica)),
            closed: AtomicBool::new(false),
            journal_kick: Notify::new(),
            feed_kick: Notify::new(),
            fanout: Mutex::default(),
            undoing: Arc::default(),
            loads: watch::Sender::new(0),
            awaited: Arc::default(),
            filled: Notify::new(),
            bridge,
        }
    }

    /// Never held for the length of a session: the board rebuild takes it for every agent while it
    /// holds the board, which every request needs ([`load_aside`]).
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, SessionState> {
        self.st.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Its live source (the bridge's resync, a room's snapshot) brings the session whole, until the
    /// returned value drops: it is live after that.
    pub(crate) fn loading(&self) -> Loading {
        self.loads.send_modify(|n| *n += 1);
        Loading(self.loads.clone())
    }

    /// The session is on its way whole: until that is in place, its copy says nothing of how well its
    /// source keeps up.
    pub(crate) fn is_loading(&self) -> bool {
        *self.loads.borrow() > 0
    }

    /// Waits while that lasts, `within` at the most.
    pub(crate) async fn loaded(&self, within: Duration) {
        self.awaited();
        let mut loads = self.loads.subscribe();
        let _ = tokio::time::timeout(within, loads.wait_for(|n| *n == 0)).await;
    }

    /// The session's first load is still to come: nothing of it is here, and its link does not say
    /// that nothing will be.
    fn is_unloaded(&self) -> bool {
        let st = self.lock();
        st.replica.header().is_none() && st.link == LinkState::Connecting
    }

    /// Waits for the session's first load, `within` at the most. False while it is still to come: its
    /// copy must not pass for an empty chat.
    pub(crate) async fn first_loaded(&self, within: Duration) -> bool {
        if !self.is_unloaded() {
            return true;
        }
        self.awaited();
        let filled = async {
            loop {
                let filled = self.filled.notified();
                if self.is_closed() || !self.is_unloaded() {
                    return;
                }
                filled.await;
            }
        };
        let _ = tokio::time::timeout(within, filled).await;
        !self.is_unloaded()
    }

    /// Somebody waits for the session: its next load goes before those nobody waits for
    /// ([`crate::load_turns`]), also when they gave up meanwhile (an app asks again).
    pub(crate) fn awaited(&self) {
        self.awaited.store(true, Ordering::Relaxed);
    }

    /// The turn to load the session whole from its file of `size` bytes.
    pub(crate) async fn load_turn(&self, inner: &Inner, size: u64) -> Turn {
        inner.turns.load(size, self.awaited.clone()).await
    }

    /// A client opens the session ([`crate::settle::Asked::looked_at`]).
    pub(crate) fn looked_at(&self) {
        self.lock().settle.looked_at = true;
    }

    /// The transcript has a message of these words, with as many images, sent at `since` or later.
    pub(crate) fn has_message(&self, text: &str, images: usize, since: Millis) -> bool {
        self.lock().replica.rows().any(|row| crate::sends::is_message(row, text, images, since))
    }

    pub fn pid(&self) -> u32 {
        self.pid.load(Ordering::Relaxed)
    }

    pub(crate) fn set_pid(&self, pid: u32) {
        self.pid.store(pid, Ordering::Relaxed);
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Subscribes `client` (as `agent_id`) and returns the snapshot the live events continue
    /// from: the newest `limit` rows, or what the client lacks of them when it speaks
    /// `sessionSync` and says what it holds (`have`, see [`crate::sync`]).
    pub fn subscribe(&self, client: &ClientHandle, agent_id: &str, limit: usize, have: Option<&SessionHave>) -> SessionSnapshot {
        let (mut subscribers, (snap, tree, rev)) = self.flush_after(|st| {
            let mut snap = st.replica.snapshot(limit);
            st.overlay.apply(&mut snap.meta, st.link == LinkState::Live);
            (snap, st.tree.clone(), st.tree_rev)
        });
        subscribers.subscribe(client, agent_id, snap, Tree { tree: tree.as_deref(), rev }, have, &self.session_id)
    }

    pub fn unsubscribe(&self, client_id: &str, agent_id: &str) {
        self.subscribers().unsubscribe(client_id, agent_id);
    }

    pub fn unsubscribe_client(&self, client_id: &str) {
        self.subscribers().unsubscribe_client(client_id);
    }

    /// Sends an out-of-band event (bridge: btw stream, plan review) to subscribers of
    /// this session, ordered after everything already replicated.
    pub fn send_extra(&self, ev: SessionEvent) {
        drop(self.flush_after(|st| st.pending.push(ev)));
    }

    fn subscribers(&self) -> std::sync::MutexGuard<'_, Fanout> {
        self.fanout.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `f` on the session's state, then everything the subscribers are due so far. Returns them,
    /// still locked: nothing later goes out before the caller lets go.
    fn flush_after<R>(&self, f: impl FnOnce(&mut SessionState) -> R) -> (std::sync::MutexGuard<'_, Fanout>, R) {
        let mut subscribers = self.subscribers();
        subscribers.prune();
        let (r, due) = {
            let mut st = self.lock();
            let r = f(&mut st);
            (r, st.take_due(subscribers.is_empty()))
        };
        due.send(&mut subscribers);
        (subscribers, r)
    }

    /// The flush timer armed for `at` fired.
    fn flush_due(self: &Arc<Self>, at: Instant) {
        let due = {
            let mut st = self.lock();
            if st.flush_at == Some(at) {
                st.flush_at = None;
            }
            st.next_flush().is_some_and(|t| t <= Instant::now())
        };
        if due {
            drop(self.flush_after(|_| ()));
        }
        // What came meanwhile, or a `meta` owed but not allowed yet, waits for its turn.
        schedule_flush(self, &mut self.lock());
    }

    /// Rows older than `cursor`; `None` when the session has no row `cursor` (a row a client kept
    /// from before tf-hostd restarted, say).
    pub fn history(&self, cursor: Option<&str>, limit: usize) -> Option<HistoryPage> {
        self.lock().replica.history(cursor, limit)
    }

    pub fn ui(&self) -> Option<UiRequest> {
        self.lock().replica.ui().cloned()
    }

    /// Pending dialog `request_id` asks for a secret (§3.38): what it says about it.
    pub fn secret_of(&self, request_id: &str) -> Option<tf_proto::SecretAsk> {
        self.lock().replica.secret_of(request_id).cloned()
    }

    pub fn is_streaming(&self) -> bool {
        self.lock().replica.is_streaming()
    }

    /// Replaces the bridge overlay (its `data_plane`, `agent_chat`, `secrets` and `after_reload`
    /// stay the session's); subscribers get a `meta` event when it changed.
    pub fn set_overlay(self: &Arc<Self>, mut overlay: MetaOverlay) {
        let mut st = self.lock();
        overlay.data_plane = st.overlay.data_plane;
        overlay.agent_chat = st.overlay.agent_chat.clone();
        overlay.secrets = st.overlay.secrets;
        overlay.after_reload = st.overlay.after_reload.clone();
        if st.overlay == overlay {
            return;
        }
        st.overlay = overlay;
        emit_meta(self, &mut st);
    }

    /// What the session's agent chat log holds now (`SessionMeta::agent_chat`); subscribers get a
    /// `meta` event when it changed.
    pub fn set_agent_chat(self: &Arc<Self>, info: tf_proto::session::AgentChatInfo) {
        let mut st = self.lock();
        if st.overlay.agent_chat.as_ref() == Some(&info) {
            return;
        }
        st.overlay.agent_chat = Some(info);
        emit_meta(self, &mut st);
    }

    /// The messages an MCP reload holds for the session (`QueueInfo::after_reload`,
    /// `ops::mcp::reload`); subscribers get a `meta` event when they changed.
    pub fn set_after_reload(self: &Arc<Self>, texts: Vec<String>) {
        let mut st = self.lock();
        if st.overlay.after_reload == texts {
            return;
        }
        st.overlay.after_reload = texts;
        emit_meta(self, &mut st);
    }

    /// How many secrets the session has (`SessionMeta::secrets`, §3.38); subscribers get a `meta`
    /// event when it changed.
    pub fn set_secrets(self: &Arc<Self>, count: u32) {
        let mut st = self.lock();
        if st.overlay.secrets == Some(count) {
            return;
        }
        st.overlay.secrets = Some(count);
        emit_meta(self, &mut st);
    }

    /// Where the session's agent chat log reads from: omp's session file, and the main agent's id.
    pub fn chat_source(&self) -> (Option<std::path::PathBuf>, String) {
        let st = self.lock();
        let file = st.session_file.clone().or_else(|| st.replica.meta().session_file.as_ref().map(std::path::PathBuf::from));
        (file, st.replica.main_agent_id().unwrap_or(crate::agent_chat::MAIN_AGENT).to_owned())
    }

    /// An app shows the session tree (`session.watchTree`): it is kept current for [`TREE_LOOK`].
    /// Answers once there is one to show.
    pub async fn watch_tree(self: &Arc<Self>) -> Result<(), BridgeError> {
        let first = {
            let mut st = self.lock();
            st.tree_watched = Some(Instant::now() + TREE_LOOK);
            st.tree.is_none()
        };
        if first && self.tree_due().is_some() {
            self.fetch_tree().await?;
        }
        self.refresh_tree();
        Ok(())
    }

    /// Fetches the session tree when omp moved on from the cached one and somebody looks at it: an
    /// app that shows it, or one that has the session open and does not say what it shows. The last
    /// fetch always comes after omp's last move.
    pub fn refresh_tree(self: &Arc<Self>) {
        let Some(wait) = self.tree_due() else { return };
        let session = self.clone();
        tokio::spawn(async move {
            let mut due = Some(wait);
            while let Some(wait) = due {
                tokio::time::sleep(wait).await;
                if let Err(e) = session.fetch_tree().await {
                    // The next move, or the next look, tries again.
                    debug!(session = %session.session_id, "session tree fetch failed: {e}");
                    return;
                }
                due = session.tree_due();
            }
        });
    }

    fn tree_due(&self) -> Option<Duration> {
        let omp = self.bridge.by_session(&self.session_id)?;
        let unsaid = self.subscribers().looks_unsaid();
        let mut st = self.lock();
        if !unsaid && st.tree_watched.is_none_or(|until| until <= Instant::now()) {
            return None;
        }
        st.claim_tree(&TreeKey::of(&omp.state), omp.state.idle)
    }

    /// The fetch [`SessionState::claim_tree`] gave out.
    async fn fetch_tree(self: &Arc<Self>) -> Result<(), BridgeError> {
        let omp = self.bridge.by_session(&self.session_id);
        let fetched = self.bridge.get_tree(&self.session_id).await;
        let mut st = self.lock();
        st.tree_fetching = false;
        st.tree_fetched = Some(Instant::now());
        let mut tree = fetched?;
        if let Some(omp) = omp {
            st.tree_for = Some(TreeKey::of(&omp.state));
            // `[tool calls]` nodes are labelled from the replica's tool rows.
            if crate::tree_labels::legacy_bridge(&omp.bridge_version) {
                crate::tree_labels::relabel(&mut tree, &st.replica);
            }
        }
        if st.tree.as_deref() != Some(&tree) {
            st.tree = Some(Arc::new(tree));
            st.tree_rev += 1;
            emit_meta(self, &mut st);
        }
        Ok(())
    }

    pub fn link(&self) -> (LinkState, Option<String>) {
        let st = self.lock();
        (st.link, st.link_error.clone())
    }

    pub fn link_status(&self) -> LinkStatus {
        self.lock().link_status()
    }

    /// What serves the session (`None` while nothing does).
    pub fn via(&self) -> Option<LinkVia> {
        match self.lock().transport {
            Transport::Bridge { .. } => Some(LinkVia::Bridge),
            Transport::Collab(_) => Some(LinkVia::Collab),
            Transport::Detached => None,
        }
    }

    /// The collab guest feeding the session, when one does.
    pub(crate) fn guest(&self) -> Option<Guest> {
        match &self.lock().transport {
            Transport::Collab(r) => Some(r.guest.clone()),
            _ => None,
        }
    }

    /// The path controls take: the bridge when its live feed serves the session, else the
    /// collab guest. Fails (retryably, with the link's reason) while neither is live.
    fn route(&self) -> Result<Route, ApiError> {
        let st = self.lock();
        match &st.transport {
            Transport::Bridge { caps, .. } if st.link == LinkState::Live => Ok(Route::Bridge(*caps)),
            Transport::Collab(r) if st.link == LinkState::Live => Ok(Route::Collab(r.guest.clone())),
            _ => Err(ApiError::new("not_connected", st.link_error.clone().unwrap_or_else(|| "reconnecting to the session".into()))
                .retryable()),
        }
    }

    /// Prompts the session (text and images): through the bridge with `delivery`, else as a collab
    /// guest (which always steers while omp streams; follow-ups go through the caller's v1 path).
    /// `wait`: how long omp gets to say it has the message.
    pub async fn prompt(&self, text: &str, images: Vec<ImageContent>, delivery: Delivery, wait: Duration) -> Result<(), Unsent> {
        let route = self.route()?;
        self.lock().sent_at = Some(crate::util::now_ms());
        let sent = match route {
            Route::Bridge(caps) if caps.prompt => {
                self.bridge.prompt(&self.session_id, text, &images, delivery, wait).await.map(drop).map_err(Unsent::from)
            }
            Route::Bridge(_) => Err(ApiError::new("unsupported", "this omp's TeleFlock bridge cannot send prompts")
                .with_hint("Restart the agent so it loads the current bridge.")
                .into()),
            Route::Collab(guest) => guest.prompt(text.to_owned(), images).map_err(|e| guest_err(e).into()),
        };
        if sent.is_err() {
            self.lock().sent_at = None;
        }
        sent
    }

    /// Whether prompts take a follow-up delivery (and images with it) on the current path.
    pub fn follow_up_prompts(&self) -> bool {
        matches!(self.route(), Ok(Route::Bridge(caps)) if caps.prompt)
    }

    /// Aborts the running turn.
    pub async fn abort(&self) -> Result<(), ApiError> {
        match self.route()? {
            Route::Bridge(_) => self.bridge.abort(&self.session_id).await.map_err(ApiError::from),
            Route::Collab(guest) => guest.abort().map_err(guest_err),
        }
    }

    /// Maps an `Answer` to exact ui-response values and sends them.
    pub async fn answer(&self, request_id: &str, answer: &Answer) -> Result<(), ApiError> {
        if let Route::Bridge(caps) = self.route()?
            && !caps.dialogs
        {
            return Err(ApiError::new("unsupported", "this omp cannot take answers from TeleFlock (its bridge has no dialog support)")
                .with_hint("Answer in the terminal."));
        }
        let replies = self.lock().replica.answer(request_id, answer)?;
        self.send_replies(replies).await
    }

    /// Declines dialog `request_id` because nobody could be reached (decide for me, §3.23): `answer`
    /// (a cancel, or the dialog's own no) goes out as [`Self::answer`] sends it, and a bridge with
    /// `caps.unreachable` gets `why` along (what the agent reads). Returns whether the agent hears
    /// `why` that way; else the caller tells it.
    pub async fn decline(&self, request_id: &str, answer: &Answer, why: &str) -> Result<bool, ApiError> {
        let route = self.route()?;
        if let Route::Bridge(caps) = route
            && !caps.dialogs
        {
            return Err(ApiError::new("unsupported", "this omp cannot take answers from TeleFlock (its bridge has no dialog support)"));
        }
        let replies = self.lock().replica.answer(request_id, answer)?;
        match route {
            Route::Bridge(caps) if caps.unreachable => {
                for r in replies {
                    self.bridge.ui_response_unreachable(&self.session_id, r.req_id, r.value.as_deref(), why).await.map_err(ApiError::from)?;
                }
                Ok(true)
            }
            _ => self.send_replies(replies).await.map(|()| false),
        }
    }

    /// Sends ui-responses (an answer, or the replica's own follow-ups such as multi-select loops).
    pub(crate) async fn send_replies(&self, replies: Vec<UiReply>) -> Result<(), ApiError> {
        for r in replies {
            match self.route()? {
                Route::Bridge(_) => {
                    self.bridge.ui_response(&self.session_id, r.req_id, r.value.as_deref(), r.note.as_deref()).await.map_err(ApiError::from)?
                }
                Route::Collab(guest) => guest.ui_response(r.req_id, r.value).map_err(guest_err)?,
            }
        }
        Ok(())
    }

    /// Subagent control: chat (steer, or revive a parked one), kill, revive.
    pub async fn agent_cmd(&self, cmd: AgentCmdKind, agent_id: &str, text: Option<String>) -> Result<(), ApiError> {
        match self.route()? {
            Route::Bridge(caps) if caps.subagent_ctl => {
                self.bridge.agent_cmd(&self.session_id, cmd, agent_id, text.as_deref()).await.map_err(ApiError::from)
            }
            Route::Bridge(_) => Err(ApiError::new("unsupported", "this omp cannot control subagents from TeleFlock (its bridge lacks omp's agent registry)")
                .with_hint("Use the terminal (omp's Agent Hub).")),
            Route::Collab(guest) => guest.agent_cmd(cmd, agent_id, text).map_err(guest_err),
        }
    }

    /// A subagent's transcript as rows: read from its file for bridge-backed sessions (the file
    /// comes along: `crate::shellviz` presents its bash traces), fetched from omp for collab ones.
    pub async fn transcript(&self, agent_id: &str) -> Result<(HistoryPage, Option<std::path::PathBuf>), ApiError> {
        match self.route()? {
            Route::Bridge(_) => {
                let (named, main) = {
                    let st = self.lock();
                    (st.replica.agent_session_file(agent_id).map(std::path::PathBuf::from), st.session_file.clone())
                };
                let id = agent_id.to_owned();
                let (page, file) = tokio::task::spawn_blocking(move || crate::feed::subagent_transcript(named.as_deref(), main.as_deref(), &id))
                    .await
                    .map_err(|e| ApiError::new("internal", e.to_string()))??;
                Ok((page, Some(file)))
            }
            Route::Collab(guest) => {
                let mut text = String::new();
                let mut from = 0u64;
                // Pull the whole transcript (chunked by the host at line boundaries).
                for _ in 0..64 {
                    let chunk = guest.fetch_transcript(agent_id, from).await.map_err(guest_err)?;
                    if let Some(err) = chunk.error {
                        return Err(ApiError::new("omp_error", format!("transcript: {err}")));
                    }
                    let done = chunk.text.is_empty() || chunk.new_size <= from;
                    text.push_str(&chunk.text);
                    from = chunk.new_size;
                    if done {
                        break;
                    }
                }
                Ok((tf_collab::replica::transcript_page(&text), None))
            }
        }
    }

    /// Attributes the echo of a prompt we're about to send to the sending device.
    pub fn expect_prompt(&self, text: &str, device: &str) {
        self.lock().replica.expect_prompt(text, device);
    }

    /// Links the echo of a prompt we're about to send to the originals kept of its images.
    pub fn expect_originals(&self, text: &str, kept: Vec<tf_collab::replica::KeptOriginal>) {
        self.lock().replica.expect_originals(text, kept);
    }

    /// Lists a prompt about to be sent while omp streams in the queue until it lands (see
    /// [`tf_collab::replica::Replica::expect_queued`]); whether it was listed. Called before the
    /// send: omp can take a steer at once (it cuts a running tool batch short), so its row can
    /// arrive ahead of the send's answer, and a prompt listed only then stayed until omp idled.
    pub fn expect_queued(self: &Arc<Self>, text: &str, follow_up: bool) -> bool {
        let mut st = self.lock();
        let listed = st.replica.expect_queued(text, follow_up, crate::util::now_ms());
        if listed {
            emit_meta(self, &mut st);
        }
        listed
    }

    /// Unlists a queued prompt that was pulled back out of omp's queue, or whose send failed.
    pub fn forget_queued(self: &Arc<Self>, text: &str) {
        let mut st = self.lock();
        if st.replica.forget_queued(text) {
            emit_meta(self, &mut st);
        }
    }

    /// Unlists every queued prompt: omp had nothing left to pull back, so they reached the turn.
    pub fn clear_queued(self: &Arc<Self>) {
        let mut st = self.lock();
        if st.replica.clear_queued() {
            emit_meta(self, &mut st);
        }
    }

    /// [`Self::prompt`], listed in the queue while omp streams ([`Self::expect_queued`]): from
    /// before it goes out, and unlisted again when the send fails.
    pub async fn prompt_queued(self: &Arc<Self>, text: &str, images: Vec<ImageContent>, delivery: Delivery, wait: Duration) -> Result<(), Unsent> {
        let listed = self.expect_queued(text, delivery == Delivery::FollowUp);
        let sent = self.prompt(text, images, delivery, wait).await;
        if sent.is_err() && listed {
            self.forget_queued(text);
        }
        sent
    }

    pub fn view(&self, now: Millis) -> OmpView {
        let st = self.lock();
        OmpView {
            session_id: self.session_id.clone(),
            pid: self.pid(),
            link: st.link,
            link_error: st.link_error.clone(),
            link_reason: st.link_reason,
            link_via: st.link_via,
            meta: st.overlay.board(st.replica.meta()),
            live: st.replica.liveness(now),
            needs: st.replica.needs(),
            streaming: st.replica.is_streaming(),
            first_prompt: st.first_prompt.clone(),
            turn_active: st.replica.turn_started_at().is_some(),
            awaiting_reply: st.replica.awaiting_reply(),
            heard: st.replica.heard(),
            compaction: st.replica.compaction().cloned(),
            last_turn_row_at: st.replica.last_turn_row_at(),
            retry: st.replica.retry_wait(now).cloned(),
            tail_error: st.replica.tail_error().map(str::to_owned),
            retryable: st.replica.tail_retryable(),
            undo: st.undo_point(now),
            cfg_write: crate::state::build::cfg_write(st.replica.running_tools()),
        }
    }

    /// The message an undo takes back now (`OmpInfo.undo`).
    pub fn undo_point(&self, now: Millis) -> Option<tf_proto::UndoPoint> {
        self.lock().undo_point(now)
    }

    /// Folds a replica update into the session (under its lock): its events go to the subscribers,
    /// the first prompt is kept.
    pub(crate) fn absorb(self: &Arc<Self>, st: &mut SessionState, update: &mut tf_collab::Update) -> Absorbed {
        if st.first_prompt.is_none() {
            st.first_prompt = first_prompt_in(&update.events);
        }
        let events = !update.events.is_empty();
        st.pending.append(&mut update.events);
        schedule_flush(self, st);
        Absorbed { events, usage: changed_usage(st) }
    }

    /// The bridge (or no data plane) now serves the session: the meta caps follow.
    pub(crate) fn set_data_plane(self: &Arc<Self>, st: &mut SessionState, caps: Option<BridgeCaps>) {
        if st.overlay.data_plane != caps {
            st.overlay.data_plane = caps;
            emit_meta(self, st);
        }
    }

    /// Ends the session for its subscribers (`ended` event) and leaves its room.
    pub(crate) fn end(&self, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let (mut subscribers, transport) = self.flush_after(|st| {
            st.pending.push(SessionEvent::Ended { reason: reason.to_string() });
            std::mem::replace(&mut st.transport, Transport::Detached)
        });
        subscribers.clear();
        drop(subscribers);
        if let Transport::Collab(room) = transport {
            room.guest.close();
        }
        self.feed_kick.notify_one();
        self.filled.notify_waiters();
    }
}

/// What [`OmpSession::absorb`] took in, for [`publish`].
pub(crate) struct Absorbed {
    /// There were events for the subscribers.
    events: bool,
    /// The session's total, when it changed (for the usage ledger).
    usage: Option<CostInfo>,
}

/// A session's replica loaded anew ([`load_aside`]), and what that changed.
pub(crate) struct Loaded {
    replica: Replica,
    update: tf_collab::Update,
}

impl Loaded {
    /// Puts it in the place of `session`'s (`st`), with what came to that one meanwhile.
    pub(crate) fn take_over(self, session: &OmpSession, st: &mut SessionState) -> tf_collab::Update {
        let Loaded { replica, mut update } = self;
        let was = st.replica.take_over(replica, &mut update);
        // Freeing the rows of a large session takes a while too.
        tokio::task::spawn_blocking(move || drop(was));
        session.awaited.store(false, Ordering::Relaxed);
        session.filled.notify_waiters();
        update
    }
}

/// Loads `session` whole (a bridge's resync, a room's snapshot, its file) beside the replica that
/// goes on serving it: `load` applies it to a copy ([`Replica::reload_copy`]) on the blocking pool,
/// and the caller puts the copy in place under the session's lock, when it still may. Applying a file
/// of 100 MB takes half a second, many times that on a busy host, and a lock held that long holds up
/// the board and with it every request, whichever agent it is for.
pub(crate) async fn load_aside<T: Send + 'static>(
    session: &OmpSession,
    load: impl FnOnce(&mut Replica) -> (tf_collab::Update, T) + Send + 'static,
) -> Result<(Loaded, T), String> {
    let mut replica = session.lock().replica.reload_copy();
    #[cfg(test)]
    let session_id = session.session_id.clone();
    let loaded = tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        crate::lab::wait_if_held(&session_id);
        let (update, rest) = load(&mut replica);
        (Loaded { replica, update }, rest)
    });
    loaded.await.map_err(|e| match e.try_into_panic() {
        // The caller's own: whoever supervises it hears of it ([`crate::feed`]).
        Ok(panic) => std::panic::resume_unwind(panic),
        Err(e) => format!("loading the session stopped: {e}"),
    })
}

/// First real (non-synthetic) user prompt among replicated events.
fn first_prompt_in(events: &[SessionEvent]) -> Option<String> {
    use tf_proto::session::TranscriptItem;
    let pick = |i: &TranscriptItem| match i {
        TranscriptItem::User(u) if !u.synthetic && !u.text.trim().is_empty() => {
            Some(crate::util::clip(u.text.lines().next().unwrap_or_default(), 80))
        }
        _ => None,
    };
    events.iter().find_map(|ev| match ev {
        SessionEvent::Reset { snapshot } => snapshot.items.iter().find_map(pick),
        SessionEvent::Upsert { item, .. } => pick(item),
        _ => None,
    })
}

/// Bridge-derived session facts layered over the replica's meta (the companion
/// extension knows model/thinking/mode/queue precisely; collab lags or lacks them). The session
/// tree, also from the bridge, is kept beside it ([`OmpSession::refresh_tree`]).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MetaOverlay {
    pub bridge: bool,
    pub model: Option<ModelRef>,
    pub thinking: Option<ThinkingLevel>,
    pub fast: Option<bool>,
    pub mode: Option<OmpMode>,
    /// omp's precise mode (bridge ≥ 2.10.0): authoritative while a bridge reports state.
    pub precise: Option<bool>,
    pub title: Option<String>,
    pub context: Option<ContextUsage>,
    pub queue: Option<QueueInfo>,
    /// `Some(goal)` when the bridge reports goal state (authoritative: `Some(None)` = no
    /// active goal, e.g. after drop/complete); `None` = keep the replica's value.
    pub goal: Option<Option<GoalInfo>>,
    /// The bridge's data-plane features while its live feed serves the session (`None`: a collab
    /// guest serves it, or nothing). Kept by the session itself, not by [`OmpSession::set_overlay`].
    pub data_plane: Option<BridgeCaps>,
    /// What the session's agent chat log holds (`crate::agent_chat`). Kept by the session itself,
    /// not by [`OmpSession::set_overlay`].
    pub agent_chat: Option<tf_proto::session::AgentChatInfo>,
    /// How many secrets the session has (`crate::secrets`). Kept by the session itself, not by
    /// [`OmpSession::set_overlay`].
    pub secrets: Option<u32>,
    /// The messages an MCP reload holds for the session (`ops::mcp::reload`), oldest first. Kept
    /// by the session itself, not by [`OmpSession::set_overlay`].
    pub after_reload: Vec<String>,
}

impl MetaOverlay {
    pub fn apply(&self, meta: &mut SessionMeta, live: bool) {
        meta.caps = crate::state::build::capabilities(live, self.bridge, self.data_plane);
        if let Some(v) = &self.model {
            meta.model = Some(v.clone());
        }
        if let Some(v) = self.thinking {
            meta.thinking = Some(v);
        }
        if let Some(v) = self.fast {
            meta.fast = v;
        }
        if let Some(v) = self.mode {
            meta.mode = v;
        }
        if let Some(v) = self.precise {
            meta.precise = v.then_some(true);
        }
        if let Some(v) = &self.title {
            meta.title = Some(v.clone());
        }
        if let Some(v) = &self.context {
            meta.context = Some(v.clone());
        }
        if let Some(v) = &self.queue {
            meta.queue = queue_with(v, &meta.queue);
        }
        if !self.after_reload.is_empty() {
            meta.queue.after_reload = Some(self.after_reload.clone());
        }
        if let Some(g) = &self.goal {
            meta.goal = g.clone();
        }
        if let Some(v) = &self.agent_chat {
            meta.agent_chat = Some(v.clone());
        }
        if let Some(v) = self.secrets {
            meta.secrets = Some(v);
        }
    }

    /// The card facts of `meta` with this overlay: what [`Self::apply`] gives, without copying
    /// the lists the card only summarizes.
    pub fn board(&self, meta: &SessionMeta) -> BoardMeta {
        use crate::state::build;
        BoardMeta {
            session_id: meta.session_id.clone(),
            session_file: meta.session_file.clone(),
            title: self.title.clone().or_else(|| meta.title.clone()),
            model: self.model.clone().or_else(|| meta.model.clone()),
            thinking: self.thinking.or(meta.thinking),
            fast: self.fast.unwrap_or(meta.fast),
            mode: self.mode.unwrap_or(meta.mode),
            goal: match &self.goal {
                Some(g) => g.clone(),
                None => meta.goal.clone(),
            },
            context: self.context.clone().or_else(|| meta.context.clone()),
            cost: meta.cost.clone(),
            queue: {
                let mut q = match &self.queue {
                    Some(v) => queue_with(v, &meta.queue),
                    None => meta.queue.clone(),
                };
                if !self.after_reload.is_empty() {
                    q.after_reload = Some(self.after_reload.clone());
                }
                q
            },
            started_at: meta.started_at,
            todos: build::todo_summary(&meta.todos),
            subagents: build::subagent_summary(&meta.subagents),
            diff: build::diff_stat(&meta.files),
        }
    }
}

/// The bridge reads omp's TUI band, which omp does not refresh for collab-guest steers: keep the
/// prompts we queued that it doesn't list (yet).
fn queue_with(bridge: &QueueInfo, ours: &QueueInfo) -> QueueInfo {
    tf_collab::replica::merge_queue(bridge, ours)
}

/// Owes subscribers a `meta` event ([`META_EVERY`]).
fn emit_meta(session: &Arc<OmpSession>, st: &mut SessionState) {
    st.meta_due = true;
    schedule_flush(session, st);
}

/// Merges `append`s into an earlier `append` of the same row and field when nothing in
/// between touched that row, and folds the `meta`s: a meta carries the whole state, so the flush
/// sends one, rebuilt from the latest state, after the other events (`true`: one was there).
pub fn coalesce(events: Vec<SessionEvent>) -> (Vec<SessionEvent>, bool) {
    let mut out: Vec<SessionEvent> = Vec::with_capacity(events.len());
    let mut meta = false;
    'next: for ev in events {
        match &ev {
            SessionEvent::Meta { .. } => {
                meta = true;
                continue;
            }
            SessionEvent::Append { id, field, text, .. } => {
                for prev in out.iter_mut().rev() {
                    match prev {
                        SessionEvent::Append { id: pid, field: pf, text: pt, .. } if pid == id => {
                            if pf == field {
                                pt.push_str(text);
                                continue 'next;
                            }
                        }
                        SessionEvent::Upsert { item, .. } if item.id() == id => break,
                        SessionEvent::Remove { id: rid } if rid == id => break,
                        SessionEvent::Reset { .. } | SessionEvent::Ended { .. } => break,
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        out.push(ev);
    }
    (out, meta)
}

/// Port of a loopback relay URL (`ws://127.0.0.1:47466/...`); `None` for remote relays.
pub fn loopback_port(url: &str) -> Option<u16> {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let hostport = rest.split(['/', '#', '?']).next()?;
    let (host, port) = hostport.rsplit_once(':')?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return None;
    }
    port.parse().ok()
}

/// Why the embedded relay is not listening (from the last bind attempt).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayDown {
    /// Another process holds `127.0.0.1:<port>`.
    PortInUse,
    Other(String),
}

/// Setup issue ids for a relay that is not listening (never fixable by `host.setupApply`).
pub const ISSUE_RELAY_PORT_IN_USE: &str = "relay-port-in-use";
pub const ISSUE_RELAY_DOWN: &str = "relay-down";
pub const RELAY_ISSUE_IDS: [&str; 2] = [ISSUE_RELAY_PORT_IN_USE, ISSUE_RELAY_DOWN];

/// Setup-checklist entry for a relay that is not listening; `None` while it is.
pub fn relay_issue(port: u16, listening: bool, down: Option<&RelayDown>) -> Option<SetupIssue> {
    if listening {
        return None;
    }
    let (id, title, detail) = match down {
        Some(RelayDown::PortInUse) => (
            ISSUE_RELAY_PORT_IN_USE,
            "Another process holds the TeleFlock relay port".to_string(),
            format!(
                "tf-hostd could not listen on 127.0.0.1:{port} because another process already holds that port. Live omp sessions cannot connect, and TeleFlock will not join rooms on a relay it does not own. Stop that process (find it with `ss -ltnp 'sport = :{port}'`) or restart tf-hostd with a different --relay-port; tf-hostd retries the port every few seconds."
            ),
        ),
        Some(RelayDown::Other(e)) => (
            ISSUE_RELAY_DOWN,
            "The TeleFlock relay is not listening".to_string(),
            format!("tf-hostd could not bind 127.0.0.1:{port} ({e}); live sessions cannot connect. Check ~/.teleflock/hostd.log."),
        ),
        None => (
            ISSUE_RELAY_DOWN,
            "The TeleFlock relay is not listening".to_string(),
            format!("tf-hostd is not serving 127.0.0.1:{port}; live sessions cannot connect. Check ~/.teleflock/hostd.log."),
        ),
    };
    Some(SetupIssue { id: id.into(), severity: Severity::Error, title, detail, fixable: false, recommended: true })
}

/// Proves that the relay a room lives on is the one this process started (fresh nonce, HMAC
/// answered on `/healthz`) and returns the `ws://` origin the guest must connect to. `own` is our
/// relay's identity and bound address; `None` when it is not running (another process may hold
/// the port). Only a foreign answer is final: no answer in time (a starved host) and a relay
/// that is still binding are retried.
async fn verify_room_relay(own: Option<(RelayIdentity, SocketAddr)>, port: u16, ws_url: &str) -> Result<String, JoinError> {
    let (identity, addr) = own.ok_or_else(|| {
        JoinError::new(
            FailKind::Transient,
            format!("the TeleFlock relay is not running on 127.0.0.1:{port}; not joining a room on a relay tf-hostd does not own"),
        )
    })?;
    // omp connects where its URL points: `[::1]` is a different socket from our IPv4 listener.
    let host = ws_url.split_once("://").map_or(ws_url, |(_, r)| r);
    let target = if host.starts_with("[::1]") { SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port) } else { addr };
    identity.verify(target).await.map_err(|e| {
        let kind = if matches!(e, tf_collab::IdentityError::Foreign(_)) { FailKind::Hard } else { FailKind::Transient };
        JoinError::new(kind, format!("refusing to join: the relay on {target} failed the identity check ({e})"))
    })?;
    Ok(format!("ws://{target}"))
}

#[derive(Default)]
struct Registryish {
    rows: Vec<HostEntry>,
    /// omp processes (pid) a TeleFlock bridge ≥ 2.0 served, and when it last did (within
    /// [`BRIDGE_MEMORY`]): their rooms are never joined.
    bridged: HashMap<u32, Instant>,
    /// (instance, generation) shared on another relay.
    foreign: HashSet<(String, u64)>,
    joining: HashSet<String>,
    /// instance → the failed joins of its current room.
    failures: HashMap<String, JoinFailure>,
    /// omp pids that will share a room but have none yet → (first seen, last seen).
    awaiting: HashMap<u32, (Instant, Instant)>,
    /// (instance, generation) → when a poll first listed the room ([`JOIN_GRACE`]).
    first_seen: HashMap<(String, u64), Instant>,
    /// The registry was polled since tf-hostd started: a session it does not list has no room.
    polled: bool,
    /// When this daemon's omp data plane started ([`STARTUP_GRACE`]).
    started: Option<Instant>,
}

/// What a failed join means for the next one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FailKind {
    /// Retrying can work: the host is starting, busy, rotating or reconnecting.
    Transient,
    /// The host kept the room open but sent no welcome / snapshot in time: the next join waits
    /// longer, and repeated timeouts reset the room.
    TimedOut,
    /// Retrying alone cannot fix it (another relay answers on our port, a link we cannot use).
    Hard,
    /// The host speaks another collab protocol.
    Unsupported,
}

#[derive(Debug)]
struct JoinError {
    msg: String,
    kind: FailKind,
    /// Room the join targeted (for a reset).
    room_id: Option<String>,
}

impl JoinError {
    fn new(kind: FailKind, msg: impl Into<String>) -> Self {
        Self { msg: msg.into(), kind, room_id: None }
    }

    fn registry(e: RegistryError) -> Self {
        let kind = if matches!(e, RegistryError::BadLink(_)) { FailKind::Hard } else { FailKind::Transient };
        Self::new(kind, e.to_string())
    }

    fn guest(e: GuestError, room_id: &str) -> Self {
        let kind = match &e {
            GuestError::Timeout(_) => FailKind::TimedOut,
            GuestError::Rejected(m) if m.contains("protocol mismatch") => FailKind::Unsupported,
            _ => FailKind::Transient,
        };
        Self { msg: e.to_string(), kind, room_id: Some(room_id.to_string()) }
    }
}

/// Consecutive failed joins of one room (instance + generation).
#[derive(Debug, Clone)]
struct JoinFailure {
    generation: u64,
    error: String,
    kind: FailKind,
    /// Failed joins in a row.
    streak: u32,
    /// Of those, joins that timed out waiting for the host.
    timeouts: u32,
    /// Room of the last attempt (what a reset closes).
    room: Option<String>,
    retry_at: Instant,
    /// Last poll that listed the room.
    seen_at: Instant,
}

impl JoinFailure {
    fn new(generation: u64, now: Instant) -> Self {
        Self { generation, error: String::new(), kind: FailKind::Transient, streak: 0, timeouts: 0, room: None, retry_at: now, seen_at: now }
    }

    /// Counts a failed join and schedules the next one. True when the room should be reset first.
    fn record(&mut self, e: &JoinError, now: Instant) -> bool {
        self.streak += 1;
        if e.kind == FailKind::TimedOut {
            self.timeouts += 1;
        }
        self.error = e.msg.clone();
        self.kind = e.kind;
        if e.room_id.is_some() {
            self.room = e.room_id.clone();
        }
        self.retry_at = now + join_backoff(self.streak);
        self.seen_at = now;
        e.kind == FailKind::TimedOut && self.timeouts >= RESET_AFTER_TIMEOUTS
    }

    fn link(&self) -> LinkStatus {
        match self.kind {
            FailKind::Unsupported => LinkStatus::new(LinkState::Unsupported, None, Some(LinkVia::Collab), Some(self.error.clone())),
            FailKind::Hard => LinkStatus::new(LinkState::Error, None, Some(LinkVia::Collab), Some(self.error.clone())),
            FailKind::Transient | FailKind::TimedOut => LinkStatus::connecting(
                LinkReason::JoinFailed,
                Some(LinkVia::Collab),
                format!("join attempt {} failed: {}; retrying", self.streak, self.error),
            ),
        }
    }
}

/// Delay before the next join after `streak` consecutive failures: 2, 4, 8 … 60 s, ±25 %.
fn join_backoff(streak: u32) -> Duration {
    let base = JOIN_BACKOFF_BASE.saturating_mul(1u32 << streak.saturating_sub(1).min(5)).min(JOIN_BACKOFF_MAX);
    let mut r = [0u8; 2];
    let _ = getrandom::fill(&mut r);
    base.mul_f64(0.75 + f64::from(u16::from_le_bytes(r)) / f64::from(u16::MAX) * 0.5)
}

/// Whether omp process `pid` was started with TeleFlock's settings overlay (`--config
/// …/omp-overlay.yml`, which turns collab sharing on). Linux only (`/proc`); false elsewhere.
fn launched_with_overlay(pid: u32) -> bool {
    std::fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|raw| overlay_in_cmdline(&raw))
}

/// `--config <…/omp-overlay.yml>` / `--config=<…>` among NUL-separated argv.
fn overlay_in_cmdline(raw: &[u8]) -> bool {
    let mut args = raw.split(|b| *b == 0);
    while let Some(arg) = args.next() {
        let path = match arg.strip_prefix(b"--config=") {
            Some(p) => p,
            None if arg == b"--config" => args.next().unwrap_or_default(),
            None => continue,
        };
        if path.ends_with(b"omp-overlay.yml") {
            return true;
        }
    }
    false
}

pub(crate) struct Inner {
    relay_port: u16,
    relay: tokio::sync::Mutex<Option<Relay>>,
    relay_ok: AtomicBool,
    /// Last bind failure while the relay is down.
    relay_down: Mutex<Option<RelayDown>>,
    registry: Registry,
    reg: Mutex<Registryish>,
    pub(crate) sessions: RwLock<HashMap<String, Arc<OmpSession>>>,
    pub(crate) updates: broadcast::Sender<OmpUpdate>,
    repoll: Notify,
    pub(crate) persist: Arc<Persist>,
    /// Where the sessions' row notes live ([`crate::notes`]).
    pub(crate) notes: std::path::PathBuf,
    /// Where the sessions' live rows live ([`crate::live_rows`]).
    pub(crate) rows: std::path::PathBuf,
    pub(crate) cancel: CancellationToken,
    /// The companion-extension server: bridges ≥ 2.0 serve their sessions ([`crate::feed`]).
    pub(crate) bridge: BridgeHandle,
    /// Whose turn it is to read a session whole.
    turns: Arc<Turns>,
    /// omp's sessions dir, where the settle watchdog looks up the file of a session no bridge
    /// names ([`crate::settle`]; tests point it at their own).
    pub(crate) sessions_root: Mutex<std::path::PathBuf>,
}

impl Inner {
    pub(crate) fn session(&self, session_id: &str) -> Option<Arc<OmpSession>> {
        self.sessions.read().unwrap_or_else(|p| p.into_inner()).get(session_id).cloned()
    }

    /// Drops `session` from the map (unless a newer one took its id) and ends it.
    pub(crate) fn forget(&self, session: &Arc<OmpSession>, reason: &str) {
        {
            let mut map = self.sessions.write().unwrap_or_else(|p| p.into_inner());
            if map.get(&session.session_id).is_some_and(|s| Arc::ptr_eq(s, session)) {
                map.remove(&session.session_id);
            }
        }
        session.end(reason);
        let _ = self.updates.send(OmpUpdate::Registry);
    }

    /// The registry row of the newest room of `session_id`.
    pub(crate) fn room_of(&self, session_id: &str) -> Option<HostEntry> {
        let reg = self.reg.lock().unwrap_or_else(|p| p.into_inner());
        reg.rows.iter().filter(|r| r.session_id.as_deref() == Some(session_id)).max_by_key(|r| r.generation).cloned()
    }

    pub(crate) fn repoll(&self) {
        self.repoll.notify_one();
    }

    /// omp process `pid` had a TeleFlock bridge (≥ 2.0) until now: none of its rooms is joined for
    /// [`BRIDGE_MEMORY`].
    pub(crate) fn saw_bridge(&self, pid: u32) {
        self.reg.lock().unwrap_or_else(|p| p.into_inner()).bridged.insert(pid, Instant::now());
    }
}

/// Shared handle (cheap to clone).
#[derive(Clone)]
pub struct OmpHandle {
    inner: Arc<Inner>,
}

impl OmpHandle {
    /// Starts the relay (retrying in the background if the port is busy), the registry poller
    /// and the bridge data plane ([`crate::feed`]).
    pub async fn start(relay_port: u16, persist: Arc<Persist>, cancel: CancellationToken, bridge: BridgeHandle) -> Self {
        Self::start_with(relay_port, persist, cancel, bridge, Registry::new()).await
    }

    /// [`Self::start`] polling `registry` (tests: a registry dir of their own).
    pub(crate) async fn start_with(relay_port: u16, persist: Arc<Persist>, cancel: CancellationToken, bridge: BridgeHandle, registry: Registry) -> Self {
        let (updates, _) = broadcast::channel(4096);
        let events = bridge.subscribe();
        let inner = Arc::new(Inner {
            relay_port,
            relay: tokio::sync::Mutex::new(None),
            relay_ok: AtomicBool::new(false),
            relay_down: Mutex::new(None),
            registry,
            reg: Mutex::new(Registryish { started: Some(Instant::now()), ..Registryish::default() }),
            sessions: RwLock::new(HashMap::new()),
            updates,
            repoll: Notify::new(),
            notes: crate::notes::dir(persist.home()),
            rows: crate::live_rows::dir(persist.home()),
            persist,
            cancel,
            bridge,
            turns: Arc::default(),
            sessions_root: Mutex::new(crate::ops::host::omp_agent_dir().join("sessions")),
        });
        let me = Self { inner };
        me.try_start_relay().await;
        tokio::spawn(relay_keeper(Arc::downgrade(&me.inner)));
        tokio::spawn(poll_loop(Arc::downgrade(&me.inner)));
        tokio::spawn(crate::feed::bridge_events(Arc::downgrade(&me.inner), events));
        me
    }

    async fn try_start_relay(&self) -> bool {
        let mut slot = self.inner.relay.lock().await;
        if slot.is_some() {
            return true;
        }
        let port = self.inner.relay_port;
        let mut cfg = RelayConfig::new(port);
        cfg.idle_timeout = RELAY_IDLE;
        match Relay::start(cfg).await {
            Ok(r) => {
                info!(port = r.port(), "collab relay listening");
                *slot = Some(r);
                self.inner.relay_ok.store(true, Ordering::Relaxed);
                self.inner.relay_down.lock().unwrap_or_else(|p| p.into_inner()).take();
                let _ = self.inner.updates.send(OmpUpdate::Registry);
                true
            }
            Err(e) => {
                let down = if e.kind() == std::io::ErrorKind::AddrInUse {
                    RelayDown::PortInUse
                } else {
                    RelayDown::Other(e.to_string())
                };
                let mut last = self.inner.relay_down.lock().unwrap_or_else(|p| p.into_inner());
                // Logged loudly once per distinct failure; the keeper retries every 5 s.
                if last.as_ref() != Some(&down) {
                    match &down {
                        RelayDown::PortInUse => {
                            error!(port, "collab relay cannot listen: another process holds 127.0.0.1:{port}; not joining rooms until it is free")
                        }
                        RelayDown::Other(_) => error!(port, "collab relay bind failed: {e}"),
                    }
                    *last = Some(down);
                    drop(last);
                    let _ = self.inner.updates.send(OmpUpdate::Registry);
                } else {
                    debug!(port, "collab relay bind still failing: {e}");
                }
                false
            }
        }
    }

    pub fn relay_listening(&self) -> bool {
        self.inner.relay_ok.load(Ordering::Relaxed)
    }

    /// The setup issue for a relay that is not listening (`relay-port-in-use` / `relay-down`).
    pub fn relay_issue(&self) -> Option<SetupIssue> {
        let down = self.inner.relay_down.lock().unwrap_or_else(|p| p.into_inner()).clone();
        relay_issue(self.inner.relay_port, self.relay_listening(), down.as_ref())
    }

    pub fn relay_port(&self) -> u16 {
        self.inner.relay_port
    }

    pub fn subscribe(&self) -> broadcast::Receiver<OmpUpdate> {
        self.inner.updates.subscribe()
    }

    /// Polls the registry now (after `agent.connect`, agent start, rotations).
    pub fn repoll(&self) {
        self.inner.repoll.notify_one();
    }

    /// Tests: where the settle watchdog looks up session files no bridge names.
    #[cfg(test)]
    pub(crate) fn set_sessions_root(&self, root: std::path::PathBuf) {
        *self.inner.sessions_root.lock().unwrap_or_else(|p| p.into_inner()) = root;
    }

    /// A compaction asked of a bridge before 2.12.0 is over: its answer says how it ended, the live
    /// feed doesn't.
    pub(crate) async fn compaction_over(&self, session_id: &str, end: &tf_collab::replica::CompactionEnd) {
        let Some(session) = self.session(session_id) else { return };
        let now = now_ms();
        let (update, absorbed) = {
            let mut st = session.lock();
            let mut update = st.replica.compaction_over(end, now);
            let absorbed = session.absorb(&mut st, &mut update);
            (update, absorbed)
        };
        publish(&self.inner, &session, &update, absorbed, now, false).await;
    }

    /// `agent.connect` on a session that is still connecting: subscribe its bridge feed again, or
    /// retry its join (or its guest's reconnect) now instead of after the backoff, and reset the
    /// room first when its joins have been timing out.
    pub async fn retry_now(&self, session_id: &str) {
        let mut reset = None;
        if let Some(s) = self.session(session_id) {
            if s.link().0 != LinkState::Live {
                s.awaited();
                if let Some(guest) = s.guest() {
                    let _ = guest.resync();
                }
                s.feed_kick.notify_one();
            }
        } else {
            let mut reg = self.inner.reg.lock().unwrap_or_else(|p| p.into_inner());
            let row = reg.rows.iter().filter(|r| r.session_id.as_deref() == Some(session_id)).max_by_key(|r| r.generation).cloned();
            if let Some(f) = row.and_then(|r| reg.failures.get_mut(&r.instance_id)) {
                f.retry_at = Instant::now();
                if f.timeouts > 0 {
                    reset = f.room.clone();
                }
            }
        }
        if let Some(b) = self.inner.bridge.by_session(session_id).filter(|b| b.caps.data_plane()) {
            crate::feed::attach(&self.inner, &b);
        }
        if let Some(room) = reset {
            reset_room(&self.inner, &room).await;
        }
        self.repoll();
    }

    pub fn session(&self, session_id: &str) -> Option<Arc<OmpSession>> {
        self.inner.session(session_id)
    }

    /// Somebody waits for omp session `session_id` to be live ([`OmpSession::awaited`]).
    pub(crate) fn awaited(&self, session_id: &str) {
        if let Some(s) = self.session(session_id).filter(|s| s.link().0 != LinkState::Live) {
            s.awaited();
        }
    }

    pub fn session_by_pid(&self, pid: u32) -> Option<Arc<OmpSession>> {
        self.inner.sessions.read().unwrap_or_else(|p| p.into_inner()).values().find(|s| s.pid() == pid).cloned()
    }

    pub fn sessions(&self) -> Vec<Arc<OmpSession>> {
        self.inner.sessions.read().unwrap_or_else(|p| p.into_inner()).values().cloned().collect()
    }

    /// Latest registry row for an omp session (any relay).
    pub fn registry_row(&self, session_id: &str) -> Option<HostEntry> {
        let reg = self.inner.reg.lock().unwrap_or_else(|p| p.into_inner());
        reg.rows.iter().filter(|r| r.session_id.as_deref() == Some(session_id)).max_by_key(|r| r.generation).cloned()
    }

    pub fn registry_row_by_pid(&self, pid: u32) -> Option<HostEntry> {
        let reg = self.inner.reg.lock().unwrap_or_else(|p| p.into_inner());
        reg.rows.iter().filter(|r| r.pid == pid).max_by_key(|r| r.generation).cloned()
    }

    /// Link of an omp session no replica serves (yet). `pids` are the pane's foreground
    /// processes (`None`: not read yet); `shares_by_default`: omp's global config shares every
    /// session on our relay.
    pub fn link_without_guest(&self, session_id: Option<&str>, pids: Option<&[u32]>, shares_by_default: bool) -> LinkStatus {
        let bridge = &self.inner.bridge;
        let bridged = session_id.and_then(|sid| bridge.by_session(sid)).or_else(|| pids.into_iter().flatten().find_map(|p| bridge.by_pid(*p)));
        if bridged.as_ref().is_some_and(|b| b.caps.data_plane()) {
            return LinkStatus::connecting(LinkReason::Syncing, Some(LinkVia::Bridge), "TeleFlock's bridge in omp is connected; loading the session");
        }
        let port = self.inner.relay_port;
        let relay_down = !self.relay_listening();
        let mut reg = self.inner.reg.lock().unwrap_or_else(|p| p.into_inner());
        let row = session_id
            .and_then(|sid| reg.rows.iter().filter(|r| r.session_id.as_deref() == Some(sid)).max_by_key(|r| r.generation))
            .cloned();
        let Some(row) = row else {
            // No room yet. An omp that will share is still starting (minutes on a slow host).
            let now = Instant::now();
            reg.awaiting.retain(|_, (_, last)| now.duration_since(*last) < ROOM_WAIT);
            // tf-hostd itself just started: omp's room list is not read yet, or bridges (which
            // reconnect within seconds) and the pane's processes may not be known yet. Nothing
            // says "not shared" so far.
            if !reg.polled || reg.started.is_some_and(|t| now.duration_since(t) < STARTUP_GRACE) {
                return LinkStatus::connecting(LinkReason::Starting, None, "TeleFlock just started; waiting for this omp's bridge or collab room");
            }
            let Some(&pid) = pids.unwrap_or_default().iter().find(|p| shares_by_default || launched_with_overlay(**p)) else {
                return LinkStatus::not_shared(
                    LinkReason::NoRoom,
                    "this omp session is not shared with TeleFlock: it has no collab room on the TeleFlock relay and no TeleFlock bridge 2.0",
                );
            };
            let (first, last) = reg.awaiting.entry(pid).or_insert((now, now));
            *last = now;
            return if relay_down {
                LinkStatus::connecting(LinkReason::RelayDown, Some(LinkVia::Collab), format!("the TeleFlock relay is not listening on 127.0.0.1:{port}, so omp cannot open its collab room"))
            } else if now.duration_since(*first) < ROOM_WAIT {
                LinkStatus::connecting(LinkReason::Starting, None, "omp is starting; waiting for its TeleFlock bridge or collab room")
            } else {
                LinkStatus::not_shared(LinkReason::NoRoom, "omp has not opened a collab room on the TeleFlock relay")
            };
        };
        if reg.foreign.contains(&(row.instance_id.clone(), row.generation)) {
            return LinkStatus::not_shared(LinkReason::SharedElsewhere, "omp shares this session on another relay, not on TeleFlock's");
        }
        if row.access != "control" {
            return LinkStatus::not_shared(
                LinkReason::ViewOnly,
                format!("omp's collab room for this session grants `{}` access; TeleFlock needs control", row.access),
            );
        }
        if relay_down {
            return LinkStatus::connecting(LinkReason::RelayDown, Some(LinkVia::Collab), format!("the TeleFlock relay is not listening on 127.0.0.1:{port}"));
        }
        if let Some(f) = reg.failures.get(&row.instance_id).filter(|f| f.generation == row.generation && f.streak > 0) {
            return f.link();
        }
        // Its omp's bridge may still say hello (omp starting, or tf-hostd restarted and the
        // bridge reconnecting): the room is not joined before JOIN_GRACE ([`poll_once`]).
        let listed = reg.first_seen.get(&(row.instance_id.clone(), row.generation)).copied();
        if bridged.is_none() && bridge.by_pid(row.pid).is_none() && listed.is_none_or(|t| t.elapsed() < JOIN_GRACE) {
            return LinkStatus::connecting(LinkReason::Starting, None, "waiting for TeleFlock's bridge in omp to connect before joining its collab room");
        }
        LinkStatus::connecting(LinkReason::Joining, Some(LinkVia::Collab), "joining omp's collab room")
    }

    /// Today's (host-local) usage across every replica.
    pub fn usage_today(&self) -> UsageTotals {
        let day = local_day(now_ms());
        self.inner.persist.read(|d| d.usage.day(&day))
    }

    pub async fn shutdown(&self) {
        let sessions: Vec<_> = self.inner.sessions.write().unwrap_or_else(|p| p.into_inner()).drain().map(|(_, s)| s).collect();
        for s in sessions {
            s.end("tf-hostd stopped");
        }
        if let Some(relay) = self.inner.relay.lock().await.take() {
            relay.shutdown().await;
        }
        self.inner.relay_ok.store(false, Ordering::Relaxed);
    }
}

async fn relay_keeper(weak: Weak<Inner>) {
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let Some(inner) = weak.upgrade() else { return };
        if inner.cancel.is_cancelled() {
            return;
        }
        if !inner.relay_ok.load(Ordering::Relaxed) {
            let h = OmpHandle { inner };
            h.try_start_relay().await;
        }
    }
}

async fn poll_loop(weak: Weak<Inner>) {
    loop {
        let Some(inner) = weak.upgrade() else { return };
        if inner.cancel.is_cancelled() {
            return;
        }
        poll_once(&inner).await;
        let wait = async {
            tokio::select! {
                _ = inner.repoll.notified() => {}
                _ = tokio::time::sleep(POLL_EVERY) => {}
                _ = inner.cancel.cancelled() => {}
            }
        };
        wait.await;
    }
}

/// The first poll happened, or the startup grace ([`STARTUP_GRACE`]) just ended: links that
/// waited for either are read again (`true`: announce it).
fn startup_over(reg: &mut Registryish, now: Instant) -> bool {
    let first = !std::mem::replace(&mut reg.polled, true);
    let grace = reg.started.is_some_and(|t| now.duration_since(t) >= STARTUP_GRACE);
    if grace {
        reg.started = None;
    }
    first || grace
}

/// What feeds the sessions, for a registry poll: the collab rooms joined (instance, generation),
/// and the sessions the bridge serves, brings up or had within [`BRIDGE_MEMORY`] (their rooms are
/// never joined). The map's lock is let go before any session's is taken: a session held
/// for long (a resync rebuilding its replica from a large file) must not hold up the map's
/// writers (a bridge's hello, a session's end), nor the readers std's `RwLock` queues behind a
/// waiting writer (every op, the boards).
fn session_feeds(sessions: &RwLock<HashMap<String, Arc<OmpSession>>>) -> (HashSet<(String, u64)>, HashSet<String>) {
    let sessions: Vec<Arc<OmpSession>> = sessions.read().unwrap_or_else(|p| p.into_inner()).values().cloned().collect();
    let (mut joined, mut held) = (HashSet::new(), HashSet::new());
    for s in sessions {
        let st = s.lock();
        match &st.transport {
            Transport::Collab(r) => {
                joined.insert((r.instance_id.clone(), r.generation));
            }
            Transport::Bridge { .. } => {
                held.insert(s.session_id.clone());
            }
            Transport::Detached => {
                // A session its room left (served from its file meanwhile) waits for a join.
                if st.room_lost.is_none() && st.bridge_lost.is_none_or(|(at, _)| at.elapsed() < BRIDGE_MEMORY) {
                    held.insert(s.session_id.clone());
                }
            }
        }
    }
    (joined, held)
}

async fn poll_once(inner: &Arc<Inner>) {
    crate::feed::reconcile(inner);
    let rows = match inner.registry.poll().await {
        Ok(rows) => rows,
        Err(e) => {
            debug!("registry poll: {e}");
            if startup_over(&mut inner.reg.lock().unwrap_or_else(|p| p.into_inner()), Instant::now()) {
                let _ = inner.updates.send(OmpUpdate::Registry);
            }
            return;
        }
    };
    // What the sessions are fed by, read before the registry lock (sessions lock first).
    let (joined, held) = session_feeds(&inner.sessions);
    // omp processes a TeleFlock bridge ≥ 2.0 serves now.
    let bridged: Vec<u32> = inner.bridge.sessions().into_iter().filter(|b| b.caps.data_plane()).map(|b| b.pid).collect();
    let mut to_join = Vec::new();
    let changed;
    {
        let mut reg = inner.reg.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        changed = !same_rows(&reg.rows, &rows) | startup_over(&mut reg, now);
        for pid in bridged {
            reg.bridged.insert(pid, now);
        }
        reg.bridged.retain(|_, at| now.duration_since(*at) < BRIDGE_MEMORY);
        for row in &rows {
            if let Some(f) = reg.failures.get_mut(&row.instance_id).filter(|f| f.generation == row.generation) {
                f.seen_at = now;
            }
            // It has a room: a later gap (a busy host missing polls) starts a fresh room wait.
            reg.awaiting.remove(&row.pid);
            let key = (row.instance_id.clone(), row.generation);
            let first_seen = *reg.first_seen.entry(key.clone()).or_insert(now);
            let Some(sid) = row.session_id.as_deref() else { continue };
            if !row.relay_connected || row.access != "control" {
                continue;
            }
            if joined.contains(&key) || reg.foreign.contains(&key) || reg.joining.contains(&row.instance_id) {
                continue;
            }
            // A bridge ≥ 2.0 serves this omp process, or did within BRIDGE_MEMORY: its room stays
            // unjoined (omp only mirrors into a room while a guest is in it, and a join makes it
            // serialize the whole session); its session file serves the session meanwhile.
            let pid_bridge = inner.bridge.by_pid(row.pid);
            if held.contains(sid)
                || pid_bridge.as_ref().is_some_and(|b| b.caps.data_plane())
                || inner.bridge.by_session(sid).is_some_and(|b| b.caps.data_plane())
                || reg.bridged.contains_key(&row.pid)
            {
                continue;
            }
            // Its bridge may still be (re)connecting: give it the grace, unless the process's
            // bridge already said it cannot serve sessions.
            if pid_bridge.is_none() && now.duration_since(first_seen) < JOIN_GRACE {
                continue;
            }
            if reg.failures.get(&row.instance_id).is_some_and(|f| f.generation == row.generation && f.retry_at > now) {
                continue;
            }
            reg.joining.insert(row.instance_id.clone());
            to_join.push(row.clone());
        }
        let live: HashSet<&str> = rows.iter().map(|r| r.instance_id.as_str()).collect();
        // A busy host can miss polls: its failures (backoff, escalated timeouts) outlive the row.
        reg.failures.retain(|_, f| now.duration_since(f.seen_at) < FAILURE_FORGET);
        reg.foreign.retain(|(i, _)| live.contains(i.as_str()));
        reg.first_seen.retain(|(i, _), _| live.contains(i.as_str()));
        reg.rows = rows;
    }
    if changed {
        let _ = inner.updates.send(OmpUpdate::Registry);
    }
    for row in to_join {
        let inner = inner.clone();
        tokio::spawn(async move {
            let (instance, generation) = (row.instance_id.clone(), row.generation);
            let (session_id, pid) = (row.session_id.clone(), row.pid);
            let timeouts = {
                let reg = inner.reg.lock().unwrap_or_else(|p| p.into_inner());
                reg.failures.get(&instance).filter(|f| f.generation == generation).map_or(0, |f| f.timeouts)
            };
            let res = join(&inner, row, JoinTimeouts::escalated(timeouts)).await;
            let mut reset = None;
            let mut failed = None;
            {
                let mut reg = inner.reg.lock().unwrap_or_else(|p| p.into_inner());
                reg.joining.remove(&instance);
                match res {
                    Ok(()) => {
                        reg.failures.remove(&instance);
                    }
                    Err(e) => {
                        let now = Instant::now();
                        let f = reg.failures.entry(instance.clone()).or_insert_with(|| JoinFailure::new(generation, now));
                        if f.generation != generation {
                            *f = JoinFailure::new(generation, now);
                        }
                        if f.record(&e, now) {
                            reset = f.room.clone();
                        }
                        let retry_in = f.retry_at.saturating_duration_since(now);
                        warn!(instance, attempt = f.streak, ?retry_in, "join failed: {}", e.msg);
                        failed = Some(f.link());
                    }
                }
            }
            if let Some(room) = reset {
                reset_room(&inner, &room).await;
            }
            if let (Some(link), Some(sid)) = (failed, session_id) {
                serve_from_file(&inner, &sid, pid, link).await;
            }
            let _ = inner.updates.send(OmpUpdate::Registry);
        });
    }
}

/// A room hostd could not join: until a join works, its session is served from omp's session file
/// (found by the session id under omp's sessions dir; nothing live, no controls), so it shows a
/// transcript at all, its link saying why it is not live. The join that works takes the session
/// over ([`join`]); a session already served this way only takes the latest failure.
async fn serve_from_file(inner: &Arc<Inner>, session_id: &str, pid: u32, link: LinkStatus) {
    if let Some(s) = inner.session(session_id) {
        let changed = {
            let mut st = s.lock();
            matches!(st.transport, Transport::Detached) && st.room_lost.is_some() && st.set_link(link)
        };
        if changed {
            let _ = inner.updates.send(OmpUpdate::Changed { session_id: session_id.to_owned() });
        }
        return;
    }
    let root = inner.sessions_root.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let id = session_id.to_owned();
    if tokio::task::spawn_blocking(move || crate::artifacts::find_session_file(&root, &id)).await.ok().flatten().is_none() {
        return;
    }
    let session = Arc::new(OmpSession::new(session_id, pid, &inner.persist, inner.bridge.clone()));
    {
        let mut st = session.lock();
        st.room_lost = Some(Instant::now());
        st.set_link(link);
    }
    {
        let mut map = inner.sessions.write().unwrap_or_else(|p| p.into_inner());
        // A join or a bridge got there first.
        if map.contains_key(session_id) {
            return;
        }
        map.insert(session_id.to_owned(), session.clone());
    }
    info!(session = %session_id, pid, "omp's collab room could not be joined; showing the session from its file meanwhile");
    spawn_session_loops(inner, &session);
    let _ = inner.updates.send(OmpUpdate::Registry);
}

/// Resets a room whose host stopped answering joins ([`Relay::reset_room`]).
async fn reset_room(inner: &Inner, room_id: &str) {
    let relay = inner.relay.lock().await;
    if relay.as_ref().is_some_and(|r| r.reset_room(room_id)) {
        info!("collab room reset: its host kept the room open but let {RESET_AFTER_TIMEOUTS}+ joins time out");
    }
}

fn same_rows(a: &[HostEntry], b: &[HostEntry]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.instance_id == y.instance_id
                && x.generation == y.generation
                && x.session_id == y.session_id
                && x.relay_connected == y.relay_connected
                && x.access == y.access
        })
}

async fn join(inner: &Arc<Inner>, row: HostEntry, timeouts: JoinTimeouts) -> Result<(), JoinError> {
    let session_id = row.session_id.clone().ok_or_else(|| JoinError::new(FailKind::Transient, "no session id"))?;
    let link = inner.registry.link(&row.instance_id, Access::Control).await.map_err(JoinError::registry)?;
    if loopback_port(&link.link.ws_url) != Some(inner.relay_port) {
        debug!(instance = %row.instance_id, url = %link.link.ws_url, "room is on another relay");
        inner.reg.lock().unwrap_or_else(|p| p.into_inner()).foreign.insert((row.instance_id.clone(), link.generation));
        return Ok(());
    }
    let own = inner.relay.lock().await.as_ref().map(|r| (r.identity(), r.local_addr()));
    let relay_url = verify_room_relay(own, inner.relay_port, &link.link.ws_url).await?;
    let room = link.link.with_relay(&relay_url).map_err(|e| JoinError::new(FailKind::Hard, e.to_string()))?;
    let room_id = room.room_id.clone();
    let (guest, rx) = Guest::connect_with(room, GUEST_NAME, timeouts).await.map_err(|e| JoinError::guest(e, &room_id))?;
    let token = next_token();
    let room = CollabRoom { guest: guest.clone(), instance_id: row.instance_id.clone(), generation: link.generation, room_id, token };
    let joining = LinkStatus::connecting(LinkReason::Joining, Some(LinkVia::Collab), "joining omp's collab room");
    // A session whose bridge went away keeps its replica and subscribers: the room takes over.
    if let Some(s) = inner.session(&session_id).filter(|s| !s.is_closed()) {
        // Before the room's snapshot reaches the replica (events wait in `rx`).
        load_notes(inner, &s).await;
        let mut st = s.lock();
        match st.transport {
            Transport::Detached => {
                st.transport = Transport::Collab(room);
                let why = if st.bridge_lost.is_some() {
                    "TeleFlock's bridge in omp is gone; showing the session through omp's collab room instead"
                } else {
                    "joining omp's collab room again"
                };
                st.room_lost = None;
                st.set_link(LinkStatus::connecting(LinkReason::Joining, Some(LinkVia::Collab), why));
                s.set_data_plane(&mut st, None);
                drop(st);
                s.set_pid(row.pid);
                info!(session = %session_id, instance = %row.instance_id, generation = link.generation, "collab room takes the session over");
                tokio::spawn(pump(Arc::downgrade(inner), s, rx, token));
                let _ = inner.updates.send(OmpUpdate::Registry);
                return Ok(());
            }
            Transport::Bridge { .. } => {
                // The bridge came back while the join ran: it keeps serving the session.
                drop(st);
                guest.close();
                return Ok(());
            }
            Transport::Collab(_) => {}
        }
    }
    let session = Arc::new(OmpSession::new(&session_id, row.pid, &inner.persist, inner.bridge.clone()));
    load_notes(inner, &session).await;
    {
        let mut st = session.lock();
        st.transport = Transport::Collab(room);
        st.set_link(joining);
    }
    let (old, same_omp) = {
        let mut map = inner.sessions.write().unwrap_or_else(|p| p.into_inner());
        let old = map.insert(session_id.clone(), session.clone());
        let same_omp: Vec<Arc<OmpSession>> = map.values().filter(|s| s.session_id != session_id && s.pid() == row.pid).cloned().collect();
        (old, same_omp)
    };
    if let Some(old) = old {
        old.end("session moved to a new room");
    }
    // The same omp went on in another session (`/new`, `/resume`): a session its room had left and
    // that only its file served is over. Read with the map's lock let go: a session held for long
    // (a rebuild from a large file) must not hold up the map's other users.
    for s in same_omp {
        let left = s.lock().room_lost.is_some();
        if left {
            inner.forget(&s, "omp switched to another session");
        }
    }
    info!(session = %session_id, instance = %row.instance_id, generation = link.generation, pid = row.pid, "joined omp session");
    tokio::spawn(pump(Arc::downgrade(inner), session.clone(), rx, token));
    spawn_session_loops(inner, &session);
    Ok(())
}

/// The loops every session runs for its lifetime, whatever feeds it: the collab journal reader
/// (idle while a bridge serves it), the artifacts tail and the settle watchdog.
pub(crate) fn spawn_session_loops(inner: &Arc<Inner>, session: &Arc<OmpSession>) {
    tokio::spawn(journal_loop(Arc::downgrade(inner), session.clone()));
    tokio::spawn(artifact_loop(Arc::downgrade(inner), session.clone()));
    tokio::spawn(crate::settle::watch(Arc::downgrade(inner), session.clone()));
}

/// Keeps the image originals the replica linked across restarts (see [`crate::originals`]).
fn persist_originals(inner: &Inner, session_id: &str, signals: &[Signal]) {
    for signal in signals {
        if let Signal::OriginalsKept { id, originals } = signal {
            inner.persist.update(|d| d.originals.entry(session_id.to_owned()).or_default().insert(id.clone(), originals.clone()));
        }
    }
}

/// Appends the row notes the replica took ([`Signal::Noted`]) to the session's notes file (see
/// [`crate::notes`]), off the runtime.
fn persist_notes(inner: &Inner, session_id: &str, signals: &[Signal]) {
    let notes: Vec<(String, RowNote)> = signals
        .iter()
        .filter_map(|s| match s {
            Signal::Noted { id, note } => Some((id.clone(), note.clone())),
            _ => None,
        })
        .collect();
    if notes.is_empty() {
        return;
    }
    let (dir, sid) = (inner.notes.clone(), session_id.to_owned());
    tokio::task::spawn_blocking(move || {
        if let Err(e) = crate::notes::append(&dir, &sid, &notes) {
            warn!(session = %sid, "keep row notes: {e}");
        }
    });
}

/// Appends the rows the replica kept ([`Signal::RowKept`]) to the session's live rows file (see
/// [`crate::live_rows`]), off the runtime.
fn persist_live_rows(inner: &Inner, session_id: &str, signals: &[Signal]) {
    let rows: Vec<LiveRow> = signals
        .iter()
        .filter_map(|s| match s {
            Signal::RowKept { row } => Some(row.clone()),
            _ => None,
        })
        .collect();
    if rows.is_empty() {
        return;
    }
    let (dir, sid) = (inner.rows.clone(), session_id.to_owned());
    tokio::task::spawn_blocking(move || {
        if let Err(e) = crate::live_rows::append(&dir, &sid, &rows) {
            warn!(session = %sid, "keep live rows: {e}");
        }
    });
}

/// Hands the session's persisted row notes ([`crate::notes`]) and live rows ([`crate::live_rows`])
/// to its replica, once, before its first snapshot: the rows it rebuilds from the session after a
/// tf-hostd restart then come out as they were built live, the live rows where they were.
pub(crate) async fn load_notes(inner: &Inner, session: &OmpSession) {
    if session.lock().notes_loaded {
        return;
    }
    let (notes_dir, rows_dir, sid) = (inner.notes.clone(), inner.rows.clone(), session.session_id.clone());
    let (notes, rows) = tokio::task::spawn_blocking(move || (crate::notes::load(&notes_dir, &sid), crate::live_rows::load(&rows_dir, &sid)))
        .await
        .unwrap_or_default();
    let mut st = session.lock();
    if !std::mem::replace(&mut st.notes_loaded, true) {
        st.replica.keep_notes(notes);
        st.replica.keep_rows(rows);
    }
}

/// The link a collab guest's reconnect shows: omp closing its room (4001, then 4004 while the
/// relay waits for the host to come back) is not a network problem.
pub(crate) fn reconnect_status(code: u16, reason: &str, timed_out: bool) -> LinkStatus {
    let via = Some(LinkVia::Collab);
    match code {
        4001 | 4004 => LinkStatus::connecting(LinkReason::RoomClosed, via, "omp closed its collab room; waiting for omp to reopen it"),
        _ if timed_out => LinkStatus::connecting(
            LinkReason::Reconnecting,
            via,
            format!("omp did not send the session in time ({reason}); rejoining its collab room with a longer wait"),
        ),
        1012 => LinkStatus::connecting(LinkReason::Reconnecting, via, "rejoining omp's collab room after resetting it"),
        _ if reason.is_empty() => LinkStatus::connecting(LinkReason::Reconnecting, via, "lost the connection to omp's collab room; reconnecting"),
        _ => LinkStatus::connecting(LinkReason::Reconnecting, via, format!("lost the connection to omp's collab room ({reason}); reconnecting")),
    }
}

/// What a replica update means outside the session lock, once the session took it in: the replica's
/// own ui-responses, the usage ledger, pulses and signals for the boards, persisted image originals.
/// `changed`: the link or the feed changed (the boards re-read the session).
pub(crate) async fn publish(inner: &Inner, session: &Arc<OmpSession>, update: &tf_collab::Update, absorbed: Absorbed, now: Millis, changed: bool) {
    let sid = &session.session_id;
    if !update.replies.is_empty()
        && let Err(e) = session.send_replies(update.replies.clone()).await
    {
        warn!(session = %sid, "auto ui-response: {}", e.message);
    }
    observe_usage(inner, sid, absorbed.usage, now);
    if !update.pulses.is_empty() {
        let _ = inner.updates.send(OmpUpdate::Pulses { session_id: sid.clone(), pulses: update.pulses.clone() });
    }
    if !update.signals.is_empty() {
        persist_originals(inner, sid, &update.signals);
        persist_notes(inner, sid, &update.signals);
        persist_live_rows(inner, sid, &update.signals);
        if update.signals.iter().any(|s| matches!(s, Signal::TurnStarted | Signal::TurnEnded { .. } | Signal::Prompted { .. })) {
            session.journal_kick.notify_one();
        }
        let _ = inner.updates.send(OmpUpdate::Signals { session_id: sid.clone(), signals: update.signals.clone() });
    }
    if changed || update.meta_changed || update.liveness_changed || absorbed.events {
        let _ = inner.updates.send(OmpUpdate::Changed { session_id: sid.clone() });
    }
}

async fn pump(weak: Weak<Inner>, session: Arc<OmpSession>, mut rx: tokio::sync::mpsc::UnboundedReceiver<GuestEvent>, token: u64) {
    let sid = session.session_id.clone();
    // Reconnects in a row whose welcome/snapshot timed out (a resync resets it).
    let mut timeouts = 0u32;
    // Labs (`lab-faults`) and tests: frames are dropped from a matching one until the next
    // snapshot, as from a room that went silent until it was asked for everything again.
    #[cfg(any(test, feature = "lab-faults"))]
    let mut frozen = false;
    while let Some(ev) = rx.recv().await {
        #[cfg(any(test, feature = "lab-faults"))]
        match &ev {
            GuestEvent::Snapshot(_) => frozen = false,
            GuestEvent::Frame(frame) if frozen || crate::lab::freezes(frame) => {
                if !std::mem::replace(&mut frozen, true) {
                    warn!(session = %sid, "lab: the collab room goes silent here");
                }
                continue;
            }
            _ => {}
        }
        let Some(inner) = weak.upgrade() else { return };
        let now = now_ms();
        // Everything omp has: loaded while the copy so far goes on serving the session.
        let (ev, loaded, _loading) = match ev {
            GuestEvent::Snapshot(_) => {
                let loading = session.loading();
                match load_aside(&session, move |r| (r.apply(&ev, now), ev)).await {
                    Ok((loaded, ev)) => (ev, Some(loaded), Some(loading)),
                    Err(e) => return debug!(session = %sid, "{e}"),
                }
            }
            ev => (ev, None, None),
        };
        // Why the guest ended, and how the rejoin is paced (`None`: rotation or close, at once).
        let mut ended: Option<(String, Option<FailKind>)> = None;
        let mut reset = None;
        let (update, absorbed, room) = {
            let mut st = session.lock();
            // The bridge (back) or a newer room feeds the replica now: this guest is done.
            let room = match &st.transport {
                Transport::Collab(r) if r.token == token => (r.instance_id.clone(), r.generation, r.room_id.clone()),
                _ => return,
            };
            match &ev {
                GuestEvent::Snapshot(_) => {
                    // Live through the room; after the bridge went away, say why it is the room.
                    let status = match st.bridge_lost {
                        Some(_) => LinkStatus::new(
                            LinkState::Live,
                            Some(LinkReason::FallbackCollab),
                            Some(LinkVia::Collab),
                            Some("TeleFlock's bridge in omp is gone; showing the session through omp's collab room".into()),
                        ),
                        None => LinkStatus::live(LinkVia::Collab),
                    };
                    st.set_link(status);
                    timeouts = 0;
                    // Everything omp has, again: whatever the settle watchdog asked for is done.
                    st.settle.resynced();
                }
                GuestEvent::Reconnecting { code, reason, timed_out, .. } => {
                    st.set_link(reconnect_status(*code, reason, *timed_out));
                    if *timed_out {
                        timeouts += 1;
                        if timeouts >= RESET_AFTER_TIMEOUTS {
                            reset = Some(room.2.clone());
                        }
                    }
                }
                GuestEvent::Ended(reason) => {
                    let via = Some(LinkVia::Collab);
                    let (status, msg, pace) = match reason {
                        EndReason::Rejected(m) => (LinkStatus::new(LinkState::Unsupported, None, via, Some(m.clone())), m.clone(), Some(FailKind::Unsupported)),
                        EndReason::Fatal(m) => (LinkStatus::new(LinkState::Error, None, via, Some(m.clone())), m.clone(), Some(FailKind::Transient)),
                        EndReason::RoomGone => {
                            let msg = "omp closed its collab room; waiting for omp to reopen it".to_string();
                            (LinkStatus::connecting(LinkReason::RoomClosed, via, msg.clone()), msg, Some(FailKind::Transient))
                        }
                        EndReason::Bye(r) => {
                            let msg = if r.is_empty() { "omp switched to another session".to_string() } else { r.clone() };
                            (LinkStatus::connecting(LinkReason::Joining, via, msg.clone()), msg, None)
                        }
                        EndReason::Closed => (LinkStatus::connecting(LinkReason::Joining, via, "left the collab room"), "left the collab room".into(), None),
                    };
                    st.set_link(status);
                    // The room is gone, not the session (that is `bye`): it stays, replica and
                    // subscribers, its file serving it ([`crate::settle`]) until a join takes it back.
                    if pace.is_some() {
                        st.transport = Transport::Detached;
                        st.room_lost = Some(Instant::now());
                    }
                    ended = Some((msg, pace));
                }
                GuestEvent::Frame(_) => {}
            }
            // A room that left the session ends nothing for its subscribers.
            let kept = matches!(st.transport, Transport::Detached) && st.room_lost.is_some();
            let mut update = match loaded {
                Some(loaded) => loaded.take_over(&session, &mut st),
                None if kept => tf_collab::Update::default(),
                None => st.replica.apply(&ev, now),
            };
            let absorbed = session.absorb(&mut st, &mut update);
            (update, absorbed, room)
        };
        let link_changed = ended.is_some() || matches!(ev, GuestEvent::Snapshot(_) | GuestEvent::Reconnecting { .. });
        publish(&inner, &session, &update, absorbed, now, link_changed).await;
        if matches!(ev, GuestEvent::Snapshot(_)) {
            session.journal_kick.notify_one();
        }
        if let Some(room_id) = reset {
            reset_room(&inner, &room_id).await;
        }
        if let Some((reason, pace)) = ended {
            info!(session = %sid, "guest ended: {reason}");
            let (instance, generation, room_id) = room;
            if pace.is_none() {
                inner.forget(&session, &reason);
            } else {
                let _ = inner.updates.send(OmpUpdate::Registry);
            }
            if let Some(kind) = pace {
                // Rejoin through the registry after a backoff: a room that ends right after every
                // join must not spin.
                let now = Instant::now();
                let mut reg = inner.reg.lock().unwrap_or_else(|p| p.into_inner());
                let f = reg.failures.entry(instance).or_insert_with(|| JoinFailure::new(generation, now));
                if f.generation != generation {
                    *f = JoinFailure::new(generation, now);
                }
                f.record(&JoinError { msg: reason, kind, room_id: Some(room_id) }, now);
            }
            inner.repoll.notify_one();
            return;
        }
    }
}

/// Every ~2 s while a turn streams (goal progress is rewritten each turn).
const JOURNAL_EVERY: Duration = Duration::from_secs(2);

/// Reads the main session journal through the collab guest: omp does not mirror `mode_change` /
/// `custom` entries on the frame stream, so goal state (and plan mode, user todo edits)
/// only reach the replica this way. Idle while the bridge serves the session ([`crate::feed`]
/// reads the file itself).
async fn journal_loop(weak: Weak<Inner>, session: Arc<OmpSession>) {
    loop {
        let kicked = tokio::select! {
            _ = session.journal_kick.notified() => true,
            _ = tokio::time::sleep(JOURNAL_EVERY) => false,
        };
        if session.is_closed() {
            return;
        }
        let Some(inner) = weak.upgrade() else { return };
        if !kicked && !session.is_streaming() {
            continue;
        }
        let Some(guest) = session.guest() else { continue };
        if let Err(e) = read_journal(&inner, &session, &guest).await {
            debug!(session = %session.session_id, "journal read: {e}");
        }
    }
}

async fn read_journal(inner: &Arc<Inner>, session: &Arc<OmpSession>, guest: &Guest) -> Result<(), String> {
    // Each reply is capped at 4 MiB; keep reading until caught up.
    for _ in 0..64 {
        let (main, offset) = {
            let st = session.lock();
            let Some(main) = st.replica.main_agent_id().map(str::to_string) else { return Ok(()) };
            (main, st.replica.journal_offset())
        };
        let chunk = guest.fetch_transcript(&main, offset).await.map_err(|e| e.to_string())?;
        let done = chunk.text.is_empty() || chunk.error.is_some();
        let (changed, usage) = {
            let mut st = session.lock();
            if st.replica.journal_offset() != offset || !matches!(&st.transport, Transport::Collab(r) if r.guest.ptr_eq(guest)) {
                // Raced with a resync/rotation that reset the offset, or the bridge took over.
                return Ok(());
            }
            let mut update = st.replica.apply_journal(&chunk);
            let absorbed = session.absorb(&mut st, &mut update);
            (update.meta_changed || absorbed.events, absorbed.usage)
        };
        observe_usage(inner, &session.session_id, usage, now_ms());
        if changed {
            let _ = inner.updates.send(OmpUpdate::Changed { session_id: session.session_id.clone() });
        }
        if let Some(err) = chunk.error {
            return Err(err);
        }
        if done {
            return Ok(());
        }
    }
    Ok(())
}

/// The replica's session total when it changed since the last call (for the usage ledger).
fn changed_usage(st: &mut SessionState) -> Option<CostInfo> {
    let c = st.replica.usage().filter(|c| st.last_cost.as_ref() != Some(c))?;
    st.last_cost = Some(c.clone());
    Some(c)
}

fn observe_usage(inner: &Inner, session_id: &str, cost: Option<CostInfo>, now: Millis) {
    if let Some(cost) = cost {
        let day = local_day(now);
        inner.persist.update_usage(|u| u.observe(session_id, &cost, &day));
    }
}

/// Artifact scan cadence while anything in the session may be billing (a turn, a running
/// subagent, a reply being replayed, recent transcript growth), and while it is quiet.
const ARTIFACTS_BUSY: Duration = Duration::from_secs(1);
const ARTIFACTS_IDLE: Duration = Duration::from_secs(5);
/// How long after the last growth the scan stays on the busy cadence.
const ARTIFACTS_LINGER: Duration = Duration::from_secs(30);
/// Retry interval while the session file is not on disk yet (omp writes it lazily).
const ARTIFACTS_LOCATE_EVERY: Duration = Duration::from_secs(10);

/// Tails the session's artifacts dir (subagent and advisor transcripts, which collab never
/// mirrors) into the replica's spend and throughput. See [`crate::artifacts`].
async fn artifact_loop(weak: Weak<Inner>, session: Arc<OmpSession>) {
    // (omp session id the ledger belongs to, session file, artifacts dir, ledger, the session file's
    // own tail for model access)
    let mut tail: Option<(String, std::path::PathBuf, std::path::PathBuf, tf_collab::ArtifactLedger, crate::model_access::MainScan)> = None;
    let mut next_locate = Instant::now();
    let mut last_growth: Option<Instant> = None;
    let mut was_replaying = false;
    loop {
        let (sid, busy, named) = {
            let st = session.lock();
            let sid = st.replica.header().map(|h| h.id.clone()).filter(|s| !s.is_empty()).unwrap_or_else(|| session.session_id.clone());
            let busy = st.replica.is_streaming()
                || st.replica.replaying(now_ms())
                || st.replica.meta().subagents.iter().any(|s| s.status == tf_proto::session::SubagentStatus::Running)
                || last_growth.is_some_and(|t| t.elapsed() < ARTIFACTS_LINGER);
            (sid, busy, st.session_file.clone())
        };
        tokio::time::sleep(if busy { ARTIFACTS_BUSY } else { ARTIFACTS_IDLE }).await;
        if session.closed.load(Ordering::SeqCst) {
            return;
        }
        let Some(inner) = weak.upgrade() else { return };
        if tail.as_ref().is_some_and(|(id, ..)| *id != sid) {
            tail = None;
        }
        let first = tail.is_none();
        if first {
            if Instant::now() < next_locate {
                continue;
            }
            next_locate = Instant::now() + ARTIFACTS_LOCATE_EVERY;
            // The bridge names the file (omp's agent dir need not be hostd's); else look it up.
            let file = match named {
                Some(file) => file,
                None => {
                    let root = crate::ops::host::omp_agent_dir().join("sessions");
                    let id = sid.clone();
                    let found = tokio::task::spawn_blocking(move || crate::artifacts::find_session_file(&root, &id)).await.ok().flatten();
                    let Some(file) = found else { continue };
                    file
                }
            };
            debug!(session = %sid, file = %file.display(), "artifact scan: session file");
            // What the transcripts hold now may have been written on another host (§3.22 "Model
            // access"): the first sight of a session sets its boundary.
            let (id, f) = (sid.clone(), file.clone());
            let Ok(main) = tokio::task::spawn_blocking(move || {
                crate::model_access::mark(&id, &f, false);
                crate::model_access::MainScan::open(&id, &f)
            })
            .await
            else {
                continue;
            };
            tail = Some((sid.clone(), file.clone(), crate::artifacts::artifacts_dir(&file), tf_collab::ArtifactLedger::default(), main));
        }
        let Some((id, file, dir, mut ledger, mut main)) = tail.take() else { continue };
        // The first scan reads every transcript whole, the later ones what was appended.
        let turn = if first { Some(inner.turns.scan().await) } else { None };
        if session.is_closed() {
            return;
        }
        let scanned = tokio::task::spawn_blocking(move || {
            let (calls, presented) = crate::artifacts::scan_live(&dir, &mut ledger);
            let uses = ledger.take_credentials();
            (dir, ledger, calls, presented, uses)
        })
        .await;
        drop(turn);
        // The session's own file, for model access: one session catches up at a time, in chunks.
        let turn = crate::model_access::scan_turn().await;
        let sid_of = id.clone();
        let own = tokio::task::spawn_blocking(move || {
            let (uses, more) = main.read(&file);
            main.save(&sid_of);
            (file, main, uses, more)
        })
        .await;
        drop(turn);
        let Ok((file, main, own_uses, more)) = own else { continue };
        if more {
            last_growth = Some(Instant::now());
        }
        let (calls, presented) = match scanned {
            Ok((dir, ledger, calls, presented, mut uses)) => {
                // Which account served which model, the session's and its subagents' (§3.22 "Model access").
                uses.extend(own_uses);
                crate::model_access::note(&id, uses);
                tail = Some((id, file, dir, ledger, main));
                (calls, presented)
            }
            Err(e) => {
                warn!(session = %sid, "artifact scan: {e}");
                continue;
            }
        };
        if !presented.is_empty() {
            debug!(session = %sid, n = presented.len(), "artifact scan: a subagent presented");
            let signals = presented.into_iter().map(|artifact| Signal::Presented { artifact }).collect();
            let _ = inner.updates.send(OmpUpdate::Signals { session_id: session.session_id.clone(), signals });
        }
        let Some((_, _, _, ledger, _)) = tail.as_ref() else { continue };
        let now = now_ms();
        let (changed, replaying, usage) = {
            let mut st = session.lock();
            let update = if !calls.is_empty() || st.replica.artifacts_stale(ledger) {
                st.replica.apply_artifacts(ledger, &calls, now)
            } else {
                tf_collab::Update::default()
            };
            st.pending.extend(update.events);
            schedule_flush(&session, &mut st);
            (update.meta_changed, st.replica.replaying(now), changed_usage(&mut st))
        };
        if !calls.is_empty() {
            last_growth = Some(Instant::now());
        }
        observe_usage(&inner, &session.session_id, usage, now);
        // The board re-reads `Liveness.tps` on every change: keep it ticking while a reply replays.
        if changed || replaying || was_replaying {
            let _ = inner.updates.send(OmpUpdate::Changed { session_id: session.session_id.clone() });
        }
        was_replaying = replaying;
    }
}

/// Arms the flush timer for when the cadences allow the next flush (events every [`FLUSH_EVERY`],
/// `meta` every [`META_EVERY`]), at once after a quiet moment. One timer per session: a later one is
/// not armed while an earlier one waits (its flush arms it again for whatever is still due).
fn schedule_flush(session: &Arc<OmpSession>, st: &mut SessionState) {
    let Some(at) = st.next_flush() else { return };
    if st.flush_at.is_some_and(|t| t <= at) {
        return;
    }
    st.flush_at = Some(at);
    let s = session.clone();
    tokio::spawn(async move {
        tokio::time::sleep_until(at).await;
        s.flush_due(at);
    });
}

pub fn guest_err(e: tf_collab::GuestError) -> ApiError {
    ApiError::new("not_connected", format!("collab: {e}")).retryable()
}

#[cfg(all(test, unix))]
mod session_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::session::{AppendField, NoticeItem, NoticeLevel, TranscriptItem};

    fn app(id: &str, t: &str) -> SessionEvent {
        SessionEvent::Append { id: id.into(), field: AppendField::Text, text: t.into(), at: None }
    }

    #[test]
    fn coalesce_merges_appends_per_row() {
        let notice = TranscriptItem::Notice(NoticeItem {
            id: "n1".into(),
            at: 0,
            level: NoticeLevel::Info,
            text: "x".into(),
            source: None,
        });
        let (out, meta) = coalesce(vec![
            app("a", "he"),
            app("b", "1"),
            app("a", "llo"),
            SessionEvent::Upsert { item: notice, h: None },
            app("a", "!"),
            app("b", "2"),
        ]);
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(out[0], app("a", "hello!"));
        assert_eq!(out[1], app("b", "12"));
        assert!(!meta);
    }

    #[test]
    fn coalesce_respects_upsert_of_same_row() {
        let item = TranscriptItem::Notice(NoticeItem {
            id: "a".into(),
            at: 0,
            level: NoticeLevel::Info,
            text: "x".into(),
            source: None,
        });
        let (out, _) = coalesce(vec![app("a", "1"), SessionEvent::Upsert { item, h: None }, app("a", "2")]);
        assert_eq!(out.len(), 3);
    }

    fn meta_ev() -> SessionEvent {
        SessionEvent::Meta { meta: Replica::new("s").meta().clone() }
    }

    fn live_state() -> SessionState {
        let mut st = SessionState::new(Replica::new("s"));
        st.link = LinkState::Live;
        st
    }

    fn subscribed(clients: &[&ClientHandle]) -> Fanout {
        let mut fanout = Fanout::default();
        for c in clients {
            fanout.subscribe(c, "a", Replica::new("s").snapshot(10), Tree { tree: None, rev: 0 }, None, "s");
        }
        fanout
    }

    fn client(id: &str, version: &str) -> ClientHandle {
        let info = tf_proto::host::ClientInfo { app: "teleflock-desktop".into(), version: version.into(), platform: "linux".into(), device: "d".into(), features: None };
        ClientHandle::new(id.into(), info)
    }

    /// Session events queued for `c`: (kind, whether its meta carried a tree).
    fn sent(c: &ClientHandle) -> Vec<(String, bool)> {
        let mut lines = Vec::new();
        c.take_batch(&mut lines);
        lines
            .iter()
            .map(|l| {
                let v: serde_json::Value = serde_json::from_str(l).unwrap();
                let ev = &v["ev"];
                let meta = if ev["k"] == "reset" { &ev["snapshot"]["meta"] } else { &ev["meta"] };
                (ev["k"].as_str().unwrap_or_default().to_string(), meta.get("tree").is_some())
            })
            .collect()
    }

    fn tree(leaf: &str) -> TreeInfo {
        TreeInfo { nodes: Vec::new(), leaf_id: Some(leaf.into()) }
    }

    /// The tree is fetched when the leaf moves, and when a step caption lands without moving it:
    /// one fetch at a time, spaced while omp works, at once when the user moves it at rest.
    #[test]
    fn a_tree_fetch_is_claimed_once_per_move_and_paced_while_omp_works() {
        let mut s = live_state();
        let at = |leaf: &str, rev: Option<u64>| TreeKey { leaf: Some(leaf.into()), rev };
        let done = |s: &mut SessionState, key: TreeKey| {
            (s.tree_for, s.tree_fetching, s.tree_fetched) = (Some(key), false, Some(Instant::now()));
        };
        assert_eq!(s.claim_tree(&at("l1", None), false), Some(Duration::ZERO));
        assert_eq!(s.claim_tree(&at("l2", None), false), None, "one is on its way");
        done(&mut s, at("l1", None));
        assert_eq!(s.claim_tree(&at("l1", None), true), None);
        let wait = s.claim_tree(&at("l1", Some(1)), false).expect("a caption landed");
        assert!(wait > TREE_EVERY / 2 && wait <= TREE_EVERY, "{wait:?}");
        done(&mut s, at("l1", Some(1)));
        assert_eq!(s.claim_tree(&at("l2", Some(1)), true), Some(Duration::ZERO), "the user moved the leaf");
    }

    #[test]
    fn metas_fold_into_the_latest_and_go_out_at_most_twice_a_second() {
        let (old, new) = (client("old", "0.5.0"), client("new", "0.5.1"));
        let (mut st, mut to) = (live_state(), subscribed(&[&old, &new]));
        st.tree = Some(Arc::new(tree("l1")));
        st.tree_rev = 1;
        let upsert = SessionEvent::Upsert {
            item: TranscriptItem::Notice(NoticeItem { id: "n".into(), at: 0, level: NoticeLevel::Info, text: "x".into(), source: None }),
            h: None,
        };

        // Three metas in one flush: one meta, after the other events; the new tree for everyone.
        st.pending = vec![meta_ev(), upsert.clone(), meta_ev(), meta_ev()];
        st.take_due(false).send(&mut to);
        let both = vec![("upsert".to_string(), false), ("meta".to_string(), true)];
        assert_eq!((sent(&old), sent(&new)), (both.clone(), both));

        // Another one right away is owed, timed for META_EVERY after the last.
        st.pending = vec![upsert.clone(), meta_ev()];
        st.take_due(false).send(&mut to);
        assert_eq!(sent(&old), vec![("upsert".to_string(), false)]);
        assert!(st.meta_due);
        let sent_at = st.meta_sent_at.unwrap();
        assert_eq!(st.next_flush(), Some(sent_at + META_EVERY));

        // Its turn: the tree did not change, so only the app that would drop it gets it again.
        st.meta_sent_at = sent_at.checked_sub(META_EVERY);
        st.take_due(false).send(&mut to);
        assert_eq!(sent(&old), vec![("meta".to_string(), true)]);
        assert_eq!(sent(&new), vec![("upsert".to_string(), false), ("meta".to_string(), false)]);
        assert!(!st.meta_due);
        assert_eq!(st.next_flush(), None);

        // A new tree reaches everyone; a reset carries it too, so the meta after it needn't.
        st.tree = Some(Arc::new(tree("l2")));
        st.tree_rev += 1;
        st.meta_due = true;
        st.meta_sent_at = None;
        st.take_due(false).send(&mut to);
        assert_eq!((sent(&old), sent(&new)), (vec![("meta".to_string(), true)], vec![("meta".to_string(), true)]));
        st.tree = Some(Arc::new(tree("l3")));
        st.tree_rev += 1;
        st.pending = vec![SessionEvent::Reset { snapshot: st.replica.snapshot(10) }, meta_ev()];
        st.meta_sent_at = None;
        st.take_due(false).send(&mut to);
        assert_eq!(sent(&new), vec![("reset".to_string(), true), ("meta".to_string(), false)]);
        assert_eq!(sent(&old), vec![("reset".to_string(), true), ("meta".to_string(), true)]);

        // Nobody subscribed: nothing is owed (a `session.open` starts from a snapshot).
        st.pending = vec![meta_ev()];
        assert!(st.take_due(true).meta.is_none());
        assert_eq!(st.next_flush(), None);
    }

    #[test]
    fn loopback_ports() {
        assert_eq!(loopback_port("ws://127.0.0.1:47466/r/abc"), Some(47466));
        assert_eq!(loopback_port("ws://localhost:7466"), Some(7466));
        assert_eq!(loopback_port("wss://relay.example.com:443/r/x"), None);
        assert_eq!(loopback_port("ws://[::1]:5/r"), Some(5));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn joins_only_after_own_relay_proves_identity() {
        let ours = Relay::start(RelayConfig::new(0)).await.unwrap();
        let foreign = Relay::start(RelayConfig::new(0)).await.unwrap();
        let port = ours.port();
        let url = format!("ws://127.0.0.1:{port}/r/TfRelayJoinRoom000001");

        let own = Some((ours.identity(), ours.local_addr()));
        assert_eq!(verify_room_relay(own, port, &url).await.unwrap(), format!("ws://127.0.0.1:{port}"));
        let localhost = format!("ws://localhost:{port}/r/TfRelayJoinRoom000001");
        assert_eq!(verify_room_relay(Some((ours.identity(), ours.local_addr())), port, &localhost).await.unwrap(), ours.url());

        // The socket answering on our port is someone else's relay (different secret): final.
        let err = verify_room_relay(Some((ours.identity(), foreign.local_addr())), port, &url).await.unwrap_err();
        assert!(err.msg.contains("identity check"), "{}", err.msg);
        assert_eq!(err.kind, FailKind::Hard);

        // Our relay is not running (another process may hold the port): never join, but retry.
        let err = verify_room_relay(None, port, &url).await.unwrap_err();
        assert!(err.msg.contains(&format!("127.0.0.1:{port}")) && err.msg.contains("not running"), "{}", err.msg);
        assert_eq!(err.kind, FailKind::Transient);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn bind_failure_is_a_setup_issue() {
        // A port below Linux's ephemeral range (32768–60999): parallel tests that bind
        // `127.0.0.1:0` can never be handed it after the squatter frees it.
        let (squatter, port) = (20_000 + (std::process::id() % 10_000) as u16..32_000)
            .find_map(|p| std::net::TcpListener::bind(("127.0.0.1", p)).ok().map(|l| (l, p)))
            .expect("a free non-ephemeral port");
        let dir = std::env::temp_dir().join(format!("tf-hostd-relay-bind-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let persist = Persist::load(dir.join("state.json"));
        // Pre-cancelled: only the initial relay bind runs, no registry polling.
        let cancel = CancellationToken::new();
        cancel.cancel();
        let (bridge, _sock) = crate::bridge::fake::handle();
        let omp = OmpHandle::start(port, persist, cancel, bridge).await;

        assert!(!omp.relay_listening());
        let issue = omp.relay_issue().expect("relay issue");
        assert_eq!(issue.id, ISSUE_RELAY_PORT_IN_USE);
        assert_eq!(issue.severity, Severity::Error);
        assert!(!issue.fixable);
        assert!(issue.detail.contains(&format!("127.0.0.1:{port}")) && issue.detail.contains("another process"), "{}", issue.detail);

        // Port freed → the next attempt binds and the issue clears. Parallel tests that
        // fork children (git, gh, …) can hold a duplicate of the squatter's fd for the
        // instant between fork and exec, so allow a few attempts.
        drop(squatter);
        let started = std::time::Instant::now();
        let mut bound = false;
        while !bound && started.elapsed() < Duration::from_secs(3) {
            bound = omp.try_start_relay().await;
            if !bound {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
        assert!(bound, "rebind failed for 3 s: {:?}", omp.relay_issue());
        assert!(omp.relay_listening());
        assert_eq!(omp.relay_issue(), None);
        omp.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn relay_issue_kinds() {
        assert_eq!(relay_issue(1, true, Some(&RelayDown::PortInUse)), None);
        let other = relay_issue(7, false, Some(&RelayDown::Other("permission denied".into()))).unwrap();
        assert_eq!(other.id, ISSUE_RELAY_DOWN);
        assert!(other.detail.contains("permission denied"));
        assert_eq!(relay_issue(7, false, None).unwrap().id, ISSUE_RELAY_DOWN);
    }

    #[test]
    fn join_backoff_doubles_to_a_minute() {
        for (streak, base) in [(1u32, 2u64), (2, 4), (3, 8), (4, 16), (5, 32), (6, 60), (9, 60)] {
            let d = join_backoff(streak).as_millis() as u64;
            assert!(d >= base * 750 && d <= base * 1250, "streak {streak}: {d} ms");
        }
    }

    fn failed(kind: FailKind) -> JoinError {
        JoinError { msg: "boom".into(), kind, room_id: Some("room-1".into()) }
    }

    #[test]
    fn join_failures_stay_connecting_and_reset_after_repeated_timeouts() {
        let now = Instant::now();
        let mut f = JoinFailure::new(1, now);
        assert!(!f.record(&failed(FailKind::Transient), now));
        assert_eq!(
            f.link(),
            LinkStatus::connecting(LinkReason::JoinFailed, Some(LinkVia::Collab), "join attempt 1 failed: boom; retrying")
        );
        assert!(f.retry_at > now);
        // A first timeout: the next join waits twice as long, the room is left alone.
        assert!(!f.record(&failed(FailKind::TimedOut), now));
        assert_eq!(JoinTimeouts::escalated(f.timeouts).welcome, Duration::from_secs(60));
        // The second one resets the room before the next try, which waits longer still.
        assert!(f.record(&failed(FailKind::TimedOut), now));
        assert_eq!(f.room.as_deref(), Some("room-1"));
        assert_eq!(f.link().state, LinkState::Connecting);
        assert_eq!(JoinTimeouts::escalated(f.timeouts).welcome, Duration::from_secs(120));
        // Only what retrying cannot fix leaves `connecting`.
        f.record(&failed(FailKind::Hard), now);
        assert_eq!(f.link(), LinkStatus::new(LinkState::Error, None, Some(LinkVia::Collab), Some("boom".into())));
        f.record(&failed(FailKind::Unsupported), now);
        assert_eq!(f.link().state, LinkState::Unsupported);
    }

    #[test]
    fn overlay_cmdline() {
        assert!(overlay_in_cmdline(b"omp\0--config\0/home/u/.teleflock/omp-overlay.yml\0-e\0/x.ts\0"));
        assert!(overlay_in_cmdline(b"/usr/bin/bun\0omp\0--config=/tmp/lab/omp-overlay.yml\0"));
        assert!(!overlay_in_cmdline(b"omp\0--config\0/home/u/other.yml\0"));
        assert!(!overlay_in_cmdline(b"omp\0--resume=/s.jsonl\0omp-overlay.yml\0"));
        assert!(!overlay_in_cmdline(b"omp\0--config\0"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn link_states_without_a_guest() {
        let dir = std::env::temp_dir().join(format!("tf-hostd-link-states-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let (bridge, _sock) = crate::bridge::fake::handle();
        let omp = OmpHandle::start(0, Persist::load(dir.join("state.json")), cancel, bridge.clone()).await;

        // tf-hostd just started: until omp's room list was read and the bridges had their few
        // seconds to reconnect, a session with no room listed reads as starting, whatever its pane
        // runs (a global bridge serves omp processes TeleFlock did not start; the pane's processes
        // may not be read yet), never as unshared.
        let me = std::process::id();
        let just_started = LinkStatus::connecting(LinkReason::Starting, None, "TeleFlock just started; waiting for this omp's bridge or collab room");
        assert_eq!(omp.link_without_guest(Some("s0"), Some(&[me]), false), just_started);
        assert_eq!(omp.link_without_guest(None, None, false), just_started);
        omp.inner.reg.lock().unwrap().polled = true;
        assert_eq!(omp.link_without_guest(Some("s0"), Some(&[me]), false), just_started, "polled, but bridges may still reconnect");
        let rewind = |by: Duration| {
            let mut reg = omp.inner.reg.lock().unwrap();
            reg.started = reg.started.map(|t| t.checked_sub(by).unwrap());
        };
        rewind(STARTUP_GRACE - Duration::from_secs(1));
        assert_eq!(omp.link_without_guest(Some("s0"), Some(&[me]), false), just_started);
        rewind(Duration::from_secs(1));
        // Then the truth: no room, no bridge, nothing that shares.
        let unshared = omp.link_without_guest(Some("s0"), Some(&[me]), false);
        assert_eq!((unshared.state, unshared.reason, unshared.via), (LinkState::NotShared, Some(LinkReason::NoRoom), None));
        assert_eq!(omp.link_without_guest(Some("s0"), None, false), unshared);
        // Before the first poll, the room list says nothing yet either.
        omp.inner.reg.lock().unwrap().polled = false;
        assert_eq!(omp.link_without_guest(Some("s0"), Some(&[me]), false), just_started);
        // The next poll announces the first read and the grace's end, once, so the boards read
        // their links again.
        assert!(startup_over(&mut omp.inner.reg.lock().unwrap(), Instant::now()));
        assert!(!startup_over(&mut omp.inner.reg.lock().unwrap(), Instant::now()));
        assert_eq!(omp.link_without_guest(Some("s0"), Some(&[me]), false), unshared);

        // Started like TeleFlock starts omp (`--config …/omp-overlay.yml`), no room yet.
        let mut child = std::process::Command::new("sh")
            .args(["-c", "sleep 30; :", "omp", "--config", "/tmp/lab/omp-overlay.yml"])
            .spawn()
            .unwrap();
        let pid = child.id();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !launched_with_overlay(pid) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let starting = LinkStatus::connecting(LinkReason::Starting, None, "omp is starting; waiting for its TeleFlock bridge or collab room");
        assert_eq!(omp.link_without_guest(Some("s0"), Some(&[pid]), false), starting);
        // Without the overlay it is not shared, unless omp's global config shares every session.
        let unshared = omp.link_without_guest(None, Some(&[me]), false);
        assert_eq!((unshared.state, unshared.reason, unshared.via), (LinkState::NotShared, Some(LinkReason::NoRoom), None));
        assert_eq!(omp.link_without_guest(None, Some(&[me]), true), starting);
        // Still no room after the wait: not shared after all.
        for (first, _) in omp.inner.reg.lock().unwrap().awaiting.values_mut() {
            *first = first.checked_sub(ROOM_WAIT).unwrap();
        }
        let late = omp.link_without_guest(None, Some(&[pid]), false);
        assert_eq!((late.state, late.reason), (LinkState::NotShared, Some(LinkReason::NoRoom)));
        assert!(late.error.unwrap().contains("has not opened a collab room"));
        let _ = child.kill();
        let _ = child.wait();

        // A published room: its omp's bridge gets JOIN_GRACE to say hello (omp starting, hostd
        // restarted), then the room is joined; failed joins stay `connecting`, with the reason.
        let row: HostEntry = serde_json::from_value(serde_json::json!({
            "instanceId": "i1", "generation": 1, "pid": 7, "sessionId": "s1", "relayConnected": true, "access": "control"
        }))
        .unwrap();
        omp.inner.reg.lock().unwrap().rows.push(row);
        assert_eq!(
            omp.link_without_guest(Some("s1"), Some(&[]), false),
            LinkStatus::connecting(LinkReason::Starting, None, "waiting for TeleFlock's bridge in omp to connect before joining its collab room")
        );
        let long_ago = Instant::now().checked_sub(JOIN_GRACE).unwrap();
        omp.inner.reg.lock().unwrap().first_seen.insert(("i1".into(), 1), long_ago);
        assert_eq!(
            omp.link_without_guest(Some("s1"), Some(&[]), false),
            LinkStatus::connecting(LinkReason::Joining, Some(LinkVia::Collab), "joining omp's collab room")
        );
        {
            let mut reg = omp.inner.reg.lock().unwrap();
            let mut f = JoinFailure::new(1, Instant::now());
            f.record(&failed(FailKind::TimedOut), Instant::now());
            reg.failures.insert("i1".into(), f);
        }
        let failing = omp.link_without_guest(Some("s1"), Some(&[]), false);
        assert_eq!((failing.state, failing.reason), (LinkState::Connecting, Some(LinkReason::JoinFailed)));
        assert_eq!(failing.error.as_deref(), Some("join attempt 1 failed: boom; retrying"));
        // A new room generation starts over.
        {
            let mut reg = omp.inner.reg.lock().unwrap();
            reg.rows[0].generation = 2;
            reg.first_seen.insert(("i1".into(), 2), long_ago);
        }
        assert_eq!(omp.link_without_guest(Some("s1"), Some(&[]), false).reason, Some(LinkReason::Joining));
        // A view-only room and one on another relay are not shared, each with its reason.
        omp.inner.reg.lock().unwrap().rows[0].access = "view".into();
        assert_eq!(omp.link_without_guest(Some("s1"), Some(&[]), false).reason, Some(LinkReason::ViewOnly));
        {
            let mut reg = omp.inner.reg.lock().unwrap();
            reg.rows[0].access = "control".into();
            reg.foreign.insert(("i1".into(), 2));
        }
        assert_eq!(omp.link_without_guest(Some("s1"), Some(&[]), false).reason, Some(LinkReason::SharedElsewhere));

        // A bridge that serves sessions itself (≥ 2.0) says hello: the session is syncing through
        // it, whatever the room says; an older bridge changes nothing.
        let mut old = crate::bridge::fake::FakeExt::connect(&bridge).await;
        old.hello_caps(7, "s1", "1.4.0", None).await;
        assert_eq!(omp.link_without_guest(Some("s1"), Some(&[]), false).reason, Some(LinkReason::SharedElsewhere));
        // An older bridge in an omp that shares nothing: still not shared (Connect shares it through
        // that bridge's `/collab`).
        assert_eq!(omp.link_without_guest(Some("s9"), Some(&[7]), false).state, LinkState::NotShared);
        let mut ext = crate::bridge::fake::FakeExt::connect(&bridge).await;
        ext.hello_caps(8, "s2", "2.0.0", Some(serde_json::json!({ "live": 1, "dialogs": true, "subagentCtl": true, "prompt": true })))
            .await;
        let syncing = omp.link_without_guest(Some("s2"), Some(&[]), false);
        assert_eq!((syncing.state, syncing.reason, syncing.via), (LinkState::Connecting, Some(LinkReason::Syncing), Some(LinkVia::Bridge)));
        assert_eq!(omp.link_without_guest(None, Some(&[8]), false).reason, Some(LinkReason::Syncing));
        omp.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
