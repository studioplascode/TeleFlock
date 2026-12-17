//! `rules.*`: omp's rules on this host (architecture §3.43, wire types `tf_proto::rules`).
//!
//! - **Reads** run omp's own rules loader: the skills and plugins helper
//!   (`host/teleflock-plugins/teleflock-plugins.ts`, op `rules`, run by `ops/mcp/helper.rs` with
//!   [`plugins::HELPER`] and slots of its own) lists every rule a session in the folder loads, from
//!   every provider, switched-off rules and rules a same-named one hides included, each with the
//!   bucket omp would put it in. tf-hostd adds what only it vouches for: the text and SHA-256 of
//!   each file in the two folders it changes (`files.rs`: `<agent dir>/rules`,
//!   `<project>/.omp/rules`, where omp's `/omfg` saves rules too).
//! - **Changes** write those files directly: new text goes through omp's own parser first (helper
//!   op `check`: YAML without omp's line fallback, the field types omp reads, a body, conditions
//!   that compile), then, under one lock, the hash of the file it replaces is compared (`conflict`)
//!   and the text written next to it and renamed over it. Switches write omp's
//!   `disabledExtensions` (`rule:<name>`, as omp's `/extensions` dashboard does) and `ttsr.*`
//!   through `omp config set`.
//! - **Running sessions** get file and `ttsr.*` changes through omp's `/reload keep`
//!   (`/reload-plugins` before omp 19.7.1; `ops/mcp/reload.rs`): it rediscovers the rules, so trigger rules apply at once and the rest
//!   reach a session's prompt when omp next rebuilds it. omp applies `disabledExtensions` itself
//!   (it watches its config file).

mod files;
#[cfg(all(test, unix))]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tf_proto::{
    ApiError, HostMethod, InstallScope, McpReload, RuleBuiltinParams, RuleEnableParams, RuleList,
    RuleRemoveParams, RuleSaveParams, RulesChanged,
};

use crate::ops::host::{omp_agent_dir, omp_bin};
use crate::ops::mcp::helper::{self, HelperEnv, Slots};
use crate::ops::mcp::{folder, reload};
use crate::ops::{Ctx, omp_config, plugins, to_value};

/// Reading, changing and writing omp's `disabledExtensions`: rule and skill switches
/// (`ops/plugins/skills.rs`) take turns, so neither loses the other's change.
pub(crate) static DISABLED_EXTENSIONS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const DISABLED: &str = "disabledExtensions";
const DISABLED_RULES: &str = "ttsr.disabledRules";
const BUILTIN_RULES: &str = "ttsr.builtinRules";

/// A list starts a throwaway omp (1.5–3 s) and runs omp's discovery of every provider.
const LIST_TIMEOUT: Duration = Duration::from_secs(20);
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
/// Helper runs at once for rules (lists, checks).
const MAX_READS: usize = 2;

/// When a file change reaches running sessions.
const FILE_NOTE: &str = "Running sessions use changed trigger rules at once; other rules reach a session's prompt when omp next rebuilds it (it keeps the prompt cache until then), or at once with /refresh.";
/// When a switch does.
const SWITCH_NOTE: &str =
    "omp applies rule switches to running sessions by itself (it watches its config file).";

pub async fn handle(ctx: &Ctx, req: HostMethod) -> Result<Value, ApiError> {
    let rules = Rules::from_ctx(ctx);
    match req {
        HostMethod::RulesListReq(p) => {
            to_value(rules.list(folder(p.cwd.as_deref())?.as_deref()).await?)
        }
        HostMethod::RulesSave(p) => to_value(save(ctx, &rules, p).await?),
        HostMethod::RulesRemove(p) => to_value(remove(ctx, &rules, p).await?),
        HostMethod::RulesSetEnabled(p) => to_value(set_enabled(ctx, &rules, p).await?),
        HostMethod::RulesSetBuiltin(p) => to_value(set_builtin(ctx, &rules, p).await?),
        other => Err(ApiError::new(
            "unknown_method",
            format!("{} is not a rules method", other.name()),
        )),
    }
}

/// Where omp's rules are and how the helper runs. Tests build one over temp dirs.
#[derive(Debug, Clone)]
pub(crate) struct Rules {
    pub helper: HelperEnv,
    /// omp's agent dir (the user's rules: `<agent dir>/rules`).
    pub agent_dir: PathBuf,
    /// An empty folder omp runs in for the rules of no project.
    pub neutral: PathBuf,
}

/// What omp says about a rule file about to be written.
#[derive(Debug, serde::Deserialize)]
struct Checked {
    #[serde(default)]
    warnings: Vec<String>,
}

impl Rules {
    fn from_ctx(ctx: &Ctx) -> Rules {
        static SLOTS: LazyLock<Slots> = LazyLock::new(|| Slots::new(MAX_READS, 1));
        Rules {
            helper: HelperEnv {
                spec: &plugins::HELPER,
                omp: omp_bin(),
                ext_dir: ctx.paths.home.join("ext"),
                run_dir: ctx.paths.run.clone(),
                agent_dir: None,
                slots: SLOTS.clone(),
            },
            agent_dir: omp_agent_dir(),
            neutral: ctx.paths.home.join("cache").join("rules-user"),
        }
    }

    /// One helper request about `folder` (none: the neutral folder); the `result` line without its
    /// `t`, and omp's version.
    async fn read(
        &self,
        folder: Option<&Path>,
        req: Value,
        timeout: Duration,
    ) -> Result<(Value, Option<String>), ApiError> {
        let cwd = match folder {
            Some(f) => f.to_path_buf(),
            None => {
                std::fs::create_dir_all(&self.neutral)
                    .map_err(|e| files::io_error(&self.neutral, &e))?;
                self.neutral.clone()
            }
        };
        let deadline = Instant::now() + timeout;
        let mut run = helper::Running::start(&self.helper, &cwd, req, deadline).await?;
        let mut version = None;
        let mut answer = run
            .finish(deadline, |line| {
                if line.get("t").and_then(Value::as_str) == Some("hello") {
                    version = line
                        .get("ompVersion")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
            })
            .await?;
        if let Some(o) = answer.as_object_mut() {
            o.remove("t");
        }
        Ok((answer, version))
    }

    /// The rules a session in `folder` loads (none: in no project), with the files tf-hostd may change.
    pub(crate) async fn list(&self, folder: Option<&Path>) -> Result<RuleList, ApiError> {
        let user_dir = self.agent_dir.join("rules");
        let project_dir = folder.map(|f| f.join(".omp").join("rules"));
        let mut dirs = vec![json!({"dir": user_dir, "level": "user"})];
        if let Some(d) = &project_dir {
            dirs.push(json!({"dir": d, "level": "project"}));
        }
        let req = json!({"op": "rules", "agentDir": self.agent_dir, "project": folder.is_some(), "dirs": dirs});
        let (mut answer, version) = self.read(folder, req, LIST_TIMEOUT).await?;
        if let Some(o) = answer.as_object_mut() {
            o.insert("userDir".into(), user_dir.to_string_lossy().into());
            if let Some(d) = &project_dir {
                o.insert("projectDir".into(), d.to_string_lossy().into());
            }
            if let Some(f) = folder {
                o.insert("cwd".into(), f.to_string_lossy().into());
            }
            if let Some(v) = version {
                o.insert("ompVersion".into(), v.into());
            }
        }
        let mut list: RuleList = decode(answer, "rule list")?;
        attach_files(&mut list, &user_dir, project_dir.as_deref());
        Ok(list)
    }

    /// omp's reading of `text` as the rule file `file` (`invalid_params` when omp would misread it).
    async fn check(
        &self,
        folder: Option<&Path>,
        file: &Path,
        at: InstallScope,
        text: &str,
    ) -> Result<Checked, ApiError> {
        let level = if at == InstallScope::Project {
            "project"
        } else {
            "user"
        };
        let req = json!({"op": "check", "path": file, "level": level, "text": text});
        let (answer, _) = self.read(folder, req, CHECK_TIMEOUT).await?;
        decode(answer, "rule check")
    }
}

/// Gives each listed rule that is a file in a folder tf-hostd changes its text and hash; one tf-hostd
/// won't change says why.
fn attach_files(list: &mut RuleList, user_dir: &Path, project_dir: Option<&Path>) {
    for r in &mut list.rules {
        let (at, dir) = if r.level == "project" {
            (InstallScope::Project, project_dir)
        } else {
            (InstallScope::User, Some(user_dir))
        };
        let Some(dir) = dir else { continue };
        match files::editable(dir, at, &r.name, Path::new(&r.path)) {
            Some(Ok(file)) => r.file = Some(file),
            Some(Err(why)) => {
                if r.problem.is_none() {
                    r.problem = why.reason().map(str::to_string);
                }
            }
            None => {}
        }
    }
}

/// A helper answer as `T`.
fn decode<T: serde::de::DeserializeOwned>(v: Value, what: &str) -> Result<T, ApiError> {
    serde_json::from_value(v).map_err(|e| {
        ApiError::new(
            "omp_error",
            format!("omp's {what} came back in a shape tf-hostd doesn't know: {e}"),
        )
    })
}

fn no_reload() -> McpReload {
    McpReload {
        reloaded: 0,
        queued: 0,
        restart_needed: 0,
        errors: vec![],
    }
}

/// The sessions a change of `at`'s rules concerns: every one for the user's, those started in or
/// under the project for a project's.
async fn reload_for(ctx: &Ctx, at: InstallScope, project: Option<&Path>) -> McpReload {
    reload::reload_plugins(
        ctx,
        if at == InstallScope::Project {
            project
        } else {
            None
        },
    )
    .await
}

/// The answer of a change: the list after it (of `shown`).
async fn answer(
    rules: &Rules,
    shown: Option<&Path>,
    reload: McpReload,
    changes: Vec<String>,
    warnings: Vec<String>,
    note: &str,
) -> Result<RulesChanged, ApiError> {
    let list = rules
        .list(shown)
        .await
        .map_err(|e| e.with_hint("The change was made; reload the rules to see it."))?;
    let reached = reload.reloaded + reload.queued > 0;
    Ok(RulesChanged {
        list,
        reload,
        changes,
        note: reached.then(|| note.to_string()),
        warnings,
    })
}

async fn save(ctx: &Ctx, rules: &Rules, p: RuleSaveParams) -> Result<RulesChanged, ApiError> {
    if p.text.len() > files::MAX_TEXT {
        return Err(ApiError::new("invalid_params", "text: larger than 256 KiB")
            .with_hint("Keep a rule short: agents read it often."));
    }
    if p.text.contains('\0') {
        return Err(ApiError::new(
            "invalid_params",
            "text: holds a NUL character",
        ));
    }
    let change = files::Change::of(&p.name, p.expected_hash.as_deref(), p.from.as_deref())?;
    let shown = folder(p.cwd.as_deref())?;
    let dir = files::dir_of(&rules.agent_dir, p.at, shown.as_deref())?;
    // omp reads it first: nothing it would misread is written.
    let checked = rules
        .check(
            shown.as_deref(),
            &dir.join(format!("{}.md", p.name)),
            p.at,
            &p.text,
        )
        .await?;
    let line = {
        let _one = files::FILES.lock().await;
        files::apply(&dir, p.at, &p.name, &p.text, change)?
    };
    let reload = reload_for(ctx, p.at, shown.as_deref()).await;
    answer(
        rules,
        shown.as_deref(),
        reload,
        vec![line],
        checked.warnings,
        FILE_NOTE,
    )
    .await
}

async fn remove(ctx: &Ctx, rules: &Rules, p: RuleRemoveParams) -> Result<RulesChanged, ApiError> {
    files::check_file_name(&p.name)?;
    let shown = folder(p.cwd.as_deref())?;
    let dir = files::dir_of(&rules.agent_dir, p.at, shown.as_deref())?;
    {
        let _one = files::FILES.lock().await;
        files::delete(&dir, &p.name, &p.expected_hash)?;
    }
    let reload = reload_for(ctx, p.at, shown.as_deref()).await;
    answer(
        rules,
        shown.as_deref(),
        reload,
        vec![format!("Deleted {}", p.name)],
        vec![],
        FILE_NOTE,
    )
    .await
}

/// `disabledExtensions` with every rule named `name` switched on or off; `None` when it already is.
pub(super) fn switched(current: &[Value], name: &str, enabled: bool) -> Option<Vec<Value>> {
    let id = format!("rule:{name}");
    let listed = current.iter().any(|v| v.as_str() == Some(id.as_str()));
    match (enabled, listed) {
        (true, true) => Some(
            current
                .iter()
                .filter(|v| v.as_str() != Some(id.as_str()))
                .cloned()
                .collect(),
        ),
        (false, false) => Some(current.iter().cloned().chain([Value::String(id)]).collect()),
        _ => None,
    }
}

/// `ttsr.disabledRules` without `name` (omp trims its entries); `None` when it doesn't list it.
pub(super) fn without_name(current: &[Value], name: &str) -> Option<Vec<Value>> {
    let named = |v: &Value| v.as_str().map(str::trim) == Some(name);
    current
        .iter()
        .any(named)
        .then(|| current.iter().filter(|v| !named(*v)).cloned().collect())
}

async fn set_enabled(
    ctx: &Ctx,
    rules: &Rules,
    p: RuleEnableParams,
) -> Result<RulesChanged, ApiError> {
    let name = p.name.trim();
    if name.is_empty() || name.len() > 300 || name.chars().any(char::is_control) {
        return Err(ApiError::new("invalid_params", "name: not a rule name"));
    }
    let shown = folder(p.cwd.as_deref())?;
    let mut ttsr_changed = false;
    {
        let _one = DISABLED_EXTENSIONS.lock().await;
        let current = omp_config::global_value(ctx, DISABLED, true).await?;
        let current = current
            .as_ref()
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        // Read with the same `omp config list` (cached): switching on also clears omp's other list.
        let named = if p.enabled {
            omp_config::global_value(ctx, DISABLED_RULES, false).await?
        } else {
            None
        };
        if let Some(next) = switched(&current, name, p.enabled) {
            omp_config::set_json(ctx, DISABLED, &Value::Array(next)).await?;
        }
        if let Some(next) = named
            .as_ref()
            .and_then(Value::as_array)
            .and_then(|l| without_name(l, name))
        {
            omp_config::set_json(ctx, DISABLED_RULES, &Value::Array(next)).await?;
            ttsr_changed = true;
        }
    }
    // omp watches `disabledExtensions`, not `ttsr.disabledRules`: that one needs a rediscovery.
    let reload = if ttsr_changed {
        reload::reload_plugins(ctx, None).await
    } else {
        no_reload()
    };
    let line = format!(
        "{} {name}",
        if p.enabled {
            "Switched on"
        } else {
            "Switched off"
        }
    );
    let mut changed = answer(
        rules,
        shown.as_deref(),
        reload,
        vec![line],
        vec![],
        FILE_NOTE,
    )
    .await?;
    changed.note = Some(SWITCH_NOTE.to_string());
    Ok(changed)
}

async fn set_builtin(
    ctx: &Ctx,
    rules: &Rules,
    p: RuleBuiltinParams,
) -> Result<RulesChanged, ApiError> {
    let shown = folder(p.cwd.as_deref())?;
    omp_config::set_json(ctx, BUILTIN_RULES, &Value::Bool(p.enabled)).await?;
    // No config watcher covers `ttsr.*`: the sessions rediscover their rules.
    let reload = reload::reload_plugins(ctx, None).await;
    let line = format!("Built-in rules {}", if p.enabled { "on" } else { "off" });
    answer(
        rules,
        shown.as_deref(),
        reload,
        vec![line],
        vec![],
        FILE_NOTE,
    )
    .await
}
