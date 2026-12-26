//! `worktree.*` methods: herdr worktrees (linked git checkouts opened as workspaces).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::Duration;

use serde_json::Value;
use tf_proto::{
    ApiError, Empty, HostMethod, WorktreeCreateParams, WorktreeCreated, WorktreeEntry, WorktreeList, WorktreeRemoveParams,
};

use crate::clients::ClientHandle;
use crate::ops::fs::resolve_path;
use crate::ops::git;
use crate::ops::workspace::{existing_dir, map_herdr};
use crate::ops::{to_value, Ctx};

/// Per-worktree budget for the dirty count in `worktree.list`.
const DIRTY_BUDGET: Duration = Duration::from_secs(2);
const QUICK: Duration = Duration::from_secs(10);
/// Budget for `git worktree remove`: it deletes the whole checkout (a `node_modules` tree on a slow
/// disk takes a while, and a killed git leaves half a checkout), within the app's 30 s request timeout.
pub(crate) const REMOVE_CHECKOUT: Duration = Duration::from_secs(25);
/// Budget for fetching a new branch's remote base; past it the worktree forks from the ref as
/// is. Short: `worktree.create` (fetch + herdr checkout + agent start) must answer well within
/// the app's 30 s request timeout even when the remote silently drops traffic (ssh also gets
/// `ConnectTimeout=5`).
const FETCH_BASE: Duration = Duration::from_secs(8);
/// Attempts at dropping the base upstream (parallel creations contend for `.git/config.lock`).
const UPSTREAM_ATTEMPTS: u32 = 4;

/// One worktree creation per repository at a time ([`RepoGate`]), by canonical git common dir.
static CREATE_GATES: LazyLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(Default::default);

/// Held around herdr's `worktree.create` (`git worktree add -b`) until the new branch's upstream is
/// dropped: parallel creations in one repository race on `.git/config.lock` (a branch forked from
/// `origin/main` gets its upstream written there) and the loser fails after making its branch. One
/// gate per repository, keyed by its canonical git common dir (its main checkout and linked worktrees
/// share it); other repositories never wait, and neither the base's fetch before it nor the agent's
/// start after it is held. It notes whether the branch existed, so a failed creation takes back the
/// branch it made ([`RepoGate::failed`]).
pub(crate) struct RepoGate {
    _held: tokio::sync::OwnedMutexGuard<()>,
    root: PathBuf,
    branch: String,
    /// The branch did not exist when the creation began: it may make it.
    new_branch: bool,
    /// The commit a new branch starts at (its base, resolved before the creation).
    base_tip: Option<String>,
}

impl RepoGate {
    pub(crate) async fn enter(root: &Path, branch: &str, base: Option<&str>) -> Self {
        let key = common_dir(root).await;
        let gate = {
            let mut gates = CREATE_GATES.lock().unwrap_or_else(PoisonError::into_inner);
            // Gates nobody holds or waits for (only the map has them) go.
            gates.retain(|_, g| Arc::strong_count(g) > 1);
            gates.entry(key).or_default().clone()
        };
        let held = gate.lock_owned().await;
        let new_branch = !ref_exists(root, &format!("refs/heads/{branch}")).await;
        let base_tip = match base {
            Some(b) if new_branch => commit_of(root, b).await,
            _ => None,
        };
        Self { _held: held, root: root.to_path_buf(), branch: branch.to_string(), new_branch, base_tip }
    }

    /// The creation failed: a branch it made (git makes the branch before it adds the worktree)
    /// goes again, so a retry doesn't meet `branch_exists`: only one that did not exist before, that
    /// no worktree has checked out and that still points where it was made from.
    pub(crate) async fn failed(&self) {
        if !self.new_branch {
            return;
        }
        let full = format!("refs/heads/{}", self.branch);
        let Some(tip) = commit_of(&self.root, &full).await else { return };
        if self.base_tip.as_ref().is_some_and(|b| *b != tip) {
            return;
        }
        let listed = git::git(&self.root, &["worktree", "list", "--porcelain"], QUICK).await;
        let used = listed.map_or(true, |o| !o.ok() || o.stdout_str().lines().any(|l| l == format!("branch {full}")));
        if used {
            return;
        }
        match git::git(&self.root, &["branch", "-D", &self.branch], QUICK).await {
            Ok(o) if o.ok() => tracing::info!(branch = %self.branch, "removed the branch a failed worktree creation made"),
            Ok(o) => tracing::warn!(branch = %self.branch, "could not remove the branch a failed worktree creation made: {}", o.message()),
            Err(e) => tracing::warn!(branch = %self.branch, "could not remove the branch a failed worktree creation made: {}", e.message),
        }
    }
}

/// The commit `r` names, if any.
async fn commit_of(root: &Path, r: &str) -> Option<String> {
    let o = git::git(root, &["rev-parse", "-q", "--verify", &format!("{r}^{{commit}}")], QUICK).await.ok()?;
    o.ok().then(|| o.line())
}

/// The repository's git common dir, canonical: the same for its main checkout and every linked
/// worktree (the checkout itself when git can't tell, e.g. an untrusted repository).
async fn common_dir(root: &Path) -> PathBuf {
    let dir = git::git(root, &["rev-parse", "--path-format=absolute", "--git-common-dir"], QUICK)
        .await
        .ok()
        .filter(|o| o.ok())
        .map(|o| PathBuf::from(o.line()))
        .unwrap_or_else(|| root.to_path_buf());
    tokio::fs::canonicalize(&dir).await.unwrap_or(dir)
}

pub async fn handle(ctx: &Ctx, req: HostMethod, _client: &ClientHandle) -> Result<Value, ApiError> {
    match req {
        HostMethod::WorktreeListReq(p) => to_value(list(ctx, &p.cwd).await?),
        HostMethod::WorktreeCreate(p) => to_value(create(ctx, p).await?),
        HostMethod::WorktreeRemove(p) => to_value(remove(ctx, &p).await?),
        other => Err(ApiError::new("unknown_method", format!("{} is not a worktree method", other.name()))),
    }
}

pub async fn list(ctx: &Ctx, cwd: &str) -> Result<WorktreeList, ApiError> {
    let cwd = existing_dir(cwd)?;
    let listed = ctx.herdr.worktree_list(&tf_herdr::WorktreeScope::Cwd(cwd), false).await.map_err(map_herdr)?;
    let root = PathBuf::from(&listed.source.repo_root);
    let heads: HashMap<String, String> = match git::git(&root, &["worktree", "list", "--porcelain"], QUICK).await {
        Ok(o) if o.ok() => git::parse_worktree_porcelain(&o.stdout_str())
            .into_iter()
            .filter_map(|w| w.head.map(|h| (normalize_key(&w.path), h.chars().take(7).collect())))
            .collect(),
        _ => HashMap::new(),
    };
    let mut set = tokio::task::JoinSet::new();
    for (i, w) in listed.worktrees.iter().enumerate() {
        if w.is_bare || w.is_prunable {
            continue;
        }
        let path = PathBuf::from(&w.path);
        set.spawn(async move { (i, git::dirty_count(&path, DIRTY_BUDGET).await) });
    }
    let mut dirty: HashMap<usize, u32> = HashMap::new();
    while let Some(r) = set.join_next().await {
        if let Ok((i, Some(n))) = r {
            dirty.insert(i, n);
        }
    }
    let worktrees = listed
        .worktrees
        .iter()
        .enumerate()
        .map(|(i, w)| WorktreeEntry {
            head: heads.get(&normalize_key(&w.path)).cloned(),
            path: w.path.clone(),
            branch: w.branch.clone(),
            primary: !w.is_linked_worktree,
            workspace_id: w.open_workspace_id.clone(),
            dirty: dirty.get(&i).copied(),
        })
        .collect();
    Ok(WorktreeList { worktrees })
}

fn normalize_key(p: &str) -> String {
    Path::new(p).components().collect::<PathBuf>().display().to_string()
}

/// How the requested branch maps onto herdr's `worktree.create` (which checks out an
/// existing local branch, or creates `branch` from `base`).
#[derive(Debug, PartialEq)]
pub(crate) struct BranchPlan {
    pub branch: String,
    pub base: Option<String>,
    /// A new branch forked from a remote-tracking base (`origin/main`): fetched first, and the
    /// upstream git gives it (`branch.autoSetupMerge`) is dropped after creation.
    pub from_remote: bool,
}

async fn ref_exists(root: &Path, r: &str) -> bool {
    git::git(root, &["rev-parse", "-q", "--verify", &format!("{r}^{{commit}}")], QUICK).await.map(|o| o.ok()).unwrap_or(false)
}

/// The branch half of [`checkout`], before herdr runs (automations' tests make worktrees with it).
pub(crate) async fn plan_branch(root: &Path, p: &WorktreeCreateParams) -> Result<BranchPlan, ApiError> {
    let branch = p.branch.trim();
    if branch.is_empty() {
        return Err(ApiError::new("invalid_params", "branch is empty"));
    }
    let local = ref_exists(root, &format!("refs/heads/{branch}")).await;
    if p.existing {
        if local {
            return Ok(BranchPlan { branch: branch.to_string(), base: None, from_remote: false });
        }
        // A remote branch (`origin/x`, or `x` that only exists on origin): create the local
        // tracking branch from it.
        let remotes = git::git(root, &["remote"], QUICK).await.map(|o| o.stdout_str()).unwrap_or_default();
        for remote in remotes.lines().filter(|r| !r.is_empty()) {
            if let Some(short) = branch.strip_prefix(&format!("{remote}/"))
                && ref_exists(root, &format!("refs/remotes/{branch}")).await {
                    if ref_exists(root, &format!("refs/heads/{short}")).await {
                        return Ok(BranchPlan { branch: short.to_string(), base: None, from_remote: false });
                    }
                    return Ok(BranchPlan { branch: short.to_string(), base: Some(branch.to_string()), from_remote: false });
                }
        }
        for remote in ["origin"].into_iter().chain(remotes.lines().filter(|r| !r.is_empty() && *r != "origin")) {
            let full = format!("{remote}/{branch}");
            if ref_exists(root, &format!("refs/remotes/{full}")).await {
                return Ok(BranchPlan { branch: branch.to_string(), base: Some(full), from_remote: false });
            }
        }
        return Err(ApiError::new("not_found", format!("branch `{branch}` does not exist")).with_hint("Pick an existing branch, or create a new one."));
    }
    let valid = git::git(root, &["check-ref-format", "--branch", branch], QUICK).await?;
    if !valid.ok() {
        return Err(ApiError::new("invalid_params", format!("`{branch}` is not a valid branch name")));
    }
    if local {
        return Err(ApiError::new("branch_exists", format!("branch `{branch}` already exists"))
            .with_hint("Choose “existing branch” to check it out, or pick a new name."));
    }
    // Untouched base: what `git.branches` reports as `defaultBase` (`origin/<default>`), not
    // herdr's default (HEAD of the main checkout: often a local `main` far behind the remote).
    let base = match p.base.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        Some(b) => Some(b.to_string()),
        None => git::default_branch(root).await.map(|d| d.base),
    };
    let remote = match &base {
        Some(b) => git::remote_tracking(root, b).await,
        None => None,
    };
    // Best effort: offline (or a remote that wants credentials) must not block creation.
    if let (Some(b), Some((remote, name))) = (&base, &remote)
        && let Err(e) = git::fetch_branch(root, remote, name, FETCH_BASE).await {
            tracing::warn!(base = %b, root = %root.display(), "could not fetch the worktree base, forking from the local ref: {e}");
        }
    if let Some(b) = &base
        && !ref_exists(root, b).await {
            return Err(ApiError::new("invalid_params", format!("base ref `{b}` does not exist")));
        }
    Ok(BranchPlan { branch: branch.to_string(), base, from_remote: remote.is_some() })
}

/// git can make a branch created from a remote-tracking ref track it (`branch.autoSetupMerge`:
/// `git branch` does by default; `git worktree add -b` with `--track`, or depending on the git
/// version and config): `feat/x` forked from `origin/main` would then `git push` into main and
/// count ahead/behind against it. Drops that upstream (only that one), retrying while parallel
/// creations hold `.git/config.lock`, and verifies it is gone. Should it stay, `git.push` still
/// publishes `feat/x` under its own name (it never pushes to an upstream of another name).
async fn drop_base_upstream(root: &Path, branch: &str, base: &str) {
    let tracks_base = || async {
        let up = git::git(root, &["for-each-ref", "--format=%(upstream:short)", &format!("refs/heads/{branch}")], QUICK).await;
        up.is_ok_and(|o| o.ok() && o.line() == base)
    };
    let mut last = String::new();
    for attempt in 0..UPSTREAM_ATTEMPTS {
        if !tracks_base().await {
            return;
        }
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(150 * u64::from(attempt))).await;
        }
        last = match git::git(root, &["branch", "--unset-upstream", branch], QUICK).await {
            Ok(o) if o.ok() => continue,
            Ok(o) => o.message(),
            Err(e) => e.message,
        };
    }
    if tracks_base().await {
        tracing::warn!(branch, "could not drop the upstream {base}: {last}");
    }
}

pub async fn create(ctx: &Ctx, p: WorktreeCreateParams) -> Result<WorktreeCreated, ApiError> {
    let (created, root_pane) = checkout(ctx, &p).await?;
    let WorktreeCreated { workspace_id, path: checkout, branch, .. } = created;
    let agent = match &p.agent {
        Some(spec) => {
            let target = crate::ops::agent::LaunchPane::New(root_pane);
            match crate::ops::agent::start_agent(ctx, target, spec, None).await {
                Ok(started) => Some(started),
                Err(mut e) => {
                    e.hint = Some(format!(
                        "The worktree was created at {checkout} (workspace {workspace_id}), but the agent did not start{}. Start one from the workspace.",
                        e.hint.as_deref().map(|h| format!(": {h}")).unwrap_or_default()
                    ));
                    return Err(e);
                }
            }
        }
        None => None,
    };
    Ok(WorktreeCreated { workspace_id, path: checkout, branch, agent })
}

/// The worktree part of `worktree.create` (`p.agent` is not looked at): the new checkout opened
/// as a workspace, and that workspace's root pane (an idle shell).
pub(crate) async fn checkout(ctx: &Ctx, p: &WorktreeCreateParams) -> Result<(WorktreeCreated, String), ApiError> {
    let cwd = existing_dir(&p.cwd)?;
    let root = match git::toplevel(Path::new(&cwd)).await {
        Ok(r) => r,
        Err(e) if e.code == "permission_denied" && p.trust => PathBuf::from(&cwd),
        Err(e) if e.code == "permission_denied" => {
            return Err(ApiError::new("untrusted_repo", e.message).with_hint(
                "This repository is owned by another user. Retry with “Trust repository” (applies safe.directory to this command only).",
            ));
        }
        Err(e) if e.code == "not_found" => {
            return Err(ApiError::new("not_git_repo", e.message).with_hint("Pick a folder inside a git repository."));
        }
        Err(e) => return Err(e),
    };
    // Untrusted repos cannot be inspected with plain git; let herdr do the work then (an absent
    // base is herdr's HEAD there: no default base, no fetch).
    let plan = if p.trust && !git::git(&root, &["rev-parse", "--git-dir"], QUICK).await.map(|o| o.ok()).unwrap_or(false) {
        BranchPlan { branch: p.branch.trim().to_string(), base: p.base.clone(), from_remote: false }
    } else {
        plan_branch(&root, p).await?
    };
    let path = match p.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Some(resolve_path(s)?.display().to_string()),
        None => None,
    };
    let mut req = tf_herdr::WorktreeCreate::new(tf_herdr::WorktreeScope::Cwd(cwd));
    req.branch = Some(plan.branch.clone());
    req.base = plan.base.clone();
    req.path = path;
    req.label = p.label.as_ref().map(|l| l.trim().to_string()).filter(|l| !l.is_empty());
    req.focus = false;
    req.trust_repository = p.trust;
    // This repository's creations one at a time, from here until the upstream is dropped below.
    let gate = RepoGate::enter(&root, &plan.branch, plan.base.as_deref()).await;
    let before = crate::ops::workspace::close::workspace_ids(ctx).await;
    let created = match ctx.herdr.worktree_create(&req).await {
        Ok(created) => created,
        Err(e) => {
            gate.failed().await;
            return Err(map_herdr(e));
        }
    };
    // herdr opens the repository's main checkout with it when none is open: nobody asked for that.
    if let (Some(before), Some(wt)) = (before, &created.workspace.worktree) {
        crate::ops::workspace::close::drop_opened_main_checkout(ctx, before, wt.repo_key.clone());
    }
    ctx.state.refresh();

    let workspace_id = created.workspace.workspace_id.clone();
    let checkout = created
        .workspace
        .worktree
        .as_ref()
        .map(|w| w.checkout_path.clone())
        .unwrap_or_else(|| created.worktree.path.clone());
    let branch = created.worktree.branch.clone().unwrap_or(plan.branch);
    if plan.from_remote
        && let Some(base) = &plan.base {
            drop_base_upstream(&root, &branch, base).await;
        }
    Ok((WorktreeCreated { workspace_id, path: checkout, branch, agent: None }, created.root_pane.pane_id))
}

pub async fn remove(ctx: &Ctx, p: &WorktreeRemoveParams) -> Result<Empty, ApiError> {
    let by_path = p.path.as_deref().map(str::trim).filter(|s| !s.is_empty());
    match (p.workspace_id.trim(), by_path) {
        ("", Some(path)) => remove_path(ctx, path, p.force, p.trust, None).await?,
        ("", None) => return Err(ApiError::new("invalid_params", "worktree.remove needs a workspaceId or a path")),
        (workspace_id, _) => {
            let path = ctx.state.snapshot().workspaces.into_iter().find(|w| w.id == workspace_id).and_then(|w| w.worktree).map(|t| PathBuf::from(t.path));
            ctx.herdr.worktree_remove(workspace_id, p.force, p.trust).await.map_err(map_herdr)?;
            if let Some(path) = path {
                ctx.state.drop_parked_where(|r| crate::state::parked::ran_in(r, &path, |other| same_path(Path::new(other), &path)));
            }
        }
    }
    ctx.state.refresh();
    Ok(Empty {})
}

/// `worktree.remove {path}`: a linked worktree no herdr workspace holds, a parked agent's (Mark done
/// closed its workspace). A workspace that holds it after all (reopened since) goes through herdr
/// as usual. Afterwards the parked cards that ran in it leave the board (their sessions stay in
/// Past sessions). `root`: its repository's main worktree when the caller knows it (a folder
/// already gone is found there), else the parked record's.
pub(crate) async fn remove_path(ctx: &Ctx, path: &str, force: bool, trust: bool, root: Option<&Path>) -> Result<(), ApiError> {
    let path = resolve_path(path)?;
    let same = |other: &str| same_path(Path::new(other), &path);
    let held = ctx.state.snapshot().workspaces.into_iter().find(|w| w.worktree.as_ref().is_some_and(|t| same(&t.path)));
    if let Some(ws) = held {
        ctx.herdr.worktree_remove(&ws.id, force, trust).await.map_err(map_herdr)?;
    } else {
        let root = root.map(Path::to_path_buf).or_else(|| {
            ctx.state.parked_all().into_iter().find_map(|r| r.worktree.filter(|w| same(&w.path)).map(|w| PathBuf::from(w.repo_root)))
        });
        remove_checkout(&path, root.as_deref(), force, trust).await?;
    }
    ctx.state.drop_parked_where(|r| crate::state::parked::ran_in(r, &path, same));
    tracing::info!(path = %path.display(), force, "removed worktree by path");
    Ok(())
}

/// Same folder: canonical paths when both exist, else the lexically normalized ones.
pub(crate) fn same_path(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => normalize_key(&a.display().to_string()) == normalize_key(&b.display().to_string()),
    }
}

/// Removes the linked worktree at `path` with git, the way herdr's `worktree.remove` does for a
/// workspace. Only a linked worktree of its repository qualifies (never the main checkout). A
/// folder that is already gone counts as removed: only its own registration is dropped (`git
/// worktree remove` from `repo_root`, refused when it is locked), never another missing worktree's.
/// Errors: `untrusted_repo` (retry with `trust`), `dirty_worktree` (retry with `force`),
/// `not_git_repo`.
pub(crate) async fn remove_checkout(path: &Path, repo_root: Option<&Path>, force: bool, trust: bool) -> Result<(), ApiError> {
    let git_args = |args: &[&str]| -> Vec<String> {
        let trusting = if trust { vec!["-c", "safe.directory=*"] } else { vec![] };
        trusting.into_iter().chain(args.iter().copied()).map(str::to_string).collect()
    };
    if !path.exists() {
        // Not `git worktree prune`: that drops every missing worktree of the repository, a checkout
        // on an unmounted disk included.
        let Some(root) = repo_root.filter(|r| r.is_dir()) else { return Ok(()) };
        let listed = git::git(root, &git_args(&["worktree", "list", "--porcelain"])[..], QUICK).await?;
        if !listed.ok() {
            let err = remove_failure(&listed.message());
            // the repository is gone too: nothing is registered anywhere
            return if err.code == "not_git_repo" { Ok(()) } else { Err(err) };
        }
        let entries = git::parse_worktree_porcelain(&listed.stdout_str());
        let Some(wt) = entries.iter().skip(1).find(|w| same_path(Path::new(&w.path), path)) else { return Ok(()) };
        // for a missing folder git skips the clean check and deletes only `.git/worktrees/<id>`
        let out = git::git(root, &git_args(&["worktree", "remove", wt.path.as_str()])[..], QUICK).await?;
        return if out.ok() { Ok(()) } else { Err(remove_failure(&out.message())) };
    }
    let listed = git::git(path, &git_args(&["worktree", "list", "--porcelain"])[..], QUICK).await?;
    if !listed.ok() {
        return Err(remove_failure(&listed.message()));
    }
    let entries = git::parse_worktree_porcelain(&listed.stdout_str());
    let linked = entries.iter().skip(1).any(|w| same_path(Path::new(&w.path), path));
    let Some(main) = entries.first().filter(|_| linked) else {
        return Err(ApiError::new("not_git_repo", format!("{} is not a linked git worktree", path.display()))
            .with_hint("Only linked worktrees are removed this way, never a repository's main checkout."));
    };
    let target = path.display().to_string();
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(target.as_str());
    let out = git::git(Path::new(&main.path), &git_args(&args)[..], REMOVE_CHECKOUT).await?;
    if out.ok() { Ok(()) } else { Err(remove_failure(&out.message())) }
}

/// `git worktree remove [--force]` of the linked worktree at `path`, from the main worktree
/// `main`, for a caller that read its facts right before (Cleanup's final check): no reads of its
/// own, only `guard` (synchronous, the last look before git runs). git has `within` for it.
pub(crate) async fn remove_registered(
    path: &Path,
    main: &Path,
    force: bool,
    trust: bool,
    within: Duration,
    guard: impl FnOnce() -> Result<(), ApiError>,
) -> Result<(), ApiError> {
    let target = path.display().to_string();
    let mut args = if trust { vec!["-c", "safe.directory=*"] } else { vec![] };
    args.extend(["worktree", "remove"]);
    if force {
        args.push("--force");
    }
    args.push(target.as_str());
    guard()?;
    let out = git::git(main, &args, within).await?;
    if out.ok() { Ok(()) } else { Err(remove_failure(&out.message())) }
}

/// git's `worktree list|remove` failures with the codes and hints herdr's are mapped to.
pub(crate) fn remove_failure(msg: &str) -> ApiError {
    let lower = msg.to_lowercase();
    let clean = msg.trim().trim_start_matches("fatal: ").trim().to_string();
    if lower.contains("dubious ownership") {
        ApiError::new("untrusted_repo", clean).with_hint(
            "This repository is owned by another user. Retry with “Trust repository” (applies safe.directory to this command only; your git config is not changed).",
        )
    } else if lower.contains("modified or untracked files") || lower.contains("use --force") {
        ApiError::new("dirty_worktree", clean)
            .with_hint("The worktree has uncommitted or untracked files. Remove it with “force” to discard them (the branch is kept).")
    } else if lower.contains("not a git repository") {
        ApiError::new("not_git_repo", clean).with_hint("The folder is no longer a git checkout.")
    } else {
        ApiError::new("git_error", clean)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::git::tests::{fixture, sh};

    fn params(branch: &str, existing: bool, base: Option<&str>) -> WorktreeCreateParams {
        WorktreeCreateParams {
            cwd: String::new(),
            branch: branch.into(),
            base: base.map(str::to_string),
            path: None,
            label: None,
            existing,
            trust: false,
            agent: None,
        }
    }

    #[tokio::test]
    async fn branch_planning() {
        let td = fixture();
        let root = td.path();
        // a fake remote-tracking branch
        sh(root, &["update-ref", "refs/remotes/origin/remote-only", "main"]);
        sh(root, &["remote", "add", "origin", "https://example.invalid/x.git"]);

        let plan = |branch: &str, base: Option<&str>| BranchPlan { branch: branch.into(), base: base.map(str::to_string), from_remote: false };
        assert_eq!(plan_branch(root, &params("feat", true, None)).await.unwrap(), plan("feat", None));
        assert_eq!(plan_branch(root, &params("remote-only", true, None)).await.unwrap(), plan("remote-only", Some("origin/remote-only")));
        assert_eq!(plan_branch(root, &params("origin/remote-only", true, None)).await.unwrap(), plan("remote-only", Some("origin/remote-only")));
        assert_eq!(plan_branch(root, &params("nope", true, None)).await.unwrap_err().code, "not_found");
        assert_eq!(plan_branch(root, &params("feat", false, None)).await.unwrap_err().code, "branch_exists");
        assert_eq!(plan_branch(root, &params("bad..name", false, None)).await.unwrap_err().code, "invalid_params");
        assert_eq!(plan_branch(root, &params("new/x", false, Some("nosuchref"))).await.unwrap_err().code, "invalid_params");
        assert_eq!(plan_branch(root, &params("new/x", false, Some("main"))).await.unwrap(), plan("new/x", Some("main")));
        // no `origin/main`: the default base is the local default branch (no fetch)
        assert_eq!(plan_branch(root, &params("new/x", false, None)).await.unwrap(), plan("new/x", Some("main")));
    }

    fn git_out(dir: &Path, args: &[&str]) -> Option<String> {
        let out = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap();
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    fn rev(dir: &Path, r: &str) -> String {
        git_out(dir, &["rev-parse", r]).unwrap()
    }

    fn upstream(dir: &Path, branch: &str) -> Option<String> {
        git_out(dir, &["for-each-ref", "--format=%(upstream:short)", &format!("refs/heads/{branch}")]).filter(|u| !u.is_empty())
    }

    /// A bare `origin` whose `main` is one commit ahead of a clone that has not fetched it yet:
    /// the clone's `main` and `origin/main` both sit at `old`, the remote's `main` at `new`.
    /// Returns `(tempdir, clone, old, new)`.
    fn stale_clone() -> (tempfile::TempDir, PathBuf, String, String) {
        let td = tempfile::tempdir().unwrap();
        let bare = td.path().join("origin.git");
        let seed = td.path().join("seed");
        let clone = td.path().join("clone");
        std::fs::create_dir_all(&seed).unwrap();
        sh(td.path(), &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
        sh(&seed, &["init", "-q", "-b", "main"]);
        std::fs::write(seed.join("a.txt"), "one\n").unwrap();
        sh(&seed, &["add", "."]);
        sh(&seed, &["commit", "-q", "-m", "one"]);
        sh(&seed, &["remote", "add", "origin", bare.to_str().unwrap()]);
        sh(&seed, &["push", "-q", "origin", "main"]);
        sh(td.path(), &["clone", "-q", bare.to_str().unwrap(), clone.to_str().unwrap()]);
        std::fs::write(seed.join("a.txt"), "one\ntwo\n").unwrap();
        sh(&seed, &["commit", "-q", "-am", "two"]);
        sh(&seed, &["push", "-q", "origin", "main"]);
        let (old, new) = (rev(&clone, "main"), rev(&seed, "main"));
        assert_ne!(old, new);
        assert_eq!(rev(&clone, "origin/main"), old);
        (td, clone, old, new)
    }

    /// What herdr runs for a new branch (`git worktree add -b <branch> <path> <base>`), then what
    /// `create` does once herdr is done. Whether that command makes the branch track a remote base
    /// depends on git's version and config, so the worst case (tracking) is forced first.
    async fn herdr_add(root: &Path, plan: &BranchPlan) -> PathBuf {
        let path = root.parent().unwrap().join(plan.branch.replace('/', "-"));
        let base = plan.base.as_deref().unwrap_or("HEAD");
        sh(root, &["worktree", "add", "-q", "-b", &plan.branch, path.to_str().unwrap(), base]);
        if plan.from_remote {
            sh(root, &["branch", "-q", "--set-upstream-to", base, &plan.branch]);
            assert_eq!(upstream(root, &plan.branch).as_deref(), Some(base));
            drop_base_upstream(root, &plan.branch, base).await;
        }
        path
    }

    #[tokio::test]
    async fn untouched_base_forks_from_fetched_origin_without_tracking_it() {
        let (_td, clone, old, new) = stale_clone();
        let list = git::branches(&clone).await.unwrap();
        assert_eq!((list.default_branch.as_deref(), list.default_base.as_deref()), (Some("main"), Some("origin/main")));

        let plan = plan_branch(&clone, &params("feat/new", false, None)).await.unwrap();
        assert_eq!(plan, BranchPlan { branch: "feat/new".into(), base: Some("origin/main".into()), from_remote: true });
        assert_eq!(rev(&clone, "origin/main"), new, "the base was fetched");
        assert_eq!(rev(&clone, "main"), old, "the local default branch is left alone");
        // control: other upstreams are not touched
        let wt = clone.parent().unwrap().join("control");
        sh(&clone, &["worktree", "add", "-q", "--track", "-b", "control", wt.to_str().unwrap(), "origin/main"]);
        drop_base_upstream(&clone, "control", "origin/other").await;
        assert_eq!(upstream(&clone, "control").as_deref(), Some("origin/main"));

        let wt = herdr_add(&clone, &plan).await;
        assert_eq!(rev(&wt, "HEAD"), new);
        assert_eq!(upstream(&clone, "feat/new"), None, "a new branch must not track origin/main");

        // review compares against the fork point (origin/main), not the stale local main
        std::fs::write(wt.join("b.txt"), "b\n").unwrap();
        sh(&wt, &["add", "."]);
        sh(&wt, &["commit", "-q", "-m", "work"]);
        let st = git::status(&wt).await.unwrap();
        assert_eq!(st.base.as_deref(), Some(new.as_str()));
        assert_eq!((st.upstream.as_deref(), st.ahead, st.behind), (None, 0, 0));
        let d = git::diff(&tf_proto::GitDiffParams { cwd: wt.display().to_string(), base: None, path: None, context: None }).await.unwrap();
        assert_eq!(d.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["b.txt"]);

        // git.push publishes the branch under its own name and tracks that
        git::push(&wt).await.unwrap();
        assert_eq!(upstream(&clone, "feat/new").as_deref(), Some("origin/feat/new"));
        let bare = clone.parent().unwrap().join("origin.git");
        assert_eq!(rev(&bare, "refs/heads/feat/new"), rev(&wt, "HEAD"));
        assert_eq!(rev(&bare, "refs/heads/main"), new, "main on the remote is untouched");
    }

    #[tokio::test]
    async fn explicit_base_is_honored() {
        let (_td, clone, old, new) = stale_clone();
        let plan = plan_branch(&clone, &params("feat/local", false, Some("main"))).await.unwrap();
        assert_eq!(plan, BranchPlan { branch: "feat/local".into(), base: Some("main".into()), from_remote: false });
        assert_eq!(rev(&clone, "origin/main"), old, "a local base fetches nothing");
        let wt = herdr_add(&clone, &plan).await;
        assert_eq!(rev(&wt, "HEAD"), old);

        let plan = plan_branch(&clone, &params("feat/remote", false, Some("origin/main"))).await.unwrap();
        assert_eq!(plan, BranchPlan { branch: "feat/remote".into(), base: Some("origin/main".into()), from_remote: true });
        let wt = herdr_add(&clone, &plan).await;
        assert_eq!(rev(&wt, "HEAD"), new);
        assert_eq!(upstream(&clone, "feat/remote"), None);

        // existing-branch mode still checks out / tracks the remote branch as before
        let plan = plan_branch(&clone, &params("origin/main", true, None)).await.unwrap();
        assert_eq!(plan, BranchPlan { branch: "main".into(), base: None, from_remote: false });
    }

    #[tokio::test]
    async fn offline_remote_still_creates_from_the_existing_ref() {
        let (td, clone, old, _new) = stale_clone();
        let gone = td.path().join("gone.git");
        sh(&clone, &["remote", "set-url", "origin", gone.to_str().unwrap()]);
        let plan = plan_branch(&clone, &params("feat/offline", false, None)).await.unwrap();
        assert_eq!(plan, BranchPlan { branch: "feat/offline".into(), base: Some("origin/main".into()), from_remote: true });
        let wt = herdr_add(&clone, &plan).await;
        assert_eq!(rev(&wt, "HEAD"), old);
        assert_eq!(upstream(&clone, "feat/offline"), None);
        // a remote branch that was never fetched cannot be a base offline
        assert_eq!(plan_branch(&clone, &params("feat/y", false, Some("origin/unfetched"))).await.unwrap_err().code, "invalid_params");
    }

    /// Dispatch's "Start one per issue" creates several worktrees of one repository at once, and
    /// herdr's `worktree.create` run in parallel in one repository fails one of them after it made
    /// its branch. Through the gate they run one at a time (entered from the main checkout or
    /// a linked worktree alike: one key, the common dir) and every one lands; another repository's
    /// creation meanwhile doesn't wait.
    #[tokio::test]
    async fn parallel_creations_in_one_repository_run_one_at_a_time() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (_td, clone, old, _new) = stale_clone();
        let linked = clone.parent().unwrap().join("linked");
        sh(&clone, &["worktree", "add", "-q", "-b", "linked", linked.to_str().unwrap(), "main"]);
        assert_eq!(common_dir(&clone).await, common_dir(&linked).await);
        let inside = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));
        let runs = (0..8).map(|i| {
            let from = if i % 2 == 0 { clone.clone() } else { linked.clone() };
            let path = clone.parent().unwrap().join(format!("par-{i}"));
            let (inside, most) = (inside.clone(), most.clone());
            tokio::spawn(async move {
                let branch = format!("feat/par-{i}");
                let gate = RepoGate::enter(&from, &branch, Some("origin/main")).await;
                most.fetch_max(inside.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                let args = ["worktree", "add", "-q", "--track", "-b", &branch, path.to_str().unwrap(), "origin/main"];
                let out = git::git(&from, &args, QUICK).await.unwrap();
                if !out.ok() {
                    gate.failed().await;
                }
                inside.fetch_sub(1, Ordering::SeqCst);
                (branch, out.ok(), out.message())
            })
        });
        for run in futures::future::join_all(runs).await {
            let (branch, ok, message) = run.unwrap();
            assert!(ok, "{branch}: {message}");
            assert_eq!(rev(&clone, &branch), old, "{branch} starts at origin/main");
        }
        assert_eq!(most.load(Ordering::SeqCst), 1, "one creation at a time in a repository");

        // Another repository's creation goes ahead while this one's gate is held.
        let held = RepoGate::enter(&clone, "feat/held", Some("main")).await;
        let other = fixture();
        let entered = tokio::time::timeout(Duration::from_secs(5), RepoGate::enter(other.path(), "feat/x", Some("main"))).await;
        assert!(entered.is_ok(), "another repository never waits");
        drop(held);
    }

    /// git makes the branch, then fails to add the worktree: the failed creation takes back that
    /// branch (a retry would meet `branch_exists`), never one that existed before or that a worktree
    /// has checked out.
    #[tokio::test]
    async fn a_failed_creation_takes_back_only_the_branch_it_made() {
        let (_td, clone, old, _new) = stale_clone();
        let exists = |b: &str| git_out(&clone, &["rev-parse", "-q", "--verify", &format!("refs/heads/{b}")]).is_some();

        let gate = RepoGate::enter(&clone, "feat/left", Some("main")).await;
        sh(&clone, &["branch", "feat/left", "main"]);
        gate.failed().await;
        drop(gate);
        assert!(!exists("feat/left"), "the branch the failed creation made is gone");

        sh(&clone, &["branch", "feat/kept", "main"]);
        let gate = RepoGate::enter(&clone, "feat/kept", Some("main")).await;
        gate.failed().await;
        drop(gate);
        assert!(exists("feat/kept"), "a branch that existed before stays");

        // made meanwhile by someone else and checked out: stays
        let gate = RepoGate::enter(&clone, "feat/used", Some("main")).await;
        let wt = clone.parent().unwrap().join("used");
        sh(&clone, &["worktree", "add", "-q", "-b", "feat/used", wt.to_str().unwrap(), "main"]);
        gate.failed().await;
        drop(gate);
        assert!(exists("feat/used"), "a branch a worktree has checked out stays");

        // moved since it was made (a commit on it): stays
        let gate = RepoGate::enter(&clone, "feat/moved", Some("main")).await;
        sh(&clone, &["branch", "feat/moved", "main"]);
        let id = ["-c", "user.name=lab", "-c", "user.email=lab@example.invalid"];
        let commit = git_out(&clone, &[&id[..], &["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "moved"]].concat()).unwrap();
        sh(&clone, &["update-ref", "refs/heads/feat/moved", &commit]);
        assert_ne!(rev(&clone, "feat/moved"), old);
        gate.failed().await;
        drop(gate);
        assert!(exists("feat/moved"), "a branch that no longer points where it was made stays");
    }

    /// A parked agent's worktree (no herdr workspace holds it): removed by path with git.
    #[tokio::test]
    async fn checkout_removal_by_path() {
        let td = fixture();
        let root = td.path();
        let add = |name: &str| {
            let wt = td.path().parent().unwrap().join(format!("{}-{name}", td.path().file_name().unwrap().to_string_lossy()));
            sh(root, &["worktree", "add", "-q", "-b", name, wt.to_str().unwrap(), "main"]);
            wt
        };
        let listed = || std::process::Command::new("git").args(["worktree", "list"]).current_dir(root).output().unwrap().stdout;

        // Clean: gone from disk and from git's list; the branch stays.
        let clean = add("wt-clean");
        remove_checkout(&clean, Some(root), false, false).await.unwrap();
        assert!(!clean.exists());
        assert!(!String::from_utf8_lossy(&listed()).contains("wt-clean"));
        sh(root, &["rev-parse", "--verify", "-q", "wt-clean"]);

        // Dirty: refused without force (the folder stays), removed with it.
        let dirty = add("wt-dirty");
        std::fs::write(dirty.join("scratch.txt"), "x\n").unwrap();
        assert_eq!(remove_checkout(&dirty, Some(root), false, false).await.unwrap_err().code, "dirty_worktree");
        assert!(dirty.join("scratch.txt").exists());
        remove_checkout(&dirty, Some(root), true, false).await.unwrap();
        assert!(!dirty.exists());

        // Never the main checkout, never a folder that is not a worktree.
        assert_eq!(remove_checkout(root, Some(root), true, false).await.unwrap_err().code, "not_git_repo");
        assert!(root.join("a.txt").exists());
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(remove_checkout(plain.path(), None, true, false).await.unwrap_err().code, "not_git_repo");

        // Already deleted by hand: counts as removed, and git forgets that one only. Another missing
        // worktree (a checkout on an unmounted disk, say) keeps its registration: no repo-wide prune.
        let gone = add("wt-gone");
        let offline = add("wt-offline");
        std::fs::remove_dir_all(&gone).unwrap();
        std::fs::remove_dir_all(&offline).unwrap();
        remove_checkout(&gone, Some(root), false, false).await.unwrap();
        let after = String::from_utf8_lossy(&listed()).into_owned();
        assert!(!after.contains("wt-gone"), "{after}");
        assert!(after.contains("wt-offline"), "another missing worktree must stay registered: {after}");
        // No longer registered: still nothing to do.
        remove_checkout(&gone, Some(root), false, false).await.unwrap();
        // A locked one is refused (even with force), not silently forgotten.
        sh(root, &["worktree", "lock", offline.to_str().unwrap()]);
        assert!(remove_checkout(&offline, Some(root), true, false).await.is_err());
        assert!(String::from_utf8_lossy(&listed()).contains("wt-offline"));
    }
}
