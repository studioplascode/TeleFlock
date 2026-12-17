//! The GitHub watch and the GitLab watch (architecture §3.11): one task per forge and daemon
//! checks the repositories (GitLab projects) the enabled automations' triggers of that forge name
//! ([`github::check`], [`gitlab::check`] do one check), keeps what it saw in
//! `<home>/github-watch.json` (`gitlab-watch.json`: their own files, written off every lock), and
//! starts the runs the changes call for: an automation's runs from one check one after another,
//! each while it is still due ([`due`]).

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use tf_proto::{Automation, AutomationTrigger, AutomationTriggerSpec, Forge, GithubEvent, GithubFilter, GithubWatch, Millis};

use super::github::{self, Authors, Held, Hit, Kinds, RepoWatch};
use super::{Automations, Event, Pace, gitlab};
use crate::util::now_ms;

/// A watch checks every watched repository this often.
const GITHUB_EVERY: Duration = Duration::from_secs(60);
/// Changes a check finds when the previous successful check of their kind is older than this (the
/// daemon was down, the machine slept, checks failed) are late: `catchUp` runs them, else they are
/// passed over.
pub const GITHUB_LATE_MS: Millis = 10 * 60_000;
/// A round whose checks changed nothing but their times writes the file at most this often: the
/// times stay current in memory (`automation.list`), and on disk within this much, which the next
/// start's late check reads.
const CHECKED_WRITE_MS: Millis = 3 * 60_000;
/// Why an automation's changes wait (`Automation.watches`): gh (glab) can't say which account it
/// is signed in with, which `@me` in its filters stands for.
const ME_UNKNOWN: &str = "gh can't say which account it is signed in with, which @me stands for: its changes wait until it can.";
const ME_UNKNOWN_GLAB: &str = "glab can't say which account it is signed in with, which @me stands for: its changes wait until it can.";

fn me_unknown(forge: Forge) -> &'static str {
    match forge {
        Forge::Github => ME_UNKNOWN,
        Forge::Gitlab => ME_UNKNOWN_GLAB,
    }
}

/// The watch's name in the log.
fn name(forge: Forge) -> &'static str {
    match forge {
        Forge::Github => "GitHub watch",
        Forge::Gitlab => "GitLab watch",
    }
}

/// What the watch of a forge remembers of each repository (as triggers name it), in memory and in
/// `<home>/github-watch.json` (`gitlab-watch.json`).
pub struct Watches {
    forge: Forge,
    path: PathBuf,
    map: Mutex<BTreeMap<String, RepoWatch>>,
    /// Writes one at a time, each with what the map holds when it starts: an older state is never
    /// written last.
    write: tokio::sync::Mutex<()>,
}

#[derive(Default, Deserialize)]
struct WatchFile {
    #[serde(default)]
    repos: BTreeMap<String, RepoWatch>,
}

#[derive(Serialize)]
struct WatchFileRef<'a> {
    repos: &'a BTreeMap<String, RepoWatch>,
}

impl Watches {
    /// The watches of `forge` in the file at `path`. Without the file, the ones `automations.json`
    /// held before 0.10.0 gave the GitHub watch a file of its own (`legacy`, its `github`; none for
    /// GitLab), written there now; an unreadable file is set aside (`.bad-<ms>`) and the watch
    /// starts over (baselines).
    pub fn load(forge: Forge, path: PathBuf, legacy: &BTreeMap<String, serde_json::Value>) -> Watches {
        let repos = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<WatchFile>(&bytes) {
                Ok(file) => file.repos,
                Err(e) => {
                    let aside = path.with_extension(format!("json.bad-{}", now_ms()));
                    warn!(path = %path.display(), "unreadable {} file ({e}); moved to {}", name(forge), aside.display());
                    let _ = std::fs::rename(&path, &aside);
                    BTreeMap::new()
                }
            },
            Err(_) => {
                let moved: BTreeMap<String, RepoWatch> = legacy.iter().filter_map(|(repo, v)| Some((repo.clone(), RepoWatch::from_store(v)?))).collect();
                if !moved.is_empty() {
                    match write_file(&path, &moved) {
                        Ok(()) => info!(repos = moved.len(), path = %path.display(), "GitHub watch: moved out of automations.json"),
                        Err(e) => warn!(path = %path.display(), "GitHub watch: writing its file failed: {e}"),
                    }
                }
                moved
            }
        };
        Watches { forge, path, map: Mutex::new(repos), write: tokio::sync::Mutex::new(()) }
    }

    /// Writes the file, outside every lock (a blocking task) and after the writes before it.
    pub async fn persist(&self) {
        let _one = self.write.lock().await;
        let bytes = serde_json::to_vec(&WatchFileRef { repos: &self.map.lock().unwrap() });
        let path = self.path.clone();
        let written = match bytes {
            Ok(bytes) => tokio::task::spawn_blocking(move || crate::paths::write_atomic(&path, &bytes)).await.unwrap_or_else(|e| Err(std::io::Error::other(e))),
            Err(e) => Err(std::io::Error::other(e)),
        };
        if let Err(e) = written {
            warn!(path = %self.path.display(), "{}: save failed: {e}", name(self.forge));
        }
    }

    /// `Automation.watches`: each repository `a`'s triggers of this forge name, how the last
    /// checks of what they listen to there went, and whether it is public; while its changes wait
    /// for `@me`, the error says so, and so it does while GitHub can't say whether authors may
    /// push to the repository when a trigger there takes people with write access.
    pub fn of(&self, a: &Automation) -> Vec<GithubWatch> {
        let mut repos: Vec<(&str, Kinds, bool, bool)> = Vec::new();
        for (repo, event, filters) in a.triggers.iter().filter_map(|t| watched_by(t, self.forge)) {
            let write = asks_write(a, repo);
            match repos.iter_mut().find(|(r, ..)| *r == repo) {
                Some((_, kinds, me, _)) => {
                    *kinds = kinds.union(Kinds::of(event));
                    *me |= github::uses_me(filters);
                }
                None => repos.push((repo, Kinds::of(event), github::uses_me(filters), write)),
            }
        }
        let map = self.map.lock().unwrap();
        let unknown = me_unknown(self.forge);
        repos
            .into_iter()
            .map(|(repo, kinds, me, write)| {
                let watch = map.get(repo);
                let (checked_at, error) = watch.map(|w| w.status(kinds)).unwrap_or_default();
                let waiting = me && watch.is_some_and(|w| !w.held.is_empty());
                let access = watch.and_then(|w| w.access_error.as_deref()).filter(|_| write);
                let notes: Vec<&str> = [error.as_deref(), access, waiting.then_some(unknown)].into_iter().flatten().collect();
                let error = (!notes.is_empty()).then(|| notes.join(" "));
                let forge = (self.forge == Forge::Gitlab).then_some(Forge::Gitlab);
                GithubWatch { repo: repo.to_string(), forge, checked_at, error, public: watch.and_then(RepoWatch::public) }
            })
            .collect()
    }

    #[cfg(test)]
    pub(super) fn get(&self, repo: &str) -> Option<RepoWatch> {
        self.map.lock().unwrap().get(repo).cloned()
    }

    #[cfg(test)]
    pub(super) fn set(&self, repo: &str, watch: RepoWatch) {
        self.map.lock().unwrap().insert(repo.to_string(), watch);
    }
}

fn write_file(path: &std::path::Path, repos: &BTreeMap<String, RepoWatch>) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(&WatchFileRef { repos }).map_err(std::io::Error::other)?;
    crate::paths::write_atomic(path, &bytes)
}

/// The repository a trigger of `forge` watches, its event and filters (none: another kind, or a
/// draft's trigger without a repository yet).
fn watched_by(t: &AutomationTriggerSpec, forge: Forge) -> Option<(&str, GithubEvent, &[GithubFilter])> {
    match (t, forge) {
        (AutomationTriggerSpec::Github { repo: Some(repo), event, filters, .. }, Forge::Github)
        | (AutomationTriggerSpec::Gitlab { repo: Some(repo), event, filters, .. }, Forge::Gitlab) => Some((repo.as_str(), *event, filters.as_slice())),
        _ => None,
    }
}

/// What a round of the watch needs from outside: the forge (gh or glab on the host) and starting
/// runs (the daemon). Tests play both.
pub(super) trait WatchIo: Sync {
    /// One check ([`github::check`], [`gitlab::check`]).
    fn check(&self, forge: Forge, repo: &str, kinds: Kinds, prev: Option<RepoWatch>, now: Millis) -> impl Future<Output = (RepoWatch, Vec<Hit>)> + Send;
    /// The login gh (glab) is signed in with on `repo`'s host ([`github::me`], [`gitlab::me`]).
    fn me(&self, forge: Forge, repo: &str) -> impl Future<Output = Option<String>> + Send;
    /// Whether GitHub says `login` may push to `repo` ([`github::write_access`]); the error: why
    /// it couldn't say.
    fn write_access(&self, repo: &str, login: &str) -> impl Future<Output = Result<bool, String>> + Send;
    /// Starts an automation's runs from one check ([`Automations::start_event_runs`]).
    fn start(&self, def: Automation, runs: Vec<(Hit, AutomationTrigger)>, skew: Millis);
}

/// The daemon's: gh and glab, and its runs.
struct Live(Arc<Automations>);

impl WatchIo for Live {
    async fn check(&self, forge: Forge, repo: &str, kinds: Kinds, prev: Option<RepoWatch>, now: Millis) -> (RepoWatch, Vec<Hit>) {
        match forge {
            Forge::Github => github::check(repo, kinds, prev, now).await,
            Forge::Gitlab => gitlab::check(repo, kinds, prev, now).await,
        }
    }

    async fn me(&self, forge: Forge, repo: &str) -> Option<String> {
        match forge {
            Forge::Github => github::me(repo).await,
            Forge::Gitlab => gitlab::me(repo).await,
        }
    }

    async fn write_access(&self, repo: &str, login: &str) -> Result<bool, String> {
        let api = github::Gh::new(github::split(repo).0, repo);
        github::write_access(&api, repo, login).await.map(|a| a.write).map_err(|f| f.message)
    }

    fn start(&self, def: Automation, runs: Vec<(Hit, AutomationTrigger)>, skew: Millis) {
        self.0.start_event_runs(def, runs, skew);
    }
}

impl Automations {
    /// The watch of `forge`: a round of checks ([`Self::round`]) every [`GITHUB_EVERY`], and right
    /// after a save or a delete one of what has no watch yet.
    pub(super) async fn watch_loop(self: Arc<Self>, forge: Forge, shutdown: tokio_util::sync::CancellationToken) {
        let io = Live(self.clone());
        let mut due = tokio::time::Instant::now();
        let mut written: Millis = 0;
        loop {
            let full = tokio::time::Instant::now() >= due;
            if full {
                due = tokio::time::Instant::now() + GITHUB_EVERY;
            }
            self.round(&io, forge, !full, &mut written).await;
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = self.kick_of(forge).notified() => {}
                _ = tokio::time::sleep_until(due) => {}
            }
        }
    }

    /// One round of the watch of `forge`: drops the watches no enabled automation's trigger of
    /// that forge needs any more, then checks each repository the others name one after another,
    /// with what their triggers there listen to, outside every lock. A `kicked` round (a save or a
    /// delete) checks only what has no watch yet: a repository without one, or one whose watch
    /// lacks a kind a trigger listens to now. A repository on a host whose rate limit is used up
    /// waits until it resets (`RepoWatch::retry_at`). A change is late when the previous successful
    /// check of its kind is older than [`GITHUB_LATE_MS`]. Automations whose triggers there name
    /// `@me` need the login gh (glab) is signed in with (`github::me`, `gitlab::me`) to match:
    /// without it their changes are held back (`RepoWatch::held`) and matched once it can say,
    /// while the others' runs start now. Each new watch is stored; one with runs is on disk before
    /// any of them starts (a crash never runs a change twice), and a round whose checks changed
    /// nothing but their times writes the file at most every [`CHECKED_WRITE_MS`] (`written`: when
    /// it last did).
    pub(super) async fn round(&self, io: &impl WatchIo, forge: Forge, kicked: bool, written: &mut Millis) {
        let watches = self.watches_of(forge);
        let on_time = match forge {
            Forge::Github => AutomationTrigger::Github,
            Forge::Gitlab => AutomationTrigger::Gitlab,
        };
        let needed = self.data.lock().unwrap().watched_repos(forge);
        let (todo, dropped) = {
            let now = now_ms();
            let mut map = watches.map.lock().unwrap();
            let before = map.len();
            map.retain(|repo, _| needed.contains_key(repo));
            // A used-up rate limit is the CLI's account's on a host: it holds every check there back,
            // GitHub's too when another caller of gh met it (`github::limited_until`).
            let limited: HashSet<String> =
                map.iter().filter(|(_, w)| w.retry_at.is_some_and(|t| t > now)).map(|(repo, _)| host_of(forge, repo).to_string()).collect();
            let shared = |host: &str| forge == Forge::Github && github::limited_until(host).is_some();
            let todo: Vec<(String, Kinds, Option<RepoWatch>)> = needed
                .into_iter()
                .filter(|(repo, _)| !limited.contains(host_of(forge, repo)) && !shared(host_of(forge, repo)))
                .filter(|(repo, kinds)| !kicked || map.get(repo).is_none_or(|w| w.kinds().union(*kinds) != w.kinds()))
                .map(|(repo, kinds)| {
                    let prev = map.get(&repo).cloned();
                    (repo, kinds, prev)
                })
                .collect();
            (todo, map.len() != before)
        };
        if dropped {
            watches.persist().await;
            *written = now_ms();
        }
        let mut dirty = false;
        let watch_name = name(forge);
        for (repo, kinds, prev) in todo {
            let now = now_ms();
            let (mut watch, hits) = io.check(forge, &repo, kinds, prev.clone(), now).await;
            note_errors(forge, &repo, prev.as_ref(), &watch, kinds);
            let mut found: Vec<(Hit, AutomationTrigger)> = hits
                .into_iter()
                .map(|h| {
                    let late = prev.as_ref().and_then(|w| w.checked_at_of(h.event)).is_some_and(|t| now - t > GITHUB_LATE_MS);
                    (h, if late { AutomationTrigger::CatchUp } else { on_time })
                })
                .collect();
            let (plain, with_me): (Vec<Automation>, Vec<Automation>) =
                self.data.lock().unwrap().automations.iter().filter(|a| a.enabled && listens(a, forge, &repo)).cloned().partition(|a| !uses_me(a, forge, &repo));
            let mut held: Vec<(Hit, AutomationTrigger)> =
                std::mem::take(&mut watch.held).into_iter().map(|h| (h.hit, if h.late { AutomationTrigger::CatchUp } else { on_time })).collect();
            // An author's association says nothing of access: a trigger that takes people with
            // write access has GitHub check each author (cached); GitHub not saying is no.
            if forge == Forge::Github && plain.iter().chain(&with_me).any(|a| asks_write(a, &repo)) {
                let mut looked = false;
                let mut failed: Option<String> = None;
                for (hit, _) in found.iter_mut().chain(held.iter_mut()) {
                    if hit.event == GithubEvent::Release || hit.item.write.is_some() || hit.item.author.is_empty() {
                        continue;
                    }
                    looked = true;
                    match io.write_access(&repo, &hit.item.author).await {
                        Ok(write) => hit.item.write = Some(write),
                        Err(e) => {
                            failed.get_or_insert(e);
                        }
                    }
                }
                if looked {
                    if let Some(e) = failed.as_deref()
                        && prev.as_ref().is_none_or(|w| w.access_error.as_deref() != Some(e))
                    {
                        warn!(%repo, "{watch_name}: {e} Their changes start no trigger that takes people with write access.");
                    }
                    watch.access_error = failed;
                }
            }
            let me = if !with_me.is_empty() && (!found.is_empty() || !held.is_empty()) { io.me(forge, &repo).await } else { None };
            let skew = watch.skew.unwrap_or(0);
            let mut runs = select(&plain, forge, &repo, &found, skew, |t, h| github::matches(t, h, me.as_deref()));
            if !with_me.is_empty() {
                let mut waiting = held;
                waiting.extend(found.iter().cloned());
                match me.as_deref() {
                    Some(login) => runs.extend(select(&with_me, forge, &repo, &waiting, skew, |t, h| github::matches(t, h, Some(login)))),
                    None if !waiting.is_empty() => {
                        if prev.as_ref().is_none_or(|w| w.held.is_empty()) {
                            warn!(%repo, "{watch_name}: the CLI can't say which account it is signed in with (@me): the changes for the automations that need it wait");
                        }
                        waiting.sort_by_key(|(h, _)| h.at);
                        let skip = waiting.len().saturating_sub(github::MAX_HELD);
                        watch.held = waiting.into_iter().skip(skip).map(|(hit, trigger)| Held { hit, late: trigger == AutomationTrigger::CatchUp }).collect();
                    }
                    None => {}
                }
            }
            if !self.data.lock().unwrap().watched_repos(forge).contains_key(&repo) {
                // Paused or deleted meanwhile: the next round drops its watch.
                continue;
            }
            {
                let mut map = watches.map.lock().unwrap();
                dirty |= !map.get(&repo).is_some_and(|old| old.same_but_time(&watch));
                map.insert(repo.clone(), watch);
            }
            if runs.is_empty() {
                continue;
            }
            watches.persist().await;
            (*written, dirty) = (now_ms(), false);
            info!(%repo, changes = found.len(), automations = runs.len(), "{watch_name}: changes found");
            for (def, runs) in runs {
                io.start(def, runs, skew);
            }
        }
        if dirty || now_ms() - *written >= CHECKED_WRITE_MS {
            watches.persist().await;
            *written = now_ms();
        }
    }

    /// The lock that starts an automation's event runs (GitHub's, GitLab's) one after another.
    fn event_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.events.lock().unwrap().entry(id.to_string()).or_default().clone()
    }

    /// Starts an automation's runs from one check, one after another and after those of earlier
    /// checks; each only while it is still [`due`] as the automation is saved now. `skew`: the
    /// forge's clock minus the host's.
    pub(super) fn start_event_runs(self: &Arc<Self>, def: Automation, runs: Vec<(Hit, AutomationTrigger)>, skew: Millis) {
        let me = self.clone();
        tokio::spawn(async move {
            let lock = me.event_lock(&def.id);
            let _one = lock.lock().await;
            for (hit, trigger) in runs {
                let current = me.data.lock().unwrap().get(&def.id).cloned();
                match due(current, hit.at, skew) {
                    Due::Stop => break,
                    Due::Skip => continue,
                    Due::Run(def) => {
                        me.fire(&def, trigger, Pace::Own, Some(&Event::Change(Box::new(hit)))).await;
                    }
                }
            }
        });
    }
}

/// Logs a check that started failing (and why), or works again.
fn note_errors(forge: Forge, repo: &str, prev: Option<&RepoWatch>, now: &RepoWatch, kinds: Kinds) {
    let before = prev.and_then(|w| w.status(kinds).1);
    match (now.status(kinds).1, before) {
        (Some(e), before) if Some(&e) != before.as_ref() => warn!(%repo, "{}: the check failed: {e}", name(forge)),
        (None, Some(_)) => info!(%repo, "{}: checks work again", name(forge)),
        _ => {}
    }
}

/// The host of a repository as triggers of `forge` name it (GitHub's `owner/name`: github.com,
/// GitLab's `group/name`: gitlab.com).
fn host_of(forge: Forge, repo: &str) -> &str {
    match forge {
        Forge::Github => github::split(repo).0,
        Forge::Gitlab => gitlab::split(repo).0,
    }
}

/// The matching parts of `a`'s triggers of `forge` on `repo`.
fn triggers_on<'a>(a: &'a Automation, forge: Forge, repo: &str) -> Vec<github::TriggerRef<'a>> {
    a.triggers
        .iter()
        .filter_map(|t| match (t, forge) {
            (AutomationTriggerSpec::Github { repo: Some(r), event, actions, filters, authors }, Forge::Github) if r == repo => {
                Some(github::TriggerRef { event: *event, actions, filters, authors: Authors::Github(authors) })
            }
            (AutomationTriggerSpec::Gitlab { repo: Some(r), event, actions, filters, authors }, Forge::Gitlab) if r == repo => {
                Some(github::TriggerRef { event: *event, actions, filters, authors: Authors::Gitlab(authors) })
            }
            _ => None,
        })
        .collect()
}

/// Whether one of `a`'s triggers of `forge` watches `repo`.
fn listens(a: &Automation, forge: Forge, repo: &str) -> bool {
    !triggers_on(a, forge, repo).is_empty()
}

/// Whether `a`'s triggers of `forge` on `repo` name `@me`: its changes there wait for the CLI's
/// login, all of them (one run per change and automation, whichever of its triggers takes it).
fn uses_me(a: &Automation, forge: Forge, repo: &str) -> bool {
    triggers_on(a, forge, repo).iter().any(|t| github::uses_me(t.filters))
}

/// Whether one of `a`'s GitHub triggers on `repo` takes people with write access to it (on pull
/// requests or issues): the watch asks GitHub about their authors.
fn asks_write(a: &Automation, repo: &str) -> bool {
    triggers_on(a, Forge::Github, repo).iter().any(|t| t.event != GithubEvent::Release && t.authors.asks_write())
}

/// Whether a change GitHub made at `at` came after `a` was last saved (`updatedAt`, the host's
/// clock, put on GitHub's by adding `skew`): saving arms its triggers, so earlier changes never
/// start it.
pub fn armed(a: &Automation, at: Millis, skew: Millis) -> bool {
    at > a.updated_at + skew
}

/// The runs `changes` (and their triggers: `github` or `gitlab`, `catchUp` when late) start, per
/// automation: each change (oldest first) that one of an enabled automation's triggers of `forge`
/// on `repo` takes (`matches`) runs once, when it came after the automation was last saved
/// ([`armed`]); a late one only where catch-up is on.
pub fn select(
    automations: &[Automation],
    forge: Forge,
    repo: &str,
    changes: &[(Hit, AutomationTrigger)],
    skew: Millis,
    matches: impl Fn(github::TriggerRef<'_>, &Hit) -> bool,
) -> Vec<(Automation, Vec<(Hit, AutomationTrigger)>)> {
    let mut order: Vec<&(Hit, AutomationTrigger)> = changes.iter().collect();
    order.sort_by_key(|(h, _)| h.at);
    let mut out = Vec::new();
    for a in automations.iter().filter(|a| a.enabled) {
        let watching = triggers_on(a, forge, repo);
        let runs: Vec<(Hit, AutomationTrigger)> = order
            .iter()
            .filter(|(h, trigger)| (*trigger != AutomationTrigger::CatchUp || a.catch_up) && armed(a, h.at, skew) && watching.iter().any(|t| matches(*t, h)))
            .map(|(h, trigger)| (h.clone(), *trigger))
            .collect();
        if !runs.is_empty() {
            out.push((a.clone(), runs));
        }
    }
    out
}

/// Whether a run an earlier check picked is still due, as the automation is saved now.
#[derive(Debug, PartialEq)]
pub enum Due {
    Run(Automation),
    /// Saved again after the change: that save armed its triggers anew.
    Skip,
    /// Turned off or deleted: none of these runs starts.
    Stop,
}

/// [`Due`] for a change GitHub made at `at`; `current`: the automation as saved now.
pub fn due(current: Option<Automation>, at: Millis, skew: Millis) -> Due {
    match current {
        Some(a) if a.enabled && armed(&a, at, skew) => Due::Run(a),
        Some(a) if a.enabled => Due::Skip,
        _ => Due::Stop,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, VecDeque};
    use tf_proto::{AutomationWorktreeMode, GithubAction as A, GithubAssociation, GithubEvent, GithubField, GithubFilter, GithubOp, GitlabAccess};

    const MIN: Millis = 60_000;

    fn automation(id: &str, triggers: Vec<AutomationTriggerSpec>, updated_at: Millis) -> Automation {
        Automation {
            id: id.into(),
            name: format!("Automation {id}"),
            enabled: true,
            schedule: String::new(),
            triggers,
            watches: vec![],
            cwd: "/r".into(),
            worktree: true,
            worktree_mode: Some(AutomationWorktreeMode::PerRun),
            dedicated: None,
            prompt: "Review it".into(),
            model: None,
            thinking: None,
            plan: false,
            role_models: Default::default(),
            fallback_chains: Default::default(),
            catch_up: false,
            auto_answer: None,
            herdr_session: "s".into(),
            created_at: 1,
            updated_at,
            next_run_at: None,
            last_run: None,
        }
    }

    fn pulls(repo: &str, actions: Vec<A>, filters: Vec<GithubFilter>) -> AutomationTriggerSpec {
        AutomationTriggerSpec::Github { repo: Some(repo.into()), event: GithubEvent::PullRequest, actions, filters, authors: vec![] }
    }

    fn reviewer_me() -> GithubFilter {
        GithubFilter { field: GithubField::Reviewers, op: GithubOp::Equals, values: vec!["@me".into()] }
    }

    /// A pull request change at `at` asking octocat to review it.
    fn change(number: u32, at: Millis) -> Hit {
        Hit::sample("acme/app", number, vec![A::Opened, A::ReviewRequested], at).asking("octocat")
    }

    /// One run started: the automation, its changes' numbers and triggers, and the watch file then.
    type Started = (String, Vec<(u32, AutomationTrigger)>, String);

    /// GitHub and the daemon as a round sees them: each check of a repository finds the next of
    /// its scripted changes (none after them), gh's login, GitHub's clock; the checks made and the
    /// runs started.
    struct FakeIo {
        found: Mutex<HashMap<String, VecDeque<Vec<Hit>>>>,
        me: Mutex<Option<String>>,
        /// GitHub's word on whether a login may push (absent: it can't say), and the logins asked.
        writers: Mutex<HashMap<String, bool>>,
        asked_access: Mutex<Vec<String>>,
        skew: Millis,
        file: PathBuf,
        checked: Mutex<Vec<(String, Kinds, Millis)>>,
        started: Mutex<Vec<Started>>,
    }

    impl FakeIo {
        fn new(file: PathBuf, skew: Millis) -> FakeIo {
            FakeIo {
                found: Mutex::default(),
                me: Mutex::default(),
                writers: Mutex::default(),
                asked_access: Mutex::default(),
                skew,
                file,
                checked: Mutex::default(),
                started: Mutex::default(),
            }
        }

        fn finds(&self, repo: &str, changes: Vec<Hit>) {
            self.found.lock().unwrap().entry(repo.to_string()).or_default().push_back(changes);
        }

        fn checked(&self) -> Vec<String> {
            self.checked.lock().unwrap().iter().map(|(r, ..)| r.clone()).collect()
        }

        fn started(&self) -> Vec<Started> {
            std::mem::take(&mut self.started.lock().unwrap())
        }
    }

    impl WatchIo for FakeIo {
        async fn check(&self, forge: Forge, repo: &str, kinds: Kinds, prev: Option<RepoWatch>, now: Millis) -> (RepoWatch, Vec<Hit>) {
            self.checked.lock().unwrap().push((repo.to_string(), kinds, now));
            let key = if forge == Forge::Gitlab { format!("gitlab:{repo}") } else { repo.to_string() };
            let hits = self.found.lock().unwrap().get_mut(&key).and_then(VecDeque::pop_front).unwrap_or_default();
            let mut watch = RepoWatch::sample(kinds, now, self.skew);
            (watch.held, watch.access_error) = prev.map(|p| (p.held, p.access_error)).unwrap_or_default();
            (watch, hits)
        }

        async fn me(&self, _forge: Forge, _repo: &str) -> Option<String> {
            self.me.lock().unwrap().clone()
        }

        async fn write_access(&self, repo: &str, login: &str) -> Result<bool, String> {
            self.asked_access.lock().unwrap().push(login.to_string());
            let refused = || format!("Couldn't read {login}'s access to {repo}: Must have push access to view collaborator permission. (HTTP 403)");
            self.writers.lock().unwrap().get(login).copied().ok_or_else(refused)
        }

        fn start(&self, def: Automation, runs: Vec<(Hit, AutomationTrigger)>, _skew: Millis) {
            let gitlab = runs.first().is_some_and(|(h, _)| h.forge == Forge::Gitlab);
            let runs = runs.iter().map(|(h, t)| (h.event().number.unwrap_or_default(), *t)).collect();
            let path = if gitlab { self.file.with_file_name("gitlab-watch.json") } else { self.file.clone() };
            let file = std::fs::read_to_string(&path).unwrap_or_default();
            self.started.lock().unwrap().push((def.id, runs, file));
        }
    }

    struct Rig {
        _dir: tempfile::TempDir,
        a: Arc<Automations>,
        io: FakeIo,
        written: Millis,
    }

    impl Rig {
        fn new(automations: Vec<Automation>, skew: Millis) -> Rig {
            let dir = tempfile::tempdir().unwrap();
            let paths = crate::paths::Paths::new(dir.path().to_path_buf(), true);
            let a = Arc::new(Automations::new(paths, tf_proto::DEFAULT_RELAY_PORT, std::sync::Weak::new()));
            a.data.lock().unwrap().automations = automations;
            let io = FakeIo::new(a.watches.path.clone(), skew);
            Rig { _dir: dir, a, io, written: 0 }
        }

        async fn round(&mut self, kicked: bool) {
            self.a.round(&self.io, Forge::Github, kicked, &mut self.written).await;
        }

        fn watches(&self, id: &str) -> Vec<GithubWatch> {
            let data = self.a.data.lock().unwrap();
            self.a.watches.of(data.get(id).unwrap())
        }

        /// `Automation.watches` as `automation.list` tells them: GitHub's, then GitLab's.
        fn watches_all(&self, id: &str) -> Vec<GithubWatch> {
            let data = self.a.data.lock().unwrap();
            self.a.decorate(&data, data.get(id).unwrap(), now_ms(), &super::super::cron::local_tz()).watches
        }
    }

    /// The file's watch of `repo`, as a round wrote it.
    fn on_disk(file: &str, repo: &str) -> Option<RepoWatch> {
        let file: WatchFile = serde_json::from_str(file).ok()?;
        file.repos.get(repo).cloned()
    }

    /// The first check of a repository only takes a baseline; changes after it start the runs that
    /// take them, once the watch that found them is on disk (a crash never runs a change twice),
    /// as `github`, oldest first.
    #[tokio::test]
    async fn changes_start_runs_once_their_watch_is_on_disk() {
        let t0 = now_ms() - 5 * MIN;
        let mut rig = Rig::new(vec![automation("au1", vec![pulls("acme/app", vec![], vec![])], t0)], 0);
        rig.round(false).await;
        assert_eq!(rig.io.checked(), ["acme/app"]);
        assert!(rig.io.started().is_empty());
        rig.io.finds("acme/app", vec![change(12, t0 + 2 * MIN), change(11, t0 + MIN), change(10, t0 - MIN)]);
        rig.round(false).await;
        let started = rig.io.started();
        let [(id, runs, file)] = started.as_slice() else { panic!("{started:?}") };
        assert_eq!(
            (id.as_str(), runs.as_slice()),
            ("au1", [(11, AutomationTrigger::Github), (12, AutomationTrigger::Github)].as_slice()),
            "the change before the save starts nothing"
        );
        let checked_at = rig.io.checked.lock().unwrap()[1].2;
        assert_eq!(on_disk(file, "acme/app").and_then(|w| w.checked_at_of(GithubEvent::PullRequest)), Some(checked_at), "on disk before the runs start");
    }

    /// Changes a check finds when the previous successful check of their kind is long ago are
    /// late: they run as catch-up where that is on, and are passed over elsewhere.
    #[tokio::test]
    async fn late_changes_run_as_catch_up_or_pass() {
        let t0 = now_ms() - 60 * MIN;
        let catching = Automation { catch_up: true, ..automation("au1", vec![pulls("acme/app", vec![], vec![])], t0) };
        let mut rig = Rig::new(vec![catching, automation("au2", vec![pulls("acme/app", vec![], vec![])], t0)], 0);
        rig.a.watches.set("acme/app", RepoWatch::sample(Kinds::of(GithubEvent::PullRequest), now_ms() - 11 * MIN, 0));
        rig.io.finds("acme/app", vec![change(7, t0 + MIN)]);
        rig.round(false).await;
        let started: Vec<_> = rig.io.started().into_iter().map(|(id, runs, _)| (id, runs)).collect();
        assert_eq!(started, [("au1".to_string(), vec![(7, AutomationTrigger::CatchUp)])]);
    }

    /// An author's association says nothing of access: a trigger that takes people with write
    /// access runs for the authors GitHub's permission check says may push, never for an
    /// organization's member or a collaborator who may only read; one that GitHub can't say for
    /// is untrusted, and the automation's watch says why. A trigger by association takes the
    /// association as such; no trigger asking, GitHub is never asked.
    #[tokio::test]
    async fn write_access_is_githubs_permission_not_the_association() {
        use tf_proto::GithubAuthor;
        let t0 = now_ms() - 5 * MIN;
        let by = |authors: Vec<GithubAuthor>| AutomationTriggerSpec::Github {
            repo: Some("acme/app".into()),
            event: GithubEvent::PullRequest,
            actions: vec![],
            filters: vec![],
            authors,
        };
        let writers = automation("au1", vec![by(vec![GithubAuthor::WriteAccess])], t0);
        let members = automation("au2", vec![by(vec![GithubAuthor::Member])], t0);
        let mut rig = Rig::new(vec![writers, members], 0);
        rig.io.writers.lock().unwrap().extend([("mara".to_string(), false), ("rex".to_string(), false), ("wade".to_string(), true)]);
        rig.round(false).await;
        rig.io.finds(
            "acme/app",
            vec![
                change(1, t0 + MIN).author("mara", GithubAssociation::Member),
                change(2, t0 + 2 * MIN).author("rex", GithubAssociation::Collaborator),
                change(3, t0 + 3 * MIN).author("wade", GithubAssociation::Member),
                change(4, t0 + 4 * MIN).author("erin", GithubAssociation::Owner),
            ],
        );
        rig.round(false).await;
        let mut started: Vec<_> = rig.io.started().into_iter().map(|(id, runs, _)| (id, runs.into_iter().map(|(n, _)| n).collect::<Vec<_>>())).collect();
        started.sort();
        assert_eq!(
            started,
            [("au1".to_string(), vec![3]), ("au2".to_string(), vec![1, 3])],
            "a member without write access and a read collaborator start no write-access run; GitHub not saying (erin) is no"
        );
        assert_eq!(*rig.io.asked_access.lock().unwrap(), ["mara", "rex", "wade", "erin"]);
        let error = rig.watches("au1")[0].error.clone().unwrap_or_default();
        assert!(error.starts_with("Couldn't read erin's access to acme/app:"), "{error}");
        assert_eq!(rig.watches("au2")[0].error, None, "a trigger by association needs no lookup");
        // Without a trigger that takes people with write access, nobody is asked.
        rig.a.data.lock().unwrap().automations.retain(|a| a.id == "au2");
        rig.io.finds("acme/app", vec![change(5, t0 + 5 * MIN).author("nina", GithubAssociation::Member)]);
        rig.round(false).await;
        assert_eq!(rig.io.asked_access.lock().unwrap().len(), 4);
        assert_eq!(rig.io.started().len(), 1);
    }

    /// While gh can't say which account it is signed in with, the changes for automations that
    /// filter on `@me` wait in the watch (on disk), and only theirs: the others' runs start now.
    /// Once gh can say, the held changes are matched, and run where they match.
    #[tokio::test]
    async fn an_unknown_me_holds_back_only_the_automations_that_use_it() {
        let t0 = now_ms() - 5 * MIN;
        let mine = automation("au1", vec![pulls("acme/app", vec![A::ReviewRequested], vec![reviewer_me()])], t0);
        let anyone = automation("au2", vec![pulls("acme/app", vec![A::Opened], vec![])], t0);
        let mut rig = Rig::new(vec![mine, anyone], 0);
        rig.round(false).await;
        rig.io.finds("acme/app", vec![change(5, t0 + MIN)]);
        rig.round(false).await;
        let started: Vec<_> = rig.io.started().into_iter().map(|(id, runs, _)| (id, runs)).collect();
        assert_eq!(started, [("au2".to_string(), vec![(5, AutomationTrigger::Github)])], "the automation without @me runs at once");
        let held = rig.a.watches.get("acme/app").unwrap().held;
        assert_eq!(held.iter().map(|h| h.hit.event().number).collect::<Vec<_>>(), [Some(5)]);
        assert_eq!(rig.watches("au1")[0].error.as_deref(), Some(ME_UNKNOWN), "the automation that waits says why");
        assert_eq!(rig.watches("au2")[0].error, None);
        assert!(std::fs::read_to_string(&rig.a.watches.path).unwrap().contains("\"held\""), "held on disk: a restart keeps them");
        // Still unknown: they keep waiting, a newer one joins them.
        rig.io.finds("acme/app", vec![change(6, t0 + 2 * MIN)]);
        rig.round(false).await;
        assert_eq!(rig.io.started().len(), 1, "au2 runs #6");
        assert_eq!(rig.a.watches.get("acme/app").unwrap().held.len(), 2);
        // gh says: the held changes run for the automation that waited, oldest first.
        *rig.io.me.lock().unwrap() = Some("octocat".into());
        rig.round(false).await;
        let started: Vec<_> = rig.io.started().into_iter().map(|(id, runs, _)| (id, runs)).collect();
        assert_eq!(started, [("au1".to_string(), vec![(5, AutomationTrigger::Github), (6, AutomationTrigger::Github)])]);
        assert!(rig.a.watches.get("acme/app").unwrap().held.is_empty());
        assert_eq!(rig.watches("au1")[0].error, None);
    }

    /// A save or a delete wakes the watch for what has no watch yet: a repository without one, or a
    /// kind a trigger listens to now; the rest waits for the next full round.
    #[tokio::test]
    async fn a_woken_round_checks_only_what_has_no_watch_yet() {
        let t0 = now_ms() - 5 * MIN;
        let issues =
            AutomationTriggerSpec::Github { repo: Some("acme/app".into()), event: GithubEvent::Issue, actions: vec![], filters: vec![], authors: vec![] };
        let mut rig = Rig::new(vec![automation("au1", vec![pulls("acme/app", vec![], vec![]), pulls("acme/lib", vec![], vec![])], t0)], 0);
        rig.round(false).await;
        assert_eq!(rig.io.checked(), ["acme/app", "acme/lib"]);
        rig.round(true).await;
        assert_eq!(rig.io.checked().len(), 2, "nothing new to watch");
        rig.a.data.lock().unwrap().automations[0].triggers.push(issues);
        rig.round(true).await;
        let last = rig.io.checked.lock().unwrap().last().cloned().unwrap();
        assert_eq!((last.0.as_str(), last.1), ("acme/app", Kinds { pulls: true, issues: true, releases: false }), "issues: a baseline now");
        assert_eq!(rig.io.checked().len(), 3);
    }

    /// Pausing an automation drops the watches nothing else needs, on disk too, and checks
    /// nothing there; a repository whose host's rate limit is used up waits until it resets.
    #[tokio::test]
    async fn paused_and_rate_limited_watches_check_nothing() {
        let t0 = now_ms() - 5 * MIN;
        let mut rig = Rig::new(
            vec![
                automation("au1", vec![pulls("acme/app", vec![], vec![]), pulls("ghe.example.com/team/app", vec![], vec![])], t0),
                automation("au2", vec![pulls("acme/lib", vec![], vec![])], t0),
            ],
            0,
        );
        rig.round(false).await;
        assert_eq!(rig.io.checked().len(), 3);
        rig.a.data.lock().unwrap().automations[1].enabled = false;
        let mut limited = rig.a.watches.get("acme/app").unwrap();
        limited.retry_at = Some(now_ms() + 30 * MIN);
        rig.a.watches.set("acme/app", limited);
        rig.round(false).await;
        assert_eq!(&rig.io.checked()[3..], ["ghe.example.com/team/app"], "github.com waits for its rate limit; acme/lib is paused");
        assert!(rig.a.watches.get("acme/lib").is_none());
        assert!(on_disk(&std::fs::read_to_string(&rig.a.watches.path).unwrap(), "acme/lib").is_none(), "dropped on disk too");
    }

    /// Saving arms the triggers on GitHub's clock: with the host's 10 minutes fast, a change GitHub
    /// made a minute after the save runs, and one a minute before it doesn't.
    #[tokio::test]
    async fn saving_arms_the_triggers_on_githubs_clock() {
        let fast = 10 * MIN;
        let saved = now_ms() - 3 * MIN;
        let mut rig = Rig::new(vec![automation("au1", vec![pulls("acme/app", vec![], vec![])], saved)], -fast);
        rig.round(false).await;
        let on_github = saved - fast;
        rig.io.finds("acme/app", vec![change(1, on_github - MIN), change(2, on_github + MIN)]);
        rig.round(false).await;
        let started: Vec<_> = rig.io.started().into_iter().map(|(id, runs, _)| (id, runs)).collect();
        assert_eq!(started, [("au1".to_string(), vec![(2, AutomationTrigger::Github)])]);
        let a = rig.a.data.lock().unwrap().get("au1").cloned().unwrap();
        assert_eq!(due(Some(a.clone()), on_github + MIN, -fast), Due::Run(a.clone()));
        assert_eq!(due(Some(a.clone()), on_github - MIN, -fast), Due::Skip, "a save after the change armed it anew");
        assert_eq!(due(Some(Automation { enabled: false, ..a }), on_github + MIN, -fast), Due::Stop);
        assert_eq!(due(None, on_github + MIN, -fast), Due::Stop, "deleted");
    }

    /// A GitHub change starts each enabled automation one of whose triggers on that repository
    /// takes it, once even when several of its triggers do, and only when it came after the
    /// automation was saved. Late changes run as catch-up where that is on, and pass elsewhere.
    #[test]
    fn github_changes_start_armed_matching_runs() {
        use AutomationTrigger as T;
        let t0: Millis = 1_767_225_600_000;
        // `github::matches` stand-in: the trigger's actions (any when it lists none) against the change's.
        let matches = |t: github::TriggerRef<'_>, hit: &Hit| t.actions.is_empty() || hit.actions.iter().any(|a| t.actions.contains(a));
        let all = [
            automation("au1", vec![pulls("acme/app", vec![A::ReadyForReview], vec![]), pulls("acme/app", vec![A::ReadyForReview, A::Opened], vec![])], t0),
            Automation { catch_up: true, ..automation("au2", vec![pulls("acme/app", vec![], vec![])], t0) },
            automation("au3", vec![pulls("acme/lib", vec![], vec![])], t0),
            Automation { enabled: false, ..automation("au4", vec![pulls("acme/app", vec![], vec![])], t0) },
        ];
        let hits = [
            Hit::sample("acme/app", 12, vec![A::ReadyForReview], t0 + 2_000),
            Hit::sample("acme/app", 11, vec![A::Synchronize], t0 + 1_000),
            Hit::sample("acme/app", 10, vec![A::ReadyForReview], t0 - 1_000),
        ];
        let picked = |trigger: T, skew: Millis| -> Vec<(String, Vec<(Millis, T)>)> {
            let changes: Vec<(Hit, T)> = hits.iter().map(|h| (h.clone(), trigger)).collect();
            let runs = select(&all, Forge::Github, "acme/app", &changes, skew, matches);
            runs.into_iter().map(|(a, runs)| (a.id, runs.into_iter().map(|(h, t)| (h.at, t)).collect())).collect()
        };
        assert_eq!(
            picked(T::Github, 0),
            [("au1".to_string(), vec![(t0 + 2_000, T::Github)]), ("au2".to_string(), vec![(t0 + 1_000, T::Github), (t0 + 2_000, T::Github)])],
            "one run per change, oldest first; the change from before they were saved starts none"
        );
        assert_eq!(picked(T::CatchUp, 0), [("au2".to_string(), vec![(t0 + 1_000, T::CatchUp), (t0 + 2_000, T::CatchUp)])], "late: catch-up runs them");
        assert_eq!(picked(T::Github, -1_500).len(), 2, "on GitHub's clock the save was earlier: #10 is after it");
        assert_eq!(picked(T::Github, -1_500)[1].1.len(), 3);
    }

    /// The watch's own file: written off-lock, read back; without one, the watches
    /// `automations.json` held move there.
    #[tokio::test]
    async fn the_watch_has_a_file_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("github-watch.json");
        let legacy: BTreeMap<String, serde_json::Value> =
            [("acme/app".to_string(), serde_json::json!({ "checkedAt": 5, "pulls": { "newest": 7, "items": [] } }))].into();
        let moved = Watches::load(Forge::Github, path.clone(), &legacy);
        assert_eq!(moved.get("acme/app").map(|w| w.kinds()), Some(Kinds::of(GithubEvent::PullRequest)));
        assert!(path.exists(), "written at once");
        let again = Watches::load(Forge::Github, path.clone(), &BTreeMap::new());
        assert_eq!(again.get("acme/app"), moved.get("acme/app"), "the file wins");
        again.set("acme/lib", RepoWatch::sample(Kinds::of(GithubEvent::Release), 9, 0).public_as(true));
        again.persist().await;
        let back = Watches::load(Forge::Github, path.clone(), &BTreeMap::new());
        assert_eq!(back.get("acme/lib").and_then(|w| w.public()), Some(true));
        assert!(!std::fs::read_to_string(&path).unwrap().contains('\n'), "compact");
        std::fs::write(&path, b"{nope").unwrap();
        assert!(Watches::load(Forge::Github, path.clone(), &legacy).get("acme/app").is_none(), "unreadable: set aside, start over");
    }

    /// An automation's watches: its repositories once each, how the checks of the kinds its
    /// triggers listen to went (another automation's failing kind is not its business), whether
    /// the repository is public.
    #[test]
    fn an_automation_sees_the_checks_of_what_it_listens_to() {
        let dir = tempfile::tempdir().unwrap();
        let watches = Watches::load(Forge::Github, dir.path().join("github-watch.json"), &BTreeMap::new());
        let both = Kinds::of(GithubEvent::PullRequest).union(Kinds::of(GithubEvent::Issue));
        let off = "gh failed: Issues are disabled for this repo (HTTP 410).";
        watches.set("acme/app", RepoWatch::sample(both, 5, 0).failing(GithubEvent::Issue, off).public_as(true));
        let issues = AutomationTriggerSpec::Github {
            repo: Some("acme/app".into()),
            event: GithubEvent::Issue,
            actions: vec![],
            filters: vec![],
            authors: vec![tf_proto::GithubAuthor::Owner],
        };
        let prs = automation("au1", vec![pulls("acme/app", vec![], vec![]), pulls("acme/app", vec![A::Opened], vec![]), pulls("acme/lib", vec![], vec![])], 1);
        let watched = watches.of(&prs);
        assert_eq!(
            watched,
            [
                GithubWatch { repo: "acme/app".into(), forge: None, checked_at: Some(5), error: None, public: Some(true) },
                GithubWatch { repo: "acme/lib".into(), forge: None, checked_at: None, error: None, public: None }
            ]
        );
        let both_kinds = automation("au2", vec![pulls("acme/app", vec![], vec![]), issues], 1);
        assert_eq!(watches.of(&both_kinds)[0].error.as_deref(), Some(format!("Issues: {off}").as_str()));
    }

    /// A GitLab merge request trigger on `repo` taking developers and up.
    fn merge_requests(repo: &str) -> AutomationTriggerSpec {
        AutomationTriggerSpec::Gitlab {
            repo: Some(repo.into()),
            event: GithubEvent::PullRequest,
            actions: vec![],
            filters: vec![],
            authors: vec![GitlabAccess::Owner, GitlabAccess::Maintainer, GitlabAccess::Developer],
        }
    }

    /// A GitLab merge request change at `at` by an author with `access` in the project.
    fn mr(number: u32, at: Millis, access: Option<GitlabAccess>) -> Hit {
        let mut hit = Hit::sample("acme/app", number, vec![A::Opened], at);
        hit.forge = Forge::Gitlab;
        hit.item.association = None;
        hit.item.access = access;
        hit
    }

    /// GitLab triggers have a watch of their own (`gitlab-watch.json`, its own round): a GitLab
    /// project and a GitHub repository of the same name never mix, a merge request by a developer
    /// starts the automation as `gitlab` once its watch is on disk, one by someone who is not a
    /// member starts nothing, and the automation sees both watches, GitLab's marked as such.
    #[tokio::test]
    async fn gitlab_triggers_have_a_watch_of_their_own() {
        let t0 = now_ms() - 5 * MIN;
        let mixed = automation("au1", vec![pulls("acme/app", vec![], vec![]), merge_requests("acme/app")], t0);
        let mut rig = Rig::new(vec![mixed], 0);
        rig.a.round(&rig.io, Forge::Gitlab, false, &mut rig.written).await;
        assert_eq!(rig.io.checked(), ["acme/app"], "a baseline of the GitLab project alone");
        assert!(rig.a.watches_of(Forge::Github).get("acme/app").is_none(), "the GitHub repository of that name has no watch yet");
        rig.io.finds("gitlab:acme/app", vec![mr(7, t0 + MIN, Some(GitlabAccess::Developer)), mr(8, t0 + 2 * MIN, Some(GitlabAccess::None)), mr(9, t0 + 3 * MIN, None)]);
        rig.io.finds("acme/app", vec![change(3, t0 + MIN)]);
        rig.a.round(&rig.io, Forge::Gitlab, false, &mut rig.written).await;
        let started = rig.io.started();
        let [(id, runs, file)] = started.as_slice() else { panic!("{started:?}") };
        assert_eq!((id.as_str(), runs.as_slice()), ("au1", [(7, AutomationTrigger::Gitlab)].as_slice()), "a stranger's merge request (or one whose author's role is unknown) starts nothing");
        assert!(on_disk(file, "acme/app").is_some(), "the GitLab watch is on disk before its runs start");
        assert!(rig.io.found.lock().unwrap().get("acme/app").is_some_and(|q| q.len() == 1), "GitHub's change waits for the GitHub round");
        let watches = rig.watches_all("au1");
        assert_eq!(watches.iter().map(|w| (w.repo.as_str(), w.forge)).collect::<Vec<_>>(), [("acme/app", None), ("acme/app", Some(Forge::Gitlab))]);
    }
}
