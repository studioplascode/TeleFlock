//! The agent tools' methods, an allowlist. Each call is prepared first (its params validated, what
//! it touches looked up, its approval question worded), so a bad call fails before anyone is
//! asked; the policy decides; then it runs on the host's own methods and internals.

use std::path::{Path, PathBuf};
use std::time::Duration;

use jiff::tz::TimeZone;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tf_proto::model::{ActivityKind, Agent, Column};
use tf_proto::{
    AgentSpec, ApiError, Automation, AutomationDraft, AutomationWorktreeMode, ClientInfo, Delivery, HostMethod, Millis, PromptParams, StartTarget, ThinkingLevel,
    UsageParams, UsageView, WorktreeCreateParams,
};

use super::policy::{Allowed, Group};
use super::{text, Caller};
use crate::automations::cron;
use crate::clients::ClientHandle;
use crate::util::{clip, now_ms};

/// What a call answers, and what it leaves behind.
pub struct Reply {
    pub text: String,
    pub details: Value,
    /// An entry on the caller's card in the activity feed.
    pub activity: Option<(ActivityKind, String, String)>,
    /// A notification about the caller's card: title, body.
    pub notify: Option<(String, String)>,
}

impl Reply {
    fn read(text: String, details: Value) -> Self {
        Self { text, details, activity: None, notify: None }
    }
}

/// One prepared call.
pub enum Call {
    Agents { agent: Option<Agent>, state: Option<Column> },
    Message { target: Agent, text: String, follow_up: bool },
    Dispatch(Box<Dispatch>),
    Automations { only: Option<String> },
    Automation(Box<Change>),
    Usage { period: Period, limits: bool },
    Activity { agent: Option<Agent>, limit: usize },
    /// `titled`: the agent gave the title (else it is the caller's name and the message's start).
    Notify { title: String, message: String, titled: bool },
}

/// Where a dispatched agent starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// A new worktree (its branch named like the agent) of the repository.
    Worktree,
    /// The folder itself, no worktree.
    Folder,
    /// A chat: a new folder of its own, no repository.
    Chat,
}

pub struct Dispatch {
    task: String,
    place: Place,
    /// The repository (worktree) or folder; none for a chat.
    dir: Option<PathBuf>,
    /// What the agent is named after (made unique on the board).
    base_name: String,
    base: Option<String>,
    spec: AgentSpec,
}

impl Dispatch {
    fn where_words(&self) -> String {
        let dir = self.dir.as_deref().map(|d| d.display().to_string()).unwrap_or_default();
        match self.place {
            Place::Worktree => format!("in a new worktree of {dir}"),
            Place::Folder => format!("in {dir} itself (no worktree)"),
            Place::Chat => "as a chat (a new folder, no repository)".into(),
        }
    }
}

/// An automation change.
pub struct Change {
    action: Action,
    /// The definition as it stands (all but `create`).
    current: Option<Automation>,
    /// What gets saved (`create`, `update`, `enable`, `disable`).
    draft: Option<AutomationDraft>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Create,
    Update,
    Enable,
    Disable,
    Run,
    Delete,
}

impl Change {
    fn name(&self) -> &str {
        self.draft.as_ref().map(|d| d.name.as_str()).or(self.current.as_ref().map(|a| a.name.as_str())).unwrap_or("?")
    }

    /// `create the automation “Nightly deps”`.
    fn words(&self) -> String {
        let verb = match self.action {
            Action::Create => "create",
            Action::Update => "change",
            Action::Enable => "turn on",
            Action::Disable => "turn off",
            Action::Run => "run now",
            Action::Delete => "delete",
        };
        format!("{verb} the automation “{}”", self.name())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Period {
    Today,
    Yesterday,
    Days(u32),
    Month,
    All,
}

fn args<T: DeserializeOwned>(p: &Value) -> Result<T, ApiError> {
    serde_json::from_value(p.clone()).map_err(|e| ApiError::new("invalid_params", e.to_string()))
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new("invalid_params", msg)
}

fn required(v: Option<String>, what: &str) -> Result<String, ApiError> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).ok_or_else(|| invalid(format!("give `{what}`")))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AgentsArgs {
    agent: Option<String>,
    state: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MessageArgs {
    agent: Option<String>,
    text: Option<String>,
    follow_up: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct DispatchArgs {
    task: Option<String>,
    repo: Option<String>,
    place: Option<String>,
    name: Option<String>,
    base: Option<String>,
    model: Option<String>,
    thinking: Option<ThinkingLevel>,
    plan: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AutomationsArgs {
    automation: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AutomationArgs {
    action: Option<String>,
    automation: Option<String>,
    name: Option<String>,
    schedule: Option<String>,
    prompt: Option<String>,
    cwd: Option<String>,
    worktree: Option<String>,
    model: Option<String>,
    thinking: Option<ThinkingLevel>,
    plan: Option<bool>,
    catch_up: Option<bool>,
    enabled: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct UsageArgs {
    period: Option<String>,
    limits: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ActivityArgs {
    agent: Option<String>,
    limit: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct NotifyArgs {
    message: Option<String>,
    title: Option<String>,
}

/// An agent of the caller's board by id or name (any case).
fn find_agent(c: &Caller, query: &str) -> Result<Agent, ApiError> {
    let q = query.trim();
    let board = c.ctx.state.snapshot();
    let lower = q.to_lowercase();
    if let Some(a) = board.agents.iter().find(|a| a.id == q).or_else(|| board.agents.iter().find(|a| a.name.to_lowercase() == lower)) {
        return Ok(a.clone());
    }
    let names: Vec<&str> = board.agents.iter().map(|a| a.name.as_str()).take(40).collect();
    Err(ApiError::new("not_found", format!("no agent `{q}` on this host's board")).with_hint(if names.is_empty() { "The board has no agents".to_string() } else { format!("Agents: {}", names.join(", ")) }))
}

/// The caller's repository root, else its folder.
async fn caller_dir(c: &Caller) -> Option<PathBuf> {
    let cwd = c.agent.cwd.clone()?;
    match crate::ops::git::repo_top(Path::new(&cwd)).await {
        Ok(Some(top)) => Some(top.root),
        _ => Some(PathBuf::from(cwd)),
    }
}

/// An absolute folder on this host (`~` expanded).
fn host_dir(given: &str) -> Result<PathBuf, ApiError> {
    let path = crate::paths::expand_tilde(given.trim());
    if !path.is_absolute() {
        return Err(invalid(format!("`{given}` is not an absolute path on this host")));
    }
    if !path.is_dir() {
        return Err(ApiError::new("not_found", format!("{} is not a folder on this host", path.display())));
    }
    Ok(path)
}

/// A name for an agent from its task: its first meaningful words, lowercase, joined by `-`.
pub fn task_slug(task: &str) -> String {
    const SKIP: &[&str] = &["a", "an", "the", "to", "of", "in", "on", "for", "and", "or", "with", "please", "can", "you", "could", "would", "it", "is", "be", "this", "that", "into", "from", "at", "by", "then"];
    let words: Vec<String> = task
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_ascii_lowercase)
        .filter(|w| !SKIP.contains(&w.as_str()))
        .take(4)
        .collect();
    let mut slug = String::new();
    for w in words {
        if slug.len() + w.len() + 1 > 28 {
            break;
        }
        if !slug.is_empty() {
            slug.push('-');
        }
        slug.push_str(&w);
    }
    if slug.is_empty() || !slug.starts_with(|c: char| c.is_ascii_lowercase()) { format!("task{}", if slug.is_empty() { String::new() } else { format!("-{slug}") }) } else { slug }
}

fn worktree_mode(s: &str) -> Result<AutomationWorktreeMode, ApiError> {
    match s {
        "per_run" => Ok(AutomationWorktreeMode::PerRun),
        "dedicated" => Ok(AutomationWorktreeMode::Dedicated),
        "in_place" => Ok(AutomationWorktreeMode::InPlace),
        other => Err(invalid(format!("worktree is per_run, dedicated or in_place, not `{other}`"))),
    }
}

fn automations() -> Result<std::sync::Arc<crate::automations::Automations>, ApiError> {
    crate::automations::get().ok_or_else(|| ApiError::new("unavailable", "the automation scheduler is not running").retryable())
}

/// An automation of the caller's herdr session by id or name (any case).
fn find_automation(c: &Caller, query: &str) -> Result<Automation, ApiError> {
    let list = automations()?.list(&c.ctx.herdr_session).automations;
    let q = query.trim();
    let lower = q.to_lowercase();
    if let Some(a) = list.iter().find(|a| a.id == q).or_else(|| list.iter().find(|a| a.name.to_lowercase() == lower)) {
        return Ok(a.clone());
    }
    let names: Vec<String> = list.iter().map(|a| format!("{} ({})", a.name, a.id)).take(30).collect();
    Err(ApiError::new("not_found", format!("no automation `{q}` on this host")).with_hint(if names.is_empty() { "There are no automations".to_string() } else { format!("Automations: {}", names.join(", ")) }))
}

/// A draft that saves `a` as it is.
fn draft_of(a: &Automation) -> AutomationDraft {
    AutomationDraft {
        id: Some(a.id.clone()),
        name: a.name.clone(),
        enabled: a.enabled,
        schedule: a.schedule.clone(),
        cwd: a.cwd.clone(),
        worktree: a.worktree,
        worktree_mode: a.worktree_mode,
        prompt: a.prompt.clone(),
        model: a.model.clone(),
        thinking: a.thinking,
        plan: a.plan,
        role_models: a.role_models.clone(),
        fallback_chains: a.fallback_chains.clone(),
        catch_up: a.catch_up,
        auto_answer: a.auto_answer.clone(),
    }
}

fn check_schedule(schedule: &str) -> Result<String, ApiError> {
    let p = crate::automations::preview(schedule);
    if !p.valid {
        return Err(invalid(format!("schedule `{schedule}`: {}", p.error.unwrap_or_else(|| "not a 5-field cron expression".into()))));
    }
    Ok(p.description.unwrap_or_default())
}

impl Call {
    pub async fn prepare(c: &Caller, method: &str, p: &Value) -> Result<Call, ApiError> {
        match method {
            "agents" => {
                let a: AgentsArgs = args(p)?;
                let state = match a.state.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    None => None,
                    Some("needs") => Some(Column::Needs),
                    Some("working") => Some(Column::Running),
                    Some("idle") => Some(Column::Review),
                    Some("done") => Some(Column::Done),
                    Some(other) => return Err(invalid(format!("state is needs, working, idle or done, not `{other}`"))),
                };
                let agent = match a.agent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(q) => Some(find_agent(c, q)?),
                    None => None,
                };
                Ok(Call::Agents { agent, state })
            }
            "message" => {
                let a: MessageArgs = args(p)?;
                let target = find_agent(c, &required(a.agent, "agent")?)?;
                let text = required(a.text, "text")?;
                if text.chars().count() > 20_000 {
                    return Err(invalid("a message is at most 20 000 characters"));
                }
                if target.id == c.agent.id {
                    return Err(invalid(format!("{} is your own session", target.name)).with_hint("Message another agent; to reach one of your own subagents use omp's agent:// messages"));
                }
                if target.kind != "omp" {
                    return Err(ApiError::new("unsupported", format!("{} is a {} agent; TeleFlock messages omp agents only", target.name, target.kind)));
                }
                Ok(Call::Message { target, text, follow_up: a.follow_up.unwrap_or(false) })
            }
            "dispatch" => {
                let a: DispatchArgs = args(p)?;
                let task = required(a.task, "task")?;
                if task.chars().count() > 20_000 {
                    return Err(invalid("a task is at most 20 000 characters"));
                }
                let asked = match a.place.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    None => None,
                    Some("worktree") => Some(Place::Worktree),
                    Some("folder") => Some(Place::Folder),
                    Some("chat") => Some(Place::Chat),
                    Some(other) => return Err(invalid(format!("place is worktree, folder or chat, not `{other}`"))),
                };
                let (place, dir) = if asked == Some(Place::Chat) {
                    if c.ctx.state.snapshot().info.chats.is_none() {
                        return Err(ApiError::new("unsupported", "this host starts no chats"));
                    }
                    if a.repo.as_deref().is_some_and(|r| !r.trim().is_empty()) {
                        return Err(invalid("a chat has no repository: leave out `repo`, or use place worktree or folder"));
                    }
                    (Place::Chat, None)
                } else {
                    let dir = match a.repo.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        Some(r) => host_dir(r)?,
                        None => caller_dir(c).await.ok_or_else(|| invalid("give `repo`: your own folder is not known"))?,
                    };
                    let top = crate::ops::git::repo_top(&dir).await.ok().flatten();
                    match (asked, top) {
                        (Some(Place::Folder), _) => (Place::Folder, Some(dir)),
                        (_, Some(t)) => (Place::Worktree, Some(t.root)),
                        (Some(Place::Worktree), None) => {
                            return Err(ApiError::new("not_git_repo", format!("{} is not inside a git repository", dir.display())).with_hint("Use place folder to start the agent in the folder itself"));
                        }
                        (_, None) => (Place::Folder, Some(dir)),
                    }
                };
                let base_name = match a.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(n) if crate::ops::agent::valid_handle(n) => n.to_string(),
                    Some(n) => return Err(invalid(format!("`{n}` is no agent name: lowercase letters, digits, - and _, starting with a letter, at most 32"))),
                    None => task_slug(&task),
                };
                if let Some(m) = a.model.as_deref() {
                    crate::ops::agent::check_launch_model(m)?;
                }
                let base = a.base.map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
                if base.is_some() && place != Place::Worktree {
                    return Err(invalid("`base` is the branch a new worktree starts from: only with place worktree"));
                }
                let spec = AgentSpec {
                    name: None,
                    kind: "omp".into(),
                    model: a.model,
                    thinking: a.thinking,
                    plan: a.plan.unwrap_or(false),
                    prompt: Some(task.clone()),
                    command: None,
                    images: vec![],
                    role_models: Default::default(),
                    fallback_chains: Default::default(),
                    auto_answer: None,
                };
                Ok(Call::Dispatch(Box::new(Dispatch { task, place, dir, base_name, base, spec })))
            }
            "automations" => {
                let a: AutomationsArgs = args(p)?;
                let only = match a.automation.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(q) => Some(find_automation(c, q)?.id),
                    None => {
                        automations()?;
                        None
                    }
                };
                Ok(Call::Automations { only })
            }
            "automation" => {
                let a: AutomationArgs = args(p)?;
                let action = match required(a.action.clone(), "action")?.as_str() {
                    "create" => Action::Create,
                    "update" => Action::Update,
                    "enable" => Action::Enable,
                    "disable" => Action::Disable,
                    "run" => Action::Run,
                    "delete" => Action::Delete,
                    other => return Err(invalid(format!("action is create, update, enable, disable, run or delete, not `{other}`"))),
                };
                automations()?;
                let current = match action {
                    Action::Create => None,
                    _ => Some(find_automation(c, &required(a.automation.clone(), "automation")?)?),
                };
                let draft = match action {
                    Action::Run | Action::Delete => None,
                    Action::Enable | Action::Disable => current.as_ref().map(|cur| AutomationDraft { enabled: action == Action::Enable, ..draft_of(cur) }),
                    Action::Create | Action::Update => Some(compose(c, &a, current.as_ref()).await?),
                };
                Ok(Call::Automation(Box::new(Change { action, current, draft })))
            }
            "usage" => {
                let a: UsageArgs = args(p)?;
                let period = match a.period.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("today") {
                    "today" => Period::Today,
                    "yesterday" => Period::Yesterday,
                    "7d" => Period::Days(7),
                    "30d" => Period::Days(30),
                    "month" => Period::Month,
                    "all" => Period::All,
                    other => return Err(invalid(format!("period is today, yesterday, 7d, 30d, month or all, not `{other}`"))),
                };
                Ok(Call::Usage { period, limits: a.limits.unwrap_or(true) })
            }
            "activity" => {
                let a: ActivityArgs = args(p)?;
                let agent = match a.agent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(q) => Some(find_agent(c, q)?),
                    None => None,
                };
                Ok(Call::Activity { agent, limit: a.limit.unwrap_or(20).clamp(1, 100) as usize })
            }
            "notify" => {
                let a: NotifyArgs = args(p)?;
                let message = required(a.message, "message")?;
                if message.chars().count() > 2_000 {
                    return Err(invalid("a notification is at most 2 000 characters"));
                }
                let given = a.title.map(|t| clip(&t, 120)).filter(|t| !t.is_empty());
                let titled = given.is_some();
                let title = given.unwrap_or_else(|| format!("{}: {}", c.agent.name, clip(message.lines().next().unwrap_or(""), 100)));
                Ok(Call::Notify { title, message, titled })
            }
            other => Err(ApiError::new("unknown_method", format!("TeleFlock has no agent tool method `{other}`"))),
        }
    }

    pub fn group(&self) -> Group {
        match self {
            Self::Agents { .. } | Self::Automations { .. } | Self::Usage { .. } | Self::Activity { .. } => Group::Read,
            Self::Message { .. } => Group::Message,
            Self::Dispatch(_) => Group::Dispatch,
            Self::Automation(_) => Group::Automations,
            Self::Notify { .. } => Group::Notify,
        }
    }

    pub fn tool(&self) -> &'static str {
        match self {
            Self::Agents { .. } => "teleflock_agents",
            Self::Message { .. } => "teleflock_message",
            Self::Dispatch(_) => "teleflock_dispatch",
            Self::Automations { .. } => "teleflock_automations",
            Self::Automation(_) => "teleflock_automation",
            Self::Usage { .. } => "teleflock_usage",
            Self::Activity { .. } => "teleflock_activity",
            Self::Notify { .. } => "teleflock_notify",
        }
    }

    /// The action, for the activity feed (`start an agent in …`); `None` for reads.
    pub fn action(&self) -> Option<String> {
        match self {
            Self::Message { target, text, .. } => Some(format!("message {}: “{}”", target.name, clip(text, 100))),
            Self::Dispatch(d) => Some(format!("start an agent {}: “{}”", d.where_words(), clip(&d.task, 100))),
            Self::Automation(ch) => Some(ch.words()),
            Self::Notify { title, .. } => Some(format!("notify you: “{}”", clip(title, 100))),
            _ => None,
        }
    }

    /// The approval question the user answers.
    pub fn question(&self, who: &str) -> String {
        match self {
            Self::Message { target, text, follow_up } => {
                format!("Allow {who} to message {}{}: “{}”?", target.name, if *follow_up { " (after its current turn)" } else { "" }, clip(text, 240))
            }
            Self::Dispatch(d) => format!("Allow {who} to start a new agent {}: “{}”?", d.where_words(), clip(&d.task, 240)),
            Self::Automation(ch) => {
                let mut q = format!("Allow {who} to {}", ch.words());
                if let (Some(d), Action::Create | Action::Update) = (&ch.draft, ch.action) {
                    let desc = crate::automations::preview(&d.schedule).description.unwrap_or_else(|| d.schedule.clone());
                    q.push_str(&format!(" ({desc}, in {}): “{}”", d.cwd, clip(&d.prompt, 200)));
                }
                q.push('?');
                q
            }
            Self::Notify { title, message, titled: true } => format!("Allow {who} to notify your devices: “{title}” — “{}”?", clip(message, 200)),
            Self::Notify { message, .. } => format!("Allow {who} to notify your devices: “{}”?", clip(message, 240)),
            _ => format!("Allow {who} to read TeleFlock?"),
        }
    }

    /// How long the call may take.
    pub fn budget(&self) -> Duration {
        match self {
            Self::Dispatch(_) => Duration::from_secs(300),
            Self::Automation(ch) if matches!(ch.action, Action::Run | Action::Create | Action::Update | Action::Enable) => Duration::from_secs(300),
            Self::Notify { .. } => Duration::from_secs(15),
            _ => Duration::from_secs(90),
        }
    }

    pub async fn run(self, c: &Caller, allowed: Allowed) -> Result<Reply, ApiError> {
        let how = format!("{} · {}", self.tool(), allowed.words());
        let tz = cron::local_tz();
        let now = now_ms();
        match self {
            Self::Agents { agent, state } => Ok(agents(c, agent, state, now, &tz)),
            Self::Message { target, text, follow_up } => message(c, target, text, follow_up, how).await,
            Self::Dispatch(d) => dispatch(c, *d, how).await,
            Self::Automations { only } => {
                let list = automations()?.list(&c.ctx.herdr_session);
                let shown: Vec<Automation> = list.automations.into_iter().filter(|a| only.as_ref().is_none_or(|id| &a.id == id)).collect();
                let runs: Vec<_> = list.runs.into_iter().filter(|r| shown.iter().any(|a| a.id == r.automation_id)).collect();
                let text = text::automations(&shown, &runs, &list.scheduler.timezone, now, &tz);
                Ok(Reply::read(text, json!({ "automations": shown, "runs": runs.iter().rev().take(20).collect::<Vec<_>>() })))
            }
            Self::Automation(ch) => change(c, *ch, how, now, &tz).await,
            Self::Usage { period, limits } => usage(c, period, limits, now, &tz).await,
            Self::Activity { agent, limit } => {
                let (events, more) = c.ctx.state.activity_page(None, limit, agent.as_ref().map(|a| a.id.as_str()));
                let text = text::activity(&events, more, now, &tz);
                Ok(Reply::read(text, json!({ "events": events, "hasMore": more })))
            }
            Self::Notify { title, message, .. } => Ok(Reply {
                text: format!("Sent the user's devices a notification: “{title}”."),
                details: json!({ "title": title, "message": message }),
                activity: Some((ActivityKind::Prompted, format!("Notified you: {}", clip(&title, 100)), format!("{} · {how}", clip(&message, 200)))),
                notify: Some((title, message)),
            }),
        }
    }
}

/// The draft `create` / `update` saves: `update` changes only what `a` names.
async fn compose(c: &Caller, a: &AutomationArgs, current: Option<&Automation>) -> Result<AutomationDraft, ApiError> {
    let mut d = match current {
        Some(cur) => draft_of(cur),
        None => {
            let cwd = match a.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(given) => host_dir(given)?,
                None => caller_dir(c).await.ok_or_else(|| invalid("give `cwd`: your own folder is not known"))?,
            };
            let in_git = crate::ops::git::repo_top(&cwd).await.ok().flatten().is_some();
            let mode = if in_git { AutomationWorktreeMode::PerRun } else { AutomationWorktreeMode::InPlace };
            AutomationDraft {
                id: None,
                name: required(a.name.clone(), "name")?,
                enabled: true,
                schedule: required(a.schedule.clone(), "schedule")?,
                cwd: cwd.display().to_string(),
                worktree: mode != AutomationWorktreeMode::InPlace,
                worktree_mode: Some(mode),
                prompt: String::new(),
                model: None,
                thinking: None,
                plan: false,
                role_models: Default::default(),
                fallback_chains: Default::default(),
                catch_up: false,
                auto_answer: None,
            }
        }
    };
    if let Some(n) = a.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        d.name = n.to_string();
    }
    if let Some(s) = a.schedule.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        d.schedule = s.to_string();
    }
    if let Some(p) = &a.prompt {
        d.prompt = p.trim().to_string();
    }
    if current.is_some()
        && let Some(given) = a.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty())
    {
        d.cwd = host_dir(given)?.display().to_string();
    }
    if let Some(w) = a.worktree.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let mode = worktree_mode(w)?;
        d.worktree_mode = Some(mode);
        d.worktree = mode != AutomationWorktreeMode::InPlace;
    }
    if let Some(m) = a.model.as_deref().map(str::trim) {
        d.model = Some(m.to_string()).filter(|m| !m.is_empty());
        if let Some(m) = &d.model {
            crate::ops::agent::check_launch_model(m)?;
        }
    }
    if a.thinking.is_some() {
        d.thinking = a.thinking;
    }
    if let Some(p) = a.plan {
        d.plan = p;
    }
    if let Some(cu) = a.catch_up {
        d.catch_up = cu;
    }
    if let Some(e) = a.enabled {
        d.enabled = e;
    }
    check_schedule(&d.schedule)?;
    if d.prompt.is_empty() && !d.plan {
        return Err(invalid("give `prompt`: what the automation's agent starts with"));
    }
    Ok(d)
}

/// A compact card for `details`.
fn card(a: &Agent) -> Value {
    json!({
        "id": a.id,
        "name": a.name,
        "column": a.column,
        "state": a.state,
        "title": a.title,
        "place": text::place_of(a),
        "cwd": a.cwd,
        "repo": a.repo,
        "branch": a.branch,
        "chat": a.chat,
        "parked": a.parked.is_some(),
        "model": a.omp.as_ref().and_then(|o| o.model.as_ref()).map(|m| format!("{}/{}", m.provider, m.id)),
        "progress": a.omp.as_ref().and_then(|o| o.progress.as_ref()).map(|p| json!({ "pct": p.pct, "stage": p.stage })),
        "recap": a.omp.as_ref().and_then(|o| o.recap.as_ref()).map(|r| r.text.clone()),
        "needs": a.needs.as_ref().map(|n| json!({ "kind": n.kind, "title": n.title, "question": n.question })),
        "since": a.state_since,
    })
}

fn agents(c: &Caller, agent: Option<Agent>, state: Option<Column>, now: Millis, tz: &TimeZone) -> Reply {
    let board = c.ctx.state.snapshot();
    if let Some(a) = agent {
        let a = board.agents.iter().find(|x| x.id == a.id).cloned().unwrap_or(a);
        let ws = board.workspaces.iter().find(|w| w.id == a.workspace_id);
        return Reply::read(text::agent_detail(&a, ws, &c.agent.id, now, tz), json!({ "agent": card(&a) }));
    }
    let host = format!("{} (herdr session {})", board.info.hostname, c.ctx.herdr_session);
    let shown: Vec<&Agent> = board.agents.iter().filter(|a| state.is_none_or(|s| a.column == s)).collect();
    let text = text::board(&shown, &c.agent.id, &host, board.agents.len(), now);
    Reply::read(text, json!({ "you": c.agent.id, "agents": shown.iter().map(|a| card(a)).collect::<Vec<_>>() }))
}

async fn message(c: &Caller, target: Agent, text: String, follow_up: bool, how: String) -> Result<Reply, ApiError> {
    let fresh = c.ctx.state.agent(&target.id).unwrap_or(target);
    let what = if fresh.parked.is_some() {
        "it was done, so it resumes with your message"
    } else if fresh.state == tf_proto::model::HerdrState::Working {
        if follow_up { "it is working: your message waits until its current turn ends" } else { "it is working: it reads your message at its next step" }
    } else {
        "it was idle and starts a turn on your message"
    };
    // As the user's prompts go, from a device of its own: the transcript says who sent it.
    let info = ClientInfo { app: "teleflock-agent-tools".into(), version: crate::HOSTD_VERSION.into(), platform: "agent".into(), device: format!("{} (agent)", c.who()), features: None };
    let client = ClientHandle::new(format!("agent-tools-{}", c.session), info);
    let body = format!("[Message from agent {} through TeleFlock. To answer, use teleflock_message {}.]\n\n{text}", c.who(), c.agent.name);
    let delivery = if follow_up { Delivery::FollowUp } else { Delivery::Auto };
    let p = PromptParams { agent_id: fresh.id.clone(), text: body, images: vec![], delivery };
    crate::ops::agent::handle(&c.ctx, HostMethod::AgentPrompt(p), &client).await.map_err(|e| {
        if e.code == "agent_blocked" {
            ApiError::new("agent_blocked", format!("{} waits for the user to answer a question; it takes no messages until then", fresh.name))
        } else {
            e
        }
    })?;
    Ok(Reply {
        text: format!("Sent to {}: {what}. Its answer does not come back here; check on it with teleflock_agents {}.", fresh.name, fresh.name),
        details: json!({ "agent": fresh.id, "name": fresh.name, "followUp": follow_up, "parked": fresh.parked.is_some(), "working": fresh.state == tf_proto::model::HerdrState::Working }),
        activity: Some((ActivityKind::Prompted, format!("Messaged {}: {}", fresh.name, clip(&text, 100)), how)),
        notify: None,
    })
}

/// herdr refused the agent name (another start took it meanwhile).
fn name_taken(e: &ApiError) -> bool {
    e.message.starts_with(tf_herdr::code::AGENT_NAME_TAKEN)
}

async fn dispatch(c: &Caller, d: Dispatch, how: String) -> Result<Reply, ApiError> {
    const ATTEMPTS: usize = 5;
    let mut avoid: Vec<String> = Vec::new();
    let mut last = None;
    for _ in 0..ATTEMPTS {
        let mut taken: Vec<String> = c.ctx.state.snapshot().agents.into_iter().map(|a| a.name).collect();
        taken.extend(avoid.iter().cloned());
        let name = crate::ops::agent::derive_handle(&d.base_name, &taken);
        let spec = AgentSpec { name: Some(name.clone()), ..d.spec.clone() };
        let mut branch = None;
        let mut path = d.dir.as_ref().map(|p| p.display().to_string());
        let started = match d.place {
            Place::Worktree => {
                let params = WorktreeCreateParams {
                    cwd: d.dir.as_ref().map(|p| p.display().to_string()).unwrap_or_default(),
                    branch: name.clone(),
                    base: d.base.clone(),
                    path: None,
                    label: Some(name.clone()),
                    existing: false,
                    trust: false,
                    agent: None,
                };
                match crate::ops::worktree::checkout(&c.ctx, &params).await {
                    Err(e) if e.code == "branch_exists" => {
                        avoid.push(name);
                        last = Some(e);
                        continue;
                    }
                    Err(e) => return Err(e),
                    Ok((w, pane)) => {
                        branch = Some(w.branch.clone());
                        path = Some(w.path.clone());
                        crate::ops::agent::start_agent(&c.ctx, crate::ops::agent::LaunchPane::New(pane), &spec, None).await.map_err(|mut e| {
                            e.hint = Some(format!("The worktree {} (branch {}) was made and kept; the agent did not start there", w.path, w.branch));
                            e
                        })
                    }
                }
            }
            Place::Folder => {
                let cwd = d.dir.as_ref().map(|p| p.display().to_string()).unwrap_or_default();
                crate::ops::agent::start_agent(&c.ctx, StartTarget::Cwd { cwd, label: Some(name.clone()) }, &spec, None).await
            }
            Place::Chat => crate::ops::agent::start_agent(&c.ctx, StartTarget::Chat {}, &spec, None).await,
        };
        let s = match started {
            Err(e) if name_taken(&e) => {
                avoid.push(name);
                last = Some(e);
                continue;
            }
            other => other?,
        };
        // A chat is named by the host; the board has its card once herdr reports it.
        let shown = s.agent_id.as_deref().and_then(|id| c.ctx.state.agent(id)).map(|a| a.name).unwrap_or(name);
        let where_ = match d.place {
            Place::Worktree => format!("in a new worktree of {} (branch {}, at {})", d.dir.as_ref().map(|p| p.display().to_string()).unwrap_or_default(), branch.as_deref().unwrap_or("?"), path.as_deref().unwrap_or("?")),
            _ => d.where_words(),
        };
        return Ok(Reply {
            text: format!(
                "Started agent {shown} {where_}. It works on: “{}”. It does not report back to you: follow it with teleflock_agents {shown}, send it more with teleflock_message {shown}.",
                clip(&d.task, 300)
            ),
            details: json!({ "agentId": s.agent_id, "name": shown, "workspaceId": s.workspace_id, "paneId": s.pane_id, "place": match d.place { Place::Worktree => "worktree", Place::Folder => "folder", Place::Chat => "chat" }, "branch": branch, "path": path }),
            activity: Some((ActivityKind::Started, format!("Started agent {shown}: {}", clip(&d.task, 100)), format!("{where_} · {how}"))),
            notify: Some((format!("{} started agent {shown}", c.who()), format!("{} · {}", d.where_words(), clip(&d.task, 160)))),
        });
    }
    Err(last.unwrap_or_else(|| ApiError::new("busy", "no free agent name")))
}

async fn change(c: &Caller, ch: Change, how: String, now: Millis, tz: &TimeZone) -> Result<Reply, ApiError> {
    let a = automations()?;
    let name = ch.name().to_string();
    let (text, details, kind, verb) = match ch.action {
        Action::Run => {
            let cur = ch.current.as_ref().expect("prepared");
            let run = a.run_now(&c.ctx, &cur.id).await?;
            let text = format!("Ran automation {name} now: {}.", text::run_words(&run));
            (text, json!({ "run": run }), ActivityKind::Started, "ran")
        }
        Action::Delete => {
            let cur = ch.current.as_ref().expect("prepared");
            a.delete(&c.ctx.herdr_session, &cur.id)?;
            a.sync_keepalive().await;
            (format!("Deleted automation {name}. The worktrees its runs made stay (TeleFlock's Cleanup lists them)."), json!({ "deleted": cur.id }), ActivityKind::Stopped, "deleted")
        }
        action => {
            let draft = ch.draft.clone().expect("prepared");
            let saved = a.save(&c.ctx, draft).await?;
            a.sync_keepalive().await;
            let verb = match action {
                Action::Create => "created",
                Action::Enable => "turned on",
                Action::Disable => "turned off",
                _ => "changed",
            };
            let next = crate::automations::preview(&saved.schedule).next.iter().take(3).map(|t| text::clock(*t, now, tz)).collect::<Vec<_>>().join(", ");
            let mut text = format!("{} automation {} (id {}).\n{}", capital(verb), saved.name, saved.id, text::automation_line(&saved, now, tz).trim_start_matches("- "));
            if saved.enabled && !next.is_empty() {
                text.push_str(&format!("\nNext runs: {next}."));
            }
            let kind = if action == Action::Disable { ActivityKind::Stopped } else { ActivityKind::Started };
            (text, json!({ "automation": saved }), kind, verb)
        }
    };
    let schedule = ch.draft.as_ref().map(|d| d.schedule.clone()).or_else(|| ch.current.as_ref().map(|a| a.schedule.clone())).unwrap_or_default();
    let desc = crate::automations::preview(&schedule).description.unwrap_or(schedule);
    Ok(Reply {
        text,
        details,
        activity: Some((kind, format!("{} automation {name}", capital(verb)), if desc.is_empty() { how } else { format!("{desc} · {how}") })),
        notify: Some((format!("{} {verb} automation {name}", c.who()), if desc.is_empty() { name.clone() } else { desc })),
    })
}

fn capital(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

/// The window of `period` in host-local days: `(since, until, label)`.
pub fn window(period: Period, now: Millis, tz: &TimeZone) -> (Option<Millis>, Option<Millis>, String) {
    let Ok(t) = jiff::Timestamp::from_millisecond(now) else { return (None, None, "all time".into()) };
    let z = t.to_zoned(tz.clone());
    let Ok(today) = z.start_of_day() else { return (None, None, "all time".into()) };
    let ms = |z: &jiff::Zoned| z.timestamp().as_millisecond();
    let days_back = |n: i64| today.checked_sub(jiff::Span::new().days(n)).map(|d| ms(&d)).ok();
    match period {
        Period::Today => (Some(ms(&today)), None, "today (since 00:00)".into()),
        Period::Yesterday => (days_back(1), Some(ms(&today)), "yesterday".into()),
        Period::Days(n) => (days_back(i64::from(n.max(1)) - 1), None, format!("the last {n} days (today included)")),
        Period::Month => (today.first_of_month().ok().map(|m| ms(&m)), None, "this month".into()),
        Period::All => (None, None, "all time".into()),
    }
}

/// Minutes past each UTC hour at which this host's local hours start.
fn hour_offset(now: Millis, tz: &TimeZone) -> u32 {
    let secs = jiff::Timestamp::from_millisecond(now).map(|t| tz.to_offset(t).seconds()).unwrap_or(0);
    (secs / 60).rem_euclid(60) as u32
}

async fn usage(c: &Caller, period: Period, with_limits: bool, now: Millis, tz: &TimeZone) -> Result<Reply, ApiError> {
    let (since, until, label) = window(period, now, tz);
    let off = hour_offset(now, tz);
    let params = UsageParams { days: 0, view: Some(UsageView::Insights), since, until, hour_offset: Some(off), refresh: None, have: None };
    let report = crate::ops::usage::usage_report(&c.ctx, params).await?;
    let board = c.ctx.state.snapshot();
    let names = |sid: &str| board.agents.iter().find(|a| a.omp.as_ref().and_then(|o| o.session_id.as_deref()) == Some(sid)).map(|a| a.name.clone());
    let mut out = match &report.insights {
        Some(i) => {
            let mut days: Vec<(String, f64, u64)> = Vec::new();
            for (k, h) in i.hours.hour.iter().enumerate() {
                let at = h * 3_600_000 + i64::from(off) * 60_000;
                let day = jiff::Timestamp::from_millisecond(at).map(|t| t.to_zoned(tz.clone()).strftime("%Y-%m-%d").to_string()).unwrap_or_default();
                let (cost, toks) = (i.hours.cost_usd.get(k).copied().unwrap_or(0.0), i.hours.tokens.get(k).copied().unwrap_or(0));
                match days.last_mut() {
                    Some(last) if last.0 == day => {
                        last.1 += cost;
                        last.2 += toks;
                    }
                    _ => days.push((day, cost, toks)),
                }
            }
            text::usage(&label, i, report.live.as_ref(), &days, &names)
        }
        None => "omp's usage index on this host has nothing yet (no requests indexed).".to_string(),
    };
    let mut limits_json = Value::Null;
    if with_limits {
        out.push('\n');
        match crate::ops::limits::limits(&c.ctx, false).await {
            Ok(l) => {
                out.push_str(&text::limits(&l, now, tz));
                limits_json = json!(l.accounts.iter().map(|a| json!({ "provider": a.provider, "account": a.label, "plan": a.plan, "windows": a.windows.iter().map(|w| json!({ "label": w.window.as_deref().unwrap_or(&w.label), "used": w.used, "status": w.status, "resetsAt": w.resets_at })).collect::<Vec<_>>() })).collect::<Vec<_>>());
            }
            Err(e) => out.push_str(&format!("Subscription limits: unavailable ({}).", e.message)),
        }
    }
    let totals = report.insights.as_ref().map(|i| json!({ "costUsd": i.totals.cost_usd, "tokens": i.totals.tokens, "requests": i.totals.requests }));
    Ok(Reply::read(out, json!({ "period": label, "since": since, "until": until, "totals": totals, "limits": limits_json })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_slugs_name_agents_after_their_task() {
        assert_eq!(task_slug("Fix the login bug in auth/session.ts"), "fix-login-bug-auth");
        assert_eq!(task_slug("Please add offline caching to the client"), "add-offline-caching-client");
        assert_eq!(task_slug("123 go"), "task-123-go");
        assert_eq!(task_slug("…"), "task");
        assert!(task_slug("Refactorisationsarbeiten an der Datenbankschicht durchführen").len() <= 28);
    }

    #[test]
    fn windows_are_host_local_days() {
        let tz = TimeZone::fixed(jiff::tz::Offset::from_hours(2).unwrap());
        let now = 1_765_116_000_000; // 2025-12-07 14:00 UTC = 16:00 at +02:00
        let midnight = now - 16 * 3_600_000;
        assert_eq!(window(Period::Today, now, &tz).0, Some(midnight));
        assert_eq!(window(Period::Yesterday, now, &tz), (Some(midnight - 86_400_000), Some(midnight), "yesterday".into()));
        assert_eq!(window(Period::Days(7), now, &tz).0, Some(midnight - 6 * 86_400_000));
        assert_eq!(window(Period::All, now, &tz).0, None);
        assert_eq!(hour_offset(now, &TimeZone::fixed(jiff::tz::Offset::from_seconds(5 * 3600 + 30 * 60).unwrap())), 30);
    }
}
