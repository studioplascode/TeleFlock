//! Use the best of these (architecture §3.37): a fan-out's variants watched until every one is
//! done, then a judge agent started in a new worktree `fanout/<slug>/best` that compares them and
//! brings the best one into its branch. One [`BestOfs`] per daemon owns `<home>/bestof.json` and
//! the watcher; the `fanout.*` handlers reach it through [`get`].

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tracing::{info, warn};

use tf_proto::{
    ActivityKind, Agent, AgentSpec, ApiError, BestOf, BestOfList, BestOfParams, BestOfStatus, BestOfVariant, Column, HerdrState,
    HostMethod, Millis, Notification, NotifyKind, Started, WorktreeCreateParams, Workspace,
};

use crate::daemon::Daemon;
use crate::ops::{to_value, Ctx};
use crate::util::{clip, new_id, now_ms};

/// How often the watcher looks at the waiting best-ofs.
const TICK: Duration = Duration::from_secs(5);
/// A variant whose agent was never seen working counts as done this long after its best-of was
/// recorded.
pub const NEVER_WORKED_MS: Millis = 10 * 60_000;
/// Fresh board pulls in a row a variant's agent must be missing from before it counts as gone.
pub const GONE_CHECKS: u32 = 2;
/// Ended best-ofs kept per herdr session, newest first (waiting ones always stay).
pub const ENDED_CAP: usize = 50;
/// Attempts at a free judge branch (`fanout/<slug>/best`, `-2`, …).
const BRANCH_ATTEMPTS: u32 = 5;
/// Attempts at a free judge name when herdr says it is taken (a concurrent launch won it).
const NAME_ATTEMPTS: usize = 4;
/// Longest fan-out name.
const SLUG_MAX: usize = 64;
/// Slug chars in the judge's name seed `<slug>-best`: 28 chars, so herdr's 32 hold a `-N` suffix.
const NAME_SLUG: usize = 23;

static GLOBAL: OnceLock<Arc<BestOfs>> = OnceLock::new();

/// The daemon's best-of service (absent until [`start`] ran).
pub fn get() -> Option<Arc<BestOfs>> {
    GLOBAL.get().cloned()
}

// ───────────────────────────── store ─────────────────────────────

/// `<home>/bestof.json`: every herdr session's best-ofs, newest first. Owner-only (0600), written
/// atomically after every change.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreData {
    #[serde(default)]
    pub items: Vec<Item>,
}

/// One best-of with what the wire type does not carry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub herdr_session: String,
    pub best: BestOf,
    /// The judge's worktree is made trusting the repository.
    #[serde(default)]
    pub trust: bool,
    /// The judge's model, thinking, plan, roles and decide for me (name and prompt are the host's).
    pub judge: AgentSpec,
    /// One per variant, in `best.variants` order.
    #[serde(default)]
    pub tracks: Vec<Track>,
    /// When the board the watcher last looked at was pulled from herdr. In memory only: a pull
    /// changes it every few seconds, and after a restart any pull is a new one.
    #[serde(skip)]
    pub pulled: Millis,
}

/// The watcher's bookkeeping for one variant.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    /// The agent last found for it (its `agentId`, else one in its folder).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub seen_working: bool,
    /// Fresh board pulls in a row without its agent.
    #[serde(default)]
    pub missing: u32,
}

impl StoreData {
    /// The stored best-ofs. An unreadable file is moved to `bestof.json.bad-<ms>` and the store
    /// starts empty. A best-of still waiting with a judge worktree made was cut off while its judge
    /// started (the daemon stopped): it fails, naming the kept worktree.
    pub fn load(path: &Path) -> StoreData {
        let mut data = match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice::<StoreData>(&bytes) {
                Ok(d) => d,
                Err(e) => {
                    let aside = path.with_extension(format!("json.bad-{}", now_ms()));
                    warn!(path = %path.display(), "unreadable best-of file ({e}); moved to {}", aside.display());
                    let _ = std::fs::rename(path, &aside);
                    StoreData::default()
                }
            },
            Err(_) => StoreData::default(),
        };
        let now = now_ms();
        for item in &mut data.items {
            item.tracks.resize(item.best.variants.len(), Track::default());
            let b = &mut item.best;
            if b.status == BestOfStatus::Waiting
                && let (Some(path), Some(branch)) = (&b.path, &b.branch)
            {
                b.error = Some(format!("tf-hostd stopped while starting the judge — the worktree {path} (branch {branch}) was kept: start an agent there or remove it"));
                b.status = BestOfStatus::Failed;
                b.ended_at = Some(now);
            }
        }
        data
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        crate::paths::write_atomic(path, &bytes)
    }

    /// Records a new best-of (first) and drops the oldest ended ones of its session beyond
    /// [`ENDED_CAP`].
    pub fn add(&mut self, item: Item) {
        let session = item.herdr_session.clone();
        self.items.insert(0, item);
        self.prune(&session);
    }

    /// Keeps the newest [`ENDED_CAP`] ended best-ofs of `session`.
    fn prune(&mut self, session: &str) {
        let mut ended = 0;
        self.items.retain(|i| {
            if i.herdr_session != session || i.best.status == BestOfStatus::Waiting {
                return true;
            }
            ended += 1;
            ended <= ENDED_CAP
        });
    }

    /// `session`'s best-ofs, newest first.
    pub fn list(&self, session: &str) -> Vec<BestOf> {
        self.items.iter().filter(|i| i.herdr_session == session).map(|i| i.best.clone()).collect()
    }

    fn find_mut(&mut self, session: &str, id: &str) -> Option<&mut Item> {
        self.items.iter_mut().find(|i| i.herdr_session == session && i.best.id == id)
    }

    /// A waiting or started best-of of `session` for the same fan-out (`cwd`, `slug` and the same
    /// set of variant branches): what a retried `fanout.bestOf` answers instead of recording another.
    pub fn existing(&self, session: &str, cwd: &str, slug: &str, variants: &[BestOfVariant]) -> Option<&BestOf> {
        let branches = |vs: &[BestOfVariant]| vs.iter().map(|v| v.branch.clone()).collect::<BTreeSet<_>>();
        let wanted = branches(variants);
        self.items.iter().map(|i| (i, &i.best)).find_map(|(i, b)| {
            let alive = matches!(b.status, BestOfStatus::Waiting | BestOfStatus::Started);
            (alive && i.herdr_session == session && b.cwd == cwd && b.slug == slug && branches(&b.variants) == wanted).then_some(b)
        })
    }

    /// `fanout.bestOfCancel`: a waiting best-of is cancelled; one that ended is answered as it is.
    /// One whose judge is starting now (`starting`) can no longer be cancelled.
    pub fn cancel(&mut self, session: &str, id: &str, starting: bool, now: Millis) -> Result<BestOf, ApiError> {
        let Some(item) = self.find_mut(session, id) else {
            return Err(ApiError::new("not_found", format!("best-of {id} does not exist")));
        };
        if item.best.status != BestOfStatus::Waiting {
            return Ok(item.best.clone());
        }
        if starting {
            return Err(ApiError::new("busy", "its judge is starting now").retryable());
        }
        item.best.status = BestOfStatus::Cancelled;
        item.best.ended_at = Some(now);
        let best = item.best.clone();
        self.prune(session);
        Ok(best)
    }
}

// ───────────────────────────── done detection ─────────────────────────────

/// What the board shows of a variant's agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    /// No agent of the variant on the board.
    Gone,
    Working,
    /// Needs the user (a question, an approval, a blocked tool), or stopped on a limit or a
    /// restart it resumes from.
    Blocked,
    /// Neither; `worked`: it completed a turn already.
    Idle { worked: bool },
    /// The user marked it done or archived it.
    Finished,
}

/// How the board shows `a`.
pub fn seen(a: &Agent) -> Seen {
    if a.parked.as_ref().is_some_and(|p| p.ended.is_none()) {
        return Seen::Finished;
    }
    if a.state == HerdrState::Working || a.column == Column::Running {
        return Seen::Working;
    }
    if a.state == HerdrState::Blocked || a.column == Column::Needs || a.auto_resume.as_ref().is_some_and(|r| r.root) {
        return Seen::Blocked;
    }
    if a.archived {
        return Seen::Finished;
    }
    Seen::Idle { worked: a.turns > 0 }
}

/// One look at a variant: whether it is done now. Gone counts only on a board pulled from herdr
/// since the last look (`fresh`), [`GONE_CHECKS`] in a row; idle counts once it was seen working
/// (or completed a turn), or [`NEVER_WORKED_MS`] after the best-of was recorded (`waited`);
/// blocked never does.
pub fn step(t: &mut Track, seen: Seen, fresh: bool, waited: Millis) -> bool {
    if seen == Seen::Gone {
        if fresh {
            t.missing = t.missing.saturating_add(1);
        }
        return t.missing >= GONE_CHECKS;
    }
    t.missing = 0;
    match seen {
        Seen::Working => {
            t.seen_working = true;
            false
        }
        Seen::Blocked => false,
        Seen::Finished => true,
        Seen::Idle { worked } => {
            t.seen_working |= worked;
            t.seen_working || waited >= NEVER_WORKED_MS
        }
        Seen::Gone => unreachable!("handled above"),
    }
}

/// A variant's agent on the board: the one found last, else its `agentId`, else one in its
/// worktree folder (a live one first).
fn resolve<'a>(v: &BestOfVariant, t: &Track, workspaces: &[Workspace], agents: &'a [Agent]) -> Option<&'a Agent> {
    let by_id = |id: &str| agents.iter().find(|a| a.id == id);
    if let Some(a) = t.agent_id.as_deref().and_then(by_id).or_else(|| v.agent_id.as_deref().and_then(by_id)) {
        return Some(a);
    }
    let (_, found) = crate::ops::cleanup::scan::agents_in(workspaces, agents, Path::new(&v.path));
    found.iter().find(|a| a.parked.is_none()).or(found.first()).copied()
}

/// Looks at a board pulled at `pulled` for one waiting best-of: updates its tracks and `done`.
/// True when every variant is done.
pub fn check(item: &mut Item, workspaces: &[Workspace], agents: &[Agent], pulled: Millis, now: Millis) -> bool {
    let fresh = pulled > item.pulled;
    item.pulled = item.pulled.max(pulled);
    let waited = now - item.best.created_at;
    item.tracks.resize(item.best.variants.len(), Track::default());
    let mut done = 0;
    for (v, t) in item.best.variants.iter().zip(item.tracks.iter_mut()) {
        let s = match resolve(v, t, workspaces, agents) {
            Some(a) => {
                t.agent_id = Some(a.id.clone());
                seen(a)
            }
            None => Seen::Gone,
        };
        if step(t, s, fresh, waited) {
            done += 1;
        }
    }
    item.best.done = done;
    done as usize == item.best.variants.len()
}

// ───────────────────────────── validation, judge prompt ─────────────────────────────

/// A fan-out name a branch (`fanout/<slug>/…`) can carry.
fn valid_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= SLUG_MAX
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !s.contains("..")
        && !s.ends_with('.')
        && !s.ends_with(".lock")
}

/// `fanout.bestOf`'s parameters, before the repository is looked at.
pub fn validate(p: &BestOfParams) -> Result<(), ApiError> {
    let bad = |m: String| Err(ApiError::new("invalid_params", m));
    if !valid_slug(&p.slug) {
        return bad(format!("`{}` is no fan-out name for a branch: letters, digits, `.`, `_` and `-`, at most {SLUG_MAX}", p.slug));
    }
    if p.task.trim().is_empty() {
        return bad("task is empty".into());
    }
    if p.variants.len() < 2 {
        return bad("the best of needs at least two variants".into());
    }
    let mut keys = HashSet::new();
    for v in &p.variants {
        if v.key.trim().is_empty() {
            return bad("a variant has no key".into());
        }
        if !keys.insert(v.key.as_str()) {
            return bad(format!("variant `{}` is listed twice", v.key));
        }
        if v.branch.trim().is_empty() {
            return bad(format!("variant `{}` has no branch", v.key));
        }
        if v.path.trim().is_empty() {
            return bad(format!("variant `{}` has no folder", v.key));
        }
    }
    Ok(())
}

/// `cwd` resolved, when it is a folder in a git repository (one owned by another user only with
/// `trust`), with the errors `worktree.create` gives.
async fn repo_folder(cwd: &str, trust: bool) -> Result<String, ApiError> {
    let dir = crate::ops::workspace::existing_dir(cwd)?;
    match crate::ops::git::toplevel(Path::new(&dir)).await {
        Ok(_) => Ok(dir),
        Err(e) if e.code == "permission_denied" && trust => Ok(dir),
        Err(e) if e.code == "permission_denied" => Err(ApiError::new("untrusted_repo", e.message)
            .with_hint("This repository is owned by another user. Retry with “Trust repository” (applies safe.directory to this command only).")),
        Err(e) if e.code == "not_found" => Err(ApiError::new("not_git_repo", e.message).with_hint("Pick a folder inside a git repository.")),
        Err(e) => Err(e),
    }
}

/// The judge's first prompt: the task, the variants, the base, and how to judge and take the best.
pub fn judge_prompt(b: &BestOf, branch: &str) -> String {
    let base = match b.base.as_deref() {
        Some(r) => format!("`{r}`"),
        None => "the repository's default base".to_string(),
    };
    let variants: String = b
        .variants
        .iter()
        .map(|v| {
            let model = v.model.as_deref().map(|m| format!("`{m}`")).unwrap_or_else(|| "the host's default model".into());
            format!("- {}: branch `{}`, folder `{}`, model {model}\n", v.key, v.branch, v.path)
        })
        .collect();
    format!(
        "You judge a fan-out: {n} agents got the same task and each worked on it in its own git worktree of this repository. \
Find the best result and bring it into this worktree.\n\
\n\
The task every variant got:\n\
<task>\n{task}\n</task>\n\
\n\
The variants, all made from {base}:\n\
{variants}\
\n\
You work in this worktree, branch `{branch}`, made from the same base. The variants' branches are branches of this repository too: \
a variant's own commits are `git log $(git merge-base HEAD <its branch>)..<its branch>`.\n\
\n\
1. Inspect every variant. Its work is its commits AND its uncommitted and untracked changes in its folder: `git -C <folder> status --short`, \
`git -C <folder> diff HEAD`, and read its untracked files. Only read there: never edit, commit, stash, reset, check out or clean anything \
in a variant's folder, and do not build or run tests in it (that writes files). The variants' folders must stay exactly as they are.\n\
2. Judge each one against the task: correctness, completeness, tests, code quality, and scope (nothing unrelated to the task).\n\
3. Bring the winning variant's whole change into this worktree: its commits and its uncommitted and untracked work alike (for example \
cherry-pick its commits, apply `git -C <folder> diff HEAD` here and copy its untracked files). Take a small fix from another variant only \
when it clearly fixes a flaw of the winner.\n\
4. Verify the result here (build, and run the tests the change touches), then commit it on `{branch}`.\n\
5. Finish with your verdict: the ranking of all variants with one line each on why, why the winner won, and what you took from the \
others (or that you took nothing). If no variant solves the task, say so instead of committing a broken one.",
        n = b.variants.len(),
        task = b.task.trim(),
    )
}

/// The judge's name seed: `<slug>-best`, short enough for herdr's 32 chars with a `-N` suffix.
fn judge_seed(slug: &str) -> String {
    format!("{}-best", slug.chars().take(NAME_SLUG).collect::<String>().trim_end_matches(['-', '.', '_']))
}

// ───────────────────────────── service ─────────────────────────────

pub struct BestOfs {
    file: PathBuf,
    daemon: Weak<Daemon>,
    data: Mutex<StoreData>,
    /// Best-ofs whose judge is being started now.
    starting: Mutex<HashSet<String>>,
    /// Wakes the watcher (a best-of was recorded).
    kick: tokio::sync::Notify,
}

/// Loads the store and starts the watcher (once per process).
pub fn start(daemon: &Arc<Daemon>) {
    let file = daemon.paths.best_of.clone();
    let b = Arc::new(BestOfs {
        data: Mutex::new(StoreData::load(&file)),
        file,
        daemon: Arc::downgrade(daemon),
        starting: Mutex::new(HashSet::new()),
        kick: tokio::sync::Notify::new(),
    });
    if GLOBAL.set(b.clone()).is_err() {
        warn!("best-of watcher already started");
        return;
    }
    b.persist(&b.data.lock().unwrap());
    tokio::spawn(b.watch(daemon.shutdown.child_token()));
}

/// `fanout.*` for one herdr session.
pub async fn handle(ctx: &Ctx, req: HostMethod) -> Result<Value, ApiError> {
    use HostMethod as M;
    let Some(b) = get() else {
        return Err(ApiError::new("unavailable", "the best-of watcher is not running").retryable());
    };
    match req {
        M::FanoutBestOf(p) => to_value(b.add(&ctx.herdr_session, p).await?),
        M::FanoutBestOfList(_) => to_value(BestOfList { items: b.data.lock().unwrap().list(&ctx.herdr_session) }),
        M::FanoutBestOfCancel(r) => to_value(b.cancel(&ctx.herdr_session, &r.id)?),
        other => Err(ApiError::new("unknown_method", format!("{} is not a fan-out method", other.name()))),
    }
}

impl BestOfs {
    fn persist(&self, data: &StoreData) {
        if let Err(e) = data.save(&self.file) {
            warn!(path = %self.file.display(), "best-of: save failed: {e}");
        }
    }

    /// `fanout.bestOf`: records a waiting best-of of `session`. The same fan-out registered again
    /// (a retry after a lost answer) gets the one recorded already ([`StoreData::existing`]).
    pub async fn add(&self, session: &str, p: BestOfParams) -> Result<BestOf, ApiError> {
        validate(&p)?;
        let cwd = repo_folder(&p.cwd, p.trust).await?;
        let best = BestOf {
            id: new_id("bo"),
            cwd,
            slug: p.slug,
            task: p.task,
            base: p.base.map(|b| b.trim().to_string()).filter(|b| !b.is_empty()),
            variants: p.variants,
            status: BestOfStatus::Waiting,
            done: 0,
            created_at: now_ms(),
            ended_at: None,
            branch: None,
            path: None,
            agent_id: None,
            workspace_id: None,
            error: None,
        };
        let judge = AgentSpec { name: None, kind: "omp".into(), prompt: None, command: None, images: vec![], ..p.judge };
        let item = Item {
            herdr_session: session.to_string(),
            tracks: vec![Track::default(); best.variants.len()],
            best: best.clone(),
            trust: p.trust,
            judge,
            pulled: 0,
        };
        {
            let mut data = self.data.lock().unwrap();
            if let Some(b) = data.existing(session, &best.cwd, &best.slug, &best.variants) {
                info!(id = %b.id, slug = %b.slug, session, "best-of: registered again; answering the recorded one");
                return Ok(b.clone());
            }
            data.add(item);
            self.persist(&data);
        }
        info!(id = %best.id, slug = %best.slug, variants = best.variants.len(), session, "best-of: waiting for its variants");
        self.kick.notify_one();
        Ok(best)
    }

    /// `fanout.bestOfCancel`. Locks `starting` before `data`, as the watcher does when it marks a
    /// best-of starting: a cancel never slips in between.
    pub fn cancel(&self, session: &str, id: &str) -> Result<BestOf, ApiError> {
        let starting = self.starting.lock().unwrap();
        let mut data = self.data.lock().unwrap();
        let before = data.find_mut(session, id).map(|i| i.best.status);
        let best = data.cancel(session, id, starting.contains(id), now_ms())?;
        if before != Some(best.status) {
            self.persist(&data);
            info!(id, session, "best-of: cancelled");
        }
        Ok(best)
    }

    /// Whether a best-of marked starting is still waiting, so its judge may start; else the mark
    /// is dropped.
    fn still_waiting(&self, session: &str, id: &str) -> bool {
        let mut starting = self.starting.lock().unwrap();
        let mut data = self.data.lock().unwrap();
        let waiting = data.find_mut(session, id).is_some_and(|i| i.best.status == BestOfStatus::Waiting);
        if !waiting {
            starting.remove(id);
        }
        waiting
    }

    async fn watch(self: Arc<Self>, shutdown: tokio_util::sync::CancellationToken) {
        // Sessions whose context could not be had, warned about once until it can.
        let mut warned = HashSet::new();
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = self.kick.notified() => {}
                _ = tokio::time::sleep(TICK) => {}
            }
            let Some(daemon) = self.daemon.upgrade() else { return };
            let sessions: BTreeSet<String> = {
                let starting = self.starting.lock().unwrap();
                let data = self.data.lock().unwrap();
                data.items
                    .iter()
                    .filter(|i| i.best.status == BestOfStatus::Waiting && !starting.contains(&i.best.id))
                    .map(|i| i.herdr_session.clone())
                    .collect()
            };
            for session in sessions {
                match daemon.ctx_for(&session).await {
                    Ok(ctx) => {
                        warned.remove(&session);
                        self.check_session(&ctx);
                    }
                    Err(e) => {
                        if warned.insert(session.clone()) {
                            warn!(session = %session, "best-of: herdr session unavailable: {}", e.message);
                        }
                    }
                }
            }
        }
    }

    /// One look at the waiting best-ofs of `ctx`'s session; starts the judge of each whose
    /// variants are all done.
    fn check_session(self: &Arc<Self>, ctx: &Arc<Ctx>) {
        let (board, pulled) = ctx.state.snapshot_at();
        // No herdr view yet (the context just started): an empty board is no evidence.
        if pulled == 0 {
            return;
        }
        let mut waiting: Vec<Item> = {
            let starting = self.starting.lock().unwrap();
            let data = self.data.lock().unwrap();
            data.items
                .iter()
                .filter(|i| i.herdr_session == ctx.herdr_session && i.best.status == BestOfStatus::Waiting && !starting.contains(&i.best.id))
                .cloned()
                .collect()
        };
        let now = now_ms();
        let all_done: Vec<bool> = waiting.iter_mut().map(|i| check(i, &board.workspaces, &board.agents, pulled, now)).collect();
        let mut ready = Vec::new();
        {
            let mut starting = self.starting.lock().unwrap();
            let mut data = self.data.lock().unwrap();
            let mut changed = false;
            for (looked, done) in waiting.into_iter().zip(all_done) {
                let Some(item) = data.find_mut(&looked.herdr_session, &looked.best.id) else { continue };
                if item.best.status != BestOfStatus::Waiting {
                    continue;
                }
                // The pull time stays in memory; only what a restart needs is written.
                item.pulled = looked.pulled;
                if (&item.tracks, item.best.done) != (&looked.tracks, looked.best.done) {
                    item.tracks = looked.tracks.clone();
                    item.best.done = looked.best.done;
                    changed = true;
                }
                if done && starting.insert(looked.best.id.clone()) {
                    ready.push(looked);
                }
            }
            if changed {
                self.persist(&data);
            }
        }
        for item in ready {
            info!(id = %item.best.id, slug = %item.best.slug, "best-of: every variant is done; starting the judge");
            tokio::spawn(self.clone().launch(ctx.clone(), item));
        }
    }

    /// Makes the judge's worktree, starts the judge, records the outcome and tells the session.
    async fn launch(self: Arc<Self>, ctx: Arc<Ctx>, item: Item) {
        if !self.still_waiting(&item.herdr_session, &item.best.id) {
            return;
        }
        let mut best = item.best.clone();
        match self.start_judge(&ctx, &item, &mut best).await {
            Ok(s) => {
                best.status = BestOfStatus::Started;
                best.agent_id = s.agent_id;
                if !s.workspace_id.is_empty() {
                    best.workspace_id = Some(s.workspace_id);
                }
            }
            Err(e) => {
                best.status = BestOfStatus::Failed;
                best.error = Some(match e.hint {
                    Some(h) => format!("{} ({h})", e.message),
                    None => e.message,
                });
            }
        }
        best.ended_at = Some(now_ms());
        {
            let mut data = self.data.lock().unwrap();
            if let Some(i) = data.find_mut(&item.herdr_session, &best.id).filter(|i| i.best.status == BestOfStatus::Waiting) {
                i.best = best.clone();
            }
            data.prune(&item.herdr_session);
            self.persist(&data);
        }
        self.starting.lock().unwrap().remove(&best.id);
        announce(&ctx, &best);
    }

    /// The judge's worktree (`fanout/<slug>/best`, `-2`, … when taken; recorded at once) and the
    /// judge in its root pane. A worktree whose judge does not start is kept, and the error says so.
    async fn start_judge(&self, ctx: &Ctx, item: &Item, best: &mut BestOf) -> Result<Started, ApiError> {
        let slug = &item.best.slug;
        let first = format!("fanout/{slug}/best");
        let mut attempt = 1;
        let (w, pane) = loop {
            let params = WorktreeCreateParams {
                cwd: item.best.cwd.clone(),
                branch: if attempt == 1 { first.clone() } else { format!("{first}-{attempt}") },
                base: item.best.base.clone(),
                path: None,
                label: Some(format!("{slug}-best")),
                existing: false,
                trust: item.trust,
                agent: None,
            };
            match crate::ops::worktree::checkout(ctx, &params).await {
                Err(e) if e.code == "branch_exists" && attempt < BRANCH_ATTEMPTS => attempt += 1,
                other => break other?,
            }
        };
        best.branch = Some(w.branch.clone());
        best.path = Some(w.path.clone());
        best.workspace_id = Some(w.workspace_id.clone());
        {
            let mut data = self.data.lock().unwrap();
            if let Some(i) = data.find_mut(&item.herdr_session, &best.id) {
                (i.best.branch, i.best.path, i.best.workspace_id) = (best.branch.clone(), best.path.clone(), best.workspace_id.clone());
                self.persist(&data);
            }
        }
        let spec = AgentSpec { prompt: Some(judge_prompt(&item.best, &w.branch)), ..item.judge.clone() };
        start_named(ctx, &pane, &spec, &judge_seed(slug)).await.map_err(|mut e| {
            e.message = format!("{} — the worktree {} (branch {}) was kept: start an agent there or remove it", e.message, w.path, w.branch);
            e
        })
    }
}

/// Starts the judge in `pane_id` under a free `seed`-derived name, retrying with the next one when
/// herdr says a concurrent launch took it.
async fn start_named(ctx: &Ctx, pane_id: &str, spec: &AgentSpec, seed: &str) -> Result<Started, ApiError> {
    let mut avoid: Vec<String> = Vec::new();
    loop {
        let mut taken: Vec<String> = ctx.state.snapshot().agents.into_iter().map(|a| a.name).collect();
        taken.extend(avoid.iter().cloned());
        let name = crate::ops::agent::derive_handle(seed, &taken);
        let spec = AgentSpec { name: Some(name.clone()), ..spec.clone() };
        let pane = crate::ops::agent::LaunchPane::New(pane_id.to_string());
        match crate::ops::agent::start_agent(ctx, pane, &spec, None).await {
            Err(e) if e.message.starts_with(tf_herdr::code::AGENT_NAME_TAKEN) && avoid.len() + 1 < NAME_ATTEMPTS => avoid.push(name),
            other => return other,
        }
    }
}

/// Logs an ended best-of, puts a started judge in the activity feed and notifies the session's
/// clients.
fn announce(ctx: &Ctx, b: &BestOf) {
    info!(id = %b.id, slug = %b.slug, status = ?b.status, agent = ?b.agent_id, branch = ?b.branch, error = ?b.error, "best-of");
    let agent_id = b.agent_id.clone().unwrap_or_default();
    let (title, body) = match b.status {
        BestOfStatus::Started => {
            let name = ctx.state.agent(&agent_id).map(|a| a.name).or_else(|| b.agent_id.clone()).unwrap_or_default();
            let branch = b.branch.as_deref().unwrap_or_default();
            (format!("Best of {} started {name}", b.slug), format!("{branch} · {} variants · {}", b.variants.len(), clip(&b.task, 120)))
        }
        BestOfStatus::Failed => (format!("Best of {} failed", b.slug), b.error.clone().unwrap_or_default()),
        BestOfStatus::Waiting | BestOfStatus::Cancelled => return,
    };
    if !agent_id.is_empty() {
        ctx.state.record_activity(&agent_id, ActivityKind::Started, title.clone(), Some(body.clone()));
    }
    ctx.state.broadcast_notification(Notification {
        id: new_id("n"),
        at: b.ended_at.unwrap_or_else(now_ms),
        kind: NotifyKind::Info,
        agent_id,
        title,
        body,
        request_id: None,
        actions: vec![],
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(model: Option<&str>) -> AgentSpec {
        serde_json::from_value(serde_json::json!({"kind": "omp", "model": model, "plan": false})).unwrap()
    }

    fn variant(key: &str) -> BestOfVariant {
        BestOfVariant {
            key: key.into(),
            branch: format!("fanout/login/{key}"),
            path: format!("/wt/login-{key}"),
            agent_id: Some(format!("ag-{key}")),
            model: (key == "opus").then(|| "anthropic/claude-opus-5".into()),
        }
    }

    fn params(keys: &[&str]) -> BestOfParams {
        BestOfParams {
            cwd: "/repo".into(),
            slug: "login".into(),
            task: "Add a login page".into(),
            base: Some("origin/main".into()),
            variants: keys.iter().map(|k| variant(k)).collect(),
            trust: false,
            judge: spec(None),
        }
    }

    fn best(id: &str, keys: &[&str], status: BestOfStatus, at: Millis) -> BestOf {
        let p = params(keys);
        BestOf {
            id: id.into(),
            cwd: p.cwd,
            slug: p.slug,
            task: p.task,
            base: p.base,
            variants: p.variants,
            status,
            done: 0,
            created_at: at,
            ended_at: (status != BestOfStatus::Waiting).then_some(at + 1),
            branch: None,
            path: None,
            agent_id: None,
            workspace_id: None,
            error: None,
        }
    }

    fn item(session: &str, best: BestOf) -> Item {
        Item {
            herdr_session: session.into(),
            tracks: vec![Track::default(); best.variants.len()],
            best,
            trust: false,
            judge: spec(Some("@slow")),
            pulled: 0,
        }
    }

    fn agent(id: &str, state: HerdrState, column: Column, turns: u32) -> Agent {
        let mut a: Agent = serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "kind": "omp", "paneId": "w1:p1", "tabId": "w1:t1", "workspaceId": "w1",
            "state": "idle", "stateSince": 0, "column": "review", "archived": false, "turns": 0, "title": "",
            "live": {"streaming": false, "thinking": false}
        }))
        .unwrap();
        (a.state, a.column, a.turns) = (state, column, turns);
        a
    }

    #[test]
    fn working_then_idle_is_done() {
        let mut t = Track::default();
        assert!(!step(&mut t, Seen::Idle { worked: false }, true, 0), "idle before it ever worked");
        assert!(!step(&mut t, Seen::Working, true, 1_000));
        assert!(t.seen_working);
        assert!(step(&mut t, Seen::Idle { worked: false }, true, 2_000), "idle after working");
        // A completed turn is evidence of work too (it finished between two looks).
        let mut t = Track::default();
        assert!(step(&mut t, Seen::Idle { worked: true }, true, 0));
    }

    #[test]
    fn blocked_is_never_done() {
        let mut t = Track { seen_working: true, ..Track::default() };
        assert!(!step(&mut t, Seen::Blocked, true, NEVER_WORKED_MS * 10));
        assert!(step(&mut t, Seen::Finished, true, 0), "marked done by the user");
    }

    #[test]
    fn never_worked_is_done_after_ten_minutes() {
        let mut t = Track::default();
        assert!(!step(&mut t, Seen::Idle { worked: false }, true, NEVER_WORKED_MS - 1));
        assert!(step(&mut t, Seen::Idle { worked: false }, true, NEVER_WORKED_MS));
    }

    #[test]
    fn gone_counts_on_two_fresh_pulls_in_a_row() {
        let mut t = Track { seen_working: false, ..Track::default() };
        assert!(!step(&mut t, Seen::Gone, true, 0));
        assert!(!step(&mut t, Seen::Gone, false, 0), "the same pull again is no second look");
        assert!(step(&mut t, Seen::Gone, true, 0));
        // Back on the board: the count starts over.
        let mut t = Track::default();
        step(&mut t, Seen::Gone, true, 0);
        step(&mut t, Seen::Working, true, 0);
        assert_eq!(t.missing, 0);
        assert!(!step(&mut t, Seen::Gone, true, 0));
    }

    #[test]
    fn board_states_read_as_seen() {
        assert_eq!(seen(&agent("a", HerdrState::Working, Column::Running, 0)), Seen::Working);
        assert_eq!(seen(&agent("a", HerdrState::Blocked, Column::Needs, 0)), Seen::Blocked);
        // A pending omp dialog: idle in herdr, Needs on the board.
        assert_eq!(seen(&agent("a", HerdrState::Idle, Column::Needs, 1)), Seen::Blocked);
        assert_eq!(seen(&agent("a", HerdrState::Idle, Column::Review, 2)), Seen::Idle { worked: true });
        let mut archived = agent("a", HerdrState::Idle, Column::Done, 0);
        archived.archived = true;
        assert_eq!(seen(&archived), Seen::Finished);
        let mut parked = agent("a", HerdrState::Done, Column::Done, 1);
        parked.parked = Some(tf_proto::Parked { at: 0, session_file: "/s.jsonl".into(), worktree: None, moved: None, ended: None });
        assert_eq!(seen(&parked), Seen::Finished);
    }

    #[test]
    fn check_follows_every_variant() {
        let mut it = item("default", best("bo1", &["opus", "gpt"], BestOfStatus::Waiting, 0));
        let ws: Vec<Workspace> = vec![];
        let working = vec![agent("ag-opus", HerdrState::Working, Column::Running, 0), agent("ag-gpt", HerdrState::Working, Column::Running, 0)];
        assert!(!check(&mut it, &ws, &working, 10, 100));
        assert_eq!(it.best.done, 0);
        // opus finished, gpt asks a question.
        let mixed = vec![agent("ag-opus", HerdrState::Idle, Column::Review, 1), agent("ag-gpt", HerdrState::Blocked, Column::Needs, 0)];
        assert!(!check(&mut it, &ws, &mixed, 20, 200));
        assert_eq!(it.best.done, 1);
        // gpt's agent closed: done on the second fresh pull without it.
        let only_opus = vec![agent("ag-opus", HerdrState::Idle, Column::Review, 1)];
        assert!(!check(&mut it, &ws, &only_opus, 30, 300));
        assert!(!check(&mut it, &ws, &only_opus, 30, 305), "no new pull");
        assert!(check(&mut it, &ws, &only_opus, 40, 400));
        assert_eq!(it.best.done, 2);
        assert_eq!(it.tracks[0].agent_id.as_deref(), Some("ag-opus"));
    }

    #[test]
    fn validation() {
        assert!(validate(&params(&["opus", "gpt"])).is_ok());
        let err = |p: BestOfParams| validate(&p).unwrap_err();
        assert_eq!(err(params(&["opus"])).code, "invalid_params");
        assert!(err(params(&["opus", "opus"])).message.contains("twice"));
        for slug in ["", "-x", "a b", "a..b", "x.lock", "a/b", "x."] {
            let p = BestOfParams { slug: slug.into(), ..params(&["opus", "gpt"]) };
            assert!(validate(&p).is_err(), "{slug:?}");
        }
        let p = BestOfParams { task: "  ".into(), ..params(&["opus", "gpt"]) };
        assert!(err(p).message.contains("task"));
        let mut p = params(&["opus", "gpt"]);
        p.variants[1].branch = String::new();
        assert!(err(p).message.contains("branch"));
        let mut p = params(&["opus", "gpt"]);
        p.variants[0].path = " ".into();
        assert!(err(p).message.contains("folder"));
    }

    #[tokio::test]
    async fn a_folder_outside_git_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let e = repo_folder(&dir.path().display().to_string(), false).await.unwrap_err();
        assert_eq!(e.code, "not_git_repo");
        assert_eq!(repo_folder("/definitely/missing", false).await.unwrap_err().code, "not_found");
    }

    #[test]
    fn judge_prompt_names_the_task_and_every_variant() {
        let b = best("bo1", &["opus", "gpt", "kimi"], BestOfStatus::Waiting, 0);
        let p = judge_prompt(&b, "fanout/login/best");
        assert!(p.contains("Add a login page"));
        for v in &b.variants {
            assert!(p.contains(&v.key) && p.contains(&v.branch) && p.contains(&v.path), "{}", v.key);
        }
        assert!(p.contains("`anthropic/claude-opus-5`") && p.contains("the host's default model"));
        assert!(p.contains("`origin/main`") && p.contains("`fanout/login/best`"));
        assert!(p.contains("must stay exactly as they are"));
        let b = BestOf { base: None, ..b };
        assert!(judge_prompt(&b, "x").contains("the repository's default base"));
    }

    #[test]
    fn judge_names_fit_herdr() {
        assert_eq!(judge_seed("login"), "login-best");
        let long = judge_seed(&"a".repeat(60));
        assert_eq!(long.len(), 28);
        let name = crate::ops::agent::derive_handle(&long, std::slice::from_ref(&long));
        assert!(name.len() <= 32 && name.ends_with("-best-2"), "{name}");
        assert_eq!(judge_seed("Fix-Login-Flow-For-Users-Now"), "Fix-Login-Flow-For-User-best");
    }

    #[test]
    fn cancel_ends_a_waiting_one_only() {
        let mut data = StoreData::default();
        data.add(item("default", best("bo1", &["a", "b"], BestOfStatus::Waiting, 1)));
        data.add(item("default", best("bo2", &["a", "b"], BestOfStatus::Started, 2)));
        assert_eq!(data.cancel("other", "bo1", false, 9).unwrap_err().code, "not_found");
        assert_eq!(data.cancel("default", "nope", false, 9).unwrap_err().code, "not_found");
        assert_eq!(data.cancel("default", "bo1", true, 9).unwrap_err().code, "busy");
        let c = data.cancel("default", "bo1", false, 9).unwrap();
        assert_eq!((c.status, c.ended_at), (BestOfStatus::Cancelled, Some(9)));
        assert_eq!(data.cancel("default", "bo2", false, 9).unwrap().status, BestOfStatus::Started, "answered as it is");
        assert_eq!(data.cancel("default", "bo1", false, 10).unwrap().ended_at, Some(9));
    }

    #[test]
    fn store_round_trip_and_caps() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bestof.json");
        let mut data = StoreData::default();
        data.add(item("default", best("w0", &["a", "b"], BestOfStatus::Waiting, 0)));
        for i in 0..(ENDED_CAP + 5) {
            data.add(item("default", best(&format!("e{i}"), &["a", "b"], BestOfStatus::Started, 10 + i as Millis)));
        }
        data.add(item("lab", best("l0", &["a", "b"], BestOfStatus::Failed, 5)));
        let list = data.list("default");
        assert_eq!(list.len(), ENDED_CAP + 1, "ended capped, the waiting one kept");
        assert_eq!(list[0].id, format!("e{}", ENDED_CAP + 4), "newest first");
        assert_eq!(list.last().unwrap().id, "w0");
        assert_eq!(data.list("lab").len(), 1);
        data.items[0].tracks[1] = Track { agent_id: Some("x".into()), seen_working: true, missing: 1 };
        data.save(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(StoreData::load(&path), data);

        // Cut off while its judge started: failed, naming the kept worktree.
        let mut cut = item("default", best("w1", &["a", "b"], BestOfStatus::Waiting, 0));
        (cut.best.branch, cut.best.path) = (Some("fanout/login/best".into()), Some("/wt/login-best".into()));
        StoreData { items: vec![cut] }.save(&path).unwrap();
        let back = StoreData::load(&path);
        assert_eq!(back.items[0].best.status, BestOfStatus::Failed);
        assert!(back.items[0].best.error.as_deref().unwrap().contains("/wt/login-best"));

        // Unreadable: moved aside, empty.
        std::fs::write(&path, b"{nope").unwrap();
        assert_eq!(StoreData::load(&path), StoreData::default());
        assert!(!path.exists());
        assert!(std::fs::read_dir(dir.path()).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().starts_with("bestof.json.bad-")));
    }

    fn service(dir: &Path) -> BestOfs {
        BestOfs {
            file: dir.join("bestof.json"),
            daemon: Weak::new(),
            data: Mutex::new(StoreData::default()),
            starting: Mutex::new(HashSet::new()),
            kick: tokio::sync::Notify::new(),
        }
    }

    #[test]
    fn a_starting_best_of_is_not_cancelled_and_a_cancelled_one_never_starts() {
        let dir = tempfile::tempdir().unwrap();
        let s = service(dir.path());
        s.data.lock().unwrap().add(item("default", best("bo1", &["a", "b"], BestOfStatus::Waiting, 1)));
        // The watcher marked it starting: cancel refuses, the launch goes on.
        s.starting.lock().unwrap().insert("bo1".into());
        assert_eq!(s.cancel("default", "bo1").unwrap_err().code, "busy");
        assert!(s.still_waiting("default", "bo1"));
        // Cancelled first: the launch that was about to start finds it ended and drops its mark.
        s.starting.lock().unwrap().remove("bo1");
        assert_eq!(s.cancel("default", "bo1").unwrap().status, BestOfStatus::Cancelled);
        s.starting.lock().unwrap().insert("bo1".into());
        assert!(!s.still_waiting("default", "bo1"));
        assert!(s.starting.lock().unwrap().is_empty());
        assert_eq!(StoreData::load(&s.file).items[0].best.status, BestOfStatus::Cancelled);
    }

    #[tokio::test]
    async fn registering_the_same_fan_out_again_answers_the_recorded_one() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
        let s = service(dir.path());
        let p = BestOfParams { cwd: repo.display().to_string(), ..params(&["opus", "gpt"]) };
        let first = s.add("default", p.clone()).await.unwrap();
        // A retry, its variants in another order.
        let mut again = p.clone();
        again.variants.reverse();
        assert_eq!(s.add("default", again).await.unwrap().id, first.id);
        assert_eq!(s.data.lock().unwrap().items.len(), 1);
        // Another session, another set of variants, another slug: new ones.
        assert_ne!(s.add("lab", p.clone()).await.unwrap().id, first.id);
        let other = BestOfParams { variants: params(&["opus", "kimi"]).variants, ..p.clone() };
        assert_ne!(s.add("default", other).await.unwrap().id, first.id);
        let renamed = BestOfParams { slug: "signup".into(), ..p.clone() };
        assert_ne!(s.add("default", renamed).await.unwrap().id, first.id);
        // Its judge started: still the same fan-out.
        s.data.lock().unwrap().find_mut("default", &first.id).unwrap().best.status = BestOfStatus::Started;
        assert_eq!(s.add("default", p.clone()).await.unwrap().id, first.id);
        // Once it failed, the same fan-out may be registered anew.
        s.data.lock().unwrap().find_mut("default", &first.id).unwrap().best.status = BestOfStatus::Failed;
        assert_ne!(s.add("default", p).await.unwrap().id, first.id);
    }
}
