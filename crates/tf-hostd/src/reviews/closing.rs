//! What becomes of a review's agent and worktree once its pull request is approved, merged or
//! closed, or the user has the agent called off. One step at a time (`Service::wind_up`), a few
//! seconds apart, and written down after each, so a restart of the daemon goes on where it was:
//!
//! 1. An agent at work is interrupted, then marked done and closed the way Mark done does it, its
//!    ten seconds to take it back included ([`agent_step`]). Taken back by the user, it stays and
//!    so does its worktree.
//! 2. With the agent's card closed, its worktree goes ([`clear`]): only while it is clean, nobody
//!    else is in it, and every commit in it came from GitHub or got there. Files git ignores go
//!    with it, as with every worktree Cleanup removes. Never by force, but to finish a removal of
//!    ours that was cut short, whose missing files look like changes.
//! 3. Then the branch TeleFlock made for it goes, if its commits are in the pull request too.
//!
//! What stays says why in words, on the set (`PullSetRequest.closing`).

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tf_proto::model::{Agent, HerdrState};
use tf_proto::{ApiError, CleanupExpect, CleanupRemoveParams, Millis};
use tracing::{debug, info, warn};

use super::github::Pull;
use super::store::{Made, Tree};
use crate::clients::ClientHandle;
use crate::ops::cleanup::remove::{registration, remove, still_there};
use crate::ops::cleanup::scan::{admin_dir, agents_in, common_dir, final_facts};
use crate::ops::moves::{commit_exists, is_ancestor, rev};
use crate::ops::pulls::diff::fetch_objects;
use crate::ops::worktree::remove_checkout;
use crate::ops::{Ctx, git};
use crate::state::parked::PARK_GRACE;

const QUICK: Duration = Duration::from_secs(10);
const FETCH: Duration = Duration::from_secs(60);
/// A worktree with everything its agent installed and built goes within this. Nobody waits for it.
const REMOVAL: Duration = Duration::from_secs(15 * 60);
/// How often the agent is interrupted while it is still at work, and how long that is tried.
const STOP_AGAIN_MS: Millis = 10_000;
const STOP_MS: Millis = 120_000;
/// An agent marked done is closed this long after at the latest; else it is marked again.
const PARKED_MS: Millis = PARK_GRACE.as_millis() as Millis + 30_000;
/// The board shows the mark by then.
const MARKED_MS: Millis = 3_000;
/// How often it is marked done: something it left running may wake it, or it can't be closed yet.
const MARKS: u32 = 3;
/// Looks at a worktree that tell nothing (GitHub or git can't be asked, a terminal is still open
/// in it), the wait doubling between them: after the last one it stays.
const LOOKS: u32 = 8;
const LOOK_AGAIN_MS: Millis = 5_000;
const LOOK_AGAIN_MAX_MS: Millis = 300_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Why {
    Approved,
    Merged,
    Closed,
    /// The user called the review off.
    Skipped,
}

impl Why {
    /// What it is about pull request `n` that ends its review.
    pub fn words(self, n: &str) -> String {
        match self {
            Why::Approved => format!("{n} is approved"),
            Why::Merged => format!("{n} is merged"),
            Why::Closed => format!("{n} is closed"),
            Why::Skipped => format!("you put {n} away"),
        }
    }
}

/// A closing under way.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Closing {
    pub why: Why,
    pub since: Millis,
    /// When the agent was last interrupted, and when it was last marked done and how often.
    pub stopped_at: Option<Millis>,
    pub marked_at: Option<Millis>,
    #[serde(default)]
    pub marks: u32,
    /// Looks at the worktree that told nothing, and when the next is due.
    #[serde(default)]
    pub looks: u32,
    pub next_at: Option<Millis>,
    /// git was asked to remove the worktree: files missing from it are its doing.
    #[serde(default)]
    pub removing: bool,
}

impl Closing {
    pub fn new(why: Why, now: Millis) -> Closing {
        Closing {
            why,
            since: now,
            stopped_at: None,
            marked_at: None,
            marks: 0,
            looks: 0,
            next_at: None,
            removing: false,
        }
    }

    /// The worktree is looked at again later. `false`: often enough, it stays.
    pub fn look_later(&mut self, now: Millis) -> bool {
        self.looks += 1;
        let wait = LOOK_AGAIN_MS << (self.looks - 1).min(10);
        self.next_at = Some(now + wait.min(LOOK_AGAIN_MAX_MS));
        self.looks < LOOKS
    }
}

/// What the agent's part of a closing does next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Interrupt,
    MarkDone,
    Wait,
    /// Its card is closed, or it has none: the worktree's turn.
    Gone,
    /// It stays, and its worktree with it.
    Stays(String),
}

/// The next step with the agent `name`, by its card `a` now (`None`: it has none on its board).
pub fn agent_step(a: Option<&Agent>, name: &str, c: &Closing, now: Millis) -> Step {
    let Some(a) = a else { return Step::Gone };
    if a.parked.is_some() {
        // One whose omp ended by itself still comes back until it is marked done.
        return if a.archived || c.marks > 0 {
            Step::Gone
        } else {
            Step::MarkDone
        };
    }
    let at_work = !matches!(a.state, HerdrState::Idle | HerdrState::Done) || a.needs.is_some();
    let stop = || match c.stopped_at {
        Some(at) if now - at < STOP_AGAIN_MS => Step::Wait,
        _ => Step::Interrupt,
    };
    let Some(marked) = c.marked_at else {
        return if at_work && now - c.since < STOP_MS {
            stop()
        } else if c.marks < MARKS {
            Step::MarkDone
        } else {
            Step::Stays(format!("{name} could not be marked done"))
        };
    };
    if now - marked < MARKED_MS {
        return Step::Wait;
    }
    if a.archived {
        return if now - marked < PARKED_MS {
            Step::Wait
        } else if c.marks < MARKS {
            Step::MarkDone
        } else {
            Step::Stays(format!("{name} could not be closed"))
        };
    }
    // Taken back: by the user (a message, Undo), or it began a turn by itself, woken by a job or a
    // subagent it had left running.
    let o = a.omp.as_ref();
    let told = o
        .and_then(|o| o.undo.as_ref())
        .is_some_and(|u| u.at > marked);
    let woke = at_work || o.and_then(|o| o.last_turn_ended_at) > Some(marked);
    if told || !woke || c.marks >= MARKS {
        return Step::Stays(format!("you brought {name} back"));
    }
    if at_work { stop() } else { Step::MarkDone }
}

/// What a look at the worktree comes to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Left {
    /// It is gone.
    Nothing,
    /// It stays, and why.
    Kept(String),
    /// That can't be told now.
    Later(String),
}

fn plural(n: u32, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// Where the worktree is: where herdr said, else (the daemon ended before it did) where git has its
/// branch checked out. `None`: it was never made.
pub async fn path_of(tree: &Tree) -> Option<PathBuf> {
    if !tree.path.is_empty() {
        return Some(PathBuf::from(&tree.path));
    }
    let list = ["worktree", "list", "--porcelain"];
    let listed = git::git(Path::new(&tree.root), &list, QUICK).await.ok()?;
    git::parse_worktree_porcelain(&listed.stdout_str())
        .into_iter()
        .skip(1)
        .find(|w| w.branch.as_ref() == Some(&tree.branch))
        .map(|w| PathBuf::from(w.path))
}

/// Whether the commit `sha` is one of `known` or in the history of one.
async fn among(root: &Path, sha: &str, known: &[&str]) -> bool {
    if known.contains(&sha) {
        return true;
    }
    for k in known {
        if commit_exists(root, k).await && is_ancestor(root, sha, k).await {
            return true;
        }
    }
    false
}

/// Removes the worktree `tree` of a review of `pull` if nothing is lost with it. `made`: the
/// branches TeleFlock made for reviews. `begun`: git was at it before and didn't get to the end;
/// `begins` is told right before it is.
pub async fn clear(
    ctx: &Ctx,
    tree: &Tree,
    pull: &Pull,
    made: &[Made],
    client: &ClientHandle,
    begun: bool,
    begins: impl FnOnce(),
) -> Left {
    let root = Path::new(&tree.root);
    let Some(path) = path_of(tree).await else {
        return Left::Nothing;
    };
    let path = path.as_path();
    // What came from GitHub: the commit it was made at, the pull request, the branch it merges into.
    let base = format!("refs/remotes/{}/{}", tree.remote, pull.base_ref);
    let known = [tree.at.as_str(), pull.head.as_str(), base.as_str()];
    if begun {
        mend(root, path).await;
    }
    let reg = match registration(root, path, false).await {
        Ok(Some(reg)) => reg,
        Ok(None) if still_there(path).is_some() => {
            return Left::Kept("git lists it as no worktree any more".into());
        }
        Ok(None) => {
            drop_branch(root, tree, &known, made).await;
            return Left::Nothing;
        }
        Err(e) => return Left::Later(e.message),
    };
    if still_there(path).is_none() {
        // Deleted by hand, git's record of it is Cleanup's to forget (the disk may come back).
        // After a removal of ours it is all that is left to go.
        if begun
            && remove_checkout(path, Some(root), false, false)
                .await
                .is_ok()
        {
            drop_branch(root, tree, &known, made).await;
        }
        return Left::Nothing;
    }
    if reg.record.locked.is_some() {
        return Left::Kept("it is locked".into());
    }
    let board = ctx.state.snapshot();
    let (workspace, agents) = agents_in(&board.workspaces, &board.agents, path);
    if let Some(a) = agents.iter().find(|a| a.parked.is_none()) {
        return Left::Kept(format!("{} is in it", a.name));
    }
    if workspace.is_some() {
        return Left::Later("a terminal is open in it".into());
    }
    let facts = final_facts(root, &reg.record).await;
    let finish = begun && facts.dirty != Some(0) && only_missing(path).await;
    match facts.dirty {
        Some(0) => {}
        _ if finish => {}
        Some(n) => return Left::Kept(format!("{} in it", plural(n, "uncommitted file"))),
        None => return Left::Later("git can't say what is in it".into()),
    }
    let Some(head) = reg.record.head.clone() else {
        return Left::Later("git can't say what is in it".into());
    };
    if !among(root, &head, &known).await {
        // It may have pushed, or caught up with, what this checkout never saw.
        let refs = [format!("refs/pull/{}/head", pull.number)];
        let fetched = fetch_objects(root, &tree.remote, &refs).await;
        if fetched.is_err() || !commit_exists(root, &pull.head).await {
            debug!(path = %tree.path, "review requests: the pull request's commits can't be fetched: {fetched:?}");
            return Left::Later("whether the pull request has its commits can't be told".into());
        }
        // Merged by now, its commits may only be in the branch it went to.
        if !among(root, &head, &known).await {
            let _ = git::fetch_branch(root, &tree.remote, &pull.base_ref, FETCH).await;
        }
        if !among(root, &head, &known).await {
            let n = only_here(root, &head, &known).await.unwrap_or(1);
            return Left::Kept(if n == 1 {
                "1 commit in it is not in the pull request".into()
            } else {
                format!("{} in it are not in the pull request", plural(n, "commit"))
            });
        }
    }
    let p = CleanupRemoveParams {
        path: path.display().to_string(),
        force: finish,
        trust: false,
        forget: false,
        expect: Some(CleanupExpect {
            head: facts.head,
            branch: facts.branch,
            unpushed: facts.unpushed,
            agents: 0,
            workspace_id: None,
            pr: None,
            stale_before: None,
            automation_in_use: Some(false),
            repo_root: Some(tree.root.clone()),
        }),
        discard: None,
    };
    begins();
    if let Err(e) = remove(ctx, &p, client, REMOVAL).await {
        return stays(e);
    }
    drop_branch(root, tree, &known, made).await;
    Left::Nothing
}

/// git deletes a worktree's files as its folder lists them and its own record of it last: a removal
/// that was cut short may have taken the `.git` that ties what is left to that record.
async fn mend(root: &Path, path: &Path) {
    let link = path.join(".git");
    if !path.is_dir() || link.exists() {
        return;
    }
    let common = common_dir(root).await;
    if let Some(admin) = common.and_then(|c| admin_dir(path, &c)) {
        let written = std::fs::write(&link, format!("gitdir: {}\n", admin.display()));
        debug!(path = %path.display(), "review requests: a worktree half removed gets its .git back: {written:?}");
    }
}

/// All that differs from the worktree's commit is files that are gone.
async fn only_missing(path: &Path) -> bool {
    let args = [
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
    ];
    let listed = git::git(path, &args, QUICK).await;
    listed.is_ok_and(|o| {
        let mut entries = o.stdout.split(|b| *b == 0).filter(|e| !e.is_empty());
        o.ok() && entries.all(|e| e.starts_with(b" D "))
    })
}

/// Why a removal was refused, in words that follow "it stays:".
fn stays(e: ApiError) -> Left {
    match e.code.as_str() {
        "dirty_worktree" => Left::Kept("uncommitted files in it".into()),
        "worktree_locked" => Left::Kept("it is locked".into()),
        "orphan_commits" => Left::Kept("it is at a commit that is on no branch".into()),
        "not_git_repo" | "untrusted_repo" => Left::Kept(e.message),
        // Somebody came in, or it changed while it was looked at: the next look says what it is.
        _ => Left::Later(e.message),
    }
}

/// How many commits of `head` are in none of `known`; `None`: git can't say.
pub async fn only_here(root: &Path, head: &str, known: &[&str]) -> Option<u32> {
    let mut args = vec!["rev-list", "--count", head, "--not"];
    for k in known {
        if commit_exists(root, k).await {
            args.push(k);
        }
    }
    let counted = git::git(root, &args, QUICK).await.ok()?;
    counted.line().parse().ok()
}

/// Deletes the review's branch, one TeleFlock made that no worktree has checked out, once nothing
/// is only on it.
async fn drop_branch(root: &Path, tree: &Tree, known: &[&str], made: &[Made]) {
    if made.contains(&Made::of(tree)) {
        delete_branch(root, &tree.branch, known).await;
    }
}

/// `git branch -D` of a branch no worktree has checked out and whose commits are all among `known`.
/// True when there is no such branch (any more).
pub async fn delete_branch(root: &Path, branch: &str, known: &[&str]) -> bool {
    let full = format!("refs/heads/{branch}");
    let Some(tip) = rev(root, &full).await else {
        return true;
    };
    let listed = git::git(root, &["worktree", "list", "--porcelain"], QUICK).await;
    let used = listed.map_or(true, |o| {
        !o.ok()
            || o.stdout_str()
                .lines()
                .any(|l| l == format!("branch {full}"))
    });
    if used || !among(root, &tip, known).await {
        return false;
    }
    // `git branch -D` writes the config, which parallel worktrees may hold for a moment.
    for attempt in 0..4u64 {
        tokio::time::sleep(Duration::from_millis(150 * attempt)).await;
        match git::git(root, &["branch", "-D", branch], QUICK).await {
            Ok(o) if o.ok() => {
                info!(%branch, "review requests: deleted the review's branch");
                return true;
            }
            Ok(o) => warn!(%branch, "review requests: deleting the branch failed: {}", o.message()),
            Err(e) => warn!(%branch, "review requests: deleting the branch failed: {}", e.message),
        }
    }
    false
}
