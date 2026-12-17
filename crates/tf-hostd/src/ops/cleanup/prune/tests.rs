//! Prune on real repositories: what goes (only allowlisted folders git ignores whole), what stays
//! (the worktree, its branch, its uncommitted changes, `.env`, what links point to, a git checkout
//! in a rebuildable folder), and the checks right before (a worktree in use, folders that changed
//! since the plan, a disk or bind mount on a folder).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tf_proto::{ApiError, CleanupPlanRef, CleanupPruneRef, CleanupPruneRun, CleanupPruneTarget, CleanupPrunePlanned, PruneState};

use super::{NOT_STARTED, Runner, Using, daemon_ledger, plan_with};
use crate::ops::cleanup::aside::{self, Ledger, Tomb};
use crate::ops::cleanup::delete;
use crate::ops::cleanup::rebuild::{FolderMemo, Measured, RebuildMemo};
use crate::ops::cleanup::size::{self, Budget, Touched};
use crate::ops::cleanup::{cache, inuse, scan};
use crate::ops::git::tests::sh;

const KB: usize = 1024;

/// A repository whose `.gitignore` ignores `target/`, `node_modules/`, `.venv/`, `build/` and
/// `.env`, and a linked worktree of it on branch `feat` holding a build's output, an install, a
/// virtualenv, a `.env`, uncommitted changes, a symlink named `node_modules` pointing out of it,
/// and a nested repository with a `target/` of its own.
struct Repo {
    _td: tempfile::TempDir,
    root: PathBuf,
    wt: PathBuf,
    outside: PathBuf,
}

fn write(path: &Path, bytes: usize) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, vec![b'x'; bytes]).unwrap();
}

impl Repo {
    fn new() -> Repo {
        let td = tempfile::tempdir().unwrap();
        let root = td.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        sh(&root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join(".gitignore"), "target/\nnode_modules/\n.venv/\nbuild/\n.env\n").unwrap();
        std::fs::write(root.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        std::fs::write(root.join("bun.lock"), "{}\n").unwrap();
        std::fs::write(root.join("uv.lock"), "\n").unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        sh(&root, &["add", "."]);
        sh(&root, &["commit", "-q", "-m", "init"]);
        let wt = td.path().join("wt");
        sh(&root, &["worktree", "add", "-q", "-b", "feat", wt.to_str().unwrap(), "main"]);
        // What a build, an install and a virtualenv leave.
        write(&wt.join("target/debug/deps/libx.rlib"), 300 * KB);
        write(&wt.join("target/debug/x"), 200 * KB);
        #[cfg(unix)]
        std::fs::hard_link(wt.join("target/debug/x"), wt.join("target/debug/deps/x-1234")).unwrap();
        write(&wt.join("node_modules/pkg/index.js"), 120 * KB);
        write(&wt.join("web/node_modules/react/index.js"), 80 * KB);
        write(&wt.join(".venv/lib/site.py"), 60 * KB);
        // What must stay.
        std::fs::write(wt.join(".env"), "SECRET=hunter2\n").unwrap();
        std::fs::write(wt.join("main.rs"), "fn main() { println!(\"dirty\"); }\n").unwrap();
        std::fs::write(wt.join("notes.md"), "untracked\n").unwrap();
        let outside = td.path().join("outside");
        write(&outside.join("precious.txt"), 10);
        #[cfg(unix)]
        {
            std::fs::create_dir_all(wt.join("vendor")).unwrap();
            std::os::unix::fs::symlink(&outside, wt.join("vendor/node_modules")).unwrap();
        }
        // A nested repository (a checkout of something else): left to itself.
        let nested = wt.join("third_party/lib");
        std::fs::create_dir_all(&nested).unwrap();
        sh(&nested, &["init", "-q", "-b", "main"]);
        write(&nested.join("target/out.o"), 10 * KB);
        Repo { _td: td, root, wt, outside }
    }

    fn plan_ref(&self) -> CleanupPlanRef {
        CleanupPlanRef { path: self.wt.display().to_string(), repo_root: Some(self.root.display().to_string()) }
    }

    async fn plan(&self, session: &str, using: &Using) -> CleanupPrunePlanned {
        plan_with(session, &[self.plan_ref()], using).await.worktrees.remove(0)
    }

    fn target(&self, planned: &CleanupPrunePlanned) -> CleanupPruneTarget {
        CleanupPruneTarget {
            path: self.wt.display().to_string(),
            repo_root: Some(self.root.display().to_string()),
            folders: planned.folders.iter().map(|f| CleanupPruneRef { path: f.path.clone(), id: f.id.clone().unwrap(), bytes: f.bytes }).collect(),
        }
    }

    fn git(&self, args: &[&str]) -> String {
        let out = std::process::Command::new("git").args(args).current_dir(&self.wt).output().unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }
}

fn idle() -> Using {
    Arc::new(|_, _| Box::pin(async { None }))
}

/// Only the processes check (`inuse.rs`), as the live checks run it.
fn processes() -> Using {
    Arc::new(|path: PathBuf, folders: Vec<PathBuf>| {
        Box::pin(async move {
            let p = path.clone();
            let users = tokio::task::spawn_blocking(move || inuse::process_users(&p, &folders, 6)).await.unwrap();
            let what: Vec<String> = users.iter().map(inuse::User::words).collect();
            (!what.is_empty()).then(|| inuse::refusal(&path, &what))
        })
    })
}

async fn prune(session: &str, targets: Vec<CleanupPruneTarget>, using: Using) -> CleanupPruneRun {
    let runner = Arc::new(Runner::default());
    runner.begin(&targets).unwrap();
    runner.clone().run(session.to_string(), targets, using).await;
    runner.status(None).await.run.unwrap()
}

fn paths(p: &CleanupPrunePlanned) -> Vec<&str> {
    let mut v: Vec<&str> = p.folders.iter().map(|f| f.path.as_str()).collect();
    v.sort_unstable();
    v
}

fn why<'a>(p: &'a CleanupPrunePlanned, path: &str) -> Option<&'a str> {
    p.kept.iter().find(|k| k.path == path).map(|k| k.why.as_str())
}

/// A clone at `at` with one commit and an uncommitted change, as `pip install -e git+…` leaves one.
fn clone(at: &Path) {
    std::fs::create_dir_all(at).unwrap();
    sh(at, &["init", "-q", "-b", "main"]);
    std::fs::write(at.join("pkg.py"), "v = 1\n").unwrap();
    sh(at, &["add", "."]);
    sh(at, &["commit", "-q", "-m", "pkg"]);
    std::fs::write(at.join("pkg.py"), "v = 2  # uncommitted\n").unwrap();
}

fn status(at: &Path) -> String {
    String::from_utf8_lossy(&std::process::Command::new("git").args(["status", "--porcelain"]).current_dir(at).output().unwrap().stdout).into_owned()
}

/// The plan names exactly the allowlisted folders git ignores whole, with sizes and what makes
/// them again; the prune deletes just those and frees what the plan said. The worktree stays
/// registered on its branch with its uncommitted changes and untracked files, `.env`, the nested
/// repository, and what the symlink points to.
#[tokio::test]
async fn a_prune_deletes_just_the_rebuildable_folders() {
    let repo = Repo::new();
    let planned = repo.plan("prune-test-all", &idle()).await;
    assert_eq!(planned.error, None);
    assert_eq!(paths(&planned), [".venv", "node_modules", "target", "web/node_modules"]);
    let by = |p: &str| planned.folders.iter().find(|f| f.path == p).unwrap();
    assert_eq!(by("target").rebuild.as_deref(), Some("cargo build"));
    assert_eq!(by("web/node_modules").rebuild.as_deref(), Some("bun install"), "the lockfile at the worktree's top");
    assert_eq!(by(".venv").rebuild.as_deref(), Some("uv sync"));
    #[cfg(unix)]
    assert!(by("target").bytes >= (500 * KB) as u64 && by("target").bytes < (700 * KB) as u64, "the hard-linked binary once: {:?}", by("target"));
    assert_eq!(planned.bytes, planned.folders.iter().map(|f| f.bytes).sum::<u64>());
    assert!(planned.folders.windows(2).all(|w| w[0].bytes >= w[1].bytes), "biggest first");
    let head = repo.git(&["rev-parse", "HEAD"]);
    let status = repo.git(&["status", "--porcelain"]);

    let run = prune("prune-test-all", vec![repo.target(&planned)], idle()).await;
    let w = &run.worktrees[0];
    assert_eq!((w.state, &w.error), (PruneState::Done, &None));
    assert!(w.folders.iter().all(|f| f.state == PruneState::Done && f.left == 0), "{w:?}");
    assert_eq!(run.freed, w.freed);
    assert!(run.freed >= planned.bytes * 9 / 10 && run.freed <= planned.bytes + (64 * KB) as u64, "freed {} of {} planned", run.freed, planned.bytes);
    assert!(run.finished_at.is_some());
    for gone in ["target", "node_modules", "web/node_modules", ".venv"] {
        assert!(!repo.wt.join(gone).exists(), "{gone} went");
    }
    assert_eq!(std::fs::read_to_string(repo.wt.join(".env")).unwrap(), "SECRET=hunter2\n");
    assert!(repo.wt.join("web").is_dir(), "its parent folder stays");
    assert!(repo.wt.join("third_party/lib/target/out.o").exists(), "a nested repository is left to itself");
    assert!(repo.outside.join("precious.txt").exists());
    #[cfg(unix)]
    assert!(std::fs::symlink_metadata(repo.wt.join("vendor/node_modules")).unwrap().file_type().is_symlink(), "a symlink named like one is no folder here");
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(repo.git(&["branch", "--show-current"]).trim(), "feat");
    assert_eq!(repo.git(&["status", "--porcelain"]), status, "uncommitted changes and untracked files as they were");
    assert!(String::from_utf8_lossy(&std::process::Command::new("git").args(["worktree", "list"]).current_dir(&repo.root).output().unwrap().stdout).contains("[feat]"));
    // Pruned again: nothing left to do.
    let again = repo.plan("prune-test-all", &idle()).await;
    assert!(again.folders.is_empty() && again.error.is_none(), "{again:?}");
}

/// A folder with an allowlisted name that git doesn't ignore whole stays: one with a tracked file
/// in it, one git doesn't ignore at all; the plan says why.
#[tokio::test]
async fn tracked_or_unignored_folders_stay() {
    let repo = Repo::new();
    write(&repo.wt.join("build/out.bin"), 4 * KB);
    write(&repo.wt.join("build/README"), 10);
    sh(&repo.wt, &["add", "-f", "build/README"]);
    write(&repo.wt.join("dist/app.js"), 4 * KB);
    let planned = repo.plan("prune-test-tracked", &idle()).await;
    assert!(!paths(&planned).contains(&"build") && !paths(&planned).contains(&"dist"));
    let why = |p: &str| planned.kept.iter().find(|k| k.path == p).map(|k| k.why.as_str());
    assert_eq!(why("build"), Some("git tracks files in it"));
    assert_eq!(why("dist"), Some("git does not ignore it"));
    prune("prune-test-tracked", vec![repo.target(&planned)], idle()).await;
    assert!(repo.wt.join("build/out.bin").exists() && repo.wt.join("dist/app.js").exists());
}

/// A worktree something runs in is refused at the plan and again right before the prune: nothing
/// in it is deleted.
#[cfg(unix)]
#[tokio::test]
async fn a_worktree_in_use_is_refused() {
    let repo = Repo::new();
    let planned = repo.plan("prune-test-busy", &processes()).await;
    assert_eq!(planned.error, None, "nothing runs in it yet");
    // A build running in it (a process left behind by a shell, as an agent's would be).
    let out = std::process::Command::new("sh").args(["-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo $!"]).current_dir(repo.wt.join("web")).output().unwrap();
    let pid: i32 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
    let refused = repo.plan("prune-test-busy", &processes()).await;
    let run = prune("prune-test-busy", vec![repo.target(&planned)], processes()).await;
    // SAFETY: `pid` is the `sleep` this test started.
    unsafe { libc::kill(pid, libc::SIGKILL) };
    let e = refused.error.expect("busy");
    assert_eq!(e.code, "busy");
    assert!(e.message.contains(&format!("sleep (pid {pid}) runs in it")), "{}", e.message);
    assert!(refused.folders.is_empty());
    let w = &run.worktrees[0];
    assert_eq!((w.state, w.error.as_ref().map(|e| e.code.as_str())), (PruneState::Kept, Some("busy")));
    assert!(w.folders.iter().all(|f| f.state == PruneState::Kept), "{w:?}");
    assert_eq!(run.freed, 0);
    for kept in ["target", "node_modules", "web/node_modules", ".venv"] {
        assert!(repo.wt.join(kept).exists(), "{kept} stays");
    }
}

/// A process outside the worktree that holds a file open in one of its folders about to go (a
/// virtualenv's python, a build's log) is refused at the plan, and right before the prune before
/// any folder goes, though that folder is the last one: the whole worktree stays as it was.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_file_held_open_in_a_folder_keeps_the_worktree() {
    let repo = Repo::new();
    let planned = repo.plan("prune-test-open", &processes()).await;
    assert_eq!(planned.error, None, "nothing holds it yet");
    assert_eq!(planned.folders.last().map(|f| f.path.as_str()), Some(".venv"), "the smallest, pruned last");
    // Started outside the worktree: only the open file ties it to the folder.
    let held = repo.wt.join(".venv/lib/site.py");
    let out = std::process::Command::new("sh")
        .args(["-c", "exec 3<\"$1\"; sleep 30 </dev/null >/dev/null 2>&1 & echo $!", "sh"])
        .arg(&held)
        .current_dir(&repo.outside)
        .output()
        .unwrap();
    let pid: i32 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
    let refused = repo.plan("prune-test-open", &processes()).await;
    let run = prune("prune-test-open", vec![repo.target(&planned)], processes()).await;
    // SAFETY: `pid` is the `sleep` this test started.
    unsafe { libc::kill(pid, libc::SIGKILL) };
    let e = refused.error.expect("busy");
    assert_eq!(e.code, "busy");
    assert!(e.message.contains(&format!("sleep (pid {pid}) has files in .venv open")), "{}", e.message);
    let w = &run.worktrees[0];
    assert_eq!((w.state, w.error.as_ref().map(|e| e.code.as_str())), (PruneState::Kept, Some("busy")));
    assert!(w.folders.iter().all(|f| f.state == PruneState::Kept), "{w:?}");
    assert_eq!(run.freed, 0);
    for kept in ["target", "node_modules", "web/node_modules", ".venv/lib/site.py"] {
        assert!(repo.wt.join(kept).exists(), "{kept} stays");
    }
}

/// Between the plan and the prune: a folder replaced by another, one turned into a symlink to a
/// folder outside, one that git tracks a file in now, one already gone, and a new one that
/// appeared. Only what is still what the user confirmed goes; nothing outside is touched.
#[cfg(unix)]
#[tokio::test]
async fn what_changed_since_the_plan_is_left() {
    let repo = Repo::new();
    let planned = repo.plan("prune-test-race", &idle()).await;
    assert_eq!(paths(&planned), [".venv", "node_modules", "target", "web/node_modules"]);
    // Replaced: a new `target` (another folder) after a clean build.
    std::fs::rename(repo.wt.join("target"), repo.wt.join("old-target")).unwrap();
    write(&repo.wt.join("target/fresh.o"), KB);
    // A symlink to a folder outside, where the planned folder was.
    std::fs::remove_dir_all(repo.wt.join("web/node_modules")).unwrap();
    write(&repo.outside.join("linked/keep.js"), 10);
    std::os::unix::fs::symlink(repo.outside.join("linked"), repo.wt.join("web/node_modules")).unwrap();
    // Tracked now.
    sh(&repo.wt, &["add", "-f", ".venv/lib/site.py"]);
    // Gone already.
    std::fs::remove_dir_all(repo.wt.join("node_modules")).unwrap();
    // New since the plan: never confirmed.
    write(&repo.wt.join("build/new.o"), KB);

    let run = prune("prune-test-race", vec![repo.target(&planned)], idle()).await;
    let w = &run.worktrees[0];
    let folder = |p: &str| w.folders.iter().find(|f| f.path == p).unwrap();
    assert_eq!(folder("target").state, PruneState::Kept);
    assert!(folder("target").note.as_deref().unwrap().contains("replaced"), "{:?}", folder("target"));
    assert_eq!(folder("web/node_modules").state, PruneState::Kept);
    assert_eq!(folder(".venv").state, PruneState::Kept);
    assert!(folder(".venv").note.as_deref().unwrap().contains("no longer ignores"), "{:?}", folder(".venv"));
    assert_eq!((folder("node_modules").state, folder("node_modules").note.as_deref()), (PruneState::Done, Some("it was gone already")));
    assert!(repo.wt.join("target/fresh.o").exists() && repo.wt.join("old-target/debug/x").exists());
    assert!(repo.outside.join("linked/keep.js").exists(), "nothing behind the symlink");
    assert!(repo.wt.join(".venv/lib/site.py").exists());
    assert!(repo.wt.join("build/new.o").exists(), "only what the user confirmed goes");
    assert_eq!(run.freed, 0);
}

/// A disk mounted on a folder with a rebuildable name is never planned, and one mounted inside a
/// planned folder keeps what is on it. Needs root (a tmpfs mounted for the test); skipped
/// elsewhere.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_disk_mounted_on_a_folder_is_left() {
    let repo = Repo::new();
    let mount = |at: &Path| std::process::Command::new("mount").args(["-t", "tmpfs", "-o", "size=1m", "tfprune"]).arg(at).output().is_ok_and(|o| o.status.success());
    struct Unmount(Vec<PathBuf>);
    impl Drop for Unmount {
        fn drop(&mut self) {
            for m in &self.0 {
                let _ = std::process::Command::new("umount").arg("-l").arg(m).status();
            }
        }
    }
    let on = repo.wt.join("node_modules");
    let inside = repo.wt.join("target/debug/cache");
    std::fs::create_dir_all(&inside).unwrap();
    if !mount(&on) {
        eprintln!("skipped: mounting a tmpfs needs root");
        return;
    }
    let mut guard = Unmount(vec![on.clone()]);
    assert!(mount(&inside));
    guard.0.push(inside.clone());
    std::fs::write(on.join("on-the-disk.js"), "stays").unwrap();
    std::fs::write(inside.join("cached"), "stays too").unwrap();
    let planned = repo.plan("prune-test-mount", &idle()).await;
    assert!(!paths(&planned).contains(&"node_modules"));
    assert_eq!(planned.kept.iter().find(|k| k.path == "node_modules").map(|k| k.why.as_str()), Some("a disk is mounted on it"));
    let run = prune("prune-test-mount", vec![repo.target(&planned)], idle()).await;
    let target = run.worktrees[0].folders.iter().find(|f| f.path == "target").unwrap();
    assert_eq!((target.state, target.left), (PruneState::Done, 1));
    assert_eq!(target.note.as_deref(), Some("a disk is mounted on target/debug/cache"));
    assert_eq!(std::fs::read_to_string(on.join("on-the-disk.js")).unwrap(), "stays");
    assert_eq!(std::fs::read_to_string(inside.join("cached")).unwrap(), "stays too");
    assert!(!repo.wt.join("target/debug/x").exists(), "the rest of it went");
}

/// A clone in a rebuildable folder (`pip install -e git+…` makes one in `.venv/src`) holds work
/// that may be nowhere else: the plan leaves that folder out, saying where the checkout is, and
/// the prune never touches it. One cloned after the plan stays whole with its uncommitted change,
/// noted, while the rest of its folder goes.
#[tokio::test]
async fn a_checkout_in_a_rebuildable_folder_stays() {
    let repo = Repo::new();
    let pkg = repo.wt.join(".venv/src/pkg");
    clone(&pkg);
    let planned = repo.plan("prune-test-checkout", &idle()).await;
    assert_eq!(paths(&planned), ["node_modules", "target", "web/node_modules"], "the virtualenv is left out");
    assert_eq!(why(&planned, ".venv"), Some("it holds a git checkout (src/pkg)"));
    let run = prune("prune-test-checkout", vec![repo.target(&planned)], idle()).await;
    assert_eq!(run.worktrees[0].state, PruneState::Done);
    assert_eq!(std::fs::read_to_string(pkg.join("pkg.py")).unwrap(), "v = 2  # uncommitted\n");
    assert_eq!(status(&pkg), " M pkg.py\n");
    assert!(repo.wt.join(".venv/lib/site.py").exists(), "the virtualenv stays whole");

    let late = Repo::new();
    let planned = late.plan("prune-test-checkout-late", &idle()).await;
    assert!(paths(&planned).contains(&".venv"));
    let pkg = late.wt.join(".venv/src/pkg");
    clone(&pkg);
    let run = prune("prune-test-checkout-late", vec![late.target(&planned)], idle()).await;
    let venv = run.worktrees[0].folders.iter().find(|f| f.path == ".venv").unwrap();
    assert_eq!((venv.state, venv.left, venv.note.as_deref()), (PruneState::Done, 1, Some(".venv/src/pkg is a git checkout")));
    assert_eq!(status(&pkg), " M pkg.py\n");
    assert!(!late.wt.join(".venv/lib").exists(), "the rest of it went");
}

/// A plan shows the scans' measurement of a folder only while nothing came or went in it since
/// (its folders' fingerprint): a checkout cloned into it after the scan measured it is found.
#[tokio::test]
async fn a_scan_measurement_holds_only_while_its_folder_does() {
    let repo = Repo::new();
    let venv = repo.wt.join(".venv");
    let fingerprint = size::fingerprint(&venv, Budget::new(u64::MAX, Duration::from_secs(10)), &mut Touched::default()).unwrap();
    let folder = FolderMemo {
        path: ".venv".into(),
        ino: size::stamp(&std::fs::symlink_metadata(&venv).unwrap()).0,
        fingerprint,
        ignored: true,
        checkout: false,
        rebuild: Some("uv sync".into()),
        measured: Some(Measured { bytes: 4242, shared: 0, files: 1, partial: false }),
        measured_at: crate::util::now_ms(),
    };
    let memo = RebuildMemo { tree: Default::default(), ignored_at: crate::util::now_ms(), folders: vec![folder] };
    scan::hold("prune-test-memo", cache::Facts { rebuild: [(repo.wt.display().to_string(), memo)].into(), ..Default::default() });
    let planned = repo.plan("prune-test-memo", &idle()).await;
    assert_eq!(planned.folders.iter().find(|f| f.path == ".venv").map(|f| f.bytes), Some(4242), "the scans' measurement, its folder as it was");
    std::fs::create_dir_all(venv.join("src/pkg/.git")).unwrap();
    let again = repo.plan("prune-test-memo", &idle()).await;
    assert!(!paths(&again).contains(&".venv"), "{again:?}");
    assert_eq!(why(&again, ".venv"), Some("it holds a git checkout (src/pkg)"));
}

/// A bind mount of a folder on the same file system (same device: only its mount id tells it) on
/// a folder with a rebuildable name is never planned, and one inside a planned folder is never
/// entered: what it shows stays, uncounted. Needs root; skipped elsewhere.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_bind_mount_is_left() {
    let repo = Repo::new();
    let data = repo.outside.join("data");
    write(&data.join("precious.bin"), 400 * KB);
    let bind = |at: &Path| std::process::Command::new("mount").arg("--bind").arg(&data).arg(at).output().is_ok_and(|o| o.status.success());
    struct Unmount(Vec<PathBuf>);
    impl Drop for Unmount {
        fn drop(&mut self) {
            for m in &self.0 {
                let _ = std::process::Command::new("umount").arg("-l").arg(m).status();
            }
        }
    }
    let on = repo.wt.join("node_modules");
    let inside = repo.wt.join("target/debug/cache");
    std::fs::create_dir_all(&inside).unwrap();
    if !bind(&on) {
        eprintln!("skipped: a bind mount needs root");
        return;
    }
    let mut guard = Unmount(vec![on.clone()]);
    assert!(bind(&inside));
    guard.0.push(inside.clone());
    let planned = repo.plan("prune-test-bind", &idle()).await;
    assert!(!paths(&planned).contains(&"node_modules"));
    assert_eq!(why(&planned, "node_modules"), Some("a disk is mounted on it"));
    let target = planned.folders.iter().find(|f| f.path == "target").unwrap().bytes;
    assert!(target < (700 * KB) as u64, "what the bind mount shows is not counted: {target}");
    let run = prune("prune-test-bind", vec![repo.target(&planned)], idle()).await;
    let t = run.worktrees[0].folders.iter().find(|f| f.path == "target").unwrap();
    assert_eq!((t.state, t.left, t.note.as_deref()), (PruneState::Done, 1, Some("a disk is mounted on target/debug/cache")));
    assert!(data.join("precious.bin").exists() && inside.join("precious.bin").exists());
    assert!(!repo.wt.join("target/debug/x").exists(), "the rest of it went");
}

/// A plan answers in time: a worktree it has no time left for is answered `timeout` (ask again),
/// and a folder it has no time left to measure shows the scans' own measurement, said as such
/// (`scannedAt`), never a lower bound cut short.
#[tokio::test]
async fn a_plan_out_of_time_says_so() {
    let repo = Repo::new();
    let late = super::planned("prune-test-late", &repo.plan_ref(), Instant::now(), &idle()).await;
    let e = late.error.expect("no time left");
    assert!(e.code == "timeout" && e.retryable && late.folders.is_empty(), "{e:?}");

    let venv = repo.wt.join(".venv");
    let folder = FolderMemo {
        path: ".venv".into(),
        ino: size::stamp(&std::fs::symlink_metadata(&venv).unwrap()).0,
        ignored: true,
        rebuild: Some("uv sync".into()),
        measured: Some(Measured { bytes: 4242, shared: 0, files: 1, partial: false }),
        measured_at: 1,
        ..Default::default()
    };
    let memo = RebuildMemo { folders: vec![folder], ..Default::default() };
    scan::hold("prune-test-late", cache::Facts { rebuild: [(repo.wt.display().to_string(), memo)].into(), ..Default::default() });
    let deadline = Instant::now() + Duration::from_secs(3);
    // What uses it is asked last before the measurements: they find almost no time left.
    let slow: Using = Arc::new(move |_, _| Box::pin(async move { tokio::time::sleep_until(tokio::time::Instant::from_std(deadline - Duration::from_millis(100))).await; None }));
    let planned = super::planned("prune-test-late", &repo.plan_ref(), deadline, &slow).await;
    let v = planned.folders.iter().find(|f| f.path == ".venv").expect("the virtualenv");
    assert_eq!((v.bytes, v.scanned_at, v.rebuild.as_deref()), (4242, Some(1), Some("uv sync")));
    assert!(planned.folders.iter().filter(|f| f.path != ".venv").all(|f| f.scanned_at.is_none()), "never measured by a scan: measured now");
}

/// A worktree with more rebuildable folders than a plan takes says not all of them are in it.
#[tokio::test]
async fn a_plan_says_when_it_leaves_folders_out() {
    let repo = Repo::new();
    for i in 0..300 {
        write(&repo.wt.join(format!("packages/p{i}/node_modules/x.js")), 10);
    }
    let planned = repo.plan("prune-test-many", &idle()).await;
    assert!(planned.incomplete && planned.folders.len() == 256, "{} folders", planned.folders.len());
    let few = Repo::new();
    assert!(!few.plan("prune-test-few", &idle()).await.incomplete);
}

/// Stop: the run says so at once; the folder going when it is pressed stops within 64 entries, its
/// old name free and what is left of it set aside, recorded in the ledger at its size; the folders
/// not started stay as they were. A tf-hostd started again lists it from its ledger (no run of its
/// own), never a folder that only looks like one; removing it deletes just that, and only it, and
/// the worktree stays as it was.
#[tokio::test]
async fn a_stopped_prune_leaves_its_folder_set_aside_until_removed() {
    let repo = Repo::new();
    for i in 0..400 {
        write(&repo.wt.join(format!("node_modules/dep{}/f{i}.js", i % 20)), 700);
    }
    let home = repo._td.path().join("hostd");
    std::fs::create_dir_all(&home).unwrap();
    let planned = repo.plan("prune-test-stop", &idle()).await;
    assert_eq!(planned.folders[0].path, "node_modules", "the biggest goes first: {:?}", planned.folders);
    let head = repo.git(&["rev-parse", "HEAD"]);
    let status = repo.git(&["status", "--porcelain"]);

    let runner = Arc::new(Runner::new(Ledger::open(&home)));
    let stopper = runner.clone();
    // Stop is pressed as the first folder is about to go.
    let stop_first: Using = Arc::new(move |_, about: Vec<PathBuf>| {
        if about.len() == 4 {
            stopper.cancel();
            let s = stopper.slot();
            assert!(s.running && s.run.as_ref().is_some_and(|r| r.stopped && r.finished_at.is_none()), "Stop is said at once, while it runs");
        }
        Box::pin(async { None })
    });
    runner.begin(&[repo.target(&planned)]).unwrap();
    runner.clone().run("prune-test-stop".into(), vec![repo.target(&planned)], stop_first).await;
    let after = runner.status(None).await;
    let run = after.run.unwrap();
    let w = &run.worktrees[0];
    let folder = |p: &str| w.folders.iter().find(|f| f.path == p).unwrap();
    assert!(run.stopped && run.finished_at.is_some());
    let nm = folder("node_modules");
    assert_eq!(nm.state, PruneState::Stopped, "{nm:?}");
    assert!(nm.freed > 0 && nm.note.as_deref().unwrap().starts_with("stopped partway: what is left of it waits as .teleflock-pruning.node_modules."), "{nm:?}");
    for kept in ["target", "web/node_modules", ".venv"] {
        assert_eq!((folder(kept).state, folder(kept).note.as_deref()), (PruneState::Kept, Some(NOT_STARTED)));
        assert!(repo.wt.join(kept).exists(), "{kept} as it was");
    }
    assert_eq!(w.state, PruneState::Stopped);
    assert!(!repo.wt.join("node_modules").exists(), "its old name is free");
    let [left] = after.leftovers.as_slice() else { panic!("one leftover: {:?}", after.leftovers) };
    assert_eq!((left.worktree.as_str(), left.path.as_str(), left.rebuild.as_deref()), (repo.wt.to_str().unwrap(), "node_modules", Some("bun install")));
    assert_eq!(left.bytes, planned.folders[0].bytes - nm.freed, "what is left of it");
    assert!(repo.wt.join(&left.name).join("dep0").exists() || std::fs::read_dir(repo.wt.join(&left.name)).unwrap().next().is_some(), "what is left waits");

    // tf-hostd starts again: its own ledger, no run.
    std::fs::create_dir_all(repo.wt.join(".teleflock-pruning.dist.0badc0de")).unwrap();
    let again = Arc::new(Runner::new(Ledger::open(&home)));
    let listed = again.status(None).await;
    assert!(listed.run.is_none());
    assert_eq!(listed.leftovers, after.leftovers, "listed again from the ledger, and only it");
    assert_eq!(again.begin_leftovers(&["nope".into()]).unwrap_err().code, "invalid_params");
    let jobs = again.begin_leftovers(std::slice::from_ref(&left.name)).unwrap();
    again.clone().remove_leftovers("prune-test-stop".into(), jobs, idle()).await;
    let removed = again.status(None).await;
    let run = removed.run.unwrap();
    assert!(run.leftovers && !run.stopped && run.planned == left.bytes, "{run:?}");
    let f = &run.worktrees[0].folders[0];
    assert!(f.state == PruneState::Done && f.freed > 0 && f.path == "node_modules", "{f:?}");
    assert!(removed.leftovers.is_empty() && !repo.wt.join(&left.name).exists());
    assert!(Ledger::open(&home).list().is_empty(), "nothing recorded any more");
    assert!(repo.wt.join(".teleflock-pruning.dist.0badc0de").exists(), "a folder that only looks set aside is never touched");
    assert_eq!(std::fs::read_to_string(repo.wt.join(".env")).unwrap(), "SECRET=hunter2\n");
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    let now = repo.git(&["status", "--porcelain"]);
    assert_eq!(now.lines().filter(|l| !l.contains(".teleflock-pruning.dist.")).collect::<Vec<_>>(), status.lines().collect::<Vec<_>>(), "uncommitted changes as they were");
}

/// `folder` of the worktree set aside as a prune stopped at once leaves it: renamed in its folder
/// to a name of its own, recorded in `ledger`.
fn set_aside(repo: &Repo, folder: &str, ledger: &Ledger) -> Tomb {
    let from = repo.wt.join(folder);
    let name = aside::name_for(&from.file_name().unwrap().to_string_lossy());
    let to = from.parent().unwrap().join(&name);
    std::fs::rename(&from, &to).unwrap();
    let id = delete::id_of(&to, &std::fs::symlink_metadata(&to).unwrap()).unwrap();
    let t = Tomb { worktree: repo.wt.display().to_string(), path: folder.into(), name, id, at: 1, bytes: 1, rebuild: None };
    ledger.add(t.clone()).unwrap();
    t
}

/// Removing what is left is checked again right before, as a prune is: something using the
/// worktree or that folder (asked about it by its name now) keeps it set aside, listed, nothing
/// deleted, and once nothing does it goes; one whose worktree git no longer lists as a linked
/// worktree is never touched.
#[tokio::test]
async fn removing_what_is_left_checks_its_worktree_again() {
    let repo = Repo::new();
    let runner = Arc::new(Runner::default());
    let t = set_aside(&repo, "node_modules", &runner.ledger);
    let at = repo.wt.join(&t.name);
    let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = asked.clone();
    let busy: Using = Arc::new(move |path: PathBuf, folders: Vec<PathBuf>| {
        seen.lock().unwrap().extend(folders);
        Box::pin(async move { Some(ApiError::new("busy", format!("{}: agent lab is working in it", path.display()))) })
    });
    let jobs = runner.begin_leftovers(std::slice::from_ref(&t.name)).unwrap();
    runner.clone().remove_leftovers("prune-test-left".into(), jobs, busy).await;
    let kept = runner.status(None).await;
    let w = &kept.run.as_ref().unwrap().worktrees[0];
    assert_eq!((w.state, w.folders[0].state, w.error.as_ref().map(|e| e.code.as_str())), (PruneState::Kept, PruneState::Kept, Some("busy")), "{w:?}");
    assert!(w.folders[0].note.as_deref().unwrap().ends_with("agent lab is working in it"));
    assert_eq!(*asked.lock().unwrap(), std::slice::from_ref(&at), "asked about that folder, by its name now");
    assert!(at.join("pkg/index.js").exists() && kept.leftovers.iter().any(|l| l.name == t.name), "still set aside, listed");
    let jobs = runner.begin_leftovers(std::slice::from_ref(&t.name)).unwrap();
    runner.clone().remove_leftovers("prune-test-left".into(), jobs, idle()).await;
    let done = runner.status(None).await;
    assert_eq!(done.run.unwrap().worktrees[0].folders[0].state, PruneState::Done);
    assert!(!at.exists() && done.leftovers.is_empty() && runner.ledger.list().is_empty());

    // git no longer lists it as a linked worktree (its admin dir gone): nothing is touched.
    let gone = Repo::new();
    let runner = Arc::new(Runner::default());
    let t = set_aside(&gone, "target", &runner.ledger);
    std::fs::remove_dir_all(gone.root.join(".git/worktrees/wt")).unwrap();
    let jobs = runner.begin_leftovers(std::slice::from_ref(&t.name)).unwrap();
    runner.clone().remove_leftovers("prune-test-left".into(), jobs, idle()).await;
    let after = runner.status(None).await;
    let w = &after.run.as_ref().unwrap().worktrees[0];
    assert_eq!((w.folders[0].state, w.error.as_ref().map(|e| e.code.as_str())), (PruneState::Kept, Some("not_git_repo")), "{w:?}");
    assert!(gone.wt.join(&t.name).join("debug/x").exists() && after.leftovers.iter().any(|l| l.name == t.name));
}

/// A plan never looks into a folder its daemon's ledger lists as set aside in the worktree (what
/// is left of it is its own), and only into that one: a folder only named like one is the user's,
/// its rebuildable folders offered as any other's.
#[tokio::test]
async fn a_plan_looks_into_no_folder_the_ledger_lists_as_set_aside() {
    let repo = Repo::new();
    write(&repo.wt.join("node_modules/pkg/node_modules/dep/i.js"), KB);
    let t = set_aside(&repo, "node_modules", daemon_ledger());
    write(&repo.wt.join(".teleflock-pruning.dist.0badc0de/pkg/node_modules/y.js"), KB);
    let planned = repo.plan("prune-test-aside", &idle()).await;
    assert_eq!(planned.error, None);
    assert_eq!(paths(&planned), [".teleflock-pruning.dist.0badc0de/pkg/node_modules", ".venv", "target", "web/node_modules"], "never {}", t.name);
}

/// Never a main checkout or a folder that is no linked worktree; one run at a time; a folder
/// path that is not plain below the worktree, is in a checkout's own folder (`.git`, `.hg`, …), or
/// has no rebuildable name is refused before anything runs.
#[tokio::test]
async fn only_linked_worktrees_one_run_at_a_time() {
    let repo = Repo::new();
    let main = plan_with("prune-test-refuse", &[CleanupPlanRef { path: repo.root.display().to_string(), repo_root: None }], &idle()).await;
    assert_eq!(main.worktrees[0].error.as_ref().map(|e| e.code.as_str()), Some("not_git_repo"));
    let plain = repo.outside.clone();
    let other = plan_with("prune-test-refuse", &[CleanupPlanRef { path: plain.display().to_string(), repo_root: None }], &idle()).await;
    assert_eq!(other.worktrees[0].error.as_ref().map(|e| e.code.as_str()), Some("not_git_repo"));
    let planned = repo.plan("prune-test-refuse", &idle()).await;
    let runner = Runner::default();
    for path in ["../outside", "data", ".env", "third_party/lib/.git/modules/x/target", "vendor/.GIT/node_modules", "vendor/.hg/node_modules", "_darcs/target"] {
        let mut bad = repo.target(&planned);
        bad.folders[0].path = path.into();
        assert_eq!(runner.begin(&[bad]).unwrap_err().code, "invalid_params", "{path}");
    }
    runner.begin(&[repo.target(&planned)]).unwrap();
    assert_eq!(runner.begin(&[repo.target(&planned)]).unwrap_err().code, "busy");
}
