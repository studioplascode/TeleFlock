//! Resuming omp agents without a new prompt (architecture §3.22): `agent.retry`, omp's F5, for an
//! agent or one of its subagents; and auto-resume, which brings agents (and their subagents) back
//! by themselves: after a provider usage limit once usage is available again, and after omp or the
//! host went away mid-turn (`restart`, architecture §3.25). Refusal fallback (§3.22 "Refusal
//! fallback") goes on the same way after a provider refused a turn, on another model.

use crate::Millis;
use crate::model::ThinkingLevel;

wire_struct! {
    /// `agent.retry`: omp's F5 (`/retry`): retries the agent's failed or interrupted last turn
    /// without a new prompt.
    pub struct RetryParams {
        pub agent_id: String,
        /// One of the session's subagents (`Subagent.id`) instead of the agent: it is revived and
        /// retried, and its result reaches its parent as a background job result (bridge ≥ 2.1.0,
        /// `Capabilities.subagentRetry`).
        pub subagent_id: Option<String>,
    }
}

wire_enum! {
    /// How a retry reached omp.
    /// * `retry`: omp's own retry ran (TeleFlock bridge ≥ 2.1.0) and `started` is omp's answer.
    /// * `command`: `/retry` went into omp's TUI (an older bridge, or keystrokes): omp runs it but
    ///   does not say whether there was a turn to retry.
    /// * `restore`: a `restart` ticket brought the agent back (relaunched with `--resume` and its
    ///   TeleFlock launch) and it went on by omp's restore, its retry, or a note (`crate::restart`).
    /// * `request`: omp's F5 mid-request (`agent.retry` while a provider request is in flight;
    ///   TeleFlock's bridge ≥ 2.10.0 in omp ≥ 19.5): omp fails the request as a stalled stream and
    ///   its automatic retry sends it again; `started` false: it is already being aborted.
    pub enum RetryVia { Retry, Command, Restore, Request }
}

wire_struct! {
    /// `agent.retry` / `agent.autoResumeNow`.
    pub struct RetryResult {
        /// A retry started (`via: command`: `/retry` was submitted; `via: request`: the request in
        /// flight is sent again). False: the agent is busy, or its last turn neither failed nor
        /// was stopped.
        pub started: bool,
        pub via: RetryVia,
    }
}

wire_enum! {
    /// * `waiting`: resumes around `resumeAt` by itself (a limit: once usage is back; a restart:
    ///   after a short grace in which herdr's own restore may bring the agent back first).
    /// * `checking`: due: hostd is reading the accounts' usage before it resumes.
    /// * `resuming`: resuming now (a restart relaunches omp, which can take a minute), or resumed
    ///   and waiting to see the agents work again.
    /// * `manual`: will not resume by itself (`reason` says why): Resume (Continue) by hand.
    pub enum AutoResumeStatus { Waiting, Checking, Resuming, Manual }
}

wire_enum! {
    /// What stopped the agents.
    /// * `usageLimit`: an account usage or quota limit (a plan window, credits).
    /// * `rateLimit`: a temporary rate limit (HTTP 429) that outlasted omp's own retries.
    /// * `overloaded`: the provider was overloaded or unavailable (HTTP 529, 503) beyond omp's retries.
    /// * `providerError`: another server error of the provider (HTTP 5xx) beyond omp's retries.
    /// * `restart`: an agent's omp process ended without anyone closing it (herdr stopped or
    ///   crashed, the host restarted, omp crashed or was killed; `Parked.ended`) or was cut off
    ///   mid-turn; continuing brings it back and goes on safely (`crate::restart`).
    pub enum AutoResumeKind { UsageLimit, RateLimit, Overloaded, ProviderError, Restart }
}

wire_enum! {
    /// What `AutoResume.resumeAt` rests on.
    /// * `window`: the reset of an exhausted usage window of the account (omp's usage report).
    /// * `hint`: the provider's own retry-after / reset time in the error.
    /// * `backoff`: neither is known: usage is checked again at growing intervals (15 → 60 min).
    pub enum ResumeBasis { Window, Hint, Backoff }
}

wire_struct! {
    /// `Agent.autoResume`: the agent, or subagents of its session, stopped on a provider limit, or
    /// its omp ended without anyone closing it (`kind: restart`; also on its ended card).
    pub struct AutoResume {
        pub status: AutoResumeStatus,
        pub kind: AutoResumeKind,
        /// One line: what stopped the agents, or (`manual`) why they will not resume by themselves.
        pub reason: String,
        pub provider: Option<String>,
        pub model: Option<String>,
        /// When usage is expected back (host clock); absent while `manual`.
        pub resume_at: Option<Millis>,
        pub basis: Option<ResumeBasis>,
        /// When the first agent of the session stopped (a restart: when hostd found it cut off).
        pub since: Millis,
        /// Resumes tried so far that stopped on the limit again (a restart: that failed).
        pub attempts: u32,
        /// The agent itself stopped (else only subagents did).
        pub root: bool,
        /// Subagents (`Subagent.id`) that stopped; they resume before the agent.
        pub subagent_ids: Vec<String>,
        /// Accounts of `provider` (their labels) known to have no access to `model` (omp's requests
        /// on them were refused, `ModelAccess.denied`): the ticket counts neither their room nor
        /// their resets (architecture §3.22 "Model access"). Absent when none is known, and from
        /// older daemons.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub no_access: Vec<String>,
        /// The stop was the provider refusing `model` on the account omp used (no access to it,
        /// Anthropic's 404 `not_found_error`), not a limit. Absent otherwise and from older daemons.
        pub refused_model: Option<bool>,
        /// The account (label) TeleFlock moved the session to because its own refuses `model`
        /// (omp's `/session pin`).
        pub moved_to: Option<String>,
        /// The session is pinned by the user (`/session pin`) to this account (label), which refuses
        /// `model`: TeleFlock never moves a pin the user set, so the ticket waits (`offer`).
        pub user_pin: Option<String>,
        /// An account that serves `model` and has room: `agent.useAccount` pins the session to it
        /// and resumes.
        pub offer: Option<AccountOffer>,
    }
}

wire_struct! {
    /// An account a session can be moved to (`AutoResume.offer`).
    pub struct AccountOffer {
        /// `LimitAccount.key`.
        pub key: String,
        pub label: String,
    }
}

wire_struct! {
    /// `agent.useAccount`: pins the agent's session to account `key` (omp's `/session pin`, bridge
    /// 2.7.0) and resumes its ticket.
    pub struct UseAccountParams {
        pub agent_id: String,
        /// `LimitAccount.key` of a signed-in account of the session's provider.
        pub key: String,
    }
}

wire_struct! {
    /// The host's auto-resume setting (`host.autoResume`, `host.autoResumeSet`).
    pub struct AutoResumeConfig {
        /// Resume agents that stopped on a provider usage limit once usage is back (and keep those
        /// limit errors out of what the agents see), and bring back agents whose omp ended without
        /// anyone closing it: herdr stopped or crashed, the host restarted, omp crashed (default
        /// on). Off: both wait for Resume / Continue by hand.
        pub enabled: bool,
        /// Bring agents back after a reboot: the host may install a boot-time service that starts
        /// tf-hostd while agents wait to come back (default on): a systemd timer on Linux, a launchd
        /// agent on macOS and a Task Scheduler task on Windows (see `BootService.kind`). Off: they
        /// come back only once tf-hostd runs again. Absent from older daemons.
        pub bring_back: Option<bool>,
        /// Whether this host can start tf-hostd by itself (what "Bring agents back after a reboot"
        /// installs) and whether it does. Absent from older daemons.
        pub boot_service: Option<BootService>,
        /// Why the settings are off although nobody may have turned them off: the settings file
        /// could not be read, so the host fails closed (set aside, both off) until they are set
        /// again. Absent when there is nothing to say.
        pub notice: Option<String>,
    }
}

wire_struct! {
    /// The boot service of a host (`AutoResumeConfig.bootService`) that starts tf-hostd by itself: a
    /// systemd timer at boot (Linux with systemd: root, or a user with lingering), a launchd agent
    /// (macOS) or a Task Scheduler task (Windows), both after the user logs in.
    pub struct BootService {
        /// A boot service can be installed on this host now.
        pub available: bool,
        /// It is installed and active.
        pub installed: bool,
        /// Why it is not available (no systemd, no lingering, a development home, an unsupported
        /// OS), what is wrong with it, or on macOS and Windows when it runs (after login).
        pub note: Option<String>,
        /// What the host uses: `systemd`, `launchd` or `taskScheduler`. Absent from older daemons
        /// (systemd only), and on hosts that have no mechanism at all.
        pub kind: Option<String>,
    }
}

wire_struct! {
    /// `host.autoResumeSet`: the settings to change (at least one).
    pub struct AutoResumeSetParams {
        pub enabled: Option<bool>,
        pub bring_back: Option<bool>,
    }
}

wire_enum! {
    /// Why an agent's omp process ended without anyone closing it (`AgentEnded.cause`).
    /// * `herdrStopped`, `herdrCrashed`, `herdrNotAnswering`, `herdrRestart`, `herdrUpdate`: its
    ///   herdr server went away, and every pane with it (herdr health, `HostInfo.herdrHealth`).
    /// * `reboot`: the host restarted.
    /// * `ompKilled`: a signal ended omp (SIGHUP when its terminal went away, SIGTERM, …).
    /// * `ompCrashed`: omp ended on a fatal error, or left no exit record (SIGKILL, out of memory).
    /// * `paneClosed`: its herdr pane went away while TeleFlock was not running.
    pub enum EndCause { HerdrStopped, HerdrCrashed, HerdrNotAnswering, HerdrRestart, HerdrUpdate, Reboot, OmpKilled, OmpCrashed, PaneClosed }
}

wire_enum! {
    /// What an ended agent was doing: `idle`, `working` (mid-turn: in a tool call, or on a prompt
    /// the model had not answered yet), `replying` (a reply was streaming).
    pub enum EndedTurn { Idle, Working, Replying }
}

wire_struct! {
    /// `Parked.ended`: the agent's omp process ended without anyone closing it (hosts ≥ 0.7.0,
    /// architecture §3.25). Its card stays in Review with its transcript and comes back by itself
    /// while the host's auto-resume is on (`Agent.autoResume`, kind `restart`, once herdr runs),
    /// else on Continue.
    pub struct AgentEnded {
        /// When it ended (herdr's outage start, omp's exit record, or when hostd last saw it).
        pub at: Millis,
        pub cause: EndCause,
        /// One line: `herdr stopped`, `the host restarted`, `omp was stopped (SIGHUP)`, …
        pub reason: String,
        pub turn: EndedTurn,
        /// The tool call it was in, `<tool>: <short args>` (`bash: sleep 30; echo done >> c.out`).
        pub last_action: Option<String>,
    }
}

wire_enum! {
    /// What a refusal fallback does once the turn it continued has ended.
    /// * `stay`: the agent keeps the fallback model for the rest of its session.
    /// * `back`: it switches back to the refused model and thinking level once that turn ends
    ///   (the main agent; a subagent finishes its run on the fallback model).
    pub enum RefusalAfter { Stay, Back }
}

wire_struct! {
    /// One refusal fallback rule (`host.refusalFallback`): when the provider refuses a turn of an
    /// agent or a subagent on `from` for `category` and omp gave up on it (omp's own retry
    /// fallback chains did not take it over), tf-hostd switches that session to `to` and goes on
    /// with the turn. At most one fallback per turn: a refusal on `to` stops there.
    pub struct RefusalRule {
        /// The refusal category the provider names (`cyber`, …; case-insensitive); absent: every
        /// refusal, safety-filter flags (`sensitive`) included.
        pub category: Option<String>,
        /// The refused model, `provider/id`: a `:thinking` suffix is ignored, a bare id matches
        /// that id on every provider, `provider/*` and a trailing `*` match a family. Absent: any
        /// model.
        pub from: Option<String>,
        /// The model to go on with, `provider/id`.
        pub to: String,
        /// The thinking level on `to`; absent: the refused turn's level is kept.
        pub thinking: Option<ThinkingLevel>,
        pub after: RefusalAfter,
    }
}

wire_struct! {
    /// The host's refusal fallback rules (`host.refusalFallback`, `host.refusalFallbackSet`).
    /// Hosts before 0.9.0 answer `unknown_method`.
    pub struct RefusalFallback {
        /// In order: the first rule that matches a refusal decides. Empty: refusals stop the turn,
        /// as omp leaves them.
        pub rules: Vec<RefusalRule>,
        /// Why there are no rules although some may have been saved: the settings file could not be
        /// read, so the host fails closed (no fallback) until the rules are saved again.
        pub notice: Option<String>,
    }
}

wire_struct! {
    /// `host.refusalFallbackSet`: the complete rule list (at most 32).
    pub struct RefusalFallbackSetParams {
        pub rules: Vec<RefusalRule>,
    }
}

wire_struct! {
    /// `agent.refusalRetry`: "Retry with <model>": the last turn of the agent (or of one of its
    /// subagents) ended on a provider refusal; that session switches to `model` and goes on with
    /// the turn, once (no rule is saved). Needs TeleFlock's bridge 2.3.0 in the agent's omp
    /// (`Capabilities.refusalRetry`); `unsupported` otherwise.
    pub struct RefusalRetryParams {
        pub agent_id: String,
        /// One of the session's subagents (`Subagent.id`) instead of the agent.
        pub subagent_id: Option<String>,
        /// `provider/id`.
        pub model: String,
        /// Absent: the refused turn's level is kept.
        pub thinking: Option<ThinkingLevel>,
    }
}
