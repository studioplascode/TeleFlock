//! Background work of an omp agent and of its host (architecture §3.18).
//!
//! * **Jobs** (`jobs.*`, bridge ≥ 2.1.0 with `caps.jobs`): the async jobs of one omp session and of
//!   every subagent below it, as omp's own jobs sheet lists them: background `bash` / `eval`
//!   commands and subagents running as `task` jobs, with status, run time, output tail and omp's
//!   live job widget. [`JobsSummary`] rides on the board card (`OmpInfo.jobs`).
//! * **Services** (`services.*`): the processes omp's daemon broker supervises on the host
//!   (`omp ps`): dev servers and other named `bash` services agents started, the shared browser.

use crate::Millis;

wire_enum! {
    /// A job's state (omp `AsyncJob.status`).
    pub enum JobStatus { Running, Completed, Failed, Cancelled }
}

wire_struct! {
    /// What one glance at a job's live widget reads (omp's `jobWidgetGlance`, the figure its status
    /// line shows): the widget's headline (`140/190`, label `tests`), else the latest figure of its
    /// first chart or meter.
    pub struct JobGlance {
        pub text: String,
        pub label: Option<String>,
        /// The headline's move, e.g. `▲ 15%`.
        pub trend: Option<String>,
        /// `success` (toward better), `error` (away from it) or `muted`.
        pub trend_tone: Option<String>,
    }
}

wire_struct! {
    /// omp's live widget of a job (`JobWidgetView`), reduced to what TeleFlock draws.
    pub struct JobWidget {
        /// What is being watched (`verb-bench · 3 models`).
        pub title: String,
        pub glance: Option<JobGlance>,
        /// What the job does now: a subagent's stage, or the newest line of output.
        pub stage: Option<String>,
        /// The widget's first meter: done fraction 0..=1 and its text (`7/9 trials`).
        pub progress: Option<f32>,
        pub progress_text: Option<String>,
        /// `authoring` (omp's cheap model writes its rules), `live` (rules drive the figures) or
        /// `fallback` (last line and rates only).
        pub state: String,
        /// Epoch ms of the newest data the widget reflects.
        pub updated_at: Millis,
    }
}

wire_struct! {
    /// One background job of an omp session or one of its subagents.
    pub struct Job {
        /// omp's job id (`bg_3`; a subagent's id for `task` jobs).
        pub id: String,
        /// `bash`, `eval` or `task` (a subagent running in the background).
        pub kind: String,
        pub status: JobStatus,
        /// omp's one-line label: the command (cut to 120 characters) or the subagent's task.
        pub label: String,
        /// Full command line of a job that runs a process.
        pub command: Option<String>,
        pub started_at: Millis,
        /// When it settled (`ended_at - started_at` is its run time).
        pub ended_at: Option<Millis>,
        /// The subagent a `task` job runs (omp agent id) and its name.
        pub agent_id: Option<String>,
        pub agent_name: Option<String>,
        /// The subagent that started the job (absent: the session's main agent).
        pub owner_id: Option<String>,
        pub owner_name: Option<String>,
        /// `jobs.cancel` can stop it: it runs, and omp's session API that cancels it was found.
        pub cancellable: bool,
        pub widget: Option<JobWidget>,
        /// Inspected jobs only (`JobsListParams.inspect`): the output tail while the job runs, its
        /// result or error text once settled; at most 16 KiB, the newest part, ANSI removed.
        pub output: Option<String>,
        /// `output` is the end of a longer text.
        pub output_cut: Option<bool>,
        /// Inspected only: live pids of a running command.
        pub pids: Option<Vec<u32>>,
        /// Inspected only: exit status of a settled command.
        pub exit_code: Option<i32>,
        /// Inspected only: the folder the command started in.
        pub cwd: Option<String>,
        /// Inspected only: omp artifact holding the full output (`artifact://<id>` in the session).
        pub artifact_id: Option<String>,
    }
}

wire_struct! {
    /// `jobs.list` / `jobs.cancel`: an agent's background jobs.
    pub struct JobsView {
        /// Running jobs (oldest first), then the settled ones omp still keeps (newest first, at
        /// most 10; omp drops a settled row 30 s after its result was delivered, else after 5 min).
        pub jobs: Vec<Job>,
        /// The main agent's turn is over and only a background job's result can resume it (omp's
        /// "Waiting for background jobs").
        pub waiting: bool,
        /// Host time of the snapshot.
        pub at: Millis,
    }
}

wire_struct! {
    /// Background jobs on a board card (`OmpInfo.jobs`; absent while the session has none, and for
    /// bridges without `caps.jobs`).
    pub struct JobsSummary {
        pub running: u32,
        /// Settled jobs omp still lists.
        pub recent: u32,
        /// See [`JobsView::waiting`].
        pub waiting: bool,
        /// The glance of the running job whose live widget saw data last (what omp's status line
        /// appends to its jobs segment).
        pub glance: Option<JobGlance>,
        /// That job's label.
        pub glance_job: Option<String>,
    }
}

wire_struct! {
    pub struct JobsListParams {
        pub agent_id: String,
        /// Jobs to inspect (output tail, pids, exit code, cwd, artifact).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub inspect: Vec<String>,
        /// Inspect every listed job.
        pub inspect_all: Option<bool>,
    }
}

wire_struct! {
    pub struct JobCancelParams {
        pub agent_id: String,
        pub job_id: String,
    }
}

wire_enum! {
    /// Where omp files a service: a project folder, the machine (global), or one omp session
    /// (omp ≥ 19; older omp had a broker per project folder and per global service).
    pub enum ServiceScopeKind { Project, Global, Session }
}

wire_struct! {
    /// One unit omp's daemon supervises (`omp ps`; older omp: one process of a daemon broker).
    pub struct Service {
        /// omp's name for it, unique within its scope and kind: a command's service name (`web`,
        /// `omp.browser.headless`), else omp's key for the unit.
        pub name: String,
        /// omp's id for it: the daemon's unit id (omp ≥ 19), which actions name; older omp: the
        /// broker's process id.
        pub id: String,
        /// What omp runs it as (omp ≥ 19): `proc`, a command agents started (dev servers and other
        /// named `bash` services, the shared browser, processes adopted with `o2ctl services add`);
        /// `external`, a process a session registered (eval kernels, interactive terminals); or one
        /// of omp's own machine services (`mcp`, `agents`, `predict`, `lsp`, …). Absent on older
        /// omp, whose brokers ran commands only.
        pub kind: Option<String>,
        /// omp's label when it says more than `name` (`mcp openship`, `python eval (python3)`).
        pub label: Option<String>,
        /// Changes on every (re)launch (omp ≥ 19): `services.stop` / `.kill` naming it leave a unit
        /// restarted since alone.
        pub generation: Option<String>,
        /// `starting`, `running`, `ready`, `restarting`, `stopping`, `exited` or `failed`.
        pub state: String,
        /// Its main process, while it runs.
        pub pid: Option<u32>,
        /// Every process of the unit while it runs, the main one first (omp ≥ 19).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<u32>>", optional)]
        pub pids: Vec<u32>,
        pub created_at: Millis,
        pub started_at: Millis,
        pub ready_at: Option<Millis>,
        pub exited_at: Option<Millis>,
        pub exit_code: Option<i32>,
        pub exit_reason: Option<String>,
        pub restart_count: u32,
        /// Output bytes the broker logged.
        pub output_bytes: u64,
        /// omp session id of the agent that started it.
        pub owner: Option<String>,
        /// The board agent running that omp session, when it is on this herdr session's board.
        pub agent_id: Option<String>,
        /// The log line that made it ready (`Local: http://127.0.0.1:5173/`).
        pub ready_match: Option<String>,
        /// Readiness conditions still unmet while `starting` (omp ≥ 19): `log`, `port`.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub ready_pending: Vec<String>,
        /// Survives its session (omp ≥ 19: held `persist` or `detached`).
        pub persist: bool,
        /// Runs in a session of its own and survives its supervisor (omp ≥ 19: held `detached`).
        pub detached: bool,
        /// What keeps it alive (omp ≥ 19): `leases` (clients using it, plus a grace), `persist`
        /// (until stopped) or `detached` (until stopped, in its own session).
        pub hold: Option<String>,
        /// Clients holding it now (omp ≥ 19).
        pub leases: Option<u32>,
        /// When omp's idle policy stops it, while nothing holds it (omp ≥ 19).
        pub idle_at: Option<Millis>,
        /// A running process omp adopted rather than launched (`o2ctl services add`, omp ≥ 19): it
        /// has no command to restart it with.
        pub adopted: Option<bool>,
        /// What it runs (a `bash` service: the command the agent gave, without omp's shell wrapper).
        pub command: Option<String>,
        pub cwd: Option<String>,
        /// omp's supervisor answers for it (false: read from omp's store while no daemon runs, an
        /// adopted or re-adopted process omp cannot wait on, a session's registered process).
        pub supervised: bool,
        /// TCP ports its process tree listens on that the host's loopback reaches as its own: no
        /// other process (no other user's) answers `127.0.0.1` or `[::1]` there first (Linux
        /// `/proc/net/tcp*`, macOS `lsof`, Windows `netstat`, every process of the unit and its
        /// children; else the port of a loopback URL in `ready_match`, see `ports_unconfirmed`):
        /// what Preview tunnels to.
        pub ports: Vec<u16>,
        /// Of `ports`, those reached at the host's IPv6 loopback `[::1]` only (it listens on `::1`
        /// or an IPv6-only wildcard, and `127.0.0.1` is free or another process's): Preview tunnels
        /// to `::1` for these, to `127.0.0.1` for the rest (hosts ≥ 0.10.0).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<u16>>", optional)]
        pub ipv6_ports: Vec<u16>,
        /// Why `ports` could not be confirmed with the host's socket table and come from the
        /// loopback URL in `ready_match` alone (no table on this system, `lsof` or `netstat`
        /// failing, no process of it known): something else may answer there, so no agent is
        /// credited with the page (hosts ≥ 0.10.0). Absent when the table confirmed them.
        pub ports_unconfirmed: Option<String>,
    }
}

wire_struct! {
    pub struct ServiceScope {
        pub kind: ServiceScopeKind,
        /// The scope's stable key: omp's scope id (`global`, `project:<folder>`, `session:<id>`;
        /// omp ≥ 19), older omp's broker runtime folder.
        pub runtime_dir: String,
        /// Project folder of a project scope (absent when an older broker never recorded it).
        pub project_dir: Option<String>,
        /// The repository the project folder is in: its main checkout's folder name.
        pub repo: Option<String>,
        /// The linked git worktree the project folder is (git's name for it).
        pub worktree: Option<String>,
        /// Name of an older omp's global scope (`browser-relay`, `text-predict`).
        pub service: Option<String>,
        /// omp session id of a session scope.
        pub session: Option<String>,
        /// The board agent running that session, when it is on this herdr session's board.
        pub agent_id: Option<String>,
        /// The daemon answering for the scope (older omp: its broker), while one runs.
        pub broker_pid: Option<u32>,
        /// The commands omp runs here (omp ≥ 19 `proc` units; older omp: every broker process):
        /// live ones first, then exited and failed ones (newest first).
        pub services: Vec<Service>,
        /// omp's own units here (omp ≥ 19), to look at rather than act on: its machine services
        /// (`mcp`, `agents`, `predict`, `lsp`, …) and the processes sessions registered
        /// (`external`: eval kernels, terminals). Live ones first, then ended ones (newest first).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<Service>>", optional)]
        pub omp_units: Vec<Service>,
    }
}

wire_struct! {
    /// The omp daemon that answered `omp ps` (omp ≥ 19).
    pub struct ServiceDaemon {
        pub pid: Option<u32>,
        /// Its omp build (`19.7.0+…`): an older one than the CLI's until omp upgrades it in place.
        pub build: Option<String>,
        pub started_at: Option<Millis>,
    }
}

wire_struct! {
    /// `services.list`: what omp's daemon supervises on the host, by scope (`omp ps --all`).
    pub struct ServiceList {
        pub scopes: Vec<ServiceScope>,
        pub at: Millis,
        /// The omp daemon that answered (omp ≥ 19).
        pub daemon: Option<ServiceDaemon>,
        /// omp ≥ 19 with no daemon running: the units as omp last stored them (what could not
        /// outlive the daemon shows as exited).
        pub offline: Option<bool>,
    }
}

wire_struct! {
    pub struct ServicesListParams {
        /// Ask omp again now instead of answering from the last 2 s.
        pub refresh: Option<bool>,
    }
}

wire_struct! {
    /// One service: its `id` from the list (omp ≥ 19), else (older omp, older apps) its scope (`dir`,
    /// a project folder, or `global`, an older omp's global scope name) and name.
    pub struct ServiceRef {
        pub dir: Option<String>,
        pub global: Option<String>,
        pub name: String,
        /// The unit's id from the list (omp ≥ 19).
        pub id: Option<String>,
        /// The generation the list showed: `stop` and `kill` leave a unit restarted since running
        /// and answer `service_changed` (omp ≥ 19).
        pub generation: Option<String>,
    }
}

wire_struct! {
    pub struct ServiceLogsParams {
        pub dir: Option<String>,
        pub global: Option<String>,
        pub name: String,
        /// The unit's id from the list (omp ≥ 19).
        pub id: Option<String>,
        /// Newest lines to read, 1–1000 (default 200).
        pub lines: Option<u32>,
    }
}

wire_struct! {
    /// `services.logs`: the newest lines a service wrote (terminal rows for pty services).
    pub struct ServiceLogs {
        pub text: String,
        /// The process's state when the log was read.
        pub state: Option<String>,
        pub at: Millis,
    }
}
