//! Agents on omp's default model (architecture §3.25 "The default model", hosts ≥ 0.10.1). An agent
//! launched without a model gets omp's default one and follows it: whatever starts it again (a
//! newer omp, Continue, Resume, herdr's restore) starts it on the default omp has by then, and a
//! message that finds it idle moves its session onto a changed default first. A model picked for
//! its session (TeleFlock's model menu, omp's `/model`) stays, and so does a thinking level.
//!
//! * [`Follows`]: what such an agent was put on. Kept with its card's record
//!   (`ParkedRecord.follows`: the ledger while it lives, `state.json` once it is parked), so it
//!   goes where its omp session goes. An agent without it (launched on a model, or before 0.10.1)
//!   stays on the model it runs;
//! * [`step`]: the pure decision: what a changed default means for what the session runs;
//! * [`read`], [`known`]: the default as omp itself resolves it (`omp config list`), asked again
//!   when one of its config files changed;
//! * [`again`], [`launched`]: a launch of the agent again. [`next`], [`Switch`]: the message to an
//!   idle one (`fresh::restart_first`). [`pending`]: its card (`OmpInfo.newDefault`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tracing::{info, warn};

use tf_proto::methods::{AgentSpec, ModelCatalog};
use tf_proto::model::{ActivityKind, Agent, LinkState, ModelRef, NewDefault, OmpMode, ThinkingLevel};
use tf_proto::{ApiError, Millis};

use super::ledger::{self, Entry};
use super::{lock, own_launch, runs, session_file};
use crate::agentcfg::{AgentOmp, Store};
use crate::ops::agent::{check_model, level_str};
use crate::ops::Ctx;
use crate::paths::Paths;
use crate::refusal::{catalog, short_name, split_level};
use crate::state::persist::ParkedRecord;
use crate::util::now_ms;

/// omp's name for its default model wherever it takes one (`--model`, the bridge's `setModel`).
const DEFAULT_ROLE: &str = "@default";
/// A default omp would not switch a session to is not tried on it again for this long.
const REFUSED_PAUSE_MS: Millis = 10 * 60_000;
/// A launch or a message waits this long for omp to say its default, then goes by the last answer.
const ASK_WAIT: Duration = Duration::from_secs(5);
/// omp is asked again this long after it could not say its default.
const ASK_AGAIN: Duration = Duration::from_secs(60);
/// A model omp did not list is looked up again after this long.
const LOOK_AGAIN: Duration = Duration::from_secs(5 * 60);
/// A config file written less than this ago may be half written: omp moves one it cannot parse
/// aside when it starts.
const SETTLE: Duration = if cfg!(test) { Duration::ZERO } else { Duration::from_secs(1) };
/// omp's settings of one folder (relative to it), which count for an agent working right there.
const PROJECT_FILES: [&str; 2] = [".omp/config.yml", ".omp/settings.json"];

// ───────────────────────────── the default ─────────────────────────────

/// What omp starts a session on that was given no model.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OmpDefault {
    /// omp's `default` role without its `:<thinking level>`. `None`: not set, omp picks a model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The role's thinking level, else omp's `defaultThinkingLevel`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<ThinkingLevel>,
    /// The role decides the level (`thinking` is `None` when only omp can tell which). Otherwise a
    /// model's own default level outranks `thinking`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub leveled: bool,
}

impl OmpDefault {
    /// From omp's settings (`value`: a setting's value, `Null` when unset), read as omp reads them
    /// for a new session: the default model preset's roles and level (omp ≥ 19.6.1) come first.
    fn of(value: impl Fn(&str) -> Value) -> OmpDefault {
        let presets = value("modelPresets");
        let (roles, preset) = crate::ops::host::with_preset(value("modelRoles"), &value("modelPreset"), &presets);
        let level = |v: &Value| serde_json::from_value(v.clone()).ok();
        let thinking = preset
            .and_then(|name| level(&presets[name.as_str()]["defaultThinkingLevel"]))
            .or_else(|| level(&value("defaultThinkingLevel")));
        let Some(role) = roles.get("default").and_then(Value::as_str).map(str::trim).filter(|r| !r.is_empty()) else {
            return OmpDefault { model: None, thinking, leveled: false };
        };
        match split_level(role) {
            (model, Some(l)) if is_exact(model) => OmpDefault { model: Some(model.to_owned()), thinking: Some(l), leveled: true },
            (model, None) if is_exact(model) => OmpDefault { model: Some(model.to_owned()), thinking, leveled: false },
            // A list of models, a pattern, another role: omp picks the model, and the level with it.
            _ => OmpDefault { model: Some(role.to_owned()), thinking: None, leveled: true },
        }
    }

    /// The model, when the role names exactly one.
    fn exact(&self) -> Option<&str> {
        self.model.as_deref().filter(|m| is_exact(m))
    }

    /// What a launch or a switch asks omp for.
    fn selector(&self) -> String {
        self.exact().unwrap_or(DEFAULT_ROLE).to_owned()
    }
}

/// `provider/id` of one model: no list, no pattern, no role (`@slow`, omp's older `pi/slow`).
fn is_exact(model: &str) -> bool {
    check_model(model).is_ok() && !model.starts_with('@') && !model.starts_with("pi/") && !model.contains([',', '*', '?'])
}

fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

// ───────────────────────────── following it ─────────────────────────────

/// An agent on omp's default model: what it was put on last.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Follows {
    /// The default omp had then (`None`: omp had not said yet).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<OmpDefault>,
    /// What its session runs of it, `provider/id` and the thinking level omp made of it, from the
    /// first time it was seen live since (`None`: not yet).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<ThinkingLevel>,
    /// Its thinking level was chosen for it, so the default's does not replace it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub own_thinking: bool,
}

/// What a session runs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Runs {
    /// `provider/id`.
    pub model: Option<String>,
    pub thinking: Option<ThinkingLevel>,
}

impl Runs {
    fn new(model: Option<&ModelRef>, thinking: Option<ThinkingLevel>) -> Runs {
        Runs { model: model.map(|m| format!("{}/{}", m.provider, m.id)), thinking }
    }

    pub(super) fn of(a: &Agent) -> Runs {
        let o = a.omp.as_ref();
        Runs::new(o.and_then(|o| o.model.as_ref()), o.and_then(|o| o.thinking))
    }
}

/// What omp's new default changes for a session that follows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Move {
    /// The model to put it on (`provider/id`, or [`DEFAULT_ROLE`] when only omp can tell which that
    /// is). `None`: it runs that already.
    pub model: Option<String>,
    /// The thinking level to put it on. `None`: it keeps the one it has.
    pub thinking: Option<ThinkingLevel>,
    /// Its record once that is done.
    after: Follows,
}

impl Move {
    /// The session runs what the new default asks for as it is.
    fn is_empty(&self) -> bool {
        self.model.is_none() && self.thinking.is_none()
    }
}

impl Follows {
    /// A launch of `spec` follows omp's default: it names no model, or the default by its role, and
    /// the agent has no default model of its own.
    pub(super) fn at_launch(spec: &AgentSpec) -> Option<Follows> {
        let on_default = spec.model.as_deref().is_none_or(|m| m.trim() == DEFAULT_ROLE) && !AgentOmp::of(spec).sets_default();
        on_default.then(|| Follows { own_thinking: spec.thinking.is_some(), ..Default::default() })
    }

    /// The session runs the default it was put on, or the one omp has now (`cur`): no other model
    /// was picked for it.
    fn holds(&self, now: &Runs, cur: Option<&OmpDefault>) -> bool {
        let Some(model) = now.model.as_deref() else { return false };
        self.model.as_deref().is_none_or(|got| same(got, model)) || cur.and_then(OmpDefault::exact).is_some_and(|d| same(d, model))
    }

    /// omp picks its thinking level turn by turn, as its default says: what it shows is one turn's.
    fn auto(&self) -> bool {
        !self.own_thinking && self.default.as_ref().is_some_and(|d| d.thinking == Some(ThinkingLevel::Auto))
    }

    /// Its thinking level is its own: chosen at its launch, or changed in the session since.
    fn owns_level(&self, now: &Runs) -> bool {
        self.own_thinking || (self.model.is_some() && !self.auto() && now.thinking.is_some() && now.thinking != self.thinking)
    }

    /// Its session was seen live on `now` while omp's default was `cur`: what it was put on turned
    /// out as this, and a default that asks for nothing else is the one it has.
    fn seen(mut self, now: &Runs, cur: Option<&OmpDefault>) -> Follows {
        if self.model.is_none() && now.model.is_some() {
            self.model = now.model.clone();
            self.thinking = now.thinking;
        }
        match step(&self, now, cur) {
            Some(mv) if mv.is_empty() => mv.after,
            _ => self,
        }
    }
}

/// What omp's default, now `cur`, changes for a session that follows it by `f` and runs `now`.
/// `None`: nothing changed since it was put on it, or another model was picked for it.
pub(super) fn step(f: &Follows, now: &Runs, cur: Option<&OmpDefault>) -> Option<Move> {
    let cur = cur.filter(|c| c.model.is_some())?;
    let was = f.default.as_ref();
    if was == Some(cur) || !f.holds(now, Some(cur)) {
        return None;
    }
    let runs = now.model.as_deref()?;
    let renamed = was.is_none_or(|w| w.model != cur.model);
    let model = match cur.exact() {
        Some(m) => renamed && !same(m, runs),
        // Nobody but omp can tell whether the session runs what the role means now.
        None => renamed && was.is_some(),
    }
    .then(|| cur.selector());
    // A level changed in the session to the very one the new default has is no choice against it.
    let own = f.own_thinking || (f.owns_level(now) && now.thinking != cur.thinking);
    let thinking = cur.thinking.filter(|_| !own).filter(|l| match was {
        _ if cur.leveled && model.is_some() => true,
        Some(_) if cur.leveled => f.auto() || now.thinking != Some(*l),
        // omp's general level: only a session that has it from there gets the new one.
        Some(w) => w.thinking != Some(*l) && (f.auto() || now.thinking == w.thinking),
        None => false,
    });
    let mut after = Follows { default: Some(cur.clone()), own_thinking: own, ..Default::default() };
    if model.is_none() && thinking.is_none() {
        after.model = now.model.clone();
        after.thinking = now.thinking;
    }
    Some(Move { model, thinking, after })
}

/// What a launch of the agent again asks omp for: what its session runs, or what `mv` puts it on. A
/// thinking level only omp knows is left out: `--resume` brings one it picks turn by turn back
/// itself, and a default only it can read has its own.
pub(super) fn relaunch(f: Option<&Follows>, now: Runs, mv: Option<&Move>) -> Runs {
    let auto = f.is_some_and(|f| f.auto() && f.holds(&now, None));
    let with_role = mv.is_some_and(|m| m.model.as_deref() == Some(DEFAULT_ROLE) && !m.after.own_thinking);
    let kept = now.thinking.filter(|_| !auto && !with_role);
    Runs { model: mv.and_then(|m| m.model.clone()).or(now.model), thinking: mv.and_then(|m| m.thinking).or(kept) }
}

/// The same for a card whose session omp never wrote, which starts as a new one: without a model
/// again while it follows omp's default.
pub(super) fn afresh(rec: &ParkedRecord) -> Runs {
    let now = Runs::new(rec.model.as_ref(), rec.thinking);
    match &rec.follows {
        Some(f) if now.model.is_none() || f.holds(&now, None) => Runs { model: None, thinking: now.thinking.filter(|_| f.owns_level(&now)) },
        _ => now,
    }
}

// ───────────────────────────── what omp's default is ─────────────────────────────

/// What decides omp's default for an agent: omp's own config, its folder's when it has one, and
/// TeleFlock's overlay.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Source {
    project: Option<PathBuf>,
    overlay: PathBuf,
}

/// Size and time of each of its files (`None`: not there).
type Stamp = Vec<Option<(u64, SystemTime)>>;

impl Source {
    fn of(paths: &Paths, cwd: Option<&str>) -> Source {
        let project = cwd.map(Path::new).filter(|d| PROJECT_FILES.iter().any(|f| d.join(f).is_file())).map(Path::to_owned);
        Source { project, overlay: paths.overlay.clone() }
    }

    fn stamp(&self) -> Stamp {
        let of = |f: PathBuf| std::fs::metadata(f).ok().and_then(|m| Some((m.len(), m.modified().ok()?)));
        let agent_dir = crate::ops::host::omp_agent_dir();
        let own = ["config.yml", "config.yaml"].map(|f| of(agent_dir.join(f)));
        let project = self.project.iter().flat_map(|p| PROJECT_FILES.map(|f| of(p.join(f))));
        own.into_iter().chain(project).chain([of(self.overlay.clone())]).collect()
    }
}

/// omp's answer, and the files it was read from.
struct Read {
    stamp: Stamp,
    at: Instant,
    /// `None`: omp could not say.
    default: Option<OmpDefault>,
}

static READ: LazyLock<Mutex<HashMap<Source, Read>>> = LazyLock::new(Default::default);
/// One omp at a time is asked.
static ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// omp's last answer for `src`, and whether it still stands (its files are as they were).
fn last(src: &Source) -> (Option<OmpDefault>, bool) {
    let stamp = src.stamp();
    match lock(&READ).get(src) {
        Some(r) => (r.default.clone(), r.stamp == stamp && (r.default.is_some() || r.at.elapsed() < ASK_AGAIN)),
        None => (None, false),
    }
}

/// omp's default now for an agent working in `cwd` (`None`: omp could not say).
async fn read(paths: &Paths, cwd: Option<&str>) -> Option<OmpDefault> {
    let src = Source::of(paths, cwd);
    if let (default, true) = last(&src) {
        return default;
    }
    let asked = async {
        let _one = ASKING.lock().await;
        match last(&src) {
            // Another caller asked meanwhile.
            (default, true) => default,
            _ => ask_again(&src).await,
        }
    };
    tokio::time::timeout(ASK_WAIT, asked).await.unwrap_or_else(|_| last(&src).0)
}

/// omp's default as it last said it, at once: a changed config is read behind this and shows in a
/// later call.
pub(super) fn known(paths: &Paths, cwd: Option<&str>) -> Option<OmpDefault> {
    let src = Source::of(paths, cwd);
    let (default, stands) = last(&src);
    if !stands
        && let Ok(rt) = tokio::runtime::Handle::try_current()
        && let Ok(one) = ASKING.try_lock()
    {
        rt.spawn(async move {
            ask_again(&src).await;
            drop(one);
        });
    }
    default
}

async fn ask_again(src: &Source) -> Option<OmpDefault> {
    let newest = src.stamp().into_iter().flatten().map(|(_, at)| at).max();
    if let Some(age) = newest.and_then(|at| at.elapsed().ok()).filter(|age| *age < SETTLE) {
        tokio::time::sleep(SETTLE - age).await;
    }
    let stamp = src.stamp();
    let said = ask(src).await;
    let mut answers = lock(&READ);
    if let Err(e) = &said
        && answers.get(src).is_none_or(|r| r.default.is_some())
    {
        warn!("omp does not say its default model, so agents that follow it stay on the one they run: {e}");
    }
    let default = said.ok();
    answers.insert(src.clone(), Read { stamp, at: Instant::now(), default: default.clone() });
    default
}

/// Asks omp (`omp config list`: no session, no request).
#[cfg(not(test))]
async fn ask(src: &Source) -> Result<OmpDefault, String> {
    let bin = crate::ops::host::omp_bin().ok_or("omp is not installed")?;
    let cwd = src.project.clone().unwrap_or_else(std::env::temp_dir);
    let overlay = src.overlay.is_file().then(|| src.overlay.display().to_string());
    let mut args = vec!["config", "list", "--json"];
    args.extend(overlay.iter().flat_map(|o| ["--config", o.as_str()]));
    let settings = match list(&bin, &args, &cwd).await {
        // omp before 19.3.0 takes no overlay here; TeleFlock's own sets no model.
        Err(_) if overlay.is_some() => list(&bin, &args[..3], &cwd).await?,
        said => said?,
    };
    Ok(OmpDefault::of(|key| settings[key]["value"].clone()))
}

#[cfg(not(test))]
async fn list(bin: &Path, args: &[&str], cwd: &Path) -> Result<Value, String> {
    let out = crate::ops::host::run_omp(bin, args, Some(cwd), &[("NO_COLOR", "1")], None, Duration::from_secs(20)).await.map_err(|e| e.to_string())?;
    if !out.ok() {
        return Err(crate::ops::host::omp_message(&out));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

/// Unit tests start no omp: the test says it ([`omp_says`]).
#[cfg(test)]
async fn ask(src: &Source) -> Result<OmpDefault, String> {
    lock(&SAID).get(&src.overlay).cloned().ok_or_else(|| "the test does not say".to_owned())
}

#[cfg(test)]
static SAID: LazyLock<Mutex<HashMap<PathBuf, OmpDefault>>> = LazyLock::new(Default::default);

/// Unit tests: `role` (`provider/id[:level]`) is omp's default from here on, for the hostd of `paths`.
#[cfg(test)]
pub(crate) async fn omp_says(paths: &Paths, role: &str) {
    let default = OmpDefault::of(|key| if key == "modelRoles" { serde_json::json!({ "default": role }) } else { Value::Null });
    lock(&SAID).insert(paths.overlay.clone(), default);
    lock(&READ).retain(|src, _| src.overlay != paths.overlay);
    read(paths, None).await;
}

/// omp's model catalog. (Unit tests start no omp.)
async fn models() -> Option<ModelCatalog> {
    if cfg!(test) { None } else { catalog().await }
}

/// Models omp did not list when it was last asked, and when that was.
static MISSING: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);

/// omp here can run `model`: it is in its catalog (the models of the providers it is signed in to).
/// Started on one it cannot run, omp has no model at all. A catalog omp does not tell counts as yes.
async fn runnable(model: &str) -> bool {
    if !is_exact(model) {
        return true;
    }
    if lock(&MISSING).get(model).is_some_and(|at| at.elapsed() < LOOK_AGAIN) {
        return false;
    }
    let lists = |c: ModelCatalog| c.models.iter().any(|m| same(&format!("{}/{}", m.provider, m.id), model));
    if models().await.is_none_or(lists) {
        return true;
    }
    // The catalog is kept for minutes, and the default just changed: its provider may be new too.
    crate::ops::host::invalidate_models().await;
    let there = models().await.is_none_or(lists);
    if !there {
        warn!(%model, "omp's default model is not available here: agents that follow it start again on the one they run");
        lock(&MISSING).insert(model.to_owned(), Instant::now());
    }
    there
}

/// `mv` for an omp about to start: `None` when omp could not run the new default.
pub(super) async fn startable(mv: Option<Move>) -> Option<Move> {
    let mv = mv?;
    match &mv.model {
        Some(m) if !runnable(m).await => None,
        _ => Some(mv),
    }
}

// ───────────────────────────── the record ─────────────────────────────

/// What agents that were just launched again follow, by session file, until the worker has seen
/// them: a parked one has no ledger entry before that.
static HANDED: LazyLock<Mutex<HashMap<String, Follows>>> = LazyLock::new(Default::default);

/// What the live agent `a` follows.
pub(crate) fn follows_of(ctx: &Ctx, a: &Agent) -> Option<Follows> {
    let pid = a.omp.as_ref()?.pid;
    let book = ledger::book(&ctx.paths.home, &ctx.herdr_session);
    let b = ledger::open(&book);
    // Its entry by its session. A session switched a moment ago (`/new`) is the same process's.
    let same_process = |e: &&Entry| own_launch(e, a) || (pid.is_some() && e.pid == pid);
    let e = b.entries.values().find(|e| runs(e, a)).or_else(|| b.entries.get(&a.id).filter(same_process))?;
    e.record.follows.clone()
}

/// Puts `follows` on every entry of session `file` / `session_id`, and saves.
fn put(ctx: &Ctx, file: &str, session_id: Option<&str>, follows: Option<&Follows>) {
    let book = ledger::book(&ctx.paths.home, &ctx.herdr_session);
    let mut b = ledger::open(&book);
    let mut changed = false;
    for e in b.entries.values_mut().filter(|e| e.runs(Some(file), session_id) && e.record.follows.as_ref() != follows) {
        e.record.follows = follows.cloned();
        changed = true;
    }
    if changed {
        b.touch();
        b.save(now_ms(), false, 0);
    }
}

/// What the live agent `a` follows from here on, for its new sighting in the ledger: what its last
/// launch handed over, else what its entry `e` (or `carried`: its session's under another agent
/// id) says; what it runs of it is learned from the live session.
pub(super) fn sighted(a: &Agent, e: &Entry, carried: Option<&Entry>, cur: Option<&OmpDefault>) -> Option<Follows> {
    let handed = session_file(a).and_then(|f| lock(&HANDED).remove(f));
    let follows = handed.or_else(|| e.record.follows.clone()).or_else(|| carried.and_then(|c| c.record.follows.clone()))?;
    let o = a.omp.as_ref()?;
    // Plan mode runs omp's plan role, and an own `default` role stands above omp's.
    let on_it = o.link == LinkState::Live && o.mode == OmpMode::Normal && !e.settings.sets_default();
    Some(if on_it { follows.seen(&Runs::of(a), cur) } else { follows })
}

/// The agent's own omp settings give it a default model of its own.
fn own_default(ctx: &Ctx, agent_id: &str) -> bool {
    let own = Store::new(&ctx.paths).get(&ctx.herdr_session, agent_id).map(|r| r.omp);
    own.or_else(|| super::settings_of(ctx, agent_id).map(|s| s.0)).is_some_and(|o| o.sets_default())
}

/// The user picked a model or a thinking level for the live agent in TeleFlock. Mostly the session
/// itself tells ([`Follows::holds`], [`Follows::owns_level`]); picking again what it runs while a
/// new default waits for it means it stays there.
pub(crate) fn picked(ctx: &Ctx, agent_id: &str, model: Option<&str>, thinking: Option<ThinkingLevel>) {
    let Some(a) = ctx.state.agent(agent_id) else { return };
    let (Some(file), Some(mut f)) = (session_file(&a), follows_of(ctx, &a)) else { return };
    let runs = Runs::of(&a);
    let now = Runs { model: model.map(str::to_owned).or(runs.model), thinking: thinking.or(runs.thinking) };
    let Some(mv) = step(&f, &now, known(&ctx.paths, a.cwd.as_deref()).as_ref()) else { return };
    let sid = a.omp.as_ref().and_then(|o| o.session_id.as_deref());
    if model.is_some() && mv.model.is_some() {
        info!(agent = %agent_id, "its model was picked; it does not follow omp's default model any more");
        put(ctx, file, sid, None);
    } else if thinking.is_some() && mv.thinking.is_some() {
        f.own_thinking = true;
        put(ctx, file, sid, Some(&f));
    }
}

// ───────────────────────────── a launch again ─────────────────────────────

/// A launch of an ended or parked agent again.
pub(crate) struct Again {
    /// What it goes out with.
    pub runs: Runs,
    mv: Option<Move>,
}

/// What the agent of `rec` (its own omp settings are `own`) is launched again with: what it ran, or
/// omp's default now when it follows that and it changed.
pub(crate) async fn again(ctx: &Ctx, rec: &ParkedRecord, own: &AgentOmp) -> Again {
    let now = Runs::new(rec.model.as_ref(), rec.thinking);
    let follows = rec.follows.as_ref();
    let mut mv = None;
    if let Some(f) = follows.filter(|_| !own.sets_default()) {
        mv = step(f, &now, read(&ctx.paths, rec.cwd.as_deref()).await.as_ref());
        mv = startable(mv).await;
    }
    Again { runs: relaunch(follows, now, mv.as_ref()), mv }
}

/// The launch of [`again`] went out as agent `agent_id`, named `name`: what it follows goes with
/// it, and Activity says when omp's default moved it.
pub(crate) async fn launched(ctx: &Ctx, agent_id: &str, name: &str, rec: &ParkedRecord, again: Again) {
    let shown = again.mv.as_ref().and_then(|mv| shown(mv, rec.model.as_ref(), rec.thinking));
    let Some(follows) = again.mv.map(|mv| mv.after).or_else(|| rec.follows.clone()) else { return };
    put(ctx, &rec.session_file, rec.session_id.as_deref(), Some(&follows));
    lock(&HANDED).insert(rec.session_file.clone(), follows);
    if let Some(mut n) = shown {
        n.to.label = models().await.and_then(|c| c.models.into_iter().find(|m| m.provider == n.to.provider && m.id == n.to.id)?.label);
        moved(ctx, agent_id, name, &n, "as it was started again");
    }
}

/// The live agent `a` was started again in place, moved by `mv`.
pub(super) fn restarted(ctx: &Ctx, a: &Agent, mv: &Move) {
    if let Some(file) = session_file(a) {
        put(ctx, file, a.omp.as_ref().and_then(|o| o.session_id.as_deref()), Some(&mv.after));
    }
}

fn moved(ctx: &Ctx, agent_id: &str, name: &str, n: &NewDefault, when: &str) {
    info!(agent = %agent_id, %name, changes = %words(n), "moved onto omp's new default model, {when}");
    ctx.state.record_activity_as(agent_id, name, ActivityKind::ModelChanged, "Moved to omp's new default model".into(), Some(format!("{}, {when}", words(n))));
}

// ───────────────────────────── words ─────────────────────────────

/// What `mv` changes for a session on `model` and `thinking`, for the app. `None`: nothing, or
/// nobody but omp can tell.
fn shown(mv: &Move, model: Option<&ModelRef>, thinking: Option<ThinkingLevel>) -> Option<NewDefault> {
    let from = model?.clone();
    let to = match mv.model.as_deref() {
        Some(DEFAULT_ROLE) => return None,
        Some(m) => {
            let (provider, id) = m.split_once('/')?;
            ModelRef { provider: provider.to_owned(), id: id.to_owned(), label: None }
        }
        None => from.clone(),
    };
    let thinking_to = mv.thinking.filter(|l| Some(*l) != thinking);
    if mv.model.is_none() && thinking_to.is_none() {
        return None;
    }
    Some(NewDefault { from, to, thinking_from: thinking_to.and(thinking), thinking_to })
}

/// The same for the live agent `a`.
pub(super) fn shown_on(a: &Agent, mv: &Move) -> Option<NewDefault> {
    let o = a.omp.as_ref()?;
    shown(mv, o.model.as_ref(), o.thinking)
}

/// `Opus 5.5 → Opus 5.6, thinking high → max`.
pub(super) fn words(n: &NewDefault) -> String {
    let name = |m: &ModelRef| m.label.as_deref().map(short_name).filter(|l| !l.is_empty()).unwrap_or_else(|| m.id.clone());
    let model = (n.from.provider != n.to.provider || n.from.id != n.to.id).then(|| format!("{} → {}", name(&n.from), name(&n.to)));
    let thinking = n.thinking_to.map(|to| match n.thinking_from {
        Some(from) => format!("thinking {} → {}", level_str(from), level_str(to)),
        None => format!("thinking {}", level_str(to)),
    });
    model.into_iter().chain(thinking).collect::<Vec<_>>().join(", ")
}

// ───────────────────────────── the live agent ─────────────────────────────

/// What omp's default `cur` changes for the live agent `a`, which follows it by `f`.
fn change_for(ctx: &Ctx, a: &Agent, f: &Follows, cur: Option<&OmpDefault>) -> Option<Move> {
    let mv = step(f, &Runs::of(a), cur).filter(|mv| !mv.is_empty())?;
    (!own_default(ctx, &a.id)).then_some(mv)
}

/// What omp's default now changes for the live agent `a`, before the message sent to it.
pub(super) async fn next(ctx: &Ctx, a: &Agent) -> Option<Move> {
    let f = follows_of(ctx, a)?;
    change_for(ctx, a, &f, read(&ctx.paths, a.cwd.as_deref()).await.as_ref())
}

/// The same for its card and its resume command, from what omp said last.
pub(super) fn pending(ctx: &Ctx, a: &Agent) -> Option<Move> {
    let f = follows_of(ctx, a)?;
    change_for(ctx, a, &f, known(&ctx.paths, a.cwd.as_deref()).as_ref())
}

/// Sessions omp would not switch: the default they were to run, and until when they are let be.
static REFUSED: LazyLock<Mutex<HashMap<String, (Follows, Millis)>>> = LazyLock::new(Default::default);

/// The session of the live agent `a`, when its bridge can put it on `mv` now: not in plan mode, and
/// not one omp refused that a moment ago.
pub(super) fn switchable<'a>(ctx: &Ctx, a: &'a Agent, mv: &Move) -> Option<&'a str> {
    let o = a.omp.as_ref().filter(|o| o.link == LinkState::Live && o.mode == OmpMode::Normal)?;
    let sid = o.session_id.as_deref().filter(|sid| ctx.bridge.is_connected(sid))?;
    let refused = lock(&REFUSED).get(sid).is_some_and(|(f, until)| *f == mv.after && now_ms() < *until);
    (!refused).then_some(sid)
}

/// The move of a live agent onto omp's new default, through its bridge.
pub(super) struct Switch {
    agent: Agent,
    session_id: String,
    mv: Move,
}

impl Switch {
    /// `None`: it cannot be moved now ([`switchable`]).
    pub(super) fn of(ctx: &Ctx, agent: Agent, mv: Move) -> Option<Switch> {
        let session_id = switchable(ctx, &agent, &mv)?.to_owned();
        Some(Switch { agent, session_id, mv })
    }

    /// Switches it. Failing leaves it on what it runs, and Activity says so: the message that waits
    /// for this goes to it either way.
    pub(super) async fn run(self, ctx: &Ctx) {
        let (a, sid) = (&self.agent, self.session_id.as_str());
        let done = match (&self.mv.model, self.mv.thinking) {
            (Some(model), thinking) => ctx.bridge.set_model(sid, model, thinking).await,
            (None, Some(level)) => ctx.bridge.set_thinking(sid, level).await,
            (None, None) => return,
        };
        let shown = shown_on(a, &self.mv);
        match done {
            Ok(state) => {
                crate::ops::agent::push_meta_overlay(ctx, sid);
                let now = Runs::new(state.model.as_ref(), state.thinking);
                if let Some(file) = session_file(a) {
                    put(ctx, file, Some(sid), Some(&self.mv.after.clone().seen(&now, None)));
                }
                let from = a.omp.as_ref().and_then(|o| o.model.clone());
                let n = match (shown, from, state.model) {
                    (Some(n), _, runs) => named(n, runs.as_ref()),
                    // Which model the role means only omp could tell.
                    (None, Some(from), Some(to)) => NewDefault { from, to, thinking_from: None, thinking_to: None },
                    _ => return,
                };
                if !words(&n).is_empty() {
                    moved(ctx, &a.id, &a.name, &n, "before your message");
                }
            }
            Err(e) => {
                warn!(agent = %a.id, model = ?self.mv.model, "not moved onto omp's new default model: {e}");
                let now = now_ms();
                {
                    let mut refused = lock(&REFUSED);
                    refused.retain(|_, (_, until)| now < *until);
                    refused.insert(sid.to_owned(), (self.mv.after.clone(), now + REFUSED_PAUSE_MS));
                }
                let what = shown.map(|n| format!("{}: ", words(&n))).unwrap_or_default();
                let detail = format!("{what}{}; your message went to it as it was", ApiError::from(e).message);
                ctx.state.record_activity(&a.id, ActivityKind::Error, "Not moved to omp's new default model".into(), Some(detail));
            }
        }
    }
}

/// `n` with the name omp gives the model it ended on.
pub(super) fn named(mut n: NewDefault, runs: Option<&ModelRef>) -> NewDefault {
    if let Some(m) = runs.filter(|m| same(&m.provider, &n.to.provider) && same(&m.id, &n.to.id)) {
        n.to = m.clone();
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use ThinkingLevel::{Auto, High, Low, Max};

    const OPUS_55: &str = "anthropic/claude-opus-5-5";
    const OPUS_56: &str = "anthropic/claude-opus-5-6";
    const SONNET: &str = "anthropic/claude-sonnet-5-5";

    /// omp's default from its settings, as `omp config list` gives them.
    fn omp(settings: Value) -> OmpDefault {
        OmpDefault::of(|key| settings[key].clone())
    }

    fn default(role: &str) -> OmpDefault {
        omp(json!({ "modelRoles": { "default": role }, "defaultThinkingLevel": "high" }))
    }

    fn runs(model: &str, thinking: ThinkingLevel) -> Runs {
        Runs { model: Some(model.into()), thinking: Some(thinking) }
    }

    fn spec(v: Value) -> AgentSpec {
        let mut spec = json!({ "kind": "omp", "plan": false });
        spec.as_object_mut().unwrap().extend(v.as_object().unwrap().clone());
        serde_json::from_value(spec).unwrap()
    }

    /// An agent launched without a model while omp's default was `role`, seen live on `got`.
    fn launched_on(role: &str, got: &Runs) -> Follows {
        let f = Follows { default: Some(default(role)), ..Follows::at_launch(&spec(json!({}))).unwrap() };
        f.seen(got, Some(&default(role)))
    }

    /// What an agent that runs `now` is started again with once omp's default is `role`.
    fn started_again(f: Option<&Follows>, now: &Runs, role: &str) -> Runs {
        let mv = f.and_then(|f| step(f, now, Some(&default(role))));
        relaunch(f, now.clone(), mv.as_ref())
    }

    #[test]
    fn an_agent_on_the_default_starts_again_on_the_one_omp_has_then() {
        let old = "anthropic/claude-opus-5-5:max";
        let got = runs(OPUS_55, Max);
        let f = launched_on(old, &got);
        assert_eq!(started_again(Some(&f), &got, old), got, "the default is what it was");
        assert_eq!(started_again(Some(&f), &got, "anthropic/claude-opus-5-6:high"), runs(OPUS_56, High), "the new model and its level");
        assert_eq!(started_again(Some(&f), &got, "anthropic/claude-opus-5-5:high"), runs(OPUS_55, High), "only the level changed");
        // Moved, it follows from there.
        let new = "anthropic/claude-opus-5-6:high";
        let moved = step(&f, &got, Some(&default(new))).unwrap().after.seen(&runs(OPUS_56, High), Some(&default(new)));
        assert_eq!(started_again(Some(&moved), &runs(OPUS_56, High), new), runs(OPUS_56, High));
        assert_eq!(started_again(Some(&moved), &runs(OPUS_56, High), "openai/gpt-6:low"), runs("openai/gpt-6", Low));
    }

    #[test]
    fn a_model_somebody_picked_stays() {
        let f = launched_on("anthropic/claude-opus-5-5:max", &runs(OPUS_55, Max));
        let new = "anthropic/claude-opus-5-6:max";
        assert_eq!(started_again(Some(&f), &runs(SONNET, High), new), runs(SONNET, High), "picked in its session");
        assert_eq!(started_again(None, &runs(OPUS_55, Max), new), runs(OPUS_55, Max), "launched on a model, or before there was a record");
        // Moved to the new default by hand (omp's `/model` that also made it the default), it goes on following.
        let by_hand = f.seen(&runs(OPUS_56, Max), Some(&default(new)));
        assert_eq!(started_again(Some(&by_hand), &runs(OPUS_56, Max), "openai/gpt-6:low"), runs("openai/gpt-6", Low));
    }

    #[test]
    fn a_thinking_level_somebody_picked_stays() {
        let f = launched_on("anthropic/claude-opus-5-5:max", &runs(OPUS_55, Max));
        let new = "anthropic/claude-opus-5-6:high";
        let mv = step(&f, &runs(OPUS_55, Low), Some(&default(new))).unwrap();
        assert_eq!(relaunch(Some(&f), runs(OPUS_55, Low), Some(&mv)), runs(OPUS_56, Low), "changed in the session");
        // And through the next change too.
        let moved = mv.after.seen(&runs(OPUS_56, Low), Some(&default(new)));
        assert_eq!(started_again(Some(&moved), &runs(OPUS_56, Low), "openai/gpt-6:max"), runs("openai/gpt-6", Low));
        // Given at the launch, whatever model comes.
        let f = Follows { default: Some(default("anthropic/claude-opus-5-5:max")), ..Follows::at_launch(&spec(json!({ "thinking": "low" }))).unwrap() };
        let f = f.seen(&runs(OPUS_55, Low), Some(&default("anthropic/claude-opus-5-5:max")));
        assert_eq!(started_again(Some(&f), &runs(OPUS_55, Low), new), runs(OPUS_56, Low));
    }

    #[test]
    fn omps_general_level_reaches_the_sessions_that_have_it_from_there() {
        let role = |level: &str| omp(json!({ "modelRoles": { "default": OPUS_55 }, "defaultThinkingLevel": level }));
        let at = |got: ThinkingLevel| Follows { default: Some(role("high")), ..Default::default() }.seen(&runs(OPUS_55, got), Some(&role("high")));
        let mv = step(&at(High), &runs(OPUS_55, High), Some(&role("max"))).unwrap();
        assert_eq!((mv.model, mv.thinking), (None, Some(Max)));
        // The model has a default level of its own, which outranks omp's.
        assert!(step(&at(Low), &runs(OPUS_55, Low), Some(&role("max"))).unwrap().is_empty());
    }

    #[test]
    fn a_level_omp_picks_turn_by_turn_is_left_to_it() {
        let f = launched_on("anthropic/claude-opus-5-5:auto", &runs(OPUS_55, Low));
        let now = runs(OPUS_55, High);
        assert_eq!(started_again(Some(&f), &now, "anthropic/claude-opus-5-5:auto"), Runs { thinking: None, ..now.clone() }, "no --thinking: omp brings `auto` back");
        assert_eq!(started_again(Some(&f), &now, "anthropic/claude-opus-5-6:auto"), runs(OPUS_56, Auto));
        assert_eq!(started_again(Some(&f), &now, "anthropic/claude-opus-5-6:max"), runs(OPUS_56, Max));
    }

    #[test]
    fn a_default_only_omp_can_read_is_left_to_omp() {
        let got = runs(OPUS_55, Max);
        let f = launched_on("anthropic/claude-opus-5-5:max", &got);
        for role in ["opus", "@slow", "pi/slow:high", "anthropic/*", "anthropic/claude-opus-5-6:high,openai/gpt-6:low"] {
            let mv = step(&f, &got, Some(&default(role))).unwrap();
            assert_eq!(relaunch(Some(&f), got.clone(), Some(&mv)), Runs { model: Some("@default".into()), thinking: None }, "{role}: with the level of the role");
            let own = Follows { own_thinking: true, ..f.clone() };
            assert_eq!(started_again(Some(&own), &got, role), runs("@default", Max), "{role}");
            let model = ModelRef { provider: "anthropic".into(), id: "claude-opus-5-5".into(), label: None };
            assert_eq!(shown(&mv, Some(&model), Some(Max)), None, "{role}: nobody can say which model that is");
            // Seen on what omp made of it, it stays there until the role changes again.
            let on = mv.after.seen(&runs(SONNET, High), Some(&default(role)));
            assert_eq!(started_again(Some(&on), &runs(SONNET, High), role), runs(SONNET, High), "{role}");
            assert_eq!(started_again(Some(&on), &runs(SONNET, High), "openai/gpt-6:low"), runs("openai/gpt-6", Low), "{role}");
        }
        // omp has no default, or could not be asked: nothing to move onto.
        assert_eq!(step(&f, &got, Some(&omp(json!({ "defaultThinkingLevel": "low" })))), None);
        assert_eq!(step(&f, &got, None), None);
    }

    #[test]
    fn the_default_is_read_as_omp_reads_it() {
        assert_eq!(default("anthropic/claude-opus-5-6:max"), OmpDefault { model: Some(OPUS_56.into()), thinking: Some(Max), leveled: true });
        assert_eq!(default("ollama/llama3:8b"), OmpDefault { model: Some("ollama/llama3:8b".into()), thinking: Some(High), leveled: false }, "a colon of the model's own");
        // The default model preset stands above the config's own roles.
        let preset = json!({
            "modelRoles": { "default": "anthropic/claude-opus-5-6:max" }, "defaultThinkingLevel": "high", "modelPreset": "cheap",
            "modelPresets": { "cheap": { "modelRoles": { "default": SONNET }, "defaultThinkingLevel": "low" } },
        });
        assert_eq!(omp(preset), OmpDefault { model: Some(SONNET.into()), thinking: Some(Low), leveled: false });
    }

    #[test]
    fn only_a_launch_without_a_model_follows_the_default() {
        for (given, follows) in [
            (json!({}), true),
            (json!({ "thinking": "high" }), true),
            (json!({ "model": "@default" }), true),
            (json!({ "model": OPUS_55 }), false),
            (json!({ "model": "@slow" }), false),
            (json!({ "roleModels": { "default": OPUS_55 } }), false),
            (json!({ "roleModels": { "smol": OPUS_55 } }), true),
        ] {
            assert_eq!(Follows::at_launch(&spec(given.clone())).is_some(), follows, "{given}");
        }
    }

    #[test]
    fn a_card_without_a_session_starts_on_the_default_again() {
        let model = |id: &str| Some(ModelRef { provider: "anthropic".into(), id: id.into(), label: None });
        let mut rec = ParkedRecord {
            model: model("claude-opus-5-5"),
            thinking: Some(Max),
            follows: Some(launched_on("anthropic/claude-opus-5-5:max", &runs(OPUS_55, Max))),
            ..Default::default()
        };
        assert_eq!(afresh(&rec), Runs::default(), "omp picks both");
        rec.thinking = Some(Low);
        assert_eq!(afresh(&rec), Runs { model: None, thinking: Some(Low) }, "its level was changed");
        rec.model = model("claude-sonnet-5-5");
        assert_eq!(afresh(&rec), runs(SONNET, Low), "its model was picked");
        rec.follows = None;
        assert_eq!(afresh(&rec), runs(SONNET, Low));
    }

    #[cfg(unix)]
    mod live {
        use super::*;
        use std::sync::Arc;

        use tf_herdr::{AgentInfo, AgentSession, AgentSessionKind, AgentStatus, Snapshot};
        use tf_proto::methods::{Delivery, PromptParams, SetModelParams};
        use tf_proto::HostMethod;
        use tokio_util::sync::CancellationToken;

        use crate::bridge::fake::{handle, FakeExt};
        use crate::clients::ClientHandle;
        use crate::restart::{fresh, keep_first_prompt, record_first_prompt, LaunchAt, Worker};

        const OLD: &str = "anthropic/claude-opus-5-5:max";
        const NEW: &str = "anthropic/claude-opus-5-6:high";

        /// A hostd with one omp session live on its bridge, in the pane TeleFlock launched it in.
        struct Lab {
            ctx: Arc<Ctx>,
            client: ClientHandle,
            ext: FakeExt,
            sid: String,
            /// Stands in for the omp process: the launch's own only when it started after it.
            process: std::process::Child,
            running: CancellationToken,
            bridge_dir: PathBuf,
            _td: tempfile::TempDir,
        }

        impl Drop for Lab {
            fn drop(&mut self) {
                self.running.cancel();
                let _ = self.process.kill();
                let _ = self.process.wait();
                let _ = std::fs::remove_dir_all(&self.bridge_dir);
            }
        }

        /// The session state a bridge reports.
        fn state(now: &Runs, idle: bool) -> Value {
            let (provider, id) = now.model.as_deref().unwrap().split_once('/').unwrap();
            json!({ "model": { "provider": provider, "id": id }, "thinking": now.thinking, "fast": false, "mode": "normal", "idle": idle,
                    "queue": { "steering": [], "followUp": [] }, "attached": false })
        }

        impl Lab {
            /// The agent `term_a`, launched as `given` while omp's default was [`OLD`], on Opus 5.5 at `max`.
            async fn new(given: Value) -> Lab {
                // Its own herdr session: what runs before a message is registered by session and agent.
                static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                let session = format!("follow-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
                let sid = format!("s-{session}");
                let (bridge, bridge_dir) = handle();
                let td = tempfile::tempdir().unwrap();
                let registry_dir = td.path().join("collab-hosts");
                std::fs::create_dir_all(&registry_dir).unwrap();
                let registry = tf_collab::Registry::with_dir(registry_dir).omp_bin("/nonexistent/omp");
                let persist = crate::state::persist::Persist::load(td.path().join("state.json"));
                let running = CancellationToken::new();
                let omp = crate::omp::OmpHandle::start_with(0, persist.clone(), running.clone(), bridge.clone(), registry).await;
                let board = crate::state::StateHandle::new(&session, persist, omp.clone(), bridge.clone());
                let ctx = Ctx::for_test(&session, td.path(), board, omp.clone(), bridge.clone()).await;
                std::fs::create_dir_all(&ctx.paths.home).unwrap();
                omp_says(&ctx.paths, OLD).await;
                let at = LaunchAt { name: "worker".into(), pane_id: "w1:p1".into(), workspace_id: "w1".into(), cwd: Some("/w".into()) };
                let kept = keep_first_prompt(&ctx, &spec(given), at).await.unwrap();
                record_first_prompt(&ctx, "term_a", kept);

                let process = std::process::Command::new("sleep").arg("120").spawn().unwrap();
                let file = td.path().join("session.jsonl");
                std::fs::write(&file, "").unwrap();
                let mut ext = FakeExt::connect(&bridge).await;
                ext.send(json!({
                    "t": "hello", "v": 2, "reason": "connect", "pid": process.id(), "sessionId": sid, "sessionFile": file,
                    "cwd": "/w", "ompVersion": "19.8.14", "bridgeVersion": "2.10.0", "tui": true,
                    "caps": { "live": 1, "dialogs": true, "prompt": true }, "state": state(&runs(OPUS_55, Max), true),
                }))
                .await;
                // hostd's feed can ask before the hello's `welcome` arrives.
                let mut subscribe = None;
                loop {
                    let line = ext.recv().await;
                    match line["t"].as_str() {
                        Some("welcome") => break,
                        Some("req") => subscribe = Some(line),
                        _ => {}
                    }
                }
                let subscribe = match subscribe {
                    Some(req) => req,
                    None => ext.recv_req().await,
                };
                ext.send(json!({ "t": "resync", "seq": 1, "sessionId": sid, "leafId": null, "lastEntryId": null, "live": { "streaming": false, "frames": [
                    { "t": "state", "state": { "isStreaming": false, "queuedMessageCount": 0, "cwd": "/w", "participants": [] } },
                    { "t": "agents", "agents": [{ "id": "Main", "displayName": "main", "kind": "main", "status": "running" }] },
                ] } }))
                .await;
                ext.ok(&subscribe, json!({})).await;
                until("the bridge serves the session", || omp.session(&sid).is_some_and(|s| s.follow_up_prompts())).await;

                let info = tf_proto::ClientInfo { app: "teleflock-android".into(), version: "0.10.1".into(), platform: "android".into(), device: "phone".into(), features: None };
                let lab = Lab { ctx, client: ClientHandle::new("c1".into(), info), ext, sid, process, running, bridge_dir, _td: td };
                lab.board("term_a").await;
                lab
            }

            /// herdr shows the session's agent as `id`, and the worker looks at the board.
            async fn board(&self, id: &str) {
                let agent = AgentInfo {
                    pane_id: "w1:p1".into(),
                    terminal_id: id.into(),
                    workspace_id: "w1".into(),
                    tab_id: "w1:t1".into(),
                    name: Some("worker".into()),
                    agent: Some("omp".into()),
                    agent_status: AgentStatus::Idle,
                    agent_session: Some(AgentSession { kind: AgentSessionKind::Id, value: self.sid.clone(), ..Default::default() }),
                    cwd: Some("/w".into()),
                    ..Default::default()
                };
                self.ctx.state.rebuild_with(Some(Snapshot { agents: vec![agent], ..Default::default() }));
                Worker::new(self.ctx.clone()).tick().await;
                self.ctx.state.rebuild_with(None);
            }

            /// Its bridge says that the session runs `now`.
            async fn says(&mut self, now: &Runs, idle: bool) {
                self.ext.send(json!({ "t": "event", "event": "state", "sessionId": self.sid, "data": state(now, idle) })).await;
                let ctx = self.ctx.clone();
                until("the session's state", || {
                    ctx.state.rebuild_with(None);
                    let on_board = ctx.state.agent("term_a").is_some_and(|a| Runs::of(&a) == *now);
                    on_board && ctx.bridge.by_session(&self.sid).is_some_and(|b| b.state.idle == idle)
                })
                .await;
            }

            fn agent(&self, id: &str) -> Agent {
                self.ctx.state.agent(id).unwrap()
            }

            fn call(&self, req: HostMethod) -> tokio::task::JoinHandle<Result<Value, ApiError>> {
                let (ctx, client) = (self.ctx.clone(), self.client.clone());
                tokio::spawn(async move { crate::ops::dispatch(&ctx, req, &client).await })
            }

            /// The user sends it a message. What its bridge is asked until omp has the message, its
            /// model ops answered by the session doing what they say (or `refused`).
            async fn send(&mut self, refused: bool) -> Vec<(String, Value)> {
                let sent = self.call(HostMethod::AgentPrompt(PromptParams { agent_id: "term_a".into(), text: "go on".into(), images: vec![], delivery: Delivery::Auto, send_id: None }));
                let mut asked = Vec::new();
                loop {
                    let req = self.ext.recv_req().await;
                    let (op, params) = (req["op"].as_str().unwrap().to_owned(), req["params"].clone());
                    match op.as_str() {
                        "prompt" => {
                            self.ext.ok(&req, json!({ "queued": false })).await;
                            sent.await.unwrap().unwrap();
                            return asked;
                        }
                        "setModel" if !refused => {
                            let now = Runs { model: params["model"].as_str().map(Into::into), thinking: serde_json::from_value(params["thinking"].clone()).unwrap() };
                            self.ext.ok(&req, state(&now, true)).await;
                            self.says(&now, true).await;
                            asked.push((op, params));
                        }
                        _ => {
                            self.ext.send(json!({ "t": "res", "id": req["id"], "ok": false, "error": { "code": "auth_required", "message": "no credentials" } })).await;
                            if op == "setModel" {
                                asked.push((op, params));
                            }
                        }
                    }
                }
            }
        }

        async fn until(what: &str, mut done: impl FnMut() -> bool) {
            for tries in 0.. {
                if done() {
                    return;
                }
                assert!(tries < 1000, "never: {what}");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn the_next_message_moves_an_idle_agent_onto_the_new_default_first() {
            let mut lab = Lab::new(json!({})).await;
            assert_eq!(lab.send(false).await, [], "omp's default is the one it runs");

            omp_says(&lab.ctx.paths, NEW).await;
            lab.board("term_a").await;
            let card = lab.agent("term_a").omp.unwrap().new_default.unwrap();
            assert_eq!((card.from.id.as_str(), card.to.id.as_str(), card.thinking_from, card.thinking_to), ("claude-opus-5-5", "claude-opus-5-6", Some(Max), Some(High)));

            // Not into a turn: that message goes to the model that runs.
            lab.says(&runs(OPUS_55, Max), false).await;
            assert_eq!(lab.send(false).await, []);
            lab.says(&runs(OPUS_55, Max), true).await;

            assert_eq!(lab.send(false).await, [("setModel".to_owned(), json!({ "model": OPUS_56, "thinking": "high" }))]);
            assert_eq!(lab.send(false).await, [], "it is on it now");
            lab.board("term_a").await;
            assert_eq!(lab.agent("term_a").omp.unwrap().new_default, None);

            // A model picked for the session stays, whatever omp's default becomes.
            lab.says(&runs(SONNET, High), true).await;
            omp_says(&lab.ctx.paths, "openai/gpt-6:low").await;
            lab.board("term_a").await;
            assert_eq!(lab.agent("term_a").omp.unwrap().new_default, None);
            assert_eq!(lab.send(false).await, []);
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn an_agent_launched_on_a_model_is_left_on_it() {
            let mut lab = Lab::new(json!({ "model": OPUS_55, "thinking": "max" })).await;
            omp_says(&lab.ctx.paths, NEW).await;
            lab.board("term_a").await;
            assert_eq!(lab.agent("term_a").omp.unwrap().new_default, None);
            assert_eq!(lab.send(false).await, []);
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_default_omp_refuses_does_not_hold_the_message_up_again_and_again() {
            let mut lab = Lab::new(json!({})).await;
            omp_says(&lab.ctx.paths, NEW).await;
            assert_eq!(lab.send(true).await.len(), 1, "tried, refused, and the message went out");
            assert_eq!(lab.send(true).await, []);
            omp_says(&lab.ctx.paths, "openai/gpt-6:low").await;
            assert_eq!(lab.send(false).await.len(), 1, "another default is another try");
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn picking_the_model_it_runs_keeps_it_there() {
            let mut lab = Lab::new(json!({})).await;
            omp_says(&lab.ctx.paths, NEW).await;
            let set = lab.call(HostMethod::AgentSetModel(SetModelParams { agent_id: "term_a".into(), model: OPUS_55.into(), thinking: None }));
            let req = lab.ext.recv_req().await;
            assert_eq!(req["op"], "setModel");
            lab.ext.ok(&req, state(&runs(OPUS_55, Max), true)).await;
            set.await.unwrap().unwrap();
            assert_eq!(lab.send(false).await, []);
        }

        /// herdr gives the agent another id (its pane restored, handed over), it is parked and
        /// resumed, or it ends and is continued: it goes on following, on every path that launches it.
        #[tokio::test(flavor = "multi_thread")]
        async fn following_goes_with_the_session_wherever_it_runs_next() {
            let lab = Lab::new(json!({})).await;
            let put_on = follows_of(&lab.ctx, &lab.agent("term_a")).unwrap();
            assert_eq!(put_on, Follows { default: Some(default(OLD)), model: Some(OPUS_55.into()), thinking: Some(Max), own_thinking: false });
            lab.board("term_b").await;
            let a = lab.agent("term_b");
            assert_eq!(follows_of(&lab.ctx, &a), Some(put_on.clone()));

            omp_says(&lab.ctx.paths, NEW).await;
            // A restart onto a newer omp, and the command herdr restores its pane with.
            let mv = next(&lab.ctx, &a).await;
            let spec = fresh::relaunch_spec(&lab.ctx, &a, mv.as_ref());
            assert_eq!((spec.model.as_deref(), spec.thinking), (Some(OPUS_56), Some(High)));
            let argv = crate::restart::herdr::resume_argv(&lab.ctx.paths, None, "/s/a.jsonl", pending(&lab.ctx, &a).as_ref());
            assert_eq!(argv, ["omp", "--model", OPUS_56, "--thinking", "high", "--resume=/s/a.jsonl"]);

            // Parked: its ledger entry goes, its card keeps what it follows, and a resume moves it.
            let mut rec = crate::state::parked::record_from_agent(&a, 1, 1, None, None).unwrap();
            rec.follows = follows_of(&lab.ctx, &a);
            ledger::open(&ledger::book(&lab.ctx.paths.home, &lab.ctx.herdr_session)).entries.clear();
            let own = AgentOmp { role_models: [("default".to_owned(), SONNET.to_owned())].into(), ..Default::default() };
            assert_eq!(again(&lab.ctx, &rec, &own).await.runs, runs(OPUS_55, Max), "a default model of its own stands above omp's");
            let back = again(&lab.ctx, &rec, &AgentOmp::default()).await;
            assert_eq!(back.runs, runs(OPUS_56, High));
            launched(&lab.ctx, "term_c", "worker", &rec, back).await;
            lab.board("term_c").await;
            let f = follows_of(&lab.ctx, &lab.agent("term_c")).unwrap();
            assert_eq!(f.default, Some(default(NEW)));

            // A default this omp cannot run would leave it without a model.
            lock(&MISSING).insert("acme/not-signed-in".into(), Instant::now());
            omp_says(&lab.ctx.paths, "acme/not-signed-in:high").await;
            assert_eq!(again(&lab.ctx, &rec, &AgentOmp::default()).await.runs, runs(OPUS_55, Max));
        }
    }
}
