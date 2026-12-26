//! Starting a review: the pull request as it is now, a worktree at its head commit in a checkout of
//! its repository on this host, and an agent in it ([`start`]).
//!
//! Every step that leaves something behind is written down before it is taken (the branch and its
//! worktree, the agent's name before herdr is asked for it), so a start the daemon's end cut short
//! is found out about: its agent is adopted where it came up ([`cut_short`]), else what was made
//! goes again and the request waits for its next try. No request ever gets two agents.
//!
//! None of the user's branches move: the base and the pull request's own branch are fetched to
//! their remote-tracking refs, its head as objects.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tf_proto::model::{ActivityKind, Agent};
use tf_proto::{
    AgentSpec, ApiError, Forge, HerdrServerState, Millis, PullSet, ReviewWait, Started,
    WorktreeCreateParams, WorktreeCreated,
};
use tracing::{info, warn};

use super::closing::{delete_branch, path_of};
use super::github::{self, Pull};
use super::message::{self, Task};
use super::store::{AgentRef, Before, Key, Launch, Made, Record, Stage, Tree};
use super::{Service, fail, signed_in};
use crate::automations::github::{Api, Gh, Lookups, lookup_access, split, write_access};
use crate::automations::{name_in_use, name_taken, remote_in};
use crate::herdr_health;
use crate::ops::agent::{LaunchPane, derive_handle, start_agent};
use crate::ops::cleanup::remove::{precheck, registration};
use crate::ops::cleanup::scan::agents_in;
use crate::ops::moves::{commit_exists, refused, rev};
use crate::ops::pulls::diff::fetch_objects;
use crate::ops::worktree::{checkout, remove_checkout, same_path};
use crate::ops::{Ctx, git, pulls};
use crate::restart::launch::{ADOPT_WAIT, after_timeout};
use crate::util::now_ms;

const QUICK: Duration = Duration::from_secs(10);
const FETCH: Duration = Duration::from_secs(60);
/// Branch and agent names tried: `review/pr-142`, `review/pr-142-2`, ….
const NAMES: u32 = 9;
/// Tries at the branch's upstream (parallel worktrees contend for `.git/config.lock`).
const UPSTREAM_TRIES: u32 = 4;
/// How long a session's board may take to come up, and when a start that needs one that is not up
/// is tried again.
const BOARD_TRIES: u32 = 20;
const BOARD_WAIT: Duration = Duration::from_millis(500);
const BOARD_AGAIN_MS: Millis = 15_000;
/// An agent herdr was asked for shows on the board within this time, or it never came up.
const COMES_UP_MS: Millis = 60_000;

/// Where a review of a repository's pull requests runs.
pub(super) struct Place {
    pub ctx: Arc<Ctx>,
    /// The checkout, and its remote that is the repository.
    pub root: PathBuf,
    pub remote: String,
}

/// No checkout of a repository is open in a workspace.
pub(super) enum Nowhere {
    /// But a herdr session that may show one is not up, and comes up by itself.
    Yet,
    AtAll,
}

/// The board of `c`, which is not known now, will be without the user doing anything.
fn comes_up_again(c: &Ctx) -> bool {
    herdr_health::current(&c.herdr_session).is_none_or(|h| {
        h.state != HerdrServerState::Down || (h.config.auto_restart && !h.restart_held)
    })
}

/// The checkout of the GitHub repository `repo` that a workspace of one of the sessions shows: one
/// whose `origin` it is before a fork's, a main checkout's own workspace before a worktree's.
pub(super) async fn place(ctxs: &[Arc<Ctx>], repo: &str) -> Option<Place> {
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut found: Vec<((bool, bool), Place)> = Vec::new();
    for ctx in ctxs.iter().filter(|c| c.state.knows_agents()) {
        for w in ctx.state.snapshot().workspaces {
            let root = match w.repo {
                Some(r) => Some(PathBuf::from(r.root)),
                // The board has yet to read its folder.
                None => git::repo_top(Path::new(&w.cwd))
                    .await
                    .ok()
                    .flatten()
                    .map(|t| t.root),
            };
            let Some(root) = root.filter(|r| !seen.contains(r)) else {
                continue;
            };
            seen.push(root.clone());
            let Some(remote) = remote_in(&root, Forge::Github, repo).await else {
                continue;
            };
            let place = Place {
                ctx: ctx.clone(),
                root,
                remote,
            };
            found.push(((place.remote != "origin", w.worktree.is_some()), place));
        }
    }
    found
        .into_iter()
        .min_by_key(|(rank, _)| *rank)
        .map(|(_, p)| p)
}

/// What a start asks herdr for. A test's makes worktrees with plain git.
pub(super) trait Herdr {
    /// A new worktree and the root pane of its workspace.
    async fn checkout(
        &self,
        p: &WorktreeCreateParams,
    ) -> Result<(WorktreeCreated, String), ApiError>;
    async fn agent(&self, pane: String, spec: &AgentSpec) -> Result<Started, ApiError>;
    /// Takes back a worktree made for an agent that didn't start: its workspace goes with it. Never
    /// by force: the user sees it, and may have begun something there.
    async fn discard(&self, workspace: &str, path: &Path, root: &Path);
}

impl Herdr for Ctx {
    async fn checkout(
        &self,
        p: &WorktreeCreateParams,
    ) -> Result<(WorktreeCreated, String), ApiError> {
        checkout(self, p).await
    }

    async fn agent(&self, pane: String, spec: &AgentSpec) -> Result<Started, ApiError> {
        start_agent(self, LaunchPane::New(pane), spec, None).await
    }

    async fn discard(&self, workspace: &str, path: &Path, root: &Path) {
        if self
            .herdr
            .worktree_remove(workspace, false, false)
            .await
            .is_err()
            && let Err(e) = remove_checkout(path, Some(root), false, false).await
        {
            warn!(path = %path.display(), "review requests: a worktree made for nothing stays: {}", e.message);
        }
        self.state.refresh();
    }
}

/// Why a start ends without an agent.
enum Halt {
    /// Nothing is wrong: the request is gone or waits for something again.
    Over,
    /// Herdr was asked for the agent and nobody knows whether it came up: the board will tell.
    Unclear,
    Failed(ApiError),
}

impl From<ApiError> for Halt {
    fn from(e: ApiError) -> Self {
        Halt::Failed(e)
    }
}

/// Starts the agent of the request `key`, whose record says [`Stage::Starting`].
pub(super) async fn start(svc: &Service, ctxs: &[Arc<Ctx>], key: &Key) {
    match svc.place(ctxs, &key.repo).await {
        Ok(at) => return start_at(svc, ctxs, &*at.ctx, &at, key).await,
        Err(Nowhere::Yet) => {
            svc.starting(key, |r| {
                r.stage = Stage::Queued;
                r.retry_at = Some(now_ms() + BOARD_AGAIN_MS);
            });
            return;
        }
        Err(Nowhere::AtAll) => {}
    }
    let e = ApiError::new(
        "no_checkout",
        format!("No checkout of {} on this host", key.repo),
    )
    .with_hint("Open one as a workspace, then try again");
    svc.start_failed(ctxs, key, &e).await;
}

/// [`start`] in the checkout `at`, through `herdr`.
pub(super) async fn start_at(
    svc: &Service,
    ctxs: &[Arc<Ctx>],
    herdr: &impl Herdr,
    at: &Place,
    key: &Key,
) {
    let halt = match attempt(svc, herdr, at, key).await {
        Ok(()) => return,
        Err(halt) => halt,
    };
    svc.with(|d| {
        let Some(r) = d.find_mut(&key.repo, key.number) else {
            return;
        };
        match (&halt, &mut r.launch) {
            (Halt::Unclear, Some(l)) => l.at = now_ms(),
            // What it had made is gone again.
            _ => {
                r.tree = None;
                r.launch = None;
                r.task = None;
            }
        }
    });
    match halt {
        Halt::Failed(e) => svc.start_failed(ctxs, key, &e).await,
        Halt::Over | Halt::Unclear => svc.show(&at.ctx).await,
    }
}

async fn attempt(svc: &Service, herdr: &impl Herdr, at: &Place, key: &Key) -> Result<(), Halt> {
    let ctx = &at.ctx;
    let (host, path) = split(&key.repo);
    let api = Gh::new(host, &key.repo);
    let me = signed_in(&key.repo).await?;
    let read = github::pull(&api, path, key.number, None).await;
    let pull = read
        .map_err(fail)?
        .map(|(p, _)| p)
        .ok_or_else(|| ApiError::new("github", "GitHub answered nothing about it"))?;
    let r = svc.record(key).ok_or(Halt::Over)?;
    if !pull.open || (!pull.asks(&me) && !r.by_hand) {
        svc.with(|d| d.remove(key));
        return Err(Halt::Over);
    }
    let outside = outsiders(&api, &key.repo, &pull, true).await;
    if !r.by_hand && (pull.draft || outside) {
        let wait = svc.starting(key, |r| {
            r.place(false, pull.draft, outside);
            r.wait
        });
        if wait.flatten() == Some(ReviewWait::Outside) {
            svc.outside(ctx, key, &pull);
        }
        return Err(Halt::Over);
    }
    let permission = pulls::viewer_permission(&ctx.paths.home, &key.repo).await;
    let no_push = no_push(&pull, &key.repo, permission.as_deref());
    let mine = github::my_reviews(&api, path, key.number, &me)
        .await
        .map_err(fail)?;

    let (base, base_commit) = fetch(&at.root, &at.remote, &pull).await?;
    let commit = if outside { &base_commit } else { &pull.head };
    svc.starting(key, |r| {
        r.session.clone_from(&ctx.herdr_session);
        r.title.clone_from(&pull.title);
        r.outside = outside;
        r.no_push = no_push;
        r.given.clone_from(&pull.head);
        r.mine = mine.last().map_or(0, |m| m.id);
    })
    .ok_or(Halt::Over)?;
    let (tree, workspace, pane) = make_tree(svc, herdr, at, key, &pull, commit).await?;
    if pull.own_head() {
        track(&at.root, &tree.branch, &at.remote, &pull.head_ref).await;
    }

    let before = match &r.before {
        Some(b) => {
            let here = match &b.commit {
                Some(c) => commit_exists(&at.root, c).await,
                None => false,
            };
            Some((b, here))
        }
        None => None,
    };
    let how = svc.settings(&key.repo);
    let task = message::task(&Task {
        pull: &pull,
        repo: &key.repo,
        base: &base,
        outside,
        focus: how.as_ref().and_then(|h| h.focus.as_deref()),
        before,
    });
    let spec = AgentSpec {
        name: None,
        kind: "omp".into(),
        model: how.as_ref().and_then(|h| h.model.clone()),
        thinking: how.as_ref().and_then(|h| h.thinking),
        plan: false,
        prompt: Some(task),
        command: None,
        images: Vec::new(),
        role_models: Default::default(),
        fallback_chains: Default::default(),
        auto_answer: None,
        issues: Vec::new(),
    };
    match launch(svc, herdr, ctx, key, pane, spec).await {
        Ok(agent) => {
            svc.reviewing(ctx, key, agent, Some(now_ms())).await;
            Ok(())
        }
        Err(Halt::Unclear) => Err(Halt::Unclear),
        Err(halt) => {
            herdr
                .discard(&workspace, Path::new(&tree.path), &at.root)
                .await;
            delete_branch(&at.root, &tree.branch, &[&tree.at]).await;
            svc.forget_branch(&tree).await;
            Err(halt)
        }
    }
}

/// The code of `pull` comes from someone who may not push to `repo`: its branch is not in `repo`
/// itself, and GitHub doesn't say that whoever pushes to it, its author in a fork of their own, has
/// write access. `anew`: asked now, whatever was heard within the hour.
pub(super) async fn outsiders(api: &impl Api, repo: &str, pull: &Pull, anew: bool) -> bool {
    if pull.own_head() {
        return false;
    }
    if !pull.authors_fork() {
        return true;
    }
    let access = if anew {
        lookup_access(&Lookups::default(), api, repo, &pull.author, now_ms()).await
    } else {
        write_access(api, repo, &pull.author).await
    };
    !access.is_ok_and(|a| a.write)
}

/// Why the user's account can't push to the branch of `pull`, in words that follow "can't push to
/// it:". `None`: it can, or GitHub didn't say.
pub(super) fn no_push(pull: &Pull, repo: &str, permission: Option<&str>) -> Option<String> {
    match permission {
        Some("READ") => return Some(format!("you may only read {repo}")),
        Some("TRIAGE") => return Some(format!("you may only triage {repo}")),
        _ => {}
    }
    let Some(head) = &pull.head_repo else {
        return Some("the fork its branch was in is gone".into());
    };
    (!pull.own_head() && pull.maintainers_edit == Some(false)).then(|| {
        format!(
            "the fork {} lets no maintainer edit its branch",
            message::one_line(&head.name)
        )
    })
}

/// Brings the pull request into the checkout: the base branch and (when it is in the repository
/// itself) its own branch to their remote-tracking refs, its head commit as an object. Returns what
/// its base is called there and its commit: `origin/main`, or the commit for both when the
/// checkout's remote doesn't track that branch.
async fn fetch(root: &Path, remote: &str, pull: &Pull) -> Result<(String, String), ApiError> {
    let failed = |why: String| {
        let e = ApiError::new(
            "fetch_failed",
            format!("Fetching #{} failed: {why}", pull.number),
        );
        e.retryable()
    };
    git::fetch_branch(root, remote, &pull.base_ref, FETCH)
        .await
        .map_err(failed)?;
    let mut refs = vec![format!("refs/pull/{}/head", pull.number)];
    let base = format!("{remote}/{}", pull.base_ref);
    let tracked = rev(root, &format!("refs/remotes/{base}")).await;
    if tracked.is_none() {
        refs.push(format!("refs/heads/{}", pull.base_ref));
    }
    fetch_objects(root, remote, &refs).await.map_err(failed)?;
    if pull.own_head()
        && let Err(e) = git::fetch_branch(root, remote, &pull.head_ref, FETCH).await
    {
        // Only what "ahead" and "unpushed" speak of.
        warn!(
            number = pull.number,
            "review requests: its branch couldn't be fetched: {e}"
        );
    }
    if !commit_exists(root, &pull.head).await {
        return Err(failed("it moved on meanwhile".into()));
    }
    Ok(match tracked {
        Some(commit) => (base, commit),
        None => (pull.base.clone(), pull.base.clone()),
    })
}

/// The review's worktree at `commit`, on a new branch: the first of `review/pr-<n>`,
/// `review/pr-<n>-2`, … that is free. A branch an earlier review left is free once nothing is only
/// on it ([`delete_branch`]); one TeleFlock didn't make never is.
async fn make_tree(
    svc: &Service,
    herdr: &impl Herdr,
    at: &Place,
    key: &Key,
    pull: &Pull,
    commit: &str,
) -> Result<(Tree, String, String), Halt> {
    let root = at.root.display().to_string();
    let base = format!("refs/remotes/{}/{}", at.remote, pull.base_ref);
    let known = [pull.head.as_str(), base.as_str(), commit];
    let mut last = None;
    for i in 1..=NAMES {
        let branch = match i {
            1 => format!("review/pr-{}", key.number),
            _ => format!("review/pr-{}-{i}", key.number),
        };
        let made = Made {
            root: root.clone(),
            branch: branch.clone(),
        };
        if rev(&at.root, &format!("refs/heads/{branch}"))
            .await
            .is_some()
            && !(svc.read(|d| d.made.contains(&made))
                && delete_branch(&at.root, &branch, &known).await)
        {
            continue;
        }
        let mut tree = Tree {
            path: String::new(),
            root: root.clone(),
            remote: at.remote.clone(),
            branch,
            at: commit.to_string(),
        };
        svc.with(|d| {
            let r = d.find_mut(&key.repo, key.number)?;
            if r.stage != Stage::Starting {
                return None;
            }
            r.tree = Some(tree.clone());
            if !d.made.contains(&made) {
                d.made.push(made.clone());
            }
            Some(())
        })
        .ok_or(Halt::Over)?;
        let params = WorktreeCreateParams {
            cwd: root.clone(),
            branch: tree.branch.clone(),
            base: Some(commit.to_string()),
            path: None,
            label: Some(format!("Review #{}", key.number)),
            existing: false,
            trust: false,
            agent: None,
        };
        match herdr.checkout(&params).await {
            Ok((made, pane)) => {
                tree.path = made.path;
                svc.starting(key, |r| r.tree = Some(tree.clone()));
                return Ok((tree, made.workspace_id, pane));
            }
            // Somebody else took the name just now: a branch of theirs is not TeleFlock's.
            Err(e) if name_in_use(&e) => {
                svc.disown(&made);
                last = Some(e);
            }
            Err(e) => {
                svc.forget_branch(&tree).await;
                return Err(e.into());
            }
        }
    }
    let e = last.unwrap_or_else(|| {
        ApiError::new(
            "branch_exists",
            format!(
                "`review/pr-{}` and the names after it are taken",
                key.number
            ),
        )
        .with_hint("Delete the branches of earlier reviews in this checkout")
    });
    Err(e.into())
}

/// The review's branch follows the pull request's (`branch.<name>.merge`): ahead, behind and "not
/// pushed" speak of the pull request then.
async fn track(root: &Path, branch: &str, remote: &str, head_ref: &str) {
    let upstream = format!("--set-upstream-to={remote}/{head_ref}");
    for attempt in 0..UPSTREAM_TRIES {
        tokio::time::sleep(Duration::from_millis(150 * u64::from(attempt))).await;
        match git::git(root, &["branch", &upstream, branch], QUICK).await {
            Ok(o) if o.ok() => return,
            Ok(o) => warn!(%branch, "review requests: no upstream for the branch: {}", o.message()),
            Err(e) => warn!(%branch, "review requests: no upstream for the branch: {}", e.message),
        }
    }
}

/// The agent `review-<n>` in `pane`, under the next free name while herdr says one is taken.
async fn launch(
    svc: &Service,
    herdr: &impl Herdr,
    ctx: &Ctx,
    key: &Key,
    pane: String,
    mut spec: AgentSpec,
) -> Result<AgentRef, Halt> {
    let mut taken: Vec<String> = ctx
        .state
        .with_agents(|agents| agents.iter().map(|a| a.name.clone()).collect());
    let mut last = None;
    for _ in 0..NAMES {
        let name = derive_handle(&format!("review-{}", key.number), &taken);
        spec.name = Some(name.clone());
        svc.starting(key, |r| {
            r.launch = Some(Launch {
                at: now_ms(),
                name: name.clone(),
            });
            r.task.clone_from(&spec.prompt);
        })
        .ok_or(Halt::Over)?;
        match herdr.agent(pane.clone(), &spec).await {
            Ok(Started {
                agent_id: Some(id), ..
            }) => {
                return Ok(AgentRef {
                    id,
                    name,
                    session: None,
                });
            }
            Ok(_) => return Err(Halt::Unclear),
            Err(e) if name_taken(&e) => {
                taken.push(name);
                last = Some(e);
            }
            Err(e) if refused(&e) => return Err(e.into()),
            Err(e) => {
                warn!(number = key.number, agent = %name, "review requests: whether its agent started isn't clear: {}", e.message);
                return Err(Halt::Unclear);
            }
        }
    }
    Err(last
        .unwrap_or_else(|| ApiError::new("busy", "no free agent name"))
        .into())
}

/// `a` is the agent herdr was asked for in the start of `r`, up already or still coming up: the live
/// one in the review's worktree. Its name doesn't tell: herdr drops the one it was to have when
/// nobody waits for the start any more.
pub(super) fn comes_up(r: &Record, a: &Agent) -> bool {
    let tree = r.launch.as_ref().and(r.tree.as_ref());
    let tree = tree.filter(|t| !t.path.is_empty());
    a.parked.is_none()
        && !a.archived
        && tree
            .zip(a.cwd.as_deref())
            .is_some_and(|(t, cwd)| same_path(Path::new(cwd), Path::new(&t.path)))
}

/// What became of a start nobody is at any more.
#[derive(Debug, PartialEq)]
pub(super) enum CutShort {
    /// Its agent came up, in this pane.
    Up(AgentRef, String),
    /// It may still come up.
    Wait,
    /// It did not: what was made goes again.
    Nothing,
}

/// What `r`'s start came to by the board's `agents`: herdr was asked for its agent, or that never
/// happened.
pub(super) fn cut_short(r: &Record, agents: &[Agent], now: Millis) -> CutShort {
    let Some(launch) = &r.launch else {
        return CutShort::Nothing;
    };
    match agents.iter().find(|a| comes_up(r, a)) {
        Some(a) => {
            let agent = AgentRef {
                id: a.id.clone(),
                name: a.name.clone(),
                session: a.omp.as_ref().and_then(|o| o.session_id.clone()),
            };
            CutShort::Up(agent, a.pane_id.clone())
        }
        None if now - launch.at < COMES_UP_MS => CutShort::Wait,
        None => CutShort::Nothing,
    }
}

/// The agent of a start that was cut short came up in `pane`: it gets the name it was to have, and
/// its task once it has rested there ([`super::store::Watch::Unsaid`]), as nobody types that any
/// more either. Not yet while herdr is at the start still: the next round comes back to it.
pub(super) async fn adopt(svc: &Service, ctx: &Ctx, r: &Record, agent: AgentRef, pane: &str) {
    let Some(launch) = &r.launch else { return };
    let up = after_timeout(&ctx.herdr, pane, &launch.name, "omp", ADOPT_WAIT).await;
    if let Some(up) = up {
        let name = up.name.unwrap_or_else(|| agent.name.clone());
        svc.reviewing(ctx, &r.key(), AgentRef { name, ..agent }, None)
            .await;
    }
}

/// Takes back what a start left that has no agent: its worktree, unless somebody uses it (never by
/// force), and its branch.
pub(super) async fn take_back(ctx: &Ctx, tree: &Tree) {
    let root = Path::new(&tree.root);
    if let Some(path) = path_of(tree).await {
        let free = match registration(root, &path, false).await {
            Ok(Some(reg)) => precheck(&reg, false).is_ok(),
            Ok(None) => true,
            Err(_) => false,
        };
        let board = ctx.state.snapshot();
        let (shown, agents) = agents_in(&board.workspaces, &board.agents, &path);
        let gone = free
            && agents.iter().all(|a| a.parked.is_some())
            && match shown {
                Some(id) => ctx.herdr.worktree_remove(&id, false, false).await.is_ok(),
                None => remove_checkout(&path, Some(root), false, false)
                    .await
                    .is_ok(),
            };
        if !gone {
            warn!(path = %path.display(), "review requests: what a start left stays");
            return;
        }
        ctx.state.refresh();
    }
    delete_branch(root, &tree.branch, &[&tree.at]).await;
}

impl Service {
    /// [`place`], also in the herdr sessions this host knows that nobody opened since the daemon
    /// started.
    pub(super) async fn place(&self, ctxs: &[Arc<Ctx>], repo: &str) -> Result<Place, Nowhere> {
        if let Some(at) = place(ctxs, repo).await {
            return Ok(at);
        }
        let daemon = self.daemon.lock().unwrap().upgrade();
        let ctxs = match daemon {
            Some(daemon) => {
                crate::refusal::open_known(&daemon).await;
                let ctxs = daemon.all_ctxs().await;
                // One opened just now has yet to hear from its herdr.
                for _ in 0..BOARD_TRIES {
                    if ctxs.iter().all(|c| c.state.knows_agents()) {
                        break;
                    }
                    tokio::time::sleep(BOARD_WAIT).await;
                }
                if let Some(at) = place(&ctxs, repo).await {
                    return Ok(at);
                }
                ctxs
            }
            None => ctxs.to_vec(),
        };
        let away = ctxs.iter().filter(|c| !c.state.knows_agents());
        let away: Vec<&Arc<Ctx>> = away.collect();
        let yet = away.len() == ctxs.len() || away.iter().any(|c| comes_up_again(c));
        Err(if yet { Nowhere::Yet } else { Nowhere::AtAll })
    }

    /// Changes the record of a start under way. `None`: it is no longer starting (the user put it
    /// away, it was merged), so whoever starts it stops and takes back what it made.
    pub(super) fn starting<R>(&self, key: &Key, f: impl FnOnce(&mut Record) -> R) -> Option<R> {
        self.with(|d| {
            d.find_mut(&key.repo, key.number)
                .filter(|r| r.stage == Stage::Starting)
                .map(f)
        })
    }

    /// Its agent came up; its task is on its way to it since `told_at`, if at all. A request put
    /// away or over meanwhile has it closed again.
    pub(super) async fn reviewing(
        &self,
        ctx: &Ctx,
        key: &Key,
        agent: AgentRef,
        told_at: Option<Millis>,
    ) {
        info!(repo = %key.repo, number = key.number, agent = %agent.id, name = %agent.name, "review requests: its agent started");
        let found = self.with(|d| {
            let r = d.find_mut(&key.repo, key.number)?;
            r.agent = Some(agent.clone());
            r.launch = None;
            let on = r.stage == Stage::Starting;
            if on {
                r.told(told_at);
            }
            Some((on, message::one_line(&r.title)))
        });
        match found {
            Some((true, title)) => ctx.state.record_activity_as(
                &agent.id,
                &agent.name,
                ActivityKind::Started,
                format!("Reviews #{} for you", key.number),
                Some(format!("{title} · {}", key.repo)),
            ),
            // Its closing goes on, with an agent now.
            _ => self.stir.notify_one(),
        }
        self.show(ctx).await;
    }

    /// A start failed: it is tried again a little later while that may help, else the request says
    /// why and the user is told.
    pub(super) async fn start_failed(&self, ctxs: &[Arc<Ctx>], key: &Key, e: &ApiError) {
        let passing = !matches!(
            e.code.as_str(),
            "no_checkout" | "invalid_params" | "not_git_repo" | "untrusted_repo" | "auth_required"
        );
        let every = self.every();
        let said = match &e.hint {
            Some(h) => format!("{}. {h}", e.message.trim_end_matches('.')),
            None => e.message.clone(),
        };
        let failed = self.with(|d| {
            let r = d
                .find_mut(&key.repo, key.number)
                .filter(|r| r.stage == Stage::Starting)?;
            let over = r.start_failed(&said, passing, every, now_ms());
            Some((over, r.clone()))
        });
        let Some((over, r)) = failed else { return };
        warn!(repo = %key.repo, number = key.number, code = %e.code, tries = r.tries, over, "review requests: starting its agent failed: {}", e.message);
        if let Some(ctx) = ctxs.iter().find(|c| c.herdr_session == r.session) {
            if over {
                let title = format!(
                    "No agent reviews {} by {}",
                    r.n(),
                    message::one_line(&r.author)
                );
                let body = format!("{} · {said}", message::one_line(&r.title));
                self.notify(ctx, key, title, body);
            }
            self.show(ctx).await;
        }
    }
}

/// What a new agent hears of the round before it: the commit reviewed last and what the set that
/// showed it says was found. `None`: nobody had presented it.
pub(super) fn before(set: Option<&PullSet>, commit: Option<String>) -> Option<Before> {
    let review = set?.pulls.first()?.review.as_ref();
    Some(Before {
        commit,
        findings: review.map(|r| r.findings.clone()).unwrap_or_default(),
    })
}
