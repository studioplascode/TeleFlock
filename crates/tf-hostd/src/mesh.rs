//! omp's agent mesh as tf-hostd sees it (architecture §3.34, hosts ≥ 0.9.8).
//!
//! omp ≥ 19.3 lets the top-level omp instances of one host message each other's agents through
//! its daemon's `agents` room (`task.crossInstance`): an agent writes `agent://<pid>` (that
//! instance's main agent) or `agent://<pid>/<id>` (one of its subagents), and the recipient's bus
//! delivers it as a message from `<pid>` or `<pid>/<id>`. A session's agent chat log
//! (`crate::agent_chat`) keeps omp's addresses; this module says who they are and holds the
//! host-wide view:
//! - **Who is who** ([`Dir`]). A pid is an omp process. Bridged ones say theirs in `hello`
//!   (`BridgeHandle::by_pid`), collab ones are known to `crate::omp`, and the rest are in the
//!   rosters bridges ≥ 2.9.0 report (`mesh` event, [`MeshReport`]: title, session, cwd and status
//!   per pid). A pid seen once stays known after its process ended ([`KNOWN`]), so older messages
//!   still name their agents; a session id names the TeleFlock agent that runs it.
//! - **Receipts across instances** ([`sync_receipts`]). The sender's log has omp's outcome (the
//!   recipient's bus answers through the room), but only the recipient's transcript tells when a
//!   message queued for a busy recipient reached it: the recipient's log says `received`, and the
//!   sender's log takes that over.
//! - **The view** (`host.agentMesh`, [`view`]). Every message between instances once, joined from
//!   its two ends (the sender's log and the recipient's), and every instance with its place in the
//!   mesh; `HostInfo.agentMesh` names the view's revision ([`run`]).

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tf_proto::{AgentMeshInfo, AgentMeshView, ApiError, IrcReceipt, MeshEnd, MeshInstance, MeshMessage, MeshPeer, MeshState, Millis};
use tokio::sync::watch;

use crate::agent_chat::{self, Half, MAIN_AGENT};
use crate::ops::Ctx;
use crate::util::now_ms;

/// Pids remembered after their process ended.
const MAX_KNOWN: usize = 512;
/// Messages the view holds (the newest).
const MAX_VIEW: usize = 1_000;
/// The two ends of one message are stamped this far apart at most (the room forwards at once).
const SLACK: Millis = 5_000;
/// Changes in a burst are published once, this long after the first.
const SETTLE: Duration = Duration::from_millis(300);

// ───────────────────────────── addresses ─────────────────────────────

/// omp's mesh address of an agent of another instance: `<pid>` (its main agent) or `<pid>/<id>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Address {
    pub pid: u32,
    /// The subagent; `None`: the main agent.
    pub agent: Option<String>,
}

impl Address {
    /// The agent in its instance: the subagent, else the main agent.
    pub(crate) fn agent_id(&self) -> &str {
        self.agent.as_deref().unwrap_or(MAIN_AGENT)
    }
}

/// `<pid>` / `<pid>/<id>` as omp parses it (`parsePeerAddress`); `None` for a local agent id.
pub(crate) fn parse_address(s: &str) -> Option<Address> {
    let (pid, agent) = match s.split_once('/') {
        Some((pid, agent)) => (pid, Some(agent)),
        None => (s, None),
    };
    if pid.is_empty() || pid.len() > 10 || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if let Some(a) = agent
        && (a.is_empty() || !a.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')))
    {
        return None;
    }
    let pid: u32 = pid.parse().ok().filter(|p| *p > 0)?;
    Some(Address { pid, agent: agent.map(str::to_owned) })
}

pub(crate) fn is_address(s: &str) -> bool {
    parse_address(s).is_some()
}

// ───────────────────────────── the bridge's report ─────────────────────────────

/// The bridge's `mesh` event (bridge ≥ 2.9.0, `caps.mesh`): where its omp stands in the mesh and
/// the other instances in the room.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MeshReport {
    /// `joined`, `off`, `unavailable`, `unsupported`, `unknown`.
    pub state: String,
    pub note: Option<String>,
    pub peers: Vec<RosterPeer>,
}

impl MeshReport {
    pub(crate) fn mesh_state(&self) -> MeshState {
        match self.state.as_str() {
            "joined" => MeshState::Joined,
            "off" => MeshState::Off,
            "unavailable" => MeshState::Unavailable,
            "unsupported" => MeshState::Unsupported,
            _ => MeshState::Unknown,
        }
    }

    /// Whether `other` says the same as this report apart from what the view never shows and omp
    /// restates all the time: each instance's status, last activity and subagents.
    pub(crate) fn same_shown(&self, other: &MeshReport) -> bool {
        let same = |a: &RosterPeer, b: &RosterPeer| {
            a.pid == b.pid && a.title == b.title && a.session_id == b.session_id && a.session_file == b.session_file && a.cwd == b.cwd && a.project == b.project
        };
        self.state == other.state && self.note == other.note && self.peers.len() == other.peers.len() && self.peers.iter().zip(&other.peers).all(|(a, b)| same(a, b))
    }
}

/// One instance of omp's roster (`agent://peers?json`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RosterPeer {
    pub pid: u32,
    pub title: Option<String>,
    pub session_id: Option<String>,
    pub session_file: Option<String>,
    pub cwd: Option<String>,
    pub project: Option<String>,
    pub status: Option<String>,
    pub last_activity: Option<Millis>,
    pub subagents: Vec<RosterSubagent>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RosterSubagent {
    pub id: String,
    pub status: Option<String>,
    pub session_file: Option<String>,
}

// ───────────────────────────── who is who ─────────────────────────────

/// What is known of one omp process.
#[derive(Debug, Clone, Default, PartialEq)]
struct Known {
    session_id: Option<String>,
    title: Option<String>,
    cwd: Option<String>,
    status: Option<String>,
    last_activity: Option<Millis>,
    /// When it was last seen running.
    seen: Millis,
}

impl Known {
    /// `other`'s fields where this one lacks them.
    fn fill(&mut self, other: &Known) {
        fn or(a: &mut Option<String>, b: &Option<String>) {
            if a.is_none() {
                a.clone_from(b);
            }
        }
        or(&mut self.session_id, &other.session_id);
        or(&mut self.title, &other.title);
        or(&mut self.cwd, &other.cwd);
        or(&mut self.status, &other.status);
        if self.last_activity.is_none() {
            self.last_activity = other.last_activity;
        }
    }
}

/// Every pid seen running since tf-hostd started, with what was known of it then.
static KNOWN: LazyLock<Mutex<HashMap<u32, Known>>> = LazyLock::new(Default::default);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Every omp process of the host as known now: the bridged and collab sessions, the rosters, and
/// what was known of the ones that ended; and, when asked, which TeleFlock agent runs a session.
pub(crate) struct Dir {
    pids: HashMap<u32, Known>,
    /// Running now (a bridge, a collab session or a roster lists it).
    live: HashSet<u32>,
    /// omp session id → the TeleFlock agent (this context's board, parked ones too).
    agents: HashMap<String, String>,
}

impl Dir {
    /// The directory now; `agents`: with the session → agent map (a board snapshot).
    pub(crate) fn take(ctx: &Ctx, agents: bool) -> Dir {
        let now = now_ms();
        let mut live: HashMap<u32, Known> = HashMap::new();
        let bridges = ctx.bridge.sessions();
        for b in &bridges {
            let k = Known {
                session_id: Some(b.session_id.clone()),
                title: b.state.title.clone(),
                cwd: Some(b.cwd.clone()).filter(|c| !c.is_empty()),
                seen: now,
                ..Known::default()
            };
            live.entry(b.pid).or_default().fill(&k);
        }
        for s in ctx.omp.sessions() {
            let pid = s.pid();
            if pid > 0 {
                live.entry(pid).or_insert_with(|| Known { session_id: Some(s.session_id.clone()), seen: now, ..Known::default() });
            }
        }
        for b in &bridges {
            for p in b.mesh.iter().flat_map(|r| &r.peers) {
                let k = Known {
                    session_id: p.session_id.clone(),
                    title: p.title.clone(),
                    cwd: p.cwd.clone().or_else(|| p.project.clone()),
                    status: p.status.clone(),
                    last_activity: p.last_activity,
                    seen: now,
                };
                let e = live.entry(p.pid).or_default();
                // The roster's status and activity are the instance's own; the rest fills in.
                e.status = k.status.clone();
                e.last_activity = k.last_activity;
                e.fill(&k);
                e.seen = now;
            }
        }
        let mut known = lock(&KNOWN);
        for (pid, k) in &live {
            let e = known.entry(*pid).or_default();
            // A pid omp reused names another session now.
            if e.session_id.is_some() && k.session_id.is_some() && e.session_id != k.session_id {
                *e = Known::default();
            }
            let mut next = k.clone();
            next.fill(e);
            *e = next;
        }
        if known.len() > MAX_KNOWN {
            let mut by_age: Vec<(Millis, u32)> = known.iter().filter(|(p, _)| !live.contains_key(p)).map(|(p, k)| (k.seen, *p)).collect();
            by_age.sort_unstable();
            for (_, pid) in by_age.into_iter().take(known.len() - MAX_KNOWN) {
                known.remove(&pid);
            }
        }
        let pids = known.clone();
        drop(known);
        let agents = if agents {
            ctx.state.snapshot().agents.into_iter().filter_map(|a| Some((a.omp?.session_id?, a.id))).collect()
        } else {
            HashMap::new()
        };
        Dir { live: live.into_keys().collect(), pids, agents }
    }

    /// The omp session pid `pid` runs (or ran).
    pub(crate) fn session_of(&self, pid: u32) -> Option<&str> {
        self.pids.get(&pid)?.session_id.as_deref()
    }

    /// Every pid session `session` ran as.
    pub(crate) fn pids_of(&self, session: &str) -> Vec<u32> {
        self.pids.iter().filter(|(_, k)| k.session_id.as_deref() == Some(session)).map(|(p, _)| *p).collect()
    }

    /// The instance a pid names in the view: its session, else `pid:<pid>`.
    fn instance_of(&self, pid: u32) -> String {
        self.session_of(pid).map_or_else(|| format!("pid:{pid}"), str::to_owned)
    }

    /// Who mesh address `address` is; `labels`: omp's names of addresses its messages carried.
    pub(crate) fn peer(&self, address: &str, labels: &HashMap<String, String>) -> Option<MeshPeer> {
        let a = parse_address(address)?;
        let k = self.pids.get(&a.pid);
        let session_id = k.and_then(|k| k.session_id.clone());
        // omp labels a subagent `<title>/<id>`: the instance's title is the part before.
        let label = labels.get(address).map(|l| match &a.agent {
            Some(id) => l.strip_suffix(&format!("/{id}")).unwrap_or(l).to_owned(),
            None => l.clone(),
        });
        Some(MeshPeer {
            address: address.to_owned(),
            pid: a.pid,
            subagent: a.agent.clone(),
            agent_id: session_id.as_ref().and_then(|s| self.agents.get(s).cloned()),
            session_id,
            title: k.and_then(|k| k.title.clone()).or(label),
            cwd: k.and_then(|k| k.cwd.clone()),
        })
    }
}

/// A log's mesh addresses as tf-hostd knows them now (`AgentChatLog.peers`).
pub(crate) fn peers(ctx: &Ctx, addresses: &[String], labels: &HashMap<String, String>) -> Vec<MeshPeer> {
    if addresses.is_empty() {
        return Vec::new();
    }
    let dir = Dir::take(ctx, true);
    addresses.iter().filter_map(|a| dir.peer(a, labels)).collect()
}

/// The bridge reported a session's place in the mesh, or a bridge came or went: the processes
/// are remembered and the view moves.
pub(crate) fn on_bridge_change(ctx: &Ctx) {
    Dir::take(ctx, false);
    poke();
}

// ───────────────────────────── receipts across instances ─────────────────────────────

/// The same body on both ends (each log cuts a long one alike).
fn same_text(a: &str, b: &str) -> bool {
    a.trim() == b.trim()
}

/// Session `sender`'s messages to agents of other instances that wait for their recipient (omp
/// queued them, or they are still in flight) take `received` from the recipient's log once its
/// transcript has them. `true` when the sender's log changed.
pub(crate) fn sync_receipts(ctx: &Ctx, sender: &str) -> bool {
    let Some(chat) = agent_chat::existing(sender) else { return false };
    let waiting: Vec<Half> = chat.halves().into_iter().filter(|h| h.out && matches!(h.receipt.outcome.as_str(), "pending" | "injected")).collect();
    if waiting.is_empty() {
        return false;
    }
    let dir = Dir::take(ctx, false);
    let mine: HashSet<u32> = dir.pids_of(sender).into_iter().collect();
    let mut theirs: HashMap<String, Vec<Half>> = HashMap::new();
    let mut seen = Vec::new();
    for h in &waiting {
        let Some(to) = parse_address(&h.remote) else { continue };
        let Some(recipient) = dir.session_of(to.pid) else { continue };
        let halves = theirs.entry(recipient.to_owned()).or_insert_with(|| agent_chat::existing(recipient).map(|c| c.halves()).unwrap_or_default());
        let got = halves
            .iter()
            .filter(|r| !r.out && r.receipt.outcome == "received" && r.local == to.agent_id() && same_text(&r.text, &h.text))
            .filter(|r| parse_address(&r.remote).is_some_and(|from| from.agent_id() == h.local && (mine.is_empty() || mine.contains(&from.pid))))
            .filter(|r| r.hi + SLACK >= h.lo && r.lo <= h.hi + SLACK)
            .min_by_key(|r| (r.at - h.at).abs());
        if let Some(r) = got {
            seen.push(agent_chat::Obs::received_elsewhere(recipient, r, h));
        }
    }
    !seen.is_empty() && chat.absorb(seen)
}

/// Session `recipient`'s log changed: the senders of what reached it there take what it says.
pub(crate) fn sync_senders(ctx: &Ctx, recipient: &str) -> Vec<String> {
    let Some(chat) = agent_chat::existing(recipient) else { return Vec::new() };
    let pids: HashSet<u32> = chat.halves().into_iter().filter(|h| !h.out && h.receipt.outcome == "received").filter_map(|h| parse_address(&h.remote)).map(|a| a.pid).collect();
    if pids.is_empty() {
        return Vec::new();
    }
    let dir = Dir::take(ctx, false);
    let senders: HashSet<String> = pids.into_iter().filter_map(|p| dir.session_of(p).map(str::to_owned)).filter(|s| s != recipient).collect();
    senders.into_iter().filter(|s| sync_receipts(ctx, s)).collect()
}

// ───────────────────────────── the view ─────────────────────────────

/// What a view's revisions are kept against (one per context: each names its own agents).
#[derive(Default)]
struct Revs {
    epoch: String,
    rev: u64,
    fingerprint: u64,
    /// Message id → (hash of what it says, revision of its last change).
    msgs: HashMap<String, (u64, u64)>,
}

static REVS: LazyLock<Mutex<HashMap<String, Revs>>> = LazyLock::new(Default::default);

fn hash_of(v: &impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    v.hash(&mut h);
    h.finish()
}

/// One end of a message, joined.
struct End {
    session: String,
    half: Half,
}

/// `host.agentMesh`: the logs of every live omp session are read first, so the view holds what
/// was said before tf-hostd started.
pub(crate) async fn view(ctx: &Ctx) -> Result<AgentMeshView, ApiError> {
    agent_chat::read_live(ctx).await;
    Ok(build(ctx))
}

/// The view from the logs in memory.
pub(crate) fn build(ctx: &Ctx) -> AgentMeshView {
    let dir = Dir::take(ctx, true);
    let mut outs: Vec<End> = Vec::new();
    let mut ins: Vec<End> = Vec::new();
    for (session, chat) in agent_chat::logs() {
        for half in chat.halves() {
            let end = End { session: session.clone(), half };
            if end.half.out { outs.push(end) } else { ins.push(end) }
        }
    }
    // Who sent whom: (from instance, from agent, to instance, to agent).
    let route = |e: &End| -> Option<(String, String, String, String)> {
        let remote = parse_address(&e.half.remote)?;
        let other = dir.instance_of(remote.pid);
        Some(if e.half.out {
            (e.session.clone(), e.half.local.clone(), other, remote.agent_id().to_owned())
        } else {
            (other, remote.agent_id().to_owned(), e.session.clone(), e.half.local.clone())
        })
    };
    let mut by_route: HashMap<(String, String, String, String), Vec<usize>> = HashMap::new();
    for (i, e) in outs.iter().enumerate() {
        if let Some(r) = route(e) {
            by_route.entry(r).or_default().push(i);
        }
    }
    // Each recipient's end joins the nearest sender's end of the same route and text.
    let mut joined: HashMap<usize, usize> = HashMap::new();
    let mut lone_ins = Vec::new();
    for (j, e) in ins.iter().enumerate() {
        let r = route(e);
        let pick = r.as_ref().and_then(|r| by_route.get(r)).and_then(|cands| {
            cands
                .iter()
                .filter(|i| !joined.contains_key(i))
                .filter(|i| {
                    let o = &outs[**i].half;
                    same_text(&o.text, &e.half.text) && e.half.hi + SLACK >= o.lo && e.half.lo <= o.hi + SLACK
                })
                .min_by_key(|i| (outs[**i].half.at - e.half.at).abs())
                .copied()
        });
        match pick {
            Some(i) => {
                joined.insert(i, j);
            }
            None => lone_ins.push(j),
        }
    }
    struct Draft {
        id: String,
        route: (String, String, String, String),
        text: String,
        at: Millis,
        reply: Option<(String, String)>,
        progress: bool,
        wake_relay: bool,
        receipt: IrcReceipt,
    }
    let mut drafts: Vec<Draft> = Vec::new();
    // Each end's (session, log id) → the view's id, for replies.
    let mut ids: HashMap<(String, String), String> = HashMap::new();
    for (i, o) in outs.iter().enumerate() {
        let Some(r) = route(o) else { continue };
        let id = format!("{}:{}", o.session, o.half.id);
        let other = joined.get(&i).map(|j| &ins[*j]);
        let mut receipt = o.half.receipt.clone();
        // The recipient's transcript has a message omp queued (or one still in flight): it reached
        // it. omp's other outcomes (`woken`, `revived`, `failed`) say more and stay, as in the
        // sender's log (`sync_receipts`).
        if let Some(other) = other
            && other.half.receipt.outcome == "received"
            && matches!(receipt.outcome.as_str(), "pending" | "injected")
        {
            receipt.outcome = "received".into();
        }
        ids.insert((o.session.clone(), o.half.id.clone()), id.clone());
        if let Some(other) = other {
            ids.insert((other.session.clone(), other.half.id.clone()), id.clone());
        }
        drafts.push(Draft {
            id,
            route: r,
            text: o.half.text.clone(),
            at: o.half.at,
            reply: o.half.reply_to.clone().map(|x| (o.session.clone(), x)),
            progress: o.half.progress || other.is_some_and(|x| x.half.progress),
            wake_relay: o.half.wake_relay || other.is_some_and(|x| x.half.wake_relay),
            receipt,
        });
    }
    for j in lone_ins {
        let e = &ins[j];
        let Some(r) = route(e) else { continue };
        let id = format!("{}:{}", e.session, e.half.id);
        ids.insert((e.session.clone(), e.half.id.clone()), id.clone());
        drafts.push(Draft {
            id,
            route: r,
            text: e.half.text.clone(),
            at: e.half.at,
            reply: e.half.reply_to.clone().map(|x| (e.session.clone(), x)),
            progress: e.half.progress,
            wake_relay: e.half.wake_relay,
            receipt: e.half.receipt.clone(),
        });
    }
    drafts.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
    let truncated = drafts.len() > MAX_VIEW;
    if truncated {
        drafts.drain(..drafts.len() - MAX_VIEW);
    }
    let instances = instances(ctx, &dir, drafts.iter().flat_map(|d| [&d.route.0, &d.route.2]));
    let mut messages: Vec<MeshMessage> = drafts
        .into_iter()
        .map(|d| MeshMessage {
            id: d.id,
            from: MeshEnd { instance: d.route.0, agent: d.route.1 },
            to: MeshEnd { instance: d.route.2, agent: d.route.3 },
            text: d.text,
            at: d.at,
            reply_to: d.reply.and_then(|k| ids.get(&k).cloned()),
            progress: d.progress,
            wake_relay: d.wake_relay,
            receipt: d.receipt,
            rev: 0,
        })
        .collect();
    let (epoch, rev) = revise(&ctx.herdr_session, &mut messages, &instances);
    AgentMeshView { epoch, rev, instances, messages, truncated }
}

/// Stamps each message with the revision of its last change; the view's revision moves when any
/// message or instance changed. An instance's status and last activity do not count: omp restates
/// them on every step of every agent, the app shows neither, and each move of the revision is a
/// `HostInfo` patch to every app.
fn revise(context: &str, messages: &mut [MeshMessage], instances: &[MeshInstance]) -> (String, u64) {
    let mut all = lock(&REVS);
    let revs = all.entry(context.to_owned()).or_insert_with(|| Revs { epoch: format!("{:x}", now_ms()), ..Revs::default() });
    let shape = |m: &MeshMessage| hash_of(&(&m.from.instance, &m.from.agent, &m.to.instance, &m.to.agent, &m.text, m.at, &m.reply_to, m.progress, m.wake_relay, &m.receipt.outcome, &m.receipt.error));
    let inst = |i: &MeshInstance| hash_of(&(&i.key, i.pid, &i.agent_id, &i.title, &i.cwd, i.mesh as u8, &i.mesh_note));
    let fingerprint = hash_of(&(messages.iter().map(|m| (&m.id, shape(m))).collect::<Vec<_>>(), instances.iter().map(inst).collect::<Vec<_>>()));
    if fingerprint != revs.fingerprint {
        revs.fingerprint = fingerprint;
        revs.rev += 1;
    }
    let rev = revs.rev;
    for m in messages.iter_mut() {
        let h = shape(m);
        let e = revs.msgs.entry(m.id.clone()).or_insert((h, rev));
        if e.0 != h {
            *e = (h, rev);
        }
        m.rev = e.1;
    }
    if revs.msgs.len() > MAX_VIEW * 2 {
        let keep: HashSet<&str> = messages.iter().map(|m| m.id.as_str()).collect();
        revs.msgs.retain(|id, _| keep.contains(id.as_str()));
    }
    (revs.epoch.clone(), rev)
}

/// The view's instances: this context's omp agents that run now, the other instances in the
/// rosters, and whoever else the messages name.
fn instances<'a>(ctx: &Ctx, dir: &Dir, named: impl Iterator<Item = &'a String>) -> Vec<MeshInstance> {
    let mut out: Vec<MeshInstance> = Vec::new();
    let mut listed: HashSet<String> = HashSet::new();
    let bridges = ctx.bridge.sessions();
    for a in ctx.state.snapshot().agents {
        let Some(omp) = a.omp else { continue };
        if a.parked.is_some() {
            continue;
        }
        let Some(session) = omp.session_id.clone() else { continue };
        let bridge = bridges.iter().find(|b| b.session_id == session);
        let (mesh, mesh_note) = match bridge {
            Some(b) if b.caps.mesh => match &b.mesh {
                Some(r) => (r.mesh_state(), r.note.clone()),
                None => (MeshState::Unknown, None),
            },
            Some(_) => (MeshState::Unknown, Some("Its TeleFlock bridge is older than 2.9.0: restart the agent to update it.".into())),
            None => (MeshState::Unknown, Some("TeleFlock reaches this omp without its bridge.".into())),
        };
        let pid = bridge.map(|b| b.pid).or(omp.pid);
        let k = pid.and_then(|p| dir.pids.get(&p));
        listed.insert(session.clone());
        out.push(MeshInstance {
            key: session.clone(),
            pid,
            agent_id: Some(a.id.clone()),
            session_id: Some(session),
            title: Some(a.title.clone()).filter(|t| !t.is_empty()).or_else(|| k.and_then(|k| k.title.clone())),
            cwd: a.cwd.clone(),
            status: k.and_then(|k| k.status.clone()),
            last_activity: k.and_then(|k| k.last_activity),
            mesh,
            mesh_note,
        });
    }
    // The other instances in the rosters: in the room, so in the mesh.
    let mut rostered: Vec<u32> = bridges.iter().flat_map(|b| b.mesh.iter().flat_map(|r| r.peers.iter().map(|p| p.pid))).collect();
    rostered.sort_unstable();
    rostered.dedup();
    let instance = |pid: u32, key: String, mesh: MeshState| {
        let k = dir.pids.get(&pid);
        let live = dir.live.contains(&pid);
        MeshInstance {
            agent_id: k.and_then(|k| k.session_id.as_ref()).and_then(|s| dir.agents.get(s).cloned()),
            session_id: k.and_then(|k| k.session_id.clone()),
            pid: live.then_some(pid),
            title: k.and_then(|k| k.title.clone()),
            cwd: k.and_then(|k| k.cwd.clone()),
            // A roster's status is the instance's while it runs; an ended one has none.
            status: k.filter(|_| live).and_then(|k| k.status.clone()),
            last_activity: k.and_then(|k| k.last_activity),
            key,
            mesh,
            mesh_note: None,
        }
    };
    for pid in rostered {
        let key = dir.instance_of(pid);
        if listed.insert(key.clone()) {
            out.push(instance(pid, key, MeshState::Joined));
        }
    }
    // Instances only the messages name: ended, parked, another context's.
    for key in named {
        if listed.contains(key) {
            continue;
        }
        listed.insert(key.clone());
        let pid = key.strip_prefix("pid:").and_then(|p| p.parse().ok()).or_else(|| dir.pids_of(key).into_iter().max_by_key(|p| dir.pids.get(p).map(|k| k.seen)));
        let mut i = match pid {
            Some(pid) => instance(pid, key.clone(), MeshState::Unknown),
            None => MeshInstance {
                key: key.clone(),
                pid: None,
                agent_id: dir.agents.get(key).cloned(),
                session_id: Some(key.clone()),
                title: None,
                cwd: None,
                status: None,
                last_activity: None,
                mesh: MeshState::Unknown,
                mesh_note: None,
            },
        };
        if i.agent_id.is_none() && !key.starts_with("pid:") {
            i.agent_id = dir.agents.get(key).cloned();
        }
        out.push(i);
    }
    out
}

// ───────────────────────────── publishing ─────────────────────────────

/// Bumped by every change the view may show.
static POKE: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(0).0);

/// Something the view shows may have changed: [`run`] publishes it again.
pub(crate) fn poke() {
    POKE.send_modify(|n| *n = n.wrapping_add(1));
}

/// Publishes what the view holds (`HostInfo.agentMesh`) now and after every change, settled.
pub(crate) async fn run(ctx: Arc<Ctx>) {
    let mut rx = POKE.subscribe();
    publish(&ctx);
    loop {
        tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            r = rx.changed() => if r.is_err() { return },
        }
        tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            _ = tokio::time::sleep(SETTLE) => {}
        }
        rx.borrow_and_update();
        publish(&ctx);
    }
}

fn publish(ctx: &Ctx) {
    let v = build(ctx);
    let joined = v.instances.iter().filter(|i| i.agent_id.is_some() && i.mesh == MeshState::Joined).count() as u32;
    ctx.state.set_agent_mesh(Some(AgentMeshInfo { epoch: v.epoch, rev: v.rev, count: v.messages.len() as u32, joined }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_as_omp_parses_them() {
        assert_eq!(parse_address("5894"), Some(Address { pid: 5894, agent: None }));
        assert_eq!(parse_address("5894/Scout.Sub-1_a"), Some(Address { pid: 5894, agent: Some("Scout.Sub-1_a".into()) }));
        for not in ["Main", "Orch.A", "all", "user", "", "0", "/Scout", "5894/", "5894/a/b", "58x4", "12345678901"] {
            assert_eq!(parse_address(not), None, "{not}");
        }
        assert_eq!(parse_address("5894").unwrap().agent_id(), "Main");
    }

    #[test]
    fn the_bridge_reports_state_in_words() {
        let r: MeshReport = serde_json::from_value(serde_json::json!({"state": "joined", "peers": [{"pid": 5894, "title": "UI rework", "sessionId": "S2", "subagents": [{"id": "Scout"}], "extra": 1}]})).unwrap();
        assert_eq!(r.mesh_state(), MeshState::Joined);
        assert_eq!((r.peers[0].pid, r.peers[0].session_id.as_deref(), r.peers[0].subagents[0].id.as_str()), (5894, Some("S2"), "Scout"));
        for (s, want) in [("off", MeshState::Off), ("unavailable", MeshState::Unavailable), ("unsupported", MeshState::Unsupported), ("weird", MeshState::Unknown)] {
            assert_eq!(MeshReport { state: s.into(), ..MeshReport::default() }.mesh_state(), want);
        }
    }

    /// omp restates every instance's status and last activity whenever any of its agents moves:
    /// neither the bridge's report nor the view's revision (a `HostInfo` patch to every app) moves
    /// for them alone.
    #[test]
    fn activity_alone_moves_nothing() {
        let report = |status: &str, at: Millis, title: &str| -> MeshReport {
            serde_json::from_value(serde_json::json!({"state": "joined", "peers": [{"pid": 5894, "title": title, "sessionId": "S2", "status": status, "lastActivity": at, "subagents": [{"id": "Scout", "status": status}]}]})).unwrap()
        };
        let running = report("running", 1, "UI rework");
        assert!(running.same_shown(&report("idle", 2, "UI rework")));
        assert!(!running.same_shown(&report("running", 1, "API split")));
        assert!(!running.same_shown(&MeshReport { state: "off".into(), ..running.clone() }));
        assert!(!running.same_shown(&MeshReport { peers: Vec::new(), ..running.clone() }));
        let instance = |status: &str, at: Millis| MeshInstance {
            key: "S2".into(),
            pid: Some(5894),
            agent_id: None,
            session_id: Some("S2".into()),
            title: Some("UI rework".into()),
            cwd: None,
            status: Some(status.into()),
            last_activity: Some(at),
            mesh: MeshState::Joined,
            mesh_note: None,
        };
        let (_, rev) = revise("test-activity", &mut [], &[instance("running", 1)]);
        assert_eq!(revise("test-activity", &mut [], &[instance("idle", 2)]).1, rev);
        let renamed = MeshInstance { title: Some("API split".into()), ..instance("idle", 2) };
        assert_eq!(revise("test-activity", &mut [], &[renamed]).1, rev + 1);
    }
}
