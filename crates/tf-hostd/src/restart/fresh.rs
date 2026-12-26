//! Restarts onto a newer omp (architecture §3.9 "Restarts onto a newer omp", §3.25). tf-hostd keeps
//! the host's omp current (`ops::tools`) and deploys the newest TeleFlock bridge, but an omp process
//! keeps the binary and the extensions it started with. An idle agent TeleFlock launched that runs
//! an older omp or bridge than the host has now restarts in place onto them when the user sends it
//! its next message (`agent.prompt`), and the message follows once the new omp is live:
//!
//! * [`behind`], [`card`], [`eligible`]: the pure decisions (what is newer; whether this agent may
//!   restart, on its card and right now);
//! * [`publish`]: the restart worker's tick puts what a restart would bring on each such agent's
//!   card (`OmpInfo.fresh`), so the app can say that sending restarts it first;
//! * [`restart_first`]: the prompt path. One restart per agent runs as its own task ([`run`]: stop
//!   the old omp with `/exit`, wait until it left its pane, start TeleFlock's launch with
//!   `--resume` in the same pane, wait until the new omp is live on its bridge and idle) and the
//!   prompt waits for it ([`PROMPT_WAIT`]), then hands the message over exactly once
//!   ([`hand_over`]): to the new omp, to the old one when it never stopped, to nobody when the
//!   restart failed after the old omp stopped (an error, so the app keeps the draft; the card ends
//!   and waits for Continue) or took too long.
//!
//! An agent that follows omp's default model ([`follow`]) starts again on the default omp has now.
//! With no restart due, the message to an idle one whose default changed moves its session onto the
//! new one first ([`follow::Switch`]), and prompts wait for that the same way.
//!
//! The ledger never takes a restart for an end: the session file is marked as being relaunched,
//! the worker leaves the agent alone while the board shows its card as it was
//! (`StateHandle::restart_began`), and herdr gives the new omp in the same pane the same agent id.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use tokio::sync::watch;
use tokio::time::Instant;
use tracing::{debug, info, warn};

use tf_proto::methods::{AgentSpec, PromptParams};
use tf_proto::model::{
    ActivityKind, Agent, FreshOmp, HerdrState, HostState, LinkReason, LinkState, OmpMode,
    VersionInfo,
};
use tf_proto::{ApiError, Millis};

use super::follow::{self, Move, Switch};
use crate::agentcfg::Store;
use crate::bridge::BridgeSession;
use crate::clients::ClientHandle;
use crate::ops::Ctx;
use crate::ops::agent::{LaunchPane, SessionArg, derive_handle, start_agent};
use crate::util::now_ms;

/// How long a prompt or a suggested reply waits for the restart it started or found: a message must
/// never arrive after the app gave it up, and apps before 0.10.3 wait 180 s for `agent.prompt` (and
/// 30 s for `agent.answer`). Public for the app's request timeouts (tf-client `timeout_for`).
pub const PROMPT_WAIT: Duration = Duration::from_secs(150);
/// How long the old omp gets to take `/exit` (it exits while the call is open, so its answer may
/// never come).
const EXIT_ASK: Duration = Duration::from_secs(5);
/// How long the old omp gets to leave its pane.
const EXIT_WAIT: Duration = Duration::from_secs(20);
/// How long the new omp gets to be live on its bridge and idle.
const LIVE_WAIT: Duration = Duration::from_secs(90);
/// A restart the old omp refused is not tried again toward the same versions for this long.
const REFUSED_PAUSE_MS: Millis = 10 * 60_000;
/// How long the new omp waits for herdr to release the agent's name after the old one exited.
const NAME_WAIT: Duration = Duration::from_secs(10);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

// ───────────────────────────── what is newer ─────────────────────────────

/// What this host runs now: its omp (`HostInfo.omp`, when it meets TeleFlock's minimum) and the
/// TeleFlock bridge it deploys (`<home>/ext/teleflock-bridge.ts`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Newest {
    pub omp: Option<String>,
    pub bridge: Option<String>,
}

impl Newest {
    fn of(ctx: &Ctx, omp: Option<&VersionInfo>) -> Newest {
        Newest {
            omp: omp.filter(|v| v.ok).map(|v| v.version.clone()),
            bridge: shipped_bridge(&ctx.paths.ext),
        }
    }
}

/// What a restart would bring an agent whose omp reports `omp` and whose bridge is `bridge`:
/// either one older than the host's (`None`: nothing is, or a version cannot be read).
pub fn behind(omp: Option<&str>, bridge: Option<&str>, newest: &Newest) -> Option<FreshOmp> {
    use crate::ops::host::parse_version;
    let omp = omp.filter(|v| matches!((parse_version(v), newest.omp.as_deref().and_then(parse_version)), (Some(a), Some(b)) if a < b));
    let bridge = bridge.filter(|v| {
        newest
            .bridge
            .as_deref()
            .and_then(|b| tf_proto::version::cmp_semver(v, b))
            == Some(std::cmp::Ordering::Less)
    });
    (omp.is_some() || bridge.is_some()).then(|| FreshOmp {
        omp_from: omp.map(str::to_owned),
        omp_to: omp.and(newest.omp.clone()),
        bridge_from: bridge.map(str::to_owned),
        bridge_to: bridge.and(newest.bridge.clone()),
        new_default: None,
        restarting_since: None,
    })
}

/// The bridge version the deployed extension declares (`const BRIDGE_VERSION`), read again only
/// when the file changes.
fn shipped_bridge(ext: &Path) -> Option<String> {
    type Seen = (PathBuf, u64, Option<SystemTime>, Option<String>);
    static SEEN: LazyLock<Mutex<Option<Seen>>> = LazyLock::new(Default::default);
    let meta = std::fs::metadata(ext).ok()?;
    let (len, modified) = (meta.len(), meta.modified().ok());
    if let Some((p, l, m, v)) = lock(&SEEN).as_ref()
        && p == ext
        && *l == len
        && *m == modified
    {
        return v.clone();
    }
    let version = std::fs::read(ext)
        .ok()
        .map(|bytes| crate::ops::host::bridge_version(&bytes))
        .filter(|v| v != "?");
    *lock(&SEEN) = Some((ext.to_path_buf(), len, modified, version.clone()));
    version
}

// ───────────────────────────── may it restart ─────────────────────────────

/// The versions a restart took an agent's session to, and until when that holds it back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tried {
    pub omp: Option<String>,
    pub bridge: Option<String>,
    /// `None`: for good (it restarted and still runs older versions); else the end of a pause
    /// after the old omp refused to stop.
    pub until: Option<Millis>,
}

impl Tried {
    /// It holds a restart toward `fresh` back: every version `fresh` would bring was its target.
    fn covers(&self, fresh: &FreshOmp, now: Millis) -> bool {
        let aimed = |to: &Option<String>, tried: &Option<String>| to.is_none() || to == tried;
        self.until.is_none_or(|u| now < u)
            && aimed(&fresh.omp_to, &self.omp)
            && aimed(&fresh.bridge_to, &self.bridge)
    }
}

/// Sessions (by file) a restart already aimed at some versions.
static TRIED: LazyLock<Mutex<HashMap<String, Tried>>> = LazyLock::new(Default::default);

fn tried_for(file: &str) -> Option<Tried> {
    lock(&TRIED).get(file).cloned()
}

/// What decides whether an agent restarts before its next message.
pub struct Facts<'a> {
    pub agent: &'a Agent,
    /// The bridge serving its session (`None`: none).
    pub bridge: Option<&'a BridgeSession>,
    /// Its omp's command line is TeleFlock's launch (Linux `/proc`).
    pub ours: bool,
    /// Its session file exists.
    pub file: bool,
    /// The host's setting (`ToolUpdates.restartIdle`).
    pub enabled: bool,
    pub newest: &'a Newest,
    pub tried: Option<&'a Tried>,
    pub now: Millis,
}

/// Why an agent does not restart before its next message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Skip {
    /// The host's setting is off.
    Off,
    /// Not a live omp agent in a pane.
    NotOmp,
    /// No TeleFlock bridge serves its session: nothing could stop it cleanly or say it is idle.
    NoBridge,
    /// It runs what the host has.
    Current,
    /// TeleFlock did not launch it, or cannot tell (no `/proc`): a relaunch could drop flags of its own.
    NotOurs,
    /// omp has not written its session file yet (it does with the first reply): nothing to resume.
    NoSession,
    /// A restart aimed at these versions already (it still runs older ones), or its old omp
    /// refused to stop a moment ago.
    Tried,
    /// It is in a state a restart would not carry over.
    Keeps(&'static str),
    /// It is busy.
    Busy(&'static str),
}

/// Whether the agent's card says that sending restarts it first: everything [`eligible`] asks but
/// whether it is busy right now (the app tells that from the card itself).
pub fn card(f: &Facts) -> Result<FreshOmp, Skip> {
    if !f.enabled {
        return Err(Skip::Off);
    }
    let a = f.agent;
    let Some(o) = a
        .omp
        .as_ref()
        .filter(|_| a.kind == "omp" && a.parked.is_none() && !a.pane_id.is_empty())
    else {
        return Err(Skip::NotOmp);
    };
    let Some(b) = f.bridge.filter(|_| o.link == LinkState::Live) else {
        return Err(Skip::NoBridge);
    };
    let fresh = behind(
        b.omp_version.as_deref(),
        Some(b.bridge_version.as_str()),
        f.newest,
    )
    .ok_or(Skip::Current)?;
    if !f.ours {
        return Err(Skip::NotOurs);
    }
    if !f.file {
        return Err(Skip::NoSession);
    }
    if f.tried.is_some_and(|t| t.covers(&fresh, f.now)) {
        return Err(Skip::Tried);
    }
    if let Some(what) = keeps(a) {
        return Err(Skip::Keeps(what));
    }
    Ok(fresh)
}

/// Whether the agent restarts before the message sent to it now, and onto what.
pub fn eligible(f: &Facts) -> Result<FreshOmp, Skip> {
    let fresh = card(f)?;
    match f.bridge.and_then(|b| busy(f.agent, b)) {
        Some(why) => Err(Skip::Busy(why)),
        None => Ok(fresh),
    }
}

/// What a restart would lose: plan mode, a goal, or a TeleFlock Browser the user lent it.
fn keeps(a: &Agent) -> Option<&'static str> {
    let o = a.omp.as_ref()?;
    if o.mode != OmpMode::Normal {
        return Some("plan mode");
    }
    if o.goal.is_some() {
        return Some("a goal");
    }
    if a.browser.as_ref().is_some_and(|b| b.attached.is_some()) {
        return Some("the browser it drives");
    }
    None
}

/// Why the agent is not idle: in a turn, waiting for an answer, subagents or background jobs that
/// run, queued messages, omp waiting to retry. `None`: idle, nothing running.
pub fn busy(a: &Agent, b: &BridgeSession) -> Option<&'static str> {
    let o = a.omp.as_ref()?;
    if a.needs.is_some()
        || b.state.plan_review.is_some()
        || b.state.user_wait.is_some()
        || b.browser_request.is_some()
    {
        return Some("it waits for an answer");
    }
    if !matches!(a.state, HerdrState::Idle | HerdrState::Done)
        || a.live.streaming
        || a.live.tool.is_some()
        || o.turn_started_at.is_some()
        || !b.state.idle
    {
        return Some("it is in a turn");
    }
    if o.subagents.as_ref().is_some_and(|s| s.live > 0) {
        return Some("its subagents run");
    }
    if o.jobs
        .as_ref()
        .or(b.jobs.as_ref())
        .is_some_and(|j| j.running > 0)
    {
        return Some("its background jobs run");
    }
    let queued = |q: &tf_proto::model::QueueInfo| !q.steering.is_empty() || !q.follow_up.is_empty();
    if queued(&o.queue) || queued(&b.state.queue) {
        return Some("messages are queued");
    }
    if o.retry.is_some() {
        return Some("omp waits to retry");
    }
    None
}

fn session_file(a: &Agent) -> Option<&str> {
    a.omp
        .as_ref()?
        .session_file
        .as_deref()
        .filter(|f| !f.is_empty())
}

/// The agent's omp runs with TeleFlock's launch (its overlay or bridge on the command line).
fn launched_here(ctx: &Ctx, a: &Agent) -> bool {
    let Some(pid) = a.omp.as_ref().and_then(|o| o.pid) else {
        return false;
    };
    super::herdr::cmdline(pid).is_some_and(|args| super::herdr::launched_by_us(&ctx.paths, &args))
}

/// The facts of a live agent now, and [`card`] or [`eligible`] on them (`now`: true).
fn judge(
    ctx: &Ctx,
    a: &Agent,
    bridge: Option<&BridgeSession>,
    newest: &Newest,
    now: bool,
) -> Result<FreshOmp, Skip> {
    let file = session_file(a);
    let tried = file.and_then(tried_for);
    let facts = Facts {
        agent: a,
        bridge,
        ours: launched_here(ctx, a),
        file: file.is_some_and(|f| Path::new(f).is_file()),
        enabled: ctx.tools.restarts_idle(),
        newest,
        tried: tried.as_ref(),
        now: now_ms(),
    };
    if now { eligible(&facts) } else { card(&facts) }
}

// ───────────────────────────── the card ─────────────────────────────

/// The restart worker's tick: what the next message to every live agent does first, for its card
/// (`StateHandle::set_fresh`): restart it (`OmpInfo.fresh`), or only move it onto omp's new default
/// model (`OmpInfo.newDefault`).
pub(crate) fn publish(ctx: &Ctx, snap: &HostState) {
    let (mut cards, mut moves) = (HashMap::new(), HashMap::new());
    let newest = Newest::of(ctx, snap.info.omp.as_ref());
    let restarts = ctx.tools.restarts_idle() && (newest.omp.is_some() || newest.bridge.is_some());
    for a in snap
        .agents
        .iter()
        .filter(|a| a.parked.is_none() && a.kind == "omp" && !ctx.state.restarting(&a.id))
    {
        let Some(b) = a
            .omp
            .as_ref()
            .and_then(|o| o.session_id.as_deref())
            .and_then(|sid| ctx.bridge.by_session(sid))
        else {
            continue;
        };
        let mv = follow::pending(ctx, a);
        let new_default = mv.as_ref().and_then(|mv| follow::shown_on(a, mv));
        // Cheap first: most agents run what the host has.
        let older = restarts
            && behind(
                b.omp_version.as_deref(),
                Some(b.bridge_version.as_str()),
                &newest,
            )
            .is_some();
        if older && let Ok(fresh) = judge(ctx, a, Some(&b), &newest, false) {
            let fresh = FreshOmp {
                new_default,
                ..fresh
            };
            cards.insert(a.id.clone(), fresh);
        } else if let Some(n) = new_default
            && mv.is_some_and(|mv| follow::switchable(ctx, a, &mv).is_some())
        {
            moves.insert(a.id.clone(), n);
        }
    }
    ctx.state.set_fresh(cards, moves);
}

/// The card of an agent whose omp TeleFlock stopped to start it again, while herdr has no agent in
/// its pane: as it was, linking up again (omp is starting), with what the restart brings.
pub fn placeholder(card: &Agent, fresh: &FreshOmp) -> Agent {
    let mut a = card.clone();
    a.state = HerdrState::Idle;
    a.needs = None;
    a.live.streaming = false;
    a.live.thinking = false;
    a.live.tool = None;
    a.live.tps = None;
    a.live.tps_split = None;
    if let Some(o) = a.omp.as_mut() {
        o.pid = None;
        o.link = LinkState::Connecting;
        o.link_reason = Some(LinkReason::Starting);
        o.link_via = None;
        o.link_error = Some(format!("TeleFlock is restarting it onto {}.", onto(fresh)));
        o.link_since = fresh.restarting_since;
        o.jobs = None;
        o.retry = None;
        o.progress = None;
        o.fresh = Some(fresh.clone());
    }
    a
}

/// `omp 19.7.0`, `TeleFlock bridge 2.10.0`, or both: what a restart brings.
pub fn onto(f: &FreshOmp) -> String {
    match (&f.omp_to, &f.bridge_to) {
        (Some(o), Some(b)) => format!("omp {o} and TeleFlock bridge {b}"),
        (Some(o), None) => format!("omp {o}"),
        (None, Some(b)) => format!("TeleFlock bridge {b}"),
        (None, None) => "the host's omp".to_owned(),
    }
}

/// `omp 19.5.1 → 19.7.0 · TeleFlock bridge 2.9.1 → 2.10.0 · Opus 5.5 → Opus 5.6 (omp's new default)`.
fn changes(f: &FreshOmp) -> String {
    let mut out = Vec::new();
    if let (Some(a), Some(b)) = (&f.omp_from, &f.omp_to) {
        out.push(format!("omp {a} → {b}"));
    }
    if let (Some(a), Some(b)) = (&f.bridge_from, &f.bridge_to) {
        out.push(format!("TeleFlock bridge {a} → {b}"));
    }
    if let Some(n) = &f.new_default {
        out.push(format!("{} (omp's new default)", follow::words(n)));
    }
    out.join(" · ")
}

/// The Activity title of a restart that brought the agent `f`: "Restarted on omp 19.7.0".
pub fn restarted_title(f: &FreshOmp) -> String {
    match (&f.omp_to, &f.bridge_to) {
        (Some(o), _) => format!("Restarted on omp {o}"),
        (None, Some(b)) => format!("Restarted with TeleFlock bridge {b}"),
        (None, None) => "Restarted".to_owned(),
    }
}

// ───────────────────────────── the restart ─────────────────────────────

/// How a restart ended, for the prompts that wait for it.
#[derive(Debug, Clone, PartialEq)]
pub enum Done {
    /// The new omp is live and idle as agent `agent_id`.
    Restarted { agent_id: String },
    /// The old omp did not stop and still serves the session: the message goes to it as it is.
    Kept { why: String },
    /// No restart: its session was to move onto omp's new default model, and it takes the message
    /// on the model it runs now.
    Moved,
    /// Nothing can take the message: the old omp stopped and the new one is not live (its card
    /// ended when omp did not start again), or the old one hangs on its way out.
    Failed(ApiError),
}

/// What asking the old omp to exit did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    /// It was asked (it may be exiting already).
    Asked,
    /// It refused, so it runs on (why).
    Refused(String),
}

/// Whether the old omp left.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gone {
    Yes,
    /// It is still there; `linked`: its bridge still serves the session.
    Lingers {
        linked: bool,
    },
}

/// The steps of a restart ([`run`]), so the sequence is tested without herdr and omp.
trait Steps {
    /// Why the agent is not idle any more, from its card and bridge now (`None`: still idle).
    fn busy(&self) -> Option<String>;
    /// Asks the old omp to exit, refused by its bridge (≥ 2.10.0) unless it is idle then.
    async fn stop(&self) -> Stop;
    /// Waits until the old omp process is gone and its pane free of it.
    async fn gone(&self) -> Gone;
    /// Starts TeleFlock's launch with `--resume` in the pane: the new agent's id.
    async fn start(&self) -> Result<String, ApiError>;
    /// Waits until the new omp is live on its bridge and idle.
    async fn live(&self, agent_id: &str) -> bool;
    /// The old omp stopped and the new one did not start: its card ends and waits for Continue.
    fn ended(&self, why: &str);
}

/// One restart: stop, gone, start, live. Every outcome before the old omp stopped keeps the agent
/// as it is; nothing after it starts a second omp.
async fn run<S: Steps>(s: &S) -> Done {
    // A turn may have started since the plan (a note, typing in its terminal, an agent message):
    // `/exit` now would cut it off, so the message goes to the omp that runs.
    if let Some(why) = s.busy() {
        return Done::Kept { why };
    }
    if let Stop::Refused(why) = s.stop().await {
        return Done::Kept { why };
    }
    match s.gone().await {
        Gone::Yes => {}
        Gone::Lingers { linked: true } => {
            return Done::Kept {
                why: "omp did not exit".to_owned(),
            };
        }
        Gone::Lingers { linked: false } => {
            return Done::Failed(
                ApiError::new(
                    "busy",
                    "omp is still exiting, so it was not started again; your message was not sent",
                )
                .with_hint("Send it again in a moment, or look at its terminal"),
            );
        }
    }
    let agent_id = match s.start().await {
        Ok(id) => id,
        Err(e) => {
            s.ended(&e.message);
            let hint = "Your message was not sent. Continue the agent, then send it again";
            return Done::Failed(
                ApiError::new(
                    e.code,
                    format!("omp did not start again after its restart: {}", e.message),
                )
                .with_hint(hint),
            );
        }
    };
    if !s.live(&agent_id).await {
        return Done::Failed(
            ApiError::new("not_connected", "omp started again, but its TeleFlock link did not come up; your message was not sent")
                .with_hint("Send it again once the session is live")
                .retryable(),
        );
    }
    Done::Restarted { agent_id }
}

/// Hands a message over.
trait Deliver {
    async fn deliver(&self, p: PromptParams) -> Result<(), ApiError>;
}

/// The message after its restart (`None`: it did not end in time): exactly once to the agent that
/// can take it, or an error that leaves it with the sender.
async fn hand_over<D: Deliver>(
    d: &D,
    done: Option<Done>,
    mut p: PromptParams,
) -> Result<(), ApiError> {
    match done {
        Some(Done::Restarted { agent_id }) => {
            p.agent_id = agent_id;
            d.deliver(p).await
        }
        Some(Done::Kept { .. } | Done::Moved) => d.deliver(p).await,
        Some(Done::Failed(e)) => Err(e),
        None => Err(ApiError::new(
            "busy",
            "the agent is still restarting onto a newer omp; your message was not sent",
        )
        .with_hint("Send it again once it is back")
        .retryable()),
    }
}

/// A restart (or a move onto omp's new default model) in flight: its outcome, and the turn its
/// prompts take, first come first served.
struct Running {
    done: watch::Receiver<Option<Done>>,
    turn: Arc<tokio::sync::Mutex<()>>,
}

/// Restarts and moves in flight by herdr session and agent.
static RUNNING: LazyLock<Mutex<HashMap<(String, String), Arc<Running>>>> =
    LazyLock::new(Default::default);

/// Everything a restart needs, taken when the prompt came.
struct Plan {
    /// The card as it was.
    card: Agent,
    fresh: FreshOmp,
    session_id: String,
    file: String,
    pid: Option<u32>,
    argv: Vec<String>,
    /// TeleFlock's launch of it again: name, model, thinking level, its own omp settings and
    /// decide-for-me policy.
    spec: AgentSpec,
    /// `spec` puts it on omp's new default model, which it follows.
    moves: Option<Move>,
    /// omp's fast mode was on (set again once the new omp is live).
    fast: bool,
}

/// What an agent goes through before its message.
enum Work {
    Restart(Box<Plan>),
    Move(Box<Switch>),
}

impl Work {
    async fn run(self, ctx: Arc<Ctx>, tx: watch::Sender<Option<Done>>, key: (String, String)) {
        let done = match self {
            Work::Restart(plan) => restart(&ctx, *plan).await,
            Work::Move(switch) => {
                switch.run(&ctx).await;
                Done::Moved
            }
        };
        let _ = tx.send(Some(done));
        lock(&RUNNING).remove(&key);
    }
}

/// `agent.prompt` (`ops::agent`): a restart first when the agent qualifies, else a move onto omp's
/// new default model when it follows that, then the message ([`hand_over`]; `Ok(None)`: done here).
/// `Ok(Some(p))`: neither, deliver it as usual.
pub async fn restart_first(
    ctx: &Ctx,
    p: PromptParams,
    client: &ClientHandle,
) -> Result<Option<PromptParams>, ApiError> {
    let deadline = Instant::now() + PROMPT_WAIT;
    let key = (ctx.herdr_session.clone(), p.agent_id.clone());
    let running = lock(&RUNNING).get(&key).cloned();
    if let Some(r) = running {
        // Another message started a restart of this agent: this one follows it.
        let turn = tokio::time::timeout_at(deadline, r.turn.clone().lock_owned())
            .await
            .ok();
        let done = if turn.is_some() {
            outcome(r.done.clone(), deadline).await
        } else {
            None
        };
        return hand_over(&Agents { ctx, client }, done, p)
            .await
            .map(|()| None);
    }
    let Some(a) = ctx.state.agent(&p.agent_id) else {
        return Ok(Some(p));
    };
    // A busy agent takes the message as it is, and now.
    let moves = if idle(ctx, &a) {
        follow::next(ctx, &a).await
    } else {
        None
    };
    // omp may have been asked for its default meanwhile: the agent as it is now.
    let Some(a) = ctx.state.agent(&p.agent_id) else {
        return Ok(Some(p));
    };
    let work = match plan(ctx, &a, moves.clone()).await {
        Ok(plan) => {
            info!(agent = %plan.card.id, name = %plan.card.name, changes = %changes(&plan.fresh), device = %client.info().device, "restarting an idle agent onto a newer omp before its message");
            Work::Restart(Box::new(plan))
        }
        Err(skip) => {
            if !matches!(skip, Skip::Current | Skip::NotOmp | Skip::Off) {
                debug!(agent = %p.agent_id, ?skip, "no restart onto a newer omp before this message");
            }
            let switch = match moves {
                Some(mv) if idle(ctx, &a) => Switch::of(ctx, a, mv),
                _ => None,
            };
            let Some(switch) = switch else {
                return Ok(Some(p));
            };
            Work::Move(Box::new(switch))
        }
    };
    let (tx, rx) = watch::channel(None);
    let turn = Arc::new(tokio::sync::Mutex::new(()));
    let first = turn.clone().try_lock_owned().expect("a new lock is free");
    {
        let mut running = lock(&RUNNING);
        if running.contains_key(&key) {
            // Lost the race to another message: the message goes the normal way after a second look.
            return Ok(Some(p));
        }
        running.insert(
            key.clone(),
            Arc::new(Running {
                done: rx.clone(),
                turn,
            }),
        );
    }
    tokio::spawn(work.run(ctx.arc(), tx, key));
    let done = outcome(rx, deadline).await;
    let res = hand_over(&Agents { ctx, client }, done, p).await;
    drop(first);
    res.map(|()| None)
}

/// The restart's outcome, or `None` once `deadline` passed.
async fn outcome(mut done: watch::Receiver<Option<Done>>, deadline: Instant) -> Option<Done> {
    match tokio::time::timeout_at(deadline, done.wait_for(Option::is_some)).await {
        Ok(Ok(d)) => d.clone(),
        // The restart's task ended without an outcome (it panicked): nothing took the message.
        Ok(Err(_)) => Some(Done::Failed(ApiError::new(
            "internal",
            "the restart onto a newer omp failed; your message was not sent",
        ))),
        Err(_) => None,
    }
}

/// The agent is idle on its bridge.
fn idle(ctx: &Ctx, a: &Agent) -> bool {
    let sid = a.omp.as_ref().and_then(|o| o.session_id.as_deref());
    sid.and_then(|sid| ctx.bridge.by_session(sid))
        .is_some_and(|b| busy(a, &b).is_none())
}

/// The restart of `a` before the message sent to it now, when it qualifies; `moves`: onto omp's
/// new default model, too.
async fn plan(ctx: &Ctx, a: &Agent, moves: Option<Move>) -> Result<Plan, Skip> {
    let session_id = crate::ops::agent::bridge_sid(ctx, &a.id).ok_or(Skip::NoBridge)?;
    let bridge = ctx.bridge.by_session(&session_id);
    let newest = Newest::of(ctx, ctx.state.host_omp().as_ref());
    let mut fresh = judge(ctx, a, bridge.as_ref(), &newest, true)?;
    let moves = follow::startable(moves).await;
    fresh.new_default = moves.as_ref().and_then(|mv| follow::shown_on(a, mv));
    let o = a.omp.as_ref().ok_or(Skip::NotOmp)?;
    let file = session_file(a).ok_or(Skip::NoSession)?.to_owned();
    let pid = o.pid;
    let argv = pid.and_then(super::herdr::cmdline).unwrap_or_default();
    let fast = o.fast;
    let spec = relaunch_spec(ctx, a, moves.as_ref());
    Ok(Plan {
        card: a.clone(),
        fresh,
        session_id,
        file,
        pid,
        argv,
        spec,
        moves,
        fast,
    })
}

/// TeleFlock's launch of `a` again: its name, the model and thinking level it runs now (or `moves`
/// puts it on), its own omp settings and decide-for-me policy (from their stores, else the
/// ledger's copies).
pub(super) fn relaunch_spec(ctx: &Ctx, a: &Agent, moves: Option<&Move>) -> AgentSpec {
    let kept = super::settings_of(ctx, &a.id);
    let own = Store::new(&ctx.paths)
        .get(&ctx.herdr_session, &a.id)
        .map(|r| r.omp)
        .or_else(|| kept.as_ref().map(|k| k.0.clone()))
        .unwrap_or_default();
    let runs = follow::relaunch(
        follow::follows_of(ctx, a).as_ref(),
        follow::Runs::of(a),
        moves,
    );
    AgentSpec {
        name: Some(a.name.clone()),
        kind: "omp".into(),
        model: runs.model,
        thinking: runs.thinking,
        plan: false,
        prompt: None,
        command: None,
        images: Vec::new(),
        role_models: own.role_models,
        fallback_chains: own.fallback_chains,
        auto_answer: crate::autoanswer::own(ctx, &a.id).or_else(|| kept.and_then(|k| k.1)),
        issues: Vec::new(),
    }
}

/// The restart, in a task of its own: it owns the card shown meanwhile and everything it marked,
/// whether or not a prompt still waits for it.
async fn restart(ctx: &Arc<Ctx>, plan: Plan) -> Done {
    let fresh = FreshOmp {
        restarting_since: Some(now_ms()),
        ..plan.fresh.clone()
    };
    ctx.state.restart_began(plan.card.clone(), fresh);
    super::relaunching(&plan.file);
    let done = run(&Live { ctx, plan: &plan }).await;
    super::relaunched(&plan.file);
    settle(ctx, &plan, &done).await;
    ctx.state.restart_ended(&plan.card.id);
    done
}

/// After a restart: the new agent's own settings under its id, fast mode again, what is still
/// older, and the Activity entry.
async fn settle(ctx: &Ctx, plan: &Plan, done: &Done) {
    let (id, name) = (plan.card.id.as_str(), plan.card.name.as_str());
    let now = now_ms();
    match done {
        Done::Restarted { agent_id } => {
            if agent_id != id {
                // herdr gave the pane's new agent another id: what was kept under the old one goes.
                if let Err(e) = Store::new(&ctx.paths).forget(&ctx.herdr_session, id) {
                    warn!(agent = %id, "dropping the restarted agent's old omp settings: {e}");
                }
                crate::autoanswer::forget(ctx, id);
            }
            let bridge = ctx.bridge.by_session(&plan.session_id);
            if plan.fast && bridge.as_ref().is_some_and(|b| !b.state.fast) {
                if let Err(e) = ctx.bridge.set_fast(&plan.session_id, true).await {
                    warn!(agent = %agent_id, "fast mode after a restart: {e}");
                }
            }
            lock(&TRIED).insert(
                plan.file.clone(),
                Tried {
                    omp: plan.fresh.omp_to.clone(),
                    bridge: plan.fresh.bridge_to.clone(),
                    until: None,
                },
            );
            let newest = Newest {
                omp: plan.fresh.omp_to.clone(),
                bridge: plan.fresh.bridge_to.clone(),
            };
            let still = bridge.as_ref().and_then(|b| {
                behind(
                    b.omp_version.as_deref(),
                    Some(b.bridge_version.as_str()),
                    &newest,
                )
            });
            let model = bridge.as_ref().and_then(|b| b.state.model.as_ref());
            let brought = FreshOmp {
                new_default: plan.fresh.new_default.clone().map(|n| follow::named(n, model)),
                ..plan.fresh.clone()
            };
            match still {
                None => ctx.state.record_activity_as(
                    agent_id,
                    name,
                    ActivityKind::Started,
                    restarted_title(&brought),
                    Some(format!("{}, before your message", changes(&brought))),
                ),
                Some(s) => {
                    warn!(agent = %agent_id, still = %changes(&s), "restarted, but it still runs older versions");
                    let runs = s
                        .omp_from
                        .as_ref()
                        .map(|v| format!("omp {v}"))
                        .or(s
                            .bridge_from
                            .as_ref()
                            .map(|v| format!("TeleFlock bridge {v}")))
                        .unwrap_or_default();
                    let detail = format!(
                        "Its pane started {runs} again, not the host's {} (another omp first on its PATH?). TeleFlock does not restart it for this again.",
                        onto(&s)
                    );
                    ctx.state.record_activity_as(
                        agent_id,
                        name,
                        ActivityKind::Error,
                        format!("Restarted, but it still runs {runs}"),
                        Some(detail),
                    );
                }
            }
        }
        Done::Kept { why } => {
            lock(&TRIED).insert(
                plan.file.clone(),
                Tried {
                    omp: plan.fresh.omp_to.clone(),
                    bridge: plan.fresh.bridge_to.clone(),
                    until: Some(now + REFUSED_PAUSE_MS),
                },
            );
            warn!(agent = %id, %why, "not restarted onto a newer omp; the message goes to it as it is");
            ctx.state.record_activity_as(
                id,
                name,
                ActivityKind::Error,
                format!("Not restarted onto {}", onto(&plan.fresh)),
                Some(format!("{why}; your message went to it as it was")),
            );
        }
        Done::Moved => {}
        Done::Failed(e) => {
            warn!(agent = %id, "restarting onto a newer omp failed: {e}");
            if e.code != "internal" && !ctx.state.parked(id).is_some_and(|p| p.ended.is_some()) {
                ctx.state.record_activity_as(
                    id,
                    name,
                    ActivityKind::Error,
                    format!("Restart onto {} incomplete", onto(&plan.fresh)),
                    Some(e.message.clone()),
                );
            }
        }
    }
}

/// The steps against herdr, the bridge and the processes.
struct Live<'a> {
    ctx: &'a Arc<Ctx>,
    plan: &'a Plan,
}

impl Steps for Live<'_> {
    fn busy(&self) -> Option<String> {
        let p = self.plan;
        let Some(a) = self.ctx.state.agent(&p.card.id) else {
            return Some("it left the board".to_owned());
        };
        let Some(b) = self.ctx.bridge.by_session(&p.session_id) else {
            return Some("its TeleFlock link is down".to_owned());
        };
        busy(&a, &b).map(str::to_owned)
    }

    async fn stop(&self) -> Stop {
        match tokio::time::timeout(
            EXIT_ASK,
            self.ctx
                .bridge
                .slash_when_idle(&self.plan.session_id, "/exit"),
        )
        .await
        {
            Ok(Err(e)) if super::never_reached(&e) => Stop::Refused(e.to_string()),
            // Taken, or omp exited before it answered: whether it is gone shows next.
            _ => Stop::Asked,
        }
    }

    async fn gone(&self) -> Gone {
        let deadline = Instant::now() + EXIT_WAIT;
        let p = self.plan;
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let process = p
                .pid
                .is_none_or(|pid| super::ledger::alive(Some(pid), &p.argv) != Some(true));
            let linked = self
                .ctx
                .bridge
                .by_session(&p.session_id)
                .is_some_and(|b| p.pid.is_none_or(|pid| pid == b.pid));
            if process && !linked {
                let free = self
                    .ctx
                    .herdr
                    .agent_get(&p.card.pane_id)
                    .await
                    .map(|g| g.agent.is_none())
                    .unwrap_or(true);
                if free {
                    return Gone::Yes;
                }
            }
            if Instant::now() >= deadline {
                return Gone::Lingers { linked };
            }
        }
    }

    async fn start(&self) -> Result<String, ApiError> {
        let p = self.plan;
        let ctx: &Ctx = self.ctx;
        // herdr releases the name of an agent whose omp exited a moment after its pane is free (the
        // lab saw `agent_name_taken` right after the exit): the same name again for a while.
        let deadline = Instant::now() + NAME_WAIT;
        let first = loop {
            let tried = start_agent(
                ctx,
                LaunchPane::New(p.card.pane_id.clone()),
                &p.spec,
                Some(SessionArg::Resume(&p.file)),
            )
            .await;
            match tried {
                Err(e)
                    if e.message.starts_with(tf_herdr::code::AGENT_NAME_TAKEN)
                        && Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
                other => break other,
            }
        };
        let started = match first {
            // Another live agent took its name meanwhile.
            Err(e) if e.message.starts_with(tf_herdr::code::AGENT_NAME_TAKEN) => {
                let taken: Vec<String> = ctx
                    .state
                    .snapshot()
                    .agents
                    .into_iter()
                    .map(|x| x.name)
                    .collect();
                let spec = AgentSpec {
                    name: Some(derive_handle(&p.card.name, &taken)),
                    ..p.spec.clone()
                };
                start_agent(
                    ctx,
                    LaunchPane::New(p.card.pane_id.clone()),
                    &spec,
                    Some(SessionArg::Resume(&p.file)),
                )
                .await?
            }
            other => other?,
        };
        if let Some(mv) = &p.moves {
            follow::restarted(ctx, &p.card, mv);
        }
        Ok(started.agent_id.unwrap_or_else(|| p.card.id.clone()))
    }

    async fn live(&self, agent_id: &str) -> bool {
        super::wait_live_until(
            self.ctx,
            agent_id,
            Some(&self.plan.session_id),
            Instant::now() + LIVE_WAIT,
        )
        .await
        .is_some()
    }

    fn ended(&self, why: &str) {
        super::fresh_failed(self.ctx, &self.plan.card, &onto(&self.plan.fresh), why);
    }
}

/// Messages go to live agents as `agent.prompt` hands them over.
struct Agents<'a> {
    ctx: &'a Ctx,
    client: &'a ClientHandle,
}

impl Deliver for Agents<'_> {
    async fn deliver(&self, p: PromptParams) -> Result<(), ApiError> {
        crate::ops::agent::deliver(self.ctx, p, self.client).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    use tf_proto::methods::Delivery;
    use tf_proto::model::QueueInfo;

    fn newest(omp: &str, bridge: &str) -> Newest {
        Newest {
            omp: Some(omp.into()),
            bridge: Some(bridge.into()),
        }
    }

    #[test]
    fn only_older_versions_are_behind() {
        let host = newest("19.7.0", "2.10.0");
        let f = behind(Some("19.5.1"), Some("2.9.1"), &host).unwrap();
        assert_eq!(
            (f.omp_from.as_deref(), f.omp_to.as_deref()),
            (Some("19.5.1"), Some("19.7.0"))
        );
        assert_eq!(
            (f.bridge_from.as_deref(), f.bridge_to.as_deref()),
            (Some("2.9.1"), Some("2.10.0")),
            "2.10 is newer than 2.9: semver, not text"
        );
        // One axis alone.
        let f = behind(Some("19.7.0"), Some("2.9.1"), &host).unwrap();
        assert_eq!((f.omp_from, f.omp_to), (None, None));
        assert_eq!(f.bridge_to.as_deref(), Some("2.10.0"));
        let f = behind(Some("omp/19.6.3"), Some("2.10.0"), &host).unwrap();
        assert_eq!((f.omp_to.as_deref(), f.bridge_to), (Some("19.7.0"), None));
        // Current, newer (a dev build), unreadable or unknown: nothing.
        assert_eq!(behind(Some("19.7.0"), Some("2.10.0"), &host), None);
        assert_eq!(behind(Some("19.8.0"), Some("2.11.0"), &host), None);
        assert_eq!(behind(None, Some("garbage"), &host), None);
        assert_eq!(
            behind(Some("19.5.1"), Some("2.9.1"), &Newest::default()),
            None,
            "the host's omp is unknown or below TeleFlock's minimum"
        );
        // A pre-release of the shipped bridge is older than the release.
        assert!(behind(None, Some("2.10.0-dev.1"), &host).is_some());
    }

    #[test]
    fn the_shipped_bridge_is_read_from_the_deployed_file_when_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let ext = dir.path().join("teleflock-bridge.ts");
        std::fs::write(
            &ext,
            "// TeleFlock companion extension\nconst BRIDGE_VERSION = \"2.9.1\";\n",
        )
        .unwrap();
        assert_eq!(shipped_bridge(&ext).as_deref(), Some("2.9.1"));
        std::fs::write(
            &ext,
            "// TeleFlock companion extension, newer\nconst BRIDGE_VERSION = \"2.10.0\";\n",
        )
        .unwrap();
        assert_eq!(shipped_bridge(&ext).as_deref(), Some("2.10.0"));
        std::fs::write(&ext, "nothing here\n").unwrap();
        assert_eq!(shipped_bridge(&ext), None);
        assert_eq!(shipped_bridge(&dir.path().join("missing.ts")), None);
    }

    fn agent() -> Agent {
        serde_json::from_value(serde_json::json!({
            "id": "t1", "name": "fixer", "kind": "omp", "paneId": "w1:p1", "tabId": "w1:t1", "workspaceId": "w1",
            "state": "idle", "stateSince": 0, "column": "review", "archived": false, "turns": 3, "title": "Fix it",
            "live": {"streaming": false, "thinking": false},
            "omp": {"sessionId": "s1", "sessionFile": "/s/s1.jsonl", "pid": 4242, "link": "live", "bridge": true, "fast": false,
                    "mode": "normal", "queue": {"steering": [], "followUp": []}}
        }))
        .unwrap()
    }

    fn bridge(omp: &str, bridge: &str) -> BridgeSession {
        BridgeSession {
            pid: 4242,
            session_id: "s1".into(),
            session_file: Some("/s/s1.jsonl".into()),
            cwd: "/w".into(),
            omp_version: Some(omp.into()),
            bridge_version: bridge.into(),
            tui: true,
            state: crate::bridge::CtlState::default(),
            connected_at: 0,
            caps: Default::default(),
            jobs: None,
            browser_request: None,
            mesh: None,
            conn: 1,
        }
    }

    fn facts<'a>(a: &'a Agent, b: Option<&'a BridgeSession>, host: &'a Newest) -> Facts<'a> {
        Facts {
            agent: a,
            bridge: b,
            ours: true,
            file: true,
            enabled: true,
            newest: host,
            tried: None,
            now: 1_000,
        }
    }

    #[test]
    fn an_idle_agent_teleflock_launched_restarts_onto_what_is_newer() {
        let (a, b, host) = (
            agent(),
            bridge("19.5.1", "2.9.1"),
            newest("19.7.0", "2.10.0"),
        );
        let f = eligible(&facts(&a, Some(&b), &host)).unwrap();
        assert_eq!(
            (
                f.omp_to.as_deref(),
                f.bridge_to.as_deref(),
                f.restarting_since
            ),
            (Some("19.7.0"), Some("2.10.0"), None)
        );
        assert_eq!(onto(&f), "omp 19.7.0 and TeleFlock bridge 2.10.0");
        assert_eq!(restarted_title(&f), "Restarted on omp 19.7.0");
        assert_eq!(
            changes(&f),
            "omp 19.5.1 → 19.7.0 · TeleFlock bridge 2.9.1 → 2.10.0"
        );
    }

    #[test]
    fn what_keeps_an_agent_from_restarting() {
        let (a, b, host) = (
            agent(),
            bridge("19.5.1", "2.9.1"),
            newest("19.7.0", "2.10.0"),
        );
        let skip = |f: Facts| eligible(&f).unwrap_err();
        assert_eq!(
            skip(Facts {
                enabled: false,
                ..facts(&a, Some(&b), &host)
            }),
            Skip::Off
        );
        assert_eq!(skip(facts(&a, None, &host)), Skip::NoBridge);
        assert_eq!(
            skip(Facts {
                ours: false,
                ..facts(&a, Some(&b), &host)
            }),
            Skip::NotOurs
        );
        assert_eq!(
            skip(Facts {
                file: false,
                ..facts(&a, Some(&b), &host)
            }),
            Skip::NoSession
        );
        let current = bridge("19.7.0", "2.10.0");
        assert_eq!(skip(facts(&a, Some(&current), &host)), Skip::Current);
        let mut other = a.clone();
        other.kind = "claude".into();
        assert_eq!(skip(facts(&other, Some(&b), &host)), Skip::NotOmp);
        let mut parked = a.clone();
        parked.parked = Some(tf_proto::model::Parked {
            at: 1,
            session_file: "/s/s1.jsonl".into(),
            worktree: None,
            moved: None,
            ended: None,
        });
        assert_eq!(skip(facts(&parked, Some(&b), &host)), Skip::NotOmp);
        let mut unlinked = a.clone();
        unlinked.omp.as_mut().unwrap().link = LinkState::Connecting;
        assert_eq!(skip(facts(&unlinked, Some(&b), &host)), Skip::NoBridge);
        // States a restart would not carry over.
        let mut plan = a.clone();
        plan.omp.as_mut().unwrap().mode = OmpMode::PlanPaused;
        assert_eq!(
            skip(facts(&plan, Some(&b), &host)),
            Skip::Keeps("plan mode")
        );
        let mut goal = a.clone();
        goal.omp.as_mut().unwrap().goal = Some(tf_proto::model::GoalInfo {
            objective: "ship".into(),
            status: "paused".into(),
            tokens_used: None,
            budget: None,
        });
        assert_eq!(skip(facts(&goal, Some(&b), &host)), Skip::Keeps("a goal"));
        let mut lent = a.clone();
        lent.browser = Some(tf_proto::browser::AgentBrowser {
            request: None,
            attached: Some(tf_proto::browser::BrowserLent {
                device: "laptop".into(),
                since: 1,
                scope: tf_proto::browser::BrowserScope::Session,
            }),
        });
        assert_eq!(
            skip(facts(&lent, Some(&b), &host)),
            Skip::Keeps("the browser it drives")
        );
    }

    #[test]
    fn a_busy_agent_takes_the_message_the_normal_way_but_its_card_still_says_so() {
        let (a, b, host) = (
            agent(),
            bridge("19.5.1", "2.9.1"),
            newest("19.7.0", "2.10.0"),
        );
        let check = |a: &Agent, b: &BridgeSession| {
            assert!(
                card(&facts(a, Some(b), &host)).is_ok(),
                "the card says sending restarts it"
            );
            match eligible(&facts(a, Some(b), &host)) {
                Err(Skip::Busy(why)) => why,
                other => panic!("busy expected, got {other:?}"),
            }
        };
        let mut working = a.clone();
        working.state = HerdrState::Working;
        assert_eq!(check(&working, &b), "it is in a turn");
        let mut streaming = a.clone();
        streaming.live.streaming = true;
        assert_eq!(check(&streaming, &b), "it is in a turn");
        let mut turn = a.clone();
        turn.omp.as_mut().unwrap().turn_started_at = Some(5);
        assert_eq!(check(&turn, &b), "it is in a turn");
        let mut not_idle = b.clone();
        not_idle.state.idle = false;
        assert_eq!(check(&a, &not_idle), "it is in a turn");
        let mut review = b.clone();
        review.state.plan_review = Some(crate::bridge::PlanReviewInfo {
            review_id: "r1".into(),
            title: None,
            plan_path: None,
            content: String::new(),
            choices: vec![],
            tiers: vec![],
        });
        assert_eq!(check(&a, &review), "it waits for an answer");
        let mut waits = b.clone();
        waits.state.user_wait = Some(crate::bridge::UserWaitInfo {
            since: 1,
            text: None,
        });
        assert_eq!(check(&a, &waits), "it waits for an answer");
        let mut subs = a.clone();
        subs.omp.as_mut().unwrap().subagents = Some(tf_proto::model::SubagentSummary {
            live: 1,
            total: 2,
            completion_pct: None,
        });
        assert_eq!(check(&subs, &b), "its subagents run");
        let mut jobs = b.clone();
        jobs.jobs = Some(tf_proto::JobsSummary {
            running: 1,
            recent: 0,
            waiting: false,
            glance: None,
            glance_job: None,
        });
        assert_eq!(check(&a, &jobs), "its background jobs run");
        let mut queued = a.clone();
        queued.omp.as_mut().unwrap().queue = QueueInfo {
            steering: vec![],
            follow_up: vec!["later".into()],
            after_reload: None,
        };
        assert_eq!(check(&queued, &b), "messages are queued");
        let mut retry = a.clone();
        retry.omp.as_mut().unwrap().retry = Some(tf_proto::model::RetryWait {
            kind: tf_proto::model::RetryKind::RateLimit,
            attempt: 1,
            max_attempts: 3,
            since: 1,
            retry_at: 2,
            error: "429".into(),
        });
        assert_eq!(check(&retry, &b), "omp waits to retry");
        // `done` is herdr's idle not yet seen in a terminal: idle.
        let mut done = a.clone();
        done.state = HerdrState::Done;
        assert!(eligible(&facts(&done, Some(&b), &host)).is_ok());
    }

    #[test]
    fn a_restart_that_did_not_help_is_not_tried_again_for_the_same_versions() {
        let (a, b, host) = (
            agent(),
            bridge("19.5.1", "2.10.0"),
            newest("19.7.0", "2.10.0"),
        );
        let done = Tried {
            omp: Some("19.7.0".into()),
            bridge: Some("2.10.0".into()),
            until: None,
        };
        assert_eq!(
            eligible(&Facts {
                tried: Some(&done),
                ..facts(&a, Some(&b), &host)
            }),
            Err(Skip::Tried),
            "still on 19.5.1 after a restart onto 19.7.0"
        );
        // The host has an even newer omp now: worth a try.
        let newer = newest("19.8.0", "2.10.0");
        assert!(
            eligible(&Facts {
                tried: Some(&done),
                ..facts(&a, Some(&b), &newer)
            })
            .is_ok()
        );
        // A refusal pauses it for a while only.
        let paused = Tried {
            until: Some(2_000),
            ..done.clone()
        };
        assert_eq!(
            eligible(&Facts {
                tried: Some(&paused),
                now: 1_999,
                ..facts(&a, Some(&b), &host)
            }),
            Err(Skip::Tried)
        );
        assert!(
            eligible(&Facts {
                tried: Some(&paused),
                now: 2_000,
                ..facts(&a, Some(&b), &host)
            })
            .is_ok()
        );
    }

    #[test]
    fn the_card_waits_as_it_was_while_its_omp_starts_again() {
        let mut a = agent();
        a.live.streaming = true;
        a.state = HerdrState::Done;
        let fresh = FreshOmp {
            omp_from: Some("19.5.1".into()),
            omp_to: Some("19.7.0".into()),
            bridge_from: None,
            bridge_to: None,
            new_default: None,
            restarting_since: Some(77),
        };
        let p = placeholder(&a, &fresh);
        let o = p.omp.as_ref().unwrap();
        assert_eq!(
            (
                p.id.as_str(),
                p.name.as_str(),
                p.column,
                p.pane_id.as_str(),
                p.title.as_str()
            ),
            ("t1", "fixer", a.column, "w1:p1", "Fix it")
        );
        assert_eq!(
            (
                p.state,
                p.live.streaming,
                o.pid,
                o.link,
                o.link_reason,
                o.link_since
            ),
            (
                HerdrState::Idle,
                false,
                None,
                LinkState::Connecting,
                Some(LinkReason::Starting),
                Some(77)
            )
        );
        assert_eq!(o.session_file.as_deref(), Some("/s/s1.jsonl"));
        assert_eq!(o.fresh.as_ref(), Some(&fresh));
        assert_eq!(
            o.link_error.as_deref(),
            Some("TeleFlock is restarting it onto omp 19.7.0.")
        );
    }

    /// Steps that answer from a script and record what ran.
    #[derive(Default)]
    struct Script {
        busy: Option<String>,
        stop: Option<Stop>,
        gone: Option<Gone>,
        start: Option<Result<String, ApiError>>,
        live: bool,
        calls: RefCell<Vec<String>>,
    }

    impl Steps for Script {
        fn busy(&self) -> Option<String> {
            self.calls.borrow_mut().push("busy".into());
            self.busy.clone()
        }
        async fn stop(&self) -> Stop {
            self.calls.borrow_mut().push("stop".into());
            self.stop.clone().unwrap_or(Stop::Asked)
        }
        async fn gone(&self) -> Gone {
            self.calls.borrow_mut().push("gone".into());
            self.gone.unwrap_or(Gone::Yes)
        }
        async fn start(&self) -> Result<String, ApiError> {
            self.calls.borrow_mut().push("start".into());
            self.start.clone().unwrap_or_else(|| Ok("t1".into()))
        }
        async fn live(&self, agent_id: &str) -> bool {
            self.calls.borrow_mut().push(format!("live {agent_id}"));
            self.live
        }
        fn ended(&self, why: &str) {
            self.calls.borrow_mut().push(format!("ended: {why}"));
        }
    }

    fn calls(s: &Script) -> Vec<String> {
        s.calls.borrow().clone()
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_restart_stops_waits_starts_and_waits_for_the_link() {
        let s = Script {
            live: true,
            ..Default::default()
        };
        assert_eq!(
            run(&s).await,
            Done::Restarted {
                agent_id: "t1".into()
            }
        );
        assert_eq!(calls(&s), ["busy", "stop", "gone", "start", "live t1"]);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_turn_that_started_since_the_plan_keeps_the_agent_and_sends_no_exit() {
        let s = Script {
            busy: Some("it is in a turn".into()),
            live: true,
            ..Default::default()
        };
        assert_eq!(
            run(&s).await,
            Done::Kept {
                why: "it is in a turn".into()
            }
        );
        assert_eq!(calls(&s), ["busy"], "no /exit");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_omp_that_does_not_stop_keeps_the_agent_as_it_is() {
        let s = Script {
            stop: Some(Stop::Refused("bridge slash failed (busy)".into())),
            live: true,
            ..Default::default()
        };
        assert_eq!(
            run(&s).await,
            Done::Kept {
                why: "bridge slash failed (busy)".into()
            }
        );
        assert_eq!(calls(&s), ["busy", "stop"], "nothing started");
        let s = Script {
            gone: Some(Gone::Lingers { linked: true }),
            live: true,
            ..Default::default()
        };
        assert!(matches!(run(&s).await, Done::Kept { .. }));
        assert_eq!(calls(&s), ["busy", "stop", "gone"]);
        // Half gone (its bridge left, the process did not): nobody can take the message, and no
        // second omp starts beside it.
        let s = Script {
            gone: Some(Gone::Lingers { linked: false }),
            live: true,
            ..Default::default()
        };
        assert!(matches!(run(&s).await, Done::Failed(e) if e.code == "busy"));
        assert_eq!(calls(&s), ["busy", "stop", "gone"]);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_start_ends_the_card_and_a_missing_link_does_not() {
        let s = Script {
            start: Some(Err(ApiError::new("busy", "pane busy"))),
            live: true,
            ..Default::default()
        };
        let Done::Failed(e) = run(&s).await else {
            panic!("failed expected")
        };
        assert!(
            e.message.contains("pane busy")
                && e.hint.as_deref().is_some_and(|h| h.contains("Continue")),
            "{e:?}"
        );
        assert_eq!(
            calls(&s),
            ["busy", "stop", "gone", "start", "ended: pane busy"]
        );
        let s = Script {
            live: false,
            ..Default::default()
        };
        assert!(matches!(run(&s).await, Done::Failed(e) if e.code == "not_connected"));
        assert_eq!(
            calls(&s),
            ["busy", "stop", "gone", "start", "live t1"],
            "omp runs: its card is live, not ended"
        );
    }

    /// Counts what is handed over.
    #[derive(Default)]
    struct Inbox {
        got: RefCell<Vec<(String, String, usize)>>,
        fails: bool,
    }

    impl Deliver for Inbox {
        async fn deliver(&self, p: PromptParams) -> Result<(), ApiError> {
            self.got
                .borrow_mut()
                .push((p.agent_id, p.text, p.images.len()));
            if self.fails {
                Err(ApiError::new("not_connected", "gone"))
            } else {
                Ok(())
            }
        }
    }

    fn message() -> PromptParams {
        let image = tf_proto::methods::ImageInput {
            mime: "image/png".into(),
            data: "iVBORw0KGgo=".into(),
        };
        PromptParams {
            agent_id: "t1".into(),
            text: "go on".into(),
            images: vec![image],
            delivery: Delivery::Auto,
            send_id: None,
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_message_is_handed_over_once_or_left_with_the_sender() {
        let one = |inbox: &Inbox| inbox.got.borrow().clone();
        // Restarted (herdr may name the new agent otherwise): once, to the new omp, with its images.
        let inbox = Inbox::default();
        hand_over(
            &inbox,
            Some(Done::Restarted {
                agent_id: "t9".into(),
            }),
            message(),
        )
        .await
        .unwrap();
        assert_eq!(one(&inbox), [("t9".to_string(), "go on".to_string(), 1)]);
        // The old omp never stopped: once, to it.
        let inbox = Inbox::default();
        hand_over(
            &inbox,
            Some(Done::Kept {
                why: "refused".into(),
            }),
            message(),
        )
        .await
        .unwrap();
        assert_eq!(one(&inbox), [("t1".to_string(), "go on".to_string(), 1)]);
        // Failed or too slow: never, and an error the app keeps the draft for.
        let inbox = Inbox::default();
        let e = hand_over(
            &inbox,
            Some(Done::Failed(ApiError::new("busy", "x"))),
            message(),
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, "busy");
        let e = hand_over(&inbox, None, message()).await.unwrap_err();
        assert!(e.message.contains("not sent"));
        assert!(one(&inbox).is_empty());
        // A delivery that fails is reported as it is, not tried again.
        let inbox = Inbox {
            fails: true,
            ..Default::default()
        };
        assert!(
            hand_over(
                &inbox,
                Some(Done::Restarted {
                    agent_id: "t1".into()
                }),
                message()
            )
            .await
            .is_err()
        );
        assert_eq!(one(&inbox).len(), 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_prompt_waits_for_the_outcome_and_gives_up_in_time() {
        let (tx, rx) = watch::channel(None);
        let later = tokio::spawn(outcome(rx.clone(), Instant::now() + Duration::from_secs(5)));
        tx.send(Some(Done::Kept { why: "x".into() })).unwrap();
        assert_eq!(later.await.unwrap(), Some(Done::Kept { why: "x".into() }));
        let (_tx, rx) = watch::channel::<Option<Done>>(None);
        assert_eq!(
            outcome(rx, Instant::now() + Duration::from_millis(50)).await,
            None,
            "deadline passed"
        );
        let (tx, rx) = watch::channel::<Option<Done>>(None);
        drop(tx);
        assert!(
            matches!(
                outcome(rx, Instant::now() + Duration::from_secs(5)).await,
                Some(Done::Failed(_))
            ),
            "the restart's task is gone"
        );
    }
}
