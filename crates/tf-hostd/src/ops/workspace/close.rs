//! Closing a pane, a tab or a workspace the way the user means it (architecture §3.5 "Closing").
//!
//! herdr closes a workspace with its last pane or tab, and a repository's main checkout workspace
//! together with every linked worktree workspace it groups under it: it refuses with
//! `confirmation_required` while its confirm-close setting is on and does it silently while that
//! is off. TeleFlock never takes such a group down by itself. When a close would empty a main
//! checkout's workspace, its other panes close and the last one moves into a workspace of its own
//! (`pane.move`): herdr answers by dropping the emptied workspace alone, as when its last shell
//! exits, and the moved pane closes there. The worktrees and their agents stay open.
//!
//! `pane.closeOrAsk` & co. ask first: where closing would stop something (a command or a program
//! in a shell, background jobs, the agents of a tab or workspace) they close nothing and answer
//! `confirm` with what runs, and close once asked again with `stop` (herdr ends what runs in a
//! pane it closes). The older `pane.close`, `tab.close` and `workspace.close` without `group`
//! close the same way without asking (their apps asked first). An agent's own pane is never
//! closed here: its card stops it or marks it done.
//!
//! herdr also opens a repository's main checkout as a workspace of its own whenever it opens one
//! of its worktrees and none is open (`worktree create`, `worktree open`), with a fresh shell
//! nobody asked for: [`drop_opened_main_checkout`] closes that one again the same way.

use std::collections::HashSet;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tf_herdr::{HerdrError, PaneInfo, WorkspaceInfo};
use tf_proto::{ApiError, CloseOutcome, CloseResult};
use tracing::{debug, info, warn};

use crate::ops::cleanup::shells::probe;
use crate::ops::Ctx;

/// How often, and how far apart, [`drop_opened_main_checkout`] looks for the fresh shell at its
/// prompt (its startup files may still run).
const SETTLE_TRIES: u32 = 20;
const SETTLE_EVERY: Duration = Duration::from_millis(250);

/// What a close is about (herdr ids).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target<'a> {
    Pane(&'a str),
    Tab(&'a str),
    Workspace(&'a str),
}

impl Target<'_> {
    /// How the user calls it.
    fn noun(self) -> &'static str {
        match self {
            Target::Pane(_) => "shell",
            Target::Tab(_) => "tab",
            Target::Workspace(_) => "workspace",
        }
    }
}

/// One pane a close would end, as it is right before.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaneNow {
    pub id: String,
    /// The agent working in it, by name.
    pub agent: Option<String>,
    /// What runs in it besides its shell at the prompt (`probe::System::running`; empty: an idle
    /// shell); `None`: that can't be told.
    pub running: Option<Vec<String>>,
}

/// A close's target as herdr has it right before.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Look {
    /// The target's panes, in herdr's order.
    pub panes: Vec<PaneNow>,
    /// Panes in the target's workspace, all told.
    pub in_workspace: usize,
    /// The workspace is a repository's main checkout (herdr's worktree membership, not linked):
    /// herdr closes the linked worktree workspaces grouped under it with it.
    pub main_checkout: bool,
}

/// What a close does.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Gone,
    /// An agent works in the pane: never closed here.
    Agent(String),
    /// Ask first: closing would stop what this names.
    Confirm(CloseResult),
    /// herdr's own close of the target.
    Direct,
    /// The target is all of a main checkout's workspace: `first` close, then `last` moves into a
    /// workspace of its own (herdr drops the emptied one alone) and closes there.
    Alone { first: Vec<String>, last: String },
}

/// What closing `target` does, from herdr's view right before (`look`); pure. `ask`: answer what
/// it would stop instead of stopping it.
pub fn plan(target: Target<'_>, look: &Look, ask: bool) -> Step {
    let Some(first) = look.panes.first() else { return Step::Gone };
    if let (Target::Pane(_), Some(name)) = (target, &first.agent) {
        return Step::Agent(name.clone());
    }
    if ask {
        let mut agents: Vec<String> = Vec::new();
        let mut running: Vec<String> = Vec::new();
        let mut unsure = false;
        for p in &look.panes {
            match (&p.agent, &p.running) {
                (Some(a), _) => agents.push(a.clone()),
                (None, Some(r)) => running.extend(r.iter().cloned()),
                (None, None) => unsure = true,
            }
        }
        let mut seen = HashSet::new();
        agents.retain(|a| seen.insert(a.clone()));
        running.retain(|r| seen.insert(r.clone()));
        if !agents.is_empty() || !running.is_empty() || unsure {
            return Step::Confirm(CloseResult { outcome: CloseOutcome::Confirm, running, agents, unsure });
        }
    }
    if look.main_checkout && look.panes.len() >= look.in_workspace {
        let mut first: Vec<String> = look.panes.iter().map(|p| p.id.clone()).collect();
        let last = first.pop().unwrap_or_default();
        return Step::Alone { first, last };
    }
    Step::Direct
}

/// herdr's group guard (`confirmation_required` from `pane.close` and `tab.close`,
/// `workspace_group_close_required` from `workspace.close`): the workspace leads a worktree group
/// by now (a worktree opened meanwhile), so it closes alone instead.
pub fn group_guard(e: &HerdrError) -> bool {
    e.code == "confirmation_required" || e.code == tf_herdr::code::WORKSPACE_GROUP_CLOSE_REQUIRED
}

fn outcome(o: CloseOutcome) -> CloseResult {
    CloseResult { outcome: o, running: Vec::new(), agents: Vec::new(), unsure: false }
}

/// Closes `target` (see the module docs): `pane.closeOrAsk` & co. with `ask` (unless the user
/// confirmed), the older `pane.close`, `tab.close` and `workspace.close` without.
pub async fn close(ctx: &Ctx, target: Target<'_>, ask: bool) -> Result<CloseResult, ApiError> {
    if let Some(e) = crate::herdr_health::down_error(&ctx.herdr_session) {
        return Err(e);
    }
    let Some(found) = locate(ctx, target).await.map_err(|e| refused(e, target))? else {
        return Ok(outcome(CloseOutcome::Gone));
    };
    let look = observe(ctx, &found, ask).await;
    let step = plan(target, &look, ask);
    debug!(?target, ?step, "close");
    let done = match step {
        Step::Gone => CloseOutcome::Gone,
        Step::Agent(name) => {
            return Err(ApiError::new("busy", format!("{name} is working in this pane.")).with_hint("Stop it or mark it done from its card."));
        }
        Step::Confirm(r) => return Ok(r),
        Step::Direct => {
            let r = match target {
                Target::Pane(_) => ctx.herdr.pane_close(&look.panes[0].id).await,
                Target::Tab(_) => ctx.herdr.tab_close(&found.tab_id).await,
                Target::Workspace(_) => ctx.herdr.workspace_close(&found.ws.workspace_id, false).await,
            };
            match r {
                Ok(()) => CloseOutcome::Closed,
                Err(e) if e.is_not_found() => CloseOutcome::Gone,
                Err(e) if group_guard(&e) => {
                    let mut first: Vec<String> = look.panes.iter().map(|p| p.id.clone()).collect();
                    let last = first.pop().unwrap_or_default();
                    alone(ctx, &found.ws.workspace_id, &first, &last).await.map_err(|e| refused(e, target))?;
                    CloseOutcome::Closed
                }
                Err(e) => return Err(refused(e, target)),
            }
        }
        Step::Alone { first, last } => {
            alone(ctx, &found.ws.workspace_id, &first, &last).await.map_err(|e| refused(e, target))?;
            CloseOutcome::Closed
        }
    };
    ctx.state.refresh();
    Ok(outcome(done))
}

/// A close's target in herdr, now.
struct Found {
    ws: WorkspaceInfo,
    /// Every pane of the workspace.
    all: Vec<PaneInfo>,
    /// The target's tab (a tab's close), else empty.
    tab_id: String,
    /// The target's panes.
    target: Vec<PaneInfo>,
}

/// `None` for herdr's `*_not_found`.
fn gone<T>(r: Result<T, HerdrError>) -> Result<Option<T>, HerdrError> {
    match r {
        Ok(x) => Ok(Some(x)),
        Err(e) if e.is_not_found() => Ok(None),
        Err(e) => Err(e),
    }
}

/// herdr's view of `target` and its workspace; `None` when it is gone.
async fn locate(ctx: &Ctx, target: Target<'_>) -> Result<Option<Found>, HerdrError> {
    // A pane id herdr moved since resolves to the pane's current id (`pane.get`).
    let (ws_id, pane_id, tab_id) = match target {
        Target::Pane(id) => match gone(ctx.herdr.pane_get(id).await)? {
            Some(p) => (p.workspace_id, p.pane_id, String::new()),
            None => return Ok(None),
        },
        Target::Tab(id) => match gone(ctx.herdr.tab_get(id).await)? {
            Some(t) => (t.workspace_id, String::new(), t.tab_id),
            None => return Ok(None),
        },
        Target::Workspace(id) => (id.to_string(), String::new(), String::new()),
    };
    let Some(ws) = gone(ctx.herdr.workspace_get(&ws_id).await)? else { return Ok(None) };
    let all = ctx.herdr.pane_list(Some(&ws.workspace_id)).await?;
    let target: Vec<PaneInfo> = all
        .iter()
        .filter(|p| match target {
            Target::Pane(_) => p.pane_id == pane_id,
            Target::Tab(_) => p.tab_id == tab_id,
            Target::Workspace(_) => true,
        })
        .cloned()
        .collect();
    Ok(Some(Found { ws, all, tab_id, target }))
}

/// The target's panes with their agents (the board's, else herdr's) and, when the close asks
/// first, what runs in the others.
async fn observe(ctx: &Ctx, found: &Found, ask: bool) -> Look {
    let board = ctx.state.snapshot();
    let sys = if ask { Some(probe::System::scan().await) } else { None };
    let mut panes = Vec::with_capacity(found.target.len());
    for p in &found.target {
        let agent = board.agents.iter().find(|a| a.parked.is_none() && a.pane_id == p.pane_id).map(|a| a.name.clone()).or_else(|| p.agent.clone());
        let running = match (&sys, &agent) {
            (Some(sys), None) => match ctx.herdr.pane_process_info(&p.pane_id).await {
                Ok(info) => sys.running(&info),
                Err(_) => None,
            },
            _ => Some(Vec::new()),
        };
        panes.push(PaneNow { id: p.pane_id.clone(), agent, running });
    }
    Look { panes, in_workspace: found.all.len(), main_checkout: main_checkout(&found.ws) }
}

/// A repository's main checkout workspace (herdr groups its linked worktrees under it).
fn main_checkout(ws: &WorkspaceInfo) -> bool {
    ws.worktree.as_ref().is_some_and(|w| !w.is_linked_worktree)
}

/// Closes a pane without ever taking a worktree group down: alone when it is the last of a main
/// checkout's workspace, else herdr's `pane.close` (which closes a workspace with its last pane).
/// For closes that checked everything else right before (the idle-shell janitor, an agent's
/// "Close pane"). `Ok(false)`: it was gone.
pub async fn close_pane(ctx: &Ctx, pane_id: &str) -> Result<bool, HerdrError> {
    let pane = match ctx.herdr.pane_get(pane_id).await {
        Ok(p) => p,
        Err(e) if e.is_not_found() => return Ok(false),
        Err(e) => return Err(e),
    };
    let ws = ctx.herdr.workspace_get(&pane.workspace_id).await?;
    if main_checkout(&ws) && ws.pane_count <= 1 {
        return alone(ctx, &ws.workspace_id, &[], &pane.pane_id).await.map(|()| true);
    }
    match ctx.herdr.pane_close(&pane.pane_id).await {
        Ok(()) => Ok(true),
        Err(e) if e.is_not_found() => Ok(false),
        Err(e) if group_guard(&e) => alone(ctx, &ws.workspace_id, &[], &pane.pane_id).await.map(|()| true),
        Err(e) => Err(e),
    }
}

/// Closes all of workspace `ws` but its worktree group: the panes `first`, then `last` moves into
/// a workspace of its own (herdr drops `ws` alone once it is empty, as when its last shell exits)
/// and closes there.
pub async fn alone(ctx: &Ctx, ws: &str, first: &[String], last: &str) -> Result<(), HerdrError> {
    for id in first {
        match ctx.herdr.pane_close(id).await {
            Err(e) if !e.is_not_found() => return Err(e),
            _ => {}
        }
    }
    let Some(moved) = move_out(ctx, last).await? else { return Ok(()) };
    if moved.workspace_id == ws {
        // Closing it there would take the group along.
        return Err(HerdrError::new("pane_move_failed", "herdr kept the pane in its workspace"));
    }
    info!(workspace = %ws, pane = %last, moved = %moved.pane_id, "closing a main checkout's workspace alone");
    match ctx.herdr.pane_close(&moved.pane_id).await {
        Err(e) if !e.is_not_found() => Err(e),
        _ => Ok(()),
    }
}

#[derive(Deserialize)]
struct Moved {
    move_result: MoveResult,
}

#[derive(Deserialize)]
struct MoveResult {
    #[serde(default)]
    changed: bool,
    #[serde(default)]
    reason: Option<String>,
    pane: PaneInfo,
}

/// `pane.move` into a new workspace, unfocused: the pane as it is there; `None` when it is gone.
/// herdr leaves a pane of a zoomed tab where it is (`zoomed_tab`): the zoom goes first.
async fn move_out(ctx: &Ctx, pane_id: &str) -> Result<Option<PaneInfo>, HerdrError> {
    let params = json!({ "pane_id": pane_id, "destination": { "type": "new_workspace" }, "focus": false });
    let mut unzoomed = false;
    loop {
        let m = match ctx.herdr.request::<Moved>("pane.move", &params).await {
            Ok(m) => m.move_result,
            Err(e) if e.is_not_found() => return Ok(None),
            Err(e) => return Err(e),
        };
        if m.changed {
            return Ok(Some(m.pane));
        }
        if m.reason.as_deref() == Some("zoomed_tab") && !unzoomed {
            ctx.herdr.request::<Value>("pane.zoom", json!({ "pane_id": pane_id, "mode": "off" })).await?;
            unzoomed = true;
            continue;
        }
        return Ok(Some(m.pane));
    }
}

/// A herdr refusal in plain words, with what to do.
fn refused(e: HerdrError, target: Target<'_>) -> ApiError {
    if e.is_server_not_running() || crate::herdr_health::is_connect_failure(&e.message) {
        return crate::herdr_health::down_api_error(None);
    }
    let mut err = match e.code.as_str() {
        "worktree_operation_in_progress" => {
            ApiError::new("busy", "herdr is still loading this repository's worktrees.").with_hint("Try again in a moment.")
        }
        tf_herdr::code::TIMEOUT => ApiError::new("timeout", "herdr did not answer in time.").with_hint("Try again in a moment."),
        _ => ApiError::new("herdr_error", format!("The {} didn't close.", target.noun()))
            .with_hint(format!("herdr answered: {}. Try again in a moment.", e.message.trim().trim_end_matches('.'))),
    };
    err.retryable = e.is_transient() || e.code == "worktree_operation_in_progress";
    err
}

// ───────────────────────────── a main checkout herdr opened ─────────────────────────────

/// herdr's workspaces now, by id; `None` when herdr can't say.
pub async fn workspace_ids(ctx: &Ctx) -> Option<HashSet<String>> {
    ctx.herdr.workspace_list().await.ok().map(|l| l.into_iter().map(|w| w.workspace_id).collect())
}

/// The main checkout workspace of the repository `repo_key` that herdr opened since `before`
/// (its workspaces then); pure.
pub fn opened_main_checkout(before: &HashSet<String>, now: &[WorkspaceInfo], repo_key: &str) -> Option<String> {
    now.iter()
        .find(|w| !before.contains(&w.workspace_id) && w.worktree.as_ref().is_some_and(|t| !t.is_linked_worktree && t.repo_key == repo_key))
        .map(|w| w.workspace_id.clone())
}

/// What a workspace holds, for [`drop_opened_main_checkout`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Holds {
    /// Its one pane: a shell at its prompt, nothing else.
    IdleShell(String),
    /// One shell, still starting or running something.
    Busy,
    /// More than that, an agent, or nothing herdr can describe.
    More,
}

/// What workspace `ws` holds, from herdr's `workspace.get` and `pane.list` and what runs in its
/// one pane (`running`, `probe::System::running`); `agents`: the board's agent panes. Pure.
pub fn holds(ws: &WorkspaceInfo, panes: &[PaneInfo], agents: &HashSet<String>, running: Option<&[String]>) -> Holds {
    let [p] = panes else { return Holds::More };
    if ws.pane_count != 1 || ws.tab_count != 1 || p.agent.is_some() || agents.contains(&p.pane_id) {
        return Holds::More;
    }
    match running {
        Some([]) => Holds::IdleShell(p.pane_id.clone()),
        _ => Holds::Busy,
    }
}

/// After herdr opened a worktree of the repository `repo_key` (`worktree create`, `worktree open`)
/// with `before` its workspaces from just before: herdr opens the repository's main checkout as a
/// workspace of its own too when none was open, with a fresh shell nobody asked for. That one
/// closes again (alone: the worktrees stay) once it is certain it holds nothing but that shell,
/// idle at its prompt, checked right before (its startup files may still run: up to 5 s); a main
/// checkout the user had open is never touched. Runs in the background; the caller doesn't wait.
pub fn drop_opened_main_checkout(ctx: &Ctx, before: HashSet<String>, repo_key: String) {
    let ctx = ctx.arc();
    tokio::spawn(async move {
        let Ok(now) = ctx.herdr.workspace_list().await else { return };
        let Some(ws_id) = opened_main_checkout(&before, &now, &repo_key) else { return };
        for _ in 0..SETTLE_TRIES {
            let (Ok(ws), Ok(panes)) = (ctx.herdr.workspace_get(&ws_id).await, ctx.herdr.pane_list(Some(&ws_id)).await) else { return };
            let agents: HashSet<String> = ctx.state.snapshot().agents.into_iter().filter(|a| a.parked.is_none()).map(|a| a.pane_id).collect();
            let running = match panes.as_slice() {
                [p] => {
                    let sys = probe::System::scan().await;
                    ctx.herdr.pane_process_info(&p.pane_id).await.ok().and_then(|info| sys.running(&info))
                }
                _ => None,
            };
            match holds(&ws, &panes, &agents, running.as_deref()) {
                Holds::IdleShell(pane) => {
                    match alone(&ctx, &ws_id, &[], &pane).await {
                        Ok(()) => info!(workspace = %ws_id, repo = %repo_key, "closed the main checkout's workspace herdr opened with a worktree"),
                        Err(e) => warn!(workspace = %ws_id, "closing the main checkout's workspace herdr opened with a worktree: {e}"),
                    }
                    ctx.state.refresh();
                    return;
                }
                Holds::Busy => tokio::time::sleep(SETTLE_EVERY).await,
                Holds::More => return,
            }
        }
        debug!(workspace = %ws_id, "the main checkout's workspace herdr opened never settled at an idle shell; kept");
    });
}

#[cfg(test)]
mod tests;
