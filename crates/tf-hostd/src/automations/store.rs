//! `<home>/automations.json`: automation definitions, run history, per-automation schedule
//! cursors, the worktrees automations made and the hourly cap of event runs. Owner-only (0600),
//! written atomically after every change. The GitHub watch keeps its own file (`super::watch`).

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use tracing::warn;

use tf_proto::{Automation, AutomationDraft, AutomationRun, AutomationTrigger, AutomationTriggerSpec, AutomationWorktreeKind, AutomationWorktreeMode, Forge, Millis};

use super::cron::Cron;
use super::github::{self, Kinds};
use super::gitlab;

/// Runs kept per host (every herdr session together), newest first; beyond it each automation's
/// newest run stays too.
pub const RUN_CAP: usize = 100;
/// Event runs (GitHub and GitLab events, `tf-hostd fire`) one automation starts per rolling hour;
/// more are recorded as skipped.
pub const EVENT_CAP: usize = 20;
const HOUR: Millis = 3_600_000;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreData {
    #[serde(default)]
    pub automations: Vec<Automation>,
    /// Newest first: ≤ [`RUN_CAP`], and each automation's newest run ([`StoreData::push_run`]).
    #[serde(default)]
    pub runs: Vec<AutomationRun>,
    /// Automation id → the latest schedule time already handled (fired, skipped or deliberately
    /// passed over). Scheduled times after it are due; saving an automation moves it to now so
    /// edits never fire past times.
    #[serde(default)]
    pub scheduled_through: BTreeMap<String, Millis>,
    /// Automation id → the agent its latest run started (the pile-up guard's subject), kept
    /// apart from `runs` so it never ages out of the capped history.
    #[serde(default)]
    pub last_started: BTreeMap<String, StartedAgent>,
    /// Automation id → its current run of identical skips (collapsed into one history entry).
    #[serde(default)]
    pub skip_streaks: BTreeMap<String, SkipStreak>,
    /// Every worktree an automation made (one run's, or its own), newest first: what Cleanup
    /// names a worktree's automation by. Kept apart from `runs`, so it never ages out with the
    /// capped history, and kept when the automation is deleted; an entry goes once its folder is
    /// gone and git no longer lists it (`super::worktrees::gone`).
    #[serde(default)]
    pub worktrees: Vec<MadeWorktree>,
    /// What the GitHub watch remembered here before it had its own file (`github-watch.json`):
    /// read once, moved there, never written again.
    #[serde(default, skip_serializing)]
    pub github: BTreeMap<String, serde_json::Value>,
    /// Automation id → when its event runs of the last hour were let through ([`EVENT_CAP`]); here,
    /// not in memory, so a restart does not reset the cap.
    #[serde(default)]
    pub event_runs: BTreeMap<String, Vec<Millis>>,
    /// Automation id → its one-time run that is due but not under way yet: tried at every
    /// scheduler wake until it gets past the pile-up guard (its own worktree busy skips it) or
    /// fails to launch, and only then may the automation turn itself off. A save drops it with the
    /// cursor; a later one-time time due meanwhile takes its place.
    #[serde(default)]
    pub owed: BTreeMap<String, OwedRun>,
}

/// A one-time run owed (`StoreData.owed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwedRun {
    /// Its one-time time.
    pub at: Millis,
    /// `once`, or `catchUp` when the host was down at that time.
    pub trigger: AutomationTrigger,
}

/// A worktree an automation made (`StoreData.worktrees`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MadeWorktree {
    pub path: String,
    /// Main worktree of its repository.
    pub repo_root: String,
    pub branch: String,
    pub automation_id: String,
    /// The automation's name then (it may be renamed or deleted since).
    pub automation_name: String,
    /// The herdr session the automation belongs to (Cleanup reports per session).
    pub herdr_session: String,
    /// The run that made it: a run's own worktree, or the automation's own made again by a run
    /// that found its folder gone. Absent for one made when the automation was saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub kind: AutomationWorktreeKind,
    pub created_at: Millis,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedAgent {
    pub run_id: String,
    pub agent_id: String,
    pub at: Millis,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkipStreak {
    /// The history entry that stands for the whole streak.
    pub run_id: String,
    /// Why (as the first skip said it).
    pub reason: String,
    pub count: u32,
    pub first_at: Millis,
}

impl StoreData {
    pub fn load(path: &Path) -> StoreData {
        match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice::<StoreData>(&bytes) {
                Ok(mut d) => {
                    for a in &mut d.automations {
                        a.next_run_at = None;
                        a.last_run = None;
                        a.watches.clear();
                        // Definitions from before 0.9.7: `worktree` says a fresh worktree per run or in place.
                        let m = mode(a);
                        (a.worktree_mode, a.worktree) = (Some(m), m != AutomationWorktreeMode::InPlace);
                        // Definitions from before 0.10.0: `schedule` is their one trigger.
                        if a.triggers.is_empty() && !a.schedule.trim().is_empty() {
                            a.triggers.push(AutomationTriggerSpec::Schedule { cron: a.schedule.clone() });
                        }
                        a.schedule = schedule_of(&a.triggers);
                    }
                    // Files from before `lastStarted`: the newest started run still in the history.
                    for r in d.runs.iter().rev() {
                        if r.status == tf_proto::AutomationRunStatus::Started
                            && let Some(agent_id) = &r.agent_id
                            && d.last_started.get(&r.automation_id).is_none_or(|s| s.at <= r.at)
                        {
                            d.last_started.insert(r.automation_id.clone(), StartedAgent { run_id: r.id.clone(), agent_id: agent_id.clone(), at: r.at });
                        }
                    }
                    d
                }
                Err(e) => {
                    // Keep the unreadable file for the user; start empty.
                    let aside = path.with_extension(format!("json.bad-{}", crate::util::now_ms()));
                    warn!(path = %path.display(), "unreadable automations file ({e}); moved to {}", aside.display());
                    let _ = std::fs::rename(path, &aside);
                    StoreData::default()
                }
            },
            Err(_) => StoreData::default(),
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        crate::paths::write_atomic(path, &bytes)
    }

    pub fn get(&self, id: &str) -> Option<&Automation> {
        self.automations.iter().find(|a| a.id == id)
    }

    /// Records a run (newest first, capped: [`Self::trim_runs`]) and returns it as stored. A skip
    /// for the same reason as the automation's newest run (itself such a skip) is folded into that
    /// entry: it moves to the top with the latest time and says how many ticks were skipped in a
    /// row, so a long-blocked agent does not flood the shared history.
    pub fn push_run(&mut self, mut run: AutomationRun) -> AutomationRun {
        use tf_proto::AutomationRunStatus as S;
        let auto = run.automation_id.clone();
        if run.status == S::Skipped {
            let reason = run.error.clone().unwrap_or_default();
            let newest = self.runs.iter().position(|r| r.automation_id == auto);
            let streak = self.skip_streaks.get(&auto).filter(|s| s.reason == reason && newest.is_some_and(|i| self.runs[i].id == s.run_id)).cloned();
            let streak = match (streak, newest) {
                (Some(mut s), Some(i)) => {
                    self.runs.remove(i);
                    s.count += 1;
                    run.id = s.run_id.clone();
                    run.error = Some(format!("{reason} (skipped {} times in a row since {})", s.count, clock(s.first_at)));
                    s
                }
                _ => SkipStreak { run_id: run.id.clone(), reason, count: 1, first_at: run.at },
            };
            self.skip_streaks.insert(auto, streak);
        } else {
            self.skip_streaks.remove(&auto);
            if run.status == S::Started
                && let Some(agent_id) = &run.agent_id
            {
                self.last_started.insert(auto, StartedAgent { run_id: run.id.clone(), agent_id: agent_id.clone(), at: run.at });
            }
        }
        self.runs.insert(0, run.clone());
        self.trim_runs();
        run
    }

    /// Caps the shared history at [`RUN_CAP`], the oldest runs going first, but never an
    /// automation's newest one (`lastRun`, the card's last run): an automation whose events start
    /// many runs never pushes a daily one's last run out. A deleted automation's runs age out.
    fn trim_runs(&mut self) {
        if self.runs.len() <= RUN_CAP {
            return;
        }
        let live: HashSet<&str> = self.automations.iter().map(|a| a.id.as_str()).collect();
        let mut newest = HashSet::new();
        let keep: Vec<bool> = self.runs.iter().map(|r| live.contains(r.automation_id.as_str()) && newest.insert(r.automation_id.as_str())).collect();
        let mut over = self.runs.len() - RUN_CAP;
        let mut gone = vec![false; self.runs.len()];
        for i in (0..self.runs.len()).rev() {
            if over == 0 {
                break;
            }
            if !keep[i] {
                gone[i] = true;
                over -= 1;
            }
        }
        let mut i = 0;
        self.runs.retain(|_| {
            i += 1;
            !gone[i - 1]
        });
    }

    pub fn last_run(&self, automation_id: &str) -> Option<&AutomationRun> {
        self.runs.iter().find(|r| r.automation_id == automation_id)
    }

    /// The agent the automation's latest started run launched.
    pub fn last_started(&self, automation_id: &str) -> Option<&StartedAgent> {
        self.last_started.get(automation_id)
    }

    /// Records a worktree an automation made (newest first; one entry per folder).
    pub fn made(&mut self, w: MadeWorktree) {
        self.worktrees.retain(|x| Path::new(&x.path) != Path::new(&w.path));
        self.worktrees.insert(0, w);
    }

    /// Removes an automation and its cursor; its runs stay in the history until they age out, the
    /// worktrees it made stay in `worktrees` (Cleanup still names them by it).
    pub fn remove(&mut self, id: &str) -> bool {
        let before = self.automations.len();
        self.automations.retain(|a| a.id != id);
        self.scheduled_through.remove(id);
        self.last_started.remove(id);
        self.skip_streaks.remove(id);
        self.event_runs.remove(id);
        self.owed.remove(id);
        self.automations.len() != before
    }

    /// Whether automations need the daemon running (the boot service): one is on and has a trigger.
    pub fn wants_keepalive(&self) -> bool {
        self.automations.iter().any(|a| a.enabled && !a.triggers.is_empty())
    }

    /// Moves an automation's schedule cursor to `through` (its schedule and one-time times up to
    /// there count as handled: a tick ran, or missed ones were passed over) and turns it off when
    /// no trigger can start it any more and it owes no one-time run. True when it turned off.
    pub fn handled(&mut self, id: &str, through: Millis, tz: &TimeZone) -> bool {
        self.scheduled_through.insert(id.to_string(), through);
        !self.owed.contains_key(id) && self.turn_off_when_done(id, through, tz)
    }

    /// A one-time run of `id` is due (`run.at`, the cursor moves there): owed until it is under way
    /// or fails to launch ([`Self::settle`]); a newer one takes the place of one still owed.
    pub fn owe(&mut self, id: &str, run: OwedRun) {
        self.scheduled_through.insert(id.to_string(), run.at);
        self.owed.insert(id.to_string(), run);
    }

    /// The owed one-time run `run` of `id` is under way (past the pile-up guard) or failed to
    /// launch: no longer owed, and the automation turns itself off when no trigger can start it any
    /// more. A run no longer owed (a save dropped it, a newer one took its place) changes nothing.
    /// True when it turned off.
    pub fn settle(&mut self, id: &str, run: OwedRun, tz: &TimeZone) -> bool {
        if self.owed.get(id) != Some(&run) {
            return false;
        }
        self.owed.remove(id);
        let through = self.scheduled_through.get(id).copied().unwrap_or(run.at).max(run.at);
        self.turn_off_when_done(id, through, tz)
    }

    /// Turns `id` off when it is on and no trigger can start it after `through`. True when it did.
    fn turn_off_when_done(&mut self, id: &str, through: Millis, tz: &TimeZone) -> bool {
        match self.automations.iter_mut().find(|a| a.id == id) {
            Some(a) if a.enabled && !still_fires(&a.triggers, through, tz) => {
                a.enabled = false;
                true
            }
            _ => false,
        }
    }

    /// Lets an event run of automation `id` through at `now` (counted): false when [`EVENT_CAP`]
    /// were let through in the hour before. Times an hour old are forgotten, every automation's.
    pub fn admit_event(&mut self, id: &str, now: Millis) -> bool {
        self.event_runs.retain(|_, times| {
            times.retain(|t| now - *t < HOUR);
            !times.is_empty()
        });
        let times = self.event_runs.entry(id.to_string()).or_default();
        if times.len() >= EVENT_CAP {
            return false;
        }
        times.push(now);
        true
    }

    /// The repositories (GitLab projects) enabled automations' triggers of `forge` watch, and what
    /// each watch fetches.
    pub fn watched_repos(&self, forge: Forge) -> BTreeMap<String, Kinds> {
        let mut out: BTreeMap<String, Kinds> = BTreeMap::new();
        for a in self.automations.iter().filter(|a| a.enabled) {
            for t in &a.triggers {
                let watched = match (t, forge) {
                    (AutomationTriggerSpec::Github { repo: Some(repo), event, .. }, Forge::Github)
                    | (AutomationTriggerSpec::Gitlab { repo: Some(repo), event, .. }, Forge::Gitlab) => Some((repo, event)),
                    _ => None,
                };
                if let Some((repo, event)) = watched {
                    let kinds = out.entry(repo.clone()).or_default();
                    *kinds = kinds.union(Kinds::of(*event));
                }
            }
        }
        out
    }

}

/// `Mon 09:15` in the host's time zone.
fn clock(ms: Millis) -> String {
    jiff::Timestamp::from_millisecond(ms).map(|t| t.to_zoned(super::cron::local_tz()).strftime("%a %H:%M").to_string()).unwrap_or_default()
}

/// Where an automation's runs work (a definition from before 0.9.7 has no mode: `worktree` says).
pub fn mode(a: &Automation) -> AutomationWorktreeMode {
    a.worktree_mode.unwrap_or(if a.worktree { AutomationWorktreeMode::PerRun } else { AutomationWorktreeMode::InPlace })
}

/// Where a saved draft's runs work: its `worktreeMode`; without one (apps before 0.9.7)
/// `worktree`, which keeps an automation that works in its own worktree there (`current`, the
/// definition the draft replaces) and otherwise means a fresh worktree per run.
pub fn mode_of(d: &AutomationDraft, current: Option<&Automation>) -> AutomationWorktreeMode {
    use AutomationWorktreeMode as M;
    match d.worktree_mode {
        Some(m) => m,
        None if !d.worktree => M::InPlace,
        None if current.is_some_and(|a| a.worktree_mode == Some(M::Dedicated)) => M::Dedicated,
        None => M::PerRun,
    }
}

/// `Automation.schedule`: the cron of its first schedule trigger, `""` when it has none (what apps
/// before 0.10.0 read).
pub fn schedule_of(triggers: &[AutomationTriggerSpec]) -> String {
    let cron = triggers.iter().find_map(|t| match t {
        AutomationTriggerSpec::Schedule { cron } => Some(cron.as_str()),
        _ => None,
    });
    cron.unwrap_or_default().to_string()
}

/// Whether a trigger can still start an automation after `after`: a GitHub, GitLab or API
/// trigger, a schedule that fires again, a one-time run ahead.
pub fn still_fires(triggers: &[AutomationTriggerSpec], after: Millis, tz: &TimeZone) -> bool {
    triggers.iter().any(|t| match t {
        AutomationTriggerSpec::Schedule { cron } => Cron::parse(cron).is_ok_and(|c| c.next_after(after, tz).is_some()),
        AutomationTriggerSpec::Once { at } => *at > after,
        AutomationTriggerSpec::Github { .. } | AutomationTriggerSpec::Gitlab { .. } | AutomationTriggerSpec::Api {} => true,
    })
}

/// The triggers of a draft from an app before 0.10.0, which knows `schedule` alone: the saved
/// automation's first schedule trigger (what it showed as `schedule`) becomes that one (`""`:
/// none), so the same schedule (the card's switch) leaves the triggers as saved; every other
/// trigger stays as saved, other schedules included, where it was.
fn legacy_triggers(schedule: &str, current: Option<&Automation>) -> Vec<AutomationTriggerSpec> {
    let cron = schedule.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut new = Some((!cron.is_empty()).then_some(AutomationTriggerSpec::Schedule { cron }));
    let mut out = Vec::new();
    for t in current.map(|a| a.triggers.as_slice()).unwrap_or_default() {
        match t {
            AutomationTriggerSpec::Schedule { .. } if new.is_some() => out.extend(new.take().flatten()),
            other => out.push(other.clone()),
        }
    }
    if let Some(Some(s)) = new {
        out.insert(0, s);
    }
    out
}

/// Checks one trigger and normalizes it (a cron's spacing, a repository's blanks). Its messages
/// name the trigger: the app shows them under the editor's triggers.
fn check_trigger(t: &mut AutomationTriggerSpec, now: Millis, tz: &TimeZone) -> Result<(), String> {
    match t {
        AutomationTriggerSpec::Schedule { cron } => {
            *cron = cron.split_whitespace().collect::<Vec<_>>().join(" ");
            if cron.is_empty() {
                return Err("Give the schedule trigger a cron expression, e.g. `0 9 * * 1-5`.".into());
            }
            let parsed = Cron::parse(cron).map_err(|e| format!("The schedule `{cron}` is invalid: {e}"))?;
            if parsed.next_after(now, tz).is_none() {
                return Err(format!("The schedule `{cron}` never runs"));
            }
        }
        AutomationTriggerSpec::Once { at } => {
            if *at <= 0 || jiff::Timestamp::from_millisecond(*at).is_err() {
                return Err("Pick a date and time for the one-time run.".into());
            }
        }
        AutomationTriggerSpec::Github { repo, event, actions, filters, authors } => {
            *repo = repo.as_deref().map(str::trim).filter(|r| !r.is_empty()).map(str::to_string);
            github::validate(*event, actions, filters, authors).map_err(|e| format!("GitHub trigger: {e}"))?;
        }
        AutomationTriggerSpec::Gitlab { repo, event, actions, filters, authors } => {
            *repo = repo.as_deref().map(str::trim).filter(|r| !r.is_empty()).map(str::to_string);
            gitlab::validate(*event, actions, filters, authors).map_err(|e| format!("GitLab trigger: {e}"))?;
        }
        AutomationTriggerSpec::Api {} => {}
    }
    Ok(())
}

/// Checks a draft at `now`; returns the normalized draft, `triggers` always set. `cwd` must be an
/// existing folder; it is stored with `~` expanded. A `worktreeMode` decides over `worktree`, and
/// `triggers` over `schedule`, which without them (apps before 0.10.0) is its schedule trigger beside
/// `current`'s other triggers ([`legacy_triggers`]); `schedule` becomes its first schedule
/// trigger's cron. Every cron must fire; one left on with triggers needs one that can still start
/// it. GitHub and GitLab triggers' repositories are resolved at save (`github::resolve_repo`,
/// `gitlab::resolve_repo`).
pub fn validate(mut d: AutomationDraft, current: Option<&Automation>, now: Millis, tz: &TimeZone) -> Result<AutomationDraft, String> {
    if let Some(m) = d.worktree_mode {
        d.worktree = m != AutomationWorktreeMode::InPlace;
    }
    d.name = d.name.trim().to_string();
    if d.name.is_empty() {
        return Err("Give the automation a name.".into());
    }
    if d.name.chars().count() > 80 {
        return Err("Names are at most 80 characters.".into());
    }
    let mut triggers = match d.triggers.take() {
        Some(t) => t,
        None => legacy_triggers(&d.schedule, current),
    };
    for t in &mut triggers {
        check_trigger(t, now, tz)?;
    }
    if d.enabled && !triggers.is_empty() && !still_fires(&triggers, now, tz) {
        return Err("Its one-time run is past: pick a new time, or add another trigger.".into());
    }
    d.schedule = schedule_of(&triggers);
    d.triggers = Some(triggers);
    let cwd = d.cwd.trim();
    if cwd.is_empty() {
        return Err(if d.worktree { "Pick a repository." } else { "Pick a folder." }.into());
    }
    let path: PathBuf = crate::paths::expand_tilde(cwd);
    if !path.is_absolute() {
        return Err(format!("`{cwd}` is not an absolute path"));
    }
    if !path.is_dir() {
        return Err(format!("{} is not a folder on this host", path.display()));
    }
    d.cwd = path.display().to_string();
    if d.worktree && !is_in_git_repo(&path) {
        return Err(format!("{} is not inside a git repository (choose “In place” to run in the folder itself)", d.cwd));
    }
    d.prompt = d.prompt.trim().to_string();
    if d.prompt.is_empty() && !d.plan {
        return Err("Write the prompt the agent starts with.".into());
    }
    d.model = d.model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    let own = crate::agentcfg::AgentOmp { role_models: d.role_models.clone(), fallback_chains: d.fallback_chains.clone() };
    own.validate().map_err(|e| e.message)?;
    if let Some(p) = &d.auto_answer {
        p.validate().map_err(|e| e.message)?;
    }
    Ok(d)
}

/// Whether `path` or one of its parents holds `.git` (a dir, or a file in linked worktrees).
fn is_in_git_repo(path: &Path) -> bool {
    path.ancestors().any(|p| p.join(".git").exists())
}

/// `[a-z0-9-]` slug of a name for branch and agent names (≤ 24 chars, never empty).
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 24 {
            break;
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "run".to_string() } else { out }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::{AutomationRunStatus, AutomationTrigger, GithubAction, GithubAuthor, GithubEvent, GithubField, GithubFilter, GithubOp};

    fn draft(dir: &Path) -> AutomationDraft {
        AutomationDraft {
            triggers: None,
            id: None,
            name: "  Nightly audit ".into(),
            enabled: true,
            schedule: " 0  3 * * * ".into(),
            cwd: dir.display().to_string(),
            worktree: false,
            worktree_mode: None,
            prompt: " Check deps ".into(),
            model: Some(" ".into()),
            thinking: None,
            plan: false,
            role_models: Default::default(),
            fallback_chains: Default::default(),
            catch_up: true,
            auto_answer: None,
        }
    }

    fn run(id: &str, auto: &str) -> AutomationRun {
        AutomationRun {
            event: None,
            id: id.into(),
            automation_id: auto.into(),
            at: 1,
            trigger: AutomationTrigger::Schedule,
            status: AutomationRunStatus::Started,
            agent_id: Some(format!("ag-{id}")),
            workspace_id: None,
            branch: None,
            path: None,
            worktree_mode: None,
            error: None,
        }
    }

    /// [`validate`] of a new automation now, in UTC.
    fn valid(d: AutomationDraft) -> Result<AutomationDraft, String> {
        validate(d, None, crate::util::now_ms(), &TimeZone::UTC)
    }

    #[test]
    fn validation_normalizes_and_rejects() {
        let dir = tempfile::tempdir().unwrap();
        let d = valid(draft(dir.path())).unwrap();
        assert_eq!(d.name, "Nightly audit");
        assert_eq!(d.schedule, "0 3 * * *");
        assert_eq!(d.triggers, Some(vec![AutomationTriggerSpec::Schedule { cron: "0 3 * * *".into() }]), "an older app's schedule is its trigger");
        assert_eq!(d.prompt, "Check deps");
        assert_eq!(d.model, None);

        let bad = |f: &dyn Fn(&mut AutomationDraft)| {
            let mut d = draft(dir.path());
            f(&mut d);
            valid(d).unwrap_err()
        };
        assert!(bad(&|d| d.name = " ".into()).contains("name"));
        assert!(bad(&|d| d.schedule = "61 * * * *".into()).contains("out of range"));
        assert!(bad(&|d| d.schedule = "0 0 31 2 *".into()).contains("never runs"));
        assert!(bad(&|d| d.cwd = "/definitely/not/here".into()).contains("not a folder"));
        assert!(bad(&|d| d.cwd = "relative/dir".into()).contains("absolute"));
        assert!(bad(&|d| d.prompt = "".into()).contains("prompt"));
        assert!(bad(&|d| d.worktree = true).contains("git repository"));
        assert!(bad(&|d| d.worktree_mode = Some(AutomationWorktreeMode::Dedicated)).contains("git repository"), "its own worktree needs a repository too");
        assert!(bad(&|d| _ = d.role_models.insert("smol".into(), "no-provider".into())).contains("model role `smol`"));
        assert!(bad(&|d| _ = d.fallback_chains.insert("default".into(), vec!["a b/c".into()])).contains("fallback chain `default`"));
        let short = tf_proto::autoanswer::AutoAnswer { enabled: true, after_secs: 30, only_when_no_app: false };
        assert!(bad(&|d| d.auto_answer = Some(short.clone())).contains("afterSecs"));
        // Plan mode may start without a prompt.
        let mut d = draft(dir.path());
        d.prompt = String::new();
        d.plan = true;
        assert!(valid(d).is_ok());
        // Worktree mode inside a repo.
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let mut d = draft(&dir.path().join("sub"));
        d.worktree = true;
        assert!(valid(d).is_ok());
        // A mode decides over `worktree`.
        let mut d = draft(&dir.path().join("sub"));
        (d.worktree, d.worktree_mode) = (true, Some(AutomationWorktreeMode::InPlace));
        assert!(!valid(d).unwrap().worktree);
        let mut d = draft(&dir.path().join("sub"));
        d.worktree_mode = Some(AutomationWorktreeMode::Dedicated);
        assert!(valid(d).unwrap().worktree);
    }

    #[test]
    fn round_trip_and_history_cap() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("automations.json");
        let mut data = StoreData::default();
        let d = valid(draft(dir.path())).unwrap();
        data.automations.push(Automation {
            triggers: d.triggers.unwrap_or_default(),
            watches: vec![],
            id: "au1".into(),
            name: d.name,
            enabled: true,
            schedule: d.schedule,
            cwd: d.cwd,
            worktree: false,
            worktree_mode: Some(AutomationWorktreeMode::InPlace),
            dedicated: None,
            prompt: d.prompt,
            model: None,
            thinking: Some(tf_proto::ThinkingLevel::High),
            plan: false,
            role_models: [("smol".to_string(), "openai/gpt-5-mini:low".to_string())].into(),
            fallback_chains: [("default".to_string(), vec!["anthropic/claude-sonnet-5".to_string(), "openai/*".to_string()])].into(),
            catch_up: true,
            auto_answer: Some(tf_proto::autoanswer::AutoAnswer { enabled: true, after_secs: 1_200, only_when_no_app: true }),
            herdr_session: "tf-lab".into(),
            created_at: 1,
            updated_at: 2,
            next_run_at: None,
            last_run: None,
        });
        data.scheduled_through.insert("au1".into(), 1234);
        data.made(made("/wt/automation-nightly-audit", "au1", AutomationWorktreeKind::Dedicated, None));
        assert!(data.admit_event("au1", 900));
        for i in 0..(RUN_CAP + 5) {
            data.push_run(run(&format!("r{i}"), "au1"));
        }
        assert_eq!(data.runs.len(), RUN_CAP);
        assert_eq!(data.runs[0].id, format!("r{}", RUN_CAP + 4));
        data.save(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let back = StoreData::load(&path);
        assert_eq!(back, data);
        assert_eq!(back.last_started("au1").unwrap().run_id, format!("r{}", RUN_CAP + 4));

        // Corrupt file: set aside, start empty.
        std::fs::write(&path, b"{nope").unwrap();
        assert_eq!(StoreData::load(&path), StoreData::default());
        assert!(!path.exists());
    }

    fn made(path: &str, auto: &str, kind: AutomationWorktreeKind, run_id: Option<&str>) -> MadeWorktree {
        MadeWorktree {
            path: path.into(),
            repo_root: "/r".into(),
            branch: format!("automation/{}", path.rsplit('/').next().unwrap_or_default()),
            automation_id: auto.into(),
            automation_name: "Nightly audit".into(),
            herdr_session: "tf-lab".into(),
            run_id: run_id.map(str::to_string),
            kind,
            created_at: 7,
        }
    }

    /// A file from before 0.9.7: its automations get their mode from `worktree`, and it has no
    /// worktrees ledger yet (the history still names those worktrees, as before).
    #[test]
    fn older_files_load_with_modes_and_an_empty_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("automations.json");
        let def = |id: &str, worktree: bool| {
            serde_json::json!({ "id": id, "name": id, "enabled": true, "schedule": "0 3 * * *", "cwd": "/r", "worktree": worktree, "prompt": "p", "plan": false, "catchUp": false, "herdrSession": "s", "createdAt": 1, "updatedAt": 2 })
        };
        let old = serde_json::json!({ "automations": [def("au1", true), def("au2", false)], "runs": [], "scheduledThrough": {} });
        std::fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        let back = StoreData::load(&path);
        let modes: Vec<_> = back.automations.iter().map(|a| (a.worktree_mode, a.worktree, a.dedicated.is_some())).collect();
        assert_eq!(modes, [(Some(AutomationWorktreeMode::PerRun), true, false), (Some(AutomationWorktreeMode::InPlace), false, false)]);
        assert!(back.worktrees.is_empty());
    }

    /// An app before 0.9.7 knows `worktree` only: saving an automation that works in its own
    /// worktree (the card's switch, its editor) keeps it there; `false` still means in place, and
    /// any other automation with `true` gets a fresh worktree per run. A mode, when sent, decides.
    #[test]
    fn older_apps_drafts_keep_an_automation_in_its_own_worktree() {
        use AutomationWorktreeMode as M;
        let dir = tempfile::tempdir().unwrap();
        let saved = |mode: M| Automation {
            triggers: vec![],
            watches: vec![],
            id: "au1".into(),
            name: "n".into(),
            enabled: true,
            schedule: "0 3 * * *".into(),
            cwd: "/r".into(),
            worktree: mode != M::InPlace,
            worktree_mode: Some(mode),
            dedicated: None,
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
        };
        let old_app = |worktree: bool| AutomationDraft { id: Some("au1".into()), worktree, worktree_mode: None, ..draft(dir.path()) };
        assert_eq!(mode_of(&old_app(true), Some(&saved(M::Dedicated))), M::Dedicated, "kept in its own worktree");
        assert_eq!(mode_of(&old_app(false), Some(&saved(M::Dedicated))), M::InPlace, "switched off: in place");
        assert_eq!(mode_of(&old_app(true), Some(&saved(M::PerRun))), M::PerRun);
        assert_eq!(mode_of(&old_app(true), Some(&saved(M::InPlace))), M::PerRun, "turned on: a fresh worktree per run, as it always meant");
        assert_eq!(mode_of(&old_app(true), None), M::PerRun, "a new automation");
        let new_app = AutomationDraft { worktree_mode: Some(M::PerRun), ..old_app(true) };
        assert_eq!(mode_of(&new_app, Some(&saved(M::Dedicated))), M::PerRun, "a new app's mode decides");
        let new_app = AutomationDraft { worktree_mode: Some(M::Dedicated), ..old_app(false) };
        assert_eq!(mode_of(&new_app, Some(&saved(M::InPlace))), M::Dedicated);
    }

    fn automation(id: &str, enabled: bool, triggers: Vec<AutomationTriggerSpec>) -> Automation {
        Automation {
            id: id.into(),
            name: id.into(),
            enabled,
            schedule: schedule_of(&triggers),
            triggers,
            watches: vec![],
            cwd: "/r".into(),
            worktree: false,
            worktree_mode: Some(AutomationWorktreeMode::InPlace),
            dedicated: None,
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

    /// A file from before 0.10.0: an automation's `schedule` becomes its schedule trigger, one
    /// without a schedule has none. `schedule` follows the first schedule trigger, and watches
    /// never come back from the file.
    #[test]
    fn older_definitions_get_their_schedule_as_a_trigger() {
        use AutomationTriggerSpec as T;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("automations.json");
        let def = |id: &str, schedule: &str| {
            serde_json::json!({ "id": id, "name": id, "enabled": true, "schedule": schedule, "cwd": "/r", "worktree": false, "prompt": "p", "plan": false, "catchUp": false, "herdrSession": "s", "createdAt": 1, "updatedAt": 2 })
        };
        let mut newer = def("au3", "0 3 * * *");
        newer["triggers"] = serde_json::json!([{ "kind": "api" }, { "kind": "schedule", "cron": "*/5 * * * *" }]);
        newer["watches"] = serde_json::json!([{ "repo": "acme/app", "checkedAt": 5 }]);
        let old = serde_json::json!({ "automations": [def("au1", "0 9 * * 1-5"), def("au2", ""), newer], "runs": [] });
        std::fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        let back = StoreData::load(&path);
        let got: Vec<_> = back.automations.iter().map(|a| (a.schedule.as_str(), a.triggers.clone(), a.watches.len())).collect();
        assert_eq!(
            got,
            [
                ("0 9 * * 1-5", vec![T::Schedule { cron: "0 9 * * 1-5".into() }], 0),
                ("", vec![], 0),
                ("*/5 * * * *", vec![T::Api {}, T::Schedule { cron: "*/5 * * * *".into() }], 0),
            ]
        );
        assert!(back.github.is_empty() && back.event_runs.is_empty());
    }

    /// An app before 0.10.0 sends `schedule` alone: it takes the place of the schedule triggers
    /// (`""`: none), and the automation's other triggers stay as saved, where they were.
    #[test]
    fn older_apps_drafts_keep_the_other_triggers() {
        use AutomationTriggerSpec as T;
        let gh = T::Github { repo: Some("acme/app".into()), event: GithubEvent::PullRequest, actions: vec![GithubAction::ReadyForReview], filters: vec![], authors: vec![] };
        let saved = automation(
            "au1",
            true,
            vec![gh.clone(), T::Schedule { cron: "0 3 * * *".into() }, T::Api {}, T::Schedule { cron: "0 4 * * *".into() }, T::Once { at: 9 }],
        );
        let four = T::Schedule { cron: "0 4 * * *".into() };
        assert_eq!(
            legacy_triggers(" 0  9 * * * ", Some(&saved)),
            [gh.clone(), T::Schedule { cron: "0 9 * * *".into() }, T::Api {}, four.clone(), T::Once { at: 9 }],
            "the first schedule (the one it showed) changes; the second stays"
        );
        assert_eq!(legacy_triggers(" 0 3  * * *", Some(&saved)), saved.triggers, "its own schedule back (the card's switch): nothing changes");
        assert_eq!(legacy_triggers("", Some(&saved)), [gh, T::Api {}, four, T::Once { at: 9 }], "no schedule: the first one goes, the rest is kept");
        let unscheduled = automation("au2", true, vec![T::Api {}]);
        assert_eq!(legacy_triggers("@daily", Some(&unscheduled)), [T::Schedule { cron: "@daily".into() }, T::Api {}]);
        assert_eq!(legacy_triggers("@daily", None), [T::Schedule { cron: "@daily".into() }], "a new automation");
        // Saved through validation: its API trigger stays, and so does the automation's `schedule` contract.
        let dir = tempfile::tempdir().unwrap();
        let both = automation("au3", true, vec![T::Schedule { cron: "0 3 * * *".into() }, T::Api {}]);
        let d = validate(AutomationDraft { id: Some("au3".into()), schedule: String::new(), ..draft(dir.path()) }, Some(&both), 1_000, &TimeZone::UTC).unwrap();
        assert_eq!((d.schedule.as_str(), d.triggers), ("", Some(vec![T::Api {}])));
    }

    /// A 0.9.10 app pauses an automation with two schedules and an API trigger: its draft has the
    /// first schedule alone, and every trigger stays as saved.
    #[test]
    fn an_older_apps_switch_never_drops_a_schedule() {
        use AutomationTriggerSpec as T;
        let dir = tempfile::tempdir().unwrap();
        let triggers = vec![T::Schedule { cron: "0 3 * * *".into() }, T::Schedule { cron: "0 15 * * *".into() }, T::Api {}];
        let saved = automation("au1", true, triggers.clone());
        assert_eq!(saved.schedule, "0 3 * * *", "what the older app reads");
        let paused = AutomationDraft { id: Some("au1".into()), enabled: false, schedule: saved.schedule.clone(), ..draft(dir.path()) };
        let d = validate(paused, Some(&saved), 1_000, &TimeZone::UTC).unwrap();
        assert_eq!((d.schedule.as_str(), d.triggers), ("0 3 * * *", Some(triggers)));
    }

    /// The shared history keeps 100 runs, but never pushes out an automation's newest one: an
    /// automation whose events start many runs leaves a daily one's last run on its card. A deleted
    /// automation's runs age out.
    #[test]
    fn the_history_keeps_each_automations_newest_run() {
        let mut data = StoreData { automations: vec![automation("daily", true, vec![]), automation("busy", true, vec![])], ..Default::default() };
        data.push_run(AutomationRun { at: 1, ..run("d1", "daily") });
        data.push_run(AutomationRun { at: 2, ..run("x1", "gone") });
        for i in 0..(RUN_CAP + 30) {
            data.push_run(AutomationRun { at: 10 + i as Millis, ..run(&format!("b{i}"), "busy") });
        }
        assert_eq!(data.runs.len(), RUN_CAP);
        assert_eq!(data.last_run("daily").map(|r| r.id.as_str()), Some("d1"), "the daily automation's last run stays");
        assert_eq!(data.runs.last().map(|r| r.id.as_str()), Some("d1"), "where it was: the oldest");
        assert!(data.last_run("gone").is_none(), "a deleted automation's runs age out");
        assert_eq!(data.runs[0].id, format!("b{}", RUN_CAP + 29));
        assert_eq!(data.runs.iter().filter(|r| r.automation_id == "busy").count(), RUN_CAP - 1);
    }

    /// A newer app's triggers decide over `schedule`; every cron must fire, and an automation left
    /// on with triggers needs one that can still start it: a past one-time run alone can't.
    #[test]
    fn triggers_decide_and_one_left_on_must_still_fire() {
        use AutomationTriggerSpec as T;
        let dir = tempfile::tempdir().unwrap();
        let now: Millis = 1_767_225_600_000; // 2026-01-01T00:00:00Z
        let with = |enabled: bool, triggers: Vec<T>| validate(AutomationDraft { enabled, triggers: Some(triggers), ..draft(dir.path()) }, None, now, &TimeZone::UTC);
        let d = with(true, vec![T::Once { at: now + 60_000 }, T::Schedule { cron: " 0 9  * * 1-5".into() }, T::Schedule { cron: "@daily".into() }]).unwrap();
        assert_eq!(d.schedule, "0 9 * * 1-5", "its first schedule trigger, for older apps");
        assert_eq!(d.triggers.unwrap()[1], T::Schedule { cron: "0 9 * * 1-5".into() });
        let none = with(true, vec![]).unwrap();
        assert_eq!((none.schedule.as_str(), none.triggers), ("", Some(vec![])), "no triggers: Run now only");
        let err = |enabled: bool, triggers: Vec<T>| with(enabled, triggers).unwrap_err();
        assert_eq!(err(true, vec![T::Once { at: now - 1 }]), "Its one-time run is past: pick a new time, or add another trigger.");
        assert!(with(false, vec![T::Once { at: now - 1 }]).is_ok(), "off (done): kept as it is");
        assert!(with(true, vec![T::Once { at: now - 1 }, T::Api {}]).is_ok(), "another trigger still starts it");
        assert!(err(true, vec![T::Schedule { cron: "61 * * * *".into() }]).starts_with("The schedule `61 * * * *` is invalid: minute 61 is out of range"));
        assert_eq!(err(true, vec![T::Api {}, T::Schedule { cron: "0 0 31 2 *".into() }]), "The schedule `0 0 31 2 *` never runs");
        assert!(err(false, vec![T::Schedule { cron: " ".into() }]).contains("cron expression"));
        assert!(err(true, vec![T::Once { at: -5 }]).contains("one-time run"));
    }

    /// Past its last one-time time (passed over, or its run settled) an automation no trigger can
    /// start any more turns itself off; one with another time ahead, a schedule, a GitHub or an API
    /// trigger stays on. A one-time run still owed (skipped while its own worktree was busy) keeps
    /// it on until that very run starts or fails to launch: one a save dropped settles nothing.
    #[test]
    fn its_last_one_time_run_turns_it_off() {
        use AutomationTriggerSpec as T;
        let tz = TimeZone::UTC;
        let automations = vec![
            automation("au1", true, vec![T::Once { at: 10 }]),
            automation("au2", true, vec![T::Once { at: 10 }, T::Once { at: 20 }]),
            automation("au3", true, vec![T::Once { at: 10 }, T::Api {}]),
            automation("au4", true, vec![T::Once { at: 10 }, T::Schedule { cron: "@daily".into() }]),
            automation("au5", true, vec![T::Once { at: 40 }]),
        ];
        let mut data = StoreData { automations, ..Default::default() };
        let turned: Vec<bool> = ["au1", "au2", "au3", "au4"].iter().map(|id| data.handled(id, 10, &tz)).collect();
        assert_eq!(turned, [true, false, false, false]);
        assert_eq!(data.scheduled_through.get("au2"), Some(&10));
        assert!(!data.get("au1").unwrap().enabled && data.get("au2").unwrap().enabled);
        assert!(!data.handled("au1", 30, &tz), "off already");

        let last = OwedRun { at: 20, trigger: AutomationTrigger::Once };
        data.owe("au2", last);
        assert_eq!(data.scheduled_through.get("au2"), Some(&20), "due once");
        assert!(!data.handled("au2", 30, &tz) && data.get("au2").unwrap().enabled, "owed: on");
        assert!(!data.settle("au2", OwedRun { at: 10, ..last }, &tz), "not the run it owes");
        assert!(data.settle("au2", last, &tz) && !data.get("au2").unwrap().enabled && data.owed.is_empty(), "settled: off");

        let dropped = OwedRun { at: 40, trigger: AutomationTrigger::CatchUp };
        data.owe("au5", dropped);
        data.owed.remove("au5"); // saved again meanwhile
        assert!(!data.settle("au5", dropped, &tz) && data.get("au5").unwrap().enabled);
        data.owe("au5", dropped);
        assert!(data.remove("au5") && data.owed.is_empty(), "deleted: owes nothing");

        assert!(data.wants_keepalive(), "au3 and au4 still need the daemon");
        data.automations.retain(|a| a.id == "au1");
        assert!(!data.wants_keepalive(), "nothing left to start by itself");
    }

    /// At most [`EVENT_CAP`] event runs per automation in any hour: the cap forgets runs an hour
    /// old, counts each automation alone and goes with the automation.
    #[test]
    fn event_runs_are_capped_per_rolling_hour() {
        let mut data = StoreData::default();
        let t0: Millis = 1_000_000;
        for i in 0..EVENT_CAP as Millis {
            assert!(data.admit_event("au1", t0 + i * 60_000));
        }
        assert!(!data.admit_event("au1", t0 + 30 * 60_000), "one more within the hour");
        assert!(data.admit_event("au2", t0 + 30 * 60_000), "another automation counts alone");
        assert!(data.admit_event("au1", t0 + HOUR), "the first one is an hour old");
        assert!(!data.admit_event("au1", t0 + HOUR + 1), "…the second one is not");
        data.remove("au1");
        assert!(!data.event_runs.contains_key("au1"));
    }

    /// The GitHub watch fetches, per repository, what every enabled automation's triggers there
    /// listen to; an automation lists its repositories once each, with their last check.
    #[test]
    fn watched_repositories_and_their_checks() {
        use AutomationTriggerSpec as T;
        let gh = |repo: Option<&str>, event: GithubEvent| T::Github { repo: repo.map(str::to_string), event, actions: vec![], filters: vec![], authors: vec![] };
        let automations = vec![
            automation("au1", true, vec![gh(Some("acme/app"), GithubEvent::PullRequest), gh(Some("acme/app"), GithubEvent::Release), T::Api {}]),
            automation("au2", true, vec![gh(Some("acme/app"), GithubEvent::Issue), gh(Some("acme/lib"), GithubEvent::PullRequest), gh(None, GithubEvent::Issue)]),
            automation("au3", false, vec![gh(Some("acme/off"), GithubEvent::Issue)]),
        ];
        let mut data = StoreData { automations, ..Default::default() };
        let repos = data.watched_repos(Forge::Github);
        assert_eq!(repos.keys().map(String::as_str).collect::<Vec<_>>(), ["acme/app", "acme/lib"], "a paused automation's repository needs no watch");
        assert_eq!(repos["acme/app"], Kinds { pulls: true, issues: true, releases: true });
        assert_eq!(repos["acme/lib"], Kinds::of(GithubEvent::PullRequest));
        data.automations[2].enabled = true;
        assert!(data.watched_repos(Forge::Github).contains_key("acme/off"));
    }

    /// A GitHub trigger's author filter is checked with the rest: releases take none.
    #[test]
    fn a_release_trigger_takes_no_author_filter() {
        use AutomationTriggerSpec as T;
        let dir = tempfile::tempdir().unwrap();
        let release = T::Github { repo: Some("acme/app".into()), event: GithubEvent::Release, actions: vec![], filters: vec![], authors: vec![GithubAuthor::WriteAccess] };
        let err = validate(AutomationDraft { triggers: Some(vec![release]), ..draft(dir.path()) }, None, 1_000, &TimeZone::UTC).unwrap_err();
        assert_eq!(err, "GitHub trigger: Releases take no author filter: only people with write access publish them.");
        let me = GithubFilter { field: GithubField::Reviewers, op: GithubOp::OneOf, values: vec!["octocat".into(), " @Me ".into()] };
        assert!(github::uses_me(&[me]), "a login filter on @me needs gh's login");
        let text = GithubFilter { field: GithubField::Title, op: GithubOp::Contains, values: vec!["@me".into()] };
        assert!(!github::uses_me(&[text]), "a title's @me is just text");
    }

    /// Every worktree an automation made stays recorded past the capped history and past the
    /// automation itself; a folder made again replaces its entry.
    #[test]
    fn the_worktrees_ledger_outlives_the_history_and_the_automation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("automations.json");
        let mut data = StoreData::default();
        data.made(made("/wt/a-1", "au1", AutomationWorktreeKind::Run, Some("r1")));
        data.made(made("/wt/own", "au1", AutomationWorktreeKind::Dedicated, None));
        for i in 0..(RUN_CAP + 5) {
            data.push_run(run(&format!("o{i}"), "au2"));
        }
        assert!(data.runs.iter().all(|r| r.automation_id == "au2"), "au1's runs aged out");
        data.remove("au1");
        data.made(MadeWorktree { run_id: Some("r9".into()), created_at: 9, ..made("/wt/own/", "au1", AutomationWorktreeKind::Dedicated, None) });
        let paths: Vec<_> = data.worktrees.iter().map(|w| (w.path.as_str(), w.run_id.as_deref())).collect();
        assert_eq!(paths, [("/wt/own/", Some("r9")), ("/wt/a-1", Some("r1"))], "newest first, one entry per folder");
        data.save(&path).unwrap();
        assert_eq!(StoreData::load(&path).worktrees, data.worktrees);
    }

    fn skip(id: &str, auto: &str, at: Millis, why: &str) -> AutomationRun {
        AutomationRun { at, status: AutomationRunStatus::Skipped, agent_id: Some("ag-1".into()), error: Some(why.into()), ..run(id, auto) }
    }

    #[test]
    fn guard_outlives_the_history_and_skips_collapse() {
        let mut data = StoreData::default();
        data.push_run(run("r1", "au1"));
        // A busy agent for a whole weekend: one history entry, counting.
        for i in 0..300 {
            let stored = data.push_run(skip(&format!("s{i}"), "au1", 1000 + i, "auto-x from the previous run needs you"));
            assert_eq!(stored.id, "s0", "every repeat folds into the first skip");
        }
        let au1: Vec<&AutomationRun> = data.runs.iter().filter(|r| r.automation_id == "au1").collect();
        assert_eq!(au1.len(), 2, "the start and one skip entry");
        assert_eq!((au1[0].id.as_str(), au1[0].at), ("s0", 1299));
        assert!(au1[0].error.as_deref().unwrap().starts_with("auto-x from the previous run needs you (skipped 300 times in a row since "), "{:?}", au1[0].error);
        // Other automations fill the shared history past the cap: the guard still knows ag-r1.
        for i in 0..(RUN_CAP + 10) {
            data.push_run(run(&format!("o{i}"), "au2"));
        }
        assert!(data.runs.iter().all(|r| r.automation_id == "au2"));
        assert_eq!(data.last_started("au1").map(|s| s.agent_id.as_str()), Some("ag-r1"));
        // Another reason, or a run in between, starts a new entry.
        data.push_run(skip("t1", "au1", 2000, "auto-x from the previous run is still working"));
        data.push_run(skip("t2", "au1", 2001, "auto-x from the previous run needs you"));
        assert_eq!(data.push_run(skip("t3", "au1", 2002, "auto-x from the previous run needs you")).id, "t2");
        data.push_run(run("r2", "au1"));
        assert_eq!(data.push_run(skip("t4", "au1", 2003, "auto-x from the previous run needs you")).id, "t4");
        assert_eq!(data.last_started("au1").map(|s| s.run_id.as_str()), Some("r2"));
        // Deleting the automation drops its guard state.
        data.remove("au1");
        assert!(data.last_started("au1").is_none() && !data.skip_streaks.contains_key("au1"));
    }

    #[test]
    fn older_files_seed_the_guard_from_the_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("automations.json");
        let mut old = serde_json::to_value(StoreData { runs: vec![run("r9", "au1"), AutomationRun { at: 0, ..run("r1", "au1") }], ..Default::default() }).unwrap();
        let obj = old.as_object_mut().unwrap();
        obj.remove("lastStarted");
        obj.remove("skipStreaks");
        std::fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        assert_eq!(StoreData::load(&path).last_started("au1").map(|s| s.run_id.as_str()), Some("r9"));
    }

    #[test]
    fn slugs() {
        assert_eq!(slug("Nightly dependency audit!"), "nightly-dependency-audit");
        assert_eq!(slug("  ** "), "run");
        assert_eq!(slug("Ünïcode café 2"), "n-code-caf-2");
        assert!(slug("a very long automation name that keeps going").len() <= 24);
    }
}
