//! What uses a worktree now (architecture §3.17 "Prune"): a prune deletes nothing in a worktree
//! anything works in, and says what does.
//!
//! * an agent on the board in it, in any state (live: by its workspace or a folder inside);
//! * a service omp's daemon runs for a project folder at or inside it (`omp ps`: a dev server, a
//!   language server), and omp's own units there;
//! * a terminal whose foreground program is not a shell at its prompt (herdr's pane facts);
//! * a process working in it (its current folder inside; a shell at its prompt does not count
//!   there unless it sits in a folder about to go, nor does one that runs its jobs inside its own
//!   process count as idle: nu, elvish, xonsh, PowerShell), running a program from a folder about
//!   to go, or (Linux) holding a file in one open: `/proc` on Linux, the process list's working
//!   folders and programs elsewhere. Processes whose facts can't be read (another user's) don't
//!   count, nor tf-hostd's own children (the scans' `git status` and `gh pr view`, which only
//!   read).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use tf_proto::{Agent, Workspace};

use super::scan;
use crate::herdr_health::idle::{is_shell, runs_jobs_inside};

/// Things named in a refusal at most.
const NAMED: usize = 3;
/// Open files looked at per check at most (Linux): the rest can't make it refuse.
#[cfg(target_os = "linux")]
const FDS: usize = 200_000;

/// How a process uses a worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum How {
    /// Its current folder is in it (`Some`: in this folder about to go).
    Works(Option<String>),
    /// It runs a program from this folder.
    Runs(String),
    /// It holds a file in this folder open (Linux: open files are not looked at elsewhere).
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    Holds(String),
}

/// A process that uses a worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct User {
    pub pid: u32,
    pub name: String,
    pub how: How,
}

impl User {
    pub(crate) fn words(&self) -> String {
        let who = format!("{} (pid {})", self.name, self.pid);
        match &self.how {
            How::Works(None) => format!("{who} runs in it"),
            How::Works(Some(f)) => format!("{who} works in {f}"),
            How::Runs(f) => format!("{who} runs a program from {f}"),
            How::Holds(f) => format!("{who} has files in {f} open"),
        }
    }
}

/// The agents and terminals of the board in the worktree at `path`, in words: live agents in it
/// (any state), and terminals there whose foreground program is not a shell at its prompt.
pub(crate) fn board_users(workspaces: &[Workspace], agents: &[Agent], path: &Path) -> Vec<String> {
    let mut out: Vec<String> = scan::agents_in(workspaces, agents, path)
        .1
        .into_iter()
        .filter(|a| a.parked.is_none())
        .map(|a| format!("agent {} is in it", if a.name.is_empty() { &a.id } else { &a.name }))
        .collect();
    let canon = std::fs::canonicalize(path).ok();
    let inside = |cwd: &str| {
        let c = Path::new(cwd);
        c.starts_with(path) || canon.as_deref().is_some_and(|k| std::fs::canonicalize(c).is_ok_and(|c| c.starts_with(k)))
    };
    for ws in workspaces {
        for pane in ws.tabs.iter().flat_map(|t| &t.panes) {
            if pane.agent_id.is_some() || !pane.cwd.as_deref().is_some_and(inside) {
                continue;
            }
            match pane.process.as_deref() {
                Some(p) if is_shell(p) && !runs_jobs_inside(p) => {}
                Some(p) => out.push(format!("a terminal in it runs {p}")),
                None => {}
            }
        }
    }
    out
}

/// The services of omp's daemon at or inside the worktree at `path` that run, in words; nothing
/// when omp can't be asked (the process check still sees their processes).
pub(crate) async fn service_users(path: &Path) -> Vec<String> {
    let Ok(list) = crate::ops::services::listing().await else {
        return Vec::new();
    };
    let canon = std::fs::canonicalize(path).ok();
    let inside = |d: &str| {
        let d = Path::new(d);
        d.starts_with(path) || canon.as_deref().is_some_and(|k| std::fs::canonicalize(d).is_ok_and(|d| d.starts_with(k)))
    };
    let live = |s: &&tf_proto::Service| crate::ops::services::live(&s.state);
    let mut out = Vec::new();
    for scope in list.scopes.iter().filter(|s| s.project_dir.as_deref().is_some_and(inside)) {
        out.extend(scope.services.iter().filter(live).map(|s| format!("the service {} runs in it", s.name)));
        out.extend(scope.omp_units.iter().filter(live).map(|s| format!("omp's {} runs in it", s.label.as_deref().unwrap_or(&s.name))));
    }
    out
}

/// Processes using the worktree at `root` now (blocking), `folders` the ones about to go (full
/// paths below it), at most `limit`.
pub(crate) fn process_users(root: &Path, folders: &[PathBuf], limit: usize) -> Vec<User> {
    let folders: Going = folders
        .iter()
        .map(|f| (norm(f), f.strip_prefix(root).ok().or_else(|| f.file_name().map(Path::new)).map(|r| r.display().to_string()).unwrap_or_default()))
        .collect();
    platform::users(&norm(root), &folders, limit)
}

/// The folders about to go, by their path as processes' facts give it ([`norm`]), with how a
/// refusal names them.
type Going = HashMap<PathBuf, String>;

/// The folder about to go that `p` is or is in, as a refusal names it: `p`'s own folders looked up,
/// so a path costs its depth, however many folders go (a process's open files are many).
fn going_in<'a>(folders: &'a Going, p: &Path) -> Option<&'a String> {
    if folders.is_empty() {
        return None;
    }
    p.ancestors().find_map(|a| folders.get(a))
}

/// A path as processes' facts give it: canonical (symlinks resolved; Windows without the verbatim
/// prefix, lowercased, as the process list says it), else as it is.
fn norm(p: &Path) -> PathBuf {
    let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    if cfg!(windows) {
        let s = canon.to_string_lossy();
        let s = s.strip_prefix(r"\\?\").unwrap_or(&s);
        PathBuf::from(s.trim_end_matches('\\').to_lowercase())
    } else {
        canon
    }
}

/// How a process whose current folder is `cwd` and program `exe` uses the worktree `root`.
fn how(root: &Path, folders: &Going, name: &str, cwd: Option<&Path>, exe: Option<&Path>) -> Option<How> {
    if let Some(cwd) = cwd {
        if let Some(rel) = going_in(folders, cwd) {
            return Some(How::Works(Some(rel.clone())));
        }
        // A shell at its prompt runs nothing there; one that runs its jobs inside itself may.
        if cwd.starts_with(root) && !(is_shell(name) && !runs_jobs_inside(name)) && !name.starts_with("gitstatusd") {
            return Some(How::Works(None));
        }
    }
    going_in(folders, exe?).map(|rel| How::Runs(rel.clone()))
}

/// The refusal of a prune of the worktree at `path`: what uses it, in words (at most [`NAMED`]).
pub(crate) fn refusal(path: &Path, what: &[String]) -> tf_proto::ApiError {
    let named: Vec<&str> = what.iter().take(NAMED).map(String::as_str).collect();
    let more = what.len().saturating_sub(NAMED);
    let tail = if more > 0 { format!(" (and {more} more)") } else { String::new() };
    tf_proto::ApiError::new("busy", format!("{}: {}{tail}", path.display(), named.join("; ")))
        .with_hint("Nothing was deleted. Prune it once that has stopped, or stop it first.")
        .retryable()
}

#[cfg(target_os = "linux")]
mod platform {
    use std::path::{Path, PathBuf};

    use super::{FDS, Going, How, User, going_in, how};

    /// `/proc`: every process's current folder and program, and its open files.
    pub(super) fn users(root: &Path, folders: &Going, limit: usize) -> Vec<User> {
        let me = std::process::id();
        let mut out = Vec::new();
        let Ok(rd) = std::fs::read_dir("/proc") else {
            return out;
        };
        let mut fds_left = FDS;
        // A path the kernel gives for a folder or file deleted since: no longer the worktree's.
        let live = |p: PathBuf| (!p.to_string_lossy().ends_with(" (deleted)")).then_some(p);
        for e in rd.flatten() {
            if out.len() >= limit {
                break;
            }
            let Some(pid) = e.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
            if pid == me {
                continue;
            }
            let dir = e.path();
            let Ok(line) = std::fs::read_to_string(dir.join("stat")) else { continue };
            let Some(stat) = crate::state::procs::parse_stat(&line) else { continue };
            if stat.exited() || ppid(&line) == Some(me) {
                continue;
            }
            let cwd = std::fs::read_link(dir.join("cwd")).ok().and_then(live);
            let exe = std::fs::read_link(dir.join("exe")).ok().and_then(live);
            if let Some(how) = how(root, folders, &stat.comm, cwd.as_deref(), exe.as_deref()) {
                out.push(User { pid, name: stat.comm, how });
                continue;
            }
            if folders.is_empty() || fds_left == 0 {
                continue;
            }
            let Ok(fds) = std::fs::read_dir(dir.join("fd")) else { continue };
            for fd in fds.flatten() {
                if fds_left == 0 {
                    break;
                }
                fds_left -= 1;
                let Some(target) = std::fs::read_link(fd.path()).ok().and_then(live) else { continue };
                if let Some(rel) = going_in(folders, &target) {
                    out.push(User { pid, name: stat.comm.clone(), how: How::Holds(rel.clone()) });
                    break;
                }
            }
        }
        out
    }

    /// The parent's pid from a `/proc/<pid>/stat` line (the field after the state).
    fn ppid(stat: &str) -> Option<u32> {
        let close = stat.rfind(')')?;
        stat.get(close + 2..)?.split_whitespace().nth(1)?.parse().ok()
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use std::path::Path;

    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    use super::{Going, User, how, norm};

    /// The process list's working folders and programs (macOS: `proc_pidinfo`; Windows: each
    /// process's parameters). Open files are not looked at.
    pub(super) fn users(root: &Path, folders: &Going, limit: usize) -> Vec<User> {
        let me = std::process::id();
        let mut sys = System::new();
        sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cwd(UpdateKind::Always).with_exe(UpdateKind::Always));
        let mut out = Vec::new();
        for (pid, p) in sys.processes() {
            if out.len() >= limit {
                break;
            }
            let pid = pid.as_u32();
            if pid == me || p.thread_kind().is_some() || p.parent().is_some_and(|pp| pp.as_u32() == me) {
                continue;
            }
            let name = p.name().to_string_lossy().into_owned();
            let cwd = p.cwd().map(norm);
            let exe = p.exe().map(norm);
            if let Some(how) = how(root, folders, &name, cwd.as_deref(), exe.as_deref()) {
                out.push(User { pid, name, how });
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A process working in the worktree uses it, a shell at its prompt there does not (unless it
    /// sits in a folder about to go, or runs its jobs inside itself), a program run from a folder
    /// about to go does.
    #[test]
    fn what_counts_as_using_it() {
        let root = Path::new("/wt/a");
        let folders: Going = [(PathBuf::from("/wt/a/target"), "target".to_string()), (PathBuf::from("/wt/a/web/node_modules"), "web/node_modules".to_string())].into();
        let at = |name: &str, cwd: &str, exe: Option<&str>| how(root, &folders, name, Some(Path::new(cwd)), exe.map(Path::new));
        assert_eq!(at("cargo", "/wt/a", None), Some(How::Works(None)));
        assert_eq!(at("zsh", "/wt/a/src", None), None, "a shell at its prompt runs nothing there");
        assert_eq!(at("nu", "/wt/a", None), Some(How::Works(None)), "its jobs run inside it: can't tell");
        assert_eq!(at("bash", "/wt/a/target/debug", None), Some(How::Works(Some("target".into()))));
        assert_eq!(at("tf-hostd", "/tmp/lab", Some("/wt/a/target/debug/tf-hostd")), Some(How::Runs("target".into())));
        assert_eq!(at("vim", "/wt/ab", None), None, "another folder that only starts alike");
        assert_eq!(at("vim", "/wt/a/targets", None), Some(How::Works(None)), "a sibling that only starts like a folder about to go");
        assert_eq!(at("node", "/wt/a/web/node_modules/vite/bin", None), Some(How::Works(Some("web/node_modules".into()))), "deep inside a nested one");
        assert_eq!(at("gitstatusd-linux-x86_64", "/wt/a", None), None);
    }

    /// A real process started in a folder about to go is found through the platform's process
    /// facts, and stops counting once it ended; tf-hostd's own children (its git runs) never count.
    #[cfg(unix)]
    #[test]
    fn a_running_process_in_a_folder_is_found() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        let target = wt.join("target/debug");
        std::fs::create_dir_all(&target).unwrap();
        // Our own child, working in it: one of tf-hostd's reads.
        let mut own = std::process::Command::new("sleep").arg("30").current_dir(&target).spawn().unwrap();
        // Someone else's: a `sleep` the shell leaves behind (reparented), its pid printed.
        let out = std::process::Command::new("sh").args(["-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo $!"]).current_dir(&target).output().unwrap();
        let pid: u32 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
        let found = process_users(&wt, &[wt.join("target")], 50);
        own.kill().unwrap();
        own.wait().unwrap();
        // SAFETY: `pid` is the `sleep` this test started.
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        assert_eq!(found.iter().find(|u| u.pid == pid).map(|u| &u.how), Some(&How::Works(Some("target".into()))), "{found:?}");
        assert!(!found.iter().any(|u| u.pid == own.id()), "tf-hostd's own children only read");
        let gone = (0..100).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            !process_users(&wt, &[wt.join("target")], 50).iter().any(|u| u.pid == pid)
        });
        assert!(gone, "an ended process stops counting");
    }
}
