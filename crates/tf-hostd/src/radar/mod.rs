//! Collision radar (architecture §3.44, hosts ≥ 0.10.0): several agents on one repository, often
//! on different hosts, rewriting the same files or lines with different designs, found out while
//! they still work rather than at merge time.
//!
//! - **The index.** Every worktree with a running, waiting or Review agent of a session someone is
//!   connected to is read ([`index::read`]): its changed files and their changed lines against the
//!   merge base with the default branch, bounded, the ignore list ([`ignore`]) applied. A worktree
//!   is read again once its agents' changes moved (an edit changes their diff stats, a turn ends,
//!   the branch changes), at most every [`THROTTLE`]; once the default branch's refs moved; and
//!   anyway every [`PERIOD_ACTIVE`] (running) or [`PERIOD_IDLE`].
//! - **Pairs on this host.** Worktrees of one repository (the same main checkout, or remotes that
//!   name one repository) whose files meet ([`overlap`]) are published in `HostInfo.radar.pairs`,
//!   the pairs the user ignored ([`store`]) left out. "Main moved under you": the default branch got
//!   commits since a worktree forked that change files it changes too (`HostInfo.radar.upstream`).
//! - **Across hosts.** `radar.get` answers the index; the app reads it from the hosts that share a
//!   remote (`HostInfo.radar.remotes`) whenever `HostInfo.radar.rev` moves, and matches by the same
//!   rules (`src/features/radar`).

mod ignore;
mod index;
mod overlap;
mod store;

use std::collections::{BTreeMap, HashMap};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;
use tf_proto::{
    Agent, ApiError, Column, Empty, HostMethod, Millis, RadarIndex, RadarInfo, RadarPair, RadarRef,
    RadarSide, RadarUpstream, RadarWorktree,
};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::daemon::Daemon;
use crate::ops::git::RepoTop;
use crate::ops::{Ctx, to_value};
use crate::reviews::{self, Reviewed};
use crate::util::now_ms;

/// How often the sessions' boards are looked at.
const TICK: Duration = Duration::from_secs(2);
/// A worktree whose agents' changes moved is read again at most this often.
const THROTTLE: Duration = Duration::from_secs(10);
/// A worktree is read again anyway after this: with a running or waiting agent, else.
const PERIOD_ACTIVE: Duration = Duration::from_secs(120);
const PERIOD_IDLE: Duration = Duration::from_secs(600);
/// How often a repository's default branch is looked at for new commits.
const TIPS_EVERY: Duration = Duration::from_secs(60);
/// How long what git said of a folder (its worktree) holds.
const TOP_TTL: Duration = Duration::from_secs(60);
/// How long a repository's default branch and remote hold.
const REPO_TTL: Duration = Duration::from_secs(300);
/// A worktree no agent of a connected session was in for this long is forgotten.
const FORGET_AFTER: Duration = Duration::from_secs(600);
/// A read that failed is tried again after this, doubling up to [`RETRY_MAX`].
const RETRY: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(300);
/// How often ignored pairs past their time or of worktrees that are gone are forgotten.
const PRUNE_EVERY: Duration = Duration::from_secs(3600);
/// Files listed per "main moved under you".
const UPSTREAM_FILES: usize = 20;

static GLOBAL: OnceLock<Arc<Radar>> = OnceLock::new();

/// The daemon's radar: one worker for every session, one read per worktree.
pub struct Radar {
    daemon: Weak<Daemon>,
    store: Mutex<store::Store>,
    work: tokio::sync::Mutex<Work>,
    /// Per herdr session: what `radar.get` answers, and what was published.
    views: Mutex<HashMap<String, View>>,
    kick: tokio::sync::Notify,
    /// Moves when the ignore list or the ignored pairs change: every session publishes again.
    settings: AtomicU64,
    /// The next `rev`: starts at the daemon's start time, so a new daemon never repeats one.
    next_rev: AtomicU64,
}

#[derive(Default)]
struct Work {
    /// Folder → its worktree, and when git said so.
    tops: HashMap<String, (Option<RepoTop>, Instant)>,
    /// Main checkout → its default branch and remote.
    repos: HashMap<PathBuf, RepoEntry>,
    /// Worktree top → what was read of it.
    trees: HashMap<PathBuf, Tree>,
    pruned_at: Option<Instant>,
}

struct RepoEntry {
    repo: Arc<index::Repo>,
    at: Instant,
    /// When the default branch's refs were last looked at, and what they were.
    tips_at: Instant,
}

struct Tree {
    root: PathBuf,
    read: Option<Arc<index::Read>>,
    /// Moves whenever the read's content changes.
    generation: u64,
    read_at: Option<Instant>,
    read_ms: Millis,
    /// The agents' changes when it was read ([`signature`]).
    sig: u64,
    /// Read at the next look (the ignore list changed, the default branch moved).
    due: bool,
    failures: u32,
    seen: Instant,
}

impl Tree {
    fn new(root: PathBuf, now: Instant) -> Tree {
        Tree {
            root,
            read: None,
            generation: 0,
            read_at: None,
            read_ms: 0,
            sig: 0,
            due: true,
            failures: 0,
            seen: now,
        }
    }

    /// Never read; else never twice within [`THROTTLE`]: once its agents' changes moved (`sig`),
    /// it was marked due, or its period is over. A failed read waits longer each time.
    fn is_due(&self, sig: u64, running: bool, now: Instant) -> bool {
        let Some(at) = self.read_at else { return true };
        let since = now.saturating_duration_since(at);
        if self.failures > 0 {
            return since
                >= RETRY
                    .saturating_mul(1 << self.failures.min(4))
                    .min(RETRY_MAX);
        }
        if since < THROTTLE {
            return false;
        }
        self.due || self.sig != sig || since >= if running { PERIOD_ACTIVE } else { PERIOD_IDLE }
    }
}

#[derive(Default)]
struct View {
    /// What the last publication was made of ([`Radar::publish`]).
    digest: Option<u64>,
    rev: u64,
    worktrees: Vec<RadarWorktree>,
}

/// Starts the radar's worker (once per daemon).
pub fn start(daemon: &Arc<Daemon>) {
    let radar = Arc::new(Radar {
        daemon: Arc::downgrade(daemon),
        store: Mutex::new(store::Store::load(daemon.paths.home.join("radar.json"))),
        work: tokio::sync::Mutex::new(Work::default()),
        views: Mutex::new(HashMap::new()),
        kick: tokio::sync::Notify::new(),
        settings: AtomicU64::new(0),
        next_rev: AtomicU64::new(now_ms().max(1) as u64),
    });
    if GLOBAL.set(radar.clone()).is_err() {
        warn!("collision radar already started");
        return;
    }
    tokio::spawn(radar.run(daemon.shutdown.child_token()));
}

/// `radar.*` for one herdr session.
pub async fn handle(ctx: &Ctx, req: HostMethod) -> Result<Value, ApiError> {
    let Some(radar) = GLOBAL.get().cloned() else {
        return Err(ApiError::new("unavailable", "the collision radar is not running").retryable());
    };
    match req {
        HostMethod::RadarGet(_) => {
            let views = radar.views.lock().unwrap_or_else(|p| p.into_inner());
            let view = views.get(&ctx.herdr_session);
            to_value(RadarIndex {
                rev: view.map_or(0, |v| v.rev),
                worktrees: view.map(|v| v.worktrees.clone()).unwrap_or_default(),
            })
        }
        HostMethod::RadarIgnore(p) => {
            let changed = radar
                .lock_store()
                .ignore_pair(p.a, p.b, p.kind, p.ignore, now_ms())?;
            if changed {
                radar.settings_changed(false).await;
            }
            to_value(Empty::default())
        }
        HostMethod::RadarSettings(p) => {
            let (list, pairs) = {
                let mut s = radar.lock_store();
                let list = if p.default_ignore {
                    s.set_patterns(None)?
                } else if let Some(list) = p.ignore {
                    s.set_patterns(Some(list))?
                } else {
                    false
                };
                (list, p.clear_ignored && s.clear_pairs()?)
            };
            if list || pairs {
                radar.settings_changed(list).await;
            }
            to_value(Empty::default())
        }
        other => Err(ApiError::new(
            "unknown_method",
            format!("{} is not a radar method", other.name()),
        )),
    }
}

impl Radar {
    fn lock_store(&self) -> std::sync::MutexGuard<'_, store::Store> {
        self.store.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The ignore list or the ignored pairs changed: every session publishes again, after reading
    /// every worktree again when the list changed.
    async fn settings_changed(&self, reread: bool) {
        self.settings.fetch_add(1, Ordering::Relaxed);
        if reread {
            for t in self.work.lock().await.trees.values_mut() {
                t.due = true;
            }
        }
        self.kick.notify_one();
    }

    async fn run(self: Arc<Self>, cancel: CancellationToken) {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tick.tick() => {}
                _ = self.kick.notified() => {}
            }
            let Some(daemon) = self.daemon.upgrade() else {
                return;
            };
            for ctx in daemon.all_ctxs().await {
                // Nobody looks: nothing is read (the next connection finds what is due).
                if ctx.state.has_clients() {
                    self.look(&ctx).await;
                }
            }
            self.forget().await;
        }
    }

    /// Reads what is due of one session's worktrees and publishes its radar.
    async fn look(&self, ctx: &Ctx) {
        let state = ctx.state.snapshot();
        let host = state.info.hostname.clone();
        let now = Instant::now();
        let mut work = self.work.lock().await;
        if work
            .pruned_at
            .is_none_or(|at| now.duration_since(at) >= PRUNE_EVERY)
        {
            work.pruned_at = Some(now);
            if self.lock_store().prune(&host, now_ms()) {
                self.settings.fetch_add(1, Ordering::Relaxed);
            }
        }

        // The worktrees the session's agents work in.
        let mut agents: BTreeMap<PathBuf, (PathBuf, Vec<&Agent>)> = BTreeMap::new();
        let reviewed = reviews::reviewed_by(&ctx.paths.home, &ctx.herdr_session, &state.agents);
        for a in state.agents.iter().filter(|a| active(a, &reviewed)) {
            let Some(cwd) = a.cwd.as_deref() else {
                continue;
            };
            if let Some(t) = work.top(cwd, now).await {
                agents
                    .entry(t.top)
                    .or_insert_with(|| (t.root, Vec::new()))
                    .1
                    .push(a);
            }
        }
        for (_, list) in agents.values_mut() {
            list.sort_by_key(|a| {
                (
                    !matches!(a.column, Column::Running | Column::Needs),
                    std::cmp::Reverse(a.state_since),
                )
            });
        }

        // Read what is due.
        let ignore = self.lock_store().ignore().clone();
        for (top, (root, list)) in &agents {
            let repo = work.repo(root, top, now).await;
            work.check_tips(root, top, &repo, now).await;
            let tree = work
                .trees
                .entry(top.clone())
                .or_insert_with(|| Tree::new(root.clone(), now));
            tree.seen = now;
            let sig = signature(list);
            let running = list
                .iter()
                .any(|a| matches!(a.column, Column::Running | Column::Needs));
            if !tree.is_due(sig, running, now) {
                continue;
            }
            let result = index::read(top, &repo, &ignore).await;
            tree.read_at = Some(Instant::now());
            tree.sig = sig;
            tree.due = false;
            match result {
                Ok(read) => {
                    tree.failures = 0;
                    if tree.read.as_deref() != Some(&read) {
                        tree.generation += 1;
                        tree.read = Some(Arc::new(read));
                    }
                    tree.read_ms = now_ms();
                }
                Err(e) => {
                    tree.failures = tree.failures.saturating_add(1);
                    debug!(session = %ctx.herdr_session, top = %top.display(), "radar: reading the worktree failed: {e}");
                }
            }
        }
        self.publish(ctx, &host, &work, &agents);
    }

    /// Publishes the session's radar when what it is made of changed.
    fn publish(
        &self,
        ctx: &Ctx,
        host: &str,
        work: &Work,
        agents: &BTreeMap<PathBuf, (PathBuf, Vec<&Agent>)>,
    ) {
        let read: Vec<(&PathBuf, &PathBuf, &[&Agent], &Tree, &index::Read)> = agents
            .iter()
            .filter_map(|(top, (root, list))| {
                let tree = work.trees.get(top)?;
                Some((top, root, list.as_slice(), tree, tree.read.as_deref()?))
            })
            .collect();
        let mut h = DefaultHasher::new();
        self.settings.load(Ordering::Relaxed).hash(&mut h);
        for (top, _, list, tree, _) in &read {
            top.hash(&mut h);
            tree.generation.hash(&mut h);
            list.iter().for_each(|a| a.id.hash(&mut h));
        }
        let digest = h.finish();
        let mut views = self.views.lock().unwrap_or_else(|p| p.into_inner());
        let view = views.entry(ctx.herdr_session.clone()).or_default();
        if view.digest == Some(digest) {
            return;
        }
        view.digest = Some(digest);
        view.rev = self.next_rev.fetch_add(1, Ordering::Relaxed);

        let ids = |list: &[&Agent]| list.iter().map(|a| a.id.clone()).collect::<Vec<_>>();
        let path = |top: &Path| top.display().to_string();
        let remote_of = |root: &PathBuf| work.repos.get(root).and_then(|r| r.repo.remote.clone());
        view.worktrees = read
            .iter()
            .map(|(top, root, list, tree, r)| RadarWorktree {
                path: path(top),
                agents: ids(list),
                remote: remote_of(root),
                base: r.base.clone(),
                files: r.files.clone(),
                more: r.more,
                at: tree.read_ms,
            })
            .collect();

        let now = now_ms();
        let store = self.lock_store();
        let mut pairs = Vec::new();
        for (i, (ta, ra, la, _, a)) in read.iter().enumerate() {
            for (tb, rb, lb, _, b) in &read[i + 1..] {
                let same_repo = ra == rb
                    || matches!((remote_of(ra), remote_of(rb)), (Some(x), Some(y)) if same_remote(&x, &y));
                if !same_repo {
                    continue;
                }
                let Some(o) = overlap::overlap(&a.files, &b.files) else {
                    continue;
                };
                let (ref_a, ref_b) = (
                    RadarRef {
                        host: host.to_string(),
                        path: path(ta),
                    },
                    RadarRef {
                        host: host.to_string(),
                        path: path(tb),
                    },
                );
                if store.is_ignored(&ref_a, &ref_b, o.kind, now) {
                    continue;
                }
                pairs.push(RadarPair {
                    a: RadarSide {
                        path: ref_a.path,
                        agents: ids(la),
                    },
                    b: RadarSide {
                        path: ref_b.path,
                        agents: ids(lb),
                    },
                    kind: o.kind,
                    files: o.files,
                    more: o.more,
                    bases_differ: a.base != b.base,
                });
            }
        }
        let upstream = read
            .iter()
            .filter_map(|(top, _, list, _, r)| {
                let up = r.upstream.as_ref()?;
                Some(RadarUpstream {
                    path: path(top),
                    agents: ids(list),
                    base: up.base.clone(),
                    commits: up.commits,
                    files: up.files.iter().take(UPSTREAM_FILES).cloned().collect(),
                    more: up.files.len().saturating_sub(UPSTREAM_FILES) as u32,
                })
            })
            .collect();
        let mut remotes: Vec<String> = view
            .worktrees
            .iter()
            .filter_map(|w| w.remote.clone())
            .collect();
        remotes.sort();
        remotes.dedup();
        let (ignore, ignore_default) = store.patterns();
        let info = RadarInfo {
            rev: view.rev,
            pairs,
            upstream,
            remotes,
            ignore,
            ignore_default,
            ignored: store.involving(host, now),
        };
        drop(store);
        drop(views);
        ctx.state.set_radar(Some(info));
    }

    /// Forgets worktrees no connected session's agent was in for a while, and old lookups.
    async fn forget(&self) {
        let now = Instant::now();
        let mut work = self.work.lock().await;
        work.trees
            .retain(|_, t| now.saturating_duration_since(t.seen) < FORGET_AFTER);
        work.tops
            .retain(|_, (_, at)| now.saturating_duration_since(*at) < TOP_TTL * 10);
        let roots: std::collections::HashSet<PathBuf> =
            work.trees.values().map(|t| t.root.clone()).collect();
        work.repos.retain(|root, e| {
            roots.contains(root) || now.saturating_duration_since(e.at) < REPO_TTL
        });
    }
}

impl Work {
    /// The worktree `cwd` is in (`None`: no repository, or git could not tell).
    async fn top(&mut self, cwd: &str, now: Instant) -> Option<RepoTop> {
        if let Some((top, at)) = self.tops.get(cwd)
            && now.saturating_duration_since(*at) < TOP_TTL
        {
            return top.clone();
        }
        let top = crate::ops::git::repo_top(Path::new(cwd))
            .await
            .ok()
            .flatten();
        self.tops.insert(cwd.to_string(), (top.clone(), now));
        top
    }

    /// The repository's default branch and remote, read in `top` (one of its worktrees).
    async fn repo(&mut self, root: &Path, top: &Path, now: Instant) -> Arc<index::Repo> {
        if let Some(e) = self.repos.get(root)
            && now.saturating_duration_since(e.at) < REPO_TTL
        {
            return e.repo.clone();
        }
        let repo = Arc::new(index::repo(top).await);
        let tips_at = self.repos.get(root).map_or(now, |e| e.tips_at);
        self.repos.insert(
            root.to_path_buf(),
            RepoEntry {
                repo: repo.clone(),
                at: now,
                tips_at,
            },
        );
        repo
    }

    /// Looks at the default branch's refs of the repository at `root` (in `top`, one of its
    /// worktrees) every [`TIPS_EVERY`], and marks every worktree of it read against other commits
    /// due: the branch moved under all of them at once.
    async fn check_tips(&mut self, root: &Path, top: &Path, repo: &index::Repo, now: Instant) {
        let Some(entry) = self.repos.get_mut(root) else {
            return;
        };
        if repo.refs.is_empty() || now.saturating_duration_since(entry.tips_at) < TIPS_EVERY {
            return;
        }
        entry.tips_at = now;
        let mut args = vec!["rev-parse".to_string()];
        args.extend(repo.refs.iter().map(|r| format!("{r}^{{commit}}")));
        let Ok(out) = crate::ops::git::git(top, &args, Duration::from_secs(10)).await else {
            return;
        };
        if !out.ok() {
            return;
        }
        let tips: Vec<String> = out.stdout_str().lines().map(str::to_string).collect();
        for t in self.trees.values_mut().filter(|t| t.root == root) {
            if t.read
                .as_ref()
                .is_some_and(|r| !r.tips.is_empty() && r.tips != tips)
            {
                t.due = true;
            }
        }
    }
}

/// An agent whose worktree the radar reads: running, waiting or in Review, not a chat. Not one of
/// `reviewed` either: what an agent that reviews a pull request for the user has in its worktree is
/// the author's work.
fn active(a: &Agent, reviewed: &[Reviewed]) -> bool {
    matches!(a.column, Column::Running | Column::Needs | Column::Review)
        && !a.archived
        && !a.chat
        && a.cwd.as_deref().is_some_and(|c| !c.is_empty())
        && !reviewed.iter().any(|r| r.agent_id == a.id)
}

/// What tells that a worktree's agents changed something: their diff stats, lanes, turns, branch.
fn signature(agents: &[&Agent]) -> u64 {
    let mut h = DefaultHasher::new();
    for a in agents {
        a.id.hash(&mut h);
        a.turns.hash(&mut h);
        a.branch.hash(&mut h);
        (a.column as u8).hash(&mut h);
        if let Some(d) = &a.diff {
            (d.added, d.removed, d.files).hash(&mut h);
        }
    }
    h.finish()
}

/// Two remote URLs name one repository: the forms git accepts for it compare equal (`git@host:o/r.git`,
/// `ssh://git@host:22/o/r`, `https://host/o/r`), as the app compares them (`canonicalRemote`).
fn same_remote(a: &str, b: &str) -> bool {
    let (a, b) = (canonical_remote(a), canonical_remote(b));
    !a.is_empty() && a == b
}

/// The app's `canonicalRemote` (`src/features/dispatch/auto.ts`), rule for rule: lowercased;
/// `scheme://` with its `user@` and `:port` dropped, else scp-like `[user@]host:path` as
/// `host/path`; trailing `/` and `.git` dropped, runs of `/` as one.
fn canonical_remote(url: &str) -> String {
    use regex::Regex;
    use std::sync::LazyLock;
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9+.-]*://").unwrap());
    static USER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^@/]*@").unwrap());
    static PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([^/:]+):\d+/").unwrap());
    static SCP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:[^@/]+@)?([^/:]+):(.*)$").unwrap());
    static TRAILING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/+$").unwrap());
    static SLASHES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/{2,}").unwrap());
    let mut u = url.trim().to_lowercase();
    if let Some(m) = SCHEME.find(&u) {
        let rest = USER.replace(&u[m.end()..], "").into_owned();
        u = PORT.replace(&rest, "$1/").into_owned();
    } else if let Some(c) = SCP.captures(&u).filter(|c| !c[2].starts_with('/')) {
        u = format!("{}/{}", &c[1], &c[2]);
    }
    let u = TRAILING.replace(&u, "");
    let u = u.strip_suffix(".git").unwrap_or(&u);
    let u = TRAILING.replace(u, "");
    SLASHES.replace_all(&u, "/").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The app's `canonicalRemote` cases (`src/features/dispatch/auto.test.ts`): one repository in
    /// every spelling, and different repositories apart.
    #[test]
    fn remotes_name_one_repository_as_the_app_compares_them() {
        for u in [
            "git@github.com:Org/App.git",
            "https://github.com/org/app",
            "ssh://git@github.com:22/org/app.git",
            "https://github.com/org/app/",
        ] {
            assert_eq!(canonical_remote(u), "github.com/org/app", "{u}");
        }
        assert!(same_remote(
            "git@github.com:o/r.git",
            "https://github.com/o/r"
        ));
        assert!(!same_remote(
            "git@github.com:o/r.git",
            "git@github.com:o/r2.git"
        ));
        assert!(!same_remote("", ""));
        assert_eq!(canonical_remote("/srv/git/app.git"), "/srv/git/app");
    }

    fn agent(id: &str, column: Column, cwd: &str) -> Agent {
        let mut a: Agent = serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "kind": "omp", "paneId": "p", "tabId": "t", "workspaceId": "w", "state": "working",
            "stateSince": 0, "column": "running", "archived": false, "turns": 0, "title": "", "live": { "streaming": false, "thinking": false }
        }))
        .unwrap();
        a.column = column;
        a.cwd = Some(cwd.into());
        a
    }

    /// Running, waiting and Review agents count; done, archived and chats don't.
    #[test]
    fn which_agents_count() {
        assert!(active(&agent("a", Column::Running, "/w"), &[]));
        assert!(active(&agent("a", Column::Needs, "/w"), &[]));
        assert!(active(&agent("a", Column::Review, "/w"), &[]));
        assert!(!active(&agent("a", Column::Done, "/w"), &[]));
        let mut archived = agent("a", Column::Review, "/w");
        archived.archived = true;
        assert!(!active(&archived, &[]));
        let mut chat = agent("a", Column::Running, "/w");
        chat.chat = true;
        assert!(!active(&chat, &[]));
    }

    /// The pull request an agent reviews for the user is no work of its own.
    #[test]
    fn an_agent_that_reviews_does_not_count() {
        let reviewed = [Reviewed {
            agent_id: "r".into(),
            repo: "acme/app".into(),
            number: 142,
        }];
        assert!(!active(&agent("r", Column::Running, "/w"), &reviewed));
        assert!(active(&agent("a", Column::Running, "/w"), &reviewed));
    }

    /// An edit moves the signature (its diff stat), so the worktree is read again after the
    /// throttle; without one it waits for its period.
    #[test]
    fn reads_follow_edits_throttled() {
        let now = Instant::now();
        let mut a = agent("a", Column::Running, "/w");
        let before = signature(&[&a]);
        a.diff = Some(tf_proto::DiffStat {
            added: 3,
            removed: 1,
            files: 1,
        });
        let after = signature(&[&a]);
        assert_ne!(before, after);
        let mut t = Tree::new("/r".into(), now);
        assert!(t.is_due(before, true, now), "never read");
        t.read_at = Some(now);
        t.due = false;
        t.sig = before;
        t.read = Some(Arc::new(index::Read {
            base: "b".into(),
            files: vec![],
            more: 0,
            upstream: None,
            tips: vec![],
        }));
        assert!(!t.is_due(before, true, now + THROTTLE), "nothing moved");
        assert!(!t.is_due(after, true, now + THROTTLE / 2), "throttled");
        assert!(t.is_due(after, true, now + THROTTLE));
        assert!(t.is_due(before, true, now + PERIOD_ACTIVE));
        assert!(
            !t.is_due(before, false, now + PERIOD_ACTIVE),
            "Review only: the longer period"
        );
        t.due = true;
        assert!(
            t.is_due(before, false, now + THROTTLE),
            "the default branch moved, the ignore list changed"
        );
        t.failures = 1;
        t.due = false;
        assert!(
            !t.is_due(after, true, now + THROTTLE),
            "a failed read waits"
        );
        assert!(t.is_due(after, true, now + RETRY * 2));
    }
}
