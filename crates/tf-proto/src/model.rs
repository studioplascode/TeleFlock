//! Board-level domain model: host, workspaces, agents, liveness, needs-you.

use crate::{ApiError, Millis};

wire_enum! {
    /// herdr agent lifecycle state (`done` = idle and not yet seen by a herdr client).
    pub enum HerdrState { Working, Blocked, Idle, Done, Unknown }
}

wire_enum! {
    /// Kanban lane.
    ///
    /// * `running`: herdr `working`.
    /// * `needs`: herdr `blocked`, or a pending omp dialog TeleFlock can see (ask, approval,
    ///   plan review, confirm).
    /// * `review`: finished (idle/done) and not archived.
    /// * `done`: archived by the user. An archived agent that starts working again is
    ///   un-archived automatically.
    pub enum Column { Running, Needs, Review, Done }
}

wire_enum! {
    pub enum ThinkingLevel { Off, Minimal, Low, Medium, High, Xhigh, Max, Auto }
}

wire_enum! {
    /// omp interaction mode (`/plan` is a 3-state toggle: on → paused → off).
    pub enum OmpMode { Normal, Plan, PlanPaused }
}

wire_enum! {
    /// State of TeleFlock's structured link (collab guest) to an omp session.
    ///
    /// * `live`: joined; transcript and controls available.
    /// * `connecting`: discovered, joining or resyncing.
    /// * `notShared`: omp runs but does not host a collab room on the TeleFlock relay
    ///   (e.g. started outside TeleFlock, or restored by herdr). `agent.connect` fixes it.
    /// * `unsupported`: omp version or protocol mismatch.
    /// * `error`: link failed; see `OmpInfo.linkError`.
    pub enum LinkState { Live, Connecting, NotShared, Unsupported, Error }
}

wire_enum! {
    /// The path that serves (or is being brought up for) an omp session's link (`OmpInfo.linkVia`).
    ///
    /// * `bridge`: TeleFlock's companion extension (bridge ≥ 2.0): live frames plus omp's session file.
    /// * `collab`: an omp collab room on the TeleFlock relay (sessions without a data-plane bridge).
    pub enum LinkVia { Bridge, Collab }
}

wire_enum! {
    /// Why a link is in its current state (`OmpInfo.linkReason`); `OmpInfo.linkError` says it in
    /// words. Absent while the link is live on its normal path.
    ///
    /// * `starting`: omp is starting; neither its bridge nor its collab room is up yet.
    /// * `syncing`: the bridge is connected; reading the session file and its live state.
    /// * `joining`: joining the collab room.
    /// * `joinFailed`: a collab join failed; retrying with backoff.
    /// * `reconnecting`: the collab guest lost its room connection and reconnects.
    /// * `bridgeLost`: the bridge connection dropped; the transcript is kept while it comes back.
    /// * `roomClosed`: omp closed its collab room; waiting for omp to reopen it.
    /// * `noRoom`: (`notShared`) no room on the TeleFlock relay and no data-plane bridge.
    /// * `sharedElsewhere`: (`notShared`) the room is on another relay.
    /// * `viewOnly`: (`notShared`) the room does not grant control.
    /// * `relayDown`: the TeleFlock relay is not listening (see the setup checklist).
    /// * `fallbackCollab`: (`live`) served by the collab room because the bridge went away.
    /// * `other`: a reason this build does not know (render `linkError`).
    pub enum LinkReason {
        Starting,
        Syncing,
        Joining,
        JoinFailed,
        Reconnecting,
        BridgeLost,
        RoomClosed,
        NoRoom,
        SharedElsewhere,
        ViewOnly,
        RelayDown,
        FallbackCollab,
        #[serde(other)]
        Other,
    }
}

wire_enum! {
    pub enum Severity { Info, Warn, Error }
}

wire_struct! {
    pub struct VersionInfo {
        pub version: String,
        /// Absolute path of the binary that was probed.
        pub path: String,
        /// Meets TeleFlock's minimum version and protocol requirements.
        pub ok: bool,
        pub note: Option<String>,
    }
}

wire_struct! {
    pub struct SetupIssue {
        /// Stable id, also the fix id accepted by `host.setupApply`
        /// (e.g. `install-herdr-integration`, `enable-global-sharing`, `install-global-bridge`,
        /// `install-omp`, `install-bun`, `install-herdr`, `install-gh`, `install-glab` (hosts ≥
        /// 0.10.0), `install-git`, `install-ffmpeg`). Items no fix completes: `sign-in-gh`,
        /// `set-git-identity`, `sign-in-glab` (hosts ≥ 0.10.0).
        pub id: String,
        pub severity: Severity,
        pub title: String,
        pub detail: String,
        /// Whether `host.setupApply` can fix it.
        pub fixable: bool,
        pub recommended: bool,
    }
}

wire_struct! {
    /// A fix whose last `host.setupApply` attempt failed (the other requested fixes ran anyway).
    pub struct SetupFixError {
        /// The fix id (`SetupIssue.id`).
        pub id: String,
        pub error: ApiError,
    }
}

wire_struct! {
    pub struct SetupStatus {
        /// herdr's omp integration is installed (herdr state tracking for omp).
        pub herdr_integration: bool,
        /// omp global config shares every session on the TeleFlock relay
        /// (`collab.autoStart: control` + `collab.relayUrl: ws://127.0.0.1:<port>`).
        pub global_sharing: bool,
        /// The TeleFlock companion extension is installed in `~/.omp/agent/extensions`.
        pub global_bridge: bool,
        /// The relay embedded in tf-hostd is listening.
        pub relay: bool,
        pub issues: Vec<SetupIssue>,
        /// Requested fixes still running: installs outlast the `host.setupApply` reply (it comes
        /// after 20 s at the latest), and the finished status arrives through `HostInfo.setup`.
        /// Absent from older daemons.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub applying: Vec<String>,
        /// Open issues whose last fix attempt failed, with why. Absent from older daemons, which
        /// fail the whole `host.setupApply` call at the first failing fix instead.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<SetupFixError>>", optional)]
        pub failed: Vec<SetupFixError>,
        /// The GitHub CLI is signed in on the host (`gh auth status`; issue `sign-in-gh`, completed
        /// with `gh.authStart`). Absent: gh is not installed, or an older daemon.
        pub gh_signed_in: Option<bool>,
        /// git's `user.name` and `user.email` are set (issue `set-git-identity`, fixed with
        /// `git.setIdentity`). Absent: git is not installed, or an older daemon.
        pub git_identity: Option<bool>,
        /// The GitLab CLI is signed in on the host (`glab auth status`; issue `sign-in-glab`,
        /// completed with `glab.authStart`). Absent: glab is not installed, or a daemon before
        /// 0.10.0.
        pub glab_signed_in: Option<bool>,
        /// The forges the host's repositories are on (the board's workspaces and agents, by their
        /// remotes; §3.41): Host setup's Git hosting section shows the CLI of each. Absent: none
        /// known yet, or a daemon before 0.10.0 (GitHub only).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<crate::forge::Forge>>", optional)]
        pub forges: Vec<crate::forge::Forge>,
    }
}

wire_struct! {
    pub struct HostInfo {
        pub hostname: String,
        /// `linux` | `macos` | `windows`.
        pub os: String,
        pub arch: String,
        pub home: String,
        pub hostd_version: String,
        pub herdr: Option<VersionInfo>,
        pub omp: Option<VersionInfo>,
        /// herdr session this client is attached to (`default` unless configured).
        pub herdr_session: String,
        pub herdr_sessions: Vec<String>,
        pub relay_port: u16,
        pub setup: SetupStatus,
        /// tf-hostd keeping omp and herdr up to date (absent from older daemons).
        pub tools: Option<ToolUpdates>,
        /// The host's decide-for-me default (§3.23, `host.autoAnswerSet`); absent from daemons
        /// without decide-for-me, so apps hide its controls for them.
        pub auto_answer: Option<crate::autoanswer::AutoAnswer>,
        /// This herdr session's server: up or down, TeleFlock restarting it, loading a newer
        /// installed herdr (§3.29). Absent from older daemons, so apps hide the herdr controls.
        pub herdr_health: Option<crate::herdr::HerdrHealth>,
        /// Where chat tasks get their folders (`<hostd home>/chats`, §3.31): present on daemons
        /// that start chats (`StartTarget::Chat`, `chat.*`), so apps offer chats only then.
        pub chats: Option<String>,
        /// Idle shells and the host's settings for them (§3.17, `cleanup.idleShells*`). Absent
        /// from older daemons, so apps hide the controls for them.
        pub idle_shells: Option<crate::cleanup::IdleShells>,
        /// Agents removed because their omp session file was deleted (omp's cleanup or by hand),
        /// or deleted chats (`chat.delete`), newest first, last 30 days (≤ 200). Clients drop what
        /// they keep about them (dispatch entries, notifications, drafts). Carried in `HostInfo`
        /// so older apps ignore it.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<PrunedAgent>>", optional)]
        pub pruned: Vec<PrunedAgent>,
        /// Questions decide for me answered that nobody reviewed yet (§3.23 "Review"), oldest
        /// first; `host.autoAnswerReview` marks them reviewed for every device. Absent from older
        /// daemons (and while there are none), so apps show no "Decided for you" for them.
        /// Carried in `HostInfo` so older apps ignore it.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<crate::autoanswer::AutoDecision>>", optional)]
        pub decisions: Vec<crate::autoanswer::AutoDecision>,
        /// Requests decide for me declined because no app was connected for their whole wait
        /// (§3.23 "Unreachable", hosts ≥ 0.10.0), not reviewed yet, oldest first: `AutoDecision`s
        /// with `declined`, reviewed with `host.autoAnswerReview` as `decisions` are. Kept apart
        /// from `decisions` so apps before 0.10.0 never show them as picks.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<crate::autoanswer::AutoDecision>>", optional)]
        pub declines: Vec<crate::autoanswer::AutoDecision>,
        /// "Away until <time>" (§3.23 "Away", `host.awaySet`; hosts ≥ 0.10.0, where it is always
        /// present): the window that holds, or the last one for a day after it ended. Absent from
        /// older daemons, so apps offer no "Away until" for them.
        pub away: Option<crate::autoanswer::AwayInfo>,
        /// What tf-hostd does so the host stays responsive while agents load it (§3.35, hosts
        /// ≥ 0.9.5): TeleFlock's own processes, the SSH server, Tailscale, herdr's server and the
        /// agents' omp run above what the agents run. Absent from older daemons.
        pub priority: Option<PriorityStatus>,
        /// omp's agent mesh on this host (§3.34, hosts ≥ 0.9.8): what `host.agentMesh` holds now,
        /// so apps fetch it again when it moves. Absent from older daemons.
        pub agent_mesh: Option<crate::mesh::AgentMeshInfo>,
        /// `true` on daemons that run a fan-out's best of (`fanout.bestOf`, hosts ≥ 0.10.0), so
        /// apps offer "Use the best of these" only there.
        pub best_of: Option<bool>,
        /// The sets of pull requests agents presented for review in this herdr session (§3.40,
        /// hosts ≥ 0.10.0): its presence says the host reviews pull requests (`pulls.*`). Absent
        /// from older daemons, so apps hide the feature for them.
        pub pulls: Option<crate::pulls::PullsInfo>,
        /// omp settings TeleFlock recommends a value for on this host (§3.10 "Recommendations",
        /// hosts ≥ 0.10.0): open, declined or already in place. Absent from older daemons and
        /// while omp's settings schema can't be read on the host, so apps show nothing then.
        pub omp_recommendations: Option<crate::recommend::OmpRecommendations>,
        /// Suggested replies and follow-ups (§3.42, hosts ≥ 0.10.0): on or off on this host
        /// (`host.repliesSet`). Absent from older daemons, so apps hide the setting for them.
        pub replies: Option<crate::replies::RepliesInfo>,
        /// PR feedback finds its agent (§3.46, hosts ≥ 0.10.0): the outside feedback on agents'
        /// pull requests that waits for the user, and the pull requests watched. Present only
        /// while the feature is on for the host (`prFeedback.configSet`); older daemons never send
        /// it, and answer `prFeedback.*` with `unknown_method`.
        pub pr_feedback: Option<crate::prfeedback::PrFeedbackInfo>,
        /// Collision radar (§3.44, hosts ≥ 0.10.0): worktrees of this host whose changes meet,
        /// "main moved under you", the ignore list and the ignored pairs; `rev` says when to read
        /// `radar.get` again. Absent from older daemons, so apps show no radar for their agents.
        pub radar: Option<crate::radar::RadarInfo>,
        /// MCP sign-ins TeleFlock completed on this host since tf-hostd started (§3.15 "Failed
        /// calls", hosts ≥ 0.10.0): the newest per definition, oldest first (≤ 32). A failed
        /// MCP call's card counts a sign-in made elsewhere only from here. Carried in `HostInfo`
        /// so every device hears of it at once and older apps ignore it.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<crate::mcp::McpSignIn>>", optional)]
        pub mcp_sign_ins: Vec<crate::mcp::McpSignIn>,
        /// `true` on daemons that keep notes on agents (`agent.setNote`, hosts ≥ 0.10.2), so apps
        /// offer to write one only there.
        pub agent_notes: Option<bool>,
        /// The settings of the user's apps this host keeps (§3.50, hosts ≥ 0.10.2): the set of each
        /// kind of device, the one all of them share (≥ 0.10.3) and their revisions, so apps that
        /// share one fetch a change at once (`host.clientSettings`). Absent from older daemons, so
        /// apps can't save settings there.
        pub client_settings: Option<crate::clientsettings::ClientSettingsInfo>,
    }
}

wire_struct! {
    /// [`HostInfo::priority`]: what runs above what the agents run on this host, and what could not
    /// be raised.
    pub struct PriorityStatus {
        /// What runs above what the agents run now, as the user knows it (`TeleFlock`, `SSH
        /// server`, `Tailscale`; hosts ≥ 0.10.2 also `herdr` and `omp`).
        pub raised: Vec<String>,
        /// Why something could not be raised, in words (e.g. "needs root to raise the SSH
        /// server"); absent when everything was.
        pub note: Option<String>,
        /// When tf-hostd last checked (it checks at start and every few minutes).
        pub checked_at: Millis,
    }
}

wire_struct! {
    /// An agent removed because its omp session file is gone.
    pub struct PrunedAgent {
        pub agent_id: String,
        pub session_id: Option<String>,
        pub at: Millis,
    }
}

wire_struct! {
    /// One tool tf-hostd keeps up to date.
    pub struct ToolUpdate {
        /// `omp` | `herdr`.
        pub tool: String,
        /// Installed version (`omp --version` / `herdr --version`).
        pub current: Option<String>,
        /// Newer version the last check found; absent when up to date or unknown.
        pub latest: Option<String>,
        pub checked_at: Option<Millis>,
        /// Last time tf-hostd installed an update of this tool.
        pub updated_at: Option<Millis>,
        /// A check or install runs right now.
        pub updating: bool,
        /// Last check / install failure.
        pub error: Option<String>,
        /// Context for the user, e.g. `Installed with Homebrew: update it with brew` or
        /// `The herdr server keeps running 0.9.0 until it restarts`.
        pub note: Option<String>,
    }
}

wire_struct! {
    /// Automatic updates of omp (`omp update`) and herdr (`herdr update`, no live handoff) on
    /// this host: checked at daemon start and every 6 hours while `auto` is on.
    pub struct ToolUpdates {
        pub auto: bool,
        pub omp: ToolUpdate,
        pub herdr: ToolUpdate,
        pub next_check_at: Option<Millis>,
        /// Restart an idle agent TeleFlock launched onto this host's newer omp and TeleFlock bridge
        /// before it takes the next message sent to it (§3.9 "Restarts onto a newer omp", default
        /// on; `host.toolsConfig {restartIdle}`). Absent from hosts before 0.10.0, whose agents keep
        /// their omp until they restart, so apps hide the setting for them.
        pub restart_idle: Option<bool>,
    }
}

wire_struct! {
    pub struct HostHealth {
        pub at: Millis,
        pub cpu_pct: f32,
        pub cores: u32,
        pub load1: f32,
        pub mem_used: u64,
        pub mem_total: u64,
        /// The home folder's file system: omp's sessions, herdr's worktrees.
        pub disk_free: u64,
        pub disk_total: u64,
        pub uptime_s: u64,
        /// The file systems the agents use, the home folder's first, when there is more than that
        /// one (hosts ≥ 0.10.3): what their work folders, temporary files, Docker and the system
        /// are on. Apps show the fullest. Absent when everything is on the home folder's.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<DiskSpace>>", optional)]
        pub disks: Vec<DiskSpace>,
        /// Swap in use and in all, bytes (hosts ≥ 0.10.3). Absent without swap.
        pub swap_used: Option<u64>,
        pub swap_total: Option<u64>,
        /// Share of the last 10 s (0..=100) in which a process waited for a disk: Linux's IO
        /// pressure (hosts ≥ 0.10.3). Absent where the kernel doesn't measure it.
        pub io_wait: Option<f32>,
        /// Traffic of the interfaces the default route uses, bytes per second since the last
        /// sample (Linux hosts ≥ 0.10.3). Absent without one.
        pub net_down: Option<u64>,
        pub net_up: Option<u64>,
        /// The CPU's temperature, °C (Linux hosts ≥ 0.10.3). Absent where no sensor shows it
        /// (virtual machines).
        pub cpu_temp: Option<f32>,
        /// Each agent's share of the host (hosts ≥ 0.9.5): agents with a running process, the
        /// busiest first. Absent from older daemons (and while no agent runs).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<AgentLoad>>", optional)]
        pub agents: Vec<AgentLoad>,
    }
}

wire_struct! {
    /// One file system the agents use ([`HostHealth::disks`]).
    pub struct DiskSpace {
        /// Where it is mounted: `/`, `/data`, `C:\`.
        pub mount: String,
        pub free: u64,
        pub total: u64,
    }
}

wire_struct! {
    /// One agent's share of the host ([`HostHealth::agents`]): its omp process and every process
    /// it started (shells, test runs, servers, browsers), measured over the same interval as the
    /// host's figures.
    pub struct AgentLoad {
        pub agent_id: String,
        /// CPU over the last interval, on the host's scale ([`HostHealth::cpu_pct`]: 0..=100 of
        /// all cores together), so agents and host compare and add up.
        pub cpu_pct: f32,
        /// Resident memory of the process tree, bytes (pages shared between its processes count
        /// once per process, as `top` sums them).
        pub mem: u64,
        /// Processes in the tree.
        pub procs: u32,
    }
}

wire_struct! {
    pub struct RepoInfo {
        /// Repository root (main worktree root for linked worktrees).
        pub root: String,
        pub name: String,
        pub branch: Option<String>,
        pub head: Option<String>,
        /// Number of changed files (staged + unstaged + untracked).
        pub dirty: Option<u32>,
        pub ahead: Option<u32>,
        pub behind: Option<u32>,
        pub remote_url: Option<String>,
        /// When `git worktree add` made this checkout, for a linked worktree (its `.git` file is
        /// written once then; hosts ≥ 0.9.6). Absent for a main checkout.
        pub worktree_created_at: Option<Millis>,
        /// The forge `remote_url` is on (GitHub, GitLab; §3.41). Absent: on neither, no remote, or
        /// a host before 0.10.0.
        pub forge: Option<crate::forge::Forge>,
    }
}

wire_struct! {
    pub struct WorktreeInfo {
        pub path: String,
        pub branch: Option<String>,
        /// Primary (repo) workspace this linked worktree is grouped under.
        pub primary_workspace_id: Option<String>,
    }
}

wire_struct! {
    pub struct PaneInfo {
        /// herdr pane id, e.g. `w1:p1`.
        pub id: String,
        pub terminal_id: Option<String>,
        pub title: Option<String>,
        pub cwd: Option<String>,
        /// Agent occupying this pane, if any.
        pub agent_id: Option<String>,
        pub focused: bool,
        /// Foreground process of the pane's terminal (`zsh`, `vim`, `bun`), when herdr reports it.
        pub process: Option<String>,
    }
}

wire_struct! {
    pub struct Tab {
        /// herdr tab id, e.g. `w1:t1`.
        pub id: String,
        pub label: String,
        pub panes: Vec<PaneInfo>,
    }
}

wire_struct! {
    pub struct Workspace {
        /// herdr workspace id, e.g. `w1`.
        pub id: String,
        pub label: String,
        pub cwd: String,
        pub repo: Option<RepoInfo>,
        /// Present for linked-worktree workspaces.
        pub worktree: Option<WorktreeInfo>,
        pub tabs: Vec<Tab>,
        /// herdr rollup state of the workspace.
        pub rollup: HerdrState,
        /// Display order index from herdr.
        pub order: u32,
    }
}

wire_struct! {
    pub struct ModelRef {
        pub provider: String,
        pub id: String,
        /// Short display label, e.g. `opus-5.5`.
        pub label: Option<String>,
    }
}

wire_struct! {
    pub struct ContextUsage {
        pub tokens: u64,
        /// The window omp lists for the model; 0 when omp does not know it.
        pub window: u64,
        /// omp's share of the window. Above 100 when the model takes more than the window omp
        /// lists for it (`tokens > window`): meters then show the tokens, not a percentage.
        pub pct: f32,
    }
}

wire_struct! {
    /// Session spend as omp's status line sums it: the session's own model calls, its subagent
    /// tree and its advisor. `usd` and the token counts cover all three.
    pub struct CostInfo {
        pub usd: f64,
        pub input: u64,
        pub output: u64,
        pub cache_read: u64,
        pub cache_write: u64,
        /// Where `usd` went; absent for sources that only know a total.
        pub split: Option<CostSplit>,
    }
}

wire_struct! {
    /// `usd` per spender (no overlap: the parts sum to `CostInfo.usd`).
    pub struct CostSplit {
        /// The main agent's own assistant turns and side calls (`model_usage`).
        pub main: f64,
        /// Every subagent in the tree, nested ones and their advisors included.
        pub subagents: f64,
        /// The main session's advisor(s).
        pub advisor: f64,
        /// Each spender's `usd` by model (hosts ≥ 0.9.5), the largest first within a spender;
        /// a spender's shares sum to its figure. Absent from older daemons.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<ModelShare>>", optional)]
        pub models: Vec<ModelShare>,
    }
}

wire_struct! {
    /// Output tokens per second per spender (sums to `Liveness.tps`).
    pub struct TpsSplit {
        pub main: f32,
        pub subagents: f32,
        pub advisor: f32,
        /// Each spender's rate by model (hosts ≥ 0.9.5), the largest first within a spender; a
        /// spender's shares sum to its figure. Absent from older daemons.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<ModelShare>>", optional)]
        pub models: Vec<ModelShare>,
    }
}

wire_enum! {
    /// Who a session's spend and throughput go to ([`CostSplit`], [`TpsSplit`]).
    pub enum Spender { Main, Subagents, Advisor }
}

wire_struct! {
    /// One model's part of a spender's figure ([`CostSplit::models`], [`TpsSplit::models`]).
    pub struct ModelShare {
        pub spender: Spender,
        /// The model as omp names it (`claude-opus-4-5`).
        pub model: String,
        /// Its provider (`anthropic`), when known.
        pub provider: Option<String>,
        /// USD in a [`CostSplit`], output tokens per second in a [`TpsSplit`].
        pub value: f64,
    }
}

wire_struct! {
    pub struct TodoSummary {
        pub done: u32,
        pub total: u32,
        /// Content of the in-progress task.
        pub current: Option<String>,
    }
}

wire_struct! {
    pub struct SubagentSummary {
        pub live: u32,
        pub total: u32,
        /// Mean of the running subagents' own completion estimates (`Subagent::completion_pct`,
        /// 0..=100); absent while none has reported one.
        pub completion_pct: Option<f32>,
    }
}

wire_struct! {
    pub struct QueueInfo {
        pub steering: Vec<String>,
        pub follow_up: Vec<String>,
        /// Messages tf-hostd sends once the session's MCP reload ran, oldest first (a failed MCP
        /// call's "Tell the agent to retry" while the reload waits for the turn to end:
        /// `mcp.reloadSession {followUp}`; hosts ≥ 0.10.0, absent when none). They go after
        /// everything above, so `agent.dequeue` pulls the newest back first. Stopping the agent,
        /// marking it done or prompting it drops them (the reload stays), and so does 15 minutes.
        pub after_reload: Option<Vec<String>>,
    }
}

wire_struct! {
    pub struct GoalInfo {
        pub objective: String,
        /// `active` | `paused`.
        pub status: String,
        pub tokens_used: Option<u64>,
        pub budget: Option<u64>,
    }
}

wire_struct! {
    pub struct DiffStat {
        pub added: u32,
        pub removed: u32,
        pub files: u32,
    }
}

wire_enum! {
    /// What omp's provider error is, by its text and status (`RetryWait.kind`).
    /// * `rateLimit`: HTTP 429, "rate limit", "too many requests".
    /// * `usageLimit`: an account usage, quota or credit limit.
    /// * `overloaded`: the provider is overloaded or at capacity (503, 529, "overloaded").
    /// * `other`: any other retryable provider error (timeouts, 5xx, dropped streams).
    pub enum RetryKind { RateLimit, UsageLimit, Overloaded, Other }
}

wire_struct! {
    /// omp's own auto-retry of a provider error, while it waits for the next attempt
    /// (`auto_retry_start` … the retry starting, `auto_retry_end`, an abort). The agent is waiting
    /// on the provider, not on the user, and not stuck.
    pub struct RetryWait {
        pub kind: RetryKind,
        /// omp's attempt counter (`0` when omp reports none) and its budget.
        pub attempt: u32,
        pub max_attempts: u32,
        /// Host time of `auto_retry_start`.
        pub since: Millis,
        /// When omp retries (host time: `since` + omp's delay).
        pub retry_at: Millis,
        /// omp's error text, cut.
        pub error: String,
    }
}

wire_enum! {
    /// How a provider answers a request ([`RequestResponse::transport`]).
    pub enum RequestTransport { Http, Websocket }
}

wire_struct! {
    /// The provider answered a request ([`RequestTrace::response`]).
    pub struct RequestResponse {
        /// When its response headers came.
        pub at: Millis,
        /// The HTTP status.
        pub status: u16,
        pub transport: RequestTransport,
        /// The provider's own id for the request, for its support.
        pub request_id: Option<String>,
    }
}

wire_struct! {
    /// One automatic retry within a provider request ([`RequestTrace::retries`]): the provider
    /// refused or dropped an attempt, and the next one goes out `delay_ms` after `at`.
    pub struct RequestRetry {
        /// When the attempt failed.
        pub at: Millis,
        pub delay_ms: Millis,
        /// The attempt that failed (from 1), so also the number of this retry.
        pub attempt: u32,
        /// Attempts in all, the first included: at most `max_attempts - 1` retries.
        pub max_attempts: Option<u32>,
        /// The HTTP status it failed with; absent when the connection failed.
        pub status: Option<u16>,
        /// What failed: the first line of the provider's or the connection's error, cut.
        pub reason: Option<String>,
    }
}

wire_struct! {
    /// The provider request an omp session has in flight, as omp traces it for the line its own TUI
    /// shows under a slow reply (`RequestTrace`, omp ≥ 19.5). Times are the host's. The counts and
    /// `last_*` move at most once a second; an answer, a retry, a restart and the end come at once.
    pub struct RequestTrace {
        /// omp's ids of the provider (`anthropic`) and the model.
        pub provider: String,
        pub model: String,
        /// The host it was sent to (`api.anthropic.com`), where omp knows it.
        pub host: Option<String>,
        /// When the request was first sent; its retries keep it.
        pub started_at: Millis,
        /// Retries so far, oldest first. The current attempt began at the last one's `at + delay_ms`.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<RequestRetry>>", optional)]
        pub retries: Vec<RequestRetry>,
        /// The current attempt's answer; absent until its headers came.
        pub response: Option<RequestResponse>,
        /// The first and the newest event of the current attempt's stream, whether or not it carried
        /// anything to show (hidden thinking has events too); pings are not among them.
        pub first_frame_at: Option<Millis>,
        pub last_frame_at: Option<Millis>,
        /// The newest ping of the current attempt: the connection is up though the model sends nothing.
        pub last_ping_at: Option<Millis>,
        /// The newest event's type (`content_block_delta`).
        pub last_event: Option<String>,
        /// Events, pings and characters received so far, over every attempt.
        pub frames: u32,
        pub pings: u32,
        pub chars: u64,
        /// Events a second over the last ten seconds (fewer while the stream is younger).
        pub events_per_sec: Option<f32>,
        /// omp is failing the request to send it again (F5 mid-request).
        #[serde(default)]
        pub restarting: bool,
        /// omp can't see this provider's stream: its client reports neither an answer nor events
        /// (Amazon Bedrock, Cursor, …), so that none came says nothing. `first_frame_at` and
        /// `last_frame_at` are then what the session itself showed of the reply (hosts ≥ 0.10.3).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub untraced: bool,
        /// How long a request runs before omp shows its line, the session's
        /// `display.requestStatusDelaySeconds`; absent where it can't be read (omp's default: 60 s).
        pub line_after_ms: Option<Millis>,
    }
}

wire_struct! {
    /// omp sums the session's conversation up to make room in its context ([`OmpInfo::compaction`]):
    /// `/compact`, a handoff, or omp's own upkeep.
    pub struct CompactionRun {
        /// When it began (host time).
        #[serde(default)]
        pub since: Millis,
        /// How, in omp's word, where omp says it: the mode asked for (`/compact <mode>`) or the
        /// method omp chose. `handoff`: it writes a handoff summary.
        pub mode: Option<String>,
        /// omp began it by itself (the context is full, or the session rested); else somebody asked
        /// for it, in an app or in the terminal.
        #[serde(default)]
        pub auto: bool,
        /// The agent's turns go on meanwhile (omp's handoff): the summary is put in once it is ready.
        #[serde(default)]
        pub background: bool,
        /// `agent.compactCancel` stops it. False where only stopping the agent's turn would.
        #[serde(default)]
        pub cancel: bool,
        /// Why omp began it with no turn running, in its word (`CompactionItem.trigger`; hosts
        /// ≥ 0.10.3, bridge ≥ 2.13.0).
        pub trigger: Option<String>,
    }
}

wire_struct! {
    /// omp-specific facts about an agent (present when the agent is omp).
    pub struct OmpInfo {
        pub session_id: Option<String>,
        pub session_file: Option<String>,
        pub pid: Option<u32>,
        pub version: Option<String>,
        pub link: LinkState,
        pub link_error: Option<String>,
        /// Why the link is in its state (absent while live on its normal path).
        pub link_reason: Option<LinkReason>,
        /// The path serving the link (or being brought up for it).
        pub link_via: Option<LinkVia>,
        /// Host time when the current (`link`, `linkReason`, `linkVia`) began.
        pub link_since: Option<Millis>,
        /// The TeleFlock companion extension is loaded in this omp process.
        pub bridge: bool,
        pub model: Option<ModelRef>,
        pub thinking: Option<ThinkingLevel>,
        pub fast: bool,
        pub mode: OmpMode,
        pub goal: Option<GoalInfo>,
        pub context: Option<ContextUsage>,
        pub cost: Option<CostInfo>,
        pub todos: Option<TodoSummary>,
        pub subagents: Option<SubagentSummary>,
        /// Background jobs of the session and its subagents (bridge ≥ 2.1.0 with `caps.jobs`):
        /// absent while there are none.
        pub jobs: Option<crate::jobs::JobsSummary>,
        /// omp is waiting to retry a provider error (rate limit, usage limit, overload); the
        /// agent is not stuck and nobody has to answer. Absent otherwise.
        pub retry: Option<RetryWait>,
        /// omp's F5 has a turn to run again (`agent.retry`, §3.22): the last turn failed or was
        /// stopped (Esc, Stop, a provider error omp gave up on; not a refusal, which omp cannot
        /// retry), nothing runs and omp does not wait to retry it itself. Hosts ≥ 0.10.0 say it for
        /// every omp session they follow; absent from older daemons (apps read the transcript) and
        /// for parked agents.
        pub retryable: Option<bool>,
        /// `true` where omp's F5 mid-request works: `agent.retry` while a provider request is in
        /// flight fails it as a stalled stream, so omp's automatic retry sends it again
        /// (TeleFlock's bridge ≥ 2.10.0 in omp ≥ 19.5). A session whose bridge also reports the
        /// request in flight (`request`, bridge ≥ 2.11.0) says it only while there is one. Absent
        /// otherwise, and from older daemons.
        pub request_restart: Option<bool>,
        /// The main agent's provider request in flight (TeleFlock's bridge ≥ 2.11.0 in omp ≥ 19.5).
        /// Absent while none is (idle, a tool runs, omp waits to retry a failed turn), and from
        /// older bridges, omps and daemons.
        pub request: Option<RequestTrace>,
        /// omp compacts the session right now, whoever began it, for as long as it does (hosts ≥
        /// 0.10.2). How it ended is in the transcript: the `compaction` row, or a notice. Absent
        /// otherwise, from older hosts, and where omp doesn't tell: one begun in the terminal of an
        /// agent whose TeleFlock bridge is older than 2.12.0.
        pub compaction: Option<CompactionRun>,
        /// The newest message sent to the agent, while it can be taken back (`agent.undoMessage`;
        /// hosts ≥ 0.10.1, TeleFlock's bridge ≥ 2.11.0 in the session). Absent without one: none was
        /// sent, omp summed the conversation up since, or a newer one is on its way (a queued one is
        /// taken off the queue instead, `agent.dequeue`).
        pub undo: Option<crate::undo::UndoPoint>,
        pub queue: QueueInfo,
        /// When the agent's turn began, or between turns the compaction omp is at (`compaction`).
        pub turn_started_at: Option<Millis>,
        pub last_turn_ended_at: Option<Millis>,
        /// omp's idle recap of where the session stands (history.db `session_recaps`, written
        /// after `recap.idleSeconds` idle), while nothing happened in the session since; absent
        /// otherwise (no recap yet, recaps off, or a newer turn).
        pub recap: Option<IdleRecap>,
        /// The main agent's own estimate of how far along the task of its current turn is
        /// (TeleFlock's bridge ≥ 2.6.0 asks it the way omp's completion probe asks subagents).
        /// Absent until it answers, and once the turn ends.
        pub progress: Option<AgentProgress>,
        /// The agent runs an older omp or TeleFlock bridge than this host has now, and the next
        /// message sent to it while it is idle restarts it onto them first (§3.9 "Restarts onto a
        /// newer omp", hosts ≥ 0.10.0). Only for agents TeleFlock launched and can resume while the
        /// host's `ToolUpdates.restartIdle` is on; a message to a busy agent goes the normal way.
        /// Absent otherwise, and from older hosts.
        pub fresh: Option<FreshOmp>,
        /// The agent follows omp's default model (§3.25 "The default model", hosts ≥ 0.10.1: it was
        /// launched without a model and none was picked for its session since), and that changed: the
        /// next message sent to it while it is idle moves its session onto the new one first. Absent
        /// otherwise, from older hosts, and while a restart comes first (`fresh`), which brings the
        /// new default along ([`FreshOmp::new_default`]).
        pub new_default: Option<NewDefault>,
        /// The dev servers its omp session started that listen now (§3.48, hosts ≥ 0.10.0): the
        /// commands omp's daemon runs for it (`bash` with a `name`, processes adopted with `o2ctl
        /// services add`) with a TCP port the host's `127.0.0.1` or `[::1]` reaches as theirs,
        /// what the card's preview chip opens. At most [`DevServer::MAX_PER_AGENT`], the likeliest
        /// page first. Absent while none listens, and from older hosts.
        pub dev_servers: Option<Vec<DevServer>>,
    }
}

wire_struct! {
    /// [`OmpInfo::dev_servers`]: one dev server of an agent's omp session.
    pub struct DevServer {
        /// omp's name for the service (`web`: the `bash` tool's `name`).
        pub name: String,
        /// The ports it listens on, the one Preview opens first: the port of the loopback address
        /// its ready line names (`Local: http://127.0.0.1:5173/`) when it listens there, else the
        /// lowest. Never empty; at most [`DevServer::MAX_PORTS`].
        pub ports: Vec<u16>,
        /// Of `ports`, those the host reaches as this server's at its IPv6 loopback `[::1]` only
        /// (it listens on `::1` or an IPv6-only wildcard, and the host's `127.0.0.1` is free or
        /// answered by another process): the preview tunnels to `::1` for these, to `127.0.0.1`
        /// for the rest. Never `localhost`, which either may answer.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<u16>>", optional)]
        pub ipv6_ports: Vec<u16>,
        /// The path of that address when it is not `/` (`/admin/`): the preview opens there.
        pub path: Option<String>,
        /// When it became ready (else when it started), host time.
        pub since: Millis,
        /// Why the host can't confirm that this server is what listens on its ports
        /// ([`Service::ports_unconfirmed`](crate::Service::ports_unconfirmed): read from its ready
        /// line alone): the chip opens the preview and says this, but the page is not taken as the
        /// agent's (no Send to agent). Absent when the host's socket table confirmed them.
        pub unconfirmed: Option<String>,
    }
}

impl DevServer {
    /// Dev servers listed per agent.
    pub const MAX_PER_AGENT: usize = 4;
    /// Ports listed per dev server.
    pub const MAX_PORTS: usize = 8;
}

wire_struct! {
    /// [`OmpInfo::fresh`]: what a restart brings the agent, and whether one runs now.
    pub struct FreshOmp {
        /// The omp the agent runs and the host's newer one; both absent while omp is current.
        pub omp_from: Option<String>,
        pub omp_to: Option<String>,
        /// The TeleFlock bridge the agent runs and the host's newer one; both absent while the
        /// bridge is current.
        pub bridge_from: Option<String>,
        pub bridge_to: Option<String>,
        /// omp's new default model, when the agent follows it (hosts ≥ 0.10.1): it starts again on it.
        pub new_default: Option<NewDefault>,
        /// TeleFlock is restarting it onto them right now, before the message it was sent (host
        /// time it began).
        pub restarting_since: Option<Millis>,
    }
}

wire_struct! {
    /// omp's default model changed, and an agent that follows it is about to move onto it
    /// ([`OmpInfo::new_default`], [`FreshOmp::new_default`]).
    pub struct NewDefault {
        /// The model its session runs now.
        pub from: ModelRef,
        /// omp's default model now; the same as `from` when only the thinking level changed. Its
        /// `label` is absent: omp's config names models by id.
        pub to: ModelRef,
        /// The thinking level it runs now and the one it gets, when the move changes it (a level
        /// somebody set in the session stays).
        pub thinking_from: Option<ThinkingLevel>,
        pub thinking_to: Option<ThinkingLevel>,
    }
}

wire_struct! {
    /// [`OmpInfo::progress`]: one completion estimate of the main agent's current task.
    pub struct AgentProgress {
        /// 0..=100.
        pub pct: f32,
        /// The agent's current step in its own words (≤ 80 chars).
        pub stage: Option<String>,
        /// When the agent made the estimate (host time).
        pub at: Millis,
        /// When the task it estimates started (host time; the turn's start): with `at` and `pct`
        /// the basis of the time-left estimate.
        pub since: Millis,
    }
}

wire_struct! {
    /// One idle recap omp wrote for a session ("Tests pass; PR body drafted; waiting on …").
    pub struct IdleRecap {
        pub text: String,
        /// When omp journaled it (second precision).
        pub at: Millis,
    }
}

wire_struct! {
    pub struct ActiveTool {
        pub name: String,
        /// Human label, e.g. `bun test src/board` or `edit src/App.tsx`.
        pub label: String,
        pub started_at: Millis,
    }
}

wire_struct! {
    /// What the agent is doing right now. Drives every "is it alive?" animation.
    pub struct Liveness {
        /// Last structured event (collab), event of the provider request in flight
        /// ([`RequestTrace::last_frame_at`]) or terminal activity (non-omp) for this agent.
        pub last_event_at: Option<Millis>,
        /// Assistant text tokens are streaming.
        pub streaming: bool,
        /// Thinking tokens are streaming, or the model sends nothing: before the first token of a
        /// reply, or between two parts of it.
        pub thinking: bool,
        /// While `thinking`: since when the model is at it (host time), measured like
        /// `ThinkingItem.durationMs`: from when omp sent the request, or from the end of the reply's
        /// part before. Absent where the host can't tell, and from hosts before 0.10.2.
        pub thinking_since: Option<Millis>,
        pub tool: Option<ActiveTool>,
        /// Rolling output tokens per second over every spender (main + subagents + advisor);
        /// absent while none of them produces output.
        pub tps: Option<f32>,
        /// `tps` per spender, present together with `tps`.
        pub tps_split: Option<TpsSplit>,
        /// One-line summary of current activity (tool label, last assistant sentence, …).
        pub line: Option<String>,
        /// The transcript's newest row, by which an app sees that an open transcript lost messages
        /// (hosts ≥ 0.10.3).
        pub last_row: Option<String>,
    }
}

wire_enum! {
    pub enum NeedsKind { Ask, Approval, PlanReview, Confirm, Input, Blocked, Error }
}

wire_enum! {
    pub enum OptionTone { Primary, Neutral, Danger }
}

wire_struct! {
    pub struct NeedsOption {
        /// Value to send back in `Answer.choices` (for collab selects: the exact option label).
        pub id: String,
        pub label: String,
        pub description: Option<String>,
        pub recommended: bool,
        pub tone: OptionTone,
    }
}

wire_struct! {
    /// Why an agent is in the Needs-you lane and how to answer it.
    pub struct NeedsYou {
        pub kind: NeedsKind,
        /// Request id to pass to `agent.answer` (absent when not answerable in-app).
        pub request_id: Option<String>,
        pub since: Millis,
        /// Short title, e.g. `Question`, `Allow bash?`, `Review plan`.
        pub title: String,
        pub question: String,
        pub detail: Option<String>,
        pub options: Vec<NeedsOption>,
        pub multi: bool,
        /// Free-text answer allowed ("Other").
        pub allow_other: bool,
        /// "Chat about this" allowed (ask tool).
        pub allow_chat: bool,
        /// Command awaiting approval (approvals).
        pub command: Option<String>,
        /// False when the dialog can only be answered in the terminal.
        pub answerable: bool,
        /// Asks: what the agent wrote before asking ([`crate::session::UiRequest::context`]).
        pub context: Option<String>,
        /// Multi-question asks: this question's place, Back, and the answer it already has.
        pub step: Option<crate::session::AskStep>,
        /// The agent asks to use the user's TeleFlock Browser (`use_user_browser`, hosts ≥ 0.9.0):
        /// `kind` is `confirm` (apps before 0.9.0 know no other kind for it) with the options
        /// `session` ("Allow for this session"), `turn` ("Allow once") and `deny`, and `question` is
        /// the agent's reason. Answer it with `browser.answer` on a device with the browser (the app
        /// core routes an `agent.answer` of it there itself); hostd takes only a deny through
        /// `agent.answer`.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub browser: bool,
        /// The agent asks for a secret (`request_secret`, hosts ≥ 0.9.8, §3.38): `kind` is `confirm`
        /// with no options (apps before 0.9.8 can only decline it); answer with `Answer.text` in a
        /// masked field, keep no draft of it. Decide for me never answers it.
        pub secret: Option<crate::secrets::SecretAsk>,
    }
}

wire_struct! {
    pub struct Agent {
        /// Stable id for the lifetime of the hosting pane's terminal (herdr terminal id,
        /// falling back to the pane id). Survives pane moves. A parked agent keeps the id it had
        /// when its pane was closed.
        pub id: String,
        /// herdr agent name (unique among live agents) or derived label.
        pub name: String,
        /// herdr agent kind: `omp`, `claude`, `codex`, …
        pub kind: String,
        /// Empty for a parked agent (no pane).
        pub pane_id: String,
        pub tab_id: String,
        pub workspace_id: String,
        pub state: HerdrState,
        pub state_since: Millis,
        pub column: Column,
        pub archived: bool,
        /// Completed turns observed since TeleFlock started tracking this agent.
        pub turns: u32,
        /// Task title: omp session title, else first prompt, else herdr label.
        pub title: String,
        pub cwd: Option<String>,
        pub repo: Option<String>,
        pub branch: Option<String>,
        pub started_at: Option<Millis>,
        pub omp: Option<OmpInfo>,
        pub live: Liveness,
        pub needs: Option<NeedsYou>,
        pub diff: Option<DiffStat>,
        /// Marked done and its herdr pane closed: lives in Done until resumed (`agent.resume`,
        /// or prompting it), or until its omp session file is deleted (then `HostInfo.pruned`).
        pub parked: Option<Parked>,
        /// The agent (or subagents of its omp session) stopped on a provider limit, or a restart
        /// cut it off mid-turn, and resumes by itself or on Continue (host auto-resume, §3.22, §3.25).
        pub auto_resume: Option<crate::autoresume::AutoResume>,
        /// Decide for me (§3.23): the agent's policy, while one applies, and the countdown on its
        /// pending question.
        pub auto_answer: Option<crate::autoanswer::AgentAutoAnswer>,
        /// A chat task (§3.31): it runs in a folder TeleFlock made for it under `HostInfo.chats`,
        /// outside any repository, so it has no repo, branch or worktree and is never offered
        /// review or shipping. Absent (false) from hosts before chat tasks.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub chat: bool,
        /// The TeleFlock Browser (§3.33, hosts ≥ 0.9.0): the agent's pending request to use the
        /// user's browser, and whose browser it drives now.
        pub browser: Option<crate::browser::AgentBrowser>,
        /// Suggested replies to the last message of its latest turn (§3.42, hosts ≥ 0.10.0), offered
        /// while it rests in Review after a turn whose last message asks something. Absent otherwise,
        /// and from older hosts.
        pub replies: Option<crate::replies::TurnReplies>,
        /// What it left for later that nobody sent, drafted or dismissed yet (§3.42, hosts
        /// ≥ 0.10.0), newest turn first. Absent while there is none, and from older hosts.
        pub follow_ups: Option<Vec<crate::replies::FollowUp>>,
        /// The user's note on it (`agent.setNote`, hosts ≥ 0.10.2). It stays with the agent while
        /// that is parked and when it goes on under a new id. Absent while there is none, and from
        /// older hosts.
        pub note: Option<crate::notes::AgentNote>,
    }
}

wire_struct! {
    /// A finished agent whose pane TeleFlock closed when it was marked done, or (`ended`) an agent
    /// whose omp process ended without anyone closing it and that is not back yet.
    pub struct Parked {
        /// When the pane was closed.
        pub at: Millis,
        /// omp session file `agent.resume` reopens with `omp --resume=<file>`.
        pub session_file: String,
        /// The linked git worktree it ran in. Mark done closed that worktree's herdr workspace, so
        /// `worktree.remove {path}` deletes the checkout (hosts ≥ 0.5.2; older hosts omit it).
        pub worktree: Option<LinkedWorktree>,
        /// Moving, or moved, to another host (`move.*`, hosts ≥ 0.7.0): resuming a `moved` copy
        /// here forks it.
        pub moved: Option<crate::moves::ParkedMove>,
        /// Its omp process ended without anyone closing it (herdr stopped or crashed, the host
        /// restarted, omp crashed; hosts ≥ 0.7.0): the card sits in Review, not Done, and comes
        /// back where it stopped (`Agent.autoResume` kind `restart`, `agent.autoResumeNow`, §3.25).
        pub ended: Option<crate::autoresume::AgentEnded>,
    }
}

wire_struct! {
    /// A linked git worktree that no herdr workspace holds.
    pub struct LinkedWorktree {
        /// Checkout folder.
        pub path: String,
        /// Main worktree root of its repository.
        pub repo_root: String,
    }
}

wire_struct! {
    pub struct UsageTotals {
        pub cost_usd: f64,
        pub tokens: u64,
        pub input: u64,
        pub output: u64,
    }
}

wire_struct! {
    /// Full board state of one host (one herdr session).
    pub struct HostState {
        pub info: HostInfo,
        pub health: Option<HostHealth>,
        pub workspaces: Vec<Workspace>,
        pub agents: Vec<Agent>,
        /// Today's usage (host local day).
        pub usage: UsageTotals,
    }
}

/// Incremental change to [`HostState`]. Entities are replaced whole; `value: null` deletes.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(export)]
pub enum StatePatch {
    Info { info: HostInfo },
    Health { health: HostHealth },
    Workspace { id: String, value: Option<Workspace> },
    Agent { id: String, value: Option<Agent> },
    Usage { usage: UsageTotals },
}

wire_enum! {
    pub enum PulseKind { Token, Thinking, Tool, Event, State }
}

wire_struct! {
    /// Heartbeat tick for one agent within one pulse window (~100 ms).
    pub struct Pulse {
        pub agent_id: String,
        pub kind: PulseKind,
        /// Intensity: number of events (or streamed chars / 16) in the window.
        pub n: u32,
    }
}

/// What a notification is about. Apps read a kind they do not know as `info`
/// ([`crate::host::FEATURE_NOTIFY_KINDS`], apps ≥ 0.9.1); an older app drops the whole message, so
/// hostd sends it only the kinds [`NotifyKind::known_to_every_app`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum NotifyKind {
    Needs,
    Finished,
    Error,
    /// An agent silent for two minutes while working. Only hosts before 0.10.2 send it: the app
    /// core drops it, and a push channel saved with it loads without it.
    #[ts(skip)]
    Quiet,
    Info,
    /// An agent (or one of its subagents) presented a document live (§3.32): a new title or a new
    /// version. Its action ([`NotifyAction::open_presented`]) opens the document. Apps and hosts
    /// ≥ 0.9.1.
    Presented,
}

impl NotifyKind {
    /// Kinds apps before 0.9.1 can parse: the others go only to apps with
    /// [`crate::host::FEATURE_NOTIFY_KINDS`].
    pub fn known_to_every_app(self) -> bool {
        !matches!(self, NotifyKind::Presented)
    }
}

impl<'de> serde::Deserialize<'de> for NotifyKind {
    /// A kind newer than this app is `info`: listed and opened like a host notice.
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Kind;
        impl serde::de::Visitor<'_> for Kind {
            type Value = NotifyKind;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a notification kind")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<NotifyKind, E> {
                Ok(match v {
                    "needs" => NotifyKind::Needs,
                    "finished" => NotifyKind::Finished,
                    "error" => NotifyKind::Error,
                    "quiet" => NotifyKind::Quiet,
                    "presented" => NotifyKind::Presented,
                    _ => NotifyKind::Info,
                })
            }
        }
        d.deserialize_str(Kind)
    }
}

wire_struct! {
    pub struct Answer {
        /// Selected option ids (exact labels for collab selects). Empty for free text.
        pub choices: Vec<String>,
        /// Free-text answer ("Other…" or editor dialogs).
        pub text: Option<String>,
        /// Dismiss / deny the dialog.
        #[serde(default)]
        pub cancel: bool,
        /// Ask tool: "Chat about this".
        #[serde(default)]
        pub chat: bool,
        /// Ask tool: back to the previous question (only when the dialog's `step.canBack`), which
        /// comes up again with the answer it had. Hosts < 0.8.0 ignore it.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub back: bool,
        /// Ask forms: leave this question unanswered and go on (only when the dialog's
        /// `step.canSkip`, hosts ≥ 0.9.8); the form keeps its other answers.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub skip: bool,
        /// Ask forms: end the form now with the answers given so far (only when the dialog's
        /// `step.canFinish`, hosts ≥ 0.9.8).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub finish: bool,
        /// A declinable form (MCP elicitation): refuse it (only when the dialog's
        /// `step.canDecline`, hosts ≥ 0.9.8); `cancel` only closes it.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub decline: bool,
        /// The user's note on the question (only when the dialog's `step.canNote`, hosts ≥ 0.10.3),
        /// beside whatever this answers: a choice, `skip`, `finish`, or `back` (the question keeps
        /// it until it comes up again). Empty takes the note it had back, absent leaves it as it is.
        pub note: Option<String>,
    }
}

wire_struct! {
    pub struct NotifyAction {
        /// Without an `answer`, `open:<page>` (`HostPage::action_id`) opens that page of the host,
        /// on this button and on the notification itself (apps and hosts ≥ 0.9.0);
        /// `open:presented/<slug>-v<n>.<ext>` opens that presented document in the agent's session
        /// ([`Notification::presented`], apps and hosts ≥ 0.9.1); any other id opens the agent.
        pub id: String,
        pub label: String,
        /// When set, choosing this action answers the pending request directly.
        pub answer: Option<Answer>,
    }
}

impl NotifyAction {
    /// The action of a `presented` notification: opens the snapshot `name`
    /// (`presented/<slug>-v<n>.<ext>`, the `session.artifact` name, kind `local`) in the agent's
    /// session.
    pub fn open_presented(name: &str) -> NotifyAction {
        NotifyAction { id: format!("open:{name}"), label: "View".into(), answer: None }
    }
}

wire_enum! {
    /// A host's page a notification opens instead of an agent (`AppEvent::OpenPage`).
    pub enum HostPage {
        /// The Cleanup page's Idle shells section.
        IdleShells,
        /// The Inbox's "Decided for you" (`HostInfo.decisions`), at the decision of the opened
        /// notification (`AutoDecision.notificationId`; apps and hosts ≥ 0.9.0).
        Decisions,
        /// The set of pull requests an agent presented whose notification was opened
        /// (`PullSet.notificationId`, §3.40; apps and hosts ≥ 0.10.0; older apps open the agent).
        Pulls,
    }
}

impl HostPage {
    /// The id of the notification action (without an answer) that opens the page.
    pub fn action_id(self) -> &'static str {
        match self {
            HostPage::IdleShells => "open:idleShells",
            HostPage::Decisions => "open:decisions",
            HostPage::Pulls => "open:pulls",
        }
    }

    /// The page a notification opens: its first action without an answer that names one.
    pub fn of(n: &Notification) -> Option<HostPage> {
        n.actions
            .iter()
            .filter(|a| a.answer.is_none())
            .find_map(|a| [HostPage::IdleShells, HostPage::Decisions, HostPage::Pulls].into_iter().find(|p| p.action_id() == a.id))
    }
}

impl Notification {
    /// Whether the user has to act on it ([`Notification::waits`]). A host before 0.10.2 doesn't
    /// say: its questions and errors do, and so do pull requests an agent wants reviewed.
    pub fn waits_for_user(&self) -> bool {
        self.waits.unwrap_or_else(|| matches!(self.kind, NotifyKind::Needs | NotifyKind::Error) || HostPage::of(self) == Some(HostPage::Pulls))
    }

    /// Whether a device or push channel that alerts for `kinds` alerts for this one. What waits for
    /// the user counts as `needs` whatever it is about (an agent's error as `error`); an error
    /// nobody has to act on is news as well and takes `info` beside `error`.
    pub fn wanted(&self, kinds: &[NotifyKind]) -> bool {
        let on = |k| kinds.contains(&k);
        match (self.kind, self.waits_for_user()) {
            (NotifyKind::Error, waits) => on(NotifyKind::Error) && (waits || on(NotifyKind::Info)),
            (_, true) => on(NotifyKind::Needs),
            (kind, false) => on(kind),
        }
    }

    /// The presented snapshot the notification opens (`presented/<slug>-v<n>.<ext>`): its first
    /// action without an answer whose id is `open:presented/…`.
    pub fn presented(&self) -> Option<&str> {
        self.actions.iter().filter(|a| a.answer.is_none()).find_map(|a| a.id.strip_prefix("open:").filter(|name| name.starts_with("presented/")))
    }
}

wire_struct! {
    pub struct Notification {
        pub id: String,
        pub at: Millis,
        pub kind: NotifyKind,
        pub agent_id: String,
        pub title: String,
        pub body: String,
        pub request_id: Option<String>,
        pub actions: Vec<NotifyAction>,
        /// Whether the user has to act on it: an agent waits for them (a question, an approval, a
        /// plan, pull requests to review) or stopped and won't go on by itself. Phones alert for
        /// nothing else unless told to (hosts and apps ≥ 0.10.2). Absent: by its kind
        /// (`Notification::waits_for_user`).
        pub waits: Option<bool>,
    }
}

wire_enum! {
    pub enum ActivityKind {
        Started, Prompted, Finished, Asked, Answered, Approved, Denied, Error, ToolError,
        Archived, Unarchived, Stopped, Committed, Compacted, ModelChanged,
        /// An idle shell closed (§3.17): no agent; `agentName` is its workspace's label.
        ShellClosed
    }
}

wire_struct! {
    pub struct ActivityEvent {
        pub id: String,
        pub at: Millis,
        pub agent_id: String,
        pub agent_name: String,
        pub kind: ActivityKind,
        pub title: String,
        pub detail: Option<String>,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An app reads a kind newer than itself as `info` instead of dropping the notification.
    #[test]
    fn unknown_notification_kinds_read_as_info() {
        let n: Notification = serde_json::from_value(serde_json::json!({
            "id": "n1", "at": 1, "kind": "somethingNew", "agentId": "a1", "title": "t", "body": "b", "actions": []
        }))
        .unwrap();
        assert_eq!(n.kind, NotifyKind::Info);
        for k in [NotifyKind::Needs, NotifyKind::Finished, NotifyKind::Error, NotifyKind::Quiet, NotifyKind::Info, NotifyKind::Presented] {
            let wire = serde_json::to_string(&k).unwrap();
            assert_eq!(serde_json::from_str::<NotifyKind>(&wire).unwrap(), k, "{wire}");
        }
        assert_eq!(serde_json::to_string(&NotifyKind::Presented).unwrap(), "\"presented\"");
        assert!(serde_json::from_str::<NotifyKind>("3").is_err());
    }

    /// What a phone (`needs`, `error`) and a computer (every kind, or without errors) alert for.
    #[test]
    fn what_waits_for_the_user_is_wanted_as_a_question() {
        use NotifyKind::*;
        let n = |kind, waits| Notification {
            id: "n1".into(),
            at: 1,
            kind,
            agent_id: "a1".into(),
            title: "t".into(),
            body: String::new(),
            request_id: None,
            actions: vec![],
            waits,
        };
        let (phone, computer, no_errors) = ([Needs, Error], [Needs, Finished, Error, Info, Presented], [Needs, Finished, Info, Presented]);
        for (kind, waits, on_phone, without_errors) in [
            (Needs, None, true, true),
            (Error, None, true, false),
            // omp tries again, or auto-resume goes on: nobody has to do anything.
            (Error, Some(false), false, false),
            (Finished, None, false, true),
            (Presented, None, false, true),
            (Info, None, false, true),
            // An agent that ended and won't come back by itself.
            (Info, Some(true), true, true),
        ] {
            let n = n(kind, waits);
            assert!(n.wanted(&computer), "{kind:?}");
            assert_eq!((n.wanted(&phone), n.wanted(&no_errors)), (on_phone, without_errors), "{kind:?} {waits:?}");
        }
        // A phone that wants finished turns too gets those, and still no other news.
        assert!(n(Finished, None).wanted(&[Needs, Error, Finished]) && !n(Info, None).wanted(&[Needs, Error, Finished]));
        // Hosts 0.10.0 and 0.10.1 present pull requests as plain news.
        let mut pulls = n(Info, None);
        pulls.actions = vec![NotifyAction { id: HostPage::Pulls.action_id().into(), label: "Review".into(), answer: None }];
        assert!(pulls.wanted(&phone));
    }

    #[test]
    fn a_presented_notification_names_its_snapshot() {
        let mut n = Notification {
            id: "n1".into(),
            at: 1,
            kind: NotifyKind::Presented,
            agent_id: "a1".into(),
            title: "ana presented Q3 report".into(),
            body: String::new(),
            request_id: None,
            actions: vec![NotifyAction::open_presented("presented/q3-report-v2.html")],
            waits: None,
        };
        assert_eq!(n.actions[0].id, "open:presented/q3-report-v2.html");
        assert_eq!(n.presented(), Some("presented/q3-report-v2.html"));
        assert_eq!(HostPage::of(&n), None);
        // Pages and answers name no document.
        n.actions = vec![NotifyAction { id: HostPage::IdleShells.action_id().into(), label: "Review".into(), answer: None }];
        assert_eq!(n.presented(), None);
        let answer = Answer { choices: vec!["y".into()], text: None, cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None };
        n.actions = vec![NotifyAction { id: "open:presented/x-v1.md".into(), label: "x".into(), answer: Some(answer) }];
        assert_eq!(n.presented(), None);
    }
}
