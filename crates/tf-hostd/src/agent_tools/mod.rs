//! TeleFlock's agent tools, the host side (architecture §3.37; bridge 2.9.0 `call`, protocol:
//! `docs/bridge-protocol.md` "Agent tools"): an omp agent uses TeleFlock on its own host through
//! the bridge's `teleflock_*` tools, which send each call to hostd.
//!
//! * [`start`] makes the bridge serve calls (`welcome.caps.agentTools`) and answers each in a task
//!   of its own: at most [`MAX_INFLIGHT`] at once, each within its method's budget.
//! * Every call knows who made it: the bridge connection's omp session, located on the board of
//!   one of this daemon's herdr sessions ([`locate`]: contexts that are not up come up first), and
//!   the agent of that omp process (the main agent or one of its subagents) the bridge names.
//! * The methods are an allowlist ([`methods::Call`]), each built on the host's own methods and
//!   internals: the board (`state`), `host.usage`, `host.limits`, `host.activity`,
//!   `automation.*`, `agent.start` / `worktree.create`, `agent.prompt`, notifications. Their
//!   results are text for the model (`text`) and the facts as JSON (`details`).
//! * The host's policy ([`policy`]) decides per group: reads run, actions ask by default. A call
//!   that has to ask comes back as `approval_required` with the question; the bridge asks the user
//!   (omp's TUI and TeleFlock race, as for every dialog of the session) and calls again with the
//!   answer (`approve`). Every action that ran or was refused goes to the activity feed of the
//!   caller's card; dispatches and automation changes also notify.

pub mod methods;
pub mod policy;
pub mod text;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tf_proto::model::{ActivityKind, Agent};
use tf_proto::{AgentToolsPolicy, AgentToolsSetParams, ApiError};
use tokio::sync::Semaphore;
use tracing::{debug, info, warn};

use crate::bridge::BridgeCall;
use crate::daemon::Daemon;
use crate::ops::Ctx;
use methods::Call;
use policy::{Approve, Policy, Verdict};

/// Calls answered at once; more are refused as `busy`.
pub const MAX_INFLIGHT: usize = 32;
/// Looking for the board that shows a calling session (a context that is not up comes up first).
const LOCATE_EVERY: Duration = if cfg!(test) { Duration::from_millis(20) } else { Duration::from_millis(500) };
const LOCATE_TRIES: u32 = if cfg!(test) { 5 } else { 12 };

static GLOBAL: OnceLock<Arc<AgentTools>> = OnceLock::new();

pub struct AgentTools {
    policy: Policy,
    slots: Arc<Semaphore>,
}

impl AgentTools {
    pub fn open(home: &std::path::Path) -> Self {
        Self { policy: Policy::open(home), slots: Arc::new(Semaphore::new(MAX_INFLIGHT)) }
    }
}

fn get() -> Option<Arc<AgentTools>> {
    GLOBAL.get().cloned()
}

/// Serves the bridges' calls for the daemon's lifetime.
pub fn start(daemon: &Arc<Daemon>) {
    let tools = Arc::new(AgentTools::open(&daemon.paths.home));
    if GLOBAL.set(tools.clone()).is_err() {
        warn!("agent tools already started");
        return;
    }
    let mut calls = daemon.bridge.serve_calls();
    let weak = Arc::downgrade(daemon);
    let shutdown = daemon.shutdown.clone();
    tokio::spawn(async move {
        loop {
            let call = tokio::select! {
                _ = shutdown.cancelled() => return,
                call = calls.recv() => call,
            };
            let (Some(call), Some(d)) = (call, weak.upgrade()) else { return };
            let Ok(slot) = tools.slots.clone().try_acquire_owned() else {
                d.bridge.answer(call.conn, &call.id, Err(error_value(&ApiError::new("busy", "too many TeleFlock tool calls at once; try again in a moment").retryable())));
                continue;
            };
            let tools = tools.clone();
            tokio::spawn(async move {
                let reply = tools.serve(&d, &call).await;
                d.bridge.answer(call.conn, &call.id, reply);
                drop(slot);
            });
        }
    });
    info!("agent tools: serving the bridges' calls");
}

fn unavailable() -> ApiError {
    ApiError::new("unavailable", "agent tools are not running in this tf-hostd")
}

/// `host.agentTools`.
pub fn config() -> Result<AgentToolsPolicy, ApiError> {
    Ok(get().ok_or_else(unavailable)?.policy.get())
}

/// `host.agentToolsSet`.
pub fn set_config(p: &AgentToolsSetParams) -> Result<AgentToolsPolicy, ApiError> {
    get().ok_or_else(unavailable)?.policy.set(p)
}

/// Who made a call.
pub struct Caller {
    pub ctx: Arc<Ctx>,
    /// The card of the call's omp session.
    pub agent: Agent,
    /// The omp session the bridge serves.
    pub session: String,
    /// A subagent of that session made it: its omp registry id and name.
    pub sub: Option<(String, String)>,
}

impl Caller {
    /// Whose grants the call uses: the main agent's, or that subagent's.
    pub fn key(&self) -> &str {
        self.sub.as_ref().map_or("main", |(id, _)| id.as_str())
    }

    /// How the user knows the caller: `ana`, or `ana's subagent Explorer`.
    pub fn who(&self) -> String {
        match &self.sub {
            Some((_, name)) => format!("{}'s subagent {name}", self.agent.name),
            None => self.agent.name.clone(),
        }
    }
}

/// The error object of a `ret`.
pub fn error_value(e: &ApiError) -> Value {
    let mut v = json!({ "code": e.code, "message": e.message });
    if let Some(h) = &e.hint {
        v["hint"] = json!(h);
    }
    if e.retryable {
        v["retryable"] = json!(true);
    }
    v
}

impl AgentTools {
    /// One call, start to end: located, then [`Self::answer`]ed.
    async fn serve(&self, d: &Arc<Daemon>, call: &BridgeCall) -> Result<Value, Value> {
        let sid = call.session.session_id.clone();
        let Some((ctx, agent)) = locate(d, &sid).await else {
            return Err(error_value(&ApiError::new("not_found", "this omp session is on no TeleFlock board").with_hint(
                "TeleFlock's tools work for agents running in a herdr pane on a host TeleFlock serves; start the agent from TeleFlock",
            )));
        };
        let sub = call.agent.as_ref().filter(|a| a.get("kind").and_then(Value::as_str) == Some("sub")).map(|a| {
            let id = a.get("id").and_then(Value::as_str).unwrap_or("sub").to_string();
            let name = a.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(&id).to_string();
            (id, name)
        });
        let caller = Caller { ctx, agent, session: sid, sub };
        let approve = call.approve.as_deref().and_then(Approve::parse);
        self.answer(&caller, &call.method, &call.params, approve).await
    }

    /// A located call: prepared (validated, its question worded), decided by the policy, run
    /// within its method's budget, logged. `Err` is the `ret`'s error object.
    pub(crate) async fn answer(&self, caller: &Caller, method: &str, params: &Value, approve: Option<Approve>) -> Result<Value, Value> {
        let prepared = Call::prepare(caller, method, params).await.map_err(|e| error_value(&e))?;
        let group = prepared.group();
        let mode = group.mode(&self.policy.get());
        let granted = self.policy.granted(&caller.session, caller.key(), group);
        let verdict = policy::decide(mode, approve, granted);
        debug!(method, caller = %caller.who(), ?verdict, "agent tool call");
        let allowed = match verdict {
            Verdict::Run(allowed) => allowed,
            Verdict::Ask => {
                let question = prepared.question(&caller.who());
                let e = ApiError::new("approval_required", format!("{question} (waiting for the user)"));
                let mut v = error_value(&e);
                v["ask"] = json!({ "question": question, "group": group.key() });
                return Err(v);
            }
            Verdict::Off => {
                if let Some(what) = prepared.action() {
                    log(caller, ActivityKind::Denied, format!("Refused: {what}"), format!("{} · {} is off on this host", prepared.tool(), group.doing()));
                }
                let e = ApiError::new("off", format!("{} is turned off for agents on this host (TeleFlock → Settings → Agents).", group.doing()))
                    .with_hint("Tell the user what you wanted to do, or do it another way; do not try again");
                return Err(error_value(&e));
            }
            Verdict::Denied => {
                if let Some(what) = prepared.action() {
                    log(caller, ActivityKind::Denied, format!("Denied: {what}"), format!("{} · you said no", prepared.tool()));
                }
                return Err(error_value(&ApiError::new("denied", "The user declined.").with_hint("Go on without it, or ask the user; do not try again unless they ask you to")));
            }
        };
        if allowed == policy::Allowed::Session {
            self.policy.grant(&caller.session, caller.key(), group);
        }
        let (budget, action, tool) = (prepared.budget(), prepared.action(), prepared.tool());
        let reply = match tokio::time::timeout(budget, prepared.run(caller, allowed)).await {
            Ok(r) => r,
            Err(_) => Err(ApiError::new("timeout", format!("TeleFlock did not finish within {} s", budget.as_secs())).retryable()),
        };
        match reply {
            Ok(r) => {
                if let Some((kind, title, detail)) = r.activity {
                    log(caller, kind, title, detail);
                }
                if let Some((title, body)) = r.notify {
                    notify(caller, title, body);
                }
                Ok(json!({ "text": r.text, "details": r.details }))
            }
            Err(e) => {
                if let Some(what) = action {
                    log(caller, ActivityKind::Error, format!("Failed: {what}"), format!("{tool} · {}", e.message));
                }
                Err(error_value(&e))
            }
        }
    }
}

/// An entry on the caller's card in the activity feed (a subagent's own doing says so).
fn log(caller: &Caller, kind: ActivityKind, title: String, detail: String) {
    let detail = match &caller.sub {
        Some((_, name)) => format!("by subagent {name} · {detail}"),
        None => detail,
    };
    caller.ctx.state.record_activity(&caller.agent.id, kind, title, Some(detail));
}

/// A notification about the caller's card, routed like the board's own.
fn notify(caller: &Caller, title: String, body: String) {
    caller.ctx.state.broadcast_notification(tf_proto::Notification {
        id: crate::util::new_id("n"),
        at: crate::util::now_ms(),
        kind: tf_proto::NotifyKind::Info,
        agent_id: caller.agent.id.clone(),
        title,
        body,
        request_id: None,
        actions: vec![],
        waits: None,
    });
}

/// The board of one of this daemon's herdr sessions that shows omp session `sid`, and its card.
/// Contexts that are not up (a restarted daemon, no app connected) come up first, for the herdr
/// sessions this host knows whose server runs.
async fn locate(d: &Arc<Daemon>, sid: &str) -> Option<(Arc<Ctx>, Agent)> {
    let mut opened = false;
    for _ in 0..LOCATE_TRIES {
        for ctx in d.all_ctxs().await {
            if let Some(agent) = ctx.state.agent_of_session(sid).and_then(|id| ctx.state.agent(&id)) {
                return Some((ctx, agent));
            }
        }
        if !std::mem::replace(&mut opened, true) {
            crate::refusal::open_known(d).await;
            continue;
        }
        tokio::time::sleep(LOCATE_EVERY).await;
    }
    None
}

#[cfg(all(test, unix))]
mod tests;
