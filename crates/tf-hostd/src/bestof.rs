//! Use the best of these (architecture §3.39): a fan-out's variants watched until every one is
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
    ActivityKind, Agent, AgentSpec, ApiError, BestOf, BestOfList, BestOfParams, BestOfStatus, BestOfVariant, Column, EndedTurn,
    HerdrState, HostMethod, Millis, Notification, NotifyKind, Started, WorktreeCreateParams, WorktreeCreated, Workspace,
};

use crate::daemon::Daemon;
use crate::ops::agent::LaunchPane;
use crate::ops::{herdr_err, to_value, Ctx};
use crate::util::{clip, new_id, now_ms};

/// How often the watcher looks at the waiting best-ofs.
const TICK: Duration = Duration::from_secs(5);
/// A variant whose agent was never seen working counts as done this long after its best-of was
/// recorded.
pub const NEVER_WORKED_MS: Millis = 10 * 60_000;
/// Fresh board pulls in a row a variant's agent must be missing from before it counts as gone.
pub const GONE_CHECKS: u32 = 2;
/// Looks in a row, each on a fresh board pull, that must find every variant done before the judge
/// starts: one look can catch a moment that does not last.
pub const READY_CHECKS: u32 = 2;
/// Judge starts tried before a best-of fails. A start that failed in a way that can pass (herdr
/// down or slow, a shell still starting) is tried again once the variants are found done again.
pub const JUDGE_ATTEMPTS: u32 = 5;
/// Ended best-ofs kept per herdr session, newest first (waiting ones always stay).
pub const ENDED_CAP: usize = 50;
/// Attempts at a free judge branch (`fanout/<slug>/best`, `-2`, …).
const BRANCH_ATTEMPTS: u32 = 5;
/// Attempts at a free judge name when herdr says it is taken (a concurrent launch won it).
const NAME_ATTEMPTS: usize = 4;
/// Longest fan-out name.
const SLUG_MAX: usize = 64;
/// Longest judge name seed `<slug>-best`: herdr's 32 chars keep room for a `-N` suffix.
const NAME_SEED: usize = 28;
/// The judge's branch (`fanout/<slug>/best`), workspace label and name (`<slug>-best`) end so.
const BEST: &str = "best";
/// git commands that only read refs.
const GIT_QUICK: Duration = Duration::from_secs(10);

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
    /// The commit `best.base` (absent: the default base) named at registration, right after the
    /// variants were made from it: the judge's worktree forks from it, however the ref moves
    /// meanwhile. Absent when plain git cannot read the repository (another user's, trusted for
    /// herdr only): the judge then forks from `best.base` as it is when it starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    /// How its judge's start went so far.
    #[serde(default, skip_serializing_if = "JudgeStart::untried")]
    pub start: JudgeStart,
    /// When the board the watcher last looked at was pulled from herdr. In memory only: a pull
    /// changes it every few seconds, and after a restart any pull is a new one.
    #[serde(skip)]
    pub pulled: Millis,
    /// Looks in a row on fresh pulls that found every variant done ([`READY_CHECKS`]). In memory
    /// only, like `pulled`: after a restart the looks start over.
    #[serde(skip)]
    pub ready: u32,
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
    /// Fresh board pulls in a row without its agent, up to [`GONE_CHECKS`].
    #[serde(default)]
    pub missing: u32,
}

/// A judge start that has not succeeded yet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JudgeStart {
    /// Attempts that failed.
    #[serde(default)]
    pub failures: u32,
    /// The pane in the judge's worktree (`best.path`) the last attempt started it in: the next
    /// one starts it there again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    /// An attempt in the judge's worktree is under way (saved before the judge starts): a best-of
    /// still marked so at load was cut off by the daemon stopping.
    #[serde(default)]
    pub running: bool,
}

impl JudgeStart {
    fn untried(&self) -> bool {
        *self == Self::default()
    }
}

/// How a registration relates to a recorded best-of of the same session, folder and fan-out name
/// ([`StoreData::known`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Known {
    /// The same variants run by the same agents, or some of them: a retry after a lost answer.
    Same,
    /// Its variants, with the same agents, and more: variants retried after the app compared the
    /// ones running. They join it while it waits.
    More,
}

impl StoreData {
    /// The stored best-ofs, and whether loading changed something a restart needs (then saved at
    /// once). A file that exists but cannot be read or parsed is moved to `bestof.json.bad-<ms>`
    /// and the store starts empty, never written over it. A waiting best-of whose judge was
    /// starting in its worktree when the daemon stopped fails, naming the kept worktree.
    pub fn load(path: &Path) -> (StoreData, bool) {
        let read = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<StoreData>(&bytes).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(StoreData::default()),
            Err(e) => Err(e.to_string()),
        };
        let mut data = read.unwrap_or_else(|e| {
            let aside = path.with_extension(format!("json.bad-{}", now_ms()));
            match std::fs::rename(path, &aside) {
                Ok(()) => warn!(path = %path.display(), "unreadable best-of file ({e}); moved to {}", aside.display()),
                Err(why) => warn!(path = %path.display(), "unreadable best-of file ({e}); moving it aside failed too: {why}"),
            }
            StoreData::default()
        });
        let now = now_ms();
        let mut changed = false;
        for item in &mut data.items {
            if item.tracks.len() != item.best.variants.len() {
                item.tracks.resize(item.best.variants.len(), Track::default());
                changed = true;
            }
            // A start under way, or a worktree recorded without its pane (a file written before
            // tries were recorded): the daemon stopped while the judge started.
            let cut_off = item.start.running || (item.best.path.is_some() && item.start.pane.is_none());
            if item.best.status == BestOfStatus::Waiting && cut_off {
                item.start.running = false;
                item.best.error = Some(format!("tf-hostd stopped while starting the judge{}", kept_note(&item.best)));
                item.best.status = BestOfStatus::Failed;
                item.best.ended_at = Some(now);
                changed = true;
            }
        }
        (data, changed)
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

    /// The newest waiting or started best-of of `session` for the same fan-out run as `variants`:
    /// the same `cwd` and `slug`, and variants (key, branch and agent alike) of which one set holds
    /// the other. Variants with the same branches run by other agents are another run (the fan-out
    /// made again after its branches were deleted): no match.
    pub fn known(&self, session: &str, cwd: &str, slug: &str, variants: &[BestOfVariant]) -> Option<(&Item, Known)> {
        let runs = |vs: &[BestOfVariant]| -> BTreeSet<(String, String, Option<String>)> {
            vs.iter().map(|v| (v.key.clone(), v.branch.clone(), v.agent_id.clone())).collect()
        };
        let wanted = runs(variants);
        self.items.iter().find_map(|i| {
            let b = &i.best;
            if !matches!(b.status, BestOfStatus::Waiting | BestOfStatus::Started) || i.herdr_session != session || b.cwd != cwd || b.slug != slug {
                return None;
            }
            let have = runs(&b.variants);
            if wanted.is_subset(&have) {
                Some((i, Known::Same))
            } else if have.is_subset(&wanted) {
                Some((i, Known::More))
            } else {
                None
            }
        })
    }

    /// Adds to best-of `id` the ones of `variants` it does not have ([`Known::More`]).
    fn join(&mut self, session: &str, id: &str, variants: &[BestOfVariant]) -> Option<BestOf> {
        let item = self.find_mut(session, id)?;
        let extra: Vec<BestOfVariant> = variants.iter().filter(|v| !item.best.variants.contains(v)).cloned().collect();
        item.best.variants.extend(extra);
        item.tracks.resize(item.best.variants.len(), Track::default());
        item.ready = 0;
        Some(item.best.clone())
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

/// ` — the worktree <path> (branch <branch>) was kept: …` while the judge's worktree is on disk.
fn kept_note(b: &BestOf) -> String {
    match (&b.path, &b.branch) {
        (Some(path), Some(branch)) if Path::new(path).is_dir() => {
            format!(" — the worktree {path} (branch {branch}) was kept: start an agent there or remove it")
        }
        _ => String::new(),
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
    /// restart it resumes from, or its omp ended mid-turn.
    Blocked,
    /// Neither; `worked`: it completed a turn already.
    Idle { worked: bool },
    /// The user marked it done or archived it.
    Finished,
}

/// How the board shows `a`.
pub fn seen(a: &Agent) -> Seen {
    if let Some(p) = &a.parked {
        match &p.ended {
            // Parked by Mark done, or an ended card the user dismissed to Done.
            None => return Seen::Finished,
            // Its omp ended mid-turn (herdr or omp crashed, the host restarted): it comes back where
            // it stopped, already before its restart ticket shows (`autoResume`, a tick later).
            Some(e) if e.turn != EndedTurn::Idle => return Seen::Blocked,
            // Ended while idle: an idle card like any other.
            Some(_) => {}
        }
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
            // Capped: a variant gone for hours changes nothing to save on every pull.
            t.missing = t.missing.saturating_add(1).min(GONE_CHECKS);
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

/// Looks at a board pulled at `pulled` for one waiting best-of: updates its tracks, `done` and
/// `ready`. True when every variant was done on [`READY_CHECKS`] fresh looks in a row.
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
    if (done as usize) < item.best.variants.len() {
        item.ready = 0;
    } else if fresh {
        item.ready = item.ready.saturating_add(1);
    }
    item.ready >= READY_CHECKS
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
    check_judge(&p.judge).map_err(|mut e| {
        e.message = format!("judge: {}", e.message);
        e
    })
}

/// The judge's own settings, checked as `start_agent` checks a launch: its main model, its omp
/// model roles and fallback chains, its decide for me. (Its thinking level is one of omp's by
/// type; its name, prompt, command and images are the host's.)
fn check_judge(spec: &AgentSpec) -> Result<(), ApiError> {
    if let Some(m) = &spec.model {
        crate::ops::agent::check_launch_model(m)?;
    }
    crate::agentcfg::AgentOmp::of(spec).validate()?;
    if let Some(policy) = &spec.auto_answer {
        policy.validate()?;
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

/// The commit the variants' base names now: `base`, else the default base `worktree.create` forks
/// from (`origin/<default>`), else `HEAD`. Taken at registration, right after the variants were
/// made from it, so the judge forks from what they forked from. `None` when plain git cannot read
/// the repository (another user's, trusted for herdr only); a base that names no commit is
/// refused.
async fn pin_base(dir: &Path, base: Option<&str>) -> Result<Option<String>, ApiError> {
    use crate::ops::git;
    if !git::git(dir, &["rev-parse", "--git-dir"], GIT_QUICK).await.is_ok_and(|o| o.ok()) {
        return Ok(None);
    }
    let base = match base {
        Some(b) => b.to_string(),
        None => git::default_branch(dir).await.map_or_else(|| "HEAD".to_string(), |d| d.base),
    };
    let out = git::git(dir, &["rev-parse", "-q", "--verify", &format!("{base}^{{commit}}")], GIT_QUICK).await?;
    if !out.ok() {
        return Err(ApiError::new("invalid_params", format!("base ref `{base}` does not exist")));
    }
    Ok(Some(out.line()))
}

/// The judge's first prompt: the task, the variants, the base, and how to judge and take the best.
/// `base_commit`: the commit the variants were made from, which the judge's worktree forks from.
pub fn judge_prompt(b: &BestOf, base_commit: Option<&str>, branch: &str) -> String {
    let named = match b.base.as_deref() {
        Some(r) => format!("`{r}`"),
        None => "the repository's default base".to_string(),
    };
    let (made, own) = match base_commit {
        Some(c) => (format!("{named} at commit `{c}`"), format!("made from that same commit `{c}`")),
        None => (named.clone(), format!("made from {named} as it is now (it may have moved since the variants were made)")),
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
The variants, all made from {made}:\n\
{variants}\
\n\
You work in this worktree, branch `{branch}`, {own}. The variants' branches are branches of this repository too: \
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

/// The judge's name seed `<slug>-best`, a herdr name of at most [`NAME_SEED`] chars: the slug
/// lowercased, other characters than letters, digits and `_` as one `-`, `a-` in front when it
/// starts with no letter, cut at a word boundary (`-`) to fit. The app's preview (`judgeName` in
/// `src/features/worktree/bestOf.ts`) uses the same rule.
pub fn judge_seed(slug: &str) -> String {
    let mut name = String::new();
    for c in slug.chars().map(|c| c.to_ascii_lowercase()) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' {
            name.push(c);
        } else if !name.is_empty() && !name.ends_with('-') {
            name.push('-');
        }
    }
    let name = name.trim_end_matches('-');
    let name = if name.starts_with(|c: char| c.is_ascii_lowercase()) { name.to_string() } else { format!("a-{name}") };
    format!("{}-{BEST}", clip_name(&name, NAME_SEED - BEST.len() - 1))
}

/// An ASCII kebab name cut to `max` chars at a word boundary (`-`); a first word longer than
/// that is cut hard (the app's `clipName`).
fn clip_name(name: &str, max: usize) -> &str {
    if name.len() <= max {
        return name;
    }
    let head = &name[..=max];
    match head.rfind('-') {
        Some(i) if i > 0 => &head[..i],
        _ => name[..max].trim_end_matches('-'),
    }
}

// ───────────────────────────── judge start ─────────────────────────────

/// Where the next try starts the judge, its worktree made already.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    /// The pane the last try used, in the judge's workspace, its shell at the checkout and no
    /// agent in it.
    Pane(String),
    /// Else a new tab of the judge's workspace, its shell started at the checkout…
    Tab(String),
    /// …or, that workspace gone or its id another checkout's now (herdr reuses workspace and pane
    /// ids after a restart or a close), a new workspace at the judge's folder.
    Folder(String),
}

/// Whether the folder herdr reports is `path`, compared canonically (through symlinks; a folder
/// that is gone is no match).
fn same_folder(reported: &str, path: &str) -> bool {
    std::fs::canonicalize(reported).is_ok_and(|r| std::fs::canonicalize(path).is_ok_and(|p| r == p))
}

/// Where the next try starts the judge of `item`, whose worktree is made. herdr reuses workspace
/// and pane ids, so the recorded workspace counts only while herdr shows it under that id at the
/// judge's checkout (`best.path`), and the recorded pane only inside it with its shell there: an
/// id that names another checkout now is never started in. An agent in that pane, or anywhere in
/// the worktree (a start herdr reported failed that came up after all, or one the user started
/// there), ends the best-of: never a second agent there.
pub fn retry_place(workspaces: &[Workspace], agents: &[Agent], item: &Item) -> Result<Place, ApiError> {
    let path = item.best.path.as_deref().unwrap_or_default();
    let here = |reported: &str| same_folder(reported, path);
    let ws = item
        .best
        .workspace_id
        .as_deref()
        .and_then(|id| workspaces.iter().find(|w| w.id == id))
        .filter(|w| here(w.worktree.as_ref().map_or(w.cwd.as_str(), |t| t.path.as_str())));
    let pane = ws.zip(item.start.pane.as_deref()).and_then(|(w, id)| w.tabs.iter().flat_map(|t| &t.panes).find(|p| p.id == id));
    let in_pane = pane.and_then(|p| p.agent_id.as_deref()).map(|id| agents.iter().find(|a| a.id == id).map_or(id, |a| a.name.as_str()));
    let in_folder = || {
        let (_, found) = crate::ops::cleanup::scan::agents_in(workspaces, agents, Path::new(path));
        found.into_iter().find(|a| a.parked.is_none()).map(|a| a.name.as_str())
    };
    if let Some(name) = in_pane.or_else(|| (!path.is_empty()).then(in_folder).flatten()) {
        return Err(ApiError::new("busy", format!("{name} already runs in the judge's worktree {path}; no second agent is started there")));
    }
    if let Some(p) = pane.filter(|p| p.cwd.as_deref().is_some_and(here)) {
        return Ok(Place::Pane(p.id.clone()));
    }
    if let Some(w) = ws {
        return Ok(Place::Tab(w.id.clone()));
    }
    Ok(Place::Folder(path.to_string()))
}

/// `worktree.create` for the judge's worktree, from the pinned base commit; `attempt` 1, 2, …
/// names `fanout/<slug>/best`, `best-2`, ….
pub fn worktree_params(item: &Item, attempt: u32) -> WorktreeCreateParams {
    let first = format!("fanout/{}/{BEST}", item.best.slug);
    WorktreeCreateParams {
        cwd: item.best.cwd.clone(),
        branch: if attempt == 1 { first } else { format!("{first}-{attempt}") },
        base: item.base_commit.clone().or_else(|| item.best.base.clone()),
        path: None,
        label: Some(format!("{}-{BEST}", item.best.slug)),
        existing: false,
        trust: item.trust,
        agent: None,
    }
}

/// A worktree's branch or folder is taken: an existing branch, one checked out elsewhere, or a
/// folder at herdr's path. The next name is tried.
fn name_in_use(e: &ApiError) -> bool {
    matches!(e.code.as_str(), "branch_exists" | "branch_in_use" | "path_exists")
}

/// Records how a judge start of waiting `item` ended: started; failed; or, failed in a way that
/// can pass (a retryable error) before [`JUDGE_ATTEMPTS`], still waiting for the next try. The
/// ended best-of, to announce.
pub fn settle(item: &mut Item, outcome: Result<Started, ApiError>, now: Millis) -> Option<BestOf> {
    item.start.running = false;
    item.ready = 0;
    match outcome {
        Ok(s) => {
            item.best.status = BestOfStatus::Started;
            item.best.agent_id = s.agent_id;
            if !s.workspace_id.is_empty() {
                item.best.workspace_id = Some(s.workspace_id);
            }
        }
        Err(e) => {
            item.start.failures += 1;
            let retry = e.retryable && item.start.failures < JUDGE_ATTEMPTS;
            let mut error = match e.hint {
                Some(h) => format!("{} ({h})", e.message),
                None => e.message,
            };
            if retry {
                warn!(id = %item.best.id, slug = %item.best.slug, failures = item.start.failures, "best-of: the judge did not start ({error}); trying again");
                return None;
            }
            if item.start.failures > 1 {
                error = format!("{error} (tried {} times)", item.start.failures);
            }
            item.best.status = BestOfStatus::Failed;
            item.best.error = Some(format!("{error}{}", kept_note(&item.best)));
        }
    }
    item.best.ended_at = Some(now);
    Some(item.best.clone())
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
    let (data, changed) = StoreData::load(&file);
    let b = Arc::new(BestOfs {
        data: Mutex::new(data),
        file,
        daemon: Arc::downgrade(daemon),
        starting: Mutex::new(HashSet::new()),
        kick: tokio::sync::Notify::new(),
    });
    if GLOBAL.set(b.clone()).is_err() {
        warn!("best-of watcher already started");
        return;
    }
    if changed {
        b.persist(&b.data.lock().unwrap());
    }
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

    /// `fanout.bestOf`: records a waiting best-of of `session`, its base pinned to a commit. The
    /// same fan-out run registered again ([`StoreData::known`]) gets the one recorded: a retry
    /// after a lost answer that one as it is, more variants join it while it waits (`busy` while
    /// its judge is starting; once it started, it is answered without them).
    pub async fn add(&self, session: &str, p: BestOfParams) -> Result<BestOf, ApiError> {
        validate(&p)?;
        let cwd = repo_folder(&p.cwd, p.trust).await?;
        let base = p.base.as_deref().map(str::trim).filter(|b| !b.is_empty()).map(str::to_string);
        let base_commit = pin_base(Path::new(&cwd), base.as_deref()).await?;
        let best = BestOf {
            id: new_id("bo"),
            cwd,
            slug: p.slug,
            task: p.task,
            base,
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
        {
            let starting = self.starting.lock().unwrap();
            let mut data = self.data.lock().unwrap();
            if let Some((i, known)) = data.known(session, &best.cwd, &best.slug, &best.variants) {
                let (id, status) = (i.best.id.clone(), i.best.status);
                if known == Known::Same || status != BestOfStatus::Waiting {
                    info!(%id, slug = %best.slug, session, "best-of: registered again; answering the recorded one");
                    return Ok(i.best.clone());
                }
                if starting.contains(&id) {
                    return Err(ApiError::new("busy", "its judge is starting now").retryable());
                }
                let joined = data.join(session, &id, &best.variants).expect("found above");
                self.persist(&data);
                info!(%id, slug = %best.slug, variants = joined.variants.len(), session, "best-of: more variants joined it");
                drop((starting, data));
                self.kick.notify_one();
                return Ok(joined);
            }
            let judge = AgentSpec { name: None, kind: "omp".into(), prompt: None, command: None, images: vec![], ..p.judge };
            data.add(Item {
                herdr_session: session.to_string(),
                tracks: vec![Track::default(); best.variants.len()],
                best: best.clone(),
                trust: p.trust,
                judge,
                base_commit,
                start: JudgeStart::default(),
                pulled: 0,
                ready: 0,
            });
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
            info!(id, session, path = ?best.path, "best-of: cancelled");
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

    /// Changes the stored best-of `item` stands for and saves it (while its judge starts).
    fn record(&self, item: &Item, change: impl FnOnce(&mut Item)) {
        let mut data = self.data.lock().unwrap();
        if let Some(i) = data.find_mut(&item.herdr_session, &item.best.id) {
            change(i);
            self.persist(&data);
        }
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
    /// variants were all done on enough fresh looks.
    fn check_session(self: &Arc<Self>, ctx: &Arc<Ctx>) {
        let (board, pulled) = ctx.state.snapshot_at();
        // No herdr view (the context just started, or herdr is down): an empty board is no evidence.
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
        let ready: Vec<bool> = waiting.iter_mut().map(|i| check(i, &board.workspaces, &board.agents, pulled, now)).collect();
        let mut launches = Vec::new();
        {
            let mut starting = self.starting.lock().unwrap();
            let mut data = self.data.lock().unwrap();
            let mut changed = false;
            for (looked, ready) in waiting.into_iter().zip(ready) {
                let Some(item) = data.find_mut(&looked.herdr_session, &looked.best.id) else { continue };
                if item.best.status != BestOfStatus::Waiting {
                    continue;
                }
                // Variants joined meanwhile: this look never happened, the next one counts them all.
                if item.best.variants != looked.best.variants {
                    continue;
                }
                // The pull time stays in memory; only what a restart needs is written.
                item.pulled = item.pulled.max(looked.pulled);
                item.ready = looked.ready;
                if (&item.tracks, item.best.done) != (&looked.tracks, looked.best.done) {
                    item.tracks = looked.tracks;
                    item.best.done = looked.best.done;
                    changed = true;
                }
                if ready && starting.insert(looked.best.id.clone()) {
                    launches.push(item.clone());
                }
            }
            if changed {
                self.persist(&data);
            }
        }
        for item in launches {
            info!(id = %item.best.id, slug = %item.best.slug, attempt = item.start.failures + 1, "best-of: every variant is done; starting the judge");
            tokio::spawn(self.clone().launch(ctx.clone(), item));
        }
    }

    /// Starts the judge (making its worktree first), records the outcome and tells the session
    /// once the best-of ended.
    async fn launch(self: Arc<Self>, ctx: Arc<Ctx>, item: Item) {
        let (session, id) = (item.herdr_session.clone(), item.best.id.clone());
        if !self.still_waiting(&session, &id) {
            return;
        }
        let outcome = self.start_judge(&ctx, &item).await;
        let ended = {
            let mut data = self.data.lock().unwrap();
            let ended = data.find_mut(&session, &id).filter(|i| i.best.status == BestOfStatus::Waiting).and_then(|i| settle(i, outcome, now_ms()));
            data.prune(&session);
            self.persist(&data);
            ended
        };
        self.starting.lock().unwrap().remove(&id);
        if let Some(b) = ended {
            announce(&ctx, &b);
        }
    }

    /// The judge in its worktree: made on the first try (`fanout/<slug>/best`, `-2`, … while a name
    /// is taken) and recorded at once with its root pane; later tries start it there again, or in
    /// a pane they open in it first and record the same way ([`retry_place`]), so tries that fail
    /// leave no idle tabs behind.
    async fn start_judge(&self, ctx: &Ctx, item: &Item) -> Result<Started, ApiError> {
        let (branch, pane) = match (&item.best.path, &item.best.branch) {
            (Some(_), Some(branch)) => {
                let board = ctx.state.snapshot();
                let (pane, workspace_id) = match retry_place(&board.workspaces, &board.agents, item)? {
                    Place::Pane(pane) => (pane, None),
                    Place::Tab(workspace_id) => {
                        let tab = tf_herdr::TabCreate { workspace_id: Some(workspace_id), cwd: item.best.path.clone(), focus: false, ..Default::default() };
                        (ctx.herdr.tab_create(&tab).await.map_err(herdr_err)?.root_pane.pane_id, None)
                    }
                    Place::Folder(path) => {
                        let (pane, workspace_id, _) = crate::ops::agent::open_workspace(ctx, &path, Some(format!("{}-{BEST}", item.best.slug))).await?;
                        (pane, Some(workspace_id))
                    }
                };
                self.record(item, |i| {
                    i.best.workspace_id = workspace_id.or(i.best.workspace_id.take());
                    i.start.pane = Some(pane.clone());
                    i.start.running = true;
                });
                (branch.clone(), pane)
            }
            _ => {
                let (w, pane) = make_worktree(ctx, item).await?;
                self.record(item, |i| {
                    (i.best.branch, i.best.path, i.best.workspace_id) = (Some(w.branch.clone()), Some(w.path.clone()), Some(w.workspace_id.clone()));
                    i.start.pane = Some(pane.clone());
                    i.start.running = true;
                });
                (w.branch, pane)
            }
        };
        let spec = AgentSpec { prompt: Some(judge_prompt(&item.best, item.base_commit.as_deref(), &branch)), ..item.judge.clone() };
        start_named(ctx, &pane, &spec, &judge_seed(&item.best.slug)).await
    }
}

/// The judge's worktree and its root pane, the next name tried while one is taken.
async fn make_worktree(ctx: &Ctx, item: &Item) -> Result<(WorktreeCreated, String), ApiError> {
    let mut attempt = 1;
    loop {
        match crate::ops::worktree::checkout(ctx, &worktree_params(item, attempt)).await {
            Err(e) if name_in_use(&e) && attempt < BRANCH_ATTEMPTS => attempt += 1,
            other => return other,
        }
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
        match crate::ops::agent::start_agent(ctx, LaunchPane::New(pane_id.to_string()), &spec, None).await {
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
        waits: None,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::{AgentEnded, EndCause, Parked};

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
            base_commit: None,
            start: JudgeStart::default(),
            pulled: 0,
            ready: 0,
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

    /// `id`'s card after its omp ended while `turn` (no restart ticket yet), as `restart` parks it.
    fn ended(id: &str, turn: EndedTurn) -> Agent {
        let mut a = agent(id, HerdrState::Idle, Column::Review, 3);
        let end = AgentEnded { at: 1, cause: EndCause::HerdrCrashed, reason: "herdr crashed".into(), turn, last_action: None };
        a.parked = Some(Parked { at: 1, session_file: "/s.jsonl".into(), worktree: None, moved: None, ended: Some(end) });
        a
    }

    /// herdr's linked-worktree workspace `id` at checkout `path`: one tab of `panes` (id, its
    /// shell's folder, the agent in it).
    fn workspace(id: &str, path: &Path, panes: &[(&str, &Path, Option<&str>)]) -> Workspace {
        let panes: Vec<serde_json::Value> =
            panes.iter().map(|(p, cwd, agent)| serde_json::json!({"id": p, "cwd": cwd, "agentId": agent, "focused": false})).collect();
        serde_json::from_value(serde_json::json!({
            "id": id, "label": id, "cwd": path, "worktree": {"path": path}, "rollup": "idle", "order": 0,
            "tabs": [{"id": format!("{id}:t1"), "label": "", "panes": panes}]
        }))
        .unwrap()
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    /// A repository with one commit on `main`.
    fn repo(dir: &Path) -> PathBuf {
        let repo = dir.join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
        repo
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
        // Gone for good: the count stops there, so the watch state stops changing.
        for _ in 0..10 {
            assert!(step(&mut t, Seen::Gone, true, 0));
        }
        assert_eq!(t.missing, GONE_CHECKS);
        // Back on the board: the count starts over.
        let mut t = Track::default();
        step(&mut t, Seen::Gone, true, 0);
        step(&mut t, Seen::Working, true, 0);
        assert_eq!(t.missing, 0);
        assert!(!step(&mut t, Seen::Gone, true, 0));
    }

    #[test]
    fn a_variant_gone_for_hours_changes_nothing_to_save() {
        let mut it = item("default", best("bo1", &["opus", "gpt"], BestOfStatus::Waiting, 0));
        let gpt_works = vec![agent("ag-gpt", HerdrState::Working, Column::Running, 0)];
        let mut pulled = 0;
        for _ in 0..GONE_CHECKS {
            pulled += 15_000;
            check(&mut it, &[], &gpt_works, pulled, pulled);
        }
        let saved = (it.tracks.clone(), it.best.done);
        for _ in 0..100 {
            pulled += 15_000;
            assert!(!check(&mut it, &[], &gpt_works, pulled, pulled));
        }
        assert_eq!((it.tracks.clone(), it.best.done), saved, "what check_session compares before it saves");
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
        parked.parked = Some(Parked { at: 0, session_file: "/s.jsonl".into(), worktree: None, moved: None, ended: None });
        assert_eq!(seen(&parked), Seen::Finished);
    }

    #[test]
    fn an_agent_whose_omp_ended_mid_turn_is_not_done_before_its_restart_shows() {
        // herdr or omp crashed while it worked or replied: it comes back where it stopped.
        assert_eq!(seen(&ended("a", EndedTurn::Working)), Seen::Blocked);
        assert_eq!(seen(&ended("a", EndedTurn::Replying)), Seen::Blocked);
        // Ended while idle: done like any idle card that worked.
        assert_eq!(seen(&ended("a", EndedTurn::Idle)), Seen::Idle { worked: true });
        // Dismissed (or marked done): an ordinary parked card.
        let mut dismissed = ended("a", EndedTurn::Working);
        dismissed.parked.as_mut().unwrap().ended = None;
        assert_eq!(seen(&dismissed), Seen::Finished);

        // Both variants were working when herdr crashed; their ended cards show before their tickets.
        let mut it = item("default", best("bo1", &["opus", "gpt"], BestOfStatus::Waiting, 0));
        let working = vec![agent("ag-opus", HerdrState::Working, Column::Running, 1), agent("ag-gpt", HerdrState::Working, Column::Running, 1)];
        assert!(!check(&mut it, &[], &working, 10, 10));
        let crashed = vec![ended("ag-opus", EndedTurn::Working), ended("ag-gpt", EndedTurn::Replying)];
        for pulled in [20, 30, 40] {
            assert!(!check(&mut it, &[], &crashed, pulled, pulled));
            assert_eq!(it.best.done, 0);
        }
    }

    #[test]
    fn the_judge_waits_for_two_fresh_looks_with_every_variant_done() {
        let mut it = item("default", best("bo1", &["opus", "gpt"], BestOfStatus::Waiting, 0));
        let idle = vec![agent("ag-opus", HerdrState::Idle, Column::Review, 1), agent("ag-gpt", HerdrState::Idle, Column::Review, 1)];
        assert!(!check(&mut it, &[], &idle, 10, 10), "one look");
        assert_eq!(it.best.done, 2);
        assert!(!check(&mut it, &[], &idle, 10, 15), "the same pull again is no second look");
        assert!(check(&mut it, &[], &idle, 20, 20));
        // A look in between that finds one working again starts the count over.
        let mut it = item("default", best("bo2", &["opus", "gpt"], BestOfStatus::Waiting, 0));
        assert!(!check(&mut it, &[], &idle, 10, 10));
        let resumed = vec![agent("ag-opus", HerdrState::Working, Column::Running, 1), idle[1].clone()];
        assert!(!check(&mut it, &[], &resumed, 20, 20));
        assert!(!check(&mut it, &[], &idle, 30, 30));
        assert!(check(&mut it, &[], &idle, 40, 40));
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
        // gpt's agent closed: done on the second fresh pull without it, ready on the next one.
        let only_opus = vec![agent("ag-opus", HerdrState::Idle, Column::Review, 1)];
        assert!(!check(&mut it, &ws, &only_opus, 30, 300));
        assert!(!check(&mut it, &ws, &only_opus, 30, 305), "no new pull");
        assert!(!check(&mut it, &ws, &only_opus, 40, 400));
        assert_eq!(it.best.done, 2);
        assert!(check(&mut it, &ws, &only_opus, 50, 500));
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

    #[test]
    fn the_judge_is_checked_at_registration_as_a_launch_is() {
        let judged = |judge: serde_json::Value| validate(&BestOfParams { judge: serde_json::from_value(judge).unwrap(), ..params(&["opus", "gpt"]) });
        for model in ["anthropic/claude-opus-5", "@slow"] {
            assert!(judged(serde_json::json!({"kind": "omp", "plan": false, "model": model, "thinking": "high"})).is_ok(), "{model}");
        }
        let e = judged(serde_json::json!({"kind": "omp", "plan": false, "model": "gpt"})).unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("invalid_params", "judge: model must be `provider/id`, got `gpt`"));
        let e = judged(serde_json::json!({"kind": "omp", "plan": false, "model": "@1x"})).unwrap_err();
        assert_eq!(e.message, "judge: model must be `provider/id` or `@<role>`, got `@1x`");
        let e = judged(serde_json::json!({"kind": "omp", "plan": false, "roleModels": {"smol": "mini"}})).unwrap_err();
        assert!(e.message.starts_with("judge: model role `smol`"), "{}", e.message);
        let e = judged(serde_json::json!({"kind": "omp", "plan": false, "fallbackChains": {"default": ["nope"]}})).unwrap_err();
        assert!(e.message.starts_with("judge: fallback chain `default`"), "{}", e.message);
        let e = judged(serde_json::json!({"kind": "omp", "plan": false, "autoAnswer": {"enabled": true, "afterSecs": 1, "onlyWhenNoApp": false}})).unwrap_err();
        assert!(e.message.starts_with("judge: autoAnswer.afterSecs"), "{}", e.message);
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
        let p = judge_prompt(&b, Some("0123abcd"), "fanout/login/best");
        assert!(p.contains("Add a login page"));
        for v in &b.variants {
            assert!(p.contains(&v.key) && p.contains(&v.branch) && p.contains(&v.path), "{}", v.key);
        }
        assert!(p.contains("`anthropic/claude-opus-5`") && p.contains("the host's default model"));
        assert!(p.contains("`origin/main` at commit `0123abcd`") && p.contains("`fanout/login/best`, made from that same commit `0123abcd`"));
        assert!(p.contains("must stay exactly as they are"));
        let b = BestOf { base: None, ..b };
        let unpinned = judge_prompt(&b, None, "x");
        assert!(unpinned.contains("the repository's default base") && unpinned.contains("as it is now (it may have moved"));
    }

    #[test]
    fn judge_names_fit_herdr() {
        assert_eq!(judge_seed("login"), "login-best");
        let long = judge_seed(&"a".repeat(60));
        assert_eq!(long.len(), NAME_SEED);
        let name = crate::ops::agent::derive_handle(&long, std::slice::from_ref(&long));
        assert!(name.len() <= 32 && name.ends_with("-best-2"), "{name}");
        // Cut at a word boundary, as the app's preview shows it.
        assert_eq!(judge_seed("add-dark-mode-to-setting"), "add-dark-mode-to-best");
        assert_eq!(judge_seed("Fix-Login-Flow-For-Users-Now"), "fix-login-flow-for-best");
        assert_eq!(judge_seed("v1.2_fix.."), "v1-2_fix-best");
        // A slug that starts with a digit keeps all of `-best` (herdr names start with a letter).
        let digit = judge_seed("2fa-login-for-the-admin-panel");
        assert_eq!(digit, "a-2fa-login-for-the-best");
        for seed in [long, digit, judge_seed("x"), judge_seed(&format!("9{}", "-ab".repeat(20)))] {
            assert!(seed.len() <= NAME_SEED && seed.ends_with("-best"), "{seed}");
            assert_eq!(crate::ops::agent::derive_handle(&seed, &[]), seed, "herdr takes it as it is");
        }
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
        data.items[0].base_commit = Some("0123abcd".into());
        data.items[0].start = JudgeStart { failures: 1, pane: Some("w9:p1".into()), running: false };
        data.save(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(StoreData::load(&path), (data, false), "loading changes nothing to save");
    }

    #[test]
    fn a_judge_start_cut_off_by_a_stop_fails_at_load_and_one_due_for_a_retry_waits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bestof.json");
        let kept = dir.path().join("login-best");
        std::fs::create_dir(&kept).unwrap();
        let with_worktree = |id: &str, running: bool| {
            let mut it = item("default", best(id, &["a", "b"], BestOfStatus::Waiting, 0));
            (it.best.branch, it.best.path) = (Some("fanout/login/best".into()), Some(kept.display().to_string()));
            it.start = JudgeStart { failures: 1, pane: Some("w9:p1".into()), running };
            it
        };
        // Written before tries were recorded: a worktree without its pane.
        let mut legacy = with_worktree("legacy", false);
        legacy.start = JudgeStart::default();
        StoreData { items: vec![with_worktree("cut", true), with_worktree("due", false), legacy] }.save(&path).unwrap();
        let (back, changed) = StoreData::load(&path);
        assert!(changed, "saved at once");
        for cut in [&back.items[0], &back.items[2]] {
            assert_eq!((cut.best.status, cut.start.running), (BestOfStatus::Failed, false), "{}", cut.best.id);
            let error = cut.best.error.as_deref().unwrap();
            assert!(error.starts_with("tf-hostd stopped while starting the judge") && error.contains(&kept.display().to_string()), "{error}");
        }
        assert_eq!(back.items[1], with_worktree("due", false), "waits for its next try");
    }

    #[test]
    fn a_store_that_cannot_be_read_is_set_aside_and_never_written_over() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bestof.json");
        // None yet: empty, nothing to save, no file made.
        assert_eq!(StoreData::load(&path), (StoreData::default(), false));
        assert!(!path.exists());
        // Unparsable: moved aside.
        std::fs::write(&path, b"{nope").unwrap();
        assert_eq!(StoreData::load(&path), (StoreData::default(), false));
        assert!(!path.exists());
        let aside = |dir: &Path| {
            std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with("bestof.json.bad-")).count()
        };
        assert_eq!(aside(dir.path()), 1);
        // A read error other than a missing file (here: a folder in its place) goes the same way,
        // its contents kept.
        std::thread::sleep(Duration::from_millis(2));
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("keep"), b"x").unwrap();
        assert_eq!(StoreData::load(&path), (StoreData::default(), false));
        assert!(!path.exists());
        assert_eq!(aside(dir.path()), 2);
        let moved = std::fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok()).find(|e| e.path().is_dir()).unwrap();
        assert_eq!(std::fs::read(moved.path().join("keep")).unwrap(), b"x");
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
        assert_eq!(StoreData::load(&s.file).0.items[0].best.status, BestOfStatus::Cancelled);
    }

    #[tokio::test]
    async fn registering_the_same_fan_out_again_answers_the_recorded_one() {
        let dir = tempfile::tempdir().unwrap();
        let repo = repo(dir.path());
        let s = service(dir.path());
        let p = BestOfParams { cwd: repo.display().to_string(), base: None, ..params(&["opus", "gpt"]) };
        let first = s.add("default", p.clone()).await.unwrap();
        // A retry, its variants in another order.
        let mut again = p.clone();
        again.variants.reverse();
        assert_eq!(s.add("default", again).await.unwrap().id, first.id);
        assert_eq!(s.data.lock().unwrap().items.len(), 1);
        // Another session, another set of variants, another slug: new ones.
        assert_ne!(s.add("lab", p.clone()).await.unwrap().id, first.id);
        let other = BestOfParams { variants: params(&["kimi", "luna"]).variants, ..p.clone() };
        assert_ne!(s.add("default", other).await.unwrap().id, first.id);
        let renamed = BestOfParams { slug: "signup".into(), ..p.clone() };
        assert_ne!(s.add("default", renamed).await.unwrap().id, first.id);
        // Its judge started: still the same fan-out run.
        s.data.lock().unwrap().find_mut("default", &first.id).unwrap().best.status = BestOfStatus::Started;
        assert_eq!(s.add("default", p.clone()).await.unwrap().id, first.id);
        // The fan-out made again (its branches deleted, the same names): other agents, a new best-of.
        let mut rerun = p.clone();
        for v in &mut rerun.variants {
            v.agent_id = Some(format!("{}-again", v.agent_id.as_deref().unwrap()));
        }
        let anew = s.add("default", rerun.clone()).await.unwrap();
        assert_ne!(anew.id, first.id);
        assert_eq!(anew.status, BestOfStatus::Waiting);
        assert_eq!(s.add("default", rerun).await.unwrap().id, anew.id);
        // Once it failed, the same fan-out run may be registered anew.
        s.data.lock().unwrap().find_mut("default", &first.id).unwrap().best.status = BestOfStatus::Failed;
        let renewed = s.add("default", p).await.unwrap();
        assert!(renewed.id != first.id && renewed.id != anew.id);
    }

    #[tokio::test]
    async fn variants_registered_later_join_a_waiting_best_of() {
        let dir = tempfile::tempdir().unwrap();
        let repo = repo(dir.path());
        let s = service(dir.path());
        let two = BestOfParams { cwd: repo.display().to_string(), base: None, ..params(&["opus", "gpt"]) };
        let three = BestOfParams { variants: params(&["opus", "gpt", "kimi"]).variants, ..two.clone() };
        let first = s.add("default", two.clone()).await.unwrap();
        {
            let mut data = s.data.lock().unwrap();
            let it = data.find_mut("default", &first.id).unwrap();
            it.tracks[0].seen_working = true;
            it.ready = 1;
        }
        // The app compared the two running, then a retried variant runs too: it joins.
        let joined = s.add("default", three.clone()).await.unwrap();
        assert_eq!(joined.id, first.id);
        assert_eq!(joined.variants.iter().map(|v| v.key.as_str()).collect::<Vec<_>>(), ["opus", "gpt", "kimi"]);
        {
            let data = s.data.lock().unwrap();
            let it = &data.items[0];
            assert_eq!((it.tracks.len(), it.tracks[0].seen_working, it.ready), (3, true, 0), "watch state kept, the looks start over");
        }
        assert_eq!(StoreData::load(&s.file).0.items[0].best.variants.len(), 3, "saved");
        // Registered again with the two only: answered with all three.
        assert_eq!(s.add("default", two.clone()).await.unwrap().variants.len(), 3);
        // A fourth while its judge is starting: busy (retryable).
        let four = BestOfParams { variants: params(&["opus", "gpt", "kimi", "luna"]).variants, ..two.clone() };
        s.starting.lock().unwrap().insert(first.id.clone());
        let e = s.add("default", four.clone()).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), ("busy", true));
        // Its judge started: answered as it is, without the one that came too late.
        s.starting.lock().unwrap().clear();
        s.data.lock().unwrap().find_mut("default", &first.id).unwrap().best.status = BestOfStatus::Started;
        let late = s.add("default", four).await.unwrap();
        assert_eq!((late.id.as_str(), late.status, late.variants.len()), (first.id.as_str(), BestOfStatus::Started, 3));
    }

    #[tokio::test]
    async fn the_base_is_pinned_to_the_commit_the_variants_forked_from() {
        let dir = tempfile::tempdir().unwrap();
        let repo = repo(dir.path());
        let forked = git(&repo, &["rev-parse", "HEAD"]);
        let s = service(dir.path());
        let p = BestOfParams { cwd: repo.display().to_string(), base: Some(" main ".into()), ..params(&["opus", "gpt"]) };
        let b = s.add("default", p.clone()).await.unwrap();
        assert_eq!(b.base.as_deref(), Some("main"));
        // main moves on while the variants work: the judge still forks from where they did.
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "upstream"]);
        let it = s.data.lock().unwrap().items[0].clone();
        assert_eq!(it.base_commit.as_deref(), Some(forked.as_str()));
        let wt = worktree_params(&it, 1);
        assert_eq!((wt.branch.as_str(), wt.base.as_deref(), wt.label.as_deref()), ("fanout/login/best", Some(forked.as_str()), Some("login-best")));
        assert_eq!(worktree_params(&it, 3).branch, "fanout/login/best-3");
        assert!(judge_prompt(&it.best, it.base_commit.as_deref(), &wt.branch).contains(&format!("`main` at commit `{forked}`")));
        // No base: the default base's commit (here the local main, now one commit further).
        let other = BestOfParams { slug: "signup".into(), base: None, ..p.clone() };
        let b2 = s.add("default", other).await.unwrap();
        let head = git(&repo, &["rev-parse", "HEAD"]);
        assert_eq!(s.data.lock().unwrap().items.iter().find(|i| i.best.id == b2.id).unwrap().base_commit.as_deref(), Some(head.as_str()));
        // A base that names no commit is refused at once.
        let e = s.add("default", BestOfParams { slug: "nope".into(), base: Some("origin/gone".into()), ..p }).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("invalid_params", "base ref `origin/gone` does not exist"));
    }

    #[test]
    fn a_judge_start_that_can_pass_is_tried_again_then_fails_for_good() {
        let dir = tempfile::tempdir().unwrap();
        let kept = dir.path().join("login-best");
        std::fs::create_dir(&kept).unwrap();
        let mut it = item("default", best("bo1", &["a", "b"], BestOfStatus::Waiting, 0));
        (it.best.branch, it.best.path) = (Some("fanout/login/best".into()), Some(kept.display().to_string()));
        let slow = || Err(ApiError::new("busy", "the new pane's shell never became ready (waited 45 s)").with_hint("Slow shell startup files").retryable());
        for n in 1..JUDGE_ATTEMPTS {
            (it.start.running, it.ready) = (true, READY_CHECKS);
            assert_eq!(settle(&mut it, slow(), 100), None, "try {n} waits for the next");
            assert_eq!((it.best.status, it.start.failures, it.start.running, it.ready, it.best.ended_at), (BestOfStatus::Waiting, n, false, 0, None));
        }
        let failed = settle(&mut it, slow(), 200).expect("ended");
        assert_eq!((failed.status, failed.ended_at), (BestOfStatus::Failed, Some(200)));
        let error = failed.error.unwrap();
        assert!(error.contains("(Slow shell startup files)") && error.contains(&format!("(tried {JUDGE_ATTEMPTS} times)")), "{error}");
        assert!(error.ends_with(&format!("the worktree {} (branch fanout/login/best) was kept: start an agent there or remove it", kept.display())), "{error}");

        // One that cannot pass fails at once; a worktree that is gone is not called kept.
        let mut it = item("default", best("bo2", &["a", "b"], BestOfStatus::Waiting, 0));
        (it.best.branch, it.best.path) = (Some("fanout/login/best".into()), Some("/definitely/gone".into()));
        let failed = settle(&mut it, Err(ApiError::new("invalid_params", "base ref `x` does not exist")), 300).unwrap();
        assert_eq!((failed.status, failed.error.as_deref()), (BestOfStatus::Failed, Some("base ref `x` does not exist")));

        // Started after a retry.
        let mut it = item("default", best("bo3", &["a", "b"], BestOfStatus::Waiting, 0));
        it.start.failures = 2;
        let started = settle(&mut it, Ok(Started { agent_id: Some("ag-judge".into()), pane_id: "w9:p2".into(), workspace_id: "w9".into() }), 400).unwrap();
        assert_eq!((started.status, started.agent_id.as_deref(), started.workspace_id.as_deref(), started.ended_at), (BestOfStatus::Started, Some("ag-judge"), Some("w9"), Some(400)));
    }

    #[test]
    fn a_judge_tried_again_starts_where_its_worktree_is() {
        let dir = tempfile::tempdir().unwrap();
        let (wt, other) = (dir.path().join("login-best"), dir.path().join("other"));
        std::fs::create_dir_all(wt.join("src")).unwrap();
        std::fs::create_dir(&other).unwrap();
        let folder = Place::Folder(wt.display().to_string());
        let mut it = item("default", best("bo1", &["a", "b"], BestOfStatus::Waiting, 0));
        (it.best.path, it.best.workspace_id, it.start.pane) = (Some(wt.display().to_string()), Some("w9".into()), Some("w9:p1".into()));
        // herdr shows its workspace at its checkout and its pane an idle shell there: there again.
        assert_eq!(retry_place(&[workspace("w9", &wt, &[("w9:p1", &wt, None)])], &[], &it).unwrap(), Place::Pane("w9:p1".into()));
        // The same folders through a symlink.
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&wt, &link).unwrap();
            assert_eq!(retry_place(&[workspace("w9", &link, &[("w9:p1", &link, None)])], &[], &it).unwrap(), Place::Pane("w9:p1".into()));
        }
        // An agent runs in it already: no second agent in the worktree, the best-of ends.
        let mut stray = agent("ag-x", HerdrState::Idle, Column::Review, 0);
        stray.name = "login-best".into();
        let e = retry_place(&[workspace("w9", &wt, &[("w9:p1", &wt, Some("ag-x"))])], &[stray], &it).unwrap_err();
        assert!(!e.retryable && e.message.starts_with(&format!("login-best already runs in the judge's worktree {}", wt.display())), "{e:?}");
        // Its shell went elsewhere, or the pane went (herdr restarted with its workspace): a new tab of the workspace.
        assert_eq!(retry_place(&[workspace("w9", &wt, &[("w9:p1", &other, None)])], &[], &it).unwrap(), Place::Tab("w9".into()));
        assert_eq!(retry_place(&[workspace("w9", &wt, &[("w9:p7", &wt, None)])], &[], &it).unwrap(), Place::Tab("w9".into()));
        // The workspace gone: a new workspace at its folder.
        assert_eq!(retry_place(&[workspace("w1", &other, &[("w1:p1", &other, None)])], &[], &it).unwrap(), folder);
        // herdr gave its ids to another checkout (after a restart or a close): never started there, and an agent in
        // that checkout's pane is no reason to stop; a new workspace at the judge's folder.
        let mut elsewhere = agent("ag-z", HerdrState::Idle, Column::Review, 1);
        elsewhere.cwd = Some(other.display().to_string());
        for agent_there in [None, Some("ag-z")] {
            let reused = [workspace("w9", &other, &[("w9:p1", &other, agent_there)])];
            assert_eq!(retry_place(&reused, std::slice::from_ref(&elsewhere), &it).unwrap(), folder, "{agent_there:?}");
        }
        // Even with the pane's shell in the judge's folder: its workspace is another checkout's.
        assert_eq!(retry_place(&[workspace("w9", &other, &[("w9:p1", &wt, None)])], &[], &it).unwrap(), folder);
        // …unless an agent runs in its folder by now; a parked card there does not count.
        let mut inside = agent("ag-y", HerdrState::Working, Column::Running, 1);
        (inside.name, inside.cwd) = ("someone".into(), Some(wt.join("src").display().to_string()));
        let gone = [workspace("w1", &other, &[("w1:p1", &other, None)])];
        let e = retry_place(&gone, std::slice::from_ref(&inside), &it).unwrap_err();
        assert!(e.message.starts_with(&format!("someone already runs in the judge's worktree {}", wt.display())), "{e:?}");
        inside.parked = Some(Parked { at: 1, session_file: "/s.jsonl".into(), worktree: None, moved: None, ended: None });
        assert_eq!(retry_place(&gone, &[inside], &it).unwrap(), folder);
        // A worktree name that is taken in any way moves on to the next one.
        for code in ["branch_exists", "branch_in_use", "path_exists"] {
            assert!(name_in_use(&ApiError::new(code, "taken")), "{code}");
        }
        assert!(!name_in_use(&ApiError::new("untrusted_repo", "no")));
    }
}
