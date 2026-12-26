//! The worktrees automations make (architecture §3.11): an automation's own worktree (`dedicated`
//! mode, [`ensure`]: made when the automation is saved in that mode, made again by a run that finds
//! its folder gone), and the ledger of every worktree automations made (`StoreData.worktrees`),
//! which Cleanup names a worktree's automation by ([`Provenance`]); an entry leaves it once its
//! worktree is gone ([`gone`]).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use tf_proto::{
    ApiError, Automation, AutomationDraft, AutomationRun, AutomationWorktree, AutomationWorktreeKind, AutomationWorktreeMode,
    WorktreeCreateParams, WorktreeCreated,
};

use super::store::{self, MadeWorktree};
use crate::ops::worktree::same_path;
use crate::ops::{Ctx, git};
use crate::util::now_ms;

const QUICK: Duration = Duration::from_secs(10);

/// Makes worktrees: herdr's `worktree.create` through [`crate::ops::worktree::checkout`], the path
/// a run's fresh worktree takes, in the daemon ([`Herdr`]); plain git in tests. It also lists the
/// open workspaces, which tells a workspace herdr opened for a worktree made now from one that
/// showed its folder already, and closes one that holds nothing but an idle shell.
pub(crate) trait Maker {
    /// A new checkout of `p.branch` (an existing branch with `p.existing`) and the root pane of the
    /// workspace herdr shows it in.
    async fn checkout(&self, p: &WorktreeCreateParams) -> Result<(WorktreeCreated, String), ApiError>;
    /// The open workspaces (`None`: herdr can't tell).
    async fn workspaces(&self) -> Option<Vec<String>>;
    /// Closes `workspace` when it holds one tab with one pane and no agent in it. True when closed.
    async fn close_if_idle(&self, workspace: &str) -> bool;
}

/// The daemon's [`Maker`].
pub(crate) struct Herdr<'a>(pub &'a Ctx);

impl Maker for Herdr<'_> {
    async fn checkout(&self, p: &WorktreeCreateParams) -> Result<(WorktreeCreated, String), ApiError> {
        crate::ops::worktree::checkout(self.0, p).await
    }

    async fn workspaces(&self) -> Option<Vec<String>> {
        self.0.herdr.workspace_list().await.ok().map(|all| all.into_iter().map(|w| w.workspace_id).collect())
    }

    async fn close_if_idle(&self, workspace: &str) -> bool {
        super::close_if_idle(self.0, workspace).await
    }
}

/// The automation an own worktree is for: its name (the branch's slug, the workspace's label) and
/// its repository folder (`Automation.cwd`).
pub(crate) struct Owner<'a> {
    pub name: &'a str,
    pub cwd: &'a str,
}

/// An automation's own worktree, ready for a run.
#[derive(Debug)]
pub(crate) struct Own {
    pub facts: AutomationWorktree,
    /// Made now: the workspace herdr shows it in.
    pub opened: Option<Opened>,
    /// Made again: its folder was gone.
    pub again: bool,
}

/// The workspace herdr shows an own worktree made now in.
#[derive(Debug)]
pub(crate) struct Opened {
    pub workspace: String,
    /// Its root pane: an idle shell when herdr opened the workspace now.
    pub pane: String,
    /// herdr opened the workspace for it now (it was not open before the checkout; `false` when
    /// herdr can't tell). Otherwise it showed the folder already, a run's whose folder was deleted
    /// by hand, and herdr hands it back with its active tab's pane, which may run that run's agent:
    /// such a workspace is never closed, nor its pane used.
    pub created: bool,
}

/// An automation's own worktree in the repository of `owner.cwd`:
/// - `current` of that repository with its folder: kept as it is (nothing runs) while that folder
///   is still a linked checkout of the repository; anything else there now (a folder made by
///   hand, a repository of its own, a folder inside another checkout) is refused and left alone;
/// - `current` whose folder is gone: git's record of that folder dropped (only its own; a locked
///   one refuses, it may sit on a disk that is not mounted), then made again on its branch at
///   herdr's path, or on a new branch of that name from the default base when the branch is gone
///   too;
/// - none, or one of another repository (the automation's folder changed): a new one on
///   `automation/<slug>` (`-2`…`-5` while taken, `super::name_in_use`) from the default base. The
///   other stays where it is.
///
/// `opened` names the workspace a worktree made now shows in, and whether herdr opened it now.
pub(crate) async fn ensure(maker: &impl Maker, owner: &Owner<'_>, current: Option<&AutomationWorktree>) -> Result<Own, ApiError> {
    let root = match git::repo_top(Path::new(owner.cwd)).await? {
        Some(t) => t.root,
        None => {
            return Err(ApiError::new("not_git_repo", format!("{} is not inside a git repository", owner.cwd))
                .with_hint("Pick a folder inside a git repository, or choose “In place”."));
        }
    };
    let params = |branch: &str, existing: bool| WorktreeCreateParams {
        cwd: owner.cwd.to_string(),
        branch: branch.to_string(),
        base: None,
        path: None,
        label: Some(owner.name.to_string()),
        existing,
        trust: false,
        agent: None,
    };
    if let Some(cur) = current.filter(|c| same_path(Path::new(&c.repo_root), &root)) {
        let at = Path::new(&cur.path);
        if std::fs::symlink_metadata(at).is_ok() {
            still_its_checkout(&root, at).await?;
            return Ok(Own { facts: cur.clone(), opened: None, again: false });
        }
        drop_stale(&root, Path::new(&cur.path)).await?;
        let before = maker.workspaces().await;
        let made = match maker.checkout(&params(&cur.branch, true)).await {
            Err(e) if e.code == "not_found" => maker.checkout(&params(&cur.branch, false)).await,
            other => other,
        };
        let (w, pane) = made?;
        return Ok(own(w, pane, &root, true, before.as_deref()));
    }
    let base = format!("automation/{}", store::slug(owner.name));
    let before = maker.workspaces().await;
    let mut attempt = 1;
    let (w, pane) = loop {
        let branch = if attempt == 1 { base.clone() } else { format!("{base}-{attempt}") };
        match maker.checkout(&params(&branch, false)).await {
            Err(e) if super::name_in_use(&e) && attempt < super::BRANCH_ATTEMPTS => attempt += 1,
            other => break other?,
        }
    };
    Ok(own(w, pane, &root, false, before.as_deref()))
}

fn own(w: WorktreeCreated, pane: String, root: &Path, again: bool, before: Option<&[String]>) -> Own {
    let created = before.is_some_and(|open| !open.contains(&w.workspace_id));
    let facts = AutomationWorktree { path: w.path, branch: w.branch, repo_root: root.display().to_string(), created_at: now_ms() };
    Own { facts, opened: Some(Opened { workspace: w.workspace_id, pane, created }), again }
}

/// Whether saving `d` in `dedicated` mode makes its own worktree now: when the save leaves the
/// automation on and it has none recorded for this mode, folder and repository yet (`repo`: the
/// repository `d.cwd` is in), i.e. new, switched to this mode or moved. Otherwise the next run
/// makes it (again, when its folder is gone), and records a failed run when it can't (its branch
/// checked out elsewhere, a locked record on a disk that is not mounted, herdr down): pausing,
/// resuming or editing an automation never fails on its worktree.
pub(crate) fn makes_at_save(d: &AutomationDraft, current: Option<&Automation>, repo: Option<&Path>) -> bool {
    let recorded = current.filter(|a| store::mode(a) == AutomationWorktreeMode::Dedicated && a.cwd == d.cwd).and_then(|a| a.dedicated.as_ref());
    d.enabled && !recorded.is_some_and(|own| repo.is_some_and(|r| same_path(Path::new(&own.repo_root), r)))
}

/// Save's [`ensure`]: a worktree made now has the workspace herdr opened for it closed again
/// while it holds nothing but its idle shell (runs open their own). A workspace herdr handed back
/// because it showed the folder already (a run's) stays as it is.
pub(crate) async fn make_at_save(maker: &impl Maker, owner: &Owner<'_>, current: Option<&AutomationWorktree>) -> Result<Own, ApiError> {
    let own = ensure(maker, owner, current).await?;
    if let Some(o) = own.opened.as_ref().filter(|o| o.created) {
        maker.close_if_idle(&o.workspace).await;
    }
    Ok(own)
}

/// Whatever is at `path` now is still an automation's own worktree only when it is a linked
/// checkout of the repository `root` whose top is `path` itself. A run never starts an agent in
/// anything else made there since (a folder made by hand, a repository of its own, a folder of
/// another checkout, the main one included), and nothing in it is touched: `worktree_replaced`.
async fn still_its_checkout(root: &Path, path: &Path) -> Result<(), ApiError> {
    let top = if path.is_dir() { git::repo_top(path).await? } else { None };
    if top.is_some_and(|t| same_path(&t.top, path) && same_path(&t.root, root) && !same_path(&t.top, &t.root)) {
        return Ok(());
    }
    Err(ApiError::new("worktree_replaced", format!("its folder {} holds something else now, not a checkout of {}", path.display(), root.display())).with_hint(
        "Nothing there was touched. Move it away and the next run makes the worktree again on its branch, or choose another place for the runs.",
    ))
}

/// Drops git's record of an automation's own worktree whose folder is gone, so its branch can be
/// checked out again: that record only (never `git worktree prune`, which drops every missing
/// worktree of the repository), never a locked one, and only as Cleanup's Forget drops one
/// (`forget_at`: its admin dir, the path checked once more right before). Never `git worktree
/// remove`, which deletes a checkout whose disk was mounted again in between.
async fn drop_stale(root: &Path, path: &Path) -> Result<(), ApiError> {
    let listed = git::git(root, &["worktree", "list", "--porcelain"], QUICK).await?;
    if !listed.ok() {
        return Err(crate::ops::worktree::remove_failure(&listed.message()));
    }
    let entries = git::parse_worktree_porcelain(&listed.stdout_str());
    let Some(rec) = entries.iter().skip(1).find(|w| same_path(Path::new(&w.path), path)) else { return Ok(()) };
    if let Some(why) = &rec.locked {
        let why = if why.is_empty() { String::new() } else { format!(" ({why})") };
        return Err(ApiError::new("worktree_locked", format!("its own worktree {} is gone, and git keeps it locked{why}", path.display())).with_hint(
            "It may sit on a disk that is not mounted: mount it, or unlock it (git worktree unlock) so the automation makes it again.",
        ));
    }
    crate::ops::cleanup::remove::forget_at(root, path, false).await.map_err(|e| match e.code.as_str() {
        "not_missing" => e.with_hint("Nothing was touched: its folder is there again, and the next run looks at it again."),
        _ => e,
    })
}

/// The main worktree of the repository `path` is in (`fallback` when git can't tell).
pub(crate) async fn repo_root(path: &str, fallback: &str) -> String {
    match git::repo_top(Path::new(path)).await {
        Ok(Some(t)) => t.root.display().to_string(),
        _ => fallback.to_string(),
    }
}

/// The ledger entries whose worktrees are gone: no folder, and git no longer lists them (removed,
/// forgotten or pruned), or their repository is gone too. A folder that is only missing (a disk
/// that is not mounted) keeps its entry while git still lists it, and so do the entries of a
/// repository git can't list now.
pub(crate) async fn gone(made: &[MadeWorktree]) -> HashSet<String> {
    let mut by_repo: HashMap<&str, Vec<&MadeWorktree>> = HashMap::new();
    for w in made.iter().filter(|w| !Path::new(&w.path).exists()) {
        by_repo.entry(w.repo_root.as_str()).or_default().push(w);
    }
    let mut out = HashSet::new();
    for (root, missing) in by_repo {
        let root = Path::new(root);
        let listed: Vec<String> = if root.is_dir() {
            match git::git(root, &["worktree", "list", "--porcelain"], QUICK).await {
                Ok(o) if o.ok() => git::parse_worktree_porcelain(&o.stdout_str()).into_iter().map(|w| w.path).collect(),
                _ => continue,
            }
        } else {
            Vec::new()
        };
        for w in missing {
            if !listed.iter().any(|p| same_path(Path::new(p), Path::new(&w.path))) {
                out.insert(w.path.clone());
            }
        }
    }
    out
}

/// The automation that made a worktree (`CleanupWorktree.automation*`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MadeBy {
    pub id: String,
    /// Its name now; a deleted automation's as it was when it made the worktree.
    pub name: String,
    pub kind: AutomationWorktreeKind,
    /// Its own worktree, which every run still works in.
    pub in_use: bool,
}

/// What Cleanup names a worktree's automation by (`ops/cleanup/scan.rs`), for one herdr session:
/// its automations now, every worktree they made (deleted automations' too), and their runs in the
/// history, for worktrees made before hosts kept the ledger (0.9.7). Paths are matched as
/// [`same_path`] matches them, keyed once.
#[derive(Debug, Clone, Default)]
pub struct Provenance {
    automations: HashMap<String, Automation>,
    /// Automation id → its own worktree while every run works in it.
    in_use: HashMap<String, PathBuf>,
    made: Vec<(PathBuf, MadeWorktree)>,
    /// Runs of hosts before the ledger (no `worktreeMode`) that worked in a worktree (a branch):
    /// the older join.
    runs: Vec<(PathBuf, AutomationRun)>,
    /// Folders Cleanup looks for repositories in: the worktree modes' repositories, every run's path.
    probe: Vec<String>,
}

/// A path as [`same_path`] compares it: canonical when it exists, else lexically normalized.
fn key(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.components().collect())
}

impl Provenance {
    pub(crate) fn new(automations: Vec<Automation>, made: Vec<MadeWorktree>, runs: Vec<AutomationRun>) -> Self {
        let mut probe: Vec<String> = automations.iter().filter(|a| store::mode(a) != AutomationWorktreeMode::InPlace).map(|a| a.cwd.clone()).collect();
        probe.extend(runs.iter().filter_map(|r| r.path.clone()));
        let in_use = automations
            .iter()
            .filter(|a| store::mode(a) == AutomationWorktreeMode::Dedicated)
            .filter_map(|a| Some((a.id.clone(), key(Path::new(&a.dedicated.as_ref()?.path)))))
            .collect();
        Provenance {
            automations: automations.into_iter().map(|a| (a.id.clone(), a)).collect(),
            in_use,
            made: made.into_iter().map(|w| (key(Path::new(&w.path)), w)).collect(),
            // Only runs from before hosts kept the ledger (0.9.7 records each run's mode): a newer run's
            // worktree the ledger forgot (gone) names nothing made at its path since.
            runs: runs
                .into_iter()
                .filter(|r| r.branch.is_some() && r.worktree_mode.is_none())
                .filter_map(|r| Some((key(Path::new(r.path.as_deref()?)), r)))
                .collect(),
            probe,
        }
    }

    /// Folders to look for repositories in.
    pub fn folders(&self) -> impl Iterator<Item = &str> {
        self.probe.iter().map(String::as_str)
    }

    /// Main worktrees of the repositories automations made worktrees in.
    pub fn repo_roots(&self) -> impl Iterator<Item = &str> {
        self.made.iter().map(|(_, w)| w.repo_root.as_str())
    }

    /// The automation that made the worktree at `path` of the repository `root` (its main
    /// worktree): the ledger's entry, else (made before 0.9.7, when hosts kept no ledger) the newest
    /// run of that time in the history that worked in it. A ledger entry for that path in another
    /// repository (a checkout made where an automation's was) names nobody, the history neither.
    pub fn of(&self, path: &Path, root: &Path) -> Option<MadeBy> {
        let k = key(path);
        let in_use = |id: &str, kind: AutomationWorktreeKind| kind == AutomationWorktreeKind::Dedicated && self.in_use.get(id) == Some(&k);
        let mut ledger = self.made.iter().filter(|(mk, _)| *mk == k).peekable();
        if ledger.peek().is_some() {
            let (_, w) = ledger.find(|(_, w)| same_path(Path::new(&w.repo_root), root))?;
            let name = self.automations.get(&w.automation_id).map_or_else(|| w.automation_name.clone(), |a| a.name.clone());
            return Some(MadeBy { id: w.automation_id.clone(), name, kind: w.kind, in_use: in_use(&w.automation_id, w.kind) });
        }
        // Before the ledger every worktree an automation made was one run's.
        let run = self.runs.iter().filter(|(rk, _)| *rk == k).map(|(_, r)| r).max_by_key(|r| r.at)?;
        let a = self.automations.get(&run.automation_id)?;
        Some(MadeBy { id: a.id.clone(), name: a.name.clone(), kind: AutomationWorktreeKind::Run, in_use: false })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::cleanup::remove::{Go, in_order, precheck, registration};
    use crate::ops::cleanup::scan::{self, BoardNow};
    use crate::ops::git::tests::sh;
    use crate::ops::worktree::{REMOVE_CHECKOUT, remove_registered};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tf_proto::{AutomationRunStatus, AutomationTrigger, CleanupExpect};

    /// A repository `<td>/<name>` with one commit on `main`.
    fn repo(td: &Path, name: &str) -> PathBuf {
        let root = td.join(name);
        std::fs::create_dir_all(&root).unwrap();
        sh(&root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        sh(&root, &["add", "."]);
        sh(&root, &["commit", "-q", "-m", "init"]);
        root
    }

    fn rev(dir: &Path, r: &str) -> String {
        let out = std::process::Command::new("git").args(["rev-parse", r]).current_dir(dir).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn listed(root: &Path) -> String {
        String::from_utf8_lossy(&std::process::Command::new("git").args(["worktree", "list"]).current_dir(root).output().unwrap().stdout).into_owned()
    }

    /// herdr's `worktree.create` as plain git: the branch planned as `ops::worktree::checkout` plans
    /// it, the checkout at herdr's path (`<worktrees>/<repo>/<branch with / → ->`), git's refusal
    /// as an error. Its workspaces as herdr keeps them: a new one per checkout, or the one that
    /// shows that folder already, handed back ([`GitMaker::show`]).
    struct GitMaker {
        dir: PathBuf,
        calls: Mutex<Vec<(String, bool)>>,
        /// Open workspaces and the folder each shows.
        open: Mutex<Vec<(String, PathBuf)>>,
        closed: Mutex<Vec<String>>,
        opened: AtomicUsize,
        /// herdr can't list its workspaces.
        blind: AtomicBool,
    }

    impl GitMaker {
        fn new(dir: PathBuf) -> Self {
            GitMaker { dir, calls: Mutex::new(Vec::new()), open: Mutex::default(), closed: Mutex::default(), opened: AtomicUsize::new(0), blind: AtomicBool::new(false) }
        }

        fn calls(&self) -> Vec<(String, bool)> {
            self.calls.lock().unwrap().clone()
        }

        fn closed(&self) -> Vec<String> {
            self.closed.lock().unwrap().clone()
        }

        /// A new workspace showing `path` (a run's opens one): its id.
        fn show(&self, path: &Path) -> String {
            let id = format!("w{}", self.opened.fetch_add(1, Ordering::SeqCst) + 1);
            self.open.lock().unwrap().push((id.clone(), path.to_path_buf()));
            id
        }
    }

    impl Maker for GitMaker {
        async fn checkout(&self, p: &WorktreeCreateParams) -> Result<(WorktreeCreated, String), ApiError> {
            self.calls.lock().unwrap().push((p.branch.clone(), p.existing));
            let root = git::toplevel(Path::new(&p.cwd)).await?;
            let plan = crate::ops::worktree::plan_branch(&root, p).await?;
            let repo = root.file_name().unwrap().to_string_lossy().into_owned();
            let path = self.dir.join(repo).join(plan.branch.replace('/', "-"));
            let target = path.to_str().unwrap();
            let args = match &plan.base {
                Some(base) => vec!["worktree", "add", "-q", "-b", plan.branch.as_str(), target, base.as_str()],
                None => vec!["worktree", "add", "-q", target, plan.branch.as_str()],
            };
            let out = std::process::Command::new("git").args(&args).current_dir(&root).output().unwrap();
            if !out.status.success() {
                return Err(ApiError::new("worktree_failed", String::from_utf8_lossy(&out.stderr).trim().to_string()));
            }
            let shown = self.open.lock().unwrap().iter().find(|(_, at)| at == &path).map(|(id, _)| id.clone());
            let workspace = shown.unwrap_or_else(|| self.show(&path));
            let pane = format!("{workspace}:p1");
            Ok((WorktreeCreated { workspace_id: workspace, path: path.display().to_string(), branch: plan.branch, agent: None }, pane))
        }

        async fn workspaces(&self) -> Option<Vec<String>> {
            (!self.blind.load(Ordering::SeqCst)).then(|| self.open.lock().unwrap().iter().map(|(id, _)| id.clone()).collect())
        }

        async fn close_if_idle(&self, workspace: &str) -> bool {
            self.open.lock().unwrap().retain(|(id, _)| id != workspace);
            self.closed.lock().unwrap().push(workspace.to_string());
            true
        }
    }

    /// Cleanup's Delete of one worktree, as `remove.rs` runs it (`cleanup.remove` with `expect`).
    async fn remove_like_cleanup(root: &Path, path: &Path) -> Result<(), ApiError> {
        let reg = registration(root, path, false).await?.expect("listed");
        precheck(&reg, false)?;
        let shown = scan::git_facts_now(root, &root.join(".git"), reg.record).await;
        let expect = CleanupExpect {
            head: shown.head,
            branch: shown.branch,
            unpushed: shown.unpushed,
            agents: 0,
            workspace_id: None,
            pr: None,
            stale_before: None,
            automation_in_use: None,
            repo_root: shown.repo_root,
        };
        let board = || BoardNow { workspaces: vec![], agents: vec![], autos: None };
        match in_order(async { Ok(()) }, "automation-worktrees-test", root, path, &expect, false, false, board).await? {
            Go::Git => remove_registered(path, root, false, false, REMOVE_CHECKOUT, || Ok(())).await,
            other => panic!("{other:?}"),
        }
    }

    /// Saved in `dedicated` mode it is made on `automation/<slug>` (a free variant when taken);
    /// every run then finds it as it is; with its folder deleted it is made again on its branch, the
    /// work committed there included; with the branch gone too, on a new branch of that name from
    /// the default base. A locked one whose folder is gone is left to the user, and a new folder of
    /// the automation (another repository) gets a new one there while the old one stays.
    #[tokio::test]
    async fn its_own_worktree_is_made_once_kept_and_made_again() {
        let td = tempfile::tempdir().unwrap();
        let root = repo(td.path(), "app");
        let maker = GitMaker::new(td.path().join("worktrees"));
        let owner = Owner { name: "Nightly audit", cwd: root.to_str().unwrap() };

        let first = ensure(&maker, &owner, None).await.unwrap();
        assert_eq!(first.facts.branch, "automation/nightly-audit");
        assert!(Path::new(&first.facts.path).is_dir() && same_path(Path::new(&first.facts.repo_root), &root));
        assert!(first.opened.is_some() && !first.again);
        assert_eq!(rev(Path::new(&first.facts.path), "HEAD"), rev(&root, "main"), "forked from the default base");
        let other = ensure(&maker, &owner, None).await.unwrap();
        assert_eq!(other.facts.branch, "automation/nightly-audit-2", "the name is taken: a free variant");

        let before = maker.calls();
        let kept = ensure(&maker, &owner, Some(&first.facts)).await.unwrap();
        assert_eq!((&kept.facts, kept.opened.is_none(), kept.again), (&first.facts, true, false));
        assert_eq!(maker.calls(), before, "a run in it makes nothing");

        let wt = PathBuf::from(&first.facts.path);
        std::fs::write(wt.join("found.txt"), "x\n").unwrap();
        sh(&wt, &["add", "."]);
        sh(&wt, &["commit", "-q", "-m", "found"]);
        let head = rev(&wt, "HEAD");
        std::fs::remove_dir_all(&wt).unwrap();
        let again = ensure(&maker, &owner, Some(&first.facts)).await.unwrap();
        assert!(again.again && again.opened.is_some());
        assert_eq!(again.facts.branch, "automation/nightly-audit");
        assert_eq!(rev(Path::new(&again.facts.path), "HEAD"), head, "its branch was checked out again");
        assert_eq!(maker.calls().last(), Some(&("automation/nightly-audit".to_string(), true)));

        std::fs::remove_dir_all(&again.facts.path).unwrap();
        sh(&root, &["worktree", "prune"]);
        sh(&root, &["branch", "-q", "-D", "automation/nightly-audit"]);
        let fresh = ensure(&maker, &owner, Some(&again.facts)).await.unwrap();
        assert_eq!(fresh.facts.branch, "automation/nightly-audit");
        assert_eq!(rev(Path::new(&fresh.facts.path), "HEAD"), rev(&root, "main"), "the branch was gone: a new one from the default base");

        sh(&root, &["worktree", "lock", "--reason", "external disk", &fresh.facts.path]);
        std::fs::remove_dir_all(&fresh.facts.path).unwrap();
        let err = ensure(&maker, &owner, Some(&fresh.facts)).await.unwrap_err();
        assert_eq!(err.code, "worktree_locked");
        assert!(err.message.contains("external disk"), "{}", err.message);
        assert!(listed(&root).contains("automation-nightly-audit"), "git keeps its record");

        let lib = repo(td.path(), "lib");
        let moved = ensure(&maker, &Owner { name: "Nightly audit", cwd: lib.to_str().unwrap() }, Some(&other.facts)).await.unwrap();
        assert!(same_path(Path::new(&moved.facts.repo_root), &lib) && moved.opened.is_some());
        assert!(Path::new(&other.facts.path).is_dir(), "the old repository's one stays");
    }

    #[tokio::test]
    async fn no_repository_no_own_worktree() {
        let td = tempfile::tempdir().unwrap();
        let maker = GitMaker::new(td.path().join("worktrees"));
        let err = ensure(&maker, &Owner { name: "n", cwd: td.path().to_str().unwrap() }, None).await.unwrap_err();
        assert_eq!(err.code, "not_git_repo");
        assert!(maker.calls().is_empty());
    }

    /// git's record of its own worktree is dropped only while its folder is gone: one that is there
    /// again by then (a disk mounted again between the run seeing it gone and the record going) is
    /// not removed, ignored files included. Gone, only its record goes; its branch stays.
    #[tokio::test]
    async fn its_record_goes_only_while_its_folder_is_gone() {
        let td = tempfile::tempdir().unwrap();
        let root = repo(td.path(), "app");
        let maker = GitMaker::new(td.path().join("worktrees"));
        let own = ensure(&maker, &Owner { name: "Nightly audit", cwd: root.to_str().unwrap() }, None).await.unwrap().facts;
        let wt = PathBuf::from(&own.path);
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::write(root.join(".git/info/exclude"), "*.log\n").unwrap();
        std::fs::write(wt.join("build.log"), "kept\n").unwrap();

        let err = drop_stale(&root, &wt).await.unwrap_err();
        assert_eq!(err.code, "not_missing", "{}", err.message);
        assert_eq!(std::fs::read_to_string(wt.join("build.log")).unwrap(), "kept\n", "the checkout is there, ignored files too");
        assert!(wt.join(".git").is_file() && listed(&root).contains("automation-nightly-audit"));

        std::fs::remove_dir_all(&wt).unwrap();
        drop_stale(&root, &wt).await.unwrap();
        assert!(!listed(&root).contains("automation-nightly-audit"), "gone: its record dropped");
        assert_eq!(rev(&root, "automation/nightly-audit"), rev(&root, "main"), "its branch stays");
    }

    /// One repository's stale record (its automation's worktree deleted by hand, git told nothing)
    /// lists the checkout another repository made at that path since: git checks only that
    /// `<path>/.git` exists. Cleanup shows that row under the first repository, named after its
    /// automation, with the other's facts; its Delete is refused, and the other's checkout stays.
    /// With that checkout gone too, both keep a record of the path: Forget of one drops its own only.
    #[tokio::test]
    async fn a_row_listed_under_one_repository_never_deletes_anothers_checkout() {
        let td = tempfile::tempdir().unwrap();
        let (a, b) = (repo(td.path(), "a"), repo(td.path(), "b"));
        let at = td.path().join("worktrees/app/automation-nightly-audit");
        sh(&a, &["worktree", "add", "-q", "-b", "automation/nightly-audit", at.to_str().unwrap(), "main"]);
        std::fs::remove_dir_all(&at).unwrap();
        sh(&b, &["worktree", "add", "-q", "-b", "mine", at.to_str().unwrap(), "main"]);

        let reg = registration(&a, &at, false).await.unwrap().expect("a lists it again: a .git is there");
        let shown = scan::git_facts_now(&a, &a.join(".git"), reg.record).await;
        assert!(!shown.missing && shown.branch.as_deref() == Some("mine"), "the row under a shows b's checkout: {shown:?}");
        let p = Provenance::new(vec![], vec![entry(&at, &a, "au1", AutomationWorktreeKind::Dedicated)], vec![]);
        assert_eq!(p.of(&at, &a).map(|m| m.id).as_deref(), Some("au1"), "named after a's automation");

        // The page's Delete of that row: `cleanup.remove` takes the repository from the checkout (b).
        let root = git::repo_top(&at).await.unwrap().unwrap().root;
        assert!(same_path(&root, &b));
        let expect = CleanupExpect {
            head: shown.head.clone(),
            branch: shown.branch.clone(),
            unpushed: shown.unpushed,
            agents: 0,
            workspace_id: None,
            pr: None,
            stale_before: None,
            automation_in_use: Some(false),
            repo_root: shown.repo_root.clone(),
        };
        let board = || BoardNow { workspaces: vec![], agents: vec![], autos: None };
        let err = in_order(async { Ok(()) }, "stale-record-test", &root, &at, &expect, false, false, board).await.unwrap_err();
        assert_eq!(err.code, "worktree_changed", "{}", err.message);
        assert!(at.join(".git").is_file() && listed(&b).contains("[mine]"), "b's checkout stays");
        // Every other fact holds: without the repository (older apps) nothing else would stop it.
        let unchecked = CleanupExpect { repo_root: None, ..expect };
        assert!(matches!(in_order(async { Ok(()) }, "stale-record-test", &root, &at, &unchecked, false, false, board).await, Ok(Go::Git)));

        std::fs::remove_dir_all(&at).unwrap();
        let gone = |repo: &Path| {
            let (repo, at) = (repo.to_path_buf(), at.clone());
            async move { registration(&repo, &at, false).await.unwrap().map(|r| r.record.prunable) }
        };
        assert_eq!((gone(&a).await, gone(&b).await), (Some(true), Some(true)), "both keep a record of it, its folder gone");
        crate::ops::cleanup::remove::forget_at(&b, &at, false).await.unwrap();
        assert_eq!((gone(&a).await, gone(&b).await), (Some(true), None), "Forget of b's row drops b's record only");
    }

    /// Something else made where its own worktree was is never used, and stays as it is: a run
    /// fails before anything is checked out or opened, whether a folder was made there by hand, a
    /// repository of its own was, or the recorded folder lies inside the main checkout. Moved away,
    /// the next run makes the worktree again on its branch.
    #[tokio::test]
    async fn something_else_in_its_own_worktrees_folder_is_never_used() {
        let td = tempfile::tempdir().unwrap();
        let root = repo(td.path(), "app");
        let maker = GitMaker::new(td.path().join("worktrees"));
        let owner = Owner { name: "Nightly audit", cwd: root.to_str().unwrap() };
        let own = ensure(&maker, &owner, None).await.unwrap().facts;
        let wt = PathBuf::from(&own.path);
        let made = maker.calls();

        std::fs::remove_dir_all(&wt).unwrap();
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join("notes.txt"), "mine\n").unwrap();
        let err = ensure(&maker, &owner, Some(&own)).await.unwrap_err();
        assert_eq!(err.code, "worktree_replaced", "{}", err.message);
        assert_eq!(maker.calls(), made, "nothing checked out");
        assert_eq!(std::fs::read_to_string(wt.join("notes.txt")).unwrap(), "mine\n", "the folder stays as it is");
        assert!(listed(&root).contains("automation-nightly-audit"), "git's record of it stays too");

        sh(&wt, &["init", "-q", "-b", "main"]);
        assert_eq!(ensure(&maker, &owner, Some(&own)).await.unwrap_err().code, "worktree_replaced", "a repository of its own there");
        assert!(wt.join(".git").is_dir() && wt.join("notes.txt").is_file());

        let inside = root.join("tools");
        std::fs::create_dir_all(&inside).unwrap();
        let there = AutomationWorktree { path: inside.display().to_string(), ..own.clone() };
        assert_eq!(ensure(&maker, &owner, Some(&there)).await.unwrap_err().code, "worktree_replaced", "a folder of the main checkout");
        assert_eq!(maker.calls(), made);

        std::fs::remove_dir_all(&wt).unwrap();
        let again = ensure(&maker, &owner, Some(&own)).await.unwrap();
        assert!(again.again && again.facts.branch == own.branch && Path::new(&again.facts.path).join(".git").is_file(), "{again:?}");
    }

    fn entry(path: &Path, root: &Path, auto: &str, kind: AutomationWorktreeKind) -> MadeWorktree {
        MadeWorktree {
            path: path.display().to_string(),
            repo_root: root.display().to_string(),
            branch: "b".into(),
            automation_id: auto.into(),
            automation_name: format!("{auto} then"),
            herdr_session: "s".into(),
            run_id: None,
            kind,
            created_at: 1,
        }
    }

    /// An entry leaves the ledger once its worktree is gone for good: removed (no folder, not
    /// listed), or its repository deleted. A folder only missing, which git still lists (a disk
    /// that is not mounted), keeps its entry.
    #[tokio::test]
    async fn gone_worktrees_leave_the_ledger_missing_ones_stay() {
        let td = tempfile::tempdir().unwrap();
        let root = repo(td.path(), "app");
        let add = |name: &str| {
            let wt = td.path().join(name);
            sh(&root, &["worktree", "add", "-q", "-b", name, wt.to_str().unwrap(), "main"]);
            wt
        };
        let (removed, missing, there) = (add("removed"), add("missing"), add("there"));
        sh(&root, &["worktree", "remove", removed.to_str().unwrap()]);
        std::fs::remove_dir_all(&missing).unwrap();
        let deleted_repo = td.path().join("deleted");
        let made = [
            entry(&removed, &root, "au1", AutomationWorktreeKind::Run),
            entry(&missing, &root, "au1", AutomationWorktreeKind::Run),
            entry(&there, &root, "au1", AutomationWorktreeKind::Dedicated),
            entry(&deleted_repo.join("wt"), &deleted_repo, "au2", AutomationWorktreeKind::Run),
        ];
        let out = gone(&made).await;
        let want: HashSet<String> = [removed.display().to_string(), deleted_repo.join("wt").display().to_string()].into();
        assert_eq!(out, want);
    }

    fn automation(id: &str, name: &str, mode: AutomationWorktreeMode, own: Option<&str>) -> Automation {
        Automation {
            triggers: vec![],
            watches: vec![],
            id: id.into(),
            name: name.into(),
            enabled: true,
            schedule: "0 3 * * *".into(),
            cwd: "/r".into(),
            worktree: mode != AutomationWorktreeMode::InPlace,
            worktree_mode: Some(mode),
            dedicated: own.map(|p| AutomationWorktree { path: p.into(), branch: "automation/x".into(), repo_root: "/r".into(), created_at: 1 }),
            prompt: "p".into(),
            model: None,
            thinking: None,
            plan: false,
            role_models: Default::default(),
            fallback_chains: Default::default(),
            catch_up: false,
            auto_answer: None,
            herdr_session: "s".into(),
            created_at: 1,
            updated_at: 2,
            next_run_at: None,
            last_run: None,
        }
    }

    fn run(auto: &str, at: i64, branch: Option<&str>, path: &str) -> AutomationRun {
        AutomationRun {
            event: None,
            id: format!("ar{at}"),
            automation_id: auto.into(),
            at,
            trigger: AutomationTrigger::Schedule,
            status: AutomationRunStatus::Started,
            agent_id: None,
            workspace_id: None,
            branch: branch.map(str::to_string),
            path: Some(path.into()),
            worktree_mode: None,
            error: None,
        }
    }

    /// The ledger names a worktree's automation as it is now (renamed), a deleted automation's as
    /// it was, its own worktree as reused by every run only while the automation still runs in it;
    /// worktrees from before the ledger keep the history's join, never through an in-place run.
    #[test]
    fn provenance_names_the_automation_now_and_after_it_is_gone() {
        use AutomationWorktreeKind as K;
        use AutomationWorktreeMode as M;
        let r = Path::new("/r");
        let p = Provenance::new(
            vec![
                automation("au1", "Nightly audit v2", M::Dedicated, Some("/wt/own")),
                automation("au2", "Flaky triage", M::PerRun, Some("/wt/old-own")),
                automation("au3", "Notes", M::InPlace, None),
            ],
            vec![
                entry(Path::new("/wt/own"), r, "au1", K::Dedicated),
                entry(Path::new("/wt/older-own"), r, "au1", K::Dedicated),
                entry(Path::new("/wt/old-own"), r, "au2", K::Dedicated),
                entry(Path::new("/wt/run-1"), r, "au2", K::Run),
                entry(Path::new("/wt/deleted-run"), r, "au9", K::Run),
            ],
            vec![
                run("au2", 5, Some("automation/flaky-triage-20261001-1400"), "/wt/legacy"),
                run("au3", 6, None, "/wt/notes-checkout"),
                run("au2", 7, Some("automation/flaky-triage-20261002-1400"), "/wt/run-1"),
                AutomationRun { worktree_mode: Some(M::PerRun), ..run("au2", 8, Some("automation/flaky-triage-20261003-1400"), "/wt/pruned") },
            ],
        );
        let made_by = |path: &str| p.of(Path::new(path), r);
        let by = |id: &str, name: &str, kind: K, in_use: bool| Some(MadeBy { id: id.into(), name: name.into(), kind, in_use });
        assert_eq!(made_by("/wt/own"), by("au1", "Nightly audit v2", K::Dedicated, true), "its name now; every run works in it");
        assert_eq!(made_by("/wt/own/"), made_by("/wt/own"), "paths match as same_path matches them");
        assert_eq!(made_by("/wt/older-own"), by("au1", "Nightly audit v2", K::Dedicated, false), "a former own worktree");
        assert_eq!(made_by("/wt/old-own"), by("au2", "Flaky triage", K::Dedicated, false), "switched to a fresh worktree per run");
        assert_eq!(made_by("/wt/run-1"), by("au2", "Flaky triage", K::Run, false));
        assert_eq!(made_by("/wt/deleted-run"), by("au9", "au9 then", K::Run, false), "a deleted automation's name as it was");
        assert_eq!(made_by("/wt/legacy"), by("au2", "Flaky triage", K::Run, false), "before the ledger: the history");
        assert_eq!(made_by("/wt/notes-checkout"), None, "an in-place run made no worktree");
        assert_eq!(made_by("/wt/elsewhere"), None);
        assert_eq!(made_by("/wt/pruned"), None, "a newer run's worktree the ledger forgot: not the history's to name");
        let other = Path::new("/r2");
        assert_eq!(p.of(Path::new("/wt/own"), other), None, "another repository's checkout made where its own was");
        assert_eq!(p.of(Path::new("/wt/run-1"), other), None, "…named neither by the ledger nor by the history");
        assert_eq!(p.of(Path::new("/wt/legacy"), other), by("au2", "Flaky triage", K::Run, false), "no ledger entry: the history");
        let folders: Vec<&str> = p.folders().collect();
        assert_eq!(folders, ["/r", "/r", "/wt/legacy", "/wt/notes-checkout", "/wt/run-1", "/wt/pruned"]);
        assert!(p.repo_roots().all(|x| x == "/r"));
    }

    /// Cleanup's "delete all" of an automation goes worktree by worktree through every removal's
    /// checks (`cleanup.remove` with `expect`, as `remove.rs` runs them): a clean run worktree goes,
    /// one with uncommitted changes (git refuses without force) or a locked one stays. Its own
    /// worktree, deleted on its own, is made again by the next run on its branch.
    #[tokio::test]
    async fn an_automations_worktrees_go_safely_and_its_own_comes_back() {
        let td = tempfile::tempdir().unwrap();
        let root = repo(td.path(), "app");
        let maker = GitMaker::new(td.path().join("worktrees"));
        let owner = Owner { name: "Weekly triage", cwd: root.to_str().unwrap() };
        let run_wt = |name: &str| {
            let wt = td.path().join(name);
            sh(&root, &["worktree", "add", "-q", "-b", &format!("automation/{name}"), wt.to_str().unwrap(), "main"]);
            wt
        };
        let (clean, dirty, locked) = (run_wt("triage-1"), run_wt("triage-2"), run_wt("triage-3"));
        std::fs::write(dirty.join("wip.txt"), "x\n").unwrap();
        sh(&root, &["worktree", "lock", locked.to_str().unwrap()]);
        let own = ensure(&maker, &owner, None).await.unwrap().facts;

        remove_like_cleanup(&root, &clean).await.unwrap();
        assert!(!clean.exists());
        assert_eq!(remove_like_cleanup(&root, &dirty).await.unwrap_err().code, "dirty_worktree");
        assert!(dirty.join("wip.txt").exists(), "its changes stay");
        assert_eq!(remove_like_cleanup(&root, &locked).await.unwrap_err().code, "worktree_locked");
        assert!(locked.is_dir());

        remove_like_cleanup(&root, Path::new(&own.path)).await.unwrap();
        assert!(!Path::new(&own.path).exists());
        sh(&root, &["rev-parse", "--verify", "-q", "refs/heads/automation/weekly-triage"]);
        let back = ensure(&maker, &owner, Some(&own)).await.unwrap();
        assert!(back.again && Path::new(&back.facts.path).is_dir());
        assert_eq!(back.facts.branch, own.branch, "on its branch, which Cleanup kept");
    }

    /// Save closes the workspace herdr opened for a worktree it made (runs open their own), never
    /// one herdr handed back because it showed the folder already: a run's, its agent in the only
    /// pane, whose folder was deleted by hand. Nor one herdr can't say it opened now.
    #[tokio::test]
    async fn save_closes_only_a_workspace_opened_for_it() {
        let td = tempfile::tempdir().unwrap();
        let root = repo(td.path(), "app");
        let maker = GitMaker::new(td.path().join("worktrees"));
        let owner = Owner { name: "Weekly triage", cwd: root.to_str().unwrap() };

        let made = make_at_save(&maker, &owner, None).await.unwrap();
        let opened = made.opened.as_ref().unwrap();
        assert!(opened.created);
        assert_eq!(maker.closed(), std::slice::from_ref(&opened.workspace), "the workspace opened for it, closed again");

        // Its first run opens it in a workspace of its own; then its folder is deleted by hand and the
        // automation saved so that it is made again (switched to another mode and back).
        let run_ws = maker.show(Path::new(&made.facts.path));
        std::fs::remove_dir_all(&made.facts.path).unwrap();
        let again = make_at_save(&maker, &owner, Some(&made.facts)).await.unwrap();
        let opened = again.opened.as_ref().unwrap();
        assert!(again.again && Path::new(&again.facts.path).is_dir());
        assert_eq!((opened.workspace.as_str(), opened.created), (run_ws.as_str(), false), "herdr handed back the run's workspace");
        assert_eq!(maker.closed().len(), 1, "the run's workspace, and the agent in it, stay");

        maker.blind.store(true, Ordering::SeqCst);
        let other = make_at_save(&maker, &Owner { name: "Docs sweep", cwd: root.to_str().unwrap() }, None).await.unwrap();
        assert!(!other.opened.unwrap().created && maker.closed().len() == 1, "herdr can't tell: nothing is closed");
    }

    /// Its own worktree deleted in Cleanup, then its branch checked out in the main checkout: it
    /// can't be made again (a run records that), so saves that pause, resume or edit the automation
    /// leave it to the next run. Only a save that leaves it on with none recorded for its mode,
    /// folder and repository (new, switched to this mode, moved) makes it.
    #[tokio::test]
    async fn saves_leave_an_own_worktree_that_cant_be_made_to_the_next_run() {
        let td = tempfile::tempdir().unwrap();
        let root = repo(td.path(), "app");
        let lib = repo(td.path(), "lib");
        let maker = GitMaker::new(td.path().join("worktrees"));
        let cwd = root.display().to_string();
        let owner = Owner { name: "Weekly triage", cwd: &cwd };
        let own = make_at_save(&maker, &owner, None).await.unwrap().facts;
        remove_like_cleanup(&root, Path::new(&own.path)).await.unwrap();
        sh(&root, &["checkout", "-q", &own.branch]);
        let err = ensure(&maker, &owner, Some(&own)).await.unwrap_err();
        assert!(err.message.contains(&own.branch), "{}", err.message);

        let saved = Automation { cwd: cwd.clone(), dedicated: Some(own.clone()), ..automation("au1", "Weekly triage", AutomationWorktreeMode::Dedicated, None) };
        let draft = |enabled: bool| AutomationDraft {
            triggers: None,
            id: Some(saved.id.clone()),
            name: saved.name.clone(),
            enabled,
            schedule: saved.schedule.clone(),
            cwd: cwd.clone(),
            worktree: true,
            worktree_mode: Some(AutomationWorktreeMode::Dedicated),
            prompt: saved.prompt.clone(),
            model: None,
            thinking: None,
            plan: false,
            role_models: Default::default(),
            fallback_chains: Default::default(),
            catch_up: false,
            auto_answer: None,
        };
        let here = Some(root.as_path());
        assert!(!makes_at_save(&draft(false), Some(&saved), here), "pausing it");
        assert!(!makes_at_save(&draft(true), Some(&saved), here), "resuming it, or an edit that keeps mode, folder and repository");
        let per_run = Automation { worktree_mode: Some(AutomationWorktreeMode::PerRun), ..saved.clone() };
        assert!(makes_at_save(&draft(true), Some(&per_run), here), "switched to its own worktree");
        assert!(!makes_at_save(&draft(false), Some(&per_run), here), "…while paused: its next run makes it");
        let moved = AutomationDraft { cwd: lib.display().to_string(), ..draft(true) };
        assert!(makes_at_save(&moved, Some(&saved), Some(lib.as_path())), "moved to another repository");
        assert!(makes_at_save(&draft(true), Some(&saved), Some(lib.as_path())), "recorded for another repository");
        assert!(makes_at_save(&draft(true), Some(&saved), None), "its repository unknown");
        assert!(makes_at_save(&AutomationDraft { id: None, ..draft(true) }, None, here), "a new automation");
        assert!(!makes_at_save(&AutomationDraft { id: None, ..draft(false) }, None, here), "…saved paused");
    }
}
