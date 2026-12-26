//! `HostState` store, one per herdr session (architecture §3.5).
//!
//! Inputs: the herdr snapshot + coalesced events, the omp replicas (via `OmpHandle`),
//! the companion bridge, git repo info (cached), host info/health. Every input change
//! marks the store dirty; a flusher rebuilds the board at most 10×/s, diffs it against
//! what clients have and broadcasts `patch`es (one rev per message). Pulses are
//! aggregated per 100 ms window. Archive, turns, activity, parked agents and usage persist in
//! `state.json`; done agents park and prune per [`parked`].

pub mod agent_notes;
pub mod build;
mod found;
pub mod loads;
pub mod parked;
pub mod persist;
pub mod procs;
pub mod recaps;
mod streams;
pub mod subs;
pub mod undo;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::sync::{broadcast, Notify};
use tracing::{debug, info, warn};

use tf_collab::Signal;
use tf_herdr::{AgentInfo, PaneInfo, SubscribeOptions, TabInfo, WorkspaceInfo};
use tf_proto::host::ServerMsg;
use tf_proto::model::{
    ActivityEvent, ActivityKind, Agent, Column, HerdrState, HostHealth, HostInfo, HostState, LinkReason, LinkState, LinkVia,
    Notification, Pulse, PulseKind, RepoInfo, SetupStatus, StatePatch, ToolUpdates, UsageTotals,
};
use tf_proto::Millis;

use crate::bridge::{BridgeEvent, BridgeHandle};
use crate::clients::{line_of, ClientHandle};
use crate::omp::{OmpHandle, OmpUpdate};
use crate::ops::Ctx;
use crate::util::{clip, new_id, now_ms};
use persist::{Persist, ACTIVITY_CAP};

const FLUSH_MIN: Duration = Duration::from_millis(100);
const PULSE_EVERY: Duration = Duration::from_millis(100);
const RESNAP_DEBOUNCE: Duration = Duration::from_millis(120);
/// While clients are connected, repo facts older than this are refreshed. Turn ends, cwd
/// changes, a client connecting and TeleFlock's own git operations refresh at once; with no
/// client nothing polls.
const REPO_TTL: Duration = Duration::from_secs(300);
/// How often the repo loop looks for facts past [`REPO_TTL`].
const REPO_TICK: Duration = Duration::from_secs(30);
/// A connecting client refreshes repo facts older than this.
const REPO_CONNECT_FRESH: Duration = Duration::from_secs(10);
const HEALTH_EVERY: Duration = Duration::from_secs(5);
/// Host facts are re-probed when a client connects, after setup fixes and tool installs, and
/// this often while clients stay connected (out-of-band changes: herdr sessions, manual installs).
const INFO_EVERY: Duration = Duration::from_secs(600);
/// A connecting client re-probes host facts older than this.
const INFO_CONNECT_FRESH: Duration = Duration::from_secs(10);
/// How long a linked omp agent may show herdr `blocked` without a visible request
/// before it counts as "needs you (terminal only)".
const BLOCKED_GRACE_MS: Millis = 2_000;

/// Per-agent bookkeeping that is not part of the wire model.
#[derive(Debug, Clone)]
struct Track {
    name: String,
    state: HerdrState,
    state_since: Millis,
    /// At rest when tf-hostd started, and its transcript isn't read yet: what the log says of it.
    found: Option<found::LoggedTurns>,
    column: Option<Column>,
    needs_key: Option<String>,
    needs_since: Millis,
    working_since: Option<Millis>,
    last_turn_ended_at: Option<Millis>,
    omp_session: Option<String>,
    model: Option<String>,
    /// Needs-you notification sent for the current episode (`Some(answerable)`).
    needs_notified: Option<bool>,
    /// Last collab `TurnStarted` (exact turn boundaries for linked omp agents).
    turn_signal_at: Option<Millis>,
    /// The last collab turn ended with `stopReason: aborted` (someone pressed stop).
    turn_aborted: bool,
    /// The link the board last showed (state, reason, path) and since when (`OmpInfo.linkSince`).
    link_key: Option<(LinkState, Option<LinkReason>, Option<LinkVia>)>,
    link_since: Millis,
    /// The agent's wait for background jobs, to tell a finished wait from a stale herdr `working`.
    jobs_wait: build::JobsWait,
}

#[derive(Default)]
struct Mirror {
    ok: bool,
    /// herdr's server went away (`herdr_gone`): publish the empty view even after the events
    /// stream reports its disconnect (`ok` false), until a snapshot of a new server lands.
    gone: bool,
    workspaces: Vec<WorkspaceInfo>,
    tabs: Vec<TabInfo>,
    panes: Vec<PaneInfo>,
    agents: Vec<AgentInfo>,
    /// Last terminal activity per pane (`pane_updated`).
    activity: HashMap<String, Millis>,
    /// When the last full pull of herdr's state was asked for.
    pulled_at: Millis,
}

/// Repository facts of one folder.
struct RepoEntry {
    /// `None`: not in a repository.
    info: Option<RepoInfo>,
    /// Worktree top it was read at: folders in one worktree are refreshed together.
    top: Option<std::path::PathBuf>,
    /// Last refresh; `None`: due at the next round.
    at: Option<Instant>,
}

struct Inner {
    rev: u64,
    published: HostState,
    /// When the herdr view the published board was built from was pulled (`Mirror::pulled_at`).
    published_at: Millis,
    sinks: Vec<ClientHandle>,
    mirror: Mirror,
    tracks: HashMap<String, Track>,
    /// cwd → repository facts.
    repos: HashMap<String, RepoEntry>,
    /// pane → foreground pids (omp pid cross-check), with fetch time.
    pane_pids: HashMap<String, (Vec<u32>, Instant)>,
    /// pane → foreground process (`PaneInfo.process`).
    pane_procs: procs::PaneProcs,
    /// agent id → omp session id (current mapping).
    omp_of: HashMap<String, String>,
    pulses: HashMap<(String, PulseKind), u32>,
    health: Option<HostHealth>,
    built_once: bool,
    life: parked::Lifecycle,
    /// omp session id → its newest idle recap ([`recaps`]); cards show the current ones.
    recaps: HashMap<String, tf_proto::model::IdleRecap>,
    /// The chats folder (`crate::chats`, §3.31), once the session's context set it: agents and
    /// workspaces in it are chats, without repository facts.
    chats: Option<crate::chats::ChatRoot>,
    /// agent id → whose TeleFlock Browser it drives now (`crate::browser`, §3.33).
    browser_lent: HashMap<String, tf_proto::BrowserLent>,
    /// agent id → what a restart onto a newer omp would bring it (`OmpInfo.fresh`,
    /// `crate::restart::fresh`, §3.9).
    fresh: HashMap<String, tf_proto::FreshOmp>,
    /// agent id → the new omp default model its session would move onto (`OmpInfo.newDefault`,
    /// `crate::restart::follow`, §3.25).
    new_default: HashMap<String, tf_proto::NewDefault>,
    /// agent id → its card as it was when TeleFlock stopped its omp to start it on a newer one, and
    /// what that brings: shown while herdr has no agent in its pane (`crate::restart::fresh`).
    restarting: HashMap<String, (Agent, tf_proto::FreshOmp)>,
    /// omp session id → the dev servers it started that listen now (`OmpInfo.devServers`,
    /// `crate::devservers`, §3.48).
    dev_servers: HashMap<String, Vec<tf_proto::DevServer>>,
    /// Agents a message to is being taken back ([`undo`]): their cards keep still.
    undoing: HashSet<String>,
    /// agent id → that it left Done for a message ([`undo`]).
    left_done: HashMap<String, undo::LeftDone>,
    /// Which providers' streams omp's request traces see.
    streams: streams::Streams,
}

struct Store {
    session: String,
    persist: Arc<Persist>,
    omp: OmpHandle,
    bridge: BridgeHandle,
    m: Mutex<Inner>,
    dirty: Notify,
    resnap: Notify,
    repo_kick: Notify,
    /// A client attached (host facts are re-probed).
    connected: Notify,
    /// Decide for me (`crate::autoanswer`): gives each built agent its `autoAnswer` and the host
    /// its default; set once by the session's context.
    auto_answer: std::sync::OnceLock<crate::autoanswer::AutoAnswers>,
    /// Routes notifications by presence (`crate::notify`); set once by the session's context.
    /// Unset (tests): every client gets every notification, as before.
    notifier: std::sync::OnceLock<crate::notify::Notifier>,
    /// Suggested replies and follow-ups (`crate::replies`, §3.42); set once by the session's context.
    replies: std::sync::OnceLock<crate::replies::Replies>,
    /// Review requests (`crate::reviews`, §3.39), which tell the user themselves what the turns of
    /// their agents came to; set once by the session's context.
    reviews: std::sync::OnceLock<Arc<crate::reviews::Service>>,
}

/// Cheap, cloneable handle to the store of one herdr session.
#[derive(Clone)]
pub struct StateHandle {
    inner: Arc<Store>,
}

impl StateHandle {
    pub fn new(session: &str, persist: Arc<Persist>, omp: OmpHandle, bridge: BridgeHandle) -> Self {
        let info = initial_info(session, omp.relay_port(), omp.relay_listening());
        let usage = omp.usage_today();
        Self {
            inner: Arc::new(Store {
                session: session.to_string(),
                persist,
                omp,
                bridge,
                m: Mutex::new(Inner {
                    rev: 0,
                    published: HostState { info, health: None, workspaces: vec![], agents: vec![], usage },
                    published_at: 0,
                    sinks: Vec::new(),
                    mirror: Mirror::default(),
                    tracks: HashMap::new(),
                    repos: HashMap::new(),
                    pane_pids: HashMap::new(),
                    pane_procs: procs::PaneProcs::default(),
                    omp_of: HashMap::new(),
                    pulses: HashMap::new(),
                    health: None,
                    built_once: false,
                    life: parked::Lifecycle::default(),
                    recaps: HashMap::new(),
                    chats: None,
                    browser_lent: HashMap::new(),
                    fresh: HashMap::new(),
                    new_default: HashMap::new(),
                    restarting: HashMap::new(),
                    dev_servers: HashMap::new(),
                    undoing: HashSet::new(),
                    left_done: HashMap::new(),
                    streams: streams::Streams::default(),
                }),
                dirty: Notify::new(),
                resnap: Notify::new(),
                repo_kick: Notify::new(),
                connected: Notify::new(),
                auto_answer: std::sync::OnceLock::new(),
                notifier: std::sync::OnceLock::new(),
                replies: std::sync::OnceLock::new(),
                reviews: std::sync::OnceLock::new(),
            }),
        }
    }

    /// Hands the store the session's decide-for-me state (once, before the first build).
    pub fn set_auto_answer(&self, aa: crate::autoanswer::AutoAnswers) {
        let _ = self.inner.auto_answer.set(aa);
    }

    /// Hands the store the daemon's notification router (once, by the session's context).
    pub fn route_notifications(&self, notifier: crate::notify::Notifier) {
        let _ = self.inner.notifier.set(notifier);
    }

    /// Hands the store the session's suggested replies (once, by the session's context): turns that
    /// end are handed to it, and every agent built gets what its turns left (§3.42).
    pub fn set_replies(&self, replies: crate::replies::Replies) {
        let _ = self.inner.replies.set(replies);
        self.mark_dirty();
    }

    /// The session's suggested replies, once its context set them.
    pub fn replies(&self) -> Option<crate::replies::Replies> {
        self.inner.replies.get().cloned()
    }

    /// Hands the store the daemon's review requests (once, by the session's context).
    pub(crate) fn set_reviews(&self, reviews: Arc<crate::reviews::Service>) {
        let _ = self.inner.reviews.set(reviews);
    }

    /// Hands the store the chats folder (once, by the session's context): every agent built in a
    /// chat folder is marked a chat with no repo or branch, workspaces there get no repo or
    /// worktree, no git runs for those folders, and `HostInfo.chats` names it (§3.31).
    pub fn set_chats(&self, root: crate::chats::ChatRoot) {
        let mut m = self.lock();
        m.published.info.chats = Some(root.path().display().to_string());
        m.chats = Some(root);
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.m.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Current board state.
    pub fn snapshot(&self) -> HostState {
        self.lock().published.clone()
    }

    /// Current board state and the instant its herdr view was last pulled (asked for): the board
    /// shows nothing older than that. 0 before the first pull.
    pub fn snapshot_at(&self) -> (HostState, Millis) {
        let m = self.lock();
        (m.published.clone(), m.published_at)
    }

    pub fn agent(&self, agent_id: &str) -> Option<Agent> {
        self.lock().published.agents.iter().find(|a| a.id == agent_id).cloned()
    }

    pub fn agent_by_pane(&self, pane_id: &str) -> Option<Agent> {
        self.lock().published.agents.iter().find(|a| a.pane_id == pane_id && a.parked.is_none()).cloned()
    }

    /// The raw herdr agent record (fresh from the mirror).
    pub fn herdr_agent(&self, agent_id: &str) -> Option<AgentInfo> {
        self.lock().mirror.agents.iter().find(|a| build::agent_id(a) == agent_id).cloned()
    }

    /// omp session id the agent is mapped to.
    pub fn omp_session_of(&self, agent_id: &str) -> Option<String> {
        self.lock().omp_of.get(agent_id).cloned()
    }

    /// The omp sessions of the agents in herdr's panes; `None` until the board was built from a
    /// loaded herdr snapshot (it can't tell yet).
    pub fn omp_sessions_in_use(&self) -> Option<HashSet<String>> {
        let m = self.lock();
        (m.mirror.ok && m.built_once).then(|| m.omp_of.values().cloned().collect())
    }

    /// The board was built from a herdr snapshot and its herdr is up: an agent missing from it is
    /// gone.
    pub fn knows_agents(&self) -> bool {
        let m = self.lock();
        m.mirror.ok && !m.mirror.gone && m.built_once
    }

    /// Sends `snapshot` + registers the client for patches (on hello). A client connecting also
    /// refreshes repo facts and host facts (the patches follow).
    pub fn attach_client(&self, client: &ClientHandle) {
        let mut m = self.lock();
        client.send(ServerMsg::Snapshot { rev: m.rev, state: m.published.clone() });
        m.sinks.retain(|c| !c.is_closed() && c.id() != client.id());
        m.sinks.push(client.clone());
        for e in m.repos.values_mut() {
            if e.at.is_some_and(|at| at.elapsed() >= REPO_CONNECT_FRESH) {
                e.at = None;
            }
        }
        drop(m);
        self.inner.repo_kick.notify_one();
        self.inner.connected.notify_one();
    }

    pub fn detach_client(&self, client_id: &str) {
        self.lock().sinks.retain(|c| c.id() != client_id && !c.is_closed());
    }

    /// `state.get`: re-sends a snapshot at the current rev to this client and returns it.
    pub fn resend_snapshot(&self, client: &ClientHandle) -> HostState {
        let m = self.lock();
        client.send(ServerMsg::Snapshot { rev: m.rev, state: m.published.clone() });
        m.published.clone()
    }

    pub fn activity_page(&self, before: Option<Millis>, limit: usize, agent_id: Option<&str>) -> (Vec<ActivityEvent>, bool) {
        let limit = limit.clamp(1, 500);
        self.inner.persist.read(|d| {
            let Some(s) = d.sessions.get(&self.inner.session) else { return (vec![], false) };
            let mut out = Vec::new();
            let mut more = false;
            for ev in s.activity.iter().rev() {
                if before.is_some_and(|b| ev.at >= b) || agent_id.is_some_and(|a| ev.agent_id != a) {
                    continue;
                }
                if out.len() == limit {
                    more = true;
                    break;
                }
                out.push(ev.clone());
            }
            (out, more)
        })
    }

    pub fn record_activity(&self, agent_id: &str, kind: ActivityKind, title: String, detail: Option<String>) {
        let name = self
            .lock()
            .tracks
            .get(agent_id)
            .map(|t| t.name.clone())
            .unwrap_or_else(|| agent_id.to_string());
        self.push_activity(agent_id, &name, kind, title, detail);
    }

    /// Broadcasts a host notification (an automation run) to every client of this session.
    pub fn broadcast_notification(&self, n: Notification) {
        let mut m = self.lock();
        self.notify(&mut m, n);
    }

    fn push_activity(&self, agent_id: &str, agent_name: &str, kind: ActivityKind, title: String, detail: Option<String>) {
        let ev = ActivityEvent {
            id: new_id("a"),
            at: now_ms(),
            agent_id: agent_id.to_string(),
            agent_name: agent_name.to_string(),
            kind,
            title: clip(&title, 160),
            detail: detail.map(|d| clip(&d, 400)),
        };
        debug!(session = %self.inner.session, agent = agent_id, kind = ?kind, "activity");
        self.inner.persist.session(&self.inner.session, |s| {
            s.activity.push_back(ev);
            while s.activity.len() > ACTIVITY_CAP {
                s.activity.pop_front();
            }
        });
    }

    /// Re-pulls the herdr snapshot soon (after workspace/tab/pane mutations).
    pub fn refresh(&self) {
        self.inner.resnap.notify_one();
    }

    pub fn usage_today(&self) -> UsageTotals {
        self.inner.omp.usage_today()
    }

    /// Replaces the host facts; `tools` stays as [`set_tools`](Self::set_tools) left it,
    /// `pruned` as the prune loop left it, `decisions` as decide for me published them,
    /// `priority` as [`set_priority`](Self::set_priority) left it and `agentMesh` as
    /// [`set_agent_mesh`](Self::set_agent_mesh) did.
    pub fn set_info(&self, mut info: HostInfo) {
        let mut m = self.lock();
        info.tools = m.published.info.tools.clone();
        info.pruned = m.published.info.pruned.clone();
        info.auto_answer = m.published.info.auto_answer.clone();
        info.herdr_health = m.published.info.herdr_health.clone();
        info.idle_shells = m.published.info.idle_shells.clone();
        info.decisions = m.published.info.decisions.clone();
        info.declines = m.published.info.declines.clone();
        info.away = m.published.info.away.clone();
        info.priority = m.published.info.priority.clone();
        info.agent_mesh = m.published.info.agent_mesh.clone();
        info.omp_recommendations = m.published.info.omp_recommendations.clone();
        info.replies = m.published.info.replies.clone();
        info.pr_feedback = m.published.info.pr_feedback.clone();
        info.radar = m.published.info.radar.clone();
        info.mcp_sign_ins = m.published.info.mcp_sign_ins.clone();
        info.client_settings = m.published.info.client_settings.clone();
        keep_newer_pulls(&mut info, &m.published.info);
        if m.published.info != info {
            m.published.info = info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes the session's pull request sets (`HostInfo.pulls`, `ops::pulls`), unless what is
    /// published is newer (their `rev` only moves forward).
    pub fn set_pulls(&self, pulls: Option<tf_proto::PullsInfo>) {
        let mut m = self.lock();
        let older = matches!((&m.published.info.pulls, &pulls), (Some(have), Some(new)) if new.rev < have.rev);
        if !older && m.published.info.pulls != pulls {
            m.published.info.pulls = pulls;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes the session's PR feedback (`HostInfo.prFeedback`, `crate::prfeedback`), unless
    /// what is published is newer (its `rev` only moves forward); `None` while the feature is off.
    pub fn set_pr_feedback(&self, feedback: Option<tf_proto::PrFeedbackInfo>) {
        let mut m = self.lock();
        let older = matches!((&m.published.info.pr_feedback, &feedback), (Some(have), Some(new)) if new.rev < have.rev);
        if !older && m.published.info.pr_feedback != feedback {
            m.published.info.pr_feedback = feedback;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes the MCP sign-ins TeleFlock completed on the host (`HostInfo.mcpSignIns`, `ops::mcp`).
    pub fn set_mcp_sign_ins(&self, sign_ins: Vec<tf_proto::McpSignIn>) {
        let mut m = self.lock();
        if m.published.info.mcp_sign_ins != sign_ins {
            m.published.info.mcp_sign_ins = sign_ins;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes the collision radar of this session (`HostInfo.radar`, `crate::radar`).
    pub fn set_radar(&self, radar: Option<tf_proto::RadarInfo>) {
        let mut m = self.lock();
        if m.published.info.radar != radar {
            m.published.info.radar = radar;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes the tool updater's status (`HostInfo.tools`).
    pub fn set_tools(&self, tools: Option<ToolUpdates>) {
        let mut m = self.lock();
        if m.published.info.tools != tools {
            m.published.info.tools = tools;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes the herdr server's health (`HostInfo.herdrHealth`, `crate::herdr_health`).
    pub fn set_herdr_health(&self, health: Option<tf_proto::HerdrHealth>) {
        let mut m = self.lock();
        if m.published.info.herdr_health != health {
            m.published.info.herdr_health = health;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes the idle shells and their settings (`HostInfo.idleShells`, `ops::cleanup::shells`).
    pub fn set_idle_shells(&self, idle: Option<tf_proto::IdleShells>) {
        let mut m = self.lock();
        if m.published.info.idle_shells != idle {
            m.published.info.idle_shells = idle;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes what runs above the agents' work (`HostInfo.priority`, `crate::priority`).
    pub fn set_priority(&self, priority: Option<tf_proto::PriorityStatus>) {
        let mut m = self.lock();
        if m.published.info.priority != priority {
            m.published.info.priority = priority;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes TeleFlock's recommended omp settings (`HostInfo.ompRecommendations`,
    /// `ops::omp_recommend`).
    pub fn set_omp_recommendations(&self, recs: Option<tf_proto::OmpRecommendations>) {
        let mut m = self.lock();
        if m.published.info.omp_recommendations != recs {
            m.published.info.omp_recommendations = recs;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes what the host-wide view of omp's agent mesh holds (`HostInfo.agentMesh`,
    /// `crate::mesh`).
    pub fn set_agent_mesh(&self, mesh: Option<tf_proto::AgentMeshInfo>) {
        let mut m = self.lock();
        if m.published.info.agent_mesh != mesh {
            m.published.info.agent_mesh = mesh;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// Publishes which app settings this host keeps (`HostInfo.clientSettings`, `crate::client_settings`).
    pub fn set_client_settings(&self, kept: Option<tf_proto::ClientSettingsInfo>) {
        let mut m = self.lock();
        if m.published.info.client_settings != kept {
            m.published.info.client_settings = kept;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// The context's first host facts (`start`; no client yet, nothing is broadcast): what the
    /// workers published before them carries over (`tools`, `herdrHealth`, `idleShells`,
    /// `decisions`, `priority`, `agentMesh`).
    pub(crate) fn adopt_first_info(&self, mut info: HostInfo) {
        let mut m = self.lock();
        info.tools = m.published.info.tools.take();
        info.herdr_health = m.published.info.herdr_health.take();
        info.idle_shells = m.published.info.idle_shells.take();
        info.decisions = std::mem::take(&mut m.published.info.decisions);
        info.declines = std::mem::take(&mut m.published.info.declines);
        info.away = m.published.info.away.take();
        info.priority = m.published.info.priority.take();
        info.agent_mesh = m.published.info.agent_mesh.take();
        info.omp_recommendations = m.published.info.omp_recommendations.take();
        info.pr_feedback = m.published.info.pr_feedback.take();
        info.radar = m.published.info.radar.take();
        info.client_settings = m.published.info.client_settings.take();
        keep_newer_pulls(&mut info, &m.published.info);
        m.published.info = info;
    }

    /// Decide for me's review items changed: publishes the unreviewed ones (`HostInfo.decisions`,
    /// and the requests it declined while nobody was connected, `HostInfo.declines`, in the
    /// snapshot of every app that connects). They are read under the store's lock (the store,
    /// then decide for me: the rebuild's order), so changes made at the same time publish in the
    /// order they happened.
    pub fn decisions_changed(&self) {
        let Some(aa) = self.inner.auto_answer.get() else { return };
        let mut m = self.lock();
        let (decisions, declines) = aa.review_items();
        if m.published.info.decisions != decisions || m.published.info.declines != declines {
            m.published.info.decisions = decisions;
            m.published.info.declines = declines;
            let info = m.published.info.clone();
            broadcast_patch(&mut m, vec![StatePatch::Info { info }]);
        }
    }

    /// The devices of the apps connected to this session, oldest connection first.
    pub fn client_devices(&self) -> Vec<String> {
        self.lock().sinks.iter().filter(|c| !c.is_closed()).map(|c| c.info().device.clone()).collect()
    }

    /// herdr's server went away (`crate::herdr_health`), and every pane process of the session
    /// with it: drops the herdr view so no card shows a dead agent running. Parked and ended
    /// cards stay; the next snapshot of a new server fills the board again.
    pub fn herdr_gone(&self) {
        {
            let mut m = self.lock();
            m.mirror = Mirror { ok: true, gone: true, ..Default::default() };
            m.pane_pids.clear();
            m.pane_procs = procs::PaneProcs::default();
        }
        self.mark_dirty();
    }

    /// Pane → its shell's pid, where known (`crate::herdr_health`'s idle check).
    pub fn pane_shells(&self) -> HashMap<String, u32> {
        self.lock().pane_procs.shells()
    }

    /// Pane → the newest command seen running in front of its shell (`ops::cleanup::shells`).
    pub fn pane_last_jobs(&self) -> HashMap<String, String> {
        self.lock().pane_procs.last_jobs()
    }

    /// Where each agent's process tree starts ([`loads`]): its omp process and its pane's shell.
    /// Parked agents have neither.
    pub(crate) fn load_roots(&self) -> Vec<loads::Root> {
        let m = self.lock();
        let shells = m.pane_procs.shells();
        m.published
            .agents
            .iter()
            .filter(|a| a.parked.is_none() && !a.pane_id.is_empty())
            .map(|a| loads::Root { agent_id: a.id.clone(), omp: a.omp.as_ref().and_then(|o| o.pid), shell: shells.get(&a.pane_id).copied() })
            .collect()
    }

    /// The omp process of every live agent on the board, where known (`crate::priority::agents`).
    pub fn omp_pids(&self) -> Vec<u32> {
        self.lock().published.agents.iter().filter(|a| a.parked.is_none()).filter_map(|a| a.omp.as_ref()?.pid).collect()
    }

    /// The folders the board's agents and workspaces are in (`crate::ops::health`: which disks matter).
    pub fn work_folders(&self) -> Vec<String> {
        let m = self.lock();
        let agents = m.published.agents.iter().filter(|a| a.parked.is_none()).filter_map(|a| a.cwd.as_deref());
        let workspaces = m.published.workspaces.iter().flat_map(|w| std::iter::once(w.cwd.as_str()).chain(w.repo.as_ref().map(|r| r.root.as_str())));
        let folders: HashSet<&str> = agents.chain(workspaces).filter(|f| !f.is_empty()).collect();
        folders.into_iter().map(str::to_string).collect()
    }

    /// The latest health tick's sample, unless the ticks paused since (`host.health` answers with it).
    pub fn health(&self) -> Option<HostHealth> {
        let fresh = now_ms().saturating_sub(2 * HEALTH_EVERY.as_millis() as Millis);
        self.lock().health.clone().filter(|h| h.at >= fresh)
    }

    fn set_health(&self, health: HostHealth) {
        let mut m = self.lock();
        m.health = Some(health.clone());
        m.published.health = Some(health.clone());
        if !m.sinks.is_empty() {
            broadcast_patch(&mut m, vec![StatePatch::Health { health }]);
        }
    }

    pub fn has_clients(&self) -> bool {
        self.lock().sinks.iter().any(|c| !c.is_closed())
    }

    /// Which device's TeleFlock Browser the agent drives now (`None`: none), for its card.
    pub fn set_browser_lent(&self, agent_id: &str, lent: Option<tf_proto::BrowserLent>) {
        {
            let mut m = self.lock();
            match lent {
                Some(l) => m.browser_lent.insert(agent_id.to_string(), l),
                None => m.browser_lent.remove(agent_id),
            };
        }
        self.mark_dirty();
    }

    /// What the next message to each idle agent does first, as the restart worker found it
    /// (`crate::restart::fresh::publish`): restart it onto a newer omp (`OmpInfo.fresh`), or move
    /// its session onto omp's new default model (`OmpInfo.newDefault`).
    pub fn set_fresh(&self, fresh: HashMap<String, tf_proto::FreshOmp>, new_default: HashMap<String, tf_proto::NewDefault>) {
        {
            let mut m = self.lock();
            if m.fresh == fresh && m.new_default == new_default {
                return;
            }
            m.fresh = fresh;
            m.new_default = new_default;
        }
        self.mark_dirty();
    }

    /// The dev servers each omp session started that listen now (`OmpInfo.devServers`), as the
    /// dev servers worker found them (`crate::devservers`): cards change only when they did.
    pub fn set_dev_servers(&self, servers: &HashMap<String, Vec<tf_proto::DevServer>>) {
        {
            let mut m = self.lock();
            if m.dev_servers == *servers {
                return;
            }
            m.dev_servers.clone_from(servers);
        }
        self.mark_dirty();
    }

    /// TeleFlock stops `card`'s omp to start it on a newer one (`crate::restart::fresh`): until
    /// [`restart_ended`](Self::restart_ended) the card shows `fresh` (with `restartingSince`), and
    /// stays as it was while herdr has no agent in its pane.
    pub fn restart_began(&self, card: Agent, fresh: tf_proto::FreshOmp) {
        self.lock().restarting.insert(card.id.clone(), (card, fresh));
        self.mark_dirty();
    }

    pub fn restart_ended(&self, agent_id: &str) {
        let ended = {
            let mut m = self.lock();
            m.fresh.remove(agent_id);
            m.restarting.remove(agent_id).is_some()
        };
        if ended {
            self.mark_dirty();
        }
    }

    /// TeleFlock is restarting the agent onto a newer omp right now.
    pub fn restarting(&self, agent_id: &str) -> bool {
        self.lock().restarting.contains_key(agent_id)
    }

    /// The host's omp as the latest host probe found it (`HostInfo.omp`).
    pub fn host_omp(&self) -> Option<tf_proto::VersionInfo> {
        self.lock().published.info.omp.clone()
    }

    /// Whether a connected client of this session has the TeleFlock Browser (wire feature
    /// `browser`): an agent's `use_user_browser` request can be answered.
    pub fn has_browser_client(&self) -> bool {
        self.lock().sinks.iter().any(|c| !c.is_closed() && c.features().browser)
    }

    /// The agent whose omp session is `session_id` (current mapping).
    pub fn agent_of_session(&self, session_id: &str) -> Option<String> {
        self.lock().omp_of.iter().find(|(_, s)| *s == session_id).map(|(a, _)| a.clone())
    }

    /// `f` over the board's agents, parked cards included, without copying them. The store's lock is
    /// held meanwhile: `f` never comes back here.
    pub fn with_agents<R>(&self, f: impl FnOnce(&[Agent]) -> R) -> R {
        f(&self.lock().published.agents)
    }

    /// Tests elsewhere in the crate: herdr's `snap` (when given) on the board, rebuilt as the
    /// session's loop does after a change.
    #[cfg(test)]
    pub(crate) fn rebuild_with(&self, snap: Option<tf_herdr::Snapshot>) {
        if let Some(snap) = snap {
            apply_snapshot(self, snap);
        }
        self.rebuild();
    }

    /// Tests elsewhere in the crate: agent `id` has been at work for five seconds.
    #[cfg(all(test, unix))]
    pub(crate) fn works_since(&self, id: &str) {
        let mut m = self.lock();
        let since = m.tracks.get_mut(id).and_then(|t| t.working_since.as_mut());
        *since.expect("herdr says it works") -= 5_000;
    }

    /// Tests elsewhere in the crate: the folder `cwd` is in the repository `info`, as the repository
    /// loop reads it.
    #[cfg(test)]
    pub(crate) fn repo_at(&self, cwd: &str, info: RepoInfo) {
        let entry = RepoEntry { info: Some(info), top: None, at: Some(Instant::now()) };
        self.lock().repos.insert(cwd.to_string(), entry);
    }

    /// Archives / un-archives an agent (persisted, also keyed by its omp session).
    pub fn set_archived(&self, agent_id: &str, archived: bool) -> bool {
        let (sids, name) = {
            let m = self.lock();
            if !m.mirror.agents.iter().any(|a| build::agent_id(a) == agent_id) {
                return false;
            }
            // Both the resolved mapping and the session the last build used (herdr's
            // `agentSession` fallback): un-archiving must clear whichever key the build reads,
            // e.g. right after a daemon restart, before the omp registry resolved the pane.
            let mut sids: Vec<String> = m.omp_of.get(agent_id).cloned().into_iter().collect();
            if let Some(s) = m.tracks.get(agent_id).and_then(|t| t.omp_session.clone()).filter(|s| !sids.contains(s)) {
                sids.push(s);
            }
            (sids, m.tracks.get(agent_id).map(|t| t.name.clone()))
        };
        let now = now_ms();
        self.lock().left_done.remove(agent_id);
        self.inner.persist.session(&self.inner.session, |s| {
            if archived {
                s.archived.insert(agent_id.to_string(), now);
                for sid in &sids {
                    s.archived_sessions.insert(sid.clone(), now);
                }
            } else {
                s.archived.remove(agent_id);
                for sid in &sids {
                    s.archived_sessions.remove(sid);
                }
            }
        });
        if !archived {
            self.cancel_park(agent_id);
        }
        let kind = if archived { ActivityKind::Archived } else { ActivityKind::Unarchived };
        let name = name.unwrap_or_else(|| agent_id.to_string());
        self.push_activity(agent_id, &name, kind, format!("{} {name}", if archived { "Archived" } else { "Un-archived" }), None);
        self.mark_dirty();
        true
    }

    /// Forces a repo refresh for a folder and the folders in the same worktree (after commits,
    /// turns).
    pub fn refresh_repo(&self, cwd: &str) {
        mark_repos_stale(&mut self.lock(), cwd);
        self.inner.repo_kick.notify_one();
    }

    pub fn persist_now(&self) {
        self.inner.persist.save_now();
    }

    /// [`persist::Persist::save_due`]. Blocking.
    pub(crate) fn persist_due(&self) -> bool {
        self.inner.persist.save_due()
    }

    pub fn mark_dirty(&self) {
        self.inner.dirty.notify_one();
    }

    fn add_pulse(&self, agent_id: &str, kind: PulseKind, n: u32) {
        let mut m = self.lock();
        *m.pulses.entry((agent_id.to_string(), kind)).or_default() += n;
    }

    /// Hands a notification to every client of this session: through the notification router
    /// (presence, escalation, push) when the context set one, else as is.
    fn notify(&self, m: &mut Inner, n: Notification) {
        m.sinks.retain(|c| !c.is_closed());
        if let Some(router) = self.inner.notifier.get() {
            let agent_name = m.tracks.get(&n.agent_id).map(|t| t.name.clone());
            router.post(self, &self.inner.session, &m.sinks, n, agent_name);
            return;
        }
        info!(session = %self.inner.session, agent = %n.agent_id, kind = ?n.kind, "notify: {}", n.title);
        if let Some(line) = line_of(&ServerMsg::Notify { notification: n, alert: None, missed: None }) {
            for c in &m.sinks {
                c.send_line(line.clone(), false);
            }
        }
    }

    // ───────────────────────────── rebuild ─────────────────────────────

    /// Rebuilds the board from all inputs and broadcasts the diff.
    fn rebuild(&self) {
        let now = now_ms();
        let store = &self.inner;
        let persisted = store.persist.read(|d| d.sessions.get(&store.session).map(persist::SessionData::without_activity).unwrap_or_default());
        let mut guard = self.lock();
        let m = &mut *guard;
        let first = !m.built_once;
        // Agents tf-hostd finds at its start were in their state before it (`found`).
        let logged = if first {
            store.persist.read(|d| d.sessions.get(&store.session).map(|s| found::logged_turns(&s.activity)).unwrap_or_default())
        } else {
            HashMap::new()
        };

        // Map agents → omp sessions (sessionId from herdr, cross-checked with the pid).
        let mut omp_of = HashMap::new();
        for a in m.mirror.agents.iter().filter(|a| build::is_omp(a)) {
            let id = build::agent_id(a);
            let pids = m.pane_pids.get(&a.pane_id).map(|(p, _)| p.as_slice()).unwrap_or(&[]);
            if let Some(sid) = resolve_omp_session(&store.omp, &store.bridge, a, pids) {
                omp_of.insert(id, sid);
            }
        }

        let mut agent_by_pane = HashMap::new();
        let mut agents = Vec::with_capacity(m.mirror.agents.len());
        let mut unarchive = Vec::new();
        // Agents with something to report: a finished turn, or (`true`) a question nobody was told of.
        let mut transitions: Vec<(Agent, bool)> = Vec::new();
        let mut seen = HashSet::new();
        let mut new_turns: Vec<String> = Vec::new();
        let mut stopped_turns: HashSet<String> = HashSet::new();
        let mut started: Vec<(String, String)> = Vec::new();
        let mut model_changes: Vec<(String, String, String)> = Vec::new();
        let mut recheck = false;
        // When a retry wait nobody ended (a dropped feed) stops holding: the board maps again then.
        let mut retry_stale: Option<Millis> = None;
        // agent id → the replica's newest conversation row (idle recaps older than it are out of date)
        let mut last_rows: HashMap<String, Millis> = HashMap::new();
        // An app is connected to this session (decide for me's `onlyWhenNoApp`).
        let apps = m.sinks.iter().any(|c| !c.is_closed());

        for a in &m.mirror.agents {
            let id = build::agent_id(a);
            seen.insert(id.clone());
            agent_by_pane.insert(a.pane_id.clone(), id.clone());
            // Its turn stops, and maybe goes on, for a message that is taken back: no news of either.
            // Which message comes next is.
            if m.undoing.contains(&id)
                && let Some(card) = m.published.agents.iter().find(|x| x.id == id)
            {
                let mut card = card.clone();
                if let (Some(o), Some(s)) = (card.omp.as_mut(), omp_of.get(&id).and_then(|s| store.omp.session(s))) {
                    o.undo = s.undo_point(now);
                }
                agents.push(card);
                continue;
            }
            let state = build::herdr_state(a.agent_status);
            let sid = omp_of.get(&id).cloned().or_else(|| a.agent_session.as_ref().and_then(|s| s.session_id().map(str::to_string)));
            let view = sid.as_deref().and_then(|s| store.omp.session(s)).filter(|s| omp_of.get(&id) == Some(&s.session_id)).map(|s| s.view(now));
            // The replica's link, else (no replica yet) what the registry and the bridge say: an omp
            // that will share but has no room yet (still starting) shows as connecting, and so does
            // one whose pane processes are not read yet (`None`: tf-hostd just started).
            let link = match &view {
                Some(v) => crate::omp::LinkStatus::new(v.link, v.link_reason, v.link_via, v.link_error.clone()),
                None => {
                    let pids = if build::is_omp(a) { m.pane_pids.get(&a.pane_id).map(|(p, _)| p.as_slice()) } else { Some(&[][..]) };
                    store.omp.link_without_guest(sid.as_deref(), pids, m.published.info.setup.global_sharing)
                }
            };
            let row_pid = sid.as_deref().and_then(|s| store.omp.registry_row(s)).map(|r| r.pid);
            let bridge = sid.as_deref().and_then(|s| store.bridge.by_session(s));

            let fresh = !m.tracks.contains_key(&id);
            let name = a.name.clone().or_else(|| a.agent.clone()).unwrap_or_else(|| id.clone());
            let turns = logged.get(&id).copied().unwrap_or_default();
            let at_rest = !matches!(state, HerdrState::Working | HerdrState::Blocked);
            let since = match state {
                HerdrState::Working => turns.began,
                HerdrState::Blocked => None,
                _ => turns.ended,
            }
            .unwrap_or(now);
            let track = m.tracks.entry(id.clone()).or_insert_with(|| Track {
                name: name.clone(),
                state,
                state_since: since,
                found: (first && at_rest).then_some(turns),
                column: None,
                needs_key: None,
                needs_since: now,
                working_since: (state == HerdrState::Working).then_some(since),
                last_turn_ended_at: None,
                omp_session: sid.clone(),
                model: None,
                needs_notified: None,
                turn_signal_at: None,
                turn_aborted: false,
                link_key: None,
                link_since: now,
                jobs_wait: build::JobsWait::default(),
            });
            track.name = name;
            track.omp_session = sid.clone();
            let link_key = (link.state, link.reason, link.via);
            if track.link_key != Some(link_key) {
                track.link_key = Some(link_key);
                track.link_since = now;
            }
            let link_since = Some(track.link_since);
            // A structured link makes turn boundaries exact: a turn ends once the replica
            // left its turn (`agent_end`) and herdr left `working`. herdr alone also flips to
            // `working` for omp's background work (titles), so without a link only episodes
            // ≥ 1.5 s count as turns.
            let linked = view.as_ref().is_some_and(|v| v.link == tf_proto::model::LinkState::Live);
            let turn_active = view.as_ref().is_some_and(|v| v.turn_active);
            // herdr keeps an agent that waits for background jobs `working` (omp's `willContinue`);
            // if the last job is cancelled nothing ever continues and that `working` never ends.
            let waiting = bridge.as_ref().is_some_and(|b| b.jobs.as_ref().is_some_and(|j| j.waiting));
            let (jobs_settled, jobs_recheck) = track.jobs_wait.observe(now, linked && state == HerdrState::Working, turn_active, waiting);
            recheck |= jobs_recheck;
            let settled_herdr;
            let (a, state) = if jobs_settled {
                settled_herdr = tf_herdr::AgentInfo { agent_status: tf_herdr::AgentStatus::Idle, ..a.clone() };
                (&settled_herdr, HerdrState::Idle)
            } else {
                (a, state)
            };
            let mut turn_ended = false;
            if track.state != state {
                if state == HerdrState::Working && track.working_since.is_none() {
                    track.working_since = Some(now);
                }
                if track.state == HerdrState::Working && state != HerdrState::Working && state != HerdrState::Blocked {
                    turn_ended = !linked && track.working_since.is_some_and(|w| now - w >= 1_500);
                    track.working_since = None;
                }
                track.state = state;
                track.state_since = now;
                track.found = None;
            }
            if let Some(row) = view.as_ref().and_then(|v| v.last_turn_row_at)
                && let Some(turns) = track.found.take()
            {
                track.state_since = turns.rests_since(row).min(now);
            }
            if linked
                && !matches!(state, HerdrState::Working | HerdrState::Blocked)
                && !turn_active
                && track.turn_signal_at.take().is_some()
            {
                turn_ended = true;
            }
            if turn_ended {
                track.last_turn_ended_at = Some(now);
                new_turns.push(id.clone());
                if std::mem::take(&mut track.turn_aborted) {
                    stopped_turns.insert(id.clone());
                }
                // Suggested replies (§3.42): what the turn's last message asks and leaves for later.
                let session = view.as_ref().and_then(|v| store.omp.session(&v.session_id));
                if let (Some(r), Some(s), false) = (store.replies.get(), session, stopped_turns.contains(&id)) {
                    r.turn_ended(&id, &s.session_id, &s, now);
                }
            }
            let archived_at = persisted
                .archived
                .get(&id)
                .copied()
                .or_else(|| sid.as_deref().and_then(|s| persisted.archived_sessions.get(s).copied()));
            let mut archived = archived_at.is_some();
            if let Some(at) = archived_at.filter(|_| state == HerdrState::Working) {
                let new_turn = linked && track.turn_signal_at.is_some_and(|t| t > at);
                let long_work = !linked && track.working_since.is_some_and(|w| now - w >= 3_000);
                if new_turn || long_work {
                    archived = false;
                    unarchive.push(id.clone());
                    m.left_done.insert(id.clone(), undo::LeftDone { done_at: at, at: now, parked: false });
                }
            }
            // omp's settings approval on a bridge that cannot bring it here waits in the terminal
            // unseen: a `cfg://` write that ran past the grace stands for it.
            let (cfg_wait, cfg_recheck) = build::legacy_cfg_wait(view.as_ref(), bridge.as_ref(), now, BLOCKED_GRACE_MS);
            recheck |= cfg_recheck;
            // herdr `blocked` without a request TeleFlock can see: for linked omp agents give
            // the collab dialog (or herdr's catch-up after an answer) a moment to settle.
            let has_request = view.as_ref().is_some_and(|v| v.needs.is_some())
                || bridge.as_ref().is_some_and(|b| b.state.plan_review.is_some() || b.browser_request.is_some() || b.state.user_wait.is_some())
                || cfg_wait.is_some();
            let blocked_grace = linked && state == HerdrState::Blocked && !has_request && now - track.state_since < BLOCKED_GRACE_MS;
            if blocked_grace {
                recheck = true;
            }
            let provider_wait = build::provider_wait(state, view.as_ref(), bridge.as_ref());
            if let (Some(build::ProviderWait::Retrying), Some(w)) = (provider_wait, view.as_ref().and_then(|v| v.retry.as_ref())) {
                let at = w.retry_at.saturating_add(tf_collab::replica::retry::STALE_AFTER_MS);
                retry_stale = Some(retry_stale.map_or(at, |t| t.min(at)));
            }
            if fresh && !first {
                started.push((id.clone(), track.name.clone()));
            }
            let first_seen = persisted.first_seen.get(&id).copied();
            let cwd = a.foreground_cwd.clone().or_else(|| a.cwd.clone()).unwrap_or_default();
            let repo = m.repos.get(&cwd).and_then(|e| e.info.as_ref());
            let pre_needs_key = view
                .as_ref()
                .and_then(|v| v.needs.as_ref().map(build::needs_key))
                .or_else(|| bridge.as_ref().and_then(|b| b.browser_request.as_ref().map(|r| format!("browser:{}", r.id))))
                .or_else(|| bridge.as_ref().and_then(|b| b.state.plan_review.as_ref().map(|r| format!("plan:{}", r.review_id))))
                .or_else(|| bridge.as_ref().and_then(|b| b.state.user_wait.as_ref().map(|w| format!("wait:{}", w.since))))
                .or_else(|| cfg_wait.map(|w| format!("cfg:{}", w.call_id)))
                .or_else(|| (state == HerdrState::Blocked && !blocked_grace && provider_wait.is_none()).then(|| "blocked".to_string()));
            if pre_needs_key != track.needs_key {
                track.needs_key = pre_needs_key;
                track.needs_since = now;
            }
            let inputs = build::AgentInputs {
                herdr: a,
                omp: view.as_ref(),
                link,
                link_since,
                omp_session_id: sid.clone(),
                omp_pid: row_pid,
                bridge: bridge.as_ref(),
                archived,
                turns: persisted.turns.get(&id).copied().unwrap_or(0) + new_turns.iter().filter(|t| **t == id).count() as u32,
                first_seen: first_seen.or(Some(now)),
                state_since: track.state_since,
                needs_since: track.needs_since,
                pane_activity: m.mirror.activity.get(&a.pane_id).copied(),
                repo,
                turn_started_at: track.working_since,
                last_turn_ended_at: track.last_turn_ended_at,
                blocked_grace,
                browser_lent: m.browser_lent.get(&id),
                cfg_wait,
            };
            let mut agent = build::build_agent(&inputs);
            // What a restart onto a newer omp brings it, or is bringing it now (`crate::restart::fresh`).
            if let Some(o) = agent.omp.as_mut() {
                o.fresh = m.restarting.get(&id).map(|(_, f)| f).or_else(|| m.fresh.get(&id)).cloned();
                // omp's new default model it moves onto, while it still runs the one that replaces
                // (`crate::restart::follow`).
                let runs = |n: &&tf_proto::NewDefault| {
                    o.model.as_ref().is_some_and(|r| r.provider == n.from.provider && r.id == n.from.id) && (n.thinking_to.is_none() || n.thinking_from == o.thinking)
                };
                o.new_default = m.new_default.get(&id).filter(|_| o.fresh.is_none()).filter(runs).cloned();
                // The dev servers its omp session started that listen now (`crate::devservers`).
                o.dev_servers = sid.as_ref().and_then(|s| m.dev_servers.get(s)).cloned();
                if let Some(r) = o.request.as_mut() {
                    m.streams.complete(r, view.as_ref().and_then(|v| v.heard));
                }
            }
            agent.auto_answer = store.auto_answer.get().and_then(|aa| aa.observe(&agent, now, apps));
            // What its turns left: replies on offer and follow-ups. The card stays in its column (§3.42).
            if let (Some(r), Some(v)) = (store.replies.get(), view.as_ref()) {
                r.attach(&mut agent, &v.session_id, v.last_turn_row_at);
            }
            if let Some(t) = view.as_ref().and_then(|v| v.last_turn_row_at) {
                last_rows.insert(id.clone(), t);
            }
            let model = agent.omp.as_ref().and_then(|o| o.model.as_ref()).map(|m| format!("{}/{}", m.provider, m.id));
            if let (Some(prev), Some(cur)) = (&track.model, &model) {
                if prev != cur {
                    model_changes.push((id.clone(), track.name.clone(), cur.clone()));
                }
            }
            if model.is_some() {
                track.model = model;
            }
            // Notify on entering Needs, and once more when a terminal-only `blocked`
            // turns into an answerable request (herdr's status can beat the collab frame).
            let mut needs_note = false;
            if agent.column == Column::Needs {
                let answerable = agent.needs.as_ref().is_some_and(|n| n.answerable);
                needs_note = match track.needs_notified {
                    None => true,
                    Some(false) => answerable,
                    Some(true) => false,
                };
                if needs_note {
                    track.needs_notified = Some(answerable);
                }
            } else {
                track.needs_notified = None;
            }
            track.column = Some(agent.column);
            if needs_note || turn_ended {
                transitions.push((agent.clone(), needs_note));
            }
            agents.push(agent);
        }
        // An agent whose omp TeleFlock stopped to start it on a newer one keeps its card (and its
        // bookkeeping here) while herdr has no agent in its pane (`crate::restart::fresh`).
        for (id, (card, fresh)) in &m.restarting {
            if seen.insert(id.clone()) {
                agent_by_pane.insert(card.pane_id.clone(), id.clone());
                agents.push(crate::restart::fresh::placeholder(card, fresh));
            }
        }
        m.tracks.retain(|k, _| seen.contains(k));
        m.left_done.retain(|k, d| seen.contains(k) || now - d.at < undo::LEFT_DONE_KEPT);
        m.omp_of = omp_of;
        parked::merge_into(self, m, &persisted, &seen, &mut agents);
        if let Some(r) = store.replies.get() {
            r.attach_parked(&mut agents);
        }
        // Chats (§3.31), live or parked: marked, never with a repo or branch.
        if let Some(chats) = &m.chats {
            crate::chats::mark_agents(chats, &mut agents);
        }
        recaps::attach(&mut agents, &m.recaps, &last_rows);
        crate::recovery::attach(&store.session, &mut agents);
        agent_notes::attach(self, m, &mut agents);

        // Persist turns, first-seen, auto-unarchive.
        if !new_turns.is_empty() || !unarchive.is_empty() || seen.iter().any(|id| !persisted.first_seen.contains_key(id)) {
            // `track.omp_session` is the key this build read (`omp_of` or herdr's fallback).
            let sids: HashMap<String, Option<String>> = unarchive
                .iter()
                .map(|id| (id.clone(), m.tracks.get(id).and_then(|t| t.omp_session.clone()).or_else(|| m.omp_of.get(id).cloned())))
                .collect();
            store.persist.session(&store.session, |s| {
                for id in &new_turns {
                    *s.turns.entry(id.clone()).or_default() += 1;
                }
                for (id, sid) in &sids {
                    s.archived.remove(id);
                    if let Some(sid) = sid {
                        s.archived_sessions.remove(sid);
                    }
                }
                for id in &seen {
                    s.first_seen.entry(id.clone()).or_insert(now);
                }
                s.first_seen.retain(|k, _| seen.contains(k));
                s.turns.retain(|k, _| seen.contains(k));
            });
        }

        let workspaces = if m.mirror.ok || m.mirror.gone || !m.mirror.workspaces.is_empty() {
            m.pane_procs.refresh();
            let repos = &m.repos;
            let mut built = build::build_workspaces(&m.mirror.workspaces, &m.mirror.tabs, &m.mirror.panes, &agent_by_pane, |cwd| repos.get(cwd).and_then(|e| e.info.as_ref()), &m.pane_procs);
            if let Some(chats) = &m.chats {
                crate::chats::mark_workspaces(chats, &mut built);
            }
            built
        } else {
            m.published.workspaces.clone()
        };
        let usage = store.omp.usage_today();
        let mut info = m.published.info.clone();
        info.relay_port = store.omp.relay_port();
        info.setup.relay = store.omp.relay_listening();
        // Bind failures/recoveries show up without waiting for the next full setup probe.
        info.setup.issues.retain(|i| !crate::omp::RELAY_ISSUE_IDS.contains(&i.id.as_str()));
        info.setup.issues.extend(store.omp.relay_issue());
        info.pruned = persisted.pruned.clone();
        info.auto_answer = store.auto_answer.get().map(|aa| aa.host_default());
        info.replies = store.replies.get().map(|r| r.info());
        // Present wherever decide for me runs (§3.23 "Away"), so apps offer Away until only there.
        info.away = store.auto_answer.get().map(|aa| aa.away_info());

        // Diff.
        let mut ops = Vec::new();
        if info != m.published.info {
            ops.push(StatePatch::Info { info: info.clone() });
        }
        diff_entities(&m.published.workspaces, &workspaces, |w| &w.id, &mut ops, |id, value| StatePatch::Workspace { id, value });
        diff_entities(&m.published.agents, &agents, |a| &a.id, &mut ops, |id, value| StatePatch::Agent { id, value });
        if usage != m.published.usage {
            ops.push(StatePatch::Usage { usage: usage.clone() });
        }
        m.published.info = info;
        m.published.workspaces = workspaces;
        m.published.agents = agents;
        m.published.usage = usage;
        m.published_at = m.mirror.pulled_at;
        if !ops.is_empty() {
            broadcast_patch(m, ops);
        }

        // Transitions → notifications + activity (never on the first build).
        m.built_once = true;
        let mut notes = Vec::new();
        let mut acts: Vec<(String, String, ActivityKind, String, Option<String>)> = Vec::new();
        for (agent, needs_note) in transitions {
            if first {
                continue;
            }
            if needs_note {
                if let Some(n) = build::needs_notification(&agent, now) {
                    notes.push(n);
                }
                let (title, detail) = agent
                    .needs
                    .as_ref()
                    .map(|n| (n.title.clone(), Some(n.question.clone())))
                    .unwrap_or_else(|| ("Needs you".into(), None));
                acts.push((agent.id.clone(), agent.name.clone(), ActivityKind::Asked, title, detail));
            }
            if new_turns.contains(&agent.id) && matches!(agent.column, Column::Review | Column::Done) {
                // A stopped turn isn't "finished": someone pressed stop, so no notification.
                if stopped_turns.contains(&agent.id) {
                    acts.push((agent.id.clone(), agent.name.clone(), ActivityKind::Stopped, found::TURN_STOPPED.into(), agent.live.line.clone()));
                } else {
                    if !store.reviews.get().is_some_and(|r| r.tells_of(&store.session, &agent)) {
                        notes.push(build::finished_notification(&agent, now));
                    }
                    acts.push((agent.id.clone(), agent.name.clone(), ActivityKind::Finished, agent.title.clone(), agent.live.line.clone()));
                }
            }
        }
        for (id, name) in started {
            acts.push((id, name.clone(), ActivityKind::Started, format!("{name} started"), None));
        }
        for (id, name, model) in model_changes {
            acts.push((id, name, ActivityKind::ModelChanged, format!("Model → {model}"), None));
        }
        for id in &unarchive {
            let name = m.tracks.get(id).map(|t| t.name.clone()).unwrap_or_default();
            acts.push((id.clone(), name.clone(), ActivityKind::Unarchived, format!("{name} is working again"), None));
        }
        let finished_cwds: Vec<String> = new_turns
            .iter()
            .filter_map(|id| m.published.agents.iter().find(|a| &a.id == id).and_then(|a| a.cwd.clone()))
            .collect();
        for n in notes {
            self.notify(m, n);
        }
        if !finished_cwds.is_empty() {
            for cwd in finished_cwds {
                mark_repos_stale(m, &cwd);
            }
            store.repo_kick.notify_one();
        }
        drop(guard);
        if recheck {
            let h = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(BLOCKED_GRACE_MS as u64 + 100)).await;
                h.mark_dirty();
            });
        }
        if let Some(at) = retry_stale {
            let h = self.clone();
            let wait = (at - now_ms()).clamp(0, 3_600_000) as u64 + 100;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                h.mark_dirty();
            });
        }
        record_acts(acts, self);
    }

    /// Applies omp signals (turn errors, compactions, …) to activity and notifications.
    fn on_signals(&self, session_id: &str, signals: &[Signal]) {
        let agents: Vec<(String, String)> = {
            let mut m = self.lock();
            let ids: Vec<String> =
                m.omp_of.iter().filter(|(_, s)| s.as_str() == session_id).map(|(a, _)| a.clone()).collect();
            let now = now_ms();
            ids.into_iter()
                .map(|a| {
                    let track = m.tracks.get_mut(&a);
                    let name = track.as_ref().map(|t| t.name.clone()).unwrap_or_else(|| a.clone());
                    if let Some(t) = track {
                        for sig in signals {
                            match sig {
                                Signal::TurnStarted => {
                                    t.turn_signal_at = Some(now);
                                    t.turn_aborted = false;
                                }
                                Signal::TurnEnded { aborted, .. } => t.turn_aborted = *aborted,
                                _ => {}
                            }
                        }
                    }
                    (a, name)
                })
                .collect()
        };
        // A bridge with `refusals` (≥ 2.3.0) reports the refusal omp settled on (`turn_error`), and
        // `crate::refusal` posts the one Activity entry and notification for it. The transcript's
        // refusal signal also fires at the intermediate `agent_end`s while omp walks its own fallback
        // chain, so for such bridges it posts nothing; older bridges keep today's behaviour.
        let refusal_reported = self.inner.bridge.by_session(session_id).is_some_and(|b| b.caps.refusals);
        for (agent_id, name) in agents {
            for sig in signals {
                match sig {
                    Signal::TurnEnded { error: Some(_), refusal: Some(_), .. } if refusal_reported => {}
                    Signal::TurnEnded { error: Some(err), refusal: Some(refusal), .. } => {
                        let detail = refusal.explanation.clone().unwrap_or_else(|| err.clone());
                        self.push_activity(&agent_id, &name, ActivityKind::Error, build::refusal_title(refusal), Some(detail));
                        let mut m = self.lock();
                        self.notify(&mut m, build::refusal_notification(&agent_id, &name, refusal, err, now_ms()));
                    }
                    Signal::TurnEnded { error: Some(err), .. } => {
                        self.push_activity(&agent_id, &name, ActivityKind::Error, "Turn failed".into(), Some(err.clone()));
                        let mut m = self.lock();
                        self.notify(&mut m, build::error_notification(&agent_id, &name, err, now_ms()));
                    }
                    Signal::Notice { level, text } if *level == tf_proto::session::NoticeLevel::Error => {
                        self.push_activity(&agent_id, &name, ActivityKind::Error, clip(text, 120), None);
                        let mut m = self.lock();
                        self.notify(&mut m, build::error_notification(&agent_id, &name, text, now_ms()));
                    }
                    Signal::ToolError { tool, error } => {
                        self.push_activity(&agent_id, &name, ActivityKind::ToolError, format!("{tool} failed"), Some(error.clone()));
                    }
                    // A live `present` call of the agent or one of its subagents (§3.32).
                    Signal::Presented { artifact } => {
                        let mut m = self.lock();
                        self.notify(&mut m, build::presented_notification(&agent_id, &name, artifact, now_ms()));
                    }
                    Signal::Compacted { item } => {
                        let title = tf_proto::compaction_words(item.method.as_deref()).done;
                        self.push_activity(&agent_id, &name, ActivityKind::Compacted, title.into(), item.effect());
                    }
                    Signal::Prompted { text, author } => {
                        let detail = author.as_ref().map(|a| format!("from {a}"));
                        self.push_activity(&agent_id, &name, ActivityKind::Prompted, clip(text, 120), detail);
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Records collected activity outside the store lock.
fn record_acts(acts: Vec<(String, String, ActivityKind, String, Option<String>)>, h: &StateHandle) {
    for (id, name, kind, title, detail) in acts {
        h.push_activity(&id, &name, kind, title, detail);
    }
}

fn broadcast_patch(m: &mut Inner, ops: Vec<StatePatch>) {
    m.rev += 1;
    let Some(line) = line_of(&ServerMsg::Patch { rev: m.rev, ops }) else { return };
    m.sinks.retain(|c| !c.is_closed());
    for c in &m.sinks {
        c.send_line(line.clone(), false);
    }
}

/// Emits replace/delete patches for entities keyed by id.
fn diff_entities<T: PartialEq + Clone>(
    old: &[T],
    new: &[T],
    key: impl Fn(&T) -> &String,
    ops: &mut Vec<StatePatch>,
    make: impl Fn(String, Option<T>) -> StatePatch,
) {
    let old_by: HashMap<&String, &T> = old.iter().map(|e| (key(e), e)).collect();
    let new_ids: HashSet<&String> = new.iter().map(&key).collect();
    for e in new {
        if old_by.get(key(e)).is_none_or(|o| *o != e) {
            ops.push(make(key(e).clone(), Some(e.clone())));
        }
    }
    for e in old {
        if !new_ids.contains(key(e)) {
            ops.push(make(key(e).clone(), None));
        }
    }
}

/// omp session of a herdr agent: herdr's `agent_session` id, cross-checked against the
/// pane's foreground pids (after `/new` herdr may lag behind the live session): a replica of
/// that pid, its collab room, or its bridge.
fn resolve_omp_session(omp: &OmpHandle, bridge: &BridgeHandle, a: &AgentInfo, pids: &[u32]) -> Option<String> {
    let reported = a.agent_session.as_ref().and_then(|s| s.session_id().map(str::to_string));
    let by_pid = pids.iter().find_map(|p| {
        omp.session_by_pid(*p)
            .map(|s| s.session_id.clone())
            .or_else(|| omp.registry_row_by_pid(*p).and_then(|r| r.session_id))
            .or_else(|| bridge.by_pid(*p).map(|b| b.session_id))
    });
    match (reported, by_pid) {
        (Some(r), Some(p)) if r != p => {
            // The pid is authoritative for which process owns the pane.
            let pid_owner = omp.session(&r).map(|s| s.pid());
            if pid_owner.is_some_and(|op| pids.contains(&op)) { Some(r) } else { Some(p) }
        }
        (Some(r), _) => Some(r),
        (None, p) => p,
    }
}

fn initial_info(session: &str, relay_port: u16, relay: bool) -> HostInfo {
    HostInfo {
        hostname: hostname(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        home: crate::paths::home_dir().display().to_string(),
        hostd_version: crate::HOSTD_VERSION.to_string(),
        herdr: None,
        omp: None,
        herdr_session: session.to_string(),
        herdr_sessions: vec![session.to_string()],
        relay_port,
        setup: SetupStatus {
            herdr_integration: false,
            global_sharing: false,
            global_bridge: false,
            relay,
            issues: vec![],
            applying: vec![],
            failed: vec![],
            gh_signed_in: None,
            git_identity: None,
            glab_signed_in: None,
            forges: vec![],
        },
        tools: None,
        auto_answer: None,
        herdr_health: None,
        // `set_chats`, by the session's context.
        chats: None,
        idle_shells: None,
        pruned: Vec::new(),
        decisions: Vec::new(),
        declines: Vec::new(),
        away: None,
        priority: None,
        // `set_agent_mesh`, by `crate::mesh`.
        agent_mesh: None,
        // `set_pulls`, by `ops::pulls`, and the host probe.
        pulls: None,
        // `set_omp_recommendations`, by `ops::omp_recommend`.
        omp_recommendations: None,
        // Every rebuild, from the session's suggested replies (`crate::replies`).
        replies: None,
        // `set_pr_feedback`, by `crate::prfeedback`.
        pr_feedback: None,
        // `set_radar`, by `crate::radar`.
        radar: None,
        // `set_mcp_sign_ins`, by `ops::mcp` (those of the daemon so far: a context made later shows them too).
        mcp_sign_ins: crate::ops::mcp::sign_ins(),
        agent_notes: None,
        // `set_client_settings`, by `crate::client_settings`.
        client_settings: None,
    }
}

/// `ops::pulls` publishes `HostInfo.pulls` whenever a set changes, and the host probe reads it too:
/// the newer of the two (by `rev`) stands.
fn keep_newer_pulls(info: &mut HostInfo, published: &HostInfo) {
    if let Some(p) = &published.pulls
        && info.pulls.as_ref().is_none_or(|i| i.rev < p.rev)
    {
        info.pulls = Some(p.clone());
    }
}

fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: buf is valid for its length; gethostname NUL-terminates on success.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
            let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
            return String::from_utf8_lossy(&buf[..end]).into_owned();
        }
    }
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "host".into())
}

// ───────────────────────────── tasks ─────────────────────────────

/// Starts the store's background tasks and waits (bounded) for the first herdr snapshot
/// and host info so the first client snapshot is populated.
pub async fn start(ctx: &Arc<Ctx>) {
    let h = ctx.state.clone();
    match tokio::time::timeout(Duration::from_secs(3), crate::ops::host::probe_info(ctx)).await {
        Ok(info) => h.adopt_first_info(info),
        Err(_) => warn!(session = %ctx.herdr_session, "host info probe timed out"),
    }
    if let Ok(Ok(snap)) = tokio::time::timeout(Duration::from_secs(3), ctx.herdr.snapshot()).await {
        apply_snapshot(&h, snap);
        fetch_repos(&h).await;
        h.rebuild();
    }
    tokio::spawn(herdr_loop(ctx.arc()));
    tokio::spawn(flusher(ctx.arc()));
    tokio::spawn(pulse_ticker(ctx.arc()));
    tokio::spawn(omp_consumer(ctx.arc(), ctx.omp.subscribe()));
    tokio::spawn(bridge_consumer(ctx.arc(), ctx.bridge.subscribe()));
    // omp's agent mesh on this host: `HostInfo.agentMesh` follows the logs and the bridges (§3.34).
    tokio::spawn(crate::mesh::run(ctx.arc()));
    tokio::spawn(repo_loop(ctx.arc()));
    tokio::spawn(host_loop(ctx.arc()));
    tokio::spawn(parked::prune_loop(ctx.arc()));
    tokio::spawn(recaps::run(ctx.arc()));
}

fn apply_snapshot(h: &StateHandle, snap: tf_herdr::Snapshot) {
    let mut m = h.lock();
    m.mirror.ok = true;
    m.mirror.gone = false;
    m.mirror.workspaces = snap.workspaces;
    m.mirror.tabs = snap.tabs;
    let live: HashSet<String> = snap.panes.iter().map(|p| p.pane_id.clone()).collect();
    m.mirror.panes = snap.panes;
    // Status changes first seen by a snapshot (the per-pane stream pulses its own).
    for a in &snap.agents {
        let id = build::agent_id(a);
        if m.mirror.agents.iter().any(|o| build::agent_id(o) == id && o.agent_status != a.agent_status) {
            *m.pulses.entry((id, PulseKind::State)).or_default() += 1;
        }
    }
    m.mirror.agents = snap.agents;
    m.mirror.activity.retain(|k, _| live.contains(k));
    m.pane_pids.retain(|k, _| live.contains(k));
    m.pane_procs.retain(&live);
}

fn agent_panes(h: &StateHandle) -> Vec<String> {
    h.lock().mirror.agents.iter().map(|a| a.pane_id.clone()).collect()
}

async fn herdr_loop(ctx: Arc<Ctx>) {
    let h = ctx.state.clone();
    let mut stream = ctx.herdr.subscribe(SubscribeOptions::default());
    let mut resnap_at: Option<tokio::time::Instant> = None;
    let mut status_panes: Vec<String> = Vec::new();
    // Safety net: herdr's per-pane and global streams can interleave out of order, and an
    // idle pane is quiet afterwards; a periodic snapshot heals any drift.
    let mut heal = tokio::time::interval(Duration::from_secs(15));
    heal.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let sleep = async {
            match resnap_at {
                Some(t) => tokio::time::sleep_until(t).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            _ = h.inner.resnap.notified() => {
                resnap_at.get_or_insert_with(|| tokio::time::Instant::now() + RESNAP_DEBOUNCE);
            }
            _ = heal.tick() => {
                resnap_at.get_or_insert_with(tokio::time::Instant::now);
            }
            _ = sleep => {
                resnap_at = None;
                snapshot_now(&ctx, &mut status_panes, &stream).await;
            }
            ev = stream.recv() => {
                let Some(ev) = ev else { return };
                if handle_herdr_event(&h, ev) {
                    resnap_at.get_or_insert_with(|| tokio::time::Instant::now() + RESNAP_DEBOUNCE);
                }
            }
        }
    }
}

async fn snapshot_now(ctx: &Arc<Ctx>, status_panes: &mut Vec<String>, stream: &tf_herdr::EventStream) {
    let h = &ctx.state;
    // While herdr is down there is nothing to read; the health watch re-snapshots once a server
    // answers again (and its log says what happened, once, instead of every 15 s).
    if crate::herdr_health::current(&ctx.herdr_session).is_some_and(|hh| hh.panes_lost()) {
        return;
    }
    // The pull is asked for now: what it answers is the herdr view as of at least this instant.
    let asked = now_ms();
    match ctx.herdr.snapshot().await {
        Ok(snap) => {
            apply_snapshot(h, snap);
            h.lock().mirror.pulled_at = asked;
            let panes = agent_panes(h);
            if panes != *status_panes {
                stream.set_status_panes(panes.clone());
                *status_panes = panes;
            }
            fetch_pids(ctx).await;
            // Folders new to the board (cwd changes) get their repo facts now; known ones keep
            // the repo loop's pace.
            if repos_missing(&h.lock()) {
                h.inner.repo_kick.notify_one();
            }
            h.mark_dirty();
        }
        Err(e) => {
            warn!(session = %ctx.herdr_session, "herdr snapshot: {e}");
            h.lock().mirror.ok = false;
        }
    }
}

/// Applies one herdr event in place. Returns true when a re-snapshot is needed.
fn handle_herdr_event(h: &StateHandle, ev: tf_herdr::HerdrEvent) -> bool {
    use tf_herdr::HerdrEvent as E;
    let now = now_ms();
    match ev {
        E::Resync => return true,
        E::Disconnected { error } => {
            warn!(session = %h.inner.session, "herdr events disconnected: {error}");
            h.lock().mirror.ok = false;
            h.mark_dirty();
        }
        E::SubscriptionError { .. } => return true,
        E::PaneUpdated(p) => {
            let mut resnap = false;
            let mut pulse_agent = None;
            let mut cwd_moved = false;
            let new_folder;
            {
                let mut m = h.lock();
                m.mirror.activity.insert(p.pane_id.clone(), now);
                // herdr's subscription hands out at most one event per poll (~10/s), so busy
                // panes (omp's title spinner) make `pane_updated` lag tens of seconds behind.
                // An update older than what a snapshot already showed is only activity.
                let known_rev = m
                    .mirror
                    .panes
                    .iter()
                    .find(|x| x.pane_id == p.pane_id)
                    .map(|x| (x.terminal_id.as_str(), x.revision))
                    .or_else(|| m.mirror.agents.iter().find(|a| a.pane_id == p.pane_id).map(|a| (a.terminal_id.as_str(), a.revision)));
                let stale = known_rev.is_some_and(|(t, rev)| t == p.terminal_id && p.revision < rev);
                if !stale {
                    if let Some(slot) = m.mirror.panes.iter_mut().find(|x| x.pane_id == p.pane_id) {
                        cwd_moved |= slot.cwd != p.cwd || slot.foreground_cwd != p.foreground_cwd;
                        *slot = p.clone();
                    } else {
                        resnap = true;
                    }
                }
                match m.mirror.agents.iter_mut().find(|a| a.pane_id == p.pane_id) {
                    Some(a) if stale => {
                        let id = build::agent_id(a);
                        let linked = m.omp_of.contains_key(&id);
                        pulse_agent = Some((id, linked, false));
                    }
                    Some(a) => {
                        if p.agent.is_none() || p.agent != a.agent {
                            resnap = true;
                        }
                        // Even a fresh-looking `pane_updated` may predate a per-pane status
                        // event (titles don't bump the revision on status changes), so its
                        // status never overrides: a difference only asks for a snapshot.
                        let status_differs = a.agent_status != p.agent_status;
                        a.revision = p.revision;
                        a.agent_session = p.agent_session.clone();
                        cwd_moved |= a.cwd != p.cwd || a.foreground_cwd != p.foreground_cwd;
                        a.cwd = p.cwd.clone();
                        a.foreground_cwd = p.foreground_cwd.clone();
                        a.terminal_title = p.terminal_title.clone();
                        a.terminal_title_stripped = p.terminal_title_stripped.clone();
                        a.title = p.title.clone();
                        a.display_agent = p.display_agent.clone();
                        a.tokens = p.tokens.clone();
                        let id = build::agent_id(a);
                        let linked = m.omp_of.contains_key(&id);
                        pulse_agent = Some((id, linked, status_differs));
                    }
                    None => {
                        if p.agent.is_some() && !stale {
                            resnap = true;
                        }
                    }
                }
                new_folder = cwd_moved && repos_missing(&m);
            }
            if new_folder {
                h.inner.repo_kick.notify_one();
            }
            let status_differs = pulse_agent.as_ref().is_some_and(|(_, _, s)| *s);
            if let Some((id, linked, _)) = pulse_agent {
                if !linked {
                    h.add_pulse(&id, PulseKind::Event, 1);
                }
            }
            h.mark_dirty();
            // Status comes from per-pane `pane.agent_status_changed` events (prompt and
            // exact) and snapshots; a differing `pane_updated` status is confirmed by one.
            return resnap || status_differs;
        }
        E::AgentStatusChanged { pane_id, agent_status, .. } => {
            let id = {
                let mut m = h.lock();
                match m.mirror.agents.iter_mut().find(|a| a.pane_id == pane_id) {
                    Some(a) => {
                        a.agent_status = agent_status;
                        Some(build::agent_id(a))
                    }
                    None => None,
                }
            };
            match id {
                Some(id) => {
                    h.add_pulse(&id, PulseKind::State, 1);
                    h.mark_dirty();
                    return true;
                }
                None => return true,
            }
        }
        E::PaneFocused { .. } | E::WorkspaceFocused { .. } | E::TabFocused { .. } => return true,
        E::PaneExited { pane_id, .. } => {
            // Its process died (not a close): an agent gone with it ended (`crate::restart`).
            crate::restart::pane_exited(&h.inner.session, &pane_id);
            return true;
        }
        E::Other { .. } => {}
        _ => return true,
    }
    false
}

/// Fetches `pane.process_info`: foreground pids for omp panes that lack them (pid cross-check),
/// and the shell / foreground process of panes new to `pane_procs` (see `procs`).
async fn fetch_pids(ctx: &Arc<Ctx>) {
    let want: Vec<(String, bool)> = {
        let m = ctx.state.lock();
        let mut want: Vec<(String, bool)> = m
            .mirror
            .agents
            .iter()
            .filter(|a| build::is_omp(a))
            .filter(|a| m.pane_pids.get(&a.pane_id).is_none_or(|(_, at)| at.elapsed() > Duration::from_secs(30)))
            .map(|a| (a.pane_id.clone(), true))
            .collect();
        for pane in m.pane_procs.wanted(&m.mirror.panes) {
            if !want.iter().any(|(p, _)| *p == pane) {
                want.push((pane, false));
            }
        }
        want
    };
    for (pane, omp) in want {
        let info = ctx.herdr.pane_process_info(&pane).await.ok();
        let mut m = ctx.state.lock();
        if let Some(terminal) = m.mirror.panes.iter().find(|p| p.pane_id == pane).map(|p| p.terminal_id.clone()) {
            m.pane_procs.record(&pane, &terminal, info.as_ref());
        }
        if let (Some(info), true) = (&info, omp) {
            let pids: Vec<u32> = info.foreground_processes.iter().map(|p| p.pid).chain(info.shell_pid).collect();
            m.pane_pids.insert(pane, (pids, Instant::now()));
        }
    }
}

async fn flusher(ctx: Arc<Ctx>) {
    let h = ctx.state.clone();
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let rebuild = tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            // A short settle lets near-simultaneous inputs (herdr status + collab frame) land together.
            _ = h.inner.dirty.notified() => {
                tokio::time::sleep(Duration::from_millis(25)).await;
                true
            }
            // Time-based state (quiet detection, liveness ages) only moves while an agent works;
            // the herdr heal rebuilds every 15 s anyway.
            _ = tick.tick() => h.lock().tracks.values().any(|t| t.state == HerdrState::Working),
        };
        if rebuild {
            h.rebuild();
            // Pull request sets go with their agents to the cards they have now (§3.40).
            crate::ops::pulls::follow(&ctx);
            tokio::time::sleep(FLUSH_MIN).await;
        }
    }
}

async fn pulse_ticker(ctx: Arc<Ctx>) {
    let h = ctx.state.clone();
    let mut tick = tokio::time::interval(PULSE_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            _ = tick.tick() => {}
        }
        let mut m = h.lock();
        if m.pulses.is_empty() {
            continue;
        }
        let pulses: Vec<Pulse> = std::mem::take(&mut m.pulses)
            .into_iter()
            .map(|((agent_id, kind), n)| Pulse { agent_id, kind, n })
            .collect();
        if let Some(line) = line_of(&ServerMsg::Pulse { at: now_ms(), pulses }) {
            m.sinks.retain(|c| !c.is_closed());
            for c in &m.sinks {
                c.send_line(line.clone(), true);
            }
        }
    }
}

async fn omp_consumer(ctx: Arc<Ctx>, mut rx: broadcast::Receiver<OmpUpdate>) {
    let h = ctx.state.clone();
    loop {
        let upd = tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            r = rx.recv() => r,
        };
        match upd {
            Ok(OmpUpdate::Changed { .. }) | Ok(OmpUpdate::Registry) => h.mark_dirty(),
            Ok(OmpUpdate::Pulses { session_id, pulses }) => {
                let agents: Vec<String> =
                    h.lock().omp_of.iter().filter(|(_, s)| **s == session_id).map(|(a, _)| a.clone()).collect();
                for a in agents {
                    for (kind, n) in &pulses {
                        h.add_pulse(&a, *kind, *n);
                    }
                }
            }
            Ok(OmpUpdate::Signals { session_id, signals }) => {
                h.on_signals(&session_id, &signals);
                h.mark_dirty();
            }
            Err(broadcast::error::RecvError::Lagged(n)) => {
                debug!("omp updates lagged by {n}");
                h.mark_dirty();
            }
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

async fn bridge_consumer(ctx: Arc<Ctx>, mut rx: broadcast::Receiver<BridgeEvent>) {
    let h = ctx.state.clone();
    // btw: deltas stream first, then `done` carries the full reply; clients append, so
    // only the not-yet-sent suffix goes out. Keyed per conversation turn.
    let mut btw_sent: HashMap<(String, u32), String> = HashMap::new();
    loop {
        let ev = tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            r = rx.recv() => r,
        };
        let ev = match ev {
            Ok(ev) => ev,
            Err(broadcast::error::RecvError::Lagged(_)) => {
                h.mark_dirty();
                continue;
            }
            Err(broadcast::error::RecvError::Closed) => return,
        };
        let mapped = |sid: &str| h.lock().omp_of.values().any(|s| s == sid);
        // The TeleFlock Browser's attachments and requests (§3.33).
        ctx.browser.on_bridge_event(&ev);
        match &ev {
            BridgeEvent::PlanReviewRequested { session_id, review } if mapped(session_id) => {
                if let Some(s) = ctx.omp.session(session_id) {
                    s.send_extra(tf_proto::session::SessionEvent::Ui { request: Some(build::plan_review_ui(review)) });
                }
            }
            BridgeEvent::PlanReviewResolved { session_id, .. } if mapped(session_id) => {
                if let Some(s) = ctx.omp.session(session_id) {
                    let ui = s.ui();
                    s.send_extra(tf_proto::session::SessionEvent::Ui { request: ui });
                }
            }
            BridgeEvent::BtwDelta { session_id, btw_id, turn, question, text, done, error } if mapped(session_id) => {
                let key = (btw_id.clone(), *turn);
                let sent = btw_sent.entry(key.clone()).or_default();
                let mut delta = if *done {
                    text.strip_prefix(sent.as_str()).map(str::to_string).unwrap_or_default()
                } else {
                    text.clone()
                };
                if !*done {
                    sent.push_str(text);
                } else {
                    btw_sent.remove(&key);
                }
                if let (Some(e), true) = (error, *done) {
                    delta.push_str(&format!("\n\n⚠ {e}"));
                }
                if let Some(s) = ctx.omp.session(session_id) {
                    s.send_extra(tf_proto::session::SessionEvent::Btw {
                        btw_id: btw_id.clone(),
                        turn: *turn,
                        question: question.clone(),
                        text: delta,
                        done: *done,
                    });
                }
            }
            BridgeEvent::State { session_id, .. } | BridgeEvent::QueueUpdate { session_id, .. } if mapped(session_id) => {
                crate::ops::agent::push_meta_overlay(&ctx, session_id);
            }
            BridgeEvent::Connected { .. } | BridgeEvent::Disconnected { .. } | BridgeEvent::SessionSwitch { .. } => {
                for sid in h.lock().omp_of.values().cloned().collect::<Vec<_>>() {
                    crate::ops::agent::push_meta_overlay(&ctx, &sid);
                }
                ctx.omp.repoll();
                crate::mesh::on_bridge_change(&ctx);
            }
            // Where a session's omp stands in omp's agent mesh, and the other instances (§3.34).
            BridgeEvent::Mesh { .. } => {
                crate::mesh::on_bridge_change(&ctx);
                continue;
            }
            // The session's agent chat log (any context may fold a leg in: it merges by its id).
            BridgeEvent::Irc { session_id, leg } => {
                crate::agent_chat::on_leg(&ctx, session_id, leg.clone());
                continue;
            }
            // A secret the agent asked for was stored (§3.38): the session's count.
            BridgeEvent::SecretStored { session_id, .. } => {
                crate::ops::secrets::refresh_count(&ctx, session_id);
                continue;
            }
            _ => {}
        }
        h.mark_dirty();
    }
}

/// Folders the board shows repo facts for: agent cwds and workspace folders, except the chats
/// folder and what is in it (chats are never repositories, §3.31: no git runs there).
fn wanted_cwds(m: &Inner) -> HashSet<String> {
    let mut cwds: HashSet<String> = HashSet::new();
    for a in &m.mirror.agents {
        if let Some(c) = a.foreground_cwd.clone().or_else(|| a.cwd.clone()) {
            cwds.insert(c);
        }
    }
    for w in &m.mirror.workspaces {
        let tabs: Vec<&TabInfo> = m.mirror.tabs.iter().filter(|t| t.workspace_id == w.workspace_id).collect();
        cwds.insert(build::workspace_cwd(w, &tabs, &m.mirror.panes));
    }
    cwds.remove("");
    if let Some(chats) = &m.chats {
        cwds.retain(|c| !chats.holds(Path::new(c)));
    }
    cwds
}

/// A folder on the board has no repo facts yet.
fn repos_missing(m: &Inner) -> bool {
    wanted_cwds(m).iter().any(|c| !m.repos.contains_key(c))
}

/// Marks the repo facts of `cwd`, and of the folders in its worktree, due.
fn mark_repos_stale(m: &mut Inner, cwd: &str) {
    let top = m.repos.get(cwd).and_then(|e| e.top.clone());
    for (c, e) in m.repos.iter_mut() {
        if c == cwd || (top.is_some() && e.top == top) {
            e.at = None;
        }
    }
}

/// Refreshes the repo facts that are due: folders without facts, facts marked due (turn end,
/// connect, git operations) and, while clients are connected, facts older than [`REPO_TTL`].
/// One `git rev-parse` per folder, one `git status` per worktree.
async fn fetch_repos(h: &StateHandle) {
    let want: Vec<String> = {
        let m = h.lock();
        let periodic = m.sinks.iter().any(|c| !c.is_closed());
        let due = |e: &RepoEntry| e.at.is_none_or(|at| periodic && at.elapsed() >= REPO_TTL);
        wanted_cwds(&m).into_iter().filter(|c| m.repos.get(c).is_none_or(due)).collect()
    };
    if want.is_empty() {
        return;
    }
    let mut worktrees: Vec<(crate::ops::git::RepoTop, Vec<String>)> = Vec::new();
    let mut plain: Vec<String> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for cwd in want {
        match crate::ops::git::repo_top(Path::new(&cwd)).await {
            Ok(Some(t)) => match worktrees.iter_mut().find(|(w, _)| w.top == t.top) {
                Some((_, cwds)) => cwds.push(cwd),
                None => worktrees.push((t, vec![cwd])),
            },
            Ok(None) => plain.push(cwd),
            Err(e) => {
                debug!(session = %h.inner.session, cwd, "repo facts: {e}");
                failed.push(cwd);
            }
        }
    }
    let mut facts = Vec::with_capacity(worktrees.len());
    for (t, _) in &worktrees {
        facts.push(crate::ops::git::repo_info_at(t).await);
    }
    let mut m = h.lock();
    let now = Instant::now();
    let mut changed = false;
    for cwd in plain {
        changed |= m.repos.get(&cwd).is_none_or(|e| e.info.is_some());
        m.repos.insert(cwd, RepoEntry { info: None, top: None, at: Some(now) });
    }
    // git could not tell (timeout, spawn failure): keep what is known, retry next round.
    for cwd in failed {
        m.repos.entry(cwd).or_insert(RepoEntry { info: None, top: None, at: Some(now) });
    }
    for ((t, cwds), info) in worktrees.into_iter().zip(facts) {
        // Other folders of this worktree take the fresh facts too.
        for e in m.repos.values_mut().filter(|e| e.top.as_ref() == Some(&t.top)) {
            changed |= e.info.as_ref() != Some(&info);
            e.info = Some(info.clone());
            e.at = Some(now);
        }
        for cwd in cwds {
            changed |= m.repos.get(&cwd).is_none_or(|e| e.info.as_ref() != Some(&info));
            m.repos.insert(cwd, RepoEntry { info: Some(info.clone()), top: Some(t.top.clone()), at: Some(now) });
        }
    }
    let wanted = wanted_cwds(&m);
    m.repos.retain(|c, _| wanted.contains(c));
    drop(m);
    if changed {
        h.mark_dirty();
    }
}

async fn repo_loop(ctx: Arc<Ctx>) {
    let h = ctx.state.clone();
    let mut tick = tokio::time::interval(REPO_TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            _ = h.inner.repo_kick.notified() => {}
            _ = tick.tick() => {}
        }
        fetch_repos(&h).await;
    }
}

async fn host_loop(ctx: Arc<Ctx>) {
    let h = ctx.state.clone();
    // `start` probed just before this loop started.
    let mut last_info = Instant::now();
    // The host and each agent's share of it, measured between this board's health ticks.
    let samplers = Arc::new(Mutex::new((crate::ops::health::Sampler::default(), loads::Sampler::default())));
    loop {
        let connected = tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            _ = h.inner.connected.notified() => true,
            _ = tokio::time::sleep(HEALTH_EVERY) => false,
        };
        if !h.has_clients() {
            continue;
        }
        // Pull requests merged or closed elsewhere, every few minutes (§3.40).
        crate::ops::pulls::look_now_and_then(&ctx);
        let roots = h.load_roots();
        let look = samplers.lock().unwrap_or_else(|p| p.into_inner()).0.look_due();
        let work = look.then(|| h.work_folders());
        let samplers = samplers.clone();
        let health = tokio::task::spawn_blocking(move || {
            let mut samplers = samplers.lock().unwrap_or_else(|p| p.into_inner());
            let (host, agents) = &mut *samplers;
            if let Some(work) = work {
                host.look(&work);
            }
            if connected {
                // A fresh baseline: the next tick measures its own interval, not the time since the
                // last client left.
                host.restart();
                agents.sample(&roots);
                return None;
            }
            Some(HostHealth { agents: agents.sample(&roots), ..host.sample() })
        })
        .await;
        if let Ok(Some(health)) = health {
            h.set_health(health);
        }
        // A connect re-probes (the app may have just uploaded a new extension), unless the
        // context was created for it a moment ago.
        let every = if connected { INFO_CONNECT_FRESH } else { INFO_EVERY };
        if last_info.elapsed() >= every {
            last_info = Instant::now();
            let info = crate::ops::host::probe_info(&ctx).await;
            h.set_info(info);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Replays the lab capture (herdr 0.9.0, fake omp = hook `blocked` + a title spinner):
    /// the per-pane `pane.agent_status_changed` arrives at once while global
    /// `pane_updated` events trickle in seconds late, still carrying the status from when
    /// they were emitted. Every flush happens between event and re-snapshot (worst case).
    #[cfg(unix)]
    #[tokio::test]
    async fn stale_pane_updates_keep_a_blocked_agent_in_needs() {
        use tf_herdr::{AgentStatus as S, HerdrEvent as E, Snapshot};

        fn pane(status: S, rev: u64) -> PaneInfo {
            PaneInfo {
                pane_id: "w4:p1".into(),
                terminal_id: "term_lab".into(),
                workspace_id: "w4".into(),
                tab_id: "w4:t1".into(),
                agent: Some("omp".into()),
                agent_status: status,
                revision: rev,
                terminal_title_stripped: Some(format!("π ⠋ lab PERM: fake task {rev}")),
                ..Default::default()
            }
        }
        fn snap(status: S, rev: u64) -> Snapshot {
            let p = pane(status, rev);
            let a = AgentInfo {
                pane_id: p.pane_id.clone(),
                terminal_id: p.terminal_id.clone(),
                workspace_id: p.workspace_id.clone(),
                tab_id: p.tab_id.clone(),
                agent: p.agent.clone(),
                agent_status: status,
                revision: rev,
                ..Default::default()
            };
            Snapshot { panes: vec![p], agents: vec![a], ..Default::default() }
        }
        fn status_event(status: S) -> E {
            E::AgentStatusChanged { pane_id: "w4:p1".into(), workspace_id: "w4".into(), agent: Some("omp".into()), agent_status: status }
        }
        fn column(h: &StateHandle) -> Column {
            h.agent("term_lab").expect("agent on the board").column
        }
        /// hostd's loop: apply the event, flush, then re-snapshot herdr's truth if asked
        /// (`None`: the debounced snapshot lands after the next event).
        fn step(h: &StateHandle, ev: E, truth: Option<(S, u64)>) -> (bool, [Column; 2]) {
            let resnap = handle_herdr_event(h, ev);
            h.rebuild();
            let flushed = column(h);
            if let Some((status, rev)) = truth.filter(|_| resnap) {
                apply_snapshot(h, snap(status, rev));
            }
            h.rebuild();
            (resnap, [flushed, column(h)])
        }

        let dir = tempfile::tempdir().unwrap();
        let persist = Persist::load(dir.path().join("state.json"));
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let bridge = BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
        let omp = OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
        let h = StateHandle::new("lab", persist, omp, bridge);

        // Working with a spinner; the first updates are still current.
        apply_snapshot(&h, snap(S::Working, 3));
        h.rebuild();
        for rev in 4..=5 {
            assert_eq!(step(&h, E::PaneUpdated(pane(S::Working, rev)), Some((S::Working, rev))).1, [Column::Running; 2]);
        }

        // `ask` starts at rev 16: the per-pane event is prompt …
        let (resnap, cols) = step(&h, status_event(S::Blocked), None);
        assert!(resnap);
        assert_eq!(cols, [Column::Needs; 2]);
        // … while `working` updates emitted before it (rev 6..=15) and later `blocked` ones
        // keep trickling in; the spinner moves on 2.5 frames per delivered event. The first
        // lands before the re-snapshot and looks newer than anything seen so far.
        let (resnap, cols) = step(&h, E::PaneUpdated(pane(S::Working, 6)), Some((S::Blocked, 16)));
        assert!(resnap, "a differing status asks for a snapshot");
        assert_eq!(cols, [Column::Needs; 2]);
        let mut truth_rev = 16;
        for rev in 7..=40 {
            truth_rev += 2;
            let emitted = if rev < 16 { S::Working } else { S::Blocked };
            assert_eq!(step(&h, E::PaneUpdated(pane(emitted, rev)), Some((S::Blocked, truth_rev))).1, [Column::Needs; 2], "rev {rev}");
        }

        // Answered at rev 120: Needs clears on the per-pane event; stale `blocked` updates,
        // even one newer than the last snapshot, don't bring it back.
        assert_eq!(step(&h, status_event(S::Working), None).1, [Column::Running; 2]);
        assert_eq!(step(&h, E::PaneUpdated(pane(S::Blocked, 41)), Some((S::Working, 120))).1, [Column::Running; 2]);
        truth_rev = 120;
        for rev in 42..=119 {
            truth_rev += 2;
            assert_eq!(step(&h, E::PaneUpdated(pane(S::Blocked, rev)), Some((S::Working, truth_rev))).1, [Column::Running; 2], "rev {rev}");
        }

        let asked = h.activity_page(None, 500, Some("term_lab")).0.iter().filter(|e| e.kind == ActivityKind::Asked).count();
        assert_eq!(asked, 1, "one Needs notification for the whole question");
    }

    #[test]
    fn diff_emits_replace_and_delete() {
        #[derive(Clone, PartialEq, Debug)]
        struct E {
            id: String,
            v: u32,
        }
        let old = vec![E { id: "a".into(), v: 1 }, E { id: "b".into(), v: 1 }];
        let new = vec![E { id: "a".into(), v: 2 }, E { id: "c".into(), v: 1 }];
        let mut ops = Vec::new();
        diff_entities(&old, &new, |e| &e.id, &mut ops, |id, value| StatePatch::Agent {
            id,
            value: value.map(|_| panic_free_agent()),
        });
        let ids: Vec<(String, bool)> = ops
            .iter()
            .map(|o| match o {
                StatePatch::Agent { id, value } => (id.clone(), value.is_some()),
                _ => unreachable!(),
            })
            .collect();
        assert_eq!(ids, vec![("a".into(), true), ("c".into(), true), ("b".into(), false)]);
    }

    fn panic_free_agent() -> Agent {
        let a = AgentInfo { pane_id: "w1:p1".into(), terminal_id: "t".into(), ..Default::default() };
        build::build_agent(&build::AgentInputs {
            herdr: &a,
            omp: None,
            link: crate::omp::LinkStatus::new(LinkState::NotShared, None, None, None),
            link_since: None,
            omp_session_id: None,
            omp_pid: None,
            bridge: None,
            archived: false,
            turns: 0,
            first_seen: None,
            state_since: 0,
            needs_since: 0,
            pane_activity: None,
            repo: None,
            turn_started_at: None,
            last_turn_ended_at: None,
            blocked_grace: false,
            browser_lent: None,
            cfg_wait: None,
        })
    }

    /// Chats (§3.31) on the board: a live agent and a parked card in a chat folder are chats with
    /// no repo or branch, also when the folder sits in a repository (a home folder that is one);
    /// the workspace there has none either; no git runs for chat folders; other agents and
    /// workspaces keep their facts; `HostInfo.chats` names the folder.
    #[cfg(unix)]
    #[tokio::test]
    async fn chats_are_marked_and_get_no_repo_facts() {
        use tf_herdr::{AgentStatus, Snapshot, WorkspaceWorktree};

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let root = crate::chats::ChatRoot::new(&home.join(".teleflock/chats"));
        let chat = root.path().join("trip-abc123").display().to_string();
        let app = home.join("src/app").display().to_string();
        let persist = Persist::load(dir.path().join("state.json"));
        let record = |id: &str, cwd: String| persist::ParkedRecord {
            agent_id: id.into(),
            name: id.into(),
            kind: "omp".into(),
            cwd: Some(cwd),
            repo: Some("dotfiles".into()),
            branch: Some("main".into()),
            session_file: format!("/s/{id}.jsonl"),
            ..Default::default()
        };
        persist.session("lab", |s| {
            s.parked.insert("parked_chat".into(), record("parked_chat", format!("{chat}/notes")));
            s.parked.insert("parked_app".into(), record("parked_app", app.clone()));
        });
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let bridge = BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
        let omp = OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
        let h = StateHandle::new("lab", persist, omp, bridge);
        h.set_chats(root.clone());

        let pane = |ws: &str, cwd: &str| PaneInfo {
            pane_id: format!("{ws}:p1"),
            terminal_id: format!("term_{ws}"),
            workspace_id: ws.into(),
            tab_id: format!("{ws}:t1"),
            cwd: Some(cwd.into()),
            ..Default::default()
        };
        let agent = |p: &PaneInfo| AgentInfo {
            pane_id: p.pane_id.clone(),
            terminal_id: p.terminal_id.clone(),
            workspace_id: p.workspace_id.clone(),
            tab_id: p.tab_id.clone(),
            agent: Some("omp".into()),
            agent_status: AgentStatus::Idle,
            cwd: p.cwd.clone(),
            ..Default::default()
        };
        // herdr names the home repository's checkout as the chats workspace's folder.
        let checkout = WorkspaceWorktree { checkout_path: home.display().to_string(), repo_root: home.display().to_string(), ..Default::default() };
        let workspaces = vec![
            WorkspaceInfo { workspace_id: "w1".into(), number: 1, label: "Chats".into(), worktree: Some(checkout), ..Default::default() },
            WorkspaceInfo { workspace_id: "w2".into(), number: 2, label: "app".into(), ..Default::default() },
        ];
        let tabs = ["w1", "w2"].map(|ws| TabInfo { tab_id: format!("{ws}:t1"), workspace_id: ws.into(), number: 1, ..Default::default() }).to_vec();
        let panes = vec![pane("w1", &chat), pane("w2", &app)];
        let agents = panes.iter().map(agent).collect();
        apply_snapshot(&h, Snapshot { workspaces, tabs, panes, agents, ..Default::default() });
        {
            let mut m = h.lock();
            let wanted = wanted_cwds(&m);
            assert!(wanted.contains(&app) && !wanted.contains(&chat), "no git for chat folders: {wanted:?}");
            // What git would say: the home folder is a repository, and so is the app.
            let repo = |name: &str| RepoInfo {
                root: home.display().to_string(),
                name: name.into(),
                branch: Some("main".into()),
                head: None,
                dirty: None,
                ahead: None,
                behind: None,
                remote_url: None,
                worktree_created_at: None,
                forge: None,
            };
            for (cwd, name) in [(home.display().to_string(), "dotfiles"), (chat.clone(), "dotfiles"), (app.clone(), "app")] {
                m.repos.insert(cwd, RepoEntry { info: Some(repo(name)), top: None, at: Some(Instant::now()) });
            }
        }
        h.rebuild();

        let facts = |id: &str| h.agent(id).map(|a| (a.chat, a.repo, a.branch));
        assert_eq!(facts("term_w1"), Some((true, None, None)), "a live chat");
        assert_eq!(facts("parked_chat"), Some((true, None, None)), "a parked chat: its record's folder");
        assert_eq!(facts("term_w2"), Some((false, Some("app".into()), Some("main".into()))));
        assert_eq!(facts("parked_app"), Some((false, Some("dotfiles".into()), Some("main".into()))), "other cards keep their record's facts");
        let snap = h.snapshot();
        let ws = |id: &str| snap.workspaces.iter().find(|w| w.id == id).map(|w| (w.repo.as_ref().map(|r| r.name.clone()), w.worktree.is_some()));
        assert_eq!(ws("w1"), Some((None, false)));
        assert_eq!(ws("w2"), Some((Some("app".into()), false)));
        assert_eq!(snap.info.chats.as_deref(), root.path().to_str());
    }

    /// A bridge with `refusals` (≥ 2.3.0) reports the refusal omp settled on (`turn_error`), and
    /// `crate::refusal` posts the one Activity entry and notification for it. The transcript's
    /// refusal signal, which also fires at the intermediate `agent_end`s while omp walks its own
    /// fallback chain, posts none for such sessions; older bridges keep today's entry and
    /// notification, and every other failure is posted as before.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_refusal_signal_posts_nothing_where_the_bridge_reports_the_settled_refusal() {
        use crate::bridge::fake::FakeExt;
        use tf_proto::host::ServerMsg;
        use tf_proto::{ClientInfo, Refusal};

        let dir = tempfile::tempdir().unwrap();
        let persist = Persist::load(dir.path().join("state.json"));
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let bridge = BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
        let omp = OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
        let h = StateHandle::new("lab", persist, omp, bridge.clone());
        let app = ClientHandle::new("c1".into(), ClientInfo { app: "teleflock-desktop".into(), version: "0.9.0".into(), platform: "linux".into(), device: "Desk".into(), features: None });
        h.attach_client(&app);

        // Two omp sessions on the board: one on bridge 2.3.0 with `refusals`, one on 2.2.0 without.
        let mut new = FakeExt::connect(&bridge).await;
        new.hello_caps(1, "s-new", "2.3.0", Some(serde_json::json!({ "live": 1, "refusals": true }))).await;
        let mut old = FakeExt::connect(&bridge).await;
        old.hello_caps(2, "s-old", "2.2.0", Some(serde_json::json!({ "live": 1 }))).await;
        {
            let mut m = h.lock();
            m.omp_of.insert("a-new".into(), "s-new".into());
            m.omp_of.insert("a-old".into(), "s-old".into());
        }

        let refused = Signal::TurnEnded {
            aborted: false,
            error: Some("Refusal (cyber): Exploit development.".into()),
            refusal: Some(Refusal { kind: "refusal".into(), category: Some("cyber".into()), explanation: Some("Exploit development.".into()) }),
        };
        let failed = Signal::TurnEnded { aborted: false, error: Some("529 overloaded".into()), refusal: None };
        h.on_signals("s-new", &[refused.clone(), failed.clone()]);
        h.on_signals("s-old", &[refused, failed]);

        let titles = |agent: &str| h.activity_page(None, 10, Some(agent)).0.into_iter().rev().map(|e| e.title).collect::<Vec<_>>();
        assert_eq!(titles("a-new"), ["Turn failed"], "the refusal is the bridge's to report");
        assert_eq!(titles("a-old"), ["Refused · cyber", "Turn failed"], "an older bridge reports no settled refusal: the signal stays the source");
        let mut lines = Vec::new();
        app.take_batch(&mut lines);
        let mut posted: Vec<(String, String)> = lines
            .iter()
            .filter_map(|l| if let ServerMsg::Notify { notification, .. } = serde_json::from_str(l).unwrap() { Some((notification.agent_id, notification.title)) } else { None })
            .collect();
        posted.sort();
        assert_eq!(
            posted,
            [("a-new".into(), "a-new hit an error".into()), ("a-old".into(), "a-old hit an error".into()), ("a-old".into(), "a-old: Refused · cyber".into())],
            "one notification per failure, none for the refusal on the new bridge"
        );
    }

    /// An agent that works without a sign of life for minutes raises nothing: it mostly waits for a
    /// command, a job or a subagent, and nobody has to do anything about it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_silent_working_agent_raises_nothing() {
        use tf_proto::ClientInfo;

        let dir = tempfile::tempdir().unwrap();
        let persist = Persist::load(dir.path().join("state.json"));
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let bridge = BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
        let omp = OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
        let h = StateHandle::new("lab", persist, omp, bridge);
        let app = ClientHandle::new("c1".into(), ClientInfo { app: "teleflock-desktop".into(), version: "0.10.1".into(), platform: "linux".into(), device: "Desk".into(), features: None });
        h.attach_client(&app);
        let agent = AgentInfo { pane_id: "w1:p1".into(), terminal_id: "ana".into(), agent: Some("omp".into()), agent_status: tf_herdr::AgentStatus::Working, ..Default::default() };
        h.rebuild_with(Some(tf_herdr::Snapshot { agents: vec![agent], ..Default::default() }));
        h.lock().mirror.activity.insert("w1:p1".into(), now_ms() - 10 * 60_000);
        h.rebuild();
        assert!(h.agent("ana").unwrap().live.last_event_at.is_some_and(|t| now_ms() - t >= 10 * 60_000), "the board knows how long");
        let mut lines = Vec::new();
        app.take_batch(&mut lines);
        assert!(!lines.iter().any(|l| l.contains("\"notify\"")), "{lines:?}");
    }

    /// A live `present` call of an agent (or of one of its subagents: the same signal, from the
    /// artifacts dir) notifies the agent's apps with the action that opens the document; the next
    /// version soon after updates that notification instead of adding one.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_live_presentation_notifies_with_the_action_that_opens_it() {
        use tf_proto::host::ServerMsg;
        use tf_proto::{ClientInfo, NotifyKind, PresentKind, PresentedArtifact};

        let dir = tempfile::tempdir().unwrap();
        let persist = Persist::load(dir.path().join("state.json"));
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let bridge = BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
        let omp = OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
        let h = StateHandle::new("lab", persist, omp, bridge);
        let http: crate::notify::push::Http = Arc::new(|_| Box::pin(async { Err("no channels".to_string()) }));
        let file = crate::notify::store::NotifyFile::default();
        h.route_notifications(crate::notify::Notifier::with(dir.path().join("notify.json"), file, http, "forge".into(), tokio_util::sync::CancellationToken::new()));
        let info = ClientInfo { app: "teleflock-desktop".into(), version: "0.9.1".into(), platform: "linux".into(), device: "Desk".into(), features: None };
        let app = ClientHandle::with_features("c1".into(), info, crate::clients::Features { presence: true, notify_kinds: true, ..Default::default() });
        h.attach_client(&app);
        h.lock().omp_of.insert("a1".into(), "s1".into());

        let doc = |version: u32| PresentedArtifact {
            title: "Q3 report".into(),
            kind: PresentKind::Html,
            name: format!("presented/q3-report-v{version}.html"),
            url: format!("local://presented/q3-report-v{version}.html"),
            slug: "q3-report".into(),
            version,
            size: 4812,
            language: None,
            source: Some("reports/q3.html".into()),
            assets: 1,
            presenter: None,
            by: None,
        };
        h.on_signals("s1", &[Signal::Presented { artifact: doc(1) }]);
        h.on_signals("s1", &[Signal::Presented { artifact: doc(2) }]);
        h.on_signals("s-other", &[Signal::Presented { artifact: doc(3) }]);
        let mut lines = Vec::new();
        app.take_batch(&mut lines);
        let notes: Vec<_> = lines
            .iter()
            .filter_map(|l| if let ServerMsg::Notify { notification, alert, .. } = serde_json::from_str(l).unwrap() { Some((notification, alert)) } else { None })
            .collect();
        assert_eq!(notes.len(), 2, "{notes:?}");
        let (first, second) = (&notes[0].0, &notes[1].0);
        assert_eq!((first.kind, first.agent_id.as_str(), first.title.as_str(), first.body.as_str()), (NotifyKind::Presented, "a1", "a1 presented Q3 report", "HTML page"));
        assert_eq!((first.presented(), first.actions[0].label.as_str(), notes[0].1), (Some("presented/q3-report-v1.html"), "View", Some(true)));
        assert_eq!(second.id, first.id, "the next version updates it");
        assert_eq!((second.body.as_str(), second.presented(), notes[1].1), ("HTML page · version 2", Some("presented/q3-report-v2.html"), Some(false)));
    }
}
