//! The Cleanup page (worktree and storage janitor), `cleanup.*` host methods.
//!
//! * `cleanup.worktrees`: every linked git worktree of the repositories TeleFlock knows on the host
//!   (its herdr workspaces, agents on the board, parked agents, automations), with what deciding
//!   whether to delete it takes: pull request, age, uncommitted changes, size, last real use, and
//!   the main agent it belongs to (a subagent's worktree belongs to its top-level session). From
//!   0.9.6 the host keeps the report fresh by itself (`CleanupReport.background`): the page is
//!   answered from it at once.
//! * `cleanup.remove`: removes one of them, after checking again that no agent works in it, it is
//!   not locked and a detached HEAD holds no commit only it knows (`force` for those and for
//!   uncommitted changes), and (0.9.6) that it is still what the page showed (`expect`). The
//!   branch is always kept. `forget` only drops git's record of a folder that is gone.
//! * A group's "Delete all" (0.10.0, `CleanupReport.deleteAll`): `cleanup.plan` asks each worktree
//!   of the group what deleting it whatever its state loses, now (uncommitted changes, commits on
//!   no branch, files git ignores, agents in it, a lock, a folder already gone); `cleanup.remove`
//!   with `discard` then deletes each one as confirmed: its agents stopped first, past its lock,
//!   its changes discarded, and refused (`worktree_changed`) when it changed since.
//! * `cleanup.storage` / `cleanup.storageRun`: omp's own storage maintenance (`omp gc`), limited to
//!   what is not a session: unreferenced blobs, database WAL files, filesystem compression of idle
//!   session files. Sessions are never archived or deleted here.
//! * Idle shells (`HostInfo.idleShells`, `cleanup.idleShellsSet`, `cleanup.idleShellsClose`):
//!   herdr panes whose shell waits at its prompt with nothing running, in a workspace without an
//!   agent, shown nowhere, with no input or output for a while. tf-hostd lists them and, unless
//!   switched off, closes them by itself.

use crate::Millis;
use crate::model::HerdrState;
use crate::ApiError;
use crate::methods::AutomationWorktreeKind;

wire_struct! {
    /// `cleanup.worktrees`.
    pub struct CleanupScanParams {
        /// Check everything again now: every worktree's `git status`, every tree's folders, every
        /// pull request (hosts ≥ 0.9.6 still reuse what did not change: an unchanged folder is not
        /// listed again; older hosts walk and ask again for everything).
        #[serde(default)]
        pub refresh: bool,
        /// Wait up to this long (ms, ≤ 20 000) for a running scan to finish before answering.
        pub wait_ms: Option<u32>,
        /// The latest report is good while it is younger than the host's background interval
        /// (`CleanupBackground.everyMs`): it is answered at once and no scan starts (apps ≥ 0.9.6,
        /// whose removals send `expect`). Without it, a report over a minute old starts a scan, as
        /// before. Older hosts ignore it.
        #[serde(default)]
        pub latest: bool,
    }
}

wire_struct! {
    pub struct CleanupReport {
        /// When the last scan finished (absent before the first one ended).
        pub scanned_at: Option<Millis>,
        /// A scan runs now: sizes and pull requests may still be filling in.
        pub scanning: bool,
        /// Repositories with at least one linked worktree (or an error), by name.
        pub repos: Vec<CleanupRepo>,
        /// Why no pull request can be looked up on this host (gh missing or signed out).
        pub gh_error: Option<String>,
        /// The main agents its worktrees belong to (`CleanupWorktree.owner`), each once. Hosts
        /// ≥ 0.9.0; absent from older ones.
        pub owners: Option<Vec<CleanupOwner>>,
        /// omp session files not read yet (a big sessions folder is read over several scans):
        /// some worktrees may still lack their agent.
        pub sessions_pending: Option<u32>,
        /// How the host keeps this report fresh by itself (hosts ≥ 0.9.6; absent from older ones,
        /// whose `cleanup.remove` knows neither `expect` nor `forget`).
        pub background: Option<CleanupBackground>,
        /// What the last finished scan looked at and what it had to work out again (hosts ≥ 0.9.6).
        pub stats: Option<CleanupScanStats>,
        /// The host deletes a whole group whatever its state (hosts ≥ 0.10.0): `cleanup.plan`, and
        /// `cleanup.remove` with `discard`. The page offers each group's "Delete all".
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub delete_all: bool,
    }
}

wire_struct! {
    /// How the host keeps the Cleanup report fresh by itself (`CleanupReport.background`): it scans
    /// every `everyMs` and a minute or two after a worktree, workspace or agent changed, below the
    /// agents' work, reusing what did not change since.
    pub struct CleanupBackground {
        /// Its interval (ms).
        pub every_ms: u64,
        /// The scan running now is one of these (`scanning` is set too): nobody waits for it, the
        /// report fills in as it goes.
        pub running: bool,
        /// When the next one is due, roughly (absent while a scan runs).
        pub next_at: Option<Millis>,
    }
}

wire_enum! {
    /// Who started a Cleanup scan.
    pub enum CleanupScanKind {
        /// The host, by itself (its interval, or a change on the board).
        Background,
        /// The page: the report was older than the interval (or the app predates 0.9.6).
        Page,
        /// Rescan: every check again now.
        Refresh,
    }
}

wire_struct! {
    /// What one scan looked at and what it worked out again (`CleanupReport.stats`). A scan with
    /// nothing changed since the last one runs no `git status`, lists no folder, asks gh nothing
    /// and reads no session bytes: it only looks at file times.
    pub struct CleanupScanStats {
        pub kind: CleanupScanKind,
        /// When it ended.
        pub at: Millis,
        pub ms: u64,
        /// It ran below the agents' work (lower CPU and I/O priority): a background scan nobody
        /// asked to see.
        pub low: bool,
        /// A Rescan took over before it ended.
        pub cancelled: bool,
        pub repos: u32,
        /// `git worktree list` runs; the other repositories' admin dirs had not changed.
        pub repos_listed: u32,
        pub worktrees: u32,
        /// `git status` runs, and the statuses kept because nothing that changes them moved.
        pub statuses: u32,
        pub statuses_kept: u32,
        /// Every git process the scan started.
        pub git_calls: u32,
        /// Sizes: whole-tree walks, checks of a tree's folders, sizes held as they were, and
        /// checks left for a later scan (its budget was spent).
        pub size_walks: u32,
        pub size_checks: u32,
        pub sizes_kept: u32,
        pub sizes_deferred: u32,
        /// Folders looked at without listing them (`stat`), folders listed (`read_dir`), and the
        /// entries those listings held.
        pub dir_stats: u64,
        pub dir_reads: u64,
        pub dir_entries: u64,
        /// `gh pr view` runs, and pull requests kept.
        pub pr_lookups: u32,
        pub prs_kept: u32,
        /// omp session files read (new or grown), and the bytes read from them.
        pub session_files: u32,
        pub session_bytes: u64,
    }
}

wire_struct! {
    pub struct CleanupRepo {
        /// Main worktree root.
        pub root: String,
        pub name: String,
        /// Why its worktrees could not be listed.
        pub error: Option<String>,
        /// Why its pull requests are unknown (no GitHub remote, gh failed).
        pub pr_error: Option<String>,
        /// Linked worktrees (never the main checkout), oldest activity first.
        pub worktrees: Vec<CleanupWorktree>,
    }
}

wire_struct! {
    /// One linked worktree.
    pub struct CleanupWorktree {
        pub path: String,
        /// Main worktree of the repository whose `git worktree list` it is in (`CleanupRepo.root`,
        /// hosts ≥ 0.9.7): apps send it back in `CleanupExpect.repoRoot`.
        pub repo_root: Option<String>,
        pub branch: Option<String>,
        /// Short HEAD commit.
        pub head: Option<String>,
        /// The checkout folder is gone (git lists it as prunable): removing drops git's record of it.
        pub missing: bool,
        /// `git worktree lock`ed, with its reason (possibly empty): never removed here.
        pub locked: Option<String>,
        /// Changed and untracked files; absent when git didn't answer in time.
        pub dirty: Option<u32>,
        /// Commits ahead of its upstream branch (absent without an upstream).
        pub unpushed: Option<u32>,
        /// Detached HEAD on a commit no branch, tag or remote branch contains: removing the
        /// worktree loses it (needs `force`).
        pub orphan_commits: bool,
        /// herdr workspace showing it.
        pub workspace_id: Option<String>,
        /// Agents on the board with a pane in it.
        pub agents: u32,
        /// One of them is working or waiting for you: it is never removed then.
        pub busy: bool,
        /// When `git worktree add` created it.
        pub created_at: Option<Millis>,
        /// Latest real use (hosts ≥ 0.9.0): an omp session or subagent working in it (its
        /// transcript's entries), a commit or checkout made in it (its HEAD reflog's entries), a
        /// change to its files (the newest of those git status lists), a live agent's activity.
        /// Never what only reads it (scans) or rewrites git's files (`git gc` rewrites every
        /// worktree's reflog). Older hosts: the newest of its admin dir's reflog, index and HEAD files.
        pub active_at: Option<Millis>,
        /// What `active_at` is (hosts ≥ 0.9.0).
        pub active_by: Option<WorktreeUse>,
        /// Bytes it takes on disk (allocated blocks, hard links once, one file system).
        pub size: Option<u64>,
        /// The size walk stopped at its budget: at least `size`.
        pub size_partial: bool,
        /// Its branch's pull request, when `pr_checked_at` says it was looked up.
        pub pr: Option<CleanupPr>,
        /// When the pull request was looked up (absent: not yet, or it could not be).
        pub pr_checked_at: Option<Millis>,
        /// Why the lookup failed.
        pub pr_error: Option<String>,
        /// The newest agent that ran in it: on the board, else omp's newest session there.
        pub last_agent: Option<CleanupAgent>,
        /// The main agent it belongs to (hosts ≥ 0.9.0): one on the board in it, else the one whose
        /// session ran there, else the first whose subagents worked there.
        pub owner: Option<CleanupOwnerRef>,
        /// The automation that made it: one of its runs, or as its own worktree (hosts ≥ 0.9.7).
        /// Its name now; a deleted automation's as it was then (hosts ≥ 0.9.7 remember every
        /// worktree an automation made, older ones only those of its last 100 runs).
        pub automation: Option<String>,
        /// That automation's id (hosts ≥ 0.9.7).
        pub automation_id: Option<String>,
        /// Why it made it: for one run, or as its own worktree (hosts ≥ 0.9.7).
        pub automation_kind: Option<AutomationWorktreeKind>,
        /// Its automation's own worktree, which every run still works in (hosts ≥ 0.9.7): bulk
        /// actions leave it alone; deleted on its own, the next run makes it again.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub automation_in_use: bool,
    }
}

wire_struct! {
    pub struct CleanupPr {
        pub number: u32,
        pub url: String,
        pub title: String,
        /// `OPEN` | `MERGED` | `CLOSED`.
        pub state: String,
        pub draft: bool,
        /// When it was merged or closed.
        pub closed_at: Option<Millis>,
        /// `gitlab`: a merge request (`number` is its `!iid`). Absent: GitHub.
        pub forge: Option<crate::forge::Forge>,
    }
}

wire_struct! {
    pub struct CleanupAgent {
        /// The agent on the board (live or parked); absent for a past omp session.
        pub agent_id: Option<String>,
        pub name: Option<String>,
        /// omp session title, else the first prompt.
        pub title: Option<String>,
        /// herdr state of a live agent.
        pub state: Option<HerdrState>,
        /// Marked done and its pane closed.
        pub parked: bool,
        /// Its last activity.
        pub at: Millis,
    }
}

wire_enum! {
    /// What a worktree's last use (`CleanupWorktree.activeAt`) was.
    pub enum WorktreeUse {
        /// An omp session or one of its subagents worked in it (its transcript), or a live agent did.
        Agent,
        /// A commit, checkout, merge or reset made in it (its HEAD reflog).
        Git,
        /// Its uncommitted changes (the newest of the files git status lists).
        Files,
    }
}

wire_enum! {
    /// Where a worktree's main agent is now.
    pub enum CleanupOwnerState {
        /// On the board with its pane.
        Live,
        /// Marked done: its pane closed, its card in Done (resumable).
        Parked,
        /// Its omp ended without anyone closing it: its card waits in Review to come back.
        Ended,
        /// No card on the board: only its omp session file is left (Past sessions).
        Gone,
    }
}

wire_struct! {
    /// A main (top-level) agent worktrees belong to: an omp session started by hand, by TeleFlock
    /// or by an automation, never a subagent (a subagent's work counts for its session).
    pub struct CleanupOwner {
        /// Its top-level omp session file; `agent:<id>` for an agent on the board without one.
        pub key: String,
        pub state: CleanupOwnerState,
        /// Its card on the board (live, parked or ended).
        pub agent_id: Option<String>,
        /// The card's name.
        pub name: Option<String>,
        /// The card's title, else omp's session title.
        pub title: Option<String>,
        /// herdr state of a live agent.
        pub herdr: Option<HerdrState>,
        /// omp session id.
        pub session_id: Option<String>,
        /// Its session's folder.
        pub cwd: Option<String>,
        /// Its last activity, its session's or any subagent's (anywhere).
        pub at: Option<Millis>,
    }
}

wire_struct! {
    /// Which main agent a worktree belongs to.
    pub struct CleanupOwnerRef {
        /// `CleanupOwner.key`.
        pub key: String,
        /// Its subagents that worked in the worktree (transcript names, the latest first, at most
        /// 6); empty when the agent itself works there.
        #[serde(default)]
        pub subagents: Vec<String>,
    }
}

wire_struct! {
    /// `cleanup.remove`: one linked worktree, by path. Refused with `busy` while an agent works in
    /// it, `worktree_locked` when locked, `orphan_commits` (detached HEAD, unless `force`),
    /// `dirty_worktree` (unless `force`), `untrusted_repo` (unless `trust`); from 0.9.6
    /// `worktree_changed` (`expect`) and `not_missing` (`forget`). The host checks all of it on the
    /// worktree itself right before, never on the report.
    pub struct CleanupRemoveParams {
        pub path: String,
        /// Also discard uncommitted changes and a detached HEAD's unsaved commits.
        #[serde(default)]
        pub force: bool,
        /// `-c safe.directory=*` for a repository owned by another user.
        #[serde(default)]
        pub trust: bool,
        /// Forget (hosts ≥ 0.9.6): only drop git's record of a worktree whose folder is gone, never
        /// a checkout. Refused with `not_missing` when anything is at the path (a disk mounted again,
        /// a restored folder, an empty mount point) or its absence can't be told (an unreadable
        /// folder on the way). Older hosts ignore it: send it only to hosts whose report has
        /// `background`.
        #[serde(default)]
        pub forget: bool,
        /// What the page showed when the removal was confirmed (hosts ≥ 0.9.6): checked against the
        /// worktree right before, refused with `worktree_changed` when its HEAD or branch moved, it
        /// has more unpushed commits, a live agent or a herdr workspace is in it now, or (hosts ≥
        /// 0.9.7) an automation works in it again as its own worktree (its row in the report is
        /// refreshed then). Uncommitted changes need `force` either way.
        pub expect: Option<CleanupExpect>,
        /// Delete it whatever its state, as the user confirmed for a group's "Delete all" (hosts ≥
        /// 0.10.0, `CleanupReport.deleteAll`; older hosts ignore it): what goes with it. Needs
        /// `expect` (its `pr` and `staleBefore` don't apply); `force` and `forget` are implied (a
        /// folder that was gone is forgotten). The host refuses (`worktree_changed`) what it was
        /// not confirmed on: more uncommitted changes, a lock, commits on no branch, another agent
        /// in it, a folder back where one was gone (`not_missing`), besides what `expect` checks.
        pub discard: Option<CleanupDiscard>,
    }
}

wire_struct! {
    /// What the user confirmed losing with one worktree of a group's "Delete all"
    /// (`CleanupRemoveParams.discard`), from its `cleanup.plan` entry.
    pub struct CleanupDiscard {
        /// Its uncommitted changes (changed and untracked files) as confirmed; absent when git
        /// couldn't tell then. More now refuses, unless one of the agents confirmed in it
        /// (`agents`) still runs in it: what it writes until it stops goes with it.
        pub dirty: Option<u32>,
        /// Its detached HEAD's commits on no branch, tag or remote branch go with it.
        #[serde(default)]
        pub orphan_commits: bool,
        /// It was locked (`git worktree lock`): deleted past the lock (put back when the removal
        /// fails).
        #[serde(default)]
        pub locked: bool,
        /// Its folder was gone: only git's record of it is dropped (as Forget).
        #[serde(default)]
        pub missing: bool,
        /// The agents on the board in it the user confirmed stopping (`CleanupPlanAgent.agentId`):
        /// each is stopped (its pane closed) right before the removal.
        #[serde(default)]
        pub agents: Vec<String>,
    }
}

wire_struct! {
    /// `cleanup.plan` (hosts ≥ 0.10.0): what deleting these worktrees whatever their state loses,
    /// asked of each one now (a group's "Delete all" confirms it before anything runs). At most
    /// 500.
    pub struct CleanupPlanParams {
        pub worktrees: Vec<CleanupPlanRef>,
    }
}

wire_struct! {
    pub struct CleanupPlanRef {
        pub path: String,
        /// The repository the page listed it under (`CleanupWorktree.repoRoot`): a folder that is
        /// another repository's checkout now is left out (`worktree_changed`).
        pub repo_root: Option<String>,
    }
}

wire_struct! {
    pub struct CleanupPlan {
        /// One per worktree asked, in that order.
        pub worktrees: Vec<CleanupPlanned>,
    }
}

wire_struct! {
    /// One worktree as it is now, with what deleting it loses.
    pub struct CleanupPlanned {
        pub path: String,
        /// Its row as it is now: git and the board asked again (its row in the report is refreshed
        /// with it); size, pull request and owner as the report had them. Absent when it is gone or
        /// can't be deleted here (`error`).
        pub worktree: Option<CleanupWorktree>,
        /// What git ignores in it (`.env.local`, `node_modules/`; a folder git ignores whole is one
        /// entry), files first, at most 12; absent when git couldn't list them in time.
        pub ignored: Option<Vec<String>>,
        /// Entries git ignores beyond those.
        #[serde(default)]
        pub ignored_more: u32,
        /// The agents on the board in it now (not parked): "Delete all" stops them first.
        #[serde(default)]
        pub agents: Vec<CleanupPlanAgent>,
        /// git no longer lists it and its folder is gone: nothing left to delete.
        #[serde(default)]
        pub gone: bool,
        /// Why it is not deleted here: a repository's main checkout or a folder that is no linked
        /// worktree (`not_git_repo`), another repository's checkout now (`worktree_changed`), a
        /// repository owned by another user (`untrusted_repo`: Delete on its row asks to trust it).
        pub error: Option<ApiError>,
    }
}

wire_struct! {
    /// An agent on the board in a worktree that "Delete all" stops first.
    pub struct CleanupPlanAgent {
        pub agent_id: String,
        pub name: String,
        pub state: HerdrState,
    }
}

wire_struct! {
    /// A worktree's facts as the page showed them (`CleanupRemoveParams.expect`), from its
    /// `CleanupWorktree`.
    pub struct CleanupExpect {
        /// Short HEAD commit.
        pub head: Option<String>,
        pub branch: Option<String>,
        /// Commits ahead of its upstream.
        pub unpushed: Option<u32>,
        /// Live agents with a pane in it.
        #[serde(default)]
        pub agents: u32,
        /// The herdr workspace showing it.
        pub workspace_id: Option<String>,
        /// The pull request it was chosen for, merged or closed (bulk "Delete merged/closed", and
        /// Delete on a row shown for its pull request): the host asks gh again right before and
        /// deletes only while gh still says so (`worktree_changed` when not, `pr_unverified` when
        /// gh can't tell).
        pub pr: Option<CleanupExpectPr>,
        /// It was chosen as stale, untouched since before this time (the page's "untouched N+
        /// days" as the user confirmed it: Prune stale, and Delete on a row shown as stale): the
        /// host refuses (`worktree_changed`) when its last use, asked again from all its sources
        /// (sessions, live agents, reflog, changed files), is newer.
        pub stale_before: Option<Millis>,
        /// Shown as its automation's own worktree that every run works in
        /// (`CleanupWorktree.automationInUse`; apps ≥ 0.9.7 send it, older hosts ignore it). Shown
        /// as not, the host refuses when an automation works in it again now (switched back to it
        /// since the report); a removal confirmed while it was in use goes.
        pub automation_in_use: Option<bool>,
        /// The repository the page listed it under (`CleanupWorktree.repoRoot`; apps ≥ 0.9.7 send
        /// it, older hosts ignore it): the host refuses (`worktree_changed`) when its folder is a
        /// checkout of another repository now (one repository's stale record of a folder deleted
        /// by hand lists the checkout another one made at that path since).
        pub repo_root: Option<String>,
    }
}

wire_struct! {
    /// A merged or closed pull request a removal was chosen for (`CleanupExpect.pr`).
    pub struct CleanupExpectPr {
        pub number: u32,
        /// `MERGED` | `CLOSED` (as `CleanupPr.state`).
        pub state: String,
    }
}

wire_enum! {
    /// What `omp gc` maintains, limited to what is not a session.
    pub enum GcCategory {
        /// Unreferenced blobs (images and attachments no session points at).
        Blobs,
        /// Checkpoint the history and model databases' write-ahead logs.
        Wal,
        /// Store idle sessions compressed by the file system (APFS, NTFS), in place.
        Compress,
    }
}

wire_struct! {
    /// `cleanup.storage`: the storage check's state.
    pub struct CleanupStorageParams {
        /// Wait up to this long (ms, ≤ 20 000) for a running check or apply to finish.
        pub wait_ms: Option<u32>,
    }
}

wire_struct! {
    /// `cleanup.storageRun`: a dry run of every category, or applying some.
    pub struct CleanupStorageRunParams {
        pub apply: bool,
        /// With `apply`: what to apply (at least one). A dry run checks every category.
        #[serde(default)]
        pub categories: Vec<GcCategory>,
    }
}

wire_struct! {
    pub struct CleanupStorage {
        /// omp's agent dir (`PI_CODING_AGENT_DIR`, else `~/.omp/agent`).
        pub agent_dir: String,
        /// The run in progress.
        pub running: Option<GcRun>,
        /// The last finished dry run.
        pub check: Option<GcRun>,
        /// The last finished apply.
        pub applied: Option<GcRun>,
        /// Sessions omp keeps (never touched here).
        pub sessions: Option<GcUsage>,
        /// Why omp's storage can't be maintained from here (omp missing, no `omp gc`).
        pub unavailable: Option<String>,
    }
}

wire_struct! {
    pub struct GcUsage {
        pub bytes: u64,
        pub files: u32,
    }
}

wire_struct! {
    pub struct GcRun {
        pub apply: bool,
        pub categories: Vec<GcCategory>,
        pub started_at: Millis,
        pub finished_at: Option<Millis>,
        pub blobs: Option<GcBlobs>,
        pub wal: Option<GcWal>,
        pub compress: Option<GcCompress>,
        /// What failed, one line each (`blobs: …`).
        #[serde(default)]
        pub errors: Vec<String>,
    }
}

wire_struct! {
    pub struct GcBlobs {
        /// Blobs some session refers to.
        pub referenced: u32,
        pub would_delete: u32,
        pub deleted: u32,
        pub bytes: u64,
    }
}

wire_struct! {
    pub struct GcWal {
        pub databases: Vec<GcWalDb>,
        /// WAL bytes now (before a dry run's checkpoint, after an applied one).
        pub wal_bytes: u64,
        pub checkpointed: bool,
    }
}

wire_struct! {
    pub struct GcWalDb {
        pub path: String,
        pub wal_bytes: u64,
        pub checkpointed: bool,
    }
}

wire_struct! {
    pub struct GcCompress {
        /// The sessions' file system compresses in place (APFS, NTFS); nothing else is scanned.
        pub supported: bool,
        pub method: Option<String>,
        /// Sessions with files to compress.
        pub sessions: u32,
        pub would_compress: u32,
        pub compressed: u32,
        /// Logical bytes of those files.
        pub bytes: u64,
        pub allocated_before: u64,
        pub allocated_after: u64,
        /// Idle sessions a running omp still holds.
        pub skipped_live: u32,
        /// With apply: why the file system turned out not to compress.
        pub probe_failure: Option<String>,
    }
}

wire_struct! {
    /// The host's idle shells (`HostInfo.idleShells`; absent from daemons before 0.9.0, so apps
    /// hide the controls for them). An idle shell is a herdr pane whose own process is a shell
    /// that holds the terminal's foreground (nothing runs in front of it) and has no background
    /// jobs, in a workspace where no agent runs and no parked or ended card belongs, shown in no
    /// TeleFlock terminal and no herdr window, with no input or output for `minutes`. tf-hostd
    /// checks every minute (the first check 2 minutes after it started, once apps re-attached
    /// their terminals) and, while `auto` is on, closes them by itself, whether or not an app is
    /// connected; closing a workspace's last pane closes that workspace (herdr's own rule).
    pub struct IdleShells {
        /// Close idle shells automatically (default on).
        pub auto: bool,
        /// Minutes without input or output after which a shell counts as idle (default 1440).
        pub minutes: u32,
        /// The shells idle now, longest idle first.
        pub shells: Vec<IdleShell>,
        /// The newest automatic close since the daemon started.
        pub last_closed: Option<IdleShellsClosed>,
        /// Why `auto` is off although it may have been on: the settings file could not be read, so
        /// the host fails closed (closes nothing by itself) until the settings are saved again.
        pub notice: Option<String>,
    }
}

wire_struct! {
    /// One idle shell.
    pub struct IdleShell {
        /// herdr pane id (`w3:p1`).
        pub pane_id: String,
        /// The terminal the pane shows; `cleanup.idleShellsClose` closes the pane only while it
        /// still shows this one.
        pub terminal_id: String,
        pub workspace_id: String,
        /// The workspace's label.
        pub workspace: String,
        /// The shell's folder.
        pub cwd: Option<String>,
        /// The shell program (`bash`, `zsh`).
        pub shell: String,
        /// Its last input or output, moved past the time the host slept since (no idle time).
        pub idle_since: Millis,
        /// The last command tf-hostd saw running in it (since the daemon started), when known.
        pub last_command: Option<String>,
        /// It is its workspace's only pane: closing it closes the workspace.
        pub closes_workspace: bool,
    }
}

wire_struct! {
    /// Shells tf-hostd closed by itself in one check.
    pub struct IdleShellsClosed {
        pub at: Millis,
        pub count: u32,
        /// The labels of their workspaces, each once.
        pub workspaces: Vec<String>,
    }
}

wire_struct! {
    /// `cleanup.idleShellsSet`: the host's idle-shell settings (persisted by tf-hostd); an absent
    /// field keeps its value.
    pub struct IdleShellsSetParams {
        pub auto: Option<bool>,
        /// 1 to 43 200 (30 days).
        pub minutes: Option<u32>,
    }
}

wire_struct! {
    /// `cleanup.idleShellsClose`: closes these shells, each checked again right before. One that
    /// was used since, runs something, got an agent or a viewer, or whose pane shows another
    /// terminal by now stays open (`kept`, with why).
    pub struct IdleShellsCloseParams {
        pub shells: Vec<IdleShellRef>,
    }
}

wire_struct! {
    pub struct IdleShellRef {
        pub pane_id: String,
        /// `IdleShell.terminalId`.
        pub terminal_id: String,
    }
}

wire_struct! {
    pub struct IdleShellsCloseResult {
        /// Pane ids closed.
        pub closed: Vec<String>,
        /// Shells left open, with why.
        pub kept: Vec<IdleShellKept>,
        /// The host's idle shells after the closes.
        pub idle: IdleShells,
    }
}

wire_struct! {
    pub struct IdleShellKept {
        pub pane_id: String,
        pub error: ApiError,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_older_hosts_report_parses_without_owners() {
        let old = serde_json::json!({ "scanning": false, "repos": [{ "root": "/r", "name": "r", "worktrees": [{
            "path": "/w", "missing": false, "orphanCommits": false, "agents": 0, "busy": false, "sizePartial": false, "activeAt": 5
        }] }] });
        let r: CleanupReport = serde_json::from_value(old).unwrap();
        let w = &r.repos[0].worktrees[0];
        assert!(r.owners.is_none() && r.sessions_pending.is_none());
        assert!(w.owner.is_none() && w.active_by.is_none());
        assert_eq!(w.active_at, Some(5));
        assert!(w.automation_id.is_none() && w.automation_kind.is_none() && !w.automation_in_use);
        // A 0.9.7 row: the automation's own worktree its runs still use; `automationInUse` only when set.
        let own = CleanupWorktree { automation: Some("Nightly".into()), automation_id: Some("au1".into()), automation_kind: Some(AutomationWorktreeKind::Dedicated), automation_in_use: true, ..w.clone() };
        let v = serde_json::to_value(&own).unwrap();
        assert_eq!((v["automationId"].as_str(), v["automationKind"].as_str(), v["automationInUse"].as_bool()), (Some("au1"), Some("dedicated"), Some(true)));
        assert!(serde_json::to_value(w).unwrap().get("automationInUse").is_none());
    }

    #[test]
    fn owners_go_out_camel_case() {
        let owner = CleanupOwner {
            key: "/s/-wt-a/x.jsonl".into(),
            state: CleanupOwnerState::Gone,
            agent_id: None,
            name: None,
            title: Some("Fix CI".into()),
            herdr: None,
            session_id: Some("x".into()),
            cwd: Some("/wt/a".into()),
            at: Some(9),
        };
        let v = serde_json::to_value(&owner).unwrap();
        assert_eq!((v["state"].as_str(), v["sessionId"].as_str()), (Some("gone"), Some("x")));
        assert!(v.get("agentId").is_none(), "None fields are omitted");
        let r: CleanupOwnerRef = serde_json::from_value(serde_json::json!({ "key": "k" })).unwrap();
        assert!(r.subagents.is_empty(), "subagents default to none");
        assert_eq!(serde_json::to_value(WorktreeUse::Files).unwrap(), "files");
    }

    /// What older apps send still parses, as what they meant: no `latest` (a report over a minute
    /// old starts a scan), no `forget` (Delete), no `expect`; a 0.9.6 removal carries both.
    #[test]
    fn older_apps_requests_parse_and_new_ones_round_trip() {
        let scan: CleanupScanParams = serde_json::from_value(serde_json::json!({ "refresh": false, "waitMs": 1500 })).unwrap();
        assert!(!scan.latest && !scan.refresh && scan.wait_ms == Some(1500));
        let old: CleanupRemoveParams = serde_json::from_value(serde_json::json!({ "path": "/w", "force": false, "trust": false })).unwrap();
        assert!(!old.forget && old.expect.is_none() && old.discard.is_none());
        let new = CleanupRemoveParams {
            path: "/w".into(),
            force: false,
            trust: false,
            forget: true,
            expect: Some(CleanupExpect {
                head: Some("abc1234".into()),
                branch: None,
                unpushed: Some(2),
                agents: 0,
                workspace_id: None,
                pr: Some(CleanupExpectPr { number: 41, state: "CLOSED".into() }),
                stale_before: Some(1_700_000_000_000),
                automation_in_use: Some(false),
                repo_root: Some("/r".into()),
            }),
            discard: None,
        };
        let v = serde_json::to_value(&new).unwrap();
        assert_eq!((v["forget"].as_bool(), v["expect"]["head"].as_str(), v["expect"]["unpushed"].as_u64()), (Some(true), Some("abc1234"), Some(2)));
        assert_eq!((v["expect"]["pr"]["number"].as_u64(), v["expect"]["pr"]["state"].as_str()), (Some(41), Some("CLOSED")));
        assert_eq!(serde_json::from_value::<CleanupRemoveParams>(v).unwrap(), new);
        // An `expect` without `pr` (a removal not chosen for its pull request) still parses.
        let local: CleanupExpect = serde_json::from_value(serde_json::json!({ "head": "abc1234", "agents": 0 })).unwrap();
        assert!(local.pr.is_none() && local.automation_in_use.is_none() && local.repo_root.is_none());
        assert_eq!(serde_json::to_value(CleanupScanKind::Background).unwrap(), "background");
    }

    /// A 0.10.0 "Delete all" removal: `discard` with what was confirmed; the fields it leaves out
    /// default to nothing confirmed. Older hosts' reports have no `deleteAll`.
    #[test]
    fn a_discarding_removal_round_trips() {
        let d: CleanupDiscard = serde_json::from_value(serde_json::json!({ "dirty": 3, "agents": ["term_4"] })).unwrap();
        assert_eq!(d, CleanupDiscard { dirty: Some(3), orphan_commits: false, locked: false, missing: false, agents: vec!["term_4".into()] });
        let v = serde_json::to_value(CleanupDiscard { dirty: None, orphan_commits: true, locked: true, missing: false, agents: Vec::new() }).unwrap();
        assert_eq!((v.get("dirty"), v["orphanCommits"].as_bool(), v["locked"].as_bool()), (None, Some(true), Some(true)));
        let old: CleanupReport = serde_json::from_value(serde_json::json!({ "scanning": false, "repos": [] })).unwrap();
        assert!(!old.delete_all);
        let planned: CleanupPlanned = serde_json::from_value(serde_json::json!({ "path": "/w", "gone": true })).unwrap();
        assert!(planned.gone && planned.ignored.is_none() && planned.agents.is_empty() && planned.ignored_more == 0);
    }
}
