//! Automations (architecture §3.11): scheduled omp agents. One [`Automations`] per daemon owns
//! the store (`<home>/automations.json`), the scheduler loop and the boot service (keepalive); the
//! `automation.*` handlers (`ops/automation.rs`) reach it through [`get`].
//!
//! - [`cron`]: 5-field schedules in local time (DST-safe next/latest fire times, descriptions).
//! - [`store`]: definitions, run history (≤ 100), per-automation schedule cursors, the worktrees
//!   automations made.
//! - [`worktrees`]: an automation's own worktree (`dedicated` mode) and what Cleanup names a
//!   worktree's automation by ([`Provenance`]).
//! - [`boot`]: the boot service so the daemon (and thus the scheduler) survives reboots and
//!   crashes: a [`systemd`] timer on Linux, a [`launchd`] agent on macOS, a [`schtasks`] Task
//!   Scheduler task on Windows.

pub mod boot;
pub mod cron;
pub mod launchd;
pub mod schtasks;
pub mod store;
pub mod systemd;
pub mod worktrees;

pub use worktrees::{MadeBy, Provenance};

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use tracing::{info, warn};

use tf_proto::{
    ActivityKind, Agent, AgentSpec, ApiError, Automation, AutomationDraft, AutomationList, AutomationRun, AutomationRunStatus,
    AutomationScheduler, AutomationTrigger, AutomationWorktree, AutomationWorktreeKind, AutomationWorktreeMode, HerdrState, Millis,
    Notification, NotifyKind, SchedulePreview, WorktreeCreateParams,
};

use crate::daemon::Daemon;
use crate::ops::Ctx;
use crate::paths::Paths;
use crate::util::{clip, new_id, now_ms};
use cron::Cron;
use store::{MadeWorktree, StoreData};

/// A scheduled time up to this late still runs as `schedule`; later (the daemon was down, the
/// machine slept) it is a missed run: `catchUp` runs it once, else it is passed over.
pub const LATE_MS: Millis = 2 * 60_000;
/// The scheduler re-reads the wall clock at least this often (sleep/suspend, clock changes).
const MAX_SLEEP: Duration = Duration::from_secs(60);
/// Attempts at a free branch name when a run's branch (or an automation's own) already exists.
const BRANCH_ATTEMPTS: u32 = 5;
/// Attempts at a free agent name when herdr says it is taken (a concurrent launch won it).
const NAME_ATTEMPTS: usize = 4;

static GLOBAL: OnceLock<Arc<Automations>> = OnceLock::new();

/// The daemon's automations service (absent until [`start`] ran).
pub fn get() -> Option<Arc<Automations>> {
    GLOBAL.get().cloned()
}

pub struct Automations {
    paths: Paths,
    relay_port: u16,
    daemon: Weak<Daemon>,
    data: Mutex<StoreData>,
    scheduler: Mutex<AutomationScheduler>,
    /// Wakes the scheduler loop (definitions changed).
    kick: tokio::sync::Notify,
    /// Serializes keepalive reconciliation.
    keepalive: tokio::sync::Mutex<()>,
    /// Automations whose run is launching right now.
    inflight: Mutex<HashSet<String>>,
    /// `(herdr session, agent name)` claimed by launches in flight: runs that fire together
    /// never pick the same name from the same board snapshot.
    names: Arc<Mutex<HashSet<(String, String)>>>,
    /// Automation id → the lock that makes its own worktree one at a time (saves, and runs that
    /// find its folder gone).
    own: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// A claimed agent name; released on drop.
struct NameClaim {
    names: Arc<Mutex<HashSet<(String, String)>>>,
    key: (String, String),
}

impl Drop for NameClaim {
    fn drop(&mut self) {
        self.names.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.key);
    }
}

/// A free agent name for `base`: not on the board, not claimed by another launch, not refused
/// by herdr already (`avoid`).
pub fn pick_name(base: &str, board: &[String], claimed: &HashSet<String>, avoid: &[String]) -> String {
    let taken: Vec<String> = board.iter().chain(claimed.iter()).chain(avoid).cloned().collect();
    crate::ops::agent::derive_handle(base, &taken)
}

/// herdr refused the agent name (`agent_name_taken`).
fn name_taken(e: &ApiError) -> bool {
    e.message.starts_with(tf_herdr::code::AGENT_NAME_TAKEN)
}

/// Loads the store and starts the scheduler and keepalive tasks (once per process).
pub fn start(daemon: &Arc<Daemon>) -> Arc<Automations> {
    let data = StoreData::load(&daemon.paths.automations);
    let a = Arc::new(Automations {
        paths: daemon.paths.clone(),
        relay_port: daemon.relay_port,
        daemon: Arc::downgrade(daemon),
        data: Mutex::new(data),
        scheduler: Mutex::new(AutomationScheduler {
            kind: "daemon".into(),
            persistent: false,
            note: None,
            timezone: cron::tz_name(&cron::local_tz()),
        }),
        kick: tokio::sync::Notify::new(),
        keepalive: tokio::sync::Mutex::new(()),
        inflight: Mutex::new(HashSet::new()),
        names: Arc::new(Mutex::new(HashSet::new())),
        own: Mutex::new(HashMap::new()),
    });
    if GLOBAL.set(a.clone()).is_err() {
        warn!("automations already started");
        return get().expect("set");
    }
    let n = a.data.lock().unwrap().automations.len();
    info!(automations = n, "automations: scheduler starting");
    tokio::spawn(a.clone().scheduler_loop(daemon.shutdown.clone()));
    tokio::spawn({
        let a = a.clone();
        async move { a.sync_keepalive().await }
    });
    tokio::spawn({
        let a = a.clone();
        async move { a.prune_worktrees().await }
    });
    a
}

/// What the scheduler does with one automation now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Nothing due; the next fire time (absent: never).
    Wait(Option<Millis>),
    /// Run now; afterwards times up to `through` count as handled.
    Fire { trigger: AutomationTrigger, through: Millis },
    /// Missed runs without catch-up: mark them handled.
    Pass { through: Millis },
}

/// Decides one automation: `through` is its cursor (latest schedule time already handled).
/// Only the latest missed time counts, so a long outage runs at most once.
pub fn decide(cron: &Cron, through: Millis, now: Millis, catch_up: bool, tz: &jiff::tz::TimeZone) -> Decision {
    match cron.next_after(through, tz) {
        None => Decision::Wait(None),
        Some(next) if next > now => Decision::Wait(Some(next)),
        Some(_) => {
            let latest = cron.latest_between(through, now, tz).unwrap_or(now);
            if now - latest <= LATE_MS {
                Decision::Fire { trigger: AutomationTrigger::Schedule, through: latest }
            } else if catch_up {
                Decision::Fire { trigger: AutomationTrigger::CatchUp, through: latest }
            } else {
                Decision::Pass { through: latest }
            }
        }
    }
}

/// Why a scheduled run must not start: the agent the previous run started is still busy
/// (pile-up guard). `previous`: that agent's id.
pub fn skip_reason(previous: Option<&str>, agent: Option<&Agent>) -> Option<String> {
    let previous = previous?;
    let agent = agent.filter(|a| a.id == previous)?;
    match agent.state {
        HerdrState::Working => Some(format!("{} from the previous run is still working", agent.name)),
        HerdrState::Blocked => Some(format!("{} from the previous run needs you", agent.name)),
        _ => None,
    }
}

/// The pile-up guard: why a run must not start now. A scheduled or catch-up run waits while the
/// agent the automation's last started run launched (`previous`, on the board as `agent`) is still
/// working or needs you; so does every run, Run now included, of an automation whose runs share
/// its own worktree, which also waits while another agent works there (`in_own`: its name).
pub fn guard(trigger: AutomationTrigger, mode: AutomationWorktreeMode, previous: Option<&str>, agent: Option<&Agent>, in_own: Option<&str>) -> Option<String> {
    let shared = mode == AutomationWorktreeMode::Dedicated;
    if trigger == AutomationTrigger::Manual && !shared {
        return None;
    }
    skip_reason(previous, agent).or_else(|| in_own.filter(|_| shared).map(|name| format!("{name} is working in its worktree")))
}

/// `automation.preview`.
pub fn preview(schedule: &str) -> SchedulePreview {
    match Cron::parse(schedule) {
        Err(e) => SchedulePreview { valid: false, error: Some(e), next: vec![], description: None },
        Ok(c) => {
            let next = c.upcoming(now_ms(), 5, &cron::local_tz());
            if next.is_empty() {
                SchedulePreview { valid: false, error: Some("This schedule never runs.".into()), next, description: Some(c.describe()) }
            } else {
                SchedulePreview { valid: true, error: None, next, description: Some(c.describe()) }
            }
        }
    }
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new("invalid_params", msg)
}

fn not_found(id: &str) -> ApiError {
    ApiError::new("not_found", format!("automation {id} does not exist"))
}

impl Automations {
    fn persist(&self, data: &StoreData) {
        if let Err(e) = data.save(&self.paths.automations) {
            warn!(path = %self.paths.automations.display(), "automations: save failed: {e}");
        }
    }

    /// Adds `nextRunAt` / `lastRun` to a stored definition.
    fn decorate(data: &StoreData, a: &Automation, now: Millis, tz: &jiff::tz::TimeZone) -> Automation {
        let mut a = a.clone();
        a.next_run_at = if a.enabled { Cron::parse(&a.schedule).ok().and_then(|c| c.next_after(now, tz)) } else { None };
        a.last_run = data.last_run(&a.id).cloned();
        a
    }

    /// `automation.list` for one herdr session.
    pub fn list(&self, session: &str) -> AutomationList {
        let tz = cron::local_tz();
        let now = now_ms();
        let data = self.data.lock().unwrap();
        let automations: Vec<Automation> =
            data.automations.iter().filter(|a| a.herdr_session == session).map(|a| Self::decorate(&data, a, now, &tz)).collect();
        let ids: HashSet<&str> = automations.iter().map(|a| a.id.as_str()).collect();
        let runs = data.runs.iter().filter(|r| ids.contains(r.automation_id.as_str())).cloned().collect();
        use AutomationWorktreeMode as M;
        AutomationList { automations, runs, scheduler: self.scheduler.lock().unwrap().clone(), worktree_modes: Some(vec![M::PerRun, M::Dedicated, M::InPlace]) }
    }

    /// What Cleanup names this herdr session's worktrees' automations by: its automations, the
    /// worktrees they made (deleted ones' too) and their runs in the history.
    pub fn provenance(&self, session: &str) -> Provenance {
        let (automations, made, runs) = {
            let data = self.data.lock().unwrap();
            let automations: Vec<Automation> = data.automations.iter().filter(|a| a.herdr_session == session).cloned().collect();
            let ids: HashSet<&str> = automations.iter().map(|a| a.id.as_str()).collect();
            let runs: Vec<AutomationRun> = data.runs.iter().filter(|r| ids.contains(r.automation_id.as_str())).cloned().collect();
            let made = data.worktrees.iter().filter(|w| w.herdr_session == session).cloned().collect();
            (automations, made, runs)
        };
        Provenance::new(automations, made, runs)
    }

    /// The lock that makes an automation's own worktree one at a time.
    fn own_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.own.lock().unwrap().entry(id.to_string()).or_default().clone()
    }

    /// `automation.save`: creates (no id) or replaces an automation of the client's herdr session.
    /// In `dedicated` mode a save that leaves it on with no own worktree recorded for its mode,
    /// folder and repository makes one first ([`worktrees::makes_at_save`], [`worktrees::ensure`])
    /// and closes the workspace herdr opened for it (runs open their own); when it can't be made,
    /// nothing is saved. Other saves (pausing, resuming, edits) leave it to the next run.
    pub async fn save(&self, ctx: &Ctx, draft: AutomationDraft) -> Result<Automation, ApiError> {
        let session = ctx.herdr_session.as_str();
        let d = store::validate(draft).map_err(invalid)?;
        let (id, mode) = {
            let data = self.data.lock().unwrap();
            let current = match &d.id {
                Some(id) => Some(data.automations.iter().find(|a| &a.id == id && a.herdr_session == session).ok_or_else(|| not_found(id))?),
                None => None,
            };
            (d.id.clone().unwrap_or_else(|| new_id("au")), store::mode_of(&d, current))
        };
        let lock = self.own_lock(&id);
        let _one = lock.lock().await;
        let own = if mode == AutomationWorktreeMode::Dedicated {
            // As saved now: a run may have made it again meanwhile.
            let current = self.data.lock().unwrap().get(&id).cloned();
            let repo = if d.enabled { crate::ops::git::repo_top(std::path::Path::new(&d.cwd)).await.ok().flatten().map(|t| t.root) } else { None };
            if worktrees::makes_at_save(&d, current.as_ref(), repo.as_deref()) {
                let owner = worktrees::Owner { name: &d.name, cwd: &d.cwd };
                let made = worktrees::make_at_save(&worktrees::Herdr(ctx), &owner, current.as_ref().and_then(|a| a.dedicated.as_ref())).await;
                Some(made.map_err(|mut e| {
                    e.message = format!("Couldn't make the automation's own worktree: {}", e.message);
                    e
                })?)
            } else {
                None
            }
        } else {
            None
        };
        let now = now_ms();
        let mut data = self.data.lock().unwrap();
        if let Some(o) = own.as_ref().filter(|o| o.opened.is_some()) {
            info!(id = %id, path = %o.facts.path, branch = %o.facts.branch, "automation: made its own worktree");
            data.made(own_entry(&id, &d.name, session, &o.facts, None));
        }
        let dedicated = own.map(|o| o.facts);
        let worktree = mode != AutomationWorktreeMode::InPlace;
        if let Some(given) = &d.id {
            let Some(cur) = data.automations.iter_mut().find(|a| &a.id == given && a.herdr_session == session) else {
                // Deleted meanwhile: the worktree it made stays in the ledger.
                self.persist(&data);
                return Err(not_found(given));
            };
            cur.name = d.name;
            cur.enabled = d.enabled;
            cur.schedule = d.schedule;
            cur.cwd = d.cwd;
            cur.worktree = worktree;
            cur.worktree_mode = Some(mode);
            if dedicated.is_some() {
                cur.dedicated = dedicated;
            }
            cur.prompt = d.prompt;
            cur.model = d.model;
            cur.thinking = d.thinking;
            cur.plan = d.plan;
            cur.role_models = d.role_models;
            cur.fallback_chains = d.fallback_chains;
            cur.catch_up = d.catch_up;
            cur.auto_answer = d.auto_answer;
            cur.updated_at = now;
        } else {
            data.automations.push(Automation {
                id: id.clone(),
                name: d.name,
                enabled: d.enabled,
                schedule: d.schedule,
                cwd: d.cwd,
                worktree,
                worktree_mode: Some(mode),
                dedicated,
                prompt: d.prompt,
                model: d.model,
                thinking: d.thinking,
                plan: d.plan,
                role_models: d.role_models,
                fallback_chains: d.fallback_chains,
                catch_up: d.catch_up,
                auto_answer: d.auto_answer,
                herdr_session: session.to_string(),
                created_at: now,
                updated_at: now,
                next_run_at: None,
                last_run: None,
            });
        }
        // Times before an edit never fire (nor count as missed).
        data.scheduled_through.insert(id.clone(), now);
        self.persist(&data);
        let a = data.get(&id).expect("just saved");
        info!(id = %a.id, name = %a.name, schedule = %a.schedule, enabled = a.enabled, mode = ?mode, "automation saved");
        let out = Self::decorate(&data, a, now, &cron::local_tz());
        drop(data);
        self.kick.notify_one();
        Ok(out)
    }

    /// Records a worktree an automation made now.
    fn remember(&self, w: MadeWorktree) {
        let mut data = self.data.lock().unwrap();
        data.made(w);
        self.persist(&data);
    }

    /// Drops the ledger entries of worktrees that are gone ([`worktrees::gone`]; a folder made again
    /// at the same path meanwhile keeps its entry).
    pub async fn prune_worktrees(&self) {
        let made = self.data.lock().unwrap().worktrees.clone();
        let gone = worktrees::gone(&made).await;
        if gone.is_empty() {
            return;
        }
        let mut data = self.data.lock().unwrap();
        let before = data.worktrees.len();
        data.worktrees.retain(|w| !gone.contains(&w.path) || std::path::Path::new(&w.path).exists());
        if data.worktrees.len() != before {
            self.persist(&data);
            info!(forgot = before - data.worktrees.len(), "automations: worktrees that are gone left the ledger");
        }
    }

    /// `automation.delete`. The worktrees it made stay, its own included (Cleanup names them by it).
    pub fn delete(&self, session: &str, id: &str) -> Result<(), ApiError> {
        let mut data = self.data.lock().unwrap();
        if !data.get(id).is_some_and(|a| a.herdr_session == session) {
            return Err(not_found(id));
        }
        data.remove(id);
        self.persist(&data);
        drop(data);
        info!(id, "automation deleted");
        self.kick.notify_one();
        Ok(())
    }

    /// `automation.run`: runs an automation of the client's session now.
    pub async fn run_now(&self, ctx: &Ctx, id: &str) -> Result<AutomationRun, ApiError> {
        let def = {
            let data = self.data.lock().unwrap();
            data.get(id).filter(|a| a.herdr_session == ctx.herdr_session).cloned().ok_or_else(|| not_found(id))?
        };
        Ok(self.execute(ctx, &def, AutomationTrigger::Manual).await)
    }

    async fn scheduler_loop(self: Arc<Self>, shutdown: tokio_util::sync::CancellationToken) {
        loop {
            let tz = cron::local_tz();
            let now = now_ms();
            let mut due: Vec<(Automation, AutomationTrigger)> = Vec::new();
            let mut wake: Option<Millis> = None;
            {
                let mut data = self.data.lock().unwrap();
                let mut changed = false;
                for a in data.automations.clone() {
                    if !a.enabled {
                        continue;
                    }
                    let Ok(c) = Cron::parse(&a.schedule) else { continue };
                    let through = *data.scheduled_through.entry(a.id.clone()).or_insert(a.updated_at);
                    match decide(&c, through, now, a.catch_up, &tz) {
                        Decision::Wait(next) => wake = wake.into_iter().chain(next).min(),
                        Decision::Fire { trigger, through } => {
                            data.scheduled_through.insert(a.id.clone(), through);
                            changed = true;
                            due.push((a, trigger));
                        }
                        Decision::Pass { through } => {
                            info!(id = %a.id, name = %a.name, "automation: missed run passed over (catch-up off)");
                            data.scheduled_through.insert(a.id.clone(), through);
                            changed = true;
                        }
                    }
                }
                if changed {
                    self.persist(&data);
                }
            }
            if !due.is_empty() {
                // Some fired: re-plan right away for their next times.
                for (a, trigger) in due {
                    tokio::spawn(self.clone().fire(a, trigger));
                }
                continue;
            }
            let sleep = wake.map(|w| Duration::from_millis((w - now).max(0) as u64)).unwrap_or(MAX_SLEEP).min(MAX_SLEEP);
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = self.kick.notified() => {}
                _ = tokio::time::sleep(sleep) => {}
            }
        }
    }

    /// Installs or removes the boot service (a systemd timer, a launchd agent or a Task Scheduler
    /// task, [`boot`]) to match the enabled set (and the agent ledger: agents to bring back after a
    /// reboot, `crate::restart`, only while the host setting "Bring agents back after a reboot" is
    /// on; automations need it whatever it says) and refreshes the reported scheduler status.
    /// Serialized; `save`/`delete` callers await it so the next `automation.list` reports the new
    /// state. Only the real home (`~/.teleflock`) installs one by default: a lab or dev home would
    /// leave boot-time items behind that outlive it, so it needs `TF_HOSTD_KEEPALIVE=1` ([`boot::allowed`]).
    pub async fn sync_keepalive(&self) {
        let _one = self.keepalive.lock().await;
        let wanted = self.data.lock().unwrap().any_enabled() || crate::restart::wants_keepalive(&self.paths.home);
        let want = wanted && boot::allowed(&self.paths);
        let status = boot::reconcile(&self.paths, self.relay_port, want).await;
        *self.scheduler.lock().unwrap() = status;
    }

    /// What "Bring agents back after a reboot" can do on this host, from the scheduler's own
    /// status (the last reconcile of the boot service) and the host's own mechanism.
    pub fn boot_service(&self) -> tf_proto::BootService {
        let status = self.scheduler.lock().unwrap().clone();
        boot::service(&self.paths, &status)
    }

    /// A scheduled (or catch-up) run in the automation's own herdr session.
    async fn fire(self: Arc<Self>, def: Automation, trigger: AutomationTrigger) {
        let Some(daemon) = self.daemon.upgrade() else { return };
        info!(id = %def.id, name = %def.name, ?trigger, "automation: firing");
        match daemon.ctx_for(&def.herdr_session).await {
            Ok(ctx) => {
                self.execute(&ctx, &def, trigger).await;
            }
            Err(e) => {
                let run = self.new_run(&def, trigger, AutomationRunStatus::Failed);
                self.record(None, &def, AutomationRun { error: Some(format!("herdr session {}: {}", def.herdr_session, e.message)), ..run });
            }
        }
    }

    fn new_run(&self, def: &Automation, trigger: AutomationTrigger, status: AutomationRunStatus) -> AutomationRun {
        AutomationRun {
            id: new_id("ar"),
            automation_id: def.id.clone(),
            at: now_ms(),
            trigger,
            status,
            agent_id: None,
            workspace_id: None,
            branch: None,
            path: None,
            worktree_mode: Some(store::mode(def)),
            error: None,
        }
    }

    /// Runs one automation in `ctx`, records the run and tells the session's clients. The pile-up
    /// guard ([`guard`]) may skip it: for an automation whose runs share its own worktree it looks
    /// at that worktree as saved now.
    async fn execute(&self, ctx: &Ctx, def: &Automation, trigger: AutomationTrigger) -> AutomationRun {
        let mode = store::mode(def);
        let (previous, own) = {
            let data = self.data.lock().unwrap();
            let own = data.get(&def.id).and_then(|a| a.dedicated.clone()).filter(|_| mode == AutomationWorktreeMode::Dedicated);
            (data.last_started(&def.id).map(|s| s.agent_id.clone()), own)
        };
        let agent = previous.as_deref().and_then(|id| ctx.state.agent(id));
        let in_own = own.and_then(|o| {
            let board = ctx.state.snapshot();
            crate::ops::cleanup::remove::busy_agent(&board.workspaces, &board.agents, std::path::Path::new(&o.path))
        });
        if let Some(why) = guard(trigger, mode, previous.as_deref(), agent.as_ref(), in_own.as_deref()) {
            let run = AutomationRun { error: Some(why), agent_id: agent.map(|a| a.id), ..self.new_run(def, trigger, AutomationRunStatus::Skipped) };
            return self.record(Some(ctx), def, run);
        }
        if !self.inflight.lock().unwrap().insert(def.id.clone()) {
            let run = AutomationRun { error: Some("the previous run is still starting".into()), ..self.new_run(def, trigger, AutomationRunStatus::Skipped) };
            return self.record(Some(ctx), def, run);
        }
        let run = self.launch(ctx, def, trigger).await;
        self.inflight.lock().unwrap().remove(&def.id);
        // Worktrees come and go with runs and Cleanup: the ledger forgets the gone ones meanwhile.
        if run.branch.is_some()
            && let Some(a) = get()
        {
            tokio::spawn(async move { a.prune_worktrees().await });
        }
        self.record(Some(ctx), def, run)
    }

    /// Claims a free agent name for `base` in the context's herdr session.
    fn claim_name(&self, ctx: &Ctx, base: &str, avoid: &[String]) -> NameClaim {
        let board: Vec<String> = ctx.state.snapshot().agents.into_iter().map(|a| a.name).collect();
        let mut names = self.names.lock().unwrap_or_else(|p| p.into_inner());
        let claimed: HashSet<String> = names.iter().filter(|(s, _)| *s == ctx.herdr_session).map(|(_, n)| n.clone()).collect();
        let key = (ctx.herdr_session.clone(), pick_name(base, &board, &claimed, avoid));
        names.insert(key.clone());
        NameClaim { names: self.names.clone(), key }
    }

    /// Starts the run's agent in `pane_id` (the root pane of the worktree or workspace the run just
    /// created) under a free `base`-derived name, retrying with the next one when herdr says a
    /// concurrent launch took it.
    async fn start_named(&self, ctx: &Ctx, pane_id: &str, spec: &AgentSpec, base: &str) -> Result<tf_proto::Started, ApiError> {
        let mut avoid = Vec::new();
        loop {
            let claim = self.claim_name(ctx, base, &avoid);
            let spec = AgentSpec { name: Some(claim.key.1.clone()), ..spec.clone() };
            let pane = crate::ops::agent::LaunchPane::New(pane_id.to_string());
            match crate::ops::agent::start_agent(ctx, pane, &spec, None).await {
                Err(e) if name_taken(&e) && avoid.len() + 1 < NAME_ATTEMPTS => avoid.push(claim.key.1.clone()),
                other => return other,
            }
        }
    }

    /// The run recipe, by `worktreeMode`: a fresh worktree (`automation/<slug>-<yyyymmdd-hhmm>` from
    /// the default base) with the agent in it; the automation's own worktree ([`Self::run_in_own`]);
    /// or the agent in a new workspace at `cwd`. A fresh worktree whose agent fails to start is kept
    /// (the run names it); an empty workspace is closed again. Every worktree a run makes goes into
    /// the ledger at once.
    async fn launch(&self, ctx: &Ctx, def: &Automation, trigger: AutomationTrigger) -> AutomationRun {
        let mut run = self.new_run(def, trigger, AutomationRunStatus::Started);
        let slug = store::slug(&def.name);
        let name_base = format!("auto-{slug}");
        let spec = AgentSpec {
            name: None,
            kind: "omp".into(),
            model: def.model.clone(),
            thinking: def.thinking,
            plan: def.plan,
            prompt: Some(def.prompt.clone()).filter(|p| !p.trim().is_empty()),
            command: None,
            images: vec![],
            role_models: def.role_models.clone(),
            fallback_chains: def.fallback_chains.clone(),
            auto_answer: def.auto_answer.clone(),
        };
        let result = match store::mode(def) {
            AutomationWorktreeMode::PerRun => {
                let base = format!("automation/{slug}-{}", cron::stamp(run.at, &cron::local_tz()));
                let mut attempt = 1;
                let checkout = loop {
                    let branch = if attempt == 1 { base.clone() } else { format!("{base}-{attempt}") };
                    let params = WorktreeCreateParams {
                        cwd: def.cwd.clone(),
                        branch,
                        base: None,
                        path: None,
                        label: Some(def.name.clone()),
                        existing: false,
                        trust: false,
                        agent: None,
                    };
                    match crate::ops::worktree::checkout(ctx, &params).await {
                        Err(e) if e.code == "branch_exists" && attempt < BRANCH_ATTEMPTS => attempt += 1,
                        other => break other,
                    }
                };
                match checkout {
                    Err(e) => Err(e),
                    Ok((w, root_pane)) => {
                        run.branch = Some(w.branch.clone());
                        run.path = Some(w.path.clone());
                        run.workspace_id = Some(w.workspace_id.clone());
                        self.remember(MadeWorktree {
                            path: w.path.clone(),
                            repo_root: worktrees::repo_root(&w.path, &def.cwd).await,
                            branch: w.branch.clone(),
                            automation_id: def.id.clone(),
                            automation_name: def.name.clone(),
                            herdr_session: def.herdr_session.clone(),
                            run_id: Some(run.id.clone()),
                            kind: AutomationWorktreeKind::Run,
                            created_at: now_ms(),
                        });
                        self.start_named(ctx, &root_pane, &spec, &name_base).await.map_err(|mut e| {
                            e.message = format!("{} — the worktree {} (branch {}) was kept: start an agent there or remove it", e.message, w.path, w.branch);
                            e
                        })
                    }
                }
            }
            AutomationWorktreeMode::Dedicated => self.run_in_own(ctx, def, &mut run, &spec, &name_base).await,
            AutomationWorktreeMode::InPlace => {
                run.path = Some(def.cwd.clone());
                match crate::ops::agent::open_workspace(ctx, &def.cwd, Some(def.name.clone())).await {
                    Err(e) => Err(e),
                    Ok((pane_id, workspace_id, _)) => {
                        run.workspace_id = Some(workspace_id.clone());
                        let started = self.start_named(ctx, &pane_id, &spec, &name_base).await;
                        if started.is_err() && close_if_idle(ctx, &workspace_id).await {
                            run.workspace_id = None;
                        }
                        started
                    }
                }
            }
        };
        match result {
            Ok(s) => {
                run.agent_id = s.agent_id;
                if !s.workspace_id.is_empty() {
                    run.workspace_id = Some(s.workspace_id);
                }
            }
            Err(e) => {
                run.status = AutomationRunStatus::Failed;
                run.error = Some(match e.hint {
                    Some(h) => format!("{} ({h})", e.message),
                    None => e.message,
                });
            }
        }
        run
    }

    /// A run in the automation's own worktree: made again first when its folder is gone (one at a
    /// time per automation, saves included; the new path is saved on the definition and in the
    /// ledger), then opened as an in-place run opens its folder ([`open_own`]) and the agent
    /// started there. A workspace opened for this run alone is closed again when the agent does not
    /// start; the worktree stays.
    async fn run_in_own(&self, ctx: &Ctx, def: &Automation, run: &mut AutomationRun, spec: &AgentSpec, name_base: &str) -> Result<tf_proto::Started, ApiError> {
        let own = {
            let lock = self.own_lock(&def.id);
            let _one = lock.lock().await;
            // As saved now: a save may have made it meanwhile.
            let current = self.data.lock().unwrap().get(&def.id).and_then(|a| a.dedicated.clone()).or_else(|| def.dedicated.clone());
            let own = worktrees::ensure(&worktrees::Herdr(ctx), &worktrees::Owner { name: &def.name, cwd: &def.cwd }, current.as_ref()).await?;
            if own.opened.is_some() {
                info!(id = %def.id, path = %own.facts.path, branch = %own.facts.branch, again = own.again, "automation: made its own worktree");
                let mut data = self.data.lock().unwrap();
                if let Some(a) = data.automations.iter_mut().find(|a| a.id == def.id) {
                    a.dedicated = Some(own.facts.clone());
                }
                data.made(own_entry(&def.id, &def.name, &def.herdr_session, &own.facts, Some(&run.id)));
                self.persist(&data);
            }
            own
        };
        run.branch = Some(own.facts.branch.clone());
        run.path = Some(own.facts.path.clone());
        let (pane, workspace, opened) = match own.opened {
            // A workspace herdr opened for it now: its root pane is an idle shell. One that showed the
            // folder already (a run's, whose folder was deleted by hand) is handed back with a pane that
            // may run that run's agent: the run gets a new tab there instead.
            Some(o) if o.created => (o.pane, o.workspace, true),
            _ => open_own(ctx, &own.facts, &def.name).await?,
        };
        run.workspace_id = Some(workspace.clone());
        let started = self.start_named(ctx, &pane, spec, name_base).await;
        if started.is_err() && opened && close_if_idle(ctx, &workspace).await {
            run.workspace_id = None;
        }
        started
    }

    /// Stores the run, logs it to the activity feed and notifies the session's clients. A skip
    /// folded into the previous one (same reason, see [`StoreData::push_run`]) is not logged again.
    fn record(&self, ctx: Option<&Ctx>, def: &Automation, run: AutomationRun) -> AutomationRun {
        let fresh_id = run.id.clone();
        let run = {
            let mut data = self.data.lock().unwrap();
            let stored = data.push_run(run);
            self.persist(&data);
            stored
        };
        let repeat = run.id != fresh_id;
        info!(id = %def.id, name = %def.name, status = ?run.status, agent = ?run.agent_id, error = ?run.error, "automation run");
        let Some(ctx) = ctx else { return run };
        let agent_id = run.agent_id.clone().unwrap_or_default();
        let agent_name = ctx.state.agent(&agent_id).map(|a| a.name).or_else(|| run.agent_id.clone()).unwrap_or_default();
        let (title, body) = match run.status {
            AutomationRunStatus::Started => {
                let where_ = match (run.worktree_mode, run.branch.as_deref()) {
                    (Some(AutomationWorktreeMode::Dedicated), Some(b)) => format!("its own worktree {b}"),
                    (_, b) => b.or(run.path.as_deref()).unwrap_or_default().to_string(),
                };
                (format!("Automation {} started {agent_name}", def.name), format!("{where_} · {}", clip(&def.prompt, 120)))
            }
            AutomationRunStatus::Failed => (format!("Automation {} failed", def.name), run.error.clone().unwrap_or_default()),
            AutomationRunStatus::Skipped => (format!("Automation {} skipped", def.name), run.error.clone().unwrap_or_default()),
        };
        if !agent_id.is_empty() && !repeat {
            let kind = match run.status {
                AutomationRunStatus::Started => ActivityKind::Started,
                _ => ActivityKind::Error,
            };
            ctx.state.record_activity(&agent_id, kind, title.clone(), Some(body.clone()));
        }
        // Skips are routine (the pile-up guard); only starts and failures notify.
        if run.status != AutomationRunStatus::Skipped {
            ctx.state.broadcast_notification(Notification {
                id: new_id("n"),
                at: run.at,
                kind: NotifyKind::Info,
                agent_id,
                title,
                body,
                request_id: None,
                actions: vec![],
            });
        }
        run
    }
}

/// The ledger entry of an automation's own worktree made now (`run`: by a run that found its
/// folder gone).
fn own_entry(id: &str, name: &str, session: &str, facts: &AutomationWorktree, run: Option<&str>) -> MadeWorktree {
    MadeWorktree {
        path: facts.path.clone(),
        repo_root: facts.repo_root.clone(),
        branch: facts.branch.clone(),
        automation_id: id.to_string(),
        automation_name: name.to_string(),
        herdr_session: session.to_string(),
        run_id: run.map(str::to_string),
        kind: AutomationWorktreeKind::Dedicated,
        created_at: facts.created_at,
    }
}

/// Opens an automation's own worktree for a run, as an in-place run opens its folder: through
/// herdr's `worktree.open` (grouped under its repository), in a new tab when a workspace shows it
/// already; else a new workspace at its folder. `(pane, workspace, opened)`: `opened` when that
/// workspace is new.
async fn open_own(ctx: &Ctx, own: &AutomationWorktree, label: &str) -> Result<(String, String, bool), ApiError> {
    let open = tf_herdr::WorktreeOpen {
        scope: tf_herdr::WorktreeScope::Cwd(own.repo_root.clone()),
        target: tf_herdr::WorktreeTarget::Path(own.path.clone()),
        label: Some(label.to_string()),
        focus: false,
        trust_repository: false,
    };
    match ctx.herdr.worktree_open(&open).await {
        Ok(o) => {
            ctx.state.refresh();
            if let Some(p) = o.root_pane.filter(|_| !o.already_open) {
                return Ok((p.pane_id, o.workspace.workspace_id, true));
            }
            let tab = tf_herdr::TabCreate { workspace_id: Some(o.workspace.workspace_id.clone()), cwd: Some(own.path.clone()), focus: false, ..Default::default() };
            let t = ctx.herdr.tab_create(&tab).await.map_err(crate::ops::workspace::map_herdr)?;
            return Ok((t.root_pane.pane_id, o.workspace.workspace_id, false));
        }
        Err(e) => warn!(path = %own.path, "automation: opening its own worktree through herdr failed ({e}); a plain workspace instead"),
    }
    let (pane, workspace, _) = crate::ops::agent::open_workspace(ctx, &own.path, Some(label.to_string())).await?;
    Ok((pane, workspace, true))
}

/// Closes a workspace an automation opened (callers pass only one this call opened) while it holds
/// nothing but an idle shell: one tab, one pane, no agent in it. A run's whose agent did not start,
/// or the one herdr opened for an automation's own worktree made at save; never one an agent came
/// up in after all. True when closed.
async fn close_if_idle(ctx: &Ctx, workspace_id: &str) -> bool {
    let lone = ctx.herdr.workspace_get(workspace_id).await.is_ok_and(|w| w.pane_count <= 1 && w.tab_count <= 1);
    if !lone || !ctx.herdr.pane_list(Some(workspace_id)).await.is_ok_and(|panes| panes.iter().all(|p| p.agent.is_none())) {
        return false;
    }
    match ctx.herdr.workspace_close(workspace_id, false).await {
        Ok(()) => {
            ctx.state.refresh();
            true
        }
        Err(e) => {
            warn!(workspace = workspace_id, "automation: closing the empty workspace failed: {e}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::tz::TimeZone;

    const H: Millis = 3_600_000;
    const T0: Millis = 1_767_225_600_000; // 2026-01-01T00:00:00Z

    #[test]
    fn decide_waits_fires_and_catches_up() {
        let tz = TimeZone::UTC;
        let hourly = Cron::parse("0 * * * *").unwrap();
        // Before the next time: wait for it.
        assert_eq!(decide(&hourly, T0, T0 + H / 2, true, &tz), Decision::Wait(Some(T0 + H)));
        // On time (slightly late): a normal run.
        assert_eq!(
            decide(&hourly, T0, T0 + H + 30_000, false, &tz),
            Decision::Fire { trigger: AutomationTrigger::Schedule, through: T0 + H }
        );
        // Down for 5 h 30 m: only the latest missed time, once, as catch-up…
        assert_eq!(
            decide(&hourly, T0, T0 + 5 * H + H / 2, true, &tz),
            Decision::Fire { trigger: AutomationTrigger::CatchUp, through: T0 + 5 * H }
        );
        // …or passed over without catch-up.
        assert_eq!(decide(&hourly, T0, T0 + 5 * H + H / 2, false, &tz), Decision::Pass { through: T0 + 5 * H });
        // Down for hours but a time just passed: that one is a regular run.
        assert_eq!(
            decide(&hourly, T0, T0 + 5 * H + 60_000, false, &tz),
            Decision::Fire { trigger: AutomationTrigger::Schedule, through: T0 + 5 * H }
        );
        // After firing, the cursor makes the next decision wait.
        assert_eq!(decide(&hourly, T0 + 5 * H, T0 + 5 * H + 61_000, true, &tz), Decision::Wait(Some(T0 + 6 * H)));
        // Never fires.
        assert_eq!(decide(&Cron::parse("0 0 30 2 *").unwrap(), T0, T0, true, &tz), Decision::Wait(None));
    }

    fn agent(id: &str, state: HerdrState) -> Agent {
        let info = tf_herdr::AgentInfo { pane_id: "w1:p1".into(), terminal_id: "t".into(), ..Default::default() };
        let mut a = crate::state::build::build_agent(&crate::state::build::AgentInputs {
            herdr: &info,
            omp: None,
            link: crate::omp::LinkStatus::new(tf_proto::model::LinkState::NotShared, None, None, None),
            link_since: None,
            omp_session_id: None,
            omp_pid: None,
            bridge: None,
            archived: false,
            turns: 0,
            first_seen: None,
            state_since: 0,
            needs_since: 0,
            pane_activity: None,
            repo: None,
            turn_started_at: None,
            last_turn_ended_at: None,
            blocked_grace: false,
            browser_lent: None,
            cfg_wait: None,
        });
        a.id = id.into();
        a.name = "auto-nightly".into();
        a.state = state;
        a
    }

    #[test]
    fn skips_while_previous_agent_busy() {
        let prev = Some("ag1");
        assert_eq!(skip_reason(None, None), None);
        assert_eq!(skip_reason(prev, None), None, "agent gone: run");
        assert!(skip_reason(prev, Some(&agent("ag1", HerdrState::Working))).unwrap().contains("still working"));
        assert!(skip_reason(prev, Some(&agent("ag1", HerdrState::Blocked))).unwrap().contains("needs you"));
        assert_eq!(skip_reason(prev, Some(&agent("ag1", HerdrState::Idle))), None);
        assert_eq!(skip_reason(prev, Some(&agent("ag1", HerdrState::Done))), None);
        // Another agent (pane reused): not ours.
        assert_eq!(skip_reason(prev, Some(&agent("ag2", HerdrState::Working))), None);
    }

    /// Two runs never work in one automation's own worktree at once: Run now waits for the previous
    /// run's agent there too (it doesn't for a fresh worktree per run, nor in place), and every run
    /// waits while another agent works in that worktree.
    #[test]
    fn runs_sharing_its_own_worktree_never_pile_up() {
        use AutomationTrigger as T;
        use AutomationWorktreeMode as M;
        let (prev, working, idle) = (Some("ag1"), agent("ag1", HerdrState::Working), agent("ag1", HerdrState::Idle));
        for trigger in [T::Schedule, T::CatchUp, T::Manual] {
            let why = guard(trigger, M::Dedicated, prev, Some(&working), None);
            assert!(why.is_some_and(|w| w.contains("still working")), "{trigger:?}");
        }
        assert_eq!(guard(T::Manual, M::PerRun, prev, Some(&working), None), None, "a fresh worktree: Run now starts anyway");
        assert_eq!(guard(T::Manual, M::InPlace, prev, Some(&working), None), None);
        assert!(guard(T::Schedule, M::PerRun, prev, Some(&working), None).is_some(), "scheduled runs wait in every mode");
        assert_eq!(guard(T::Manual, M::Dedicated, prev, Some(&idle), None), None, "the previous agent is done: run");
        assert_eq!(guard(T::Manual, M::Dedicated, prev, Some(&idle), Some("fixer")).as_deref(), Some("fixer is working in its worktree"));
        assert_eq!(guard(T::Schedule, M::PerRun, prev, Some(&idle), Some("fixer")), None, "another agent elsewhere is no reason");
    }

    #[test]
    fn concurrent_launches_pick_distinct_names() {
        // "Nightly dependency audit – api" / "– web": the 24-char slugs are the same.
        let (a, b) = (store::slug("Nightly dependency audit – api"), store::slug("Nightly dependency audit – web"));
        assert_eq!(a, b);
        let base = format!("auto-{a}");
        let board = vec!["lab".to_string()];
        let mut claimed = HashSet::new();
        let first = pick_name(&base, &board, &claimed, &[]);
        claimed.insert(first.clone());
        let second = pick_name(&base, &board, &claimed, &[]);
        assert_ne!(first, second, "a name claimed by a launch in flight is not handed out again");
        assert!(crate::ops::agent::valid_handle(&first) && crate::ops::agent::valid_handle(&second));
        // herdr refused a name (another daemon / client won it): the retry skips it.
        claimed.insert(second.clone());
        let third = pick_name(&base, &board, &claimed, &[format!("{first}-3")]);
        assert_eq!(third, format!("{first}-4"));
        assert!(name_taken(&ApiError::new("herdr_error", "agent_name_taken: agent name `auto-x` is already used")));
        assert!(!name_taken(&ApiError::new("herdr_error", "pane_not_found: gone")));
    }

    #[test]
    fn name_claims_release_on_drop() {
        let names = Arc::new(Mutex::new(HashSet::new()));
        let key = ("s".to_string(), "auto-x".to_string());
        names.lock().unwrap().insert(key.clone());
        drop(NameClaim { names: names.clone(), key });
        assert!(names.lock().unwrap().is_empty());
    }

    #[test]
    fn previews() {
        let p = preview("*/5 * * * *");
        assert!(p.valid);
        assert_eq!(p.next.len(), 5);
        assert!(p.next.windows(2).all(|w| w[1] - w[0] == 5 * 60_000));
        assert_eq!(p.description.as_deref(), Some("Every 5 minutes"));
        let bad = preview("every day");
        assert!(!bad.valid && bad.error.is_some() && bad.next.is_empty());
        let never = preview("0 0 31 4 *");
        assert!(!never.valid && never.error.as_deref() == Some("This schedule never runs."));
    }
}
