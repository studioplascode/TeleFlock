//! Idle shells (architecture §3.17 "Idle shells"): herdr panes whose shell waits at its prompt in
//! a workspace without an agent, shown nowhere, with no input or output for a while (`rules`).
//!
//! One janitor per herdr session checks every minute, the first time 2 minutes after the daemon
//! started (apps re-attach their terminals meanwhile) and again 2 minutes after the host woke from
//! sleep, whose time is no idle time ([`Sleeps`]), and publishes what it finds as
//! `HostInfo.idleShells`. While the host's setting says so (`store`; default: on, after 24 h) it
//! closes them itself, whether or not an app is connected: one Activity entry per shell
//! (`shellClosed`), one notification per check. `cleanup.idleShellsClose` closes shells someone
//! picked, `cleanup.idleShellsSet` saves the settings. Every close checks its shell again right
//! before, against herdr's own view of the pane and fresh process facts, and herdr closes a
//! workspace with its last pane.
//!
//! The shell a chat leaves in the workspace for chats (`rules::mark_left`, hosts ≥ 0.10.1) goes
//! sooner, whatever other chats live there: as the next chat opens its tab ([`chat_opened`]), else
//! after 2 minutes, by the same janitor and setting. Each is an Activity entry, never a
//! notification.

pub mod probe;
pub mod rules;
pub mod store;

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tf_herdr::{ReadOptions, ReadSource};
use tf_proto::model::ActivityKind;
use tf_proto::{
    ApiError, IdleShell, IdleShellKept, IdleShellRef, IdleShells, IdleShellsCloseParams, IdleShellsCloseResult, IdleShellsClosed, IdleShellsSetParams,
    HostPage, Millis, Notification, NotifyAction, NotifyKind,
};
use tokio::sync::Notify;
use tracing::{debug, info};

use self::rules::{ChatNames, Chats, Keep, Limits, PaneFacts, WorkspaceFacts};
use self::store::Settings;
use crate::ops::{Ctx, herdr_err};
use crate::util::{new_id, now_ms};

/// How often a session's shells are checked.
const CHECK_EVERY: Duration = Duration::from_secs(60);
/// The first check after the daemon started or the host woke: apps re-attach their terminals
/// meanwhile.
const FIRST_CHECK: Duration = Duration::from_secs(120);
/// Sleeps the janitor remembers (a laptop that sleeps ten times a day: a month and a half).
const SLEEPS_KEPT: usize = 512;
/// Lines of a pane's screen and scrollback compared to see it change, where the terminal's
/// times can't be read.
const WATCH_LINES: u32 = 200;
/// How long a chat's new tab may wait for its agent: a slow shell (45 s), then omp's own start.
const CHAT_STARTS_WITHIN: Duration = Duration::from_secs(180);
/// What chats left is looked at again this long after a chat started: a shell used right before
/// that is quiet for [`Limits::CHAT_STARTS`] by then.
const LEFT_AGAIN: Duration = Duration::from_secs(15);

/// A screen hostd watches for changes: unchanged since `since`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Watched {
    terminal_id: String,
    hash: u64,
    since: Millis,
}

/// One herdr session's janitor, shared by its loop and the methods.
#[derive(Default)]
struct Janitor {
    watched: Mutex<HashMap<String, Watched>>,
    /// What was published last.
    listed: Mutex<Vec<IdleShell>>,
    last_closed: Mutex<Option<IdleShellsClosed>>,
    /// One close (by itself or asked for) at a time.
    closing: tokio::sync::Mutex<()>,
    /// Check now.
    poke: Notify,
    sleeps: Mutex<Sleeps>,
    /// What the chats here are or were called since the daemon started.
    chat_names: Mutex<ChatNames>,
    /// Panes of chats that are starting.
    starting: Mutex<HashSet<String>>,
}

/// When the host slept, as the janitor tells: between two looks the wall clock ran ahead of the
/// monotonic clock (which stands still while the host sleeps, on Linux and macOS) by more than
/// [`CHECK_EVERY`]. Sleeps before the daemon started can't be told.
#[derive(Debug, Default)]
struct Sleeps {
    /// The last look: wall clock, monotonic clock.
    last: Option<(Millis, Instant)>,
    /// When it slept (wall clock, from, to), oldest first; at most [`SLEEPS_KEPT`].
    slept: VecDeque<(Millis, Millis)>,
}

impl Sleeps {
    /// Looks at the clocks: true when the host slept since the last look.
    fn look(&mut self, wall: Millis, mono: Instant) -> bool {
        let Some((wall0, mono0)) = self.last.replace((wall, mono)) else { return false };
        let awake = Millis::try_from(mono.saturating_duration_since(mono0).as_millis()).unwrap_or(Millis::MAX);
        let slept = (wall - wall0).saturating_sub(awake);
        if slept <= CHECK_EVERY.as_millis() as Millis {
            return false;
        }
        // Where in the gap it slept is not known: at its end takes the most off a shell used in it.
        self.slept.push_back((wall - slept, wall));
        if self.slept.len() > SLEEPS_KEPT {
            self.slept.pop_front();
        }
        true
    }

    /// `since` moved past the time the host slept between it and `now`: idle time is time awake.
    fn awake_since(&self, since: Millis, now: Millis) -> Millis {
        since + self.slept.iter().map(|&(from, to)| (to.min(now) - from.max(since)).max(0)).sum::<Millis>()
    }
}

static JANITORS: LazyLock<Mutex<HashMap<String, Arc<Janitor>>>> = LazyLock::new(Default::default);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn janitor(session: &str) -> Arc<Janitor> {
    lock(&JANITORS).entry(session.to_string()).or_default().clone()
}

/// Starts the session's janitor (`Ctx::create`).
pub fn start(ctx: &Arc<Ctx>) {
    tokio::spawn(run(ctx.arc()));
}

async fn run(ctx: Arc<Ctx>) {
    let j = janitor(&ctx.herdr_session);
    let mut settings = store::subscribe(&ctx.paths.home);
    let first = settings.borrow_and_update().clone();
    publish(&ctx, &j, &first, Vec::new());
    lock(&j.sleeps).look(now_ms(), Instant::now());
    // Apps re-attach their terminals before the first check: after the daemon started, and after
    // the host slept (their links dropped meanwhile).
    let mut wait = true;
    loop {
        if wait {
            tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                _ = tokio::time::sleep(FIRST_CHECK) => {}
            }
        }
        wait = lock(&j.sleeps).look(now_ms(), Instant::now());
        if wait {
            info!(session = %ctx.herdr_session, "the host slept: idle shells wait for apps to re-attach");
            continue;
        }
        let s = settings.borrow_and_update().clone();
        check(&ctx, &j, &s).await;
        tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            _ = tokio::time::sleep(CHECK_EVERY) => {}
            _ = settings.changed() => {}
            _ = j.poke.notified() => {}
        }
    }
}

/// One check: finds the idle shells, closes them while `auto` is on, publishes the rest.
async fn check(ctx: &Ctx, j: &Janitor, s: &Settings) {
    let mut shells = find(ctx, j, Limits::after(s.minutes)).await;
    if s.auto && !shells.is_empty() {
        let refs: Vec<IdleShellRef> = shells.iter().map(|x| shell_ref(&x.pane_id, &x.terminal_id)).collect();
        let (closed, kept) = close(ctx, j, &refs, How::Auto { minutes: s.minutes }).await;
        for k in &kept {
            debug!(session = %ctx.herdr_session, pane = %k.pane_id, "idle shell kept: {}", k.error.message);
        }
        shells.retain(|x| !closed.iter().any(|c| c.pane_id == x.pane_id));
        summarize(ctx, j, &closed, s.minutes);
    }
    // What a chat left closes sooner, but is listed only once it is idle for the host's time too.
    let now = now_ms();
    shells.retain(|x| now - x.idle_since >= Limits::after(s.minutes).idle);
    publish(ctx, j, s, shells);
}

/// A chat named `name` opened its tab (`pane`, at `cwd`) in the workspace for chats
/// (`ops::agent::open_chat_tab`): the shells other chats left there close now, while the host
/// closes idle shells by itself. In the background, so the chat's start neither waits for it nor
/// fails with it. Its own shell waits for its agent and would pass for one of them: it is left
/// alone until that runs.
pub fn chat_opened(ctx: &Ctx, pane: &str, cwd: &Path, name: &str) {
    let j = janitor(&ctx.herdr_session);
    if let Some(folder) = ctx.chats.folder_of(cwd) {
        lock(&j.chat_names).entry(folder).or_default().insert(name.to_string());
    }
    lock(&j.starting).insert(pane.to_string());
    let (ctx, pane) = (ctx.arc(), pane.to_string());
    tokio::spawn(async move { tokio::join!(close_left(&ctx, &j, &pane), started(&ctx, &j, &pane)) });
}

/// Counts the chat in `pane` as starting until its agent is on the board, [`CHAT_STARTS_WITHIN`]
/// at the most.
async fn started(ctx: &Ctx, j: &Janitor, pane: &str) {
    let deadline = Instant::now() + CHAT_STARTS_WITHIN;
    while ctx.state.agent_by_pane(pane).is_none() && Instant::now() < deadline && !ctx.cancel.is_cancelled() {
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    lock(&j.starting).remove(pane);
}

/// Closes the shells other chats left behind, as one starts in `pane`: now, and [`LEFT_AGAIN`] once
/// more. A chat may have ended right before, or herdr started again: chats come back in new tabs
/// while their old ones are being restored as shells.
async fn close_left(ctx: &Ctx, j: &Janitor, pane: &str) {
    for wait in [Duration::ZERO, LEFT_AGAIN] {
        tokio::time::sleep(wait).await;
        if !store::get(&ctx.paths.home).auto || ctx.cancel.is_cancelled() {
            return;
        }
        // Whether one is on screen or attached is for the close to tell.
        let all = board(ctx, j, false);
        let left: Vec<IdleShellRef> = all.iter().flat_map(|w| &w.panes).filter(|p| p.left_by.is_some() && p.id != pane).map(|p| shell_ref(&p.id, &p.terminal_id)).collect();
        if left.is_empty() {
            continue;
        }
        let (_, kept) = close(ctx, j, &left, How::ChatStarts).await;
        for k in &kept {
            debug!(session = %ctx.herdr_session, pane = %k.pane_id, "a chat's shell kept: {}", k.error.message);
        }
    }
}

fn shell_ref(pane_id: &str, terminal_id: &str) -> IdleShellRef {
    IdleShellRef { pane_id: pane_id.to_string(), terminal_id: terminal_id.to_string() }
}

fn publish(ctx: &Ctx, j: &Janitor, s: &Settings, shells: Vec<IdleShell>) {
    *lock(&j.listed) = shells.clone();
    let last_closed = lock(&j.last_closed).clone();
    ctx.state.set_idle_shells(Some(IdleShells { auto: s.auto, minutes: s.minutes, shells, last_closed, notice: s.notice.clone() }));
}

/// The published shells with the given settings.
fn published(j: &Janitor, s: &Settings) -> IdleShells {
    IdleShells { auto: s.auto, minutes: s.minutes, shells: lock(&j.listed).clone(), last_closed: lock(&j.last_closed).clone(), notice: s.notice.clone() }
}

fn herdr_down(ctx: &Ctx) -> bool {
    crate::herdr_health::current(&ctx.herdr_session).is_some_and(|h| h.panes_lost())
}

/// A herdr window may show the session: Linux counts the herdr TUIs attached to it and the bridges
/// of herdr windows on other computers; elsewhere it can't be told.
fn herdr_window(ctx: &Ctx) -> bool {
    crate::herdr_health::idle::windows(&ctx.herdr_session, &ctx.herdr.endpoint().socket).is_none_or(|n| n > 0)
}

/// The board as the rules see it, now.
fn board(ctx: &Ctx, j: &Janitor, window: bool) -> Vec<WorkspaceFacts> {
    let state = ctx.state.snapshot();
    let parked = ctx.state.parked_all();
    let attached: HashSet<String> = ctx.terms.panes().into_iter().collect();
    let mut all = rules::facts(&state.workspaces, &state.agents, &parked, &attached, window);
    let mut names = lock(&j.chat_names);
    rules::learn_names(&mut names, &ctx.chats, &state.agents);
    let chats = Chats { root: &ctx.chats, names: &names, starting: &lock(&j.starting) };
    rules::mark_left(&mut all, chats, &state.workspaces, &state.agents, now_ms());
    all
}

async fn find(ctx: &Ctx, j: &Janitor, limits: Limits) -> Vec<IdleShell> {
    if herdr_down(ctx) {
        lock(&j.watched).clear();
        return Vec::new();
    }
    let now = now_ms();
    let all = board(ctx, j, herdr_window(ctx));
    let candidates: Vec<&PaneFacts> = all.iter().flat_map(|w| w.panes.iter().filter(move |p| rules::screen(w, p).is_ok())).collect();
    {
        let ids: HashSet<&str> = candidates.iter().map(|p| p.id.as_str()).collect();
        lock(&j.watched).retain(|k, _| ids.contains(k.as_str()));
    }
    if candidates.is_empty() {
        return Vec::new();
    }
    let sys = probe::System::scan().await;
    let shells = ctx.state.pane_shells();
    let mut probes = HashMap::new();
    for p in candidates {
        let pr = probe_pane(ctx, j, &sys, &shells, p, now).await;
        probes.insert(p.id.clone(), pr);
    }
    let jobs = ctx.state.pane_last_jobs();
    let mut out: Vec<IdleShell> = rules::assess(&all, &probes, now, limits)
        .into_iter()
        .filter_map(|(wi, pi, verdict)| {
            let since = verdict.ok()?;
            let (w, p) = (&all[wi], &all[wi].panes[pi]);
            Some(IdleShell {
                pane_id: p.id.clone(),
                terminal_id: p.terminal_id.clone(),
                workspace_id: w.id.clone(),
                workspace: w.label.clone(),
                cwd: p.cwd.clone().or_else(|| Some(w.cwd.clone())).filter(|c| !c.is_empty()),
                shell: shell_name(probes.get(&p.id)),
                idle_since: since,
                last_command: jobs.get(&p.id).cloned(),
                closes_workspace: w.panes.len() == 1,
            })
        })
        .collect();
    out.sort_by_key(|x| x.idle_since);
    out
}

/// `bash` for a login shell's `-bash`.
fn shell_name(p: Option<&rules::Probe>) -> String {
    p.and_then(|p| p.shell.as_deref()).unwrap_or("shell").trim_start_matches('-').to_string()
}

/// What the host says about a pane's shell: `/proc` where readable, else herdr; where the
/// terminal's times are unknown, since when its screen is unchanged. Its quiet time is moved past
/// the time the host slept since ([`Sleeps::awake_since`]): idle time is time awake.
async fn probe_pane(ctx: &Ctx, j: &Janitor, sys: &probe::System, shells: &HashMap<String, u32>, pane: &PaneFacts, now: Millis) -> rules::Probe {
    let known = shells.get(&pane.id).copied();
    let mut p = match known.and_then(|pid| sys.linux(pid)) {
        Some(p) => p,
        None => match ctx.herdr.pane_process_info(&pane.id).await {
            Ok(info) => info.shell_pid.filter(|pid| Some(*pid) != known).and_then(|pid| sys.linux(pid)).unwrap_or_else(|| sys.from_info(&info)),
            Err(_) => rules::Probe::default(),
        },
    };
    if p.quiet_since.is_none() {
        if p.at_prompt == Some(true) {
            p.quiet_since = watch_screen(ctx, j, pane, now).await;
        } else {
            // Something runs (or can't be told): watching starts over once it is back at its prompt.
            lock(&j.watched).remove(&pane.id);
        }
    }
    p.quiet_since = p.quiet_since.map(|q| lock(&j.sleeps).awake_since(q, now));
    p
}

/// Since when the pane's screen and scrollback are unchanged, as far as hostd watched them: a
/// screen seen for the first time (or changed) counts from now.
async fn watch_screen(ctx: &Ctx, j: &Janitor, pane: &PaneFacts, now: Millis) -> Option<Millis> {
    let read = ctx.herdr.pane_read(&pane.id, ReadOptions::new(ReadSource::Recent).lines(WATCH_LINES)).await.ok()?;
    let mut h = DefaultHasher::new();
    read.text.hash(&mut h);
    let hash = h.finish();
    let mut watched = lock(&j.watched);
    match watched.get(&pane.id) {
        Some(w) if w.terminal_id == pane.terminal_id && w.hash == hash => Some(w.since),
        _ => {
            watched.insert(pane.id.clone(), Watched { terminal_id: pane.terminal_id.clone(), hash, since: now });
            Some(now)
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum How {
    /// By itself, after `minutes` idle.
    Auto { minutes: u32 },
    /// By itself, as a chat starts beside the shells others left.
    ChatStarts,
    /// Someone picked it in TeleFlock.
    Asked,
}

/// A shell closed.
struct Closed {
    pane_id: String,
    workspace: String,
    /// A chat had left it.
    left: bool,
}

/// Closes the shells, each checked again right before (one batch at a time per session).
async fn close(ctx: &Ctx, j: &Janitor, refs: &[IdleShellRef], how: How) -> (Vec<Closed>, Vec<IdleShellKept>) {
    let _one = j.closing.lock().await;
    let limits = match how {
        How::ChatStarts => Limits::CHAT_STARTS,
        How::Auto { .. } | How::Asked => Limits::after(store::get(&ctx.paths.home).minutes),
    };
    let sys = probe::System::scan().await;
    let window = herdr_window(ctx);
    let mut closed = Vec::new();
    let mut kept = Vec::new();
    for r in refs {
        match close_one(ctx, j, &sys, window, limits, r, how).await {
            Ok(c) => closed.push(c),
            Err(error) => kept.push(IdleShellKept { pane_id: r.pane_id.clone(), error }),
        }
    }
    if !closed.is_empty() {
        ctx.state.refresh();
    }
    (closed, kept)
}

fn keep_err(k: Keep) -> ApiError {
    ApiError::new("busy", format!("Kept: {}.", k.reason()))
}

async fn close_one(ctx: &Ctx, j: &Janitor, sys: &probe::System, window: bool, limits: Limits, r: &IdleShellRef, how: How) -> Result<Closed, ApiError> {
    if herdr_down(ctx) {
        return Err(ApiError::new("unavailable", "herdr is not running").retryable());
    }
    let all = board(ctx, j, window);
    let Some((w, p)) = all.iter().find_map(|w| w.panes.iter().find(|p| p.id == r.pane_id).map(|p| (w, p))) else {
        return Err(ApiError::new("not_found", "It is closed already."));
    };
    let moved = || ApiError::new("conflict", "Kept: its pane shows another terminal now.");
    if p.terminal_id != r.terminal_id {
        return Err(moved());
    }
    rules::screen(w, p).map_err(keep_err)?;
    // herdr's own view, now: the pane, and what else its workspace (its tab, when a chat left it)
    // holds.
    let pane = ctx.herdr.pane_get(&r.pane_id).await.map_err(herdr_err)?;
    if pane.terminal_id != r.terminal_id {
        return Err(moved());
    }
    if pane.agent.is_some() {
        return Err(keep_err(Keep::Agent));
    }
    if let Some(label) = &p.left_by {
        let tab = ctx.herdr.tab_get(&pane.tab_id).await.map_err(herdr_err)?;
        if tab.label != *label || tab.pane_count != 1 {
            return Err(keep_err(Keep::Taken));
        }
    } else {
        let others = ctx.herdr.pane_list(Some(&w.id)).await.map_err(herdr_err)?;
        if others.iter().any(|x| x.agent.is_some()) {
            return Err(keep_err(Keep::WorkspaceAgent));
        }
    }
    let now = now_ms();
    let probe = probe_pane(ctx, j, sys, &ctx.state.pane_shells(), p, now).await;
    let since = rules::verdict(w, p, Some(&probe), now, limits).map_err(keep_err)?;
    // A main checkout's last pane: its workspace closes alone, the worktrees grouped under it stay.
    if !crate::ops::workspace::close::close_pane(ctx, &r.pane_id).await.map_err(herdr_err)? {
        return Err(ApiError::new("not_found", "It is closed already."));
    }
    lock(&j.watched).remove(&r.pane_id);
    let shell = shell_name(Some(&probe));
    let folder = p.cwd.as_deref().filter(|c| !c.is_empty()).unwrap_or(&w.cwd);
    info!(session = %ctx.herdr_session, pane = %r.pane_id, workspace = %w.label, cwd = %folder, ?how, "closed idle shell");
    let how_text = match (how, &p.left_by) {
        (How::Asked, _) => "closed from TeleFlock".to_string(),
        (How::ChatStarts, _) => "closed automatically as a chat started".to_string(),
        (How::Auto { .. }, Some(_)) => "closed automatically, its chat ended".to_string(),
        (How::Auto { minutes }, None) => format!("closed automatically after {} idle", span(i64::from(minutes) * 60_000)),
    };
    let detail = format!("{} · no input or output for {} · {how_text}", tilde(folder), span(now - since));
    let title = match &p.left_by {
        Some(chat) => format!("Closed idle shell {shell} left by chat {chat}"),
        None => format!("Closed idle shell {shell}"),
    };
    ctx.state.record_activity_as("", &w.label, ActivityKind::ShellClosed, title, Some(detail));
    Ok(Closed { pane_id: r.pane_id.clone(), workspace: w.label.clone(), left: p.left_by.is_some() })
}

/// One notification for the idle shells a check closed by itself; the page's `lastClosed`. Not for
/// what chats left: nobody was using those.
fn summarize(ctx: &Ctx, j: &Janitor, closed: &[Closed], minutes: u32) {
    let closed: Vec<&Closed> = closed.iter().filter(|c| !c.left).collect();
    if closed.is_empty() {
        return;
    }
    let mut workspaces: Vec<String> = Vec::new();
    for c in &closed {
        if !workspaces.contains(&c.workspace) {
            workspaces.push(c.workspace.clone());
        }
    }
    let n = closed.len();
    let title = if n == 1 { "Closed an idle shell".to_string() } else { format!("Closed {n} idle shells") };
    let body = format!("{}: no agent, nothing running, no input or output for {}.", list(&workspaces), span(i64::from(minutes) * 60_000));
    let at = now_ms();
    *lock(&j.last_closed) = Some(IdleShellsClosed { at, count: n as u32, workspaces });
    // Opening it (or its Review button) opens the host's Cleanup page at its idle shells.
    let review = NotifyAction { id: HostPage::IdleShells.action_id().to_string(), label: "Review".into(), answer: None };
    ctx.state.broadcast_notification(Notification { id: new_id("n"), at, kind: NotifyKind::Info, agent_id: String::new(), title, body, request_id: None, actions: vec![review], waits: None });
}

/// `a`, `a and b`, `a, b and c`, `a, b, c and 2 more`.
fn list(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [a] => a.clone(),
        [a, b] => format!("{a} and {b}"),
        [a, b, c] => format!("{a}, {b} and {c}"),
        [a, b, c, rest @ ..] => format!("{a}, {b}, {c} and {} more", rest.len()),
    }
}

/// `20 s`, `45 min`, `26 h`, `3 days`.
fn span(ms: Millis) -> String {
    let min = (ms / 60_000).max(0);
    if min == 0 {
        format!("{} s", (ms / 1000).max(0))
    } else if min < 120 {
        format!("{min} min")
    } else if min < 72 * 60 {
        format!("{} h", (min + 30) / 60)
    } else {
        format!("{} days", (min + 720) / 1440)
    }
}

fn tilde(path: &str) -> String {
    let home = crate::paths::home_dir();
    match std::path::Path::new(path).strip_prefix(&home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".to_string(),
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => path.to_string(),
    }
}

/// `cleanup.idleShellsSet`.
pub fn set(ctx: &Ctx, p: &IdleShellsSetParams) -> Result<IdleShells, ApiError> {
    let s = store::set(&ctx.paths.home, p.auto, p.minutes)?;
    let j = janitor(&ctx.herdr_session);
    let now = now_ms();
    let mut shells = lock(&j.listed).clone();
    shells.retain(|x| now - x.idle_since >= i64::from(s.minutes) * 60_000);
    publish(ctx, &j, &s, shells);
    Ok(published(&j, &s))
}

/// `cleanup.idleShellsClose`.
pub async fn close_asked(ctx: &Ctx, p: &IdleShellsCloseParams) -> Result<IdleShellsCloseResult, ApiError> {
    let j = janitor(&ctx.herdr_session);
    let (closed, kept) = close(ctx, &j, &p.shells, How::Asked).await;
    let s = store::get(&ctx.paths.home);
    let mut shells = lock(&j.listed).clone();
    shells.retain(|x| !closed.iter().any(|c| c.pane_id == x.pane_id));
    publish(ctx, &j, &s, shells);
    // The list again, from what herdr shows once it settled.
    j.poke.notify_one();
    Ok(IdleShellsCloseResult { closed: closed.into_iter().map(|c| c.pane_id).collect(), kept, idle: published(&j, &s) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words() {
        assert_eq!(list(&["a".into()]), "a");
        assert_eq!(list(&["a".into(), "b".into(), "c".into()]), "a, b and c");
        assert_eq!(list(&["a".into(), "b".into(), "c".into(), "d".into(), "e".into()]), "a, b, c and 2 more");
        assert_eq!(span(20_900), "20 s");
        assert_eq!(span(45 * 60_000), "45 min");
        assert_eq!(span(26 * 3_600_000 + 10 * 60_000), "26 h");
        assert_eq!(span(24 * 3_600_000), "24 h");
        assert_eq!(span(7 * 86_400_000), "7 days");
        assert_eq!(tilde(&crate::paths::home_dir().join("src/spx").display().to_string()), "~/src/spx");
        assert_eq!(tilde("/srv/x"), "/srv/x");
        assert_eq!(shell_name(Some(&rules::Probe { shell: Some("-bash".into()), ..Default::default() })), "bash");
    }

    /// A laptop host asleep over a weekend: the time it slept is no idle time, and waking is
    /// seen (the janitor then waits for apps to re-attach before it checks).
    #[test]
    fn time_the_host_slept_is_not_idle_time() {
        const H: Millis = 3_600_000;
        let (wall, mono) = (1_000 * H, Instant::now());
        let mut s = Sleeps::default();
        assert!(!s.look(wall, mono), "nothing to compare yet");
        // A minute awake, then a check that ran long: no sleep.
        assert!(!s.look(wall + 60_000, mono + Duration::from_secs(60)));
        assert!(!s.look(wall + 200_000, mono + Duration::from_secs(200)));
        // 60 h on the wall clock, 50 s of them awake.
        let woke = wall + 200_000 + 60 * H;
        assert!(s.look(woke, mono + Duration::from_secs(250)));
        // Last used 2 h before the first look: idle since then for 2 h and 250 s awake.
        let used = wall - 2 * H;
        assert_eq!(woke - s.awake_since(used, woke), 2 * H + 250_000);
        // Used after waking: nothing to take off.
        assert_eq!(s.awake_since(woke + 1_000, woke + 5_000), woke + 1_000);
        // Awake again: a minute later is no new sleep, and the old one still counts.
        assert!(!s.look(woke + 60_000, mono + Duration::from_secs(310)));
        assert_eq!(woke + 60_000 - s.awake_since(used, woke + 60_000), 2 * H + 310_000);
    }

    /// What chats leave in the workspace for chats, closed through a herdr that answers from its
    /// own state, with a real shell at its prompt in every pane.
    #[cfg(target_os = "linux")]
    mod chats {
        use super::*;
        use serde_json::{Value, json};
        use tf_herdr::{AgentInfo, AgentStatus, PaneInfo, Snapshot, TabInfo, WorkspaceInfo};
        use tf_proto::ServerMsg;

        use crate::clients::ClientHandle;
        use crate::state::StateHandle;
        use probe::fake::Shell;

        const MIN: i64 = 60;

        struct Herdr {
            now: Snapshot,
            shells: HashMap<String, u32>,
            closed: Vec<String>,
            /// The workspace went right after it was listed.
            workspace_gone: bool,
            made: Vec<String>,
        }

        impl Herdr {
            fn answer(&mut self, method: &str, params: &Value) -> Result<Value, &'static str> {
                let id = |k: &str| params[k].as_str().unwrap_or_default().to_string();
                match method {
                    "ping" => Ok(json!({ "type": "pong", "version": "0.9.5", "protocol": 22 })),
                    "workspace.list" => Ok(json!({ "workspaces": self.now.workspaces })),
                    "workspace.get" => self.now.workspaces.iter().find(|w| w.workspace_id == id("workspace_id")).map(|w| json!({ "workspace": w })).ok_or("workspace_not_found"),
                    "tab.get" => self.now.tabs.iter().find(|t| t.tab_id == id("tab_id")).map(|t| json!({ "tab": t })).ok_or("tab_not_found"),
                    "pane.list" => Ok(json!({ "panes": self.now.panes })),
                    "pane.get" => self.now.panes.iter().find(|p| p.pane_id == id("pane_id")).map(|p| json!({ "pane": p })).ok_or("pane_not_found"),
                    "pane.process_info" => {
                        let shell = self.shells.get(&id("pane_id")).ok_or("pane_not_found")?;
                        let front = json!([{ "pid": shell, "name": "sh", "cmdline": "sh" }]);
                        Ok(json!({ "process_info": { "pane_id": id("pane_id"), "shell_pid": shell, "foreground_process_group_id": shell, "foreground_processes": front } }))
                    }
                    "pane.close" => {
                        self.now.panes.retain(|p| p.pane_id != id("pane_id"));
                        self.closed.push(id("pane_id"));
                        Ok(json!({ "type": "ok" }))
                    }
                    "tab.create" if self.workspace_gone => Err("workspace_not_found"),
                    "workspace.create" => {
                        self.made.push(id("label"));
                        Ok(json!({ "workspace": { "workspace_id": "w2" }, "tab": { "tab_id": "w2:t1" }, "root_pane": { "pane_id": "w2:p1" } }))
                    }
                    "tab.rename" => {
                        self.made.push(id("label"));
                        Ok(json!({ "type": "ok" }))
                    }
                    _ => Err("unknown_method"),
                }
            }
        }

        struct Rig {
            ctx: Arc<Ctx>,
            j: Arc<Janitor>,
            herdr: Arc<Mutex<Herdr>>,
            shells: Vec<Shell>,
            app: ClientHandle,
            _dirs: (tempfile::TempDir, std::path::PathBuf),
        }

        impl Rig {
            /// The workspace for chats, a tab per `(label, chat folder, idle seconds)`: `w1:p1`, …
            async fn new(tabs: &[(&str, &str, i64)]) -> Rig {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

                static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                let session = format!("left-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
                let td = tempfile::tempdir().unwrap();
                let (bridge, bridge_dir) = crate::bridge::fake::handle();
                let persist = crate::state::persist::Persist::load(td.path().join("state.json"));
                let stopped = tokio_util::sync::CancellationToken::new();
                stopped.cancel();
                let omp = crate::omp::OmpHandle::start(0, persist.clone(), stopped, bridge.clone()).await;
                let state = StateHandle::new(&session, persist, omp.clone(), bridge.clone());
                let ctx = Ctx::for_test(&session, td.path(), state, omp, bridge).await;
                std::fs::create_dir_all(ctx.chats.path()).unwrap();
                let info = tf_proto::ClientInfo { app: "teleflock-desktop".into(), version: "0.10.1".into(), platform: "linux".into(), device: "Desk".into(), features: None };
                let app = ClientHandle::new("c1".into(), info);
                ctx.state.attach_client(&app);

                let mut now = Snapshot::default();
                let mut shells = Vec::new();
                for (i, (label, folder, idle)) in tabs.iter().enumerate() {
                    let (tab_id, pane_id) = (format!("w1:t{}", i + 1), format!("w1:p{}", i + 1));
                    let cwd = Some(ctx.chats.path().join(folder).display().to_string());
                    now.tabs.push(TabInfo { tab_id: tab_id.clone(), workspace_id: "w1".into(), number: i as u32 + 1, label: label.to_string(), pane_count: 1, ..Default::default() });
                    now.panes.push(PaneInfo { terminal_id: format!("term-{pane_id}"), pane_id, workspace_id: "w1".into(), tab_id, cwd, ..Default::default() });
                    shells.push(Shell::idle_for(*idle));
                }
                now.workspaces.push(WorkspaceInfo { workspace_id: "w1".into(), number: 1, label: "Chats".into(), pane_count: tabs.len() as u32, tab_count: tabs.len() as u32, ..Default::default() });
                let pids = now.panes.iter().zip(&shells).map(|(p, s)| (p.pane_id.clone(), s.pid)).collect();
                ctx.state.rebuild_with(Some(now.clone()));

                let herdr = Arc::new(Mutex::new(Herdr { now, shells: pids, closed: Vec::new(), workspace_gone: false, made: Vec::new() }));
                let listener = tokio::net::UnixListener::bind(td.path().join("herdr.sock")).unwrap();
                let serving = herdr.clone();
                tokio::spawn(async move {
                    while let Ok((stream, _)) = listener.accept().await {
                        let herdr = serving.clone();
                        tokio::spawn(async move {
                            let (r, mut w) = stream.into_split();
                            let mut lines = BufReader::new(r).lines();
                            while let Ok(Some(line)) = lines.next_line().await {
                                let req: Value = serde_json::from_str(&line).unwrap();
                                let reply = match lock(&herdr).answer(req["method"].as_str().unwrap_or_default(), &req["params"]) {
                                    Ok(result) => json!({ "id": req["id"], "result": result }),
                                    Err(code) => json!({ "id": req["id"], "error": { "code": code, "message": code } }),
                                };
                                w.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                            }
                        });
                    }
                });
                let j = janitor(&session);
                Rig { ctx, j, herdr, shells, app, _dirs: (td, bridge_dir) }
            }

            /// The board, now that omp runs in `pane` as `name` (`None`: it exited).
            fn omp(&self, pane: &str, name: Option<&str>) {
                let mut h = lock(&self.herdr);
                h.now.agents.retain(|a| a.pane_id != pane);
                if let Some(name) = name {
                    let p = h.now.panes.iter().find(|p| p.pane_id == pane).unwrap().clone();
                    let agent = AgentInfo { terminal_id: p.terminal_id, name: Some(name.into()), agent: Some("omp".into()), agent_status: AgentStatus::Idle, pane_id: p.pane_id, tab_id: p.tab_id, workspace_id: p.workspace_id, cwd: p.cwd, ..Default::default() };
                    h.now.agents.push(agent);
                }
                self.ctx.state.rebuild_with(Some(h.now.clone()));
            }

            async fn check(&self) -> Vec<String> {
                check(&self.ctx, &self.j, &store::get(&self.ctx.paths.home)).await;
                self.closed()
            }

            /// What closed since the last look, off the board now.
            fn closed(&self) -> Vec<String> {
                let mut h = lock(&self.herdr);
                self.ctx.state.rebuild_with(Some(h.now.clone()));
                std::mem::take(&mut h.closed)
            }

            fn listed(&self) -> Vec<String> {
                self.ctx.state.snapshot().info.idle_shells.unwrap().shells.into_iter().map(|s| s.pane_id).collect()
            }

            fn activity(&self) -> Vec<String> {
                let (events, _) = self.ctx.state.activity_page(None, 10, None);
                events.into_iter().filter(|e| e.kind == ActivityKind::ShellClosed).map(|e| format!("{}: {}", e.agent_name, e.title)).collect()
            }

            fn notifications(&self) -> usize {
                let mut lines = Vec::new();
                self.app.take_batch(&mut lines);
                lines.iter().filter(|l| matches!(serde_json::from_str(l), Ok(ServerMsg::Notify { .. }))).count()
            }
        }

        async fn until(what: &str, done: impl Fn() -> bool) {
            for _ in 0..200 {
                if done() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("{what}");
        }

        /// Chat `next` opens its tab (`w1:p4`, its shell slow to start) beside an ended chat's
        /// shell, a live chat and a terminal of the user's: only the ended chat's shell goes. Once
        /// `next` ran, its own shell is one a chat left too.
        #[tokio::test]
        async fn a_chats_start_closes_the_shells_other_chats_left() {
            let rig = Rig::new(&[("trip", "trip-abc123", MIN), ("plan", "plan-def456", MIN), ("3", "trip-abc123", MIN), ("next", "next-ghi789", MIN)]).await;
            rig.omp("w1:p2", Some("plan"));
            chat_opened(&rig.ctx, "w1:p4", &rig.ctx.chats.path().join("next-ghi789"), "next");
            until("trip's shell closes", || !lock(&rig.herdr).closed.is_empty()).await;
            drop(rig.j.closing.lock().await);
            assert_eq!(rig.closed(), ["w1:p1"]);
            assert_eq!(rig.activity(), ["Chats: Closed idle shell sh left by chat trip"]);
            // The janitor finds nothing more, `next` still starting however long its shell takes.
            rig.shells[3].last_used(10 * MIN);
            assert!(rig.check().await.is_empty());
            rig.omp("w1:p4", Some("next"));
            until("next runs", || lock(&rig.j.starting).is_empty()).await;
            assert!(rig.check().await.is_empty());
            rig.omp("w1:p4", None);
            assert_eq!(rig.check().await, ["w1:p4"]);
            assert_eq!(rig.notifications(), 0);
        }

        /// The janitor alone: 2 minutes, not the host's day, down to the workspace's last pane.
        #[tokio::test]
        async fn the_janitor_closes_them_after_two_minutes() {
            let rig = Rig::new(&[("trip", "trip-abc123", 3 * MIN), ("plan", "plan-def456", MIN)]).await;
            rig.omp("w1:p2", Some("plan"));
            assert_eq!(rig.check().await, ["w1:p1"]);
            rig.omp("w1:p2", None);
            assert!(rig.check().await.is_empty(), "used a minute ago");
            rig.shells[1].last_used(3 * MIN);
            assert_eq!(rig.check().await, ["w1:p2"]);
            assert_eq!(rig.activity().len(), 2);
            assert_eq!(rig.notifications(), 0);
            assert!(rig.ctx.state.snapshot().info.idle_shells.unwrap().last_closed.is_none());
        }

        /// "Close idle shells" off: nothing closes by itself. One idle for the host's own time is
        /// listed like any other shell and closes when picked.
        #[tokio::test]
        async fn a_host_that_keeps_idle_shells_keeps_these() {
            let rig = Rig::new(&[("trip", "trip-abc123", 3 * MIN), ("plan", "plan-def456", MIN)]).await;
            rig.omp("w1:p2", Some("plan"));
            store::set(&rig.ctx.paths.home, Some(false), None).unwrap();
            close_left(&rig.ctx, &rig.j, "w1:p9").await;
            assert!(rig.check().await.is_empty());
            assert!(rig.listed().is_empty(), "idle for 3 of the host's 1440 minutes");
            rig.shells[0].last_used(25 * 60 * MIN);
            assert!(rig.check().await.is_empty());
            assert_eq!(rig.listed(), ["w1:p1"]);
            let picked = IdleShellsCloseParams { shells: vec![shell_ref("w1:p1", "term-w1:p1")] };
            assert_eq!(close_asked(&rig.ctx, &picked).await.unwrap().closed, ["w1:p1"]);
        }

        /// herdr knows better than the board: the tab was split, or named, since.
        #[tokio::test]
        async fn a_tab_someone_took_since_stays() {
            let rig = Rig::new(&[("trip", "trip-abc123", 3 * MIN), ("plan", "plan-def456", 3 * MIN)]).await;
            {
                let mut h = lock(&rig.herdr);
                h.now.tabs[0].pane_count = 2;
                h.now.tabs[1].label = "notes".into();
            }
            check(&rig.ctx, &rig.j, &store::get(&rig.ctx.paths.home)).await;
            assert!(lock(&rig.herdr).closed.is_empty());
        }

        /// The last shell, and `Chats` with it, closes between herdr's list and the new chat's tab:
        /// the chat gets a new `Chats`.
        #[tokio::test]
        async fn a_chat_makes_the_workspace_that_just_went_again() {
            let rig = Rig::new(&[("trip", "trip-abc123", 3 * MIN)]).await;
            lock(&rig.herdr).workspace_gone = true;
            let spec: tf_proto::AgentSpec = serde_json::from_value(json!({ "kind": "omp", "name": "next", "plan": false })).unwrap();
            // This herdr starts no agents: the launch fails after its tab opened.
            let err = crate::ops::agent::start_agent(&rig.ctx, tf_proto::StartTarget::Chat {}, &spec, None).await.unwrap_err();
            assert!(err.message.contains("unknown_method"), "{err:?}");
            assert_eq!(lock(&rig.herdr).made, ["Chats", "next"]);
        }
    }
}
