//! Brings config changes into running omp sessions through the companion extension's `slash` op,
//! in every interactive session a change concerns: at once when the session is idle, else once it
//! is (a reload mid-turn would cut its in-flight MCP calls). Idle means the session's turn is over
//! **and** none of its subagents runs: they share the session's MCP manager. Sessions without a
//! bridge (or not interactive) are counted as needing a restart.
//!
//! - MCP changes ([`Reload::Mcp`]): omp has no MCP config watcher, so hostd runs omp's own
//!   `/mcp reload` (disconnect, rediscover, reconnect, refresh the session's tools).
//! - Skill and plugin changes ([`Reload::Plugins`], architecture §3.26): omp's `/reload keep`
//!   (`/reload-plugins` before omp 19.7.1: plugin roots, skills, slash commands, task agents,
//!   capabilities, and the MCP servers again, a superset of `/mcp reload`, the prompt cache kept).
//!   One waiter per busy session runs the strongest command any change asked it for.
//!
//! A reload can hold messages for its session's agent ([`Held`]: a failed MCP call's "Tell the
//! agent to retry" while the reload waits for the turn, `mcp.reloadSession {followUp}`), sent once
//! it ran. They show in the session's queue (`QueueInfo::after_reload`) and are dropped, the reload
//! staying, when the user stops the agent, marks it done, pulls one back or prompts it
//! ([`drop_held`], [`pull_back`]), or after [`HELD_LIMIT`]; right before one goes, its agent is
//! looked at again ([`may_go`]).

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, Weak};
use std::time::Duration;

use tf_proto::methods::Delivery;
use tf_proto::session::SubagentStatus;
use tf_proto::{ApiError, McpReload, McpSessionReload};
use tokio::sync::broadcast::error::RecvError;
use tokio::time::Instant;

use crate::bridge::{BridgeEvent, BridgeHandle, BridgeSession};
use crate::clients::ClientHandle;
use crate::omp::OmpHandle;
use crate::ops::Ctx;

/// What a reload runs in a session (ordered: a later kind includes the earlier ones).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reload {
    /// `/mcp reload`.
    Mcp,
    /// `/reload keep` (`/reload-plugins` before omp 19.7.1), which reloads the MCP servers too.
    Plugins,
}

/// The omp that replaced `/reload-plugins` with `/reload keep` (the same reload, the prompt cache kept).
const RELOAD_KEEP_SINCE: (u32, u32, u32) = (19, 7, 1);

impl Reload {
    /// The command for a session on omp `omp_version` (its bridge's hello): each spelling of the
    /// plugins reload would reach the other omp's model as a prompt. An omp that reports no version
    /// predates 19.7.1.
    pub fn command(self, omp_version: Option<&str>) -> &'static str {
        match self {
            Reload::Mcp => "/mcp reload",
            Reload::Plugins if omp_version.and_then(crate::ops::host::parse_version).is_some_and(|v| v >= RELOAD_KEEP_SINCE) => "/reload keep",
            Reload::Plugins => "/reload-plugins",
        }
    }

    /// Whether a project change in `folder` reaches a session started in `cwd`: omp reads a
    /// project's `mcp.json` from the session's folder exactly, its skills and plugins from the
    /// nearest project `.omp/` at or above the session's folder.
    fn concerns(self, cwd: &str, folder: &Path) -> bool {
        match self {
            Reload::Mcp => same_folder(cwd, folder),
            Reload::Plugins => inside_folder(cwd, folder),
        }
    }
}

/// A queued reload gives up when the session stays busy this long.
const QUEUE_LIMIT: Duration = Duration::from_secs(2 * 60 * 60);
/// A message a reload holds is dropped when it hasn't gone this long after it was asked for: a
/// retry asked for longer ago no longer fits what the agent has done since.
pub const HELD_LIMIT: Duration = Duration::from_secs(15 * 60);
/// How often a queued reload looks again while only subagents keep the session busy (their end
/// is no bridge event).
const SUBAGENT_POLL: Duration = if cfg!(test) { Duration::from_millis(50) } else { Duration::from_secs(2) };

/// Whether subagents of the omp session (by id) still run.
pub type SubagentsRunning = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// A reload waiting for its session to be idle: one waiter per session; `asks` counts the changes
/// that asked for it (one arriving while the waiter reloads gets a reload of its own), `what` is
/// the strongest kind asked for since the waiter last reloaded, `held` the messages to send once it
/// did, in the order they were asked for.
struct Queued {
    waiter: u64,
    asks: u64,
    what: Reload,
    held: Vec<Held>,
}

/// A message for a session's agent, sent once the session's reload ran (`mcp.reloadSession
/// {followUp}`): for which agent, from which device, and until when it may still go.
pub struct Held {
    id: u64,
    text: String,
    agent_id: String,
    /// The device that asked: the agent's transcript names it as the message's author.
    device: String,
    until: Instant,
    /// The board the agent is on (its herdr session's context).
    ctx: Weak<Ctx>,
}

impl Held {
    /// `text` for `agent_id`, asked for now by `client`, that may go for `limit`.
    pub fn new(ctx: &Ctx, agent_id: &str, text: String, client: &ClientHandle, limit: Duration) -> Held {
        Held {
            id: HELD_IDS.fetch_add(1, Ordering::Relaxed),
            text,
            agent_id: agent_id.to_owned(),
            device: client.info().device.clone(),
            until: Instant::now() + limit,
            ctx: Arc::downgrade(&ctx.arc()),
        }
    }
}

static QUEUED: LazyLock<Mutex<HashMap<String, Queued>>> = LazyLock::new(Default::default);
static WAITERS: AtomicU64 = AtomicU64::new(0);
static HELD_IDS: AtomicU64 = AtomicU64::new(0);

fn queued() -> MutexGuard<'static, HashMap<String, Queued>> {
    QUEUED.lock().unwrap_or_else(|p| p.into_inner())
}

/// Whether `session_cwd` is `folder` (omp's project config is `<cwd>/.omp/mcp.json`: exactly the
/// session's folder, not a parent).
pub fn same_folder(session_cwd: &str, folder: &Path) -> bool {
    let a = std::fs::canonicalize(session_cwd).unwrap_or_else(|_| session_cwd.into());
    let b = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    a == b
}

/// Whether `session_cwd` is `folder` or inside it.
fn inside_folder(session_cwd: &str, folder: &Path) -> bool {
    let a = std::fs::canonicalize(session_cwd).unwrap_or_else(|_| session_cwd.into());
    let b = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    a.starts_with(&b)
}

fn concerned(s: &BridgeSession, folder: Option<&Path>, what: Reload) -> bool {
    folder.is_none_or(|f| what.concerns(&s.cwd, f))
}

/// Running interactive sessions `/mcp reload` reaches (`folder`: those started there).
pub fn reachable(bridge: &BridgeHandle, folder: Option<&Path>) -> u32 {
    bridge.sessions().iter().filter(|s| s.tui && concerned(s, folder, Reload::Mcp)).count() as u32
}

/// Subagents running in hostd's replica of the session.
fn subagents_running(omp: &OmpHandle) -> SubagentsRunning {
    let omp = omp.clone();
    Arc::new(move |session_id| {
        omp.session(session_id).is_some_and(|s| s.lock().replica.meta().subagents.iter().any(|a| a.status == SubagentStatus::Running))
    })
}

/// Reloads the MCP servers of every running session `folder` concerns (absent: all of them).
pub async fn reload(ctx: &Ctx, folder: Option<&Path>) -> McpReload {
    reload_with(ctx, folder, Reload::Mcp).await
}

/// Reloads skills, commands, agents and MCP servers (`/reload keep`, `/reload-plugins` before omp
/// 19.7.1) of every running session `folder` concerns (absent: all of them).
pub async fn reload_plugins(ctx: &Ctx, folder: Option<&Path>) -> McpReload {
    reload_with(ctx, folder, Reload::Plugins).await
}

async fn reload_with(ctx: &Ctx, folder: Option<&Path>, what: Reload) -> McpReload {
    let mut out = reload_bridged(&ctx.bridge, folder, what, &subagents_running(&ctx.omp)).await;
    // omp agents on the board whose session has no bridge: only a restart brings the change.
    let state = ctx.state.snapshot();
    for a in &state.agents {
        let running = a.kind == "omp" && a.parked.is_none() && !a.pane_id.is_empty();
        let here = folder.is_none_or(|f| a.cwd.as_deref().is_some_and(|c| what.concerns(c, f)));
        if running && here && !ctx.state.omp_session_of(&a.id).is_some_and(|sid| ctx.bridge.is_connected(&sid)) {
            out.restart_needed += 1;
        }
    }
    if out.reloaded + out.queued + out.restart_needed > 0 || !out.errors.is_empty() {
        tracing::info!(reload = ?what, reloaded = out.reloaded, queued = out.queued, restart_needed = out.restart_needed, errors = out.errors.len(), "session reload");
    }
    out
}

/// omp's `/mcp reload` in one agent's session (`mcp.reloadSession`, the fix a failed MCP call
/// offers): at once when the session is idle, else once it is; then `follow_up`, if any (the
/// call's "Tell the agent to retry" while the reload waits: it must not reach the agent first),
/// from `client`'s device.
pub async fn reload_session(ctx: &Ctx, agent_id: &str, follow_up: Option<String>, client: &ClientHandle) -> Result<McpSessionReload, ApiError> {
    crate::ops::agent::omp_agent(ctx, agent_id)?;
    let sid = crate::ops::agent::bridge_sid(ctx, agent_id).ok_or_else(|| {
        ApiError::new("unsupported", "Reloading MCP in a session needs the TeleFlock bridge extension in it").with_hint("Restart the agent from TeleFlock: its session then picks the servers up anew")
    })?;
    let held = follow_up.filter(|t| !t.trim().is_empty()).map(|text| Held::new(ctx, agent_id, text, client, HELD_LIMIT));
    if held.is_some() {
        // The user asked the agent for something, as a prompt does: plans waiting to go on make way.
        crate::limit_resume::intervened(ctx, agent_id, "prompted");
        crate::restart::intervened(ctx, agent_id);
    }
    let now = reload_one(&ctx.bridge, &sid, Reload::Mcp, &subagents_running(&ctx.omp), held).await?;
    tracing::info!(session = %sid, now, "session MCP reload");
    Ok(McpSessionReload { now })
}

/// Reloads session `session_id` now (`true`) when it is idle, else once it is (`false`); then
/// sends `held`.
async fn reload_one(bridge: &BridgeHandle, session_id: &str, what: Reload, subagents: &SubagentsRunning, held: Option<Held>) -> Result<bool, ApiError> {
    let s = bridge.by_session(session_id).ok_or_else(|| ApiError::new("not_connected", "the session's TeleFlock bridge is not connected"))?;
    match reloads_now(&s, subagents) {
        None => Err(ApiError::new("unsupported", "This omp session is not interactive: it picks MCP changes up when it restarts")),
        Some(true) => {
            bridge.slash(session_id, what.command(s.omp_version.as_deref())).await.map_err(ApiError::from)?;
            if let Some(h) = held {
                send_held(bridge, session_id, &h).await?;
            }
            Ok(true)
        }
        Some(false) => {
            queue_with(bridge.clone(), session_id.to_owned(), what, subagents.clone(), held);
            Ok(false)
        }
    }
}

/// Sends a held message after its session's reload ran: a follow-up, so a turn that began meanwhile
/// is never steered (idle, it starts a turn of its own); only while it may still go ([`may_go`]).
async fn send_held(bridge: &BridgeHandle, session_id: &str, h: &Held) -> Result<(), ApiError> {
    if Instant::now() >= h.until {
        return Err(ApiError::new("expired", format!("it was asked for over {} minutes ago", HELD_LIMIT.as_secs() / 60)));
    }
    let ctx = h.ctx.upgrade().ok_or_else(|| ApiError::new("not_connected", "the agent's board is gone"))?;
    may_go(&ctx, &h.agent_id, session_id)?;
    // As `agent.prompt` does: the transcript names the device that asked.
    if let Some(s) = ctx.omp.session(session_id) {
        s.expect_prompt(&h.text, &h.device);
    }
    bridge.prompt(session_id, &h.text, &[], Delivery::FollowUp, crate::bridge::TUI).await.map(drop).map_err(ApiError::from)
}

/// Whether a held message may still go to `agent_id` in session `session_id`, looked at right
/// before it goes: the agent is on the board with that session, the user isn't done with it (not
/// parked or marked done) and it isn't being restarted onto a newer omp, as `agent.prompt` and
/// the auto-send look before sending.
fn may_go(ctx: &Ctx, agent_id: &str, session_id: &str) -> Result<(), ApiError> {
    let a = ctx.state.agent(agent_id).ok_or_else(|| ApiError::new("not_found", format!("no agent `{agent_id}`")))?;
    if a.parked.is_some() || a.archived {
        return Err(ApiError::new("parked", format!("{} is done: nothing is sent to it by itself", a.name)));
    }
    if ctx.state.restarting(agent_id) {
        return Err(ApiError::new("busy", format!("{} is restarting onto a newer omp", a.name)));
    }
    if crate::ops::agent::bridge_sid(ctx, agent_id).as_deref() != Some(session_id) {
        return Err(ApiError::new("not_connected", format!("{} runs another session now", a.name)));
    }
    Ok(())
}

/// The messages session `session_id`'s reload holds, as its queue shows them
/// (`QueueInfo::after_reload`), published through `ctx`.
fn show(ctx: &Weak<Ctx>, session_id: &str) {
    let Some(ctx) = ctx.upgrade() else { return };
    let texts: Vec<String> = queued().get(session_id).map(|e| e.held.iter().map(|h| h.text.clone()).collect()).unwrap_or_default();
    if let Some(s) = ctx.omp.session(session_id) {
        s.set_after_reload(texts);
    }
}

/// Takes the held messages of session `session_id` that `pick` chooses out of its reload's queue.
fn take(session_id: &str, mut pick: impl FnMut(&Held) -> bool) -> Vec<Held> {
    let mut q = queued();
    let Some(e) = q.get_mut(session_id) else { return Vec::new() };
    let (taken, kept) = std::mem::take(&mut e.held).into_iter().partition(|h| pick(h));
    e.held = kept;
    taken
}

/// The sessions `agent_id` may hold messages in: its own, as the board and its bridge know it.
fn sessions_of(ctx: &Ctx, agent_id: &str) -> Vec<String> {
    let mut out: Vec<String> = ctx.state.omp_session_of(agent_id).into_iter().collect();
    out.extend(crate::ops::agent::bridge_sid(ctx, agent_id).filter(|s| !out.contains(s)));
    out
}

/// Drops the messages reloads hold for `agent_id` (the reloads stay): the user stopped it, marked
/// it done or sent it something else (`why`). How many went.
pub fn drop_held(ctx: &Ctx, agent_id: &str, why: &str) -> usize {
    let mut dropped = 0;
    for sid in sessions_of(ctx, agent_id) {
        let gone = take(&sid, |h| h.agent_id == agent_id);
        if let Some(h) = gone.first() {
            show(&h.ctx, &sid);
            tracing::info!(agent = agent_id, session = %sid, dropped = gone.len(), "messages held for an MCP reload dropped: {why}");
        }
        dropped += gone.len();
    }
    dropped
}

/// Pulls the newest message a reload holds for `agent_id` back out of its queue (`agent.dequeue`):
/// held messages go after everything omp has queued, so they come back first. Its text.
pub fn pull_back(ctx: &Ctx, agent_id: &str) -> Option<String> {
    for sid in sessions_of(ctx, agent_id) {
        let newest = queued().get(&sid).and_then(|e| e.held.iter().rev().find(|h| h.agent_id == agent_id).map(|h| h.id));
        let Some(id) = newest else { continue };
        let h = take(&sid, |h| h.id == id).pop()?;
        show(&h.ctx, &sid);
        tracing::info!(agent = agent_id, session = %sid, "a message held for an MCP reload pulled back");
        return Some(h.text);
    }
    None
}

/// Drops held message `id` of session `session_id` once its time is up ([`Held::until`]).
fn expire(session_id: String, id: u64, until: Instant) {
    tokio::spawn(async move {
        tokio::time::sleep_until(until).await;
        if let Some(h) = take(&session_id, |h| h.id == id).pop() {
            show(&h.ctx, &session_id);
            tracing::info!(agent = %h.agent_id, session = %session_id, "a message held for an MCP reload expired");
        }
    });
}

/// When a reload reaches session `s`: never (`None`: not interactive, it needs a restart), now
/// (`true`: idle, and none of its subagents runs) or once it is idle (`false`).
fn reloads_now(s: &BridgeSession, subagents: &SubagentsRunning) -> Option<bool> {
    s.tui.then(|| s.state.idle && !subagents(&s.session_id))
}

/// The sessions with a bridge: idle ones reload now, busy ones once idle.
async fn reload_bridged(bridge: &BridgeHandle, folder: Option<&Path>, what: Reload, subagents: &SubagentsRunning) -> McpReload {
    let sessions: Vec<BridgeSession> = bridge.sessions().into_iter().filter(|s| concerned(s, folder, what)).collect();
    let mut out = McpReload { reloaded: 0, queued: 0, restart_needed: 0, errors: vec![] };
    let mut now = Vec::new();
    for s in &sessions {
        match reloads_now(s, subagents) {
            None => out.restart_needed += 1,
            Some(true) => now.push(s),
            Some(false) => {
                // Busy: reloaded once idle (or a reload already waits for that).
                queue(bridge.clone(), s.session_id.clone(), what, subagents.clone());
                out.queued += 1;
            }
        }
    }
    let results = futures::future::join_all(now.iter().map(|s| bridge.slash(&s.session_id, what.command(s.omp_version.as_deref())))).await;
    for (s, r) in now.iter().zip(results) {
        match r {
            Ok(()) => out.reloaded += 1,
            Err(e) => {
                tracing::warn!(session = %s.session_id, "{}: {e}", what.command(s.omp_version.as_deref()));
                out.errors.push(format!("{}: {e}", s.state.title.as_deref().unwrap_or(&s.session_id)));
            }
        }
    }
    out
}

/// Reloads `session_id` once it is idle (a waiter already there takes this change along).
fn queue(bridge: BridgeHandle, session_id: String, what: Reload, subagents: SubagentsRunning) {
    queue_with(bridge, session_id, what, subagents, None);
}

/// [`queue`], then sends `held` after that reload.
fn queue_with(bridge: BridgeHandle, session_id: String, what: Reload, subagents: SubagentsRunning, held: Option<Held>) {
    let shown = held.as_ref().map(|h| {
        expire(session_id.clone(), h.id, h.until);
        h.ctx.clone()
    });
    let waiter = {
        let mut q = queued();
        match q.get_mut(&session_id) {
            Some(e) => {
                e.asks += 1;
                e.what = e.what.max(what);
                e.held.extend(held);
                None
            }
            None => {
                let waiter = WAITERS.fetch_add(1, Ordering::Relaxed);
                q.insert(session_id.clone(), Queued { waiter, asks: 1, what, held: held.into_iter().collect() });
                Some(waiter)
            }
        }
    };
    if let Some(ctx) = shown {
        show(&ctx, &session_id);
    }
    let Some(waiter) = waiter else { return };
    tokio::spawn(async move {
        if tokio::time::timeout(QUEUE_LIMIT, wait_and_reload(&bridge, &session_id, waiter, &subagents)).await.is_err() {
            done(&session_id, waiter);
        }
    });
}

/// Forgets the waiter (when it is still the session's), with the messages it held.
fn done(session_id: &str, waiter: u64) {
    let gone = {
        let mut q = queued();
        if !q.get(session_id).is_some_and(|e| e.waiter == waiter) {
            return;
        }
        q.remove(session_id).map(|e| e.held).unwrap_or_default()
    };
    if let Some(h) = gone.first() {
        show(&h.ctx, session_id);
        tracing::info!(session = %session_id, dropped = gone.len(), "messages held for an MCP reload dropped: the reload gave up");
    }
}

async fn wait_and_reload(bridge: &BridgeHandle, session_id: &str, waiter: u64, subagents: &SubagentsRunning) {
    let mut events = bridge.subscribe();
    loop {
        // Checked after subscribing, so a turn ending in between is not missed.
        let Some(s) = bridge.by_session(session_id) else {
            done(session_id, waiter);
            return;
        };
        let running = subagents(session_id);
        if s.state.idle && !running {
            // What was asked for so far; later asks start from the weakest kind again, and the
            // messages asked for after this reload began wait for the next one. They stay listed
            // (and can still be dropped) until each goes.
            let (asked, what, ids) = queued().get_mut(session_id).map_or((0, Reload::Mcp, Vec::new()), |e| {
                (e.asks, std::mem::replace(&mut e.what, Reload::Mcp), e.held.iter().map(|h| h.id).collect::<Vec<u64>>())
            });
            let command = what.command(s.omp_version.as_deref());
            let reloaded = bridge.slash(session_id, command).await;
            match &reloaded {
                Ok(()) => tracing::debug!(session = %session_id, held = ids.len(), "queued {command} ran"),
                Err(e) => tracing::warn!(session = %session_id, "queued {command}: {e}"),
            }
            for id in ids {
                let Some(h) = take(session_id, |h| h.id == id).pop() else { continue };
                // Without the reload a retry would fail the same way: the messages are not sent.
                let sent = match &reloaded {
                    Ok(()) => send_held(bridge, session_id, &h).await,
                    Err(_) => Err(ApiError::new("failed", "the reload failed")),
                };
                show(&h.ctx, session_id);
                if let Err(e) = sent {
                    tracing::info!(agent = %h.agent_id, session = %session_id, "a message held for the queued {command} not sent: {}", e.message);
                }
            }
            // A change asked for meanwhile may have been written after omp read the files: once more.
            let mut q = queued();
            if q.get(session_id).is_some_and(|e| e.waiter == waiter && e.asks > asked) {
                continue;
            }
            if q.get(session_id).is_some_and(|e| e.waiter == waiter) {
                q.remove(session_id);
            }
            return;
        }
        let ev = if running {
            match tokio::time::timeout(SUBAGENT_POLL, events.recv()).await {
                Ok(ev) => ev,
                Err(_) => continue,
            }
        } else {
            events.recv().await
        };
        match ev {
            Ok(BridgeEvent::SessionSwitch { previous_session_id, .. }) if previous_session_id == session_id => {
                done(session_id, waiter);
                return;
            }
            Ok(_) | Err(RecvError::Lagged(_)) => {}
            Err(RecvError::Closed) => {
                done(session_id, waiter);
                return;
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::sync::atomic::AtomicBool;

    use serde_json::{json, Value};

    use super::*;
    use crate::bridge::fake::{handle, FakeExt};

    fn none_running() -> SubagentsRunning {
        Arc::new(|_| false)
    }

    async fn set_idle(ext: &mut FakeExt, sid: &str, idle: bool) {
        ext.send(json!({ "t": "event", "event": "state", "sessionId": sid, "data": {
            "fast": false, "mode": "normal", "idle": idle, "queue": { "steering": [], "followUp": [] }, "attached": false } }))
        .await;
    }

    /// The next `slash` request (it must run `command`), answered.
    async fn reload_seen(ext: &mut FakeExt, command: &str) -> Value {
        let req = ext.recv_req().await;
        assert_eq!((req["op"].as_str(), req["params"]["command"].as_str()), (Some("slash"), Some(command)));
        ext.send(json!({ "t": "res", "id": req["id"], "ok": true, "result": {} })).await;
        req
    }

    async fn idle_in_hostd(h: &BridgeHandle, sid: &str, idle: bool) {
        for _ in 0..250 {
            if h.by_session(sid).is_some_and(|s| s.state.idle == idle) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{sid} never became idle={idle}");
    }

    #[tokio::test]
    async fn running_subagents_keep_the_reload_queued_until_they_finish() {
        let (h, _dir) = handle();
        let mut ext = FakeExt::connect(&h).await;
        ext.hello(4101, "rl-sub").await;
        let busy = Arc::new(AtomicBool::new(true));
        let b = busy.clone();
        let subagents: SubagentsRunning = Arc::new(move |_| b.load(Ordering::SeqCst));
        let out = reload_bridged(&h, None, Reload::Mcp, &subagents).await;
        assert_eq!((out.reloaded, out.queued), (0, 1), "the turn is over but a subagent still uses the session's MCP servers");
        // No reload while the subagent runs …
        assert!(tokio::time::timeout(Duration::from_millis(300), ext.recv_req()).await.is_err());
        // … and one as soon as it is done (no bridge event announces that).
        busy.store(false, Ordering::SeqCst);
        reload_seen(&mut ext, "/mcp reload").await;
        for _ in 0..250 {
            if !queued().contains_key("rl-sub") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the waiter is forgotten after its reload");
    }

    #[tokio::test]
    async fn a_change_during_a_queued_reload_gets_a_reload_of_its_own() {
        let (h, _dir) = handle();
        let mut ext = FakeExt::connect(&h).await;
        ext.hello(4102, "rl-race").await;
        set_idle(&mut ext, "rl-race", false).await;
        idle_in_hostd(&h, "rl-race", false).await;
        assert_eq!(reload_bridged(&h, None, Reload::Mcp, &none_running()).await.queued, 1);
        // The turn ends: the waiter reloads. While omp runs it, the next turn starts and another
        // change arrives (queued: the session is busy again).
        set_idle(&mut ext, "rl-race", true).await;
        let req = ext.recv_req().await;
        assert_eq!(req["op"], "slash");
        set_idle(&mut ext, "rl-race", false).await;
        idle_in_hostd(&h, "rl-race", false).await;
        assert_eq!(reload_bridged(&h, None, Reload::Mcp, &none_running()).await.queued, 1);
        ext.send(json!({ "t": "res", "id": req["id"], "ok": true, "result": {} })).await;
        // That change still reaches the session when its turn ends.
        assert!(tokio::time::timeout(Duration::from_millis(300), ext.recv_req()).await.is_err(), "not mid-turn");
        set_idle(&mut ext, "rl-race", true).await;
        reload_seen(&mut ext, "/mcp reload").await;
        assert!(tokio::time::timeout(Duration::from_millis(300), ext.recv_req()).await.is_err(), "and only once");
    }

    /// The failed call's "Reload MCP in this session": an idle session reloads at once; a busy one
    /// when its turn ends, without cutting the turn's MCP calls.
    #[tokio::test]
    async fn one_session_reloads_now_or_when_its_turn_ends() {
        let (h, _dir) = handle();
        let mut ext = FakeExt::connect(&h).await;
        ext.hello(4105, "rl-one").await;
        let (h2, s) = (h.clone(), none_running());
        let call = tokio::spawn(async move { reload_one(&h2, "rl-one", Reload::Mcp, &s, None).await });
        reload_seen(&mut ext, "/mcp reload").await;
        assert!(call.await.unwrap().unwrap(), "idle: reloaded now");

        set_idle(&mut ext, "rl-one", false).await;
        idle_in_hostd(&h, "rl-one", false).await;
        assert!(!reload_one(&h, "rl-one", Reload::Mcp, &none_running(), None).await.unwrap(), "busy: queued");
        assert!(tokio::time::timeout(Duration::from_millis(300), ext.recv_req()).await.is_err(), "not mid-turn");
        set_idle(&mut ext, "rl-one", true).await;
        reload_seen(&mut ext, "/mcp reload").await;

        let gone = reload_one(&h, "rl-other", Reload::Mcp, &none_running(), None).await.unwrap_err();
        assert_eq!(gone.code, "not_connected");
    }

    /// The next `prompt` request: a follow-up with `text`, answered.
    async fn follow_up_seen(ext: &mut FakeExt, text: &str) {
        let req = ext.recv_req().await;
        assert_eq!((req["op"].as_str(), req["params"]["text"].as_str(), req["params"]["delivery"].as_str()), (Some("prompt"), Some(text), Some("followUp")), "{req}");
        ext.send(json!({ "t": "res", "id": req["id"], "ok": true, "result": { "queued": false } })).await;
    }

    /// No request reaches the session for a while.
    async fn quiet(ext: &mut FakeExt, why: &str) {
        if let Ok(req) = tokio::time::timeout(Duration::from_millis(300), ext.recv_req()).await {
            panic!("{why}: {req}");
        }
    }

    /// The messages session `sid`'s reload holds now.
    fn held(sid: &str) -> Vec<String> {
        queued().get(sid).map(|e| e.held.iter().map(|h| h.text.clone()).collect()).unwrap_or_default()
    }

    /// A board with one omp agent ([`Board::AGENT`]) working in session `sid` (its bridge `ext`, not
    /// idle), and an app on device `phone`.
    struct Board {
        ctx: Arc<Ctx>,
        ext: FakeExt,
        sid: String,
        client: ClientHandle,
        _dirs: (tempfile::TempDir, std::path::PathBuf),
    }

    impl Board {
        const AGENT: &'static str = "term_rl";

        /// Session ids are unique per test: the reloads' queue is the whole process's.
        async fn new(name: &str) -> Board {
            let sid = format!("{name}-{}", std::process::id());
            let (bridge, bridge_dir) = handle();
            let td = tempfile::tempdir().unwrap();
            let persist = crate::state::persist::Persist::load(td.path().join("state.json"));
            let stopped = tokio_util::sync::CancellationToken::new();
            stopped.cancel();
            let omp = crate::omp::OmpHandle::start(0, persist.clone(), stopped, bridge.clone()).await;
            let state = crate::state::StateHandle::new("lab", persist, omp.clone(), bridge.clone());
            let mut ext = FakeExt::connect(&bridge).await;
            ext.hello(4300, &sid).await;
            set_idle(&mut ext, &sid, false).await;
            idle_in_hostd(&bridge, &sid, false).await;
            state.rebuild_with(Some(Self::herdr(&sid, tf_herdr::AgentStatus::Working)));
            let ctx = Ctx::for_test("lab", td.path(), state, omp, bridge).await;
            let info = tf_proto::ClientInfo { app: "teleflock-android".into(), version: "0.10.0".into(), platform: "android".into(), device: "phone".into(), features: None };
            Board { ctx, ext, sid, client: ClientHandle::new("c1".into(), info), _dirs: (td, bridge_dir) }
        }

        /// herdr's view: the agent's pane runs session `sid`, its omp `status`.
        fn herdr(sid: &str, status: tf_herdr::AgentStatus) -> tf_herdr::Snapshot {
            use tf_herdr::{AgentInfo, AgentSession, AgentSessionKind, Snapshot};
            let agent = AgentInfo {
                pane_id: "w1:p1".into(),
                terminal_id: Self::AGENT.into(),
                workspace_id: "w1".into(),
                tab_id: "w1:t1".into(),
                name: Some("rl".into()),
                agent: Some("omp".into()),
                agent_status: status,
                agent_session: Some(AgentSession { kind: AgentSessionKind::Id, value: sid.to_owned(), ..Default::default() }),
                cwd: Some("/w".into()),
                ..Default::default()
            };
            Snapshot { agents: vec![agent], ..Default::default() }
        }

        /// "Tell the agent to retry" while its reload waits (`mcp.reloadSession {followUp}`).
        async fn retry(&self, text: &str) -> bool {
            reload_session(&self.ctx, Self::AGENT, Some(text.into()), &self.client).await.unwrap().now
        }

        /// `req` through the app's dispatch, from this board's app.
        async fn call(&self, req: tf_proto::methods::HostMethod) -> Result<Value, ApiError> {
            crate::ops::agent::handle(&self.ctx, req, &self.client).await
        }

        /// The turn ends: its reload runs, and nothing else reaches the session.
        async fn turn_ends_with_the_reload_alone(&mut self) {
            set_idle(&mut self.ext, &self.sid, true).await;
            reload_seen(&mut self.ext, "/mcp reload").await;
            quiet(&mut self.ext, "no message after the reload").await;
        }
    }

    /// "Tell the agent to retry" while the reload waits for the turn: the retry reaches the agent
    /// only after the reload (a follow-up sent at once would run in the same agent loop, before
    /// it); asked for twice, both go after it, in order, the session's queue listing them
    /// meanwhile. An idle session reloads, then gets it.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_retry_asked_for_while_the_reload_waits_follows_the_reload() {
        let mut b = Board::new("rl-then").await;
        assert!(!reload_one(&b.ctx.bridge, &b.sid, Reload::Mcp, &none_running(), None).await.unwrap(), "busy: the reload waits");
        assert!(!b.retry("retry github").await);
        assert!(!b.retry("retry figma").await);
        assert_eq!(held(&b.sid), ["retry github", "retry figma"]);
        quiet(&mut b.ext, "nothing while the turn runs").await;
        set_idle(&mut b.ext, &b.sid, true).await;
        reload_seen(&mut b.ext, "/mcp reload").await;
        follow_up_seen(&mut b.ext, "retry github").await;
        follow_up_seen(&mut b.ext, "retry figma").await;
        quiet(&mut b.ext, "each once").await;
        assert!(held(&b.sid).is_empty());

        let (ctx, client) = (b.ctx.clone(), b.client.clone());
        let call = tokio::spawn(async move { reload_session(&ctx, Board::AGENT, Some("retry now".into()), &client).await });
        reload_seen(&mut b.ext, "/mcp reload").await;
        follow_up_seen(&mut b.ext, "retry now").await;
        assert!(call.await.unwrap().unwrap().now, "idle: reloaded now, then the message");
    }

    /// Stop, Mark done, a new prompt and pulling the message back each take the held retry away; the
    /// reload itself still runs when the turn ends, and nothing follows it.
    #[tokio::test(flavor = "multi_thread")]
    async fn stop_mark_done_a_prompt_or_a_pull_back_drop_the_held_retry_not_the_reload() {
        use tf_proto::methods::{AgentRef, ArchiveParams, Delivery, DequeueParams, HostMethod, PromptParams};
        let mut b = Board::new("rl-stop").await;
        let agent_id = || Board::AGENT.to_owned();
        // Stop.
        assert!(!b.retry("retry github").await);
        let (ctx, client) = (b.ctx.clone(), b.client.clone());
        let stop = tokio::spawn(async move { crate::ops::agent::handle(&ctx, HostMethod::AgentAbort(AgentRef { agent_id: Board::AGENT.into() }), &client).await });
        let req = b.ext.recv_req().await;
        assert_eq!(req["op"], "abort");
        b.ext.ok(&req, json!({})).await;
        stop.await.unwrap().unwrap();
        assert!(held(&b.sid).is_empty(), "Stop drops it");
        b.turn_ends_with_the_reload_alone().await;

        // Pulled back: the held retry comes back first, before anything of omp's queue.
        set_idle(&mut b.ext, &b.sid, false).await;
        idle_in_hostd(&b.ctx.bridge, &b.sid, false).await;
        assert!(!b.retry("retry github").await);
        let pulled = b.call(HostMethod::AgentDequeue(DequeueParams { agent_id: agent_id(), after_reload: None })).await.unwrap();
        assert_eq!(pulled["text"], "retry github");
        assert!(held(&b.sid).is_empty());
        // The chip's cancel once nothing waits any more: omp's queue is left alone.
        let none = b.call(HostMethod::AgentDequeue(DequeueParams { agent_id: agent_id(), after_reload: Some(true) })).await.unwrap();
        assert!(none.get("text").is_none(), "{none}");
        b.turn_ends_with_the_reload_alone().await;

        // A new prompt.
        set_idle(&mut b.ext, &b.sid, false).await;
        idle_in_hostd(&b.ctx.bridge, &b.sid, false).await;
        assert!(!b.retry("retry github").await);
        let (ctx, client) = (b.ctx.clone(), b.client.clone());
        let prompt = PromptParams { agent_id: agent_id(), text: "never mind, use the cached results".into(), images: vec![], delivery: Delivery::FollowUp, send_id: None };
        let sent = tokio::spawn(async move { crate::ops::agent::handle(&ctx, HostMethod::AgentPrompt(prompt), &client).await });
        let req = b.ext.recv_req().await;
        assert_eq!(req["params"]["text"], "never mind, use the cached results", "{req}");
        b.ext.ok(&req, json!({ "steering": [], "followUp": [] })).await;
        sent.await.unwrap().unwrap();
        assert!(held(&b.sid).is_empty(), "a prompt drops it");
        b.turn_ends_with_the_reload_alone().await;

        // Mark done.
        set_idle(&mut b.ext, &b.sid, false).await;
        idle_in_hostd(&b.ctx.bridge, &b.sid, false).await;
        assert!(!b.retry("retry github").await);
        b.call(HostMethod::AgentArchive(ArchiveParams { agent_id: agent_id(), archived: true, close: None })).await.unwrap();
        assert!(held(&b.sid).is_empty(), "Mark done drops it");
        b.turn_ends_with_the_reload_alone().await;
    }

    /// The agent is looked at again right before the retry goes: one marked done meanwhile (here
    /// without passing through Mark done's own drop) gets nothing, and neither does a retry asked
    /// for longer ago than its limit, which leaves the queue when its time is up.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_retry_goes_only_to_an_agent_still_there_and_in_time() {
        let mut b = Board::new("rl-gone").await;
        assert!(!b.retry("retry github").await);
        // The turn's last call ends (herdr says idle) and the agent is marked done before its session idles.
        b.ctx.state.rebuild_with(Some(Board::herdr(&b.sid, tf_herdr::AgentStatus::Idle)));
        assert!(b.ctx.state.set_archived(Board::AGENT, true));
        b.ctx.state.rebuild_with(None);
        assert!(b.ctx.state.agent(Board::AGENT).is_some_and(|a| a.archived), "marked done");
        b.turn_ends_with_the_reload_alone().await;
        assert!(held(&b.sid).is_empty());

        assert!(b.ctx.state.set_archived(Board::AGENT, false));
        b.ctx.state.rebuild_with(None);
        set_idle(&mut b.ext, &b.sid, false).await;
        idle_in_hostd(&b.ctx.bridge, &b.sid, false).await;
        let h = Held::new(&b.ctx, Board::AGENT, "retry github".into(), &b.client, Duration::from_millis(200));
        assert!(!reload_one(&b.ctx.bridge, &b.sid, Reload::Mcp, &none_running(), Some(h)).await.unwrap());
        assert_eq!(held(&b.sid), ["retry github"]);
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(held(&b.sid).is_empty(), "its time is up");
        b.turn_ends_with_the_reload_alone().await;
    }

    #[tokio::test]
    async fn idle_sessions_reload_at_once() {
        let (h, _dir) = handle();
        let mut ext = FakeExt::connect(&h).await;
        ext.hello(4103, "rl-now").await;
        let (h2, s) = (h.clone(), none_running());
        let call = tokio::spawn(async move { reload_bridged(&h2, None, Reload::Plugins, &s).await });
        reload_seen(&mut ext, "/reload-plugins").await;
        let out = call.await.unwrap();
        assert_eq!((out.reloaded, out.queued, out.restart_needed), (1, 0, 0));
    }

    /// A busy session asked for an MCP reload and then for a plugins reload runs the plugins reload
    /// (`/reload-plugins` on the fake's omp 18.12.3: it reloads the MCP servers too) once, not both commands.
    #[tokio::test]
    async fn a_queued_reload_runs_the_strongest_command_asked_for() {
        let (h, _dir) = handle();
        let mut ext = FakeExt::connect(&h).await;
        ext.hello(4104, "rl-kinds").await;
        set_idle(&mut ext, "rl-kinds", false).await;
        idle_in_hostd(&h, "rl-kinds", false).await;
        assert_eq!(reload_bridged(&h, None, Reload::Mcp, &none_running()).await.queued, 1);
        assert_eq!(reload_bridged(&h, None, Reload::Plugins, &none_running()).await.queued, 1);
        set_idle(&mut ext, "rl-kinds", true).await;
        reload_seen(&mut ext, "/reload-plugins").await;
        assert!(tokio::time::timeout(Duration::from_millis(300), ext.recv_req()).await.is_err(), "one reload for both changes");
    }

    /// `hello` of a session on omp `omp` (the fake's own says 18.12.3).
    async fn hello_on(ext: &mut FakeExt, pid: u32, sid: &str, omp: &str) {
        ext.send(json!({
            "t": "hello", "v": 1, "reason": "connect", "pid": pid, "sessionId": sid, "sessionFile": format!("/tmp/{sid}.jsonl"),
            "cwd": "/w", "ompVersion": omp, "bridgeVersion": "1.0.0", "tui": true,
            "state": { "model": { "provider": "openai-codex", "id": "gpt-6-luna", "label": "Luna" }, "thinking": "low", "fast": false,
                       "mode": "normal", "idle": true, "queue": { "steering": [], "followUp": [] }, "attached": false }
        }))
        .await;
        assert_eq!(ext.recv().await["t"], "welcome");
    }

    /// omp 19.7.1 replaced `/reload-plugins` with `/reload keep`: each session gets its own omp's
    /// spelling (the other would reach its model as a prompt); `/mcp reload` is the same on both.
    #[tokio::test]
    async fn a_plugins_reload_is_spelled_for_each_sessions_omp() {
        let (h, _dir) = handle();
        let mut new = FakeExt::connect(&h).await;
        hello_on(&mut new, 4106, "rl-1971", "19.7.1").await;
        let mut old = FakeExt::connect(&h).await;
        hello_on(&mut old, 4107, "rl-1970", "19.7.0").await;
        for (what, on_new, on_old) in [(Reload::Plugins, "/reload keep", "/reload-plugins"), (Reload::Mcp, "/mcp reload", "/mcp reload")] {
            let (h2, s) = (h.clone(), none_running());
            let call = tokio::spawn(async move { reload_bridged(&h2, None, what, &s).await });
            reload_seen(&mut new, on_new).await;
            reload_seen(&mut old, on_old).await;
            assert_eq!(call.await.unwrap().reloaded, 2);
        }
    }

    #[test]
    fn project_changes_reach_the_sessions_they_concern() {
        let td = tempfile::tempdir().unwrap();
        let sub = td.path().join("pkg");
        std::fs::create_dir(&sub).unwrap();
        let sub = sub.to_str().unwrap();
        // omp reads a project's mcp.json from the session's folder exactly …
        assert!(!Reload::Mcp.concerns(sub, td.path()));
        assert!(Reload::Mcp.concerns(td.path().to_str().unwrap(), td.path()));
        // … its skills and plugins from the project `.omp/` above it.
        assert!(Reload::Plugins.concerns(sub, td.path()));
        assert!(!Reload::Plugins.concerns("/", td.path()));
    }
}
