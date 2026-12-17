//! Prune: free a worktree's rebuildable folders and keep the worktree (architecture §3.17
//! "Rebuildable folders"). `cleanup.prunePlan` says exactly what a prune deletes, asked now;
//! `cleanup.prune` deletes just that, as the user confirmed it, as one run per daemon the app
//! follows (`cleanup.pruneStatus`).
//!
//! **Plan**, per worktree (4 at a time): a linked worktree of the repository the page listed it
//! under (never a main checkout), its folders with a rebuildable name found now
//! (`rebuild::find_now`, never inside a folder the ledger lists as set aside), the ones git
//! ignores whole (`rebuild::ignored`; the others are `kept` with why), nothing using it or them
//! (`inuse.rs`: agents, services, terminals, processes working in it, sitting in one of those
//! folders or holding a file in one open → `busy`), each measured (the scans' measurement while it
//! is the same folder, recent, and its folders' stamps held since (`size::fingerprint`), so a
//! checkout cloned into it since is seen; else now) with what makes it again and its identity
//! (`id`). One that holds a checkout anywhere (git's or another system's, `rebuild::CHECKOUTS`), or
//! a build tree configured near its top, is `kept`, saying where.
//!
//! **Prune**, per worktree in order: each confirmed folder named as a rebuildable one
//! (`rebuild::NAMES`) and never in a checkout's own folder (`.git`, `.hg`, …; else the request is
//! refused), then the same checks again right before, in the order that keeps the window small:
//! (a) the slow ones first (its registration, git's ignore rules for the confirmed folders), then
//! per folder (b) what uses the worktree or a confirmed folder not gone yet (omp's services, then
//! the board and the processes, read last) and (c) at once its deletion (`delete.rs`: reached
//! without a link, still the folder planned, on the worktree's disk and mount, in no nested
//! checkout and no checkout itself; a disk or bind mount inside, a checkout inside and a build
//! tree configured near its top left alone). Something using the worktree or any confirmed folder
//! before its first folder goes keeps all of it; later, the folders left. Only the confirmed
//! folders are ever deleted: never the worktree, its branch, its uncommitted changes, a checkout,
//! or another file.
//!
//! **Set aside, then emptied** (`aside.rs`): each folder is renamed in its own folder to a name of
//! its own, recorded first in the ledger in tf-hostd's home (its worktree absolute and resolved),
//! before anything in it is deleted. Stop (`cleanup.pruneCancel`) is looked at between folders
//! and every 64 entries: what is left of the folder going then waits under that name, as it does
//! when tf-hostd stops or restarts midway; the folders not started stay as they are.
//! `cleanup.pruneStatus` lists what waits (`leftovers`), checked when tf-hostd starts;
//! `cleanup.pruneLeftovers` deletes it as a run of its own, each one checked again as a prune's
//! folders are: its worktree a linked worktree git lists, nothing using it or that folder, and
//! still the folder set aside. Scans, plans and the worktree's `git status` know what is set aside
//! from the ledger alone ([`aside_in`]), never by a name.
//!
//! **After**: the run says what each folder freed and what stayed; the worktree's row says what was
//! pruned and what makes it again (`CleanupWorktree.pruned`, kept in the cleanup cache until those
//! folders are back), and its size is checked again by the next scan.

use std::cell::RefCell;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures::StreamExt;
use futures::future::BoxFuture;
use tf_proto::{
    ApiError, CleanupPlanRef, CleanupPruneFolderResult, CleanupPruneKept, CleanupPruneLeftoversParams, CleanupPruneParams, CleanupPrunePlan,
    CleanupPrunePlanParams, CleanupPrunePlanned, CleanupPruneResult, CleanupPruneRun, CleanupPruneStatus, CleanupPruneTarget, CleanupRebuildFolder,
    Millis, PruneState,
};
use tokio::sync::watch;

use super::aside::{Ledger, Tomb};
use super::delete::{self, Refused};
use super::inuse;
use super::rebuild::{self, FolderMemo, Measured, PrunedFolder};
use super::scan::{self, BoardNow};
use super::schedule::paced;
use super::signals::age;
use super::size::{self, Budget, Touched};
use super::{discard, remove};
use crate::ops::Ctx;
use crate::ops::fs::resolve_path;
use crate::util::now_ms;

/// Worktrees a plan or a prune takes at most.
const MAX_WORKTREES: usize = 200;
/// Worktrees a plan asks about at once.
const PLAN_AT_ONCE: usize = 4;
/// A plan answers within this (the app waits 30 s): a worktree not started by then is answered
/// `timeout` (ask again), and a folder not measured by then has the scans' measurement, said as
/// such (`scannedAt`), else what it was measured to so far (a lower bound, `partial`).
const PLAN_TIME: Duration = Duration::from_secs(22);
/// With less time than this left, a folder the scans measured is not looked at again.
const LAST_LOOK: Duration = Duration::from_millis(300);
/// A measurement the scans made is shown as it is while it is this young.
const MEASURED_FOR: Duration = Duration::from_secs(6 * 3600);
/// Longest `waitMs`.
const WAIT_MAX_MS: u32 = 20_000;
/// Processes named in a refusal at most.
const PROCESSES: usize = 6;
/// Folders with a rebuildable name a plan says it leaves, at most.
const KEPT_SHOWN: usize = 8;
/// What is left of a folder set aside is written to the ledger at most this often while it goes.
const LEFT_EVERY: Duration = Duration::from_secs(2);

/// What uses a worktree now (`inuse.rs`) as a refusal, given its folder and the folders about to
/// go: the live checks ([`live`]), or a test's.
pub(crate) type Using = Arc<dyn Fn(PathBuf, Vec<PathBuf>) -> BoxFuture<'static, Option<ApiError>> + Send + Sync>;

/// The live checks: omp's services first (slow), then the board and the processes, read last.
fn live(ctx: Arc<Ctx>) -> Using {
    Arc::new(move |path, folders| {
        let ctx = ctx.clone();
        Box::pin(async move {
            let mut what = inuse::service_users(&path).await;
            {
                let board = BoardNow::of(&ctx);
                what.extend(inuse::board_users(&board.workspaces, &board.agents, &path));
            }
            let p = path.clone();
            let procs = tokio::task::spawn_blocking(move || inuse::process_users(&p, &folders, PROCESSES)).await.unwrap_or_default();
            what.extend(procs.iter().map(inuse::User::words));
            (!what.is_empty()).then(|| inuse::refusal(&path, &what))
        })
    })
}

// ───────────────────────────── plan ─────────────────────────────

/// `cleanup.prunePlan`.
pub async fn plan(ctx: &Ctx, p: &CleanupPrunePlanParams) -> Result<CleanupPrunePlan, ApiError> {
    if p.worktrees.len() > MAX_WORKTREES {
        return Err(ApiError::new("invalid_params", format!("cleanup.prunePlan takes at most {MAX_WORKTREES} worktrees")));
    }
    Ok(plan_with(&ctx.herdr_session, &p.worktrees, &live(ctx.arc())).await)
}

/// [`plan`] with the checks of `using`; memos of herdr session `session`'s scans.
pub(crate) async fn plan_with(session: &str, refs: &[CleanupPlanRef], using: &Using) -> CleanupPrunePlan {
    let deadline = Instant::now() + PLAN_TIME;
    let asks: Vec<_> = refs.iter().map(|r| planned(session, r, deadline, using)).collect();
    let worktrees = futures::stream::iter(asks).buffered(PLAN_AT_ONCE).collect().await;
    CleanupPrunePlan { worktrees }
}

/// One worktree of a plan; one not started by `deadline` is answered `timeout`, so the plan
/// answers in time however many worktrees it asks about.
async fn planned(session: &str, r: &CleanupPlanRef, deadline: Instant, using: &Using) -> CleanupPrunePlanned {
    let mut out = CleanupPrunePlanned { path: r.path.clone(), folders: Vec::new(), bytes: 0, partial: false, kept: Vec::new(), incomplete: false, error: None };
    if Instant::now() >= deadline {
        out.error = Some(
            ApiError::new("timeout", format!("{}: there was no time left to look at it", r.path)).with_hint("Ask again for fewer worktrees, or prune these first.").retryable(),
        );
        return out;
    }
    match plan_folders(session, r, deadline, using).await {
        Ok(p) => {
            out.bytes = p.folders.iter().map(|f| f.bytes).sum();
            out.partial = p.folders.iter().any(|f| f.partial);
            (out.folders, out.kept, out.incomplete) = (p.folders, p.kept, p.incomplete);
        }
        Err(e) => out.error = Some(e),
    }
    out
}

/// What a plan found in one worktree.
struct Planned {
    folders: Vec<CleanupRebuildFolder>,
    kept: Vec<CleanupPruneKept>,
    /// Not every folder was looked at (`CleanupPrunePlanned.incomplete`).
    incomplete: bool,
}

async fn plan_folders(session: &str, r: &CleanupPlanRef, deadline: Instant, using: &Using) -> Result<Planned, ApiError> {
    let path = resolve_path(&r.path)?;
    checked(&path, r.repo_root.as_deref()).await?;
    let at = path.clone();
    let aside: Vec<String> = aside_in(&path).iter().map(Tomb::rel).collect();
    let found = tokio::task::spawn_blocking(move || rebuild::find_now(&at, deadline, &mut Touched::default(), &aside)).await.unwrap_or_default();
    let mut incomplete = found.partial || found.capped;
    let rels: Vec<String> = found.candidates.iter().map(|c| c.rel.clone()).collect();
    let (whole, ignored_kept) = rebuild::ignored(&path, &rels).await?;
    // What uses it, the folders about to go included: a shell sitting in one, a file in one held open.
    let about: Vec<PathBuf> = found.candidates.iter().filter(|c| whole.contains(&c.rel)).map(|c| path.join(&c.rel)).collect();
    if let Some(e) = using(path.clone(), about).await {
        return Err(e);
    }
    let mut kept = found.kept;
    kept.extend(ignored_kept);
    // The scans key their memos by the path the report gave, which the page sends back.
    let memo = scan::rebuild_memo(session, &r.path);
    let mut folders = Vec::new();
    for c in found.candidates.into_iter().filter(|c| whole.contains(&c.rel)) {
        let full = path.join(&c.rel);
        let left = || deadline.saturating_duration_since(Instant::now());
        let budget = || Budget::new(3_000_000, left().clamp(Duration::from_millis(1), Duration::from_secs(20)));
        // The scans' own complete measurement of this very folder, however old.
        let scanned = memo
            .as_ref()
            .and_then(|m| m.folders.iter().find(|f| f.path == c.rel && f.ino == c.ino))
            .filter(|f| f.ignored && !f.checkout && f.measured.is_some_and(|m| !m.partial))
            .cloned();
        // It holds as it is only while it is recent and nothing came or went anywhere in the
        // folder since (its folders' stamps): a checkout cloned into it is found by measuring again.
        let known = match scanned.clone().filter(|f| age(f.measured_at, now_ms()) < paced(MEASURED_FOR)) {
            Some(f) if left() > LAST_LOOK => {
                let (at, budget) = (full.clone(), budget());
                let now = tokio::task::spawn_blocking(move || size::fingerprint(&at, budget, &mut Touched::default())).await.ok().flatten();
                (now == Some(f.fingerprint)).then_some(f)
            }
            _ => None,
        };
        // Out of time, the scans' measurement says more than one cut short, said as such.
        let as_scanned = |f: &FolderMemo| Ok((f.measured.unwrap_or_default(), Some(f.measured_at)));
        let measured: Result<(Measured, Option<Millis>), String> = match (&known, &scanned) {
            (Some(f), _) => Ok((f.measured.unwrap_or_default(), None)),
            (None, Some(f)) if left() <= LAST_LOOK => as_scanned(f),
            (None, _) => {
                let (at, budget) = (full.clone(), budget());
                let m = tokio::task::spawn_blocking(move || rebuild::measure(&at, budget, &mut Touched::default())).await.unwrap_or_else(|e| Err(format!("it couldn't be measured ({e})")));
                match (&m, &scanned) {
                    (Ok((now, _)), Some(f)) if now.partial && left().is_zero() => as_scanned(f),
                    _ => {
                        scan::remember_measured(session, &r.path, &c.rel, c.ino, &m);
                        m.map(|(m, _)| (m, None))
                    }
                }
            }
        };
        match measured {
            Ok((m, scanned_at)) => {
                let name = full.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                let rebuild = known.or(scanned).and_then(|f| f.rebuild).or_else(|| rebuild::rebuild_hint(&path, full.parent().unwrap_or(&path), &name));
                folders.push(CleanupRebuildFolder {
                    path: c.rel,
                    no_manifest: rebuild::no_manifest(&name, rebuild.as_deref()),
                    rebuild,
                    bytes: m.bytes,
                    shared: m.shared,
                    files: m.files,
                    partial: m.partial,
                    id: Some(c.id),
                    scanned_at,
                });
            }
            Err(why) => kept.push(CleanupPruneKept { path: c.rel, why }),
        }
    }
    folders.sort_by_key(|f| std::cmp::Reverse(f.bytes));
    incomplete |= folders.len() > rebuild::MAX_FOLDERS;
    folders.truncate(rebuild::MAX_FOLDERS);
    kept.truncate(KEPT_SHOWN);
    Ok(Planned { folders, kept, incomplete })
}

/// A linked worktree of the repository the page listed it under, its folder there: its root.
async fn checked(path: &Path, listed: Option<&str>) -> Result<PathBuf, ApiError> {
    if remove::still_there(path).is_none() || !path.is_dir() {
        return Err(ApiError::new("not_found", format!("{}: its folder is gone", path.display())).with_hint("Nothing to prune: the folder is not there (a disk unplugged, or the folder moved away)."));
    }
    let root = discard::checkout_root(path, listed.map(Path::new)).await?;
    match remove::registration(&root, path, false).await? {
        Some(_) => Ok(root),
        None => Err(ApiError::new("not_git_repo", format!("{} is not a linked git worktree", path.display())).with_hint("Only linked worktrees are pruned here, never a repository's main checkout or another folder.")),
    }
}

// ───────────────────────────── the run ─────────────────────────────

/// What a folder not started yet says once the run was stopped.
const NOT_STARTED: &str = "not started: the prune was stopped";
/// Names the labs' pause every 64 entries deleted (ms; any home but `~/.teleflock`), so a lab can
/// stop or restart tf-hostd midway through a folder.
pub const PAUSE_VAR: &str = "TF_HOSTD_PRUNE_PAUSE_MS";

#[derive(Default)]
struct Slot {
    run: Option<CleanupPruneRun>,
    running: bool,
}

/// The daemon's prune run (one at a time), who waits for it, Stop, and the folders it set aside.
pub(crate) struct Runner {
    slot: Mutex<Slot>,
    tick: watch::Sender<u64>,
    /// Stop (`cleanup.pruneCancel`): looked at between folders and every 64 entries deleted.
    stop: AtomicBool,
    /// The folders set aside and not deleted yet (`aside.rs`).
    pub(crate) ledger: Ledger,
}

impl Default for Runner {
    fn default() -> Self {
        Runner::new(Ledger::default())
    }
}

/// The daemon's runner, with the ledger in its home ([`runner`]).
static RUNNER: OnceLock<Arc<Runner>> = OnceLock::new();
/// The daemon's home, as the first herdr session's context starts ([`open`]).
static HOME: OnceLock<PathBuf> = OnceLock::new();

/// The daemon's runner, its ledger read from `home` by the first caller (blocking then: [`open`]
/// is that caller as a herdr session's context starts).
fn runner(home: &Path) -> Arc<Runner> {
    RUNNER.get_or_init(|| Arc::new(Runner::new(Ledger::open(home)))).clone()
}

/// As a herdr session's context starts: the ledger of the folders an earlier tf-hostd set aside,
/// read and checked in the background, what is left logged (`aside.rs`); a lab home may set a
/// pause between entries deleted ([`PAUSE_VAR`]).
pub fn open(ctx: &Ctx) {
    if !ctx.paths.is_default_home()
        && let Some(ms) = std::env::var(PAUSE_VAR).ok().and_then(|v| v.parse::<u64>().ok()).filter(|&ms| ms > 0)
        && delete::set_pause(Duration::from_millis(ms))
    {
        tracing::info!("cleanup prune: a lab pause of {ms} ms every 64 entries deleted");
    }
    let home = ctx.paths.home.clone();
    let _ = HOME.set(home.clone());
    tokio::task::spawn_blocking(move || runner(&home));
}

/// What the daemon's ledger lists as set aside in the worktree at `worktree` (blocking until the
/// ledger is read, the first time): the only way scans, plans and `git status` know a folder set
/// aside, never by its name. Nothing before a herdr session's context started.
pub(crate) fn aside_in(worktree: &Path) -> Vec<Tomb> {
    let Some(r) = RUNNER.get().cloned().or_else(|| HOME.get().map(|home| runner(home))) else { return Vec::new() };
    match resolve_path(&worktree.to_string_lossy()) {
        Ok(at) => r.ledger.of(&at),
        Err(_) => Vec::new(),
    }
}

/// Tests: the daemon's ledger ([`aside_in`]'s), kept in memory.
#[cfg(test)]
pub(crate) fn daemon_ledger() -> &'static Ledger {
    &RUNNER.get_or_init(|| Arc::new(Runner::default())).ledger
}

/// The worktree `sent` (resolved: `path`) as the ledger keeps it: absolute and resolved, as sent
/// when it is one already (git's own path, which the rows say), else as resolved.
fn kept_as(sent: &str, path: &Path) -> String {
    if Path::new(sent) == path { sent.to_string() } else { path.display().to_string() }
}

/// A confirmed worktree's request, checked: plain folder paths below it, never in a checkout's
/// own folder (`.git`, `.hg`, …), each named as a rebuildable folder ([`rebuild::NAMES`]), with an
/// identity; the worktree a path the ledger can keep (UTF-8 once resolved).
fn valid(t: &CleanupPruneTarget) -> Result<(), ApiError> {
    if resolve_path(&t.path)?.to_str().is_none() {
        return Err(ApiError::new("invalid_params", format!("{}: its folder's path is not UTF-8", t.path)));
    }
    if t.folders.is_empty() || t.folders.len() > rebuild::MAX_FOLDERS {
        return Err(ApiError::new("invalid_params", format!("{}: name 1 to {} folders to prune", t.path, rebuild::MAX_FOLDERS)));
    }
    for f in &t.folders {
        let named = delete::plain(&f.path).and_then(|p| p.last().copied()).is_some_and(|n| rebuild::NAMES.contains(&n));
        if !named || f.id.is_empty() || f.id.len() > 64 {
            return Err(ApiError::new("invalid_params", format!("{}: {} is no rebuildable folder below the worktree a plan named", t.path, f.path)));
        }
    }
    Ok(())
}

/// `cleanup.prune`.
pub async fn start(ctx: &Ctx, p: &CleanupPruneParams) -> Result<CleanupPruneStatus, ApiError> {
    let r = runner(&ctx.paths.home);
    r.begin(&p.worktrees)?;
    tokio::spawn(r.clone().run(ctx.herdr_session.clone(), p.worktrees.clone(), live(ctx.arc())));
    Ok(r.status(p.wait_ms).await)
}

/// `cleanup.pruneStatus`.
pub async fn status(ctx: &Ctx, wait_ms: Option<u32>) -> CleanupPruneStatus {
    runner(&ctx.paths.home).status(wait_ms).await
}

/// `cleanup.pruneCancel`: Stop, answered once the run stopped (or after `wait_ms`).
pub async fn cancel(ctx: &Ctx, wait_ms: Option<u32>) -> CleanupPruneStatus {
    let r = runner(&ctx.paths.home);
    r.cancel();
    r.status(wait_ms).await
}

/// `cleanup.pruneLeftovers`.
pub async fn leftovers(ctx: &Ctx, p: &CleanupPruneLeftoversParams) -> Result<CleanupPruneStatus, ApiError> {
    let r = runner(&ctx.paths.home);
    let jobs = r.begin_leftovers(&p.names)?;
    tokio::spawn(r.clone().remove_leftovers(ctx.herdr_session.clone(), jobs, live(ctx.arc())));
    Ok(r.status(p.wait_ms).await)
}

/// One folder's entry in the ledger as a deletion sets it aside ([`delete::Aside`]); `named`:
/// the name it is set aside as, once it is.
struct Record<'a> {
    ledger: &'a Ledger,
    worktree: String,
    path: String,
    bytes: u64,
    rebuild: Option<String>,
    named: &'a RefCell<Option<String>>,
}

impl delete::Aside for Record<'_> {
    fn record(&mut self, name: &str, id: &str) -> std::io::Result<()> {
        let t = Tomb { worktree: self.worktree.clone(), path: self.path.clone(), name: name.to_string(), id: id.to_string(), at: now_ms(), bytes: self.bytes, rebuild: self.rebuild.clone() };
        self.ledger.add(t)?;
        *self.named.borrow_mut() = Some(name.to_string());
        Ok(())
    }

    fn forget(&mut self, name: &str) {
        self.ledger.remove(&self.worktree, name);
    }
}

/// What is left of a folder set aside, kept in its ledger entry while it goes: what it took
/// (`bytes`) less what went, written at most every [`LEFT_EVERY`] and once its deletion ends, so a
/// tf-hostd started again midway lists it near its size.
struct Left<'a> {
    ledger: &'a Ledger,
    worktree: &'a str,
    bytes: u64,
    named: &'a RefCell<Option<String>>,
    written: Instant,
}

impl Left<'_> {
    fn freed(&mut self, freed: u64, now: bool) {
        if !now && self.written.elapsed() < LEFT_EVERY {
            return;
        }
        if let Some(name) = self.named.borrow().as_deref() {
            self.ledger.left(self.worktree, name, self.bytes.saturating_sub(freed));
        }
        self.written = Instant::now();
    }
}

/// The run's totals after folder freed counts of worktree `wi` moved.
fn totals(r: &mut CleanupPruneRun, wi: usize) {
    r.worktrees[wi].freed = r.worktrees[wi].folders.iter().map(|f| f.freed).sum();
    r.freed = r.worktrees.iter().map(|w| w.freed).sum();
}

/// What a folder whose deletion ended says: why entries stayed, and where what is left waits.
fn note_of(d: &delete::Deleted) -> Option<String> {
    let waits = d.aside.as_ref().map(|name| format!("what is left of it waits as {name} until removed"));
    if d.stopped {
        return Some(match waits {
            Some(w) => format!("stopped partway: {w}"),
            None => "stopped partway: what is left of it is still there".to_string(),
        });
    }
    match (d.note.clone(), waits) {
        (Some(why), Some(w)) => Some(format!("{why}; {w}")),
        (note, w) => note.or(w),
    }
}

impl Runner {
    pub(crate) fn new(ledger: Ledger) -> Runner {
        Runner { slot: Mutex::default(), tick: watch::channel(0).0, stop: AtomicBool::new(false), ledger }
    }

    fn slot(&self) -> std::sync::MutexGuard<'_, Slot> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Changes the run and tells the waiters.
    fn update(&self, f: impl FnOnce(&mut CleanupPruneRun)) {
        if let Some(run) = self.slot().run.as_mut() {
            f(run);
        }
        self.tick.send_modify(|t| *t += 1);
    }

    /// Folder `fi` of worktree `wi` ended as `state`, freeing `freed`.
    fn folder(&self, wi: usize, fi: usize, state: PruneState, freed: u64, left: u32, note: Option<String>) {
        self.update(|r| {
            let g = &mut r.worktrees[wi].folders[fi];
            (g.state, g.freed, g.left, g.note) = (state, freed, left, note);
            totals(r, wi);
        });
    }

    /// Folder `fi` of worktree `wi` stays as it is, as `e` says (the worktree's error too).
    fn refused(&self, wi: usize, fi: usize, e: ApiError) {
        self.update(|r| {
            let w = &mut r.worktrees[wi];
            (w.folders[fi].state, w.folders[fi].note) = (PruneState::Kept, Some(e.message.clone()));
            w.error = Some(e);
        });
    }

    /// The run as it starts: `busy` while another runs; Stop cleared.
    fn claim(&self, run: CleanupPruneRun) -> Result<(), ApiError> {
        let mut s = self.slot();
        if s.running {
            return Err(ApiError::new("busy", "TeleFlock is already pruning on this host").with_hint("Wait for that prune to end, then prune again.").retryable());
        }
        s.running = true;
        s.run = Some(run);
        self.stop.store(false, Ordering::Relaxed);
        drop(s);
        self.tick.send_modify(|t| *t += 1);
        Ok(())
    }

    /// A new run of `targets`, all waiting; `busy` while another runs.
    pub(crate) fn begin(&self, targets: &[CleanupPruneTarget]) -> Result<(), ApiError> {
        if targets.is_empty() || targets.len() > MAX_WORKTREES {
            return Err(ApiError::new("invalid_params", format!("cleanup.prune takes 1 to {MAX_WORKTREES} worktrees")));
        }
        for t in targets {
            valid(t)?;
        }
        self.claim(CleanupPruneRun {
            started_at: now_ms(),
            finished_at: None,
            planned: targets.iter().flat_map(|t| &t.folders).map(|f| f.bytes).sum(),
            freed: 0,
            worktrees: targets
                .iter()
                .map(|t| CleanupPruneResult {
                    path: t.path.clone(),
                    state: PruneState::Waiting,
                    freed: 0,
                    folders: t.folders.iter().map(|f| CleanupPruneFolderResult { path: f.path.clone(), state: PruneState::Waiting, freed: 0, left: 0, note: None }).collect(),
                    error: None,
                })
                .collect(),
            stopped: false,
            leftovers: false,
        })
    }

    /// Stop: the run goes on to no other folder, and the deletion going stops within 64 entries.
    /// The run says so at once (`stopped` while it still runs).
    pub(crate) fn cancel(&self) {
        let mut s = self.slot();
        if !s.running {
            return;
        }
        self.stop.store(true, Ordering::Relaxed);
        if let Some(run) = s.run.as_mut() {
            run.stopped = true;
        }
        drop(s);
        self.tick.send_modify(|t| *t += 1);
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    /// The run, once it ended or after `wait_ms` (≤ 20 s), and what earlier runs left set aside
    /// (none while one runs: what it sets aside is its own until it ends).
    pub(crate) async fn status(&self, wait_ms: Option<u32>) -> CleanupPruneStatus {
        let wait = Duration::from_millis(u64::from(wait_ms.unwrap_or(0).min(WAIT_MAX_MS)));
        let mut rx = self.tick.subscribe();
        let _ = tokio::time::timeout(wait, async {
            while self.slot().running {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await;
        let (run, running) = {
            let s = self.slot();
            (s.run.clone(), s.running)
        };
        let leftovers = if running { Vec::new() } else { self.ledger.list().iter().filter(|t| t.there()).map(Tomb::wire).collect() };
        CleanupPruneStatus { run, leftovers }
    }

    /// Prunes `targets` one after another (begun by [`Runner::begin`]), then ends the run.
    pub(crate) async fn run(self: Arc<Self>, session: String, targets: Vec<CleanupPruneTarget>, using: Using) {
        for (wi, t) in targets.iter().enumerate() {
            if self.stopped() {
                self.not_started(wi);
                continue;
            }
            self.prune_one(&session, wi, t, &using).await;
        }
        self.end();
    }

    /// The folders of worktree `wi` not started yet stay as they are: the run was stopped.
    fn not_started(&self, wi: usize) {
        self.update(|r| {
            let w = &mut r.worktrees[wi];
            for f in w.folders.iter_mut().filter(|f| f.state == PruneState::Waiting) {
                (f.state, f.note) = (PruneState::Kept, Some(NOT_STARTED.to_string()));
            }
            if w.state == PruneState::Waiting {
                w.state = PruneState::Kept;
            }
        });
    }

    /// Worktree `wi` is through: done when a folder of it went, stopped when one was stopped, else
    /// kept.
    fn through(&self, wi: usize) {
        self.update(|r| {
            let w = &mut r.worktrees[wi];
            let has = |s: PruneState| w.folders.iter().any(|f| f.state == s);
            let state = if has(PruneState::Done) {
                PruneState::Done
            } else if has(PruneState::Stopped) {
                PruneState::Stopped
            } else {
                PruneState::Kept
            };
            if w.state == PruneState::Pruning {
                w.state = state;
            }
        });
    }

    /// The run ends: stopped when Stop left a folder undone (not when it came after the last one).
    fn end(&self) {
        let (at, asked) = (now_ms(), self.stopped());
        let mut s = self.slot();
        s.running = false;
        if let Some(run) = s.run.as_mut() {
            run.finished_at = Some(at);
            run.stopped = asked && run.worktrees.iter().flat_map(|w| &w.folders).any(|f| f.state == PruneState::Stopped || f.note.as_deref() == Some(NOT_STARTED));
            tracing::info!(planned = run.planned, freed = run.freed, worktrees = run.worktrees.len(), stopped = run.stopped, leftovers = run.leftovers, "cleanup prune ended");
        }
        drop(s);
        self.tick.send_modify(|t| *t += 1);
    }

    /// One worktree of the run: checked again, then its confirmed folders, each right after the
    /// last checks.
    async fn prune_one(self: &Arc<Self>, session: &str, wi: usize, t: &CleanupPruneTarget, using: &Using) {
        self.update(|r| r.worktrees[wi].state = PruneState::Pruning);
        let keep_all = |e: ApiError| {
            self.update(|r| {
                let w = &mut r.worktrees[wi];
                w.state = PruneState::Kept;
                for f in w.folders.iter_mut().filter(|f| f.state == PruneState::Waiting) {
                    f.state = PruneState::Kept;
                }
                w.error = Some(e);
            });
        };
        let path = match resolve_path(&t.path) {
            Ok(p) => p,
            Err(e) => return keep_all(e),
        };
        // (a) The slow checks: its registration, git's ignore rules for the folders.
        let slow = async {
            let root = checked(&path, t.repo_root.as_deref()).await?;
            let rels: Vec<String> = t.folders.iter().map(|f| f.path.clone()).collect();
            let (whole, _) = rebuild::ignored(&path, &rels).await?;
            Ok::<_, ApiError>((root, whole))
        };
        let (root, whole) = match slow.await {
            Ok(v) => v,
            Err(e) => return keep_all(e),
        };
        let mut pruned: Vec<PrunedFolder> = Vec::new();
        for (fi, f) in t.folders.iter().enumerate() {
            if self.stopped() {
                self.not_started(wi);
                break;
            }
            if !whole.contains(&f.path) {
                // git can't say a folder that is gone is ignored (a rule for folders matches none).
                if std::fs::symlink_metadata(path.join(&f.path)).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
                    self.folder(wi, fi, PruneState::Done, 0, 0, Some("it was gone already".to_string()));
                } else {
                    self.folder(wi, fi, PruneState::Kept, 0, 0, Some("git no longer ignores it whole (a file in it is tracked now, or the ignore rules changed)".to_string()));
                }
                continue;
            }
            let Some(parts) = delete::plain(&f.path) else { continue };
            let parts: Vec<String> = parts.into_iter().map(str::to_string).collect();
            // (b) What uses the worktree or a confirmed folder not gone yet, read last.
            let about: Vec<PathBuf> = t.folders[fi..].iter().filter(|g| whole.contains(&g.path)).map(|g| path.join(&g.path)).collect();
            if let Some(e) = using(path.clone(), about).await {
                let started = self.slot().run.as_ref().is_some_and(|r| r.worktrees[wi].folders.iter().any(|g| g.state != PruneState::Waiting));
                if !started {
                    return keep_all(e);
                }
                // Folders went already: the rest stays, saying why.
                self.update(|r| {
                    let w = &mut r.worktrees[wi];
                    for g in w.folders.iter_mut().filter(|g| g.state == PruneState::Waiting) {
                        (g.state, g.note) = (PruneState::Kept, Some(e.message.clone()));
                    }
                    w.error = Some(e.clone());
                });
                break;
            }
            // (c) At once: set aside, emptied, gone.
            let full = path.join(&f.path);
            let rebuild = scan::rebuild_of(session, &t.path, &f.path).or_else(|| {
                let name = full.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                rebuild::rebuild_hint(&path, full.parent().unwrap_or(&path), &name)
            });
            self.update(|r| r.worktrees[wi].folders[fi].state = PruneState::Pruning);
            let (me, at, id) = (self.clone(), path.clone(), f.id.clone());
            let (worktree, rel, bytes, hint) = (kept_as(&t.path, &path), f.path.clone(), f.bytes, rebuild.clone());
            let done = tokio::task::spawn_blocking(move || {
                let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
                let named = RefCell::new(None);
                let mut left = Left { ledger: &me.ledger, worktree: &worktree, bytes, named: &named, written: Instant::now() };
                let mut book = Record { ledger: &me.ledger, worktree: worktree.clone(), path: rel, bytes, rebuild: hint, named: &named };
                let mut progress = |freed: u64| {
                    left.freed(freed, false);
                    me.update(|r| {
                        r.worktrees[wi].folders[fi].freed = freed;
                        totals(r, wi);
                    });
                };
                let out = delete::delete(&at, &parts, &id, &mut book, &me.stop, &mut progress);
                if let Ok(d) = &out {
                    left.freed(d.freed, true);
                }
                out
            })
            .await
            .unwrap_or_else(|e| Err(Refused::Changed(format!("the deletion stopped ({e})"))));
            match done {
                Ok(d) => {
                    tracing::info!(worktree = %path.display(), folder = %f.path, freed = d.freed, left = d.left, stopped = d.stopped, aside = ?d.aside, "cleanup pruned a folder");
                    pruned.push(PrunedFolder { path: f.path.clone(), rebuild, bytes: d.freed });
                    let state = if d.stopped { PruneState::Stopped } else { PruneState::Done };
                    self.folder(wi, fi, state, d.freed, d.left, note_of(&d));
                    if d.stopped {
                        self.not_started(wi);
                        break;
                    }
                }
                Err(Refused::Gone) => self.folder(wi, fi, PruneState::Done, 0, 0, Some("it was gone already".to_string())),
                Err(Refused::Changed(why)) => self.folder(wi, fi, PruneState::Kept, 0, 0, Some(why)),
            }
        }
        self.through(wi);
        if !pruned.is_empty() {
            let gone: HashSet<String> = pruned.iter().map(|p| p.path.clone()).collect();
            scan::after_prune(session, &root, &t.path, pruned, &gone);
        }
    }

    /// A run deleting what earlier prunes left set aside, the ones named in `names` that are still
    /// listed (each an entry a prune writes, `Tomb::valid`): `busy` while another runs,
    /// `invalid_params` when none of them is. Its jobs: each leftover with its worktree and folder
    /// in the run.
    pub(crate) fn begin_leftovers(&self, names: &[String]) -> Result<Vec<(usize, usize, Tomb)>, ApiError> {
        let tombs: Vec<Tomb> = self.ledger.list().into_iter().filter(|t| names.contains(&t.name) && t.valid()).collect();
        if tombs.is_empty() {
            return Err(ApiError::new("invalid_params", "none of these folders is waiting to be removed any more").with_hint("Ask for the host's prune status again: they may be gone already."));
        }
        let mut worktrees: Vec<CleanupPruneResult> = Vec::new();
        let mut jobs = Vec::new();
        for t in tombs {
            let wi = worktrees.iter().position(|w| w.path == t.worktree).unwrap_or_else(|| {
                worktrees.push(CleanupPruneResult { path: t.worktree.clone(), state: PruneState::Waiting, freed: 0, folders: Vec::new(), error: None });
                worktrees.len() - 1
            });
            worktrees[wi].folders.push(CleanupPruneFolderResult { path: t.path.clone(), state: PruneState::Waiting, freed: 0, left: 0, note: None });
            jobs.push((wi, worktrees[wi].folders.len() - 1, t));
        }
        let planned = jobs.iter().map(|(_, _, t)| t.bytes).sum();
        self.claim(CleanupPruneRun { started_at: now_ms(), finished_at: None, planned, freed: 0, worktrees, stopped: false, leftovers: true })?;
        Ok(jobs)
    }

    /// Deletes the leftovers of [`Runner::begin_leftovers`], each checked again right before as a
    /// prune's folders are ([`Runner::prune_one`]): (a) its worktree still a linked worktree git
    /// lists (never a main checkout or another folder), (b) nothing using it or that folder (`using`,
    /// read last), then (c) at once its deletion, which reaches it without a link and checks it is
    /// the folder set aside (never another one at its name). Then the run ends. One whose checks
    /// refuse stays, listed. A folder emptied is gone from the row as a prune's would be.
    pub(crate) async fn remove_leftovers(self: Arc<Self>, session: String, jobs: Vec<(usize, usize, Tomb)>, using: Using) {
        let count = jobs.iter().map(|(wi, _, _)| wi + 1).max().unwrap_or(0);
        for (wi, fi, t) in jobs {
            if self.stopped() {
                break;
            }
            self.update(|r| {
                r.worktrees[wi].state = PruneState::Pruning;
                r.worktrees[wi].folders[fi].state = PruneState::Pruning;
            });
            let (Ok(root), Some(parts)) = (resolve_path(&t.worktree), t.parts().map(|p| p.into_iter().map(str::to_string).collect::<Vec<String>>())) else {
                self.ledger.remove(&t.worktree, &t.name);
                self.folder(wi, fi, PruneState::Done, 0, 0, Some("it was gone already".to_string()));
                continue;
            };
            // (a) Its registration, (b) what uses the worktree or the folder, read last.
            let repo = match checked(&root, None).await {
                Ok(repo) => repo,
                Err(e) => {
                    self.refused(wi, fi, e);
                    continue;
                }
            };
            if let Some(e) = using(root.clone(), vec![root.join(t.rel())]).await {
                self.refused(wi, fi, e);
                continue;
            }
            // (c) At once.
            let (me, at, tomb) = (self.clone(), root.clone(), t.clone());
            let done = tokio::task::spawn_blocking(move || {
                let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
                let named = RefCell::new(Some(tomb.name.clone()));
                let mut left = Left { ledger: &me.ledger, worktree: &tomb.worktree, bytes: tomb.bytes, named: &named, written: Instant::now() };
                let mut book = Record { ledger: &me.ledger, worktree: tomb.worktree.clone(), path: tomb.path.clone(), bytes: tomb.bytes, rebuild: tomb.rebuild.clone(), named: &named };
                let mut progress = |freed: u64| {
                    left.freed(freed, false);
                    me.update(|r| {
                        r.worktrees[wi].folders[fi].freed = freed;
                        totals(r, wi);
                    });
                };
                let out = delete::finish(&at, &parts, &tomb.name, &tomb.id, &mut book, &me.stop, &mut progress);
                if let Ok(d) = &out {
                    left.freed(d.freed, true);
                }
                out
            })
            .await
            .unwrap_or_else(|e| Err(Refused::Changed(format!("the deletion stopped ({e})"))));
            match done {
                Ok(d) => {
                    tracing::info!(worktree = %t.worktree, folder = %t.path, name = %t.name, freed = d.freed, left = d.left, stopped = d.stopped, "cleanup removed a folder a prune left");
                    let state = if d.stopped { PruneState::Stopped } else { PruneState::Done };
                    let note = match (&d.aside, d.left) {
                        (None, n) if n > 0 && !d.stopped => d.note.clone().map(|why| format!("{why}; what stayed is back at {}/", t.path)),
                        _ => note_of(&d),
                    };
                    self.folder(wi, fi, state, d.freed, d.left, note);
                    if d.freed > 0 {
                        let gone: HashSet<String> = [t.path.clone()].into();
                        scan::after_prune(&session, &repo, &t.worktree, vec![PrunedFolder { path: t.path.clone(), rebuild: t.rebuild.clone(), bytes: d.freed }], &gone);
                    }
                    if d.stopped {
                        break;
                    }
                }
                Err(Refused::Gone) => self.folder(wi, fi, PruneState::Done, 0, 0, Some("it was gone already".to_string())),
                Err(Refused::Changed(why)) => self.folder(wi, fi, PruneState::Kept, 0, 0, Some(why)),
            }
        }
        for wi in 0..count {
            self.not_started(wi);
            self.through(wi);
        }
        self.end();
    }
}

#[cfg(test)]
mod tests;
