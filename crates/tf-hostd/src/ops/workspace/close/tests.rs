use std::collections::HashSet;
#[cfg(unix)]
use std::sync::{Arc, Mutex};

#[cfg(unix)]
use serde_json::{json, Value};
use tf_herdr::{HerdrError, PaneInfo, WorkspaceInfo, WorkspaceWorktree};
use tf_proto::{CloseOutcome, CloseResult};
#[cfg(unix)]
use tokio_util::sync::CancellationToken;

use super::*;
#[cfg(unix)]
use crate::state::StateHandle;

// ───────────────────────────── the decision ─────────────────────────────

fn idle(id: &str) -> PaneNow {
    PaneNow { id: id.into(), agent: None, running: Some(vec![]) }
}

fn look(panes: Vec<PaneNow>, in_workspace: usize, main_checkout: bool) -> Look {
    Look { panes, in_workspace, main_checkout }
}

fn confirm(running: &[&str], agents: &[&str], unsure: bool) -> Step {
    Step::Confirm(CloseResult {
        outcome: CloseOutcome::Confirm,
        running: running.iter().map(|s| s.to_string()).collect(),
        agents: agents.iter().map(|s| s.to_string()).collect(),
        unsure,
    })
}

#[test]
fn an_idle_shell_closes_at_once() {
    let pane = Target::Pane("w1:p1");
    // The only pane of a plain workspace (herdr closes the workspace with it), or one of several.
    assert_eq!(plan(pane, &look(vec![idle("w1:p1")], 1, false), true), Step::Direct);
    assert_eq!(plan(pane, &look(vec![idle("w1:p1")], 3, true), true), Step::Direct);
}

/// The reported case: `main · bash`, the last pane of a repository's main checkout that linked
/// worktrees are grouped under. herdr would close them all (or refuse): it closes alone.
#[test]
fn the_last_pane_of_a_main_checkout_closes_its_workspace_alone() {
    let alone = Step::Alone { first: vec![], last: "w1:p1".into() };
    assert_eq!(plan(Target::Pane("w1:p1"), &look(vec![idle("w1:p1")], 1, true), true), alone);
    assert_eq!(plan(Target::Pane("w1:p1"), &look(vec![idle("w1:p1")], 1, true), false), alone);
    // Its last tab, or the workspace: the others close, the last one moves out.
    let all = vec![idle("w1:p1"), idle("w1:p2"), idle("w1:p3")];
    let three = Step::Alone { first: vec!["w1:p1".into(), "w1:p2".into()], last: "w1:p3".into() };
    assert_eq!(plan(Target::Tab("w1:t1"), &look(all.clone(), 3, true), true), three);
    assert_eq!(plan(Target::Workspace("w1"), &look(all, 3, true), true), three);
    // A tab that leaves another one open: herdr's own close.
    assert_eq!(plan(Target::Tab("w1:t2"), &look(vec![idle("w1:p2")], 3, true), true), Step::Direct);
}

#[test]
fn something_running_asks_first_naming_it() {
    let npm = PaneNow { running: Some(vec!["npm run dev".into()]), ..idle("w1:p1") };
    let jobs = PaneNow { running: Some(vec!["sleep 1000".into(), "npm run dev".into()]), ..idle("w1:p2") };
    let target = Target::Tab("w1:t1");
    let l = look(vec![npm, jobs], 2, false);
    assert_eq!(plan(target, &l, true), confirm(&["npm run dev", "sleep 1000"], &[], false));
    // Asked again with `stop` (and the older methods, whose apps asked): it closes.
    assert_eq!(plan(target, &l, false), Step::Direct);
    // What runs can't be told (Windows): asked too.
    let unknown = PaneNow { running: None, ..idle("w1:p1") };
    assert_eq!(plan(Target::Pane("w1:p1"), &look(vec![unknown], 1, true), true), confirm(&[], &[], true));
}

#[test]
fn an_agent_is_never_closed_by_its_pane_and_named_for_a_tab() {
    let fix = PaneNow { id: "w1:p1".into(), agent: Some("fix".into()), running: Some(vec![]) };
    // Its pane: refused even when the user confirmed (its card stops it or marks it done).
    assert_eq!(plan(Target::Pane("w1:p1"), &look(vec![fix.clone()], 1, true), false), Step::Agent("fix".into()));
    assert_eq!(plan(Target::Pane("w1:p1"), &look(vec![fix.clone()], 2, false), true), Step::Agent("fix".into()));
    // A tab or workspace holding it: asked, by name; with `stop` it closes (the main checkout alone).
    let l = look(vec![fix, idle("w1:p2")], 2, true);
    assert_eq!(plan(Target::Workspace("w1"), &l, true), confirm(&[], &["fix"], false));
    assert_eq!(plan(Target::Workspace("w1"), &l, false), Step::Alone { first: vec!["w1:p1".into()], last: "w1:p2".into() });
}

#[test]
fn a_missing_target_is_gone() {
    assert_eq!(plan(Target::Pane("w9:p9"), &look(vec![], 0, false), true), Step::Gone);
    assert_eq!(plan(Target::Tab("w9:t9"), &look(vec![], 2, true), false), Step::Gone);
}

/// herdr's confirm-close setting: `pane.close` / `tab.close` answer `confirmation_required` where
/// they would take a group down, `workspace.close` `workspace_group_close_required`.
#[test]
fn herdrs_group_guards_are_told_apart() {
    assert!(group_guard(&HerdrError::new("confirmation_required", "closing this pane would close a worktree group")));
    assert!(group_guard(&HerdrError::new("workspace_group_close_required", "workspace has linked worktree workspaces; use --group")));
    assert!(!group_guard(&HerdrError::new("pane_not_found", "pane w9:p9 not found")));
    let r = refused(HerdrError::new("worktree_operation_in_progress", "Restored worktree is still loading. Try again shortly."), Target::Pane("w1:p1"));
    assert!(r.code == "busy" && r.retryable && !r.message.contains("worktree_operation"), "{r:?}");
    let r = refused(HerdrError::new("pane_close_failed", "something odd"), Target::Tab("w1:t1"));
    assert_eq!(r.message, "The tab didn't close.");
    assert_eq!(r.hint.as_deref(), Some("herdr answered: something odd. Try again in a moment."));
}

fn info(id: &str, main: Option<(&str, bool)>, panes: u32) -> WorkspaceInfo {
    WorkspaceInfo {
        workspace_id: id.into(),
        pane_count: panes,
        tab_count: 1,
        worktree: main.map(|(key, linked)| WorkspaceWorktree { repo_key: key.into(), is_linked_worktree: linked, ..Default::default() }),
        ..Default::default()
    }
}

#[test]
fn the_main_checkout_herdr_opened_with_a_worktree_is_found() {
    let before: HashSet<String> = ["w1".to_string()].into();
    let now = [info("w1", Some(("/r/b/.git", false)), 1), info("w2", Some(("/r/a/.git", false)), 1), info("w3", Some(("/r/a/.git", true)), 1)];
    assert_eq!(opened_main_checkout(&before, &now, "/r/a/.git").as_deref(), Some("w2"));
    // One that was open before stays, as does another repository's.
    let before: HashSet<String> = ["w1".to_string(), "w2".to_string()].into();
    assert_eq!(opened_main_checkout(&before, &now, "/r/a/.git"), None);
    assert_eq!(opened_main_checkout(&HashSet::new(), &now, "/r/c/.git"), None);
}

#[test]
fn only_a_lone_idle_shell_is_closed_again() {
    let pane = |id: &str| PaneInfo { pane_id: id.into(), ..Default::default() };
    let ws = info("w2", Some(("/r/a/.git", false)), 1);
    let none = HashSet::new();
    assert_eq!(holds(&ws, &[pane("w2:p1")], &none, Some(&[])), Holds::IdleShell("w2:p1".into()));
    // Still starting (its startup files run something), or can't be told: wait.
    assert_eq!(holds(&ws, &[pane("w2:p1")], &none, Some(&["nvm use".to_string()])), Holds::Busy);
    assert_eq!(holds(&ws, &[pane("w2:p1")], &none, None), Holds::Busy);
    // An agent, a second pane or tab: someone uses it.
    let omp = PaneInfo { agent: Some("omp".into()), ..pane("w2:p1") };
    assert_eq!(holds(&ws, &[omp], &none, Some(&[])), Holds::More);
    assert_eq!(holds(&ws, &[pane("w2:p1")], &HashSet::from(["w2:p1".to_string()]), Some(&[])), Holds::More);
    assert_eq!(holds(&info("w2", None, 2), &[pane("w2:p1"), pane("w2:p2")], &none, Some(&[])), Holds::More);
    assert_eq!(holds(&WorkspaceInfo { tab_count: 2, ..ws.clone() }, &[pane("w2:p1")], &none, Some(&[])), Holds::More);
}

// ───────────────────────────── a herdr that closes like herdr ─────────────────────────────

#[cfg(unix)]
/// One fake herdr workspace: `key` is its worktree membership (`repo_key`, linked).
#[derive(Clone)]
struct Ws {
    id: String,
    key: Option<(String, bool)>,
    panes: Vec<Pane>,
}

#[cfg(unix)]
#[derive(Clone)]
struct Pane {
    id: String,
    tab: String,
    /// What `pane.process_info` says: the shell, and the job in front of it.
    shell: Option<u32>,
    front: Option<(u32, String)>,
}

#[cfg(unix)]
/// herdr's closing rules (`src/app/actions.rs` `workspace_close_indices`, `api/panes.rs`
/// `close_pane`, `api/workspaces.rs`, `api/panes.rs` `handle_pane_move`, v0.9.5).
#[derive(Default)]
struct Herdr {
    ws: Vec<Ws>,
    next: u32,
    confirm_close: bool,
    /// The next `pane.close` / `tab.close` refuses as if a worktree had just been grouped under it.
    guard_next: bool,
    calls: Vec<String>,
}

#[cfg(unix)]
impl Herdr {
    fn find(&self, pane: &str) -> Option<(usize, usize)> {
        self.ws.iter().enumerate().find_map(|(w, ws)| ws.panes.iter().position(|p| p.id == pane).map(|p| (w, p)))
    }

    /// The workspaces closing `w` closes.
    fn closes(&self, w: usize, group: bool) -> Vec<usize> {
        let Some((key, false)) = self.ws[w].key.clone() else { return vec![w] };
        let members: Vec<usize> = (0..self.ws.len()).filter(|&i| self.ws[i].key.as_ref().is_some_and(|(k, _)| *k == key)).collect();
        if members.len() < 2 || (!group && members.iter().any(|&i| i != w && self.ws[i].key.as_ref().is_some_and(|(_, l)| !l))) {
            return vec![w];
        }
        members
    }

    fn remove(&mut self, mut idx: Vec<usize>) {
        idx.sort_unstable();
        for i in idx.into_iter().rev() {
            self.ws.remove(i);
        }
    }

    fn ws_json(&self, w: &Ws) -> Value {
        let tabs: HashSet<&str> = w.panes.iter().map(|p| p.tab.as_str()).collect();
        let worktree = w.key.as_ref().map(|(k, l)| json!({ "repo_key": k, "is_linked_worktree": l, "checkout_path": "/r", "repo_name": "r", "repo_root": "/r" }));
        json!({ "workspace_id": w.id, "label": w.id, "pane_count": w.panes.len(), "tab_count": tabs.len(), "worktree": worktree })
    }

    fn pane_json(w: &Ws, p: &Pane) -> Value {
        json!({ "pane_id": p.id, "terminal_id": format!("term-{}", p.id), "workspace_id": w.id, "tab_id": p.tab })
    }

    fn answer(&mut self, method: &str, params: &Value) -> Result<Value, (&'static str, String)> {
        let s = |k: &str| params[k].as_str().unwrap_or_default().to_string();
        self.calls.push(format!("{method} {}", ["pane_id", "tab_id", "workspace_id"].iter().map(|k| s(k)).find(|v| !v.is_empty()).unwrap_or_default()));
        let gone = |what: &str, id: String| (if what == "pane" { "pane_not_found" } else if what == "tab" { "tab_not_found" } else { "workspace_not_found" }, format!("{what} {id} not found"));
        match method {
            "ping" => Ok(json!({ "type": "pong", "version": "0.9.5", "protocol": 22 })),
            "workspace.list" => Ok(json!({ "workspaces": self.ws.iter().map(|w| self.ws_json(w)).collect::<Vec<_>>() })),
            "workspace.get" => {
                let w = self.ws.iter().find(|w| w.id == s("workspace_id")).ok_or_else(|| gone("workspace", s("workspace_id")))?;
                Ok(json!({ "workspace": self.ws_json(w) }))
            }
            "pane.list" => {
                let w = self.ws.iter().find(|w| w.id == s("workspace_id")).ok_or_else(|| gone("workspace", s("workspace_id")))?;
                Ok(json!({ "panes": w.panes.iter().map(|p| Self::pane_json(w, p)).collect::<Vec<_>>() }))
            }
            "pane.get" => {
                let (w, p) = self.find(&s("pane_id")).ok_or_else(|| gone("pane", s("pane_id")))?;
                Ok(json!({ "pane": Self::pane_json(&self.ws[w], &self.ws[w].panes[p]) }))
            }
            "tab.get" => {
                let w = self.ws.iter().find(|w| w.panes.iter().any(|p| p.tab == s("tab_id"))).ok_or_else(|| gone("tab", s("tab_id")))?;
                Ok(json!({ "tab": { "tab_id": s("tab_id"), "workspace_id": w.id } }))
            }
            "pane.process_info" => {
                let (w, p) = self.find(&s("pane_id")).ok_or_else(|| gone("pane", s("pane_id")))?;
                let p = &self.ws[w].panes[p];
                let front = match (&p.front, p.shell) {
                    (Some((pid, cmd)), _) => json!([{ "pid": pid, "name": cmd.split(' ').next(), "cmdline": cmd }]),
                    (None, Some(shell)) => json!([{ "pid": shell, "name": "sh", "cmdline": "sh" }]),
                    (None, None) => json!([]),
                };
                Ok(json!({ "process_info": { "pane_id": p.id, "shell_pid": p.shell, "foreground_process_group_id": p.front.as_ref().map(|f| f.0).or(p.shell), "foreground_processes": front } }))
            }
            "pane.close" | "tab.close" => {
                let (w, panes): (usize, Vec<String>) = if method == "pane.close" {
                    let (w, p) = self.find(&s("pane_id")).ok_or_else(|| gone("pane", s("pane_id")))?;
                    (w, vec![self.ws[w].panes[p].id.clone()])
                } else {
                    let w = self.ws.iter().position(|w| w.panes.iter().any(|p| p.tab == s("tab_id"))).ok_or_else(|| gone("tab", s("tab_id")))?;
                    (w, self.ws[w].panes.iter().filter(|p| p.tab == s("tab_id")).map(|p| p.id.clone()).collect())
                };
                let empties = self.ws[w].panes.len() == panes.len();
                if empties && (std::mem::take(&mut self.guard_next) || (self.confirm_close && self.closes(w, false).len() >= 2)) {
                    return Err(("confirmation_required", format!("closing this {} would close a worktree group", method.split('.').next().unwrap_or_default())));
                }
                if empties {
                    let idx = self.closes(w, false);
                    self.remove(idx);
                } else {
                    self.ws[w].panes.retain(|p| !panes.contains(&p.id));
                }
                Ok(json!({ "type": "ok" }))
            }
            "workspace.close" => {
                let w = self.ws.iter().position(|w| w.id == s("workspace_id")).ok_or_else(|| gone("workspace", s("workspace_id")))?;
                let group = params["close_group"].as_bool().unwrap_or(false);
                let idx = self.closes(w, group);
                if idx.len() >= 2 && !group {
                    return Err(("workspace_group_close_required", "workspace has linked worktree workspaces; use --group".into()));
                }
                self.remove(idx);
                Ok(json!({ "type": "ok" }))
            }
            "pane.move" => {
                assert_eq!(params["destination"]["type"], "new_workspace");
                assert_eq!(params["focus"], false);
                let (w, p) = self.find(&s("pane_id")).ok_or_else(|| gone("pane", s("pane_id")))?;
                let mut pane = self.ws[w].panes.remove(p);
                if self.ws[w].panes.is_empty() {
                    self.ws.remove(w);
                }
                self.next += 1;
                let id = format!("w{}", self.next);
                pane.id = format!("{id}:p1");
                pane.tab = format!("{id}:t1");
                let ws = Ws { id, key: None, panes: vec![pane.clone()] };
                let moved = Self::pane_json(&ws, &pane);
                self.ws.push(ws);
                Ok(json!({ "move_result": { "changed": true, "pane": moved } }))
            }
            other => Err(("unknown_method", other.to_string())),
        }
    }
}

#[cfg(unix)]
/// `herdr.sock` in `dir`, answering from `herdr`.
fn serve(dir: &std::path::Path, herdr: Arc<Mutex<Herdr>>) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::UnixListener::bind(dir.join("herdr.sock")).unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            let herdr = herdr.clone();
            tokio::spawn(async move {
                let (r, mut w) = stream.into_split();
                let mut lines = BufReader::new(r).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let req: Value = serde_json::from_str(&line).unwrap();
                    let reply = match herdr.lock().unwrap().answer(req["method"].as_str().unwrap_or_default(), &req["params"]) {
                        Ok(result) => json!({ "id": req["id"], "result": result }),
                        Err((code, message)) => json!({ "id": req["id"], "error": { "code": code, "message": message } }),
                    };
                    w.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                }
            });
        }
    });
}

#[cfg(unix)]
struct Rig {
    ctx: Arc<Ctx>,
    herdr: Arc<Mutex<Herdr>>,
    kids: Vec<std::process::Child>,
    _dirs: (tempfile::TempDir, std::path::PathBuf),
}

#[cfg(unix)]
impl Drop for Rig {
    fn drop(&mut self) {
        for k in &mut self.kids {
            let _ = k.kill();
            let _ = k.wait();
        }
    }
}

#[cfg(unix)]
impl Rig {
    /// A herdr holding `ws`; every pane's shell an idle `sh` of its own (no terminal).
    async fn new(ws: Vec<Ws>) -> Rig {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let session = format!("close-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let (bridge, bridge_dir) = crate::bridge::fake::handle();
        let td = tempfile::tempdir().unwrap();
        let persist = crate::state::persist::Persist::load(td.path().join("state.json"));
        let stopped = CancellationToken::new();
        stopped.cancel();
        let omp = crate::omp::OmpHandle::start(0, persist.clone(), stopped, bridge.clone()).await;
        let state = StateHandle::new(&session, persist, omp.clone(), bridge.clone());
        let herdr = Arc::new(Mutex::new(Herdr { next: ws.len() as u32, ws, ..Default::default() }));
        serve(td.path(), herdr.clone());
        let ctx = Ctx::for_test(&session, td.path(), state, omp, bridge).await;
        let mut rig = Rig { ctx, herdr, kids: Vec::new(), _dirs: (td, bridge_dir) };
        let ids: Vec<String> = rig.herdr.lock().unwrap().ws.iter().flat_map(|w| w.panes.iter().map(|p| p.id.clone())).collect();
        for id in ids {
            let shell = rig.spawn("read x");
            rig.with_pane(&id, |p| p.shell = Some(shell));
        }
        rig
    }

    /// `sh -c <script>` in a session of its own (no terminal, so nothing else counts as its jobs).
    fn spawn(&mut self, script: &str) -> u32 {
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", script]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        // SAFETY: setsid is async-signal-safe and touches nothing of the parent.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let child = cmd.spawn().unwrap();
        let pid = child.id();
        self.kids.push(child);
        pid
    }

    fn with_pane(&self, id: &str, f: impl FnOnce(&mut Pane)) {
        let mut h = self.herdr.lock().unwrap();
        let (w, p) = h.find(id).unwrap();
        f(&mut h.ws[w].panes[p]);
    }

    fn workspaces(&self) -> Vec<String> {
        self.herdr.lock().unwrap().ws.iter().map(|w| w.id.clone()).collect()
    }

    fn calls(&self) -> Vec<String> {
        // What closes and moves: not the looks (and the client's `ping` on connecting).
        let looks = ["ping", "pane.get", "workspace.get", "workspace.list", "tab.get", "pane.list", "pane.process_info"];
        std::mem::take(&mut self.herdr.lock().unwrap().calls).into_iter().filter(|c| !looks.contains(&c.split(' ').next().unwrap_or_default())).collect()
    }
}

#[cfg(unix)]
fn ws(id: &str, key: Option<(&str, bool)>, panes: &[(&str, &str)]) -> Ws {
    Ws {
        id: id.into(),
        key: key.map(|(k, l)| (k.to_string(), l)),
        panes: panes.iter().map(|(p, t)| Pane { id: p.to_string(), tab: t.to_string(), shell: None, front: None }).collect(),
    }
}

#[cfg(unix)]
/// `ordista`: the main checkout `w1` (one idle shell, `main · bash`) and the linked worktrees `w2`
/// and `w3` grouped under it, an agent's shell each.
fn ordista() -> Vec<Ws> {
    let key = Some(("/r/ordista/.git", false));
    let linked = Some(("/r/ordista/.git", true));
    vec![ws("w1", key, &[("w1:p1", "w1:t1")]), ws("w2", linked, &[("w2:p1", "w2:t1")]), ws("w3", linked, &[("w3:p1", "w3:t1")])]
}

#[cfg(unix)]
#[tokio::test]
async fn closing_main_bash_keeps_the_worktrees() {
    for confirm_close in [true, false] {
        let rig = Rig::new(ordista()).await;
        rig.herdr.lock().unwrap().confirm_close = confirm_close;
        let r = close(&rig.ctx, Target::Pane("w1:p1"), true).await.unwrap();
        assert_eq!(r.outcome, CloseOutcome::Closed, "an idle shell closes without asking");
        assert_eq!(rig.workspaces(), ["w2", "w3"], "the worktrees stay (confirm-close {confirm_close})");
        // Moved into a workspace of its own (herdr dropped w1 alone), then closed there.
        assert_eq!(rig.calls(), ["pane.move w1:p1", "pane.close w4:p1"]);
        // Closing it again: gone.
        assert_eq!(close(&rig.ctx, Target::Pane("w1:p1"), true).await.unwrap().outcome, CloseOutcome::Gone);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_main_checkouts_tab_and_workspace_close_alone_too() {
    let mut main = ordista();
    main[0].panes.push(Pane { id: "w1:p2".into(), tab: "w1:t1".into(), shell: None, front: None });
    let rig = Rig::new(main.clone()).await;
    // The older methods (their apps asked first) close the same way.
    assert_eq!(close(&rig.ctx, Target::Tab("w1:t1"), false).await.unwrap().outcome, CloseOutcome::Closed);
    assert_eq!(rig.workspaces(), ["w2", "w3"]);
    assert_eq!(rig.calls(), ["pane.close w1:p1", "pane.move w1:p2", "pane.close w4:p1"]);
    let rig = Rig::new(main).await;
    assert_eq!(close(&rig.ctx, Target::Workspace("w1"), true).await.unwrap().outcome, CloseOutcome::Closed);
    assert_eq!(rig.workspaces(), ["w2", "w3"]);
    // A linked worktree's workspace closes the plain way, alone.
    assert_eq!(close(&rig.ctx, Target::Workspace("w2"), true).await.unwrap().outcome, CloseOutcome::Closed);
    assert_eq!(rig.workspaces(), ["w3"]);
    assert!(rig.calls().ends_with(&["workspace.close w2".to_string()]));
}

#[cfg(unix)]
#[tokio::test]
async fn a_running_command_asks_first_then_stops_with_the_shell() {
    let mut rig = Rig::new(vec![ws("w1", None, &[("w1:p1", "w1:t1"), ("w1:p2", "w1:t1")])]).await;
    let shell = rig.spawn("sleep 30; true");
    // `sleep 30` in front of the shell, as herdr reports it.
    let sleep = (0..100)
        .find_map(|_| {
            let kids = crate::herdr_health::idle::children(shell).unwrap_or_default();
            kids.first().copied().or_else(|| {
                std::thread::sleep(std::time::Duration::from_millis(20));
                None
            })
        })
        .expect("sleep started");
    rig.with_pane("w1:p1", |p| {
        p.shell = Some(shell);
        p.front = Some((sleep, "sleep 30".into()));
    });
    let r = close(&rig.ctx, Target::Pane("w1:p1"), true).await.unwrap();
    assert_eq!(r, CloseResult { outcome: CloseOutcome::Confirm, running: vec!["sleep 30".into()], agents: vec![], unsure: false });
    assert!(rig.calls().is_empty(), "nothing closed before the user says so");
    assert_eq!(close(&rig.ctx, Target::Pane("w1:p1"), false).await.unwrap().outcome, CloseOutcome::Closed);
    assert_eq!(rig.calls(), ["pane.close w1:p1"]);
    // Background jobs of an idle shell: asked too.
    let bg = rig.spawn("sleep 30 & read x");
    rig.with_pane("w1:p2", |p| p.shell = Some(bg));
    let mut r = close(&rig.ctx, Target::Pane("w1:p2"), true).await.unwrap();
    for _ in 0..100 {
        if !r.running.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        r = close(&rig.ctx, Target::Pane("w1:p2"), true).await.unwrap();
    }
    assert_eq!((r.outcome, r.running), (CloseOutcome::Confirm, vec!["sleep 30".to_string()]));
}

#[cfg(unix)]
/// herdr's view moved between the look and the close (a worktree was just grouped under the
/// workspace): its group guard answers, and the workspace closes alone instead.
#[tokio::test]
async fn a_group_guard_from_herdr_closes_alone_instead() {
    let rig = Rig::new(vec![ws("w1", None, &[("w1:p1", "w1:t1")]), ws("w2", None, &[("w2:p1", "w2:t1")])]).await;
    rig.herdr.lock().unwrap().guard_next = true;
    assert_eq!(close(&rig.ctx, Target::Pane("w1:p1"), false).await.unwrap().outcome, CloseOutcome::Closed);
    assert_eq!(rig.calls(), ["pane.close w1:p1", "pane.move w1:p1", "pane.close w3:p1"]);
    assert_eq!(rig.workspaces(), ["w2"]);
}

#[cfg(unix)]
#[tokio::test]
async fn close_pane_never_takes_a_group_down() {
    let rig = Rig::new(ordista()).await;
    rig.herdr.lock().unwrap().confirm_close = false;
    assert!(close_pane(&rig.ctx, "w1:p1").await.unwrap());
    assert_eq!(rig.workspaces(), ["w2", "w3"]);
    assert!(close_pane(&rig.ctx, "w2:p1").await.unwrap());
    assert_eq!(rig.workspaces(), ["w3"]);
    assert!(!close_pane(&rig.ctx, "w2:p1").await.unwrap(), "gone");
}

#[cfg(unix)]
/// `worktree create` with no main checkout open: herdr opens one (w3) beside the worktree (w4);
/// it closes again, the worktree stays. One that was open before, or holds more, stays.
#[tokio::test]
async fn the_main_checkout_herdr_opens_with_a_worktree_closes_again() {
    let key = Some(("/r/shop/.git", false));
    let linked = Some(("/r/shop/.git", true));
    let mut rig = Rig::new(vec![ws("w1", None, &[("w1:p1", "w1:t1")]), ws("w2", linked, &[("w2:p1", "w2:t1")])]).await;
    let before: HashSet<String> = ["w1".to_string(), "w2".to_string()].into();
    {
        let mut h = rig.herdr.lock().unwrap();
        h.ws.push(ws("w3", key, &[("w3:p1", "w3:t1")]));
        h.ws.push(ws("w4", linked, &[("w4:p1", "w4:t1")]));
        h.next = 4;
    }
    drop(rig.calls());
    // Its fresh shell is still starting (no shell pid yet), then idle at its prompt.
    drop_opened_main_checkout(&rig.ctx, before.clone(), "/r/shop/.git".into());
    tokio::time::sleep(SETTLE_EVERY * 2).await;
    assert_eq!(rig.workspaces(), ["w1", "w2", "w3", "w4"]);
    let shell = rig.spawn("read x");
    rig.with_pane("w3:p1", |p| p.shell = Some(shell));
    for _ in 0..40 {
        if !rig.workspaces().contains(&"w3".to_string()) {
            break;
        }
        tokio::time::sleep(SETTLE_EVERY).await;
    }
    assert_eq!(rig.workspaces(), ["w1", "w2", "w4"], "w3 closed alone, the worktrees stay");
    assert_eq!(rig.calls(), ["pane.move w3:p1", "pane.close w5:p1"]);
    // A main checkout that was open before is never touched.
    let before: HashSet<String> = rig.workspaces().into_iter().chain(["w9".to_string()]).collect();
    rig.herdr.lock().unwrap().ws.push(ws("w9", key, &[("w9:p1", "w9:t1")]));
    let shell = rig.spawn("read x");
    rig.with_pane("w9:p1", |p| p.shell = Some(shell));
    drop_opened_main_checkout(&rig.ctx, before, "/r/shop/.git".into());
    tokio::time::sleep(SETTLE_EVERY * 4).await;
    assert!(rig.workspaces().contains(&"w9".to_string()));
    assert!(rig.calls().iter().all(|c| !c.starts_with("pane.move") && !c.starts_with("pane.close")));
}
