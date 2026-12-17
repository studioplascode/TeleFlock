//! A group's "Delete all" (architecture §3.17, 0.10.0): `cleanup.plan` asks each worktree of the
//! group what deleting it whatever its state loses, now; `cleanup.remove {discard}` deletes one as
//! the user confirmed it. Neither ever touches a repository's main checkout or a folder that is no
//! linked worktree (`not_git_repo`), and paths match lexically and canonically, as every removal
//! here does.
//!
//! **Plan** (`cleanup.plan`), per worktree, 4 at a time: git's record of it in the repository it
//! is a checkout of, which must be the one the page listed it under (a folder that is gone: that
//! one), its row asked again (`scan::recheck`: `git status`, reachability, the board; the report's
//! row refreshed with it), the agents on the board in it, and what git ignores in it (`git ls-files
//! --others --ignored --exclude-standard --directory`: a folder git ignores whole is one entry; 5 s).
//!
//! **Removal** (`cleanup.remove {discard, expect}`), in order:
//!
//! 1. the worktree read as it is now (its registration, `git status`, then the board) against what
//!    the user confirmed: `expect` (HEAD, branch, unpushed commits, workspace, automation,
//!    repository: [`remove::changes`]) and `discard` (no more uncommitted changes, unless an agent
//!    confirmed in it still runs in it at this look: what it writes until it stops goes with it,
//!    while one that ended or was marked done since leaves later changes nobody's to lose; no lock
//!    and no commits on no branch it was not confirmed with, no agent in it but the confirmed
//!    ones). Anything else refuses (`worktree_changed`, its row refreshed) before anything is
//!    stopped;
//! 2. the confirmed agents still in it stopped through `agent.stop`: their pane closed, or, alone
//!    in a workspace linked worktree workspaces are grouped under (herdr closes that whole group
//!    with its last pane), exited; then the board waited for until it no longer shows them (10 s,
//!    else `busy`);
//! 3. the worktree read again, now with no agent in it at all, and at once
//! 4. removed: through herdr when a workspace shows it (which closes it), its lock lifted right
//!    before and put back when the removal fails or is refused, herdr's own `workspace.get` asked
//!    last that the workspace still shows this worktree (the board may lag behind herdr, and herdr
//!    removes the worktree of whatever workspace it is given: [`remove::through_herdr`]), else
//!    `git worktree remove --force` (twice past a lock) from the main worktree; a last look that
//!    its checkout is still there right before.
//!
//! A worktree whose folder was gone (`discard.missing`) is forgotten as Forget does (its admin dir
//! only), past a confirmed lock, after its confirmed agents (a folder deleted under them) stopped;
//! a folder there again refuses (`not_missing`) before anything is stopped. Parked cards that ran
//! in a removed worktree leave the board and ended ones stay, as for every removal here.

use std::path::{Path, PathBuf};
use std::time::Duration;

use futures::StreamExt;
use tf_proto::{
    Agent, ApiError, CleanupDiscard, CleanupExpect, CleanupPlan, CleanupPlanAgent,
    CleanupPlanParams, CleanupPlanRef, CleanupPlanned, CleanupWorktree, Empty, HostMethod,
    StopMode, StopParams, Workspace,
};

use super::remove::{self, Go, Registration};
use super::scan::{self, BoardNow};
use crate::clients::ClientHandle;
use crate::ops::fs::resolve_path;
use crate::ops::worktree::{remove_failure, same_path};
use crate::ops::{Ctx, git};

/// Worktrees one `cleanup.plan` asks about at most.
const PLAN_MAX: usize = 500;
/// Worktrees a plan asks about at once.
const PLAN_AT_ONCE: usize = 4;
/// Entries git ignores a plan names per worktree.
const IGNORED_SHOWN: usize = 12;
const IGNORED_BUDGET: Duration = Duration::from_secs(5);
/// How long a removal waits for the agents it stopped to leave the board.
const STOP_WAIT: Duration = Duration::from_secs(10);
const QUICK: Duration = Duration::from_secs(10);
/// `git worktree remove` of a big checkout (as `worktree.remove`).
const REMOVE_BUDGET: Duration = Duration::from_secs(25);

/// `cleanup.plan`.
pub async fn plan(ctx: &Ctx, p: &CleanupPlanParams) -> Result<CleanupPlan, ApiError> {
    if p.worktrees.len() > PLAN_MAX {
        return Err(ApiError::new(
            "invalid_params",
            format!("cleanup.plan takes at most {PLAN_MAX} worktrees"),
        ));
    }
    // The futures first: a closure in the stream would have to be general over every lifetime of a
    // request task (`tokio::spawn`).
    let asks: Vec<_> = p.worktrees.iter().map(|r| planned(ctx, r)).collect();
    let worktrees = futures::stream::iter(asks)
        .buffered(PLAN_AT_ONCE)
        .collect()
        .await;
    Ok(CleanupPlan { worktrees })
}

/// One worktree of a plan: as it is now, or why it is not deleted here.
async fn planned(ctx: &Ctx, r: &CleanupPlanRef) -> CleanupPlanned {
    let entry = CleanupPlanned {
        path: r.path.clone(),
        worktree: None,
        ignored: None,
        ignored_more: 0,
        agents: Vec::new(),
        gone: false,
        error: None,
    };
    let found = async {
        let path = resolve_path(&r.path)?;
        let root = root_for(ctx, &path, r.repo_root.as_deref().map(Path::new)).await?;
        match remove::registration(&root, &path, false).await? {
            Some(reg) => Ok(Some((path, root, reg))),
            None if remove::still_there(&path).is_some() => Err(not_linked(&path)),
            None => Ok(None),
        }
    };
    match found.await {
        Ok(Some((path, root, reg))) => {
            let w = scan::recheck(ctx, &root, &reg.record).await;
            let board = ctx.state.snapshot();
            let agents = live_in(&board.workspaces, &board.agents, &path)
                .into_iter()
                .map(|a| CleanupPlanAgent {
                    agent_id: a.id.clone(),
                    name: a.name.clone(),
                    state: a.state,
                })
                .collect();
            let (ignored, ignored_more) = if w.missing {
                (Some(Vec::new()), 0)
            } else {
                ignored(&path).await
            };
            CleanupPlanned {
                worktree: Some(w),
                ignored,
                ignored_more,
                agents,
                ..entry
            }
        }
        Ok(None) => CleanupPlanned {
            gone: true,
            ..entry
        },
        Err(e) => CleanupPlanned {
            error: Some(e),
            ..entry
        },
    }
}

fn not_linked(path: &Path) -> ApiError {
    ApiError::new("not_git_repo", format!("{} is not a linked git worktree", path.display()))
        .with_hint("Only linked worktrees are deleted here, never a repository's main checkout or another folder.")
}

/// The repository a worktree goes from: the one its checkout names, which must be the one the page
/// listed it under (`listed`); a folder that is gone: the listed one (two repositories can each keep
/// a record of the same path), else the one the report or a parked card names.
async fn root_for(ctx: &Ctx, path: &Path, listed: Option<&Path>) -> Result<PathBuf, ApiError> {
    match listed {
        Some(listed) if !path.is_dir() => Ok(listed.to_path_buf()),
        _ if path.is_dir() => checkout_root(path, listed).await,
        _ => remove::repo_root(ctx, path).await,
    }
}

/// [`root_for`] of a folder that is there: the main worktree of the repository its checkout names.
pub(crate) async fn checkout_root(path: &Path, listed: Option<&Path>) -> Result<PathBuf, ApiError> {
    let root = git::repo_top(path)
        .await?
        .map(|top| top.root)
        .ok_or_else(|| not_linked(path))?;
    match listed.filter(|l| !same_path(l, &root)) {
        Some(l) => Err(changed_since(
            path,
            vec![format!(
                "its folder is a checkout of {} now, not of {}, where the page listed it",
                root.display(),
                l.display()
            )],
        )),
        None => Ok(root),
    }
}

/// What git ignores in the checkout at `path`: at most [`IGNORED_SHOWN`] entries, files first (a
/// folder git ignores whole is one entry, `name/`), and how many more; `None` when git can't tell
/// in time.
pub(crate) async fn ignored(path: &Path) -> (Option<Vec<String>>, u32) {
    let args = [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
    ];
    let out = match git::git(path, &args, IGNORED_BUDGET).await {
        Ok(out) if out.ok() => out,
        _ => return (None, 0),
    };
    let mut all: Vec<String> = out
        .stdout
        .split(|b| *b == 0)
        .filter(|e| !e.is_empty())
        .map(|e| String::from_utf8_lossy(e).into_owned())
        .collect();
    // A file (`.env.local`) says more than a folder a build makes again (`node_modules/`); git's
    // order within each.
    all.sort_by_key(|e| e.ends_with('/'));
    let more = all.len().saturating_sub(IGNORED_SHOWN);
    all.truncate(IGNORED_SHOWN);
    (Some(all), u32::try_from(more).unwrap_or(u32::MAX))
}

/// The agents on the board in the worktree at `path` that are not parked (by their workspace, or a
/// folder inside it).
fn live_in<'a>(workspaces: &[Workspace], agents: &'a [Agent], path: &Path) -> Vec<&'a Agent> {
    scan::agents_in(workspaces, agents, path)
        .1
        .into_iter()
        .filter(|a| a.parked.is_none())
        .collect()
}

/// `cleanup.remove {discard}` (module doc): the worktree at `path`, as the user confirmed it
/// (`expect`, `d`).
pub(crate) async fn delete(
    ctx: &Ctx,
    path: &Path,
    trust: bool,
    expect: &CleanupExpect,
    d: &CleanupDiscard,
    client: &ClientHandle,
) -> Result<Empty, ApiError> {
    let root = root_for(ctx, path, expect.repo_root.as_deref().map(Path::new)).await?;
    let board = || BoardNow::of(ctx);
    // Boxed: the agent methods' future is large, and inline in this removal's (itself inside the
    // request's) it overflowed a worker thread's stack (a debug daemon aborted).
    let stop = |agent_id: String, mode: StopMode| async move {
        Box::pin(crate::ops::agent::handle(
            ctx,
            HostMethod::AgentStop(StopParams { agent_id, mode }),
            client,
        ))
        .await
        .map(drop)
    };
    if d.missing {
        forget(&root, path, trust, d, board, stop, STOP_WAIT).await?;
        ctx.state.drop_parked_where(|r| {
            crate::state::parked::ran_in(r, path, |other| same_path(Path::new(other), path))
        });
        scan::forget_in(&ctx.herdr_session, &root, path);
        ctx.state.refresh();
        return Ok(Empty {});
    }
    let v = checked(
        &ctx.herdr_session,
        &root,
        path,
        expect,
        d,
        trust,
        board,
        stop,
        STOP_WAIT,
    )
    .await?;
    match v.go {
        Go::Gone => {}
        Go::Herdr(workspace) => {
            if v.lock.is_some() {
                unlock(&root, path, trust).await?;
            }
            let done = remove::through_herdr(&ctx.herdr, path, &workspace, true, trust, |what| {
                changed_since(path, vec![what])
            })
            .await;
            if let (Err(_), Some(reason)) = (&done, &v.lock) {
                relock(&root, path, trust, reason).await;
            }
            done?;
        }
        Go::Git => {
            remove_git(&root, path, trust, v.lock.is_some(), || {
                remove::still_a_checkout(path)
            })
            .await?
        }
    }
    Ok(remove::removed(ctx, path))
}

/// What a checked "Delete all" removal does at once.
#[derive(Debug, PartialEq)]
pub(crate) struct Verdict {
    pub go: Go,
    /// The lock it goes past (its reason): lifted for herdr, put back when the removal fails.
    pub lock: Option<String>,
}

/// A "Delete all" removal of the worktree at `path` of the repository `root` whose folder was there
/// when the user confirmed it (`expect`, `d`), in its order (module doc): (1) as it is now against
/// what was confirmed, (2) the confirmed agents in it stopped (`stop`: its id, and how) and the
/// board (`board`) waited for until it no longer shows them, at most `wait`, (3) read again with no
/// agent in it. `Ok` with what the caller does at once.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn checked<S, F>(
    session: &str,
    root: &Path,
    path: &Path,
    expect: &CleanupExpect,
    d: &CleanupDiscard,
    trust: bool,
    board: impl Fn() -> BoardNow,
    mut stop: S,
    wait: Duration,
) -> Result<Verdict, ApiError>
where
    S: FnMut(String, StopMode) -> F,
    F: Future<Output = Result<(), ApiError>>,
{
    let first = look(
        session, root, path, expect, d, trust, &board, &d.agents, None,
    )
    .await?;
    let Some((_, b, writing)) = first else {
        return Ok(Verdict {
            go: Go::Gone,
            lock: None,
        });
    };
    stop_all(path, &b, &board, &mut stop, wait).await?;
    let last = look(
        session,
        root,
        path,
        expect,
        d,
        trust,
        &board,
        &[],
        Some(writing),
    )
    .await?;
    let Some((reg, b, _)) = last else {
        return Ok(Verdict {
            go: Go::Gone,
            lock: None,
        });
    };
    let held = b.workspaces.iter().find(|w| {
        w.worktree
            .as_ref()
            .is_some_and(|t| same_path(Path::new(&t.path), path))
    });
    Ok(Verdict {
        go: held.map_or(Go::Git, |w| Go::Herdr(w.id.clone())),
        lock: reg.record.locked,
    })
}

/// The worktree as it is now against what the user confirmed (`expect`, `d`, and the agents
/// `allowed` in it): its registration (`None`: git no longer lists it and its folder is gone),
/// `git status`, then the board (`board`, read last). What changed refuses (`worktree_changed`, its
/// row in the report refreshed). `writing`: an agent confirmed in it still ran in it at the first
/// look, so what it writes until it stops goes with it and more uncommitted changes don't refuse;
/// `None` at the first look, which tells from the board it reads (one of `allowed` live in it).
/// Returns it with what it read.
#[allow(clippy::too_many_arguments)]
async fn look(
    session: &str,
    root: &Path,
    path: &Path,
    expect: &CleanupExpect,
    d: &CleanupDiscard,
    trust: bool,
    board: &impl Fn() -> BoardNow,
    allowed: &[String],
    writing: Option<bool>,
) -> Result<Option<(Registration, BoardNow, bool)>, ApiError> {
    let Some(reg) = remove::registration(root, path, trust).await? else {
        return match remove::still_there(path) {
            Some(_) => Err(changed_since(
                path,
                vec!["git no longer lists it as a worktree".to_string()],
            )),
            None => Ok(None),
        };
    };
    let mut now = scan::final_facts(root, &reg.record).await;
    let b = board();
    b.place(root, &mut now);
    let live = live_in(&b.workspaces, &b.agents, path);
    let writing = writing.unwrap_or_else(|| live.iter().any(|a| allowed.contains(&a.id)));
    // The agents in it are checked by who they are, below, not by how many.
    let mut what = remove::changes(
        &CleanupExpect {
            agents: now.agents,
            ..expect.clone()
        },
        &now,
    );
    if !now.missing {
        what.extend(unconfirmed(d, &now, writing));
        let strangers = live.iter().filter(|a| !allowed.contains(&a.id));
        what.extend(strangers.map(|a| format!("agent {} is in it now", a.name)));
    }
    if what.is_empty() {
        return Ok(Some((reg, b, writing)));
    }
    scan::show_row(session, root, now);
    Err(changed_since(path, what))
}

/// What `d` was not confirmed on: more uncommitted changes (or ones that can't be read now),
/// unless a confirmed agent still ran in it at the first look (`writing`: what it writes until it
/// stops goes with it), a lock, commits on no branch.
fn unconfirmed(d: &CleanupDiscard, now: &CleanupWorktree, writing: bool) -> Vec<String> {
    let mut out = Vec::new();
    match (d.dirty, now.dirty) {
        _ if writing => {}
        (Some(was), Some(n)) if n > was => out.push(format!(
            "{n} uncommitted change{} now ({was} when you confirmed)",
            if n == 1 { "" } else { "s" }
        )),
        (Some(_), None) => out.push(
            "its uncommitted changes can't be read now (git didn't answer in time)".to_string(),
        ),
        _ => {}
    }
    if let Some(reason) = now.locked.as_deref().filter(|_| !d.locked) {
        out.push(if reason.is_empty() {
            "it is locked now".to_string()
        } else {
            format!("it is locked now ({reason})")
        });
    }
    if now.orphan_commits && !d.orphan_commits {
        out.push("its detached HEAD's commit is on no branch now".to_string());
    }
    out
}

fn changed_since(path: &Path, what: Vec<String>) -> ApiError {
    ApiError::new(
        "worktree_changed",
        format!(
            "{} changed since you confirmed: {}",
            path.display(),
            what.join("; ")
        ),
    )
    .with_hint("Nothing was deleted. Look at it as it is now: the page shows it again.")
}

/// Stops the agents on the board in the worktree at `path` (`b`: the board the last look checked,
/// so every one of them was confirmed), then waits until `board` no longer shows them there.
async fn stop_all<S, F>(
    path: &Path,
    b: &BoardNow,
    board: &impl Fn() -> BoardNow,
    stop: &mut S,
    wait: Duration,
) -> Result<(), ApiError>
where
    S: FnMut(String, StopMode) -> F,
    F: Future<Output = Result<(), ApiError>>,
{
    let agents = live_in(&b.workspaces, &b.agents, path);
    if agents.is_empty() {
        return Ok(());
    }
    for a in &agents {
        stop(a.id.clone(), stop_mode(b, a)).await.map_err(|e| {
            ApiError::new(
                &e.code,
                format!(
                    "couldn't stop agent {} in {}: {}",
                    a.name,
                    path.display(),
                    e.message
                ),
            )
            .with_hint(
                "Nothing was deleted. Stop it from its card, then delete the worktree again.",
            )
        })?;
    }
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let now = board();
        let left: Vec<&Agent> = live_in(&now.workspaces, &now.agents, path)
            .into_iter()
            .filter(|a| agents.iter().any(|s| s.id == a.id))
            .collect();
        if left.is_empty() {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            let names: Vec<&str> = left.iter().map(|a| a.name.as_str()).collect();
            return Err(ApiError::new(
                "busy",
                format!(
                    "agent {} still runs in {}: it did not stop",
                    names.join(", "),
                    path.display()
                ),
            )
            .with_hint(
                "Nothing was deleted. Stop it from its card, then delete the worktree again.",
            )
            .retryable());
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// How "Delete all" stops an agent: its pane closed (the agent with it), unless that is the last
/// pane of a workspace other workspaces are grouped under (a primary checkout's with linked worktree
/// workspaces): herdr closes that whole group with it, so the agent exits and its shell stays.
fn stop_mode(b: &BoardNow, a: &Agent) -> StopMode {
    let Some(ws) = b.workspaces.iter().find(|w| w.id == a.workspace_id) else {
        return StopMode::ClosePane;
    };
    let last = ws.tabs.iter().map(|t| t.panes.len()).sum::<usize>() <= 1;
    let grouped = b.workspaces.iter().any(|w| {
        w.worktree
            .as_ref()
            .and_then(|t| t.primary_workspace_id.as_deref())
            == Some(ws.id.as_str())
    });
    if last && grouped {
        StopMode::Exit
    } else {
        StopMode::ClosePane
    }
}

/// A "Delete all" of a worktree whose folder was gone (`d.missing`) in the repository `root`: a
/// folder there again refuses (`not_missing`) and so does a lock or an agent it was not confirmed
/// with, before anything is stopped; then its confirmed agents stopped (`stop`, waited for at most
/// `wait`), and git's record dropped as Forget does (its admin dir only), past a confirmed lock.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn forget<S, F>(
    root: &Path,
    path: &Path,
    trust: bool,
    d: &CleanupDiscard,
    board: impl Fn() -> BoardNow,
    mut stop: S,
    wait: Duration,
) -> Result<(), ApiError>
where
    S: FnMut(String, StopMode) -> F,
    F: Future<Output = Result<(), ApiError>>,
{
    let Some(b) = forget_look(root, path, trust, d, &board, &d.agents).await? else {
        return Ok(());
    };
    stop_all(path, &b, &board, &mut stop, wait).await?;
    if forget_look(root, path, trust, d, &board, &[])
        .await?
        .is_none()
    {
        return Ok(());
    }
    remove::drop_registration(root, path).await
}

/// [`forget`]'s look: still gone, still registered (`None`: not any more), no lock and no agent but
/// those it was confirmed with.
async fn forget_look(
    root: &Path,
    path: &Path,
    trust: bool,
    d: &CleanupDiscard,
    board: &impl Fn() -> BoardNow,
    allowed: &[String],
) -> Result<Option<BoardNow>, ApiError> {
    if let Some(why) = remove::still_there(path) {
        return Err(remove::not_missing(path, &why));
    }
    let Some(reg) = remove::registration(root, path, trust).await? else {
        return Ok(None);
    };
    let mut what = Vec::new();
    if let Some(reason) = reg.record.locked.as_deref().filter(|_| !d.locked) {
        what.push(if reason.is_empty() {
            "it is locked now".to_string()
        } else {
            format!("it is locked now ({reason})")
        });
    }
    let b = board();
    what.extend(
        live_in(&b.workspaces, &b.agents, path)
            .into_iter()
            .filter(|a| !allowed.contains(&a.id))
            .map(|a| format!("agent {} is in it now", a.name)),
    );
    if what.is_empty() {
        Ok(Some(b))
    } else {
        Err(changed_since(path, what))
    }
}

/// `git worktree remove --force` (twice past a lock) of the linked worktree at `path`, from the main
/// worktree `main`; `guard` is the last look right before git runs.
pub(crate) async fn remove_git(
    main: &Path,
    path: &Path,
    trust: bool,
    locked: bool,
    guard: impl FnOnce() -> Result<(), ApiError>,
) -> Result<(), ApiError> {
    let target = path.display().to_string();
    let mut args = if trust {
        vec!["-c", "safe.directory=*"]
    } else {
        Vec::new()
    };
    args.extend(["worktree", "remove", "--force"]);
    if locked {
        args.push("--force");
    }
    args.push(target.as_str());
    guard()?;
    let out = git::git(main, &args, REMOVE_BUDGET).await?;
    if out.ok() {
        Ok(())
    } else {
        Err(remove_failure(&out.message()))
    }
}

async fn unlock(root: &Path, path: &Path, trust: bool) -> Result<(), ApiError> {
    let target = path.display().to_string();
    let mut args = if trust {
        vec!["-c", "safe.directory=*"]
    } else {
        Vec::new()
    };
    args.extend(["worktree", "unlock", target.as_str()]);
    let out = git::git(root, &args, QUICK).await?;
    if out.ok() {
        Ok(())
    } else {
        Err(remove_failure(&out.message()))
    }
}

/// Puts back the lock [`unlock`] lifted (a removal through herdr that failed).
async fn relock(root: &Path, path: &Path, trust: bool, reason: &str) {
    let target = path.display().to_string();
    let mut args = if trust {
        vec!["-c", "safe.directory=*"]
    } else {
        Vec::new()
    };
    args.extend(["worktree", "lock"]);
    if !reason.is_empty() {
        args.extend(["--reason", reason]);
    }
    args.push(target.as_str());
    match git::git(root, &args, QUICK).await {
        Ok(out) if out.ok() => {}
        Ok(out) => {
            tracing::warn!(path = %path.display(), error = %out.message(), "couldn't put a worktree's lock back")
        }
        Err(e) => {
            tracing::warn!(path = %path.display(), error = %e.message, "couldn't put a worktree's lock back")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::git::tests::{fixture, sh};
    use std::sync::{Arc, Mutex};

    fn agent(id: &str, name: &str, workspace: &str, cwd: &str, state: &str) -> Agent {
        let column = if state == "working" {
            "running"
        } else {
            "review"
        };
        serde_json::from_value(serde_json::json!({
            "id": id, "name": name, "kind": "omp", "paneId": format!("{workspace}:p1"), "tabId": format!("{workspace}:t1"), "workspaceId": workspace,
            "state": state, "stateSince": 0, "column": column, "archived": false, "turns": 1, "title": "lab", "cwd": cwd,
            "live": { "streaming": false, "thinking": false },
        }))
        .unwrap()
    }

    fn workspace(
        id: &str,
        cwd: &str,
        worktree: Option<serde_json::Value>,
        panes: usize,
    ) -> Workspace {
        let panes: Vec<_> = (1..=panes)
            .map(|n| serde_json::json!({ "id": format!("{id}:p{n}"), "focused": false }))
            .collect();
        serde_json::from_value(serde_json::json!({
            "id": id, "label": id, "cwd": cwd, "tabs": [{ "id": format!("{id}:t1"), "label": "t", "panes": panes }], "rollup": "idle", "order": 0, "worktree": worktree,
        }))
        .unwrap()
    }

    /// A board the stops change: `stop` takes an agent off it, unless it is one that won't stop.
    #[derive(Clone, Default)]
    struct Board {
        workspaces: Arc<Mutex<Vec<Workspace>>>,
        agents: Arc<Mutex<Vec<Agent>>>,
        stopped: Arc<Mutex<Vec<(String, StopMode)>>>,
        stubborn: Arc<Mutex<Vec<String>>>,
    }

    impl Board {
        fn now(&self) -> BoardNow {
            BoardNow {
                workspaces: self.workspaces.lock().unwrap().clone(),
                agents: self.agents.lock().unwrap().clone(),
                autos: None,
            }
        }

        fn stop(
            &self,
        ) -> impl FnMut(String, StopMode) -> std::future::Ready<Result<(), ApiError>> + use<>
        {
            let me = self.clone();
            move |id, mode| {
                if !me.stubborn.lock().unwrap().contains(&id) {
                    me.agents.lock().unwrap().retain(|x| x.id != id);
                }
                me.stopped.lock().unwrap().push((id, mode));
                std::future::ready(Ok(()))
            }
        }
    }

    struct Repo {
        _td: tempfile::TempDir,
        root: PathBuf,
    }

    impl Repo {
        fn new() -> Repo {
            let td = fixture();
            let root = td.path().to_path_buf();
            sh(&root, &["checkout", "-q", "-f", "main"]);
            std::fs::write(root.join(".gitignore"), ".env.local\nnode_modules/\n").unwrap();
            sh(&root, &["add", ".gitignore"]);
            sh(&root, &["commit", "-q", "-m", "ignore"]);
            Repo { _td: td, root }
        }

        fn add(&self, name: &str) -> PathBuf {
            let wt = self.root.parent().unwrap().join(format!(
                "{}-{name}",
                self.root.file_name().unwrap().to_string_lossy()
            ));
            sh(
                &self.root,
                &[
                    "worktree",
                    "add",
                    "-q",
                    "-b",
                    name,
                    wt.to_str().unwrap(),
                    "main",
                ],
            );
            wt
        }

        /// What `cleanup.plan` shows of a worktree and the user confirms: its row now and the agents in it.
        async fn confirm(&self, path: &Path, board: &Board) -> (CleanupExpect, CleanupDiscard) {
            let reg = remove::registration(&self.root, path, false)
                .await
                .unwrap()
                .expect("listed");
            let mut w = scan::final_facts(&self.root, &reg.record).await;
            let b = board.now();
            b.place(&self.root, &mut w);
            let agents = live_in(&b.workspaces, &b.agents, path)
                .into_iter()
                .map(|a| a.id.clone())
                .collect();
            let expect = CleanupExpect {
                head: w.head.clone(),
                branch: w.branch.clone(),
                unpushed: w.unpushed,
                agents: w.agents,
                workspace_id: w.workspace_id.clone(),
                pr: None,
                stale_before: None,
                automation_in_use: Some(w.automation_in_use),
                repo_root: w.repo_root.clone(),
            };
            (
                expect,
                CleanupDiscard {
                    dirty: w.dirty,
                    orphan_commits: w.orphan_commits,
                    locked: w.locked.is_some(),
                    missing: w.missing,
                    agents,
                },
            )
        }

        /// "Delete all" of one worktree as `delete` runs it, a workspace-less one: checked, then git.
        async fn delete(
            &self,
            path: &Path,
            confirmed: &(CleanupExpect, CleanupDiscard),
            board: &Board,
        ) -> Result<(), ApiError> {
            let (expect, d) = confirmed;
            let v = checked(
                "delete-all-test",
                &self.root,
                path,
                expect,
                d,
                false,
                || board.now(),
                board.stop(),
                Duration::from_millis(300),
            )
            .await?;
            match v.go {
                Go::Git => {
                    remove_git(&self.root, path, false, v.lock.is_some(), || {
                        remove::still_a_checkout(path)
                    })
                    .await
                }
                Go::Gone => Ok(()),
                other => panic!("{other:?}"),
            }
        }

        fn has_branch(&self, branch: &str) -> bool {
            std::process::Command::new("git")
                .args([
                    "rev-parse",
                    "--verify",
                    "-q",
                    &format!("refs/heads/{branch}"),
                ])
                .current_dir(&self.root)
                .status()
                .unwrap()
                .success()
        }

        async fn listed(&self, path: &Path) -> bool {
            remove::registration(&self.root, path, false)
                .await
                .unwrap()
                .is_some()
        }
    }

    /// Every state goes once confirmed: uncommitted changes and ignored files, commits not pushed
    /// (they stay on the kept branch), a detached HEAD's commit on no branch (lost), a lock (past
    /// it), an agent working in it (stopped first, its pane closed), and a folder already gone (only
    /// git's record).
    #[tokio::test]
    async fn delete_all_takes_every_state_it_was_confirmed_on() {
        let repo = Repo::new();
        let board = Board::default();

        let dirty = repo.add("da-dirty");
        std::fs::write(dirty.join("a.txt"), "changed\n").unwrap();
        std::fs::write(dirty.join("new.txt"), "x\n").unwrap();
        std::fs::write(dirty.join(".env.local"), "SECRET=1\n").unwrap();
        std::fs::create_dir_all(dirty.join("node_modules/pkg")).unwrap();
        std::fs::write(dirty.join("node_modules/pkg/index.js"), "x\n").unwrap();
        let (ignored_now, more) = ignored(&dirty).await;
        assert_eq!(
            (ignored_now, more),
            (
                Some(vec![".env.local".to_string(), "node_modules/".to_string()]),
                0
            ),
            "a file first, a folder ignored whole once"
        );
        let confirmed = repo.confirm(&dirty, &board).await;
        assert_eq!(confirmed.1.dirty, Some(2));
        repo.delete(&dirty, &confirmed, &board).await.unwrap();
        assert!(
            !dirty.exists() && !repo.listed(&dirty).await && repo.has_branch("da-dirty"),
            "changes and ignored files gone, the branch kept"
        );

        let ahead = repo.add("da-ahead");
        sh(&ahead, &["branch", "-q", "--set-upstream-to=main"]);
        std::fs::write(ahead.join("b.txt"), "b\n").unwrap();
        sh(&ahead, &["add", "b.txt"]);
        sh(&ahead, &["commit", "-q", "-m", "not pushed"]);
        let confirmed = repo.confirm(&ahead, &board).await;
        assert_eq!(confirmed.0.unpushed, Some(1));
        repo.delete(&ahead, &confirmed, &board).await.unwrap();
        assert!(
            !ahead.exists() && repo.has_branch("da-ahead"),
            "its commit stays on the branch"
        );

        let det = repo.root.parent().unwrap().join(format!(
            "{}-da-det",
            repo.root.file_name().unwrap().to_string_lossy()
        ));
        sh(
            &repo.root,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                det.to_str().unwrap(),
                "main",
            ],
        );
        std::fs::write(det.join("lone.txt"), "y\n").unwrap();
        sh(&det, &["add", "."]);
        sh(&det, &["commit", "-q", "-m", "lone"]);
        let confirmed = repo.confirm(&det, &board).await;
        assert!(confirmed.1.orphan_commits);
        repo.delete(&det, &confirmed, &board).await.unwrap();
        assert!(!det.exists() && !repo.listed(&det).await);

        let locked = repo.add("da-locked");
        sh(
            &repo.root,
            &[
                "worktree",
                "lock",
                "--reason",
                "external disk",
                locked.to_str().unwrap(),
            ],
        );
        let confirmed = repo.confirm(&locked, &board).await;
        assert!(confirmed.1.locked);
        repo.delete(&locked, &confirmed, &board).await.unwrap();
        assert!(
            !locked.exists() && !repo.listed(&locked).await,
            "past its lock"
        );

        let busy = repo.add("da-busy");
        board.agents.lock().unwrap().push(agent(
            "term_7",
            "kanban",
            "w7",
            &busy.join("src").display().to_string(),
            "working",
        ));
        let confirmed = repo.confirm(&busy, &board).await;
        assert_eq!(confirmed.1.agents, vec!["term_7".to_string()]);
        // What it writes until it stops goes with it.
        std::fs::write(busy.join("written-meanwhile.txt"), "x\n").unwrap();
        repo.delete(&busy, &confirmed, &board).await.unwrap();
        assert_eq!(
            *board.stopped.lock().unwrap(),
            vec![("term_7".to_string(), StopMode::ClosePane)],
            "stopped first"
        );
        assert!(!busy.exists());

        let gone = repo.add("da-gone");
        std::fs::remove_dir_all(&gone).unwrap();
        let (_, d) = repo.confirm(&gone, &board).await;
        assert!(d.missing);
        forget(
            &repo.root,
            &gone,
            false,
            &d,
            || board.now(),
            board.stop(),
            Duration::from_millis(300),
        )
        .await
        .unwrap();
        assert!(
            !repo.listed(&gone).await && repo.has_branch("da-gone"),
            "only git's record went"
        );
    }

    /// What was not confirmed is not deleted: a commit since, more uncommitted changes, an agent that
    /// came in (and nobody is stopped then), a lock since, an agent that does not stop, a folder back
    /// where one was gone. A repository's main checkout and a folder that is no linked worktree never go.
    #[tokio::test]
    async fn delete_all_refuses_what_changed_since_the_confirmation() {
        let repo = Repo::new();
        let board = Board::default();
        let wt = repo.add("dc-wt");
        std::fs::write(wt.join("wip.txt"), "1\n").unwrap();
        let confirmed = repo.confirm(&wt, &board).await;

        // More uncommitted changes than confirmed.
        std::fs::write(wt.join("more.txt"), "2\n").unwrap();
        let err = repo.delete(&wt, &confirmed, &board).await.unwrap_err();
        assert_eq!(err.code, "worktree_changed");
        assert!(
            err.message
                .contains("2 uncommitted changes now (1 when you confirmed)"),
            "{}",
            err.message
        );
        std::fs::remove_file(wt.join("more.txt")).unwrap();

        // An agent came in: refused, and nobody was stopped.
        board.agents.lock().unwrap().push(agent(
            "term_9",
            "gobump",
            "w9",
            &wt.display().to_string(),
            "idle",
        ));
        let err = repo.delete(&wt, &confirmed, &board).await.unwrap_err();
        assert!(
            err.code == "worktree_changed" && err.message.contains("agent gobump is in it now"),
            "{}",
            err.message
        );
        assert!(board.stopped.lock().unwrap().is_empty());

        // Confirmed with it, but it does not stop: `busy`, the worktree stays.
        let with_agent = repo.confirm(&wt, &board).await;
        board.stubborn.lock().unwrap().push("term_9".into());
        let err = repo.delete(&wt, &with_agent, &board).await.unwrap_err();
        assert!(
            err.code == "busy" && err.message.contains("gobump still runs"),
            "{}",
            err.message
        );
        board.agents.lock().unwrap().clear();

        // Locked since.
        sh(&repo.root, &["worktree", "lock", wt.to_str().unwrap()]);
        let err = repo.delete(&wt, &confirmed, &board).await.unwrap_err();
        assert!(err.message.contains("it is locked now"), "{}", err.message);
        sh(&repo.root, &["worktree", "unlock", wt.to_str().unwrap()]);

        // A commit since: its HEAD moved.
        sh(&wt, &["add", "wip.txt"]);
        sh(&wt, &["commit", "-q", "-m", "wip"]);
        let err = repo.delete(&wt, &confirmed, &board).await.unwrap_err();
        assert!(
            err.code == "worktree_changed" && err.message.contains("HEAD moved"),
            "{}",
            err.message
        );
        assert!(
            wt.join("wip.txt").exists() && repo.listed(&wt).await,
            "everything refused left it whole"
        );

        // Confirmed as gone, back since (a disk mounted again): never deleted, not even its record.
        let gone = repo.add("dc-gone");
        let away = gone.with_extension("away");
        std::fs::rename(&gone, &away).unwrap();
        let (_, d) = repo.confirm(&gone, &board).await;
        std::fs::rename(&away, &gone).unwrap();
        let err = forget(
            &repo.root,
            &gone,
            false,
            &d,
            || board.now(),
            board.stop(),
            Duration::from_millis(300),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "not_missing");
        assert!(gone.join("a.txt").exists() && repo.listed(&gone).await);

        // Never the main checkout, never a folder that is no linked worktree.
        let err = checked(
            "delete-all-test",
            &repo.root,
            &repo.root,
            &confirmed.0,
            &confirmed.1,
            false,
            || board.now(),
            board.stop(),
            Duration::ZERO,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "not_git_repo");
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(
            checkout_root(plain.path(), None).await.unwrap_err().code,
            "not_git_repo"
        );
        let err = checkout_root(&wt, Some(plain.path())).await.unwrap_err();
        assert!(
            err.code == "worktree_changed" && err.message.contains("where the page listed it"),
            "{}",
            err.message
        );
        assert!(same_path(
            &checkout_root(&wt, Some(&repo.root)).await.unwrap(),
            &repo.root
        ));
    }

    /// What a confirmed agent writes until it stops goes with its worktree only while it still runs
    /// there: one that ended or was marked done before its worktree's turn leaves later edits nobody
    /// confirmed losing, so those refuse (and nobody is stopped); one that still runs is stopped
    /// and its writes go.
    #[tokio::test]
    async fn changes_go_with_a_confirmed_agent_only_while_it_still_runs_there() {
        let repo = Repo::new();
        for how in ["ended", "parked", "runs"] {
            let board = Board::default();
            let wt = repo.add(&format!("dw-{how}"));
            board.agents.lock().unwrap().push(agent(
                "term_5",
                "gobump",
                "w5",
                &wt.display().to_string(),
                "working",
            ));
            let confirmed = repo.confirm(&wt, &board).await;
            assert_eq!(
                (confirmed.1.agents.as_slice(), confirmed.1.dirty),
                (["term_5".to_string()].as_slice(), Some(0))
            );
            match how {
                "ended" => board.agents.lock().unwrap().clear(),
                "parked" => {
                    board.agents.lock().unwrap()[0].parked = Some(
                        serde_json::from_value(
                            serde_json::json!({ "at": 1, "sessionFile": "/s.jsonl" }),
                        )
                        .unwrap(),
                    )
                }
                _ => {}
            }
            std::fs::write(wt.join("edited-since.txt"), "mine\n").unwrap();
            let result = repo.delete(&wt, &confirmed, &board).await;
            if how == "runs" {
                result.unwrap();
                assert!(!wt.exists(), "its writes went with it");
                assert_eq!(board.stopped.lock().unwrap().len(), 1, "stopped first");
                continue;
            }
            let err = result.unwrap_err();
            assert!(
                err.code == "worktree_changed"
                    && err
                        .message
                        .contains("1 uncommitted change now (0 when you confirmed)"),
                "{how}: {}",
                err.message
            );
            assert!(
                board.stopped.lock().unwrap().is_empty(),
                "{how}: nobody stopped"
            );
            assert!(
                wt.join("edited-since.txt").exists() && repo.listed(&wt).await,
                "{how}: the edit and the worktree stay"
            );
        }
    }

    /// An agent alone in a primary workspace linked worktrees are grouped under exits (closing its
    /// pane would close the group); anywhere else its pane closes.
    #[test]
    fn an_agent_stops_without_closing_a_workspace_group() {
        let primary = workspace("w1", "/r", None, 1);
        let linked = workspace(
            "w2",
            "/wt/a",
            Some(serde_json::json!({ "path": "/wt/a", "primaryWorkspaceId": "w1" })),
            1,
        );
        let board = |workspaces: Vec<Workspace>| BoardNow {
            workspaces,
            agents: Vec::new(),
            autos: None,
        };
        let in_primary = agent("a1", "a", "w1", "/wt/a/sub", "working");
        assert_eq!(
            stop_mode(&board(vec![primary.clone(), linked.clone()]), &in_primary),
            StopMode::Exit
        );
        assert_eq!(
            stop_mode(
                &board(vec![workspace("w1", "/r", None, 2), linked.clone()]),
                &in_primary
            ),
            StopMode::ClosePane,
            "another pane keeps the group"
        );
        assert_eq!(
            stop_mode(&board(vec![primary.clone()]), &in_primary),
            StopMode::ClosePane,
            "nothing grouped under it"
        );
        assert_eq!(
            stop_mode(
                &board(vec![primary, linked]),
                &agent("a2", "b", "w2", "/wt/a", "working")
            ),
            StopMode::ClosePane
        );
    }

    /// A path only named like a folder a prune sets aside is the user's: a change to a file git
    /// tracks under `.teleflock-pruning.notes/`, a new one staged there, and an untracked folder
    /// so named that no ledger lists are uncommitted changes, which Delete all confirms, and one
    /// more since refuses it with nothing deleted. Only the untracked folder the daemon's ledger
    /// lists as set aside in that worktree, still that folder, is no change of the user's.
    #[tokio::test]
    async fn changes_named_like_a_folder_set_aside_are_confirmed() {
        use crate::ops::cleanup::{aside, delete, prune};
        let repo = Repo::new();
        let board = Board::default();
        let notes = ".teleflock-pruning.notes";
        std::fs::create_dir_all(repo.root.join(notes)).unwrap();
        std::fs::write(repo.root.join(notes).join("x"), "1\n").unwrap();
        sh(&repo.root, &["add", "--", ".teleflock-pruning.notes/x"]);
        sh(&repo.root, &["commit", "-q", "-m", "notes"]);
        let wt = repo.add("da-notes");
        std::fs::write(wt.join(notes).join("x"), "2\n").unwrap();
        std::fs::write(wt.join(notes).join("new"), "new\n").unwrap();
        sh(&wt, &["add", "--", ".teleflock-pruning.notes/new"]);
        let stray = wt.join(".teleflock-pruning.target.0badc0de");
        std::fs::create_dir_all(&stray).unwrap();
        std::fs::write(stray.join("y"), "y\n").unwrap();
        // What a prune set aside here, as the daemon's ledger lists it.
        let name = aside::name_for("node_modules");
        let set = wt.join(&name);
        std::fs::create_dir_all(set.join("pkg")).unwrap();
        std::fs::write(set.join("pkg/i.js"), "x\n").unwrap();
        let id = delete::id_of(&set, &std::fs::symlink_metadata(&set).unwrap()).unwrap();
        let tomb = aside::Tomb {
            worktree: std::fs::canonicalize(&wt).unwrap().display().to_string(),
            path: "node_modules".into(),
            name,
            id,
            at: 1,
            bytes: 2,
            rebuild: None,
        };
        prune::daemon_ledger().add(tomb).unwrap();

        let confirmed = repo.confirm(&wt, &board).await;
        assert_eq!(
            confirmed.1.dirty,
            Some(3),
            "the tracked file changed, the new one staged, the folder only named like one"
        );
        std::fs::write(wt.join(notes).join("later"), "later\n").unwrap();
        let err = repo.delete(&wt, &confirmed, &board).await.unwrap_err();
        assert!(
            err.code == "worktree_changed"
                && err
                    .message
                    .contains("4 uncommitted changes now (3 when you confirmed)"),
            "{}",
            err.message
        );
        assert!(
            wt.join(notes).join("later").exists() && repo.listed(&wt).await,
            "nothing deleted"
        );
        let again = repo.confirm(&wt, &board).await;
        assert_eq!(again.1.dirty, Some(4));
        repo.delete(&wt, &again, &board).await.unwrap();
        assert!(!wt.exists() && !repo.listed(&wt).await);
    }
}
