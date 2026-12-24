//! Which herdr panes are idle shells (architecture §3.17 "Idle shells"); pure.
//!
//! A pane is an idle shell when all of these hold, checked in this order (the board's facts
//! first, then what the host says about the pane's processes, see `probe`):
//! 1. no agent runs in it (a board agent, of any kind),
//! 2. its workspace holds no agent: none runs in another of its panes, and no parked or ended card
//!    belongs there (by the workspace it was parked from, by its linked worktree, or by folder for
//!    records older than workspace ids),
//! 3. nobody may be looking at it: no TeleFlock terminal shows it, and it is not in herdr's
//!    focused workspace while a herdr window is (or may be) open (herdr's API does not say which
//!    workspace each window shows),
//! 4. its own process is a shell that holds the terminal's foreground (nothing runs in front of
//!    it), with no background jobs and no other process on its terminal, and not one that runs
//!    background jobs inside itself (nu, elvish, xonsh, PowerShell: no process shows those),
//! 5. no input or output for the threshold, counting time the host was awake. Unknown counts as
//!    recent.
//!
//! The last pane of a repository's main checkout closes like any other: its workspace closes
//! alone, never with the linked worktree workspaces herdr groups under it
//! (`ops::workspace::close::close_pane`).
//!
//! All chats share one workspace (§3.31), so rule 2 would keep the shell every chat leaves in its
//! tab once its omp ended for as long as any other chat lives or waits in Done. Such a shell
//! ([`mark_left`]) is idle whatever agents and cards its workspace has, and after [`Limits::left`]:
//! nothing is lost with it, as a chat that goes on opens a new tab. A terminal someone opened in
//! that workspace (its tab has another label, or holds another pane) follows the rules above.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use tf_proto::autoresume::{AutoResumeKind, AutoResumeStatus};
use tf_proto::{Agent, Millis, Workspace};

use crate::chats::{self, ChatRoot};
use crate::herdr_health::idle::{is_shell, runs_jobs_inside};
use crate::state::persist::ParkedRecord;

/// Why a pane is not an idle shell (or not closed).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Keep {
    Agent,
    WorkspaceAgent,
    Attached,
    OnScreen,
    /// A chat's tab got another label or pane since the board last showed it.
    Taken,
    Unknown,
    NotShell,
    Busy,
    Jobs,
    Used,
}

impl Keep {
    /// Why, in words (`cleanup.idleShellsClose`'s `kept`).
    pub fn reason(self) -> &'static str {
        match self {
            Keep::Agent => "an agent runs in it",
            Keep::WorkspaceAgent => "its workspace has an agent (running, done or ended)",
            Keep::Attached => "a TeleFlock terminal shows it",
            Keep::OnScreen => "it is in herdr's focused workspace while a herdr window is open",
            Keep::Taken => "someone renamed or split its tab",
            Keep::Unknown => "what runs in it can't be told",
            Keep::NotShell => "it runs a program, not a shell",
            Keep::Busy => "a command runs in it",
            Keep::Jobs => "it has background jobs",
            Keep::Used => "it had input or output within the idle time",
        }
    }
}

/// One pane as the rules see it.
#[derive(Debug, Clone, PartialEq)]
pub struct PaneFacts {
    pub id: String,
    pub terminal_id: String,
    pub cwd: Option<String>,
    /// A board agent runs in it.
    pub agent: bool,
    /// A TeleFlock terminal shows it.
    pub attached: bool,
    /// A chat left it behind ([`mark_left`]): the label hostd gave that chat's tab.
    pub left_by: Option<String>,
}

/// One herdr workspace as the rules see it.
#[derive(Debug, Clone, PartialEq)]
pub struct WorkspaceFacts {
    pub id: String,
    pub label: String,
    pub cwd: String,
    /// An agent runs in one of its panes, or a parked or ended card belongs to it.
    pub agent: bool,
    /// herdr's focused workspace while a herdr window is (or may be) open.
    pub on_screen: bool,
    /// In tab order.
    pub panes: Vec<PaneFacts>,
}

/// What the host says about a pane's shell (`probe`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Probe {
    /// The pane's own process: `bash`.
    pub shell: Option<String>,
    /// That process holds the terminal's foreground: nothing runs in front of it.
    pub at_prompt: Option<bool>,
    /// It has background jobs, or another process uses its terminal.
    pub jobs: Option<bool>,
    /// The last input or output on its terminal: the kernel's record, else since when hostd
    /// sees its screen unchanged; moved past the time the host slept since (no idle time).
    pub quiet_since: Option<Millis>,
}

fn same_path(a: &str, b: &str) -> bool {
    let trim = |s: &str| if s.len() > 1 { s.trim_end_matches(['/', '\\']).to_string() } else { s.to_string() };
    !a.is_empty() && Path::new(&trim(a)) == Path::new(&trim(b))
}

/// A parked or ended card belongs to `ws`.
fn holds(r: &ParkedRecord, ws: &Workspace) -> bool {
    r.workspace_id.as_deref() == Some(ws.id.as_str())
        || r.worktree.as_ref().is_some_and(|w| same_path(&w.path, &ws.cwd))
        || (r.workspace_id.is_none() && r.workspace_cwd.as_deref().or(r.cwd.as_deref()).is_some_and(|c| same_path(c, &ws.cwd)))
}

/// The board as the rules see it: `agents` and `workspaces` as published (`HostState`), the
/// parked and ended records (their cards lose the workspace), the panes TeleFlock terminals show,
/// and whether a herdr window is (or may be) open on the session.
pub fn facts(workspaces: &[Workspace], agents: &[Agent], parked: &[ParkedRecord], attached: &HashSet<String>, herdr_window: bool) -> Vec<WorkspaceFacts> {
    let live: Vec<&Agent> = agents.iter().filter(|a| a.parked.is_none()).collect();
    workspaces
        .iter()
        .map(|ws| {
            let panes: Vec<PaneFacts> = ws
                .tabs
                .iter()
                .flat_map(|t| t.panes.iter())
                .map(|p| PaneFacts {
                    id: p.id.clone(),
                    terminal_id: p.terminal_id.clone().unwrap_or_default(),
                    cwd: p.cwd.clone(),
                    agent: p.agent_id.is_some() || live.iter().any(|a| a.pane_id == p.id),
                    attached: attached.contains(&p.id),
                    left_by: None,
                })
                .collect();
            let focused = ws.tabs.iter().flat_map(|t| t.panes.iter()).any(|p| p.focused);
            WorkspaceFacts {
                id: ws.id.clone(),
                label: ws.label.clone(),
                cwd: ws.cwd.clone(),
                agent: panes.iter().any(|p| p.agent) || live.iter().any(|a| a.workspace_id == ws.id) || parked.iter().any(|r| holds(r, ws)),
                on_screen: herdr_window && focused,
                panes,
            }
        })
        .collect()
}

/// Chat folder → the names its agents have or had.
pub type ChatNames = HashMap<PathBuf, HashSet<String>>;

/// What tells the shells chats left from the terminals people opened beside them ([`mark_left`]).
#[derive(Debug, Clone, Copy)]
pub struct Chats<'a> {
    pub root: &'a ChatRoot,
    /// hostd labels a chat's tab with its agent's name, which the folder doesn't tell for a chat
    /// that started again under another one (from its session's title, renamed since).
    pub names: &'a ChatNames,
    /// Panes of chats that are starting: their shells wait for their agents.
    pub starting: &'a HashSet<String>,
}

fn chat_folder(root: &ChatRoot, a: &Agent) -> Option<PathBuf> {
    chats::shell_folder(root, a.cwd.as_deref()?)
}

/// Adds the names of the chats on the board (live, Done and ended). An agent without a name of its
/// own goes by its kind (`omp`), which hostd gives no tab.
pub fn learn_names(names: &mut ChatNames, root: &ChatRoot, agents: &[Agent]) {
    for a in agents.iter().filter(|a| a.name != a.kind) {
        if let Some(folder) = chat_folder(root, a) {
            let of = names.entry(folder).or_default();
            if !of.contains(&a.name) {
                of.insert(a.name.clone());
            }
        }
    }
}

/// An ended chat that comes back by itself does so in its old pane while that is a shell
/// (`crate::restart::continue_session`): running, or due within this long.
const BACK_SOON_MS: Millis = 2 * 60_000;

fn coming_back(a: &Agent, now: Millis) -> bool {
    a.parked.is_some()
        && a.auto_resume.as_ref().is_some_and(|r| {
            r.kind == AutoResumeKind::Restart
                && match r.status {
                    AutoResumeStatus::Checking | AutoResumeStatus::Resuming => true,
                    AutoResumeStatus::Waiting => r.resume_at.is_none_or(|at| at - now < BACK_SOON_MS),
                    AutoResumeStatus::Manual => false,
                }
        })
}

/// Marks the shells chats left behind ([`PaneFacts::left_by`]): in the workspace for chats
/// (`chats::board_workspace`), without an agent, in a chat's folder, alone in the tab hostd opened
/// for that chat (told by its label), while that chat neither starts there nor is about to come
/// back to it by itself. `workspaces` and `agents` as published, `all` made from them ([`facts`]).
pub fn mark_left(all: &mut [WorkspaceFacts], chats: Chats<'_>, workspaces: &[Workspace], agents: &[Agent], now: Millis) {
    let Some(ws) = chats::board_workspace(chats.root, workspaces) else { return };
    let Some(all) = all.iter_mut().find(|w| w.id == ws.id) else { return };
    for tab in &ws.tabs {
        let [only] = tab.panes.as_slice() else { continue };
        let Some(pane) = all.panes.iter_mut().find(|p| p.id == only.id) else { continue };
        if pane.agent || chats.starting.contains(&pane.id) {
            continue;
        }
        let Some(folder) = pane.cwd.as_deref().and_then(|c| chats::shell_folder(chats.root, c)) else { continue };
        let its_tab = chats::labels_tab(&folder, &tab.label) || chats.names.get(&folder).is_some_and(|n| n.contains(&tab.label));
        if its_tab && !agents.iter().any(|a| coming_back(a, now) && chat_folder(chats.root, a).as_ref() == Some(&folder)) {
            pane.left_by = Some(tab.label.clone());
        }
    }
}

/// How long a shell must have had no input or output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Any idle shell.
    pub idle: Millis,
    /// One a chat left behind ([`mark_left`]).
    pub left: Millis,
}

impl Limits {
    /// The host's threshold; 2 minutes at the most for what a chat left.
    pub fn after(minutes: u32) -> Limits {
        let idle = i64::from(minutes) * 60_000;
        Limits { idle, left: idle.min(2 * 60_000) }
    }

    /// As another chat starts beside them: what chats left, unless it was used a moment ago (the
    /// kernel stamps a terminal's times in 8-second steps: 4 s ago at the least). Nothing else.
    pub const CHAT_STARTS: Limits = Limits { idle: Millis::MAX, left: 12_000 };
}

/// The board's reasons to keep a pane, before anything is asked about its processes.
pub fn screen(ws: &WorkspaceFacts, pane: &PaneFacts) -> Result<(), Keep> {
    if pane.agent {
        return Err(Keep::Agent);
    }
    if ws.agent && pane.left_by.is_none() {
        return Err(Keep::WorkspaceAgent);
    }
    if pane.attached {
        return Err(Keep::Attached);
    }
    if ws.on_screen {
        return Err(Keep::OnScreen);
    }
    Ok(())
}

/// One pane's verdict: `Ok(idle since)`.
pub fn verdict(ws: &WorkspaceFacts, pane: &PaneFacts, probe: Option<&Probe>, now: Millis, limits: Limits) -> Result<Millis, Keep> {
    screen(ws, pane)?;
    let p = probe.ok_or(Keep::Unknown)?;
    let shell = p.shell.as_deref().ok_or(Keep::Unknown)?;
    if !is_shell(shell) {
        return Err(Keep::NotShell);
    }
    match p.at_prompt {
        None => return Err(Keep::Unknown),
        Some(false) => return Err(Keep::Busy),
        Some(true) => {}
    }
    match p.jobs {
        None => return Err(Keep::Unknown),
        Some(true) => return Err(Keep::Jobs),
        Some(false) => {}
    }
    // Background jobs that run on the shell's own threads show in no process fact.
    if runs_jobs_inside(shell) {
        return Err(Keep::Unknown);
    }
    let since = p.quiet_since.ok_or(Keep::Used)?;
    if now - since < if pane.left_by.is_some() { limits.left } else { limits.idle } {
        return Err(Keep::Used);
    }
    Ok(since)
}

/// Every pane's verdict, `(workspace index, pane index, verdict)`.
pub fn assess(all: &[WorkspaceFacts], probes: &HashMap<String, Probe>, now: Millis, limits: Limits) -> Vec<(usize, usize, Result<Millis, Keep>)> {
    all.iter()
        .enumerate()
        .flat_map(|(wi, ws)| ws.panes.iter().enumerate().map(move |(pi, pane)| (wi, pi, verdict(ws, pane, probes.get(&pane.id), now, limits))))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const H: Millis = 3_600_000;
    const NOW: Millis = 100 * H;
    const DAY: u32 = 24 * 60;

    /// A workspace of `panes` (`(pane id, agent id)`), one tab; `primary`: the linked worktree's
    /// primary workspace.
    fn ws(id: &str, cwd: &str, panes: &[(&str, Option<&str>)], primary: Option<&str>) -> Workspace {
        let panes: Vec<_> = panes.iter().map(|(p, a)| json!({ "id": p, "terminalId": format!("t-{p}"), "cwd": cwd, "agentId": a, "focused": false })).collect();
        let mut v = json!({ "id": id, "label": id, "cwd": cwd, "tabs": [{ "id": format!("{id}:t1"), "label": "1", "panes": panes }], "rollup": "idle", "order": 0 });
        if let Some(p) = primary {
            v["worktree"] = json!({ "path": cwd, "primaryWorkspaceId": p });
        }
        serde_json::from_value(v).unwrap()
    }

    fn agent(id: &str, pane: &str, ws: &str, kind: &str) -> Agent {
        serde_json::from_value(json!({
            "id": id, "name": id, "kind": kind, "paneId": pane, "tabId": "", "workspaceId": ws,
            "state": "idle", "stateSince": 1, "column": "done", "archived": false, "turns": 1, "title": id,
            "live": { "streaming": false, "thinking": false },
        }))
        .unwrap()
    }

    fn idle_shell() -> Probe {
        Probe { shell: Some("bash".into()), at_prompt: Some(true), jobs: Some(false), quiet_since: Some(NOW - 30 * H) }
    }

    fn probes(ids: &[&str], p: Probe) -> HashMap<String, Probe> {
        ids.iter().map(|id| (id.to_string(), p.clone())).collect()
    }

    fn verdicts(all: &[WorkspaceFacts], probes: &HashMap<String, Probe>, minutes: u32) -> Vec<(String, Result<Millis, Keep>)> {
        assess(all, probes, NOW, Limits::after(minutes)).into_iter().map(|(w, p, v)| (all[w].panes[p].id.clone(), v)).collect()
    }

    #[test]
    fn a_plain_shell_is_idle_after_the_threshold() {
        let all = facts(&[ws("w1", "/r/a", &[("w1:p1", None)], None)], &[], &[], &HashSet::new(), false);
        let p = probes(&["w1:p1"], idle_shell());
        assert_eq!(verdicts(&all, &p, DAY), [("w1:p1".to_string(), Ok(NOW - 30 * H))]);
        // 30 h quiet is not idle for a 48 h threshold; 24 h exactly is.
        assert_eq!(verdicts(&all, &p, 48 * 60)[0].1, Err(Keep::Used));
        let exactly = probes(&["w1:p1"], Probe { quiet_since: Some(NOW - 24 * H), ..idle_shell() });
        assert!(verdicts(&all, &exactly, DAY)[0].1.is_ok());
        let recent = probes(&["w1:p1"], Probe { quiet_since: Some(NOW - 24 * H + 1), ..idle_shell() });
        assert_eq!(verdicts(&all, &recent, DAY)[0].1, Err(Keep::Used));
        // Activity not known (hostd just started, nothing observed yet) counts as recent.
        let unknown = probes(&["w1:p1"], Probe { quiet_since: None, ..idle_shell() });
        assert_eq!(verdicts(&all, &unknown, DAY)[0].1, Err(Keep::Used));
    }

    #[test]
    fn never_an_agent_or_its_workspace() {
        let workspaces = [
            ws("w1", "/r/tf", &[("w1:p1", Some("omp-1")), ("w1:p2", None)], None),
            ws("w2", "/r/claude", &[("w2:p1", None), ("w2:p2", None)], None),
        ];
        // A claude agent the board knows by its pane, not by the pane's agent id.
        let agents = [agent("omp-1", "w1:p1", "w1", "omp"), agent("cl-1", "w2:p1", "w2", "claude")];
        let all = facts(&workspaces, &agents, &[], &HashSet::new(), false);
        let p = probes(&["w1:p1", "w1:p2", "w2:p1", "w2:p2"], idle_shell());
        let v = verdicts(&all, &p, DAY);
        assert_eq!(v[0].1, Err(Keep::Agent));
        assert_eq!(v[1].1, Err(Keep::WorkspaceAgent));
        assert_eq!(v[2].1, Err(Keep::Agent));
        assert_eq!(v[3].1, Err(Keep::WorkspaceAgent));
    }

    #[test]
    fn parked_and_ended_cards_keep_their_workspace() {
        let workspaces = [
            ws("w1", "/r/a", &[("w1:p1", None)], None),
            ws("w2", "/r/b-wt", &[("w2:p1", None)], Some("w9")),
            ws("w3", "/r/c", &[("w3:p1", None)], None),
            ws("w4", "/r/d", &[("w4:p1", None)], None),
            ws("w5", "/r/e", &[("w5:p1", None)], None),
        ];
        let parked = [
            // Marked done in w1.
            ParkedRecord { agent_id: "a1".into(), workspace_id: Some("w1".into()), cwd: Some("/elsewhere".into()), ..Default::default() },
            // Ran in the linked worktree w2 shows (resume reopens it there).
            ParkedRecord {
                agent_id: "a2".into(),
                workspace_id: Some("w-gone".into()),
                worktree: Some(crate::state::persist::ParkedWorktree { path: "/r/b-wt/".into(), repo_root: "/r/b".into() }),
                ..Default::default()
            },
            // An older record without a workspace id, by folder; an ended one.
            ParkedRecord {
                agent_id: "a3".into(),
                cwd: Some("/r/c".into()),
                ended: Some(serde_json::from_value(json!({ "at": 1, "cause": "herdrStopped", "reason": "herdr stopped", "turn": "idle" })).unwrap()),
                ..Default::default()
            },
            // Parked from a workspace that is gone: a later workspace in its folder is not its
            // (resume opens a new one, as it adds a tab only to the workspace it left).
            ParkedRecord { agent_id: "a4".into(), workspace_id: Some("w-old".into()), workspace_cwd: Some("/r/d".into()), cwd: Some("/r/d".into()), ..Default::default() },
        ];
        let all = facts(&workspaces, &[], &parked, &HashSet::new(), false);
        let p = probes(&["w1:p1", "w2:p1", "w3:p1", "w4:p1", "w5:p1"], idle_shell());
        let v = verdicts(&all, &p, DAY);
        assert_eq!(v[0].1, Err(Keep::WorkspaceAgent));
        assert_eq!(v[1].1, Err(Keep::WorkspaceAgent));
        assert_eq!(v[2].1, Err(Keep::WorkspaceAgent));
        assert!(v[3].1.is_ok(), "{v:?}");
        assert!(v[4].1.is_ok());
    }

    #[test]
    fn never_what_someone_may_be_looking_at() {
        let mut focused = ws("w2", "/r/b", &[("w2:p1", None)], None);
        focused.tabs[0].panes[0].focused = true;
        let workspaces = [ws("w1", "/r/a", &[("w1:p1", None)], None), focused];
        let attached = HashSet::from(["w1:p1".to_string()]);
        let p = probes(&["w1:p1", "w2:p1"], idle_shell());
        let all = facts(&workspaces, &[], &[], &attached, true);
        let v = verdicts(&all, &p, DAY);
        assert_eq!(v[0].1, Err(Keep::Attached));
        assert_eq!(v[1].1, Err(Keep::OnScreen));
        // No herdr window open: herdr's focused workspace is on no screen.
        let all = facts(&workspaces, &[], &[], &HashSet::new(), false);
        assert!(verdicts(&all, &p, DAY).iter().all(|(_, v)| v.is_ok()));
    }

    #[test]
    fn never_a_pane_running_anything() {
        let all = facts(&[ws("w1", "/r/a", &[("w1:p1", None)], None)], &[], &[], &HashSet::new(), false);
        let one = |p: Probe| verdicts(&all, &probes(&["w1:p1"], p), DAY)[0].1;
        // `sleep 1000` in front of the shell; vim; htop as the pane's own program.
        assert_eq!(one(Probe { at_prompt: Some(false), ..idle_shell() }), Err(Keep::Busy));
        assert_eq!(one(Probe { shell: Some("htop".into()), ..idle_shell() }), Err(Keep::NotShell));
        // `sleep 1000 &`, or another process on its terminal.
        assert_eq!(one(Probe { jobs: Some(true), ..idle_shell() }), Err(Keep::Jobs));
        // Whatever can't be told keeps it.
        assert_eq!(one(Probe { jobs: None, ..idle_shell() }), Err(Keep::Unknown));
        assert_eq!(one(Probe { at_prompt: None, ..idle_shell() }), Err(Keep::Unknown));
        assert_eq!(one(Probe { shell: None, ..idle_shell() }), Err(Keep::Unknown));
        assert_eq!(verdicts(&all, &HashMap::new(), DAY)[0].1, Err(Keep::Unknown));
        // Login shells (`-bash`) and other shells count.
        assert!(one(Probe { shell: Some("-zsh".into()), ..idle_shell() }).is_ok());
        assert!(one(Probe { shell: Some("fish".into()), ..idle_shell() }).is_ok());
    }

    /// nushell's `job spawn`, PowerShell's `Start-ThreadJob`, elvish's and xonsh's background
    /// functions run on threads of the shell itself: no child process, nothing else on the
    /// terminal and nothing in front of the prompt shows them.
    #[test]
    fn a_shell_that_runs_jobs_inside_itself_can_not_be_told_idle() {
        let all = facts(&[ws("w1", "/r/a", &[("w1:p1", None)], None)], &[], &[], &HashSet::new(), false);
        let one = |shell: &str| verdicts(&all, &probes(&["w1:p1"], Probe { shell: Some(shell.into()), ..idle_shell() }), DAY)[0].1;
        for shell in ["nu", "-nu", "elvish", "xonsh", "pwsh", "/usr/bin/pwsh", "powershell", "pwsh.exe"] {
            assert_eq!(one(shell), Err(Keep::Unknown), "{shell}");
            assert!(is_shell(shell), "{shell} at its prompt stays a shell for herdr's restart check");
        }
        assert!(one("bash").is_ok());
    }

    /// `main · bash`: the last shell of a main checkout that linked worktrees are grouped under is
    /// an idle shell like any other (its workspace closes alone, `close::close_pane`); a worktree
    /// whose agent runs keeps only its own workspace.
    #[test]
    fn a_main_checkouts_last_shell_is_an_idle_shell_too() {
        let workspaces = [
            ws("w1", "/r/ordista", &[("w1:p1", None)], None),
            ws("w2", "/r/ordista-wt", &[("w2:p1", None)], Some("w1")),
            ws("w3", "/r/ordista-wt2", &[("w3:p1", Some("omp-3"))], Some("w1")),
        ];
        let all = facts(&workspaces, &[agent("omp-3", "w3:p1", "w3", "omp")], &[], &HashSet::new(), false);
        let p = probes(&["w1:p1", "w2:p1", "w3:p1"], idle_shell());
        let v = verdicts(&all, &p, DAY);
        assert!(v[0].1.is_ok() && v[1].1.is_ok(), "{v:?}");
        assert_eq!(v[2].1, Err(Keep::Agent));
    }

    const CHATS: &str = "/h/.teleflock/chats";
    const MIN: Millis = 60_000;

    /// A tab's panes: `(id, chat folder, agent id)`.
    type Panes<'a> = &'a [(&'a str, &'a str, Option<&'a str>)];

    /// The workspace for chats (`w1`), a tab per `(label, panes)`.
    fn chats_ws(tabs: &[(&str, Panes)]) -> Workspace {
        let tabs: Vec<_> = tabs
            .iter()
            .map(|(label, panes)| {
                let panes: Vec<_> = panes.iter().map(|(p, dir, a)| json!({ "id": p, "terminalId": format!("t-{p}"), "cwd": format!("{CHATS}/{dir}"), "agentId": a, "focused": false })).collect();
                json!({ "id": format!("t-{label}"), "label": label, "panes": panes })
            })
            .collect();
        serde_json::from_value(json!({ "id": "w1", "label": "Chats", "cwd": CHATS, "tabs": tabs, "rollup": "idle", "order": 0 })).unwrap()
    }

    /// The live agent `name` of chat folder `dir` in `pane`.
    fn chat(name: &str, dir: &str, pane: &str) -> Agent {
        Agent { name: name.into(), cwd: Some(format!("{CHATS}/{dir}")), ..agent(name, pane, "w1", "omp") }
    }

    /// The ended card of chat `name` in `dir`: its record, and the card with its `restart` ticket.
    fn ended_chat(name: &str, dir: &str, ticket: serde_json::Value) -> (ParkedRecord, Agent) {
        let r = ParkedRecord {
            agent_id: name.into(),
            name: name.into(),
            kind: "omp".into(),
            cwd: Some(format!("{CHATS}/{dir}")),
            workspace_id: Some("w1".into()),
            ended: Some(serde_json::from_value(json!({ "at": 1, "cause": "herdrStopped", "reason": "herdr stopped", "turn": "idle" })).unwrap()),
            ..Default::default()
        };
        let mut t = json!({ "kind": "restart", "reason": "herdr stopped", "since": 1, "attempts": 0, "root": true, "subagentIds": [] });
        t.as_object_mut().unwrap().extend(ticket.as_object().unwrap().clone());
        let card = Agent { auto_resume: Some(serde_json::from_value(t).unwrap()), ..crate::state::parked::parked_agent(&r) };
        (r, card)
    }

    /// The board as the janitor sees it, the shells chats left marked; a herdr window is open.
    fn marked(workspaces: &[Workspace], agents: &[Agent], parked: &[ParkedRecord], attached: &[&str], starting: &[&str]) -> Vec<WorkspaceFacts> {
        let root = ChatRoot::new(Path::new(CHATS));
        let set = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<HashSet<_>>();
        let mut all = facts(workspaces, agents, parked, &set(attached), true);
        let mut names = ChatNames::new();
        learn_names(&mut names, &root, agents);
        mark_left(&mut all, Chats { root: &root, names: &names, starting: &set(starting) }, workspaces, agents, NOW);
        all
    }

    fn quiet_for(ms: Millis) -> Probe {
        Probe { quiet_since: Some(NOW - ms), ..idle_shell() }
    }

    /// The report: `Chats` showed the shell of an earlier chat below the new chat `any-idea-why`,
    /// for as long as any chat ran or waited there.
    #[test]
    fn a_shell_a_chat_left_is_idle_beside_other_chats() {
        let ws = [chats_ws(&[("trip", &[("w1:p1", "trip-abc123", None)]), ("any-idea-why", &[("w1:p2", "any-idea-why-def456", Some("any-idea-why"))])])];
        let live = [chat("any-idea-why", "any-idea-why-def456", "w1:p2")];
        let all = marked(&ws, &live, &[], &[], &[]);
        let one = |all: &[WorkspaceFacts], quiet: Millis, minutes: u32| verdicts(all, &probes(&["w1:p1", "w1:p2"], quiet_for(quiet)), minutes);
        assert_eq!(one(&all, 2 * MIN, DAY), [("w1:p1".to_string(), Ok(NOW - 2 * MIN)), ("w1:p2".to_string(), Err(Keep::Agent))]);
        assert_eq!(one(&all, 2 * MIN - 1, DAY)[0].1, Err(Keep::Used));
        // A host that closes idle shells after a minute closes this one then too.
        assert!(one(&all, MIN, 1)[0].1.is_ok());

        // Beside its own ended card, which waits for Continue (that opens a new tab then).
        let (record, card) = ended_chat("trip", "trip-abc123", json!({ "status": "manual" }));
        let agents = [live[0].clone(), card];
        assert!(one(&marked(&ws, &agents, std::slice::from_ref(&record), &[], &[]), 2 * MIN, DAY)[0].1.is_ok());
        // The last one there, its chat deleted with its folder.
        let gone = [chats_ws(&[("trip", &[("w1:p1", "trip-abc123 (deleted)", None)])])];
        assert!(one(&marked(&gone, &[], &[], &[], &[]), 2 * MIN, DAY)[0].1.is_ok());
    }

    #[test]
    fn terminals_people_opened_beside_the_chats_keep_their_rules() {
        let live = [chat("any-idea-why", "any-idea-why-def456", "w1:p2")];
        let beside = |label: &str, panes: Panes| [chats_ws(&[(label, panes), ("any-idea-why", &[("w1:p2", "any-idea-why-def456", Some("any-idea-why"))])])];
        let first = |ws: &[Workspace], attached: &[&str], p: Probe| verdicts(&marked(ws, &live, &[], attached, &[]), &probes(&["w1:p1", "w1:p3"], p), DAY)[0].1;
        let day = || quiet_for(30 * H);
        // herdr's own label (the tab's number), one somebody gave it, a folder that is no chat's.
        for (label, dir) in [("3", "trip-abc123"), ("notes", "trip-abc123"), ("trip", "../../src/trip")] {
            assert_eq!(first(&beside(label, &[("w1:p1", dir, None)]), &[], day()), Err(Keep::WorkspaceAgent), "{label} in {dir}");
        }
        // A split of the chat's tab.
        assert_eq!(first(&beside("trip", &[("w1:p1", "trip-abc123", None), ("w1:p3", "trip-abc123", None)]), &[], day()), Err(Keep::WorkspaceAgent));
        // The chat's own shell while someone uses it or may look at it.
        let trip = beside("trip", &[("w1:p1", "trip-abc123", None)]);
        assert!(first(&trip, &[], day()).is_ok());
        assert_eq!(first(&trip, &[], Probe { at_prompt: Some(false), ..day() }), Err(Keep::Busy));
        assert_eq!(first(&trip, &[], Probe { jobs: Some(true), ..day() }), Err(Keep::Jobs));
        assert_eq!(first(&trip, &[], quiet_for(MIN)), Err(Keep::Used));
        assert_eq!(first(&trip, &["w1:p1"], day()), Err(Keep::Attached));
        let mut shown = trip.clone();
        shown[0].tabs[0].panes[0].focused = true;
        assert_eq!(first(&shown, &[], day()), Err(Keep::OnScreen));
        // A chat's tab moved to another workspace.
        let mut elsewhere = trip;
        elsewhere[0].label = "work".into();
        assert_eq!(first(&elsewhere, &[], day()), Err(Keep::WorkspaceAgent));
    }

    /// A chat's new tab is a shell at its prompt until its agent runs, and an ended chat that comes
    /// back by itself does so in its restored shell: closing either would fail the start.
    #[test]
    fn a_chat_that_starts_or_comes_back_keeps_its_shell() {
        let ws = [chats_ws(&[("trip", &[("w1:p1", "trip-abc123", None)]), ("any-idea-why", &[("w1:p2", "any-idea-why-def456", Some("any-idea-why"))])])];
        let live = chat("any-idea-why", "any-idea-why-def456", "w1:p2");
        let left = |agents: &[Agent], starting: &[&str]| marked(&ws, agents, &[], &[], starting)[0].panes[0].left_by.is_some();
        assert!(left(std::slice::from_ref(&live), &[]));
        assert!(!left(std::slice::from_ref(&live), &["w1:p1"]));
        for (ticket, is_left) in [
            (json!({ "status": "resuming" }), false),
            (json!({ "status": "waiting" }), false),
            (json!({ "status": "waiting", "resumeAt": NOW + 30_000 }), false),
            // Hours from now (after a usage limit): it opens a new tab then.
            (json!({ "status": "waiting", "resumeAt": NOW + 3 * H }), true),
            (json!({ "status": "manual" }), true),
        ] {
            let agents = [live.clone(), ended_chat("trip", "trip-abc123", ticket.clone()).1];
            assert_eq!(left(&agents, &[]), is_left, "{ticket}");
        }
        // Another chat coming back says nothing about this one.
        assert!(left(&[live, ended_chat("plan", "plan-ghi789", json!({ "status": "resuming" })).1], &[]));
    }

    /// Resumed from Past sessions a chat is named after its session's title: its tab's label is not
    /// its folder's name, and once its omp exited no card tells it either.
    #[test]
    fn a_chat_started_again_under_another_name_is_told_by_it() {
        let root = ChatRoot::new(Path::new(CHATS));
        let ws = |agent| [chats_ws(&[("weekend-ideas", &[("w1:p1", "trip-abc123", agent)])])];
        let mut names = ChatNames::new();
        let left = |names: &ChatNames| {
            let mut all = facts(&ws(None), &[], &[], &HashSet::new(), false);
            mark_left(&mut all, Chats { root: &root, names, starting: &HashSet::new() }, &ws(None), &[], NOW);
            all[0].panes[0].left_by.clone()
        };
        assert_eq!(left(&names), None);
        learn_names(&mut names, &root, &[chat("weekend-ideas", "trip-abc123", "w1:p1")]);
        assert_eq!(left(&names).as_deref(), Some("weekend-ideas"));
        // Not by an agent someone started in a tab they named after it.
        let mut names = ChatNames::new();
        learn_names(&mut names, &root, &[Agent { kind: "weekend-ideas".into(), ..chat("weekend-ideas", "trip-abc123", "w1:p1") }]);
        assert_eq!(left(&names), None);
    }

    /// Another chat starting closes what chats left, not other shells however long they idle.
    #[test]
    fn a_chats_start_spares_what_was_just_used_and_other_shells() {
        let mut other = ws("w2", "/r/a", &[("w2:p1", None)], None);
        other.tabs[0].label = "trip".into();
        let all = marked(&[chats_ws(&[("trip", &[("w1:p1", "trip-abc123", None)])]), other], &[], &[], &[], &[]);
        let at_start = |quiet: Millis| assess(&all, &probes(&["w1:p1", "w2:p1"], quiet_for(quiet)), NOW, Limits::CHAT_STARTS).into_iter().map(|(_, _, v)| v.is_ok()).collect::<Vec<_>>();
        assert_eq!(at_start(11_000), [false, false]);
        assert_eq!(at_start(12_000), [true, false]);
        assert_eq!(at_start(90 * H), [true, false]);
    }

    #[test]
    fn paths_match_without_trailing_separators() {
        assert!(same_path("/r/a/", "/r/a"));
        assert!(same_path("/", "/"));
        assert!(!same_path("/r/a", "/r/ab"));
        assert!(!same_path("", ""));
    }
}
