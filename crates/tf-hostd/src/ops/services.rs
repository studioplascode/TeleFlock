//! `services.*` (architecture §3.18): what omp's daemon supervises on this host, through omp's own
//! CLI (`omp ps`): the commands agents started (dev servers and other named `bash` services, the
//! shared browser, processes adopted with `o2ctl services add`), omp's own machine services and the
//! processes sessions registered.
//!
//! omp ≥ 19 runs one daemon per user, whose units carry their scope: `omp ps --json` prints
//! `{daemon?, reports: [{scope, units}]}` (`cli/ps-model.ts` `PsBoard`, units `UnitSnapshot`). Older
//! omp ran a broker per project folder and per global service and printed an array of scopes with
//! their `daemons`. Both are read, told apart by their shape; the last list's shape decides how an
//! action names its service.
//!
//! * `services.list`: `omp ps --all --json` (one run per 2 s at most, shared by every client): the
//!   commands (`proc` units) by scope with the TCP ports their processes listen on that the host's
//!   loopback reaches as theirs, and at which address (the socket table, [`ports`]; for Preview),
//!   and the board agent whose omp session started them; omp's other units beside them.
//! * `services.logs`: `omp ps logs <id> -n <lines>` (older omp: `<name> --dir|--global …`).
//! * `services.stop` / `.kill` / `.restart`: `omp ps stop|kill|restart <id> --json`, only on what a
//!   list read just before shows: a command (omp ≥ 19 `proc` unit) of the scope named, never one of
//!   omp's own units; no restart of an adopted process; a generation named must be the one listed
//!   (omp's own `stopUnit` checks the generation it resolves the same way).
//!
//! Every command runs without a shell, `NO_COLOR=1`, in the temp dir, with a timeout. Ids, names and
//! scopes are checked against omp's rules first, so nothing reaches omp as a flag.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;
use tf_proto::{ApiError, HostMethod, Millis, Service, ServiceDaemon, ServiceList, ServiceLogs, ServiceScope, ServiceScopeKind};
use tracing::{info, warn};

use crate::ops::host::{omp_bin, parse_version, run_omp};
use crate::ops::tools::strip_ansi;
use crate::ops::{to_value, Ctx};
use crate::util::{clip, now_ms};

/// One `omp ps --all --json` per this long, whoever asks.
const LIST_TTL: Duration = Duration::from_secs(2);
const LIST_TIMEOUT: Duration = Duration::from_secs(15);
/// A logs read, with the list read before it: under the app's 30 s request timeout.
const LOGS_TIMEOUT: Duration = Duration::from_secs(25);
/// The list read before an action, and the action after it (omp's own `stop` grace is 5 s):
/// together under the app's 30 s request timeout.
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);
const ACTION_TIMEOUT: Duration = Duration::from_secs(17);
/// Exited and failed units kept per scope and group (newest first): `--all` lists every one omp remembers.
const MAX_ENDED: usize = 20;
/// Longest name kept (omp's keys for its own units are hashes).
const MAX_NAME: usize = 200;
/// Longest command line kept (headless Chrome has hundreds of flags).
const MAX_COMMAND: usize = 2000;
/// Log text kept (the newest part).
const MAX_LOG: usize = 256 * 1024;
const DEFAULT_LOG_LINES: u32 = 200;

pub async fn handle(ctx: &Ctx, req: HostMethod) -> Result<Value, ApiError> {
    match req {
        HostMethod::ServicesList(p) => {
            let refresh = p.refresh.unwrap_or(false);
            let (_, mut list) = cached_list(refresh, LIST_TIMEOUT).await?;
            // A fresh read (Services' refresh, the app's ownership check before Send what you see
            // captures or sends): the cards' dev servers follow it now, not at the next look (§3.48).
            if refresh {
                crate::devservers::look_now();
            }
            link_agents(ctx, &mut list);
            to_value(list)
        }
        HostMethod::ServicesLogs(p) => {
            let target = Target::new(p.dir.as_deref(), p.global.as_deref(), &p.name, p.id.as_deref(), None)?;
            let lines = p.lines.unwrap_or(DEFAULT_LOG_LINES).clamp(1, 1000);
            let started = Instant::now();
            let (model, list) = cached_list(false, CHECK_TIMEOUT).await?;
            let mut args = vec!["ps".to_string(), "logs".into()];
            match (model, &target.id) {
                (Model::Units, Some(id)) => args.push(id.clone()),
                (Model::Units, None) => args.push(target.resolve(&list)?.id.clone()),
                (Model::Brokers, _) => args.extend(target.broker_args()?),
            }
            args.extend(["-n".to_string(), lines.to_string()]);
            // The list read before it counts: both together stay under the app's 30 s.
            let out = omp(&args, LOGS_TIMEOUT.saturating_sub(started.elapsed())).await.map_err(|e| target.gone(e))?;
            to_value(parse_logs(&out, &target.name, now_ms()))
        }
        HostMethod::ServicesStop(r) => act(ctx, "stop", Target::of(&r)?).await,
        HostMethod::ServicesKill(r) => act(ctx, "kill", Target::of(&r)?).await,
        HostMethod::ServicesRestart(r) => act(ctx, "restart", Target::of(&r)?).await,
        other => Err(ApiError::new("unknown_method", format!("unknown method `{}`", other.name()))),
    }
}

/// The services list as `services.list` reads it (shared with every caller: at most one `omp ps`
/// per [`LIST_TTL`]), without agent links: the dev servers worker (`crate::devservers`).
pub(crate) async fn listing() -> Result<ServiceList, ApiError> {
    cached_list(false, LIST_TIMEOUT).await.map(|(_, list)| list)
}

/// `omp ps stop|kill|restart … --json` on what a list read just now allows ([`action_args`]): the
/// service as omp left it.
async fn act(ctx: &Ctx, verb: &str, target: Target) -> Result<Value, ApiError> {
    let (model, list) = cached_list(true, CHECK_TIMEOUT).await?;
    let (args, id) = action_args(model, &list, &target, verb)?;
    let out = omp(&args, ACTION_TIMEOUT).await.map_err(|e| target.gone(e))?;
    invalidate();
    // Cards' dev servers follow (§3.48): a stopped one goes, a restarted one may move.
    crate::devservers::kick();
    let read = match model {
        Model::Units => serde_json::from_str::<UnitSnapshot>(json_start(&out)).map(unit_wire),
        Model::Brokers => serde_json::from_str::<PsDaemon>(json_start(&out)).map(wire),
    };
    let mut service = match read {
        Ok(service) => service,
        Err(e) => {
            warn!(verb, error = %e, shape = %shape_of(&out), "omp ps {verb} --json: unreadable answer; reading the list instead");
            let (_, list) = cached_list(true, CHECK_TIMEOUT).await?;
            target.resolve(&list).ok().filter(|s| model == Model::Brokers || s.id == id).cloned().ok_or_else(|| {
                ApiError::new("omp_error", format!("omp ran {verb} on {}, but its answer could not be read and it is no longer listed", target.name))
            })?
        }
    };
    info!(verb, name = %target.name, id = %service.id, state = %service.state, "service action");
    service.agent_id = service.owner.as_deref().and_then(|o| agents_by_session(ctx).remove(o));
    to_value(service)
}

/// The command line of an action on `target`, and the listed id it names, when `list` (read just
/// before) allows it: the target must be a command of the scope named (omp ≥ 19 `proc` units; omp's
/// own units are never stopped, killed or restarted here), an adopted process is not restarted, and
/// a generation the client names must be the one listed (else the unit was restarted since, or it
/// can't be told: `service_changed`). omp ≥ 19 by unit id, older omp by name and scope.
fn action_args(model: Model, list: &ServiceList, target: &Target, verb: &str) -> Result<(Vec<String>, String), ApiError> {
    let service = target.resolve(list)?;
    if verb == "restart" && service.adopted == Some(true) {
        return Err(ApiError::new("invalid_params", format!("{} is a process omp adopted (o2ctl services add): omp has no command to restart it with", service.name)));
    }
    if let Some(listed) = target.generation.as_deref()
        && service.generation.as_deref() != Some(listed)
    {
        return Err(changed(&service.name));
    }
    let args = match model {
        Model::Units => strings(&["ps", verb, &service.id, "--json"]),
        Model::Brokers => {
            let mut args = strings(&["ps", verb]);
            args.extend(target.broker_args()?);
            args.push("--json".into());
            args
        }
    };
    Ok((args, service.id.clone()))
}

fn changed(name: &str) -> ApiError {
    ApiError::new("service_changed", format!("{name} was restarted since the list was read, so it was left running"))
        .with_hint("Look at the list again and stop it there if you still want to")
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| a.to_string()).collect()
}

/// A service a client names: omp ≥ 19 by unit id (an older app's scope and name are looked up in
/// the list), older omp by scope and name.
#[derive(Debug, Clone, PartialEq)]
struct Target {
    dir: Option<String>,
    global: Option<String>,
    name: String,
    id: Option<String>,
    generation: Option<String>,
}

impl Target {
    fn new(dir: Option<&str>, global: Option<&str>, name: &str, id: Option<&str>, generation: Option<&str>) -> Result<Target, ApiError> {
        let bad = |m: &str| Err(ApiError::new("invalid_params", m.to_string()));
        let given = |v: Option<&str>| v.filter(|s| !s.is_empty()).map(str::to_string);
        let (dir, global, id, generation) = (given(dir), given(global), given(id), given(generation));
        if name.is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
            return bad("a service name is 1–256 characters");
        }
        if id.as_deref().is_some_and(|i| !valid_id(i)) || generation.as_deref().is_some_and(|g| !valid_id(g)) {
            return bad("id and generation are omp's: letters, numbers, dots, colons, underscores and hyphens");
        }
        if dir.as_deref().is_some_and(|d| !Path::new(d).is_absolute() || d.contains('\0') || d.len() > 4096) {
            return bad("dir must be an absolute project folder");
        }
        if global.as_deref().is_some_and(|g| !valid_global(g)) {
            return bad("global must be a global service scope name");
        }
        if dir.is_some() && global.is_some() {
            return bad("name the service's scope: one of dir and global");
        }
        if id.is_none() && dir.is_none() && global.is_none() {
            return bad("name the service: its id, or its scope (dir or global) and name");
        }
        Ok(Target { dir, global, name: name.to_string(), id, generation })
    }

    fn of(r: &tf_proto::ServiceRef) -> Result<Target, ApiError> {
        Target::new(r.dir.as_deref(), r.global.as_deref(), &r.name, r.id.as_deref(), r.generation.as_deref())
    }

    /// Older omp's arguments: the name and its scope, checked against omp's rules.
    fn broker_args(&self) -> Result<Vec<String>, ApiError> {
        if !valid_name(&self.name) {
            return Err(ApiError::new("invalid_params", "a service name is 1–48 letters, numbers, dots, underscores or hyphens"));
        }
        match (&self.dir, &self.global) {
            (Some(d), None) => Ok(vec![self.name.clone(), "--dir".into(), d.clone()]),
            (None, Some(g)) => Ok(vec![self.name.clone(), "--global".into(), g.clone()]),
            _ => Err(ApiError::new("invalid_params", "name the service's scope: exactly one of dir and global")),
        }
    }

    /// The command the target names in `list`: by id (in the scope named, when one is), else (an
    /// older app) by the scope and name. One of omp's own units is refused in plain words.
    fn resolve<'a>(&self, list: &'a ServiceList) -> Result<&'a Service, ApiError> {
        let in_scope = |s: &&ServiceScope| match (&self.dir, &self.global) {
            (Some(d), _) => s.kind == ServiceScopeKind::Project && s.project_dir.as_deref() == Some(d.as_str()),
            (_, Some(g)) => s.kind == ServiceScopeKind::Global && s.service.as_deref().is_none_or(|n| n == g),
            _ => true,
        };
        let mut commands = list.scopes.iter().filter(in_scope).flat_map(|s| &s.services);
        let found = match &self.id {
            Some(id) => commands.find(|s| &s.id == id),
            None => commands.find(|s| s.name == self.name),
        };
        // hostd lists omp ≥ 19's `proc` units as services, and older omp's broker processes (no kind).
        if let Some(s) = found.filter(|s| s.kind.as_deref().is_none_or(|k| k == "proc")) {
            return Ok(s);
        }
        let own = self.id.as_ref().and_then(|id| list.scopes.iter().flat_map(|s| &s.omp_units).find(|u| &u.id == id));
        match own {
            Some(u) if u.kind.as_deref() == Some("external") => Err(ApiError::new(
                "invalid_params",
                format!("{} is a process an agent's session registered with omp, not a command: TeleFlock doesn't stop, kill or restart it", u.label.as_deref().unwrap_or(&u.name)),
            )),
            Some(u) => Err(ApiError::new(
                "invalid_params",
                format!("{} is one of omp's own services: TeleFlock stops, kills and restarts only the commands agents started", u.label.as_deref().unwrap_or(&u.name)),
            )),
            None => Err(self.gone(ApiError::new("not_found", ""))),
        }
    }

    /// omp no longer knows the service: said with its name.
    fn gone(&self, e: ApiError) -> ApiError {
        if e.code != "not_found" {
            return e;
        }
        ApiError::new("not_found", format!("omp no longer lists {}", self.name)).with_hint("It may have exited and been cleaned up; refresh the list")
    }
}

/// omp's service names (the `bash` tool's `name`, older omp's `launch/broker.ts`).
fn valid_name(name: &str) -> bool {
    let b = name.as_bytes();
    (1..=48).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// Older omp's global service scope names (`getGlobalDaemonRuntimeDir`).
fn valid_global(name: &str) -> bool {
    let b = name.as_bytes();
    (1..=64).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// omp's unit ids and generations (UUIDs today).
fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    (1..=128).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-' | b':'))
}

/// Runs `omp <args>`; its stdout, or omp's message as the error.
async fn omp(args: &[String], timeout: Duration) -> Result<String, ApiError> {
    let Some(bin) = omp_bin() else {
        return Err(ApiError::new("unsupported", "omp is not installed on this host").with_hint("Install omp from Host setup"));
    };
    let out = run_omp(&bin, args, Some(&std::env::temp_dir()), &[("NO_COLOR", "1")], None, timeout).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::TimedOut {
            ApiError::new("timeout", format!("omp {} took longer than {} s", args[..2.min(args.len())].join(" "), timeout.as_secs())).retryable()
        } else {
            ApiError::new("omp_error", format!("omp {}: {e}", args.join(" ")))
        }
    })?;
    if !out.ok() {
        return Err(omp_failure(&args[..2.min(args.len())].join(" "), &strip_ansi(&out.message())));
    }
    Ok(strip_ansi(&out.stdout_str()))
}

/// omp's error text as an `ApiError`.
fn omp_failure(cmd: &str, message: &str) -> ApiError {
    let message = clip(message, 300);
    // omp's `stopUnit` found a newer generation than the one it resolved: `<name> was restarted
    // since it was listed and was left running; list it again`.
    if let Some((name, _)) = message.split_once(" was restarted since it was listed") {
        return changed(name);
    }
    // omp ≥ 19: `No unit named …` (the CLI), `Unknown unit …` (the daemon), `Unit … was detached`;
    // older omp: `Unknown daemon …`.
    if ["No unit named", "Unknown unit", "Unknown daemon", "was detached"].iter().any(|m| message.contains(m)) {
        return ApiError::new("not_found", message).with_hint("It may have exited and been cleaned up; refresh the list");
    }
    if message.contains("Unknown command") || message.contains("command ps not found") || message.contains("not found: ps") {
        return ApiError::new("unsupported", format!("this omp has no `omp ps`: {message}")).with_hint("Update omp on this host");
    }
    ApiError::new("omp_error", if message.is_empty() { format!("omp {cmd} failed") } else { message })
}

/// `omp --version`'s number, for messages.
async fn omp_version() -> Option<String> {
    let bin = omp_bin()?;
    let out = run_omp(&bin, &["--version"], Some(&std::env::temp_dir()), &[("NO_COLOR", "1")], None, Duration::from_secs(10)).await.ok()?;
    let (a, b, c) = parse_version(&strip_ansi(&out.line())).filter(|_| out.ok())?;
    Some(format!("{a}.{b}.{c}"))
}

/// The list in a shape TeleFlock can't read: said plainly, with the omp version.
fn unreadable(version: Option<&str>) -> ApiError {
    let omp = version.map_or_else(|| "this omp".to_string(), |v| format!("omp {v}"));
    ApiError::new("unsupported", format!("TeleFlock can't read {omp}'s services list yet")).with_hint(
        "omp changed what `omp ps` prints and a TeleFlock update on this host reads it; until then `omp ps --all` in a terminal on the host lists them",
    )
}

// ─── list ───────────────────────────────────────────────────────────────────────────────────

/// How the host's omp lists services.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Model {
    /// omp < 19: a broker per project folder and global service, its processes named within it.
    Brokers,
    /// omp ≥ 19: one daemon, its units named by id.
    Units,
}

/// The latest list (without agent links) and its model, when it was read and the [`EPOCH`] it was read in.
static CACHE: LazyLock<tokio::sync::Mutex<Option<(Instant, u64, Model, ServiceList)>>> = LazyLock::new(|| tokio::sync::Mutex::new(None));
/// Bumped by every action: a list read before it is stale, even one still being read.
static EPOCH: AtomicU64 = AtomicU64::new(0);

/// The next list asks omp again (after an action changed a service).
fn invalidate() {
    EPOCH.fetch_add(1, Ordering::SeqCst);
}

/// `omp ps --all --json` and how this omp names services, at most once per [`LIST_TTL`] unless
/// `refresh`: callers that arrive while it runs wait for it (the lock is held across the run) and
/// get its answer. The wait counts toward `timeout` (the dev servers worker reads every 15 s, and
/// a Services action must stay within the app's 30 s): past it, `timeout`, to try again.
async fn cached_list(refresh: bool, timeout: Duration) -> Result<(Model, ServiceList), ApiError> {
    let deadline = Instant::now() + timeout;
    let busy = || ApiError::new("timeout", "the services list is still being read").with_hint("Try again in a moment").retryable();
    let mut c = tokio::time::timeout(timeout, CACHE.lock()).await.map_err(|_| busy())?;
    if !refresh && let Some((_, _, model, list)) = c.as_ref().filter(|(at, e, _, _)| at.elapsed() < LIST_TTL && *e == EPOCH.load(Ordering::SeqCst)) {
        return Ok((*model, list.clone()));
    }
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(busy());
    }
    // An action during this read leaves the epoch ahead of it: what is stored is read again next time.
    let epoch = EPOCH.load(Ordering::SeqCst);
    let args = ["ps", "--all", "--json"].map(String::from);
    let out = omp(&args, left).await?;
    let (model, mut list) = match parse_list(&out, now_ms()) {
        Ok(read) => read,
        Err(e) => {
            let version = omp_version().await;
            warn!(omp = version.as_deref().unwrap_or("?"), shape = %e.shape, error = %e.error, bytes = out.len(), "omp ps --all --json: a shape TeleFlock can't read");
            return Err(unreadable(version.as_deref()));
        }
    };
    let roots: Vec<u32> = list.scopes.iter().flat_map(|s| &s.services).filter(|s| live(&s.state)).flat_map(pids_of).collect();
    let dirs: Vec<String> = list.scopes.iter().filter_map(|s| s.project_dir.clone()).collect();
    let names = tokio::task::spawn_blocking(move || -> HashMap<String, (Option<String>, Option<String>)> {
        dirs.into_iter().map(|d| (project_names(Path::new(&d)), d)).map(|(n, d)| (d, n)).collect()
    });
    let (table, names) = tokio::join!(ports::read(roots), names);
    let names = names.unwrap_or_default();
    for scope in &mut list.scopes {
        if let Some((repo, worktree)) = scope.project_dir.as_ref().and_then(|d| names.get(d)) {
            scope.repo.clone_from(repo);
            scope.worktree.clone_from(worktree);
        }
        for s in &mut scope.services {
            let found = ports_of(s, &table);
            s.ports = found.ports;
            s.ipv6_ports = found.ipv6;
            s.ports_unconfirmed = found.unconfirmed;
        }
    }
    *c = Some((Instant::now(), epoch, model, list.clone()));
    Ok((model, list))
}

/// The processes of a service: omp ≥ 19's every pid of the unit, older omp's one.
fn pids_of(s: &Service) -> Vec<u32> {
    if s.pids.is_empty() { s.pid.into_iter().collect() } else { s.pids.clone() }
}

/// A service's ports as [`ports_of`] finds them (`Service::ports`, `ipv6_ports`, `ports_unconfirmed`).
#[derive(Debug, Default, PartialEq)]
struct Listening {
    ports: Vec<u16>,
    ipv6: Vec<u16>,
    unconfirmed: Option<String>,
}

/// The ports a live service listens on that the host's loopback reaches as its own, from the socket
/// table for every process of it (and their children); without a table, or a process of it to look
/// for, the port of the loopback URL in its ready line, unconfirmed (nothing says it is the one
/// listening there).
fn ports_of(s: &Service, table: &Result<ports::Table, String>) -> Listening {
    if !live(&s.state) {
        return Listening::default();
    }
    let pids = pids_of(s);
    let why = match table {
        Ok(table) if !pids.is_empty() => {
            let found = table.ports(&pids);
            return Listening {
                ports: found.iter().map(|(port, _)| *port).collect(),
                ipv6: found.iter().filter(|(_, at)| *at == ports::Loopback::V6).map(|(port, _)| *port).collect(),
                unconfirmed: None,
            };
        }
        Ok(_) => "omp names no process of it, so TeleFlock can't tell what listens on its port".to_string(),
        Err(why) => why.clone(),
    };
    match s.ready_match.as_deref().and_then(ready_url) {
        Some(r) => Listening { ports: vec![r.port], ipv6: if r.ipv6 { vec![r.port] } else { vec![] }, unconfirmed: Some(why) },
        None => Listening::default(),
    }
}

/// The repository a project folder is in and, when the folder is a linked worktree, git's name
/// for it; from the `.git` entries alone (no git process).
fn project_names(dir: &Path) -> (Option<String>, Option<String>) {
    let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned());
    for top in dir.ancestors().take(32) {
        let dot_git = top.join(".git");
        let Ok(meta) = std::fs::symlink_metadata(&dot_git) else { continue };
        if meta.is_dir() {
            return (name(top), None);
        }
        // A linked worktree: `gitdir: <main>/.git/worktrees/<name>` (a bare main: `<main>.git/worktrees/<name>`).
        let mut text = String::new();
        let read = std::fs::File::open(&dot_git).and_then(|f| f.take(4096).read_to_string(&mut text));
        let gitdir = read.ok().and_then(|_| text.lines().find_map(|l| l.strip_prefix("gitdir:")).map(|g| top.join(g.trim())));
        let main = gitdir.as_deref().filter(|g| g.parent().and_then(Path::file_name).is_some_and(|n| n == "worktrees")).and_then(|g| g.parent()?.parent());
        return match (gitdir.as_deref(), main) {
            (Some(g), Some(main)) if main.file_name().is_some_and(|n| n == ".git") => (main.parent().and_then(name), name(g)),
            (Some(g), Some(main)) => (name(main).map(|n| n.strip_suffix(".git").map(str::to_string).unwrap_or(n)), name(g)),
            // A submodule's or another `.git` file.
            _ => (name(top), None),
        };
    }
    (None, None)
}

/// omp session id → board agent id, for this herdr session's board.
fn agents_by_session(ctx: &Ctx) -> HashMap<String, String> {
    ctx.state
        .snapshot()
        .agents
        .into_iter()
        .filter_map(|a| Some((a.omp?.session_id?, a.id)))
        .collect()
}

fn link_agents(ctx: &Ctx, list: &mut ServiceList) {
    let owners = agents_by_session(ctx);
    for scope in &mut list.scopes {
        scope.agent_id = scope.session.as_ref().and_then(|s| owners.get(s).cloned());
        for s in scope.services.iter_mut().chain(scope.omp_units.iter_mut()) {
            s.agent_id = s.owner.as_ref().and_then(|o| owners.get(o).cloned());
        }
    }
}

/// Not exited or failed (omp's `TERMINAL_STATES`).
pub(crate) fn live(state: &str) -> bool {
    !matches!(state, "exited" | "failed")
}

/// Why `omp ps --json`'s output could not be read: its shape and serde's words (for the log only).
#[derive(Debug)]
struct Unreadable {
    shape: String,
    error: String,
}

/// `omp ps --all --json` → scopes with their services (and omp ≥ 19's other units), by shape.
fn parse_list(stdout: &str, at: Millis) -> Result<(Model, ServiceList), Unreadable> {
    let text = json_start(stdout);
    let unreadable = |e: serde_json::Error| Unreadable { shape: shape_of(text), error: e.to_string() };
    if text.starts_with('{') {
        let board: PsBoard = serde_json::from_str(text).map_err(unreadable)?;
        Ok((Model::Units, units_list(board, at)))
    } else if text.starts_with('[') {
        let scopes: Vec<PsScope> = serde_json::from_str(text).map_err(unreadable)?;
        Ok((Model::Brokers, brokers_list(scopes, at)))
    } else {
        Err(Unreadable { shape: shape_of(text), error: "neither a JSON object nor an array".into() })
    }
}

/// The JSON in omp's output: from its first line opening an object or array (warnings may precede it).
fn json_start(out: &str) -> &str {
    let text = out.trim();
    if text.starts_with(['{', '[']) {
        return text;
    }
    text.match_indices('\n').map(|(i, _)| text[i + 1..].trim_start()).find(|rest| rest.starts_with(['{', '['])).unwrap_or(text)
}

/// What some JSON looks like, without its values: `object {daemon, reports}`, `array of 3`.
fn shape_of(text: &str) -> String {
    match serde_json::from_str::<Value>(text.trim()) {
        Ok(Value::Object(m)) => format!("object {{{}}}", m.keys().map(String::as_str).collect::<Vec<_>>().join(", ")),
        Ok(Value::Array(a)) => format!("array of {}", a.len()),
        Ok(other) => format!("JSON {}", if other.is_string() { "string" } else { "scalar" }),
        Err(_) => format!("not JSON ({} bytes)", text.len()),
    }
}

/// Live ones first (by kind, then label or name), then the newest [`MAX_ENDED`] ended ones.
fn bounded(units: Vec<Service>) -> Vec<Service> {
    let (mut running, mut ended): (Vec<Service>, Vec<Service>) = units.into_iter().partition(|d| live(&d.state));
    running.sort_by(|a, b| (&a.kind, a.label.as_ref().unwrap_or(&a.name)).cmp(&(&b.kind, b.label.as_ref().unwrap_or(&b.name))));
    ended.sort_by_key(|d| std::cmp::Reverse(d.exited_at.unwrap_or(d.started_at)));
    ended.truncate(MAX_ENDED);
    running.extend(ended);
    running
}

/// Scopes with a live service first; then omp's order (global, projects, sessions), by folder or name.
fn sort_scopes(scopes: &mut [ServiceScope]) {
    let rank = |k: ServiceScopeKind| match k {
        ServiceScopeKind::Global => 0,
        ServiceScopeKind::Project => 1,
        ServiceScopeKind::Session => 2,
    };
    scopes.sort_by_cached_key(|s| {
        (
            !s.services.iter().any(|d| live(&d.state)),
            rank(s.kind),
            s.project_dir.clone().or_else(|| s.service.clone()).or_else(|| s.session.clone()).unwrap_or_default(),
        )
    });
}

// ── omp ≥ 19: one daemon's units ──

/// `omp ps --json` (`cli/ps-model.ts` `PsBoard`).
#[derive(Debug, Deserialize)]
struct PsBoard {
    /// Absent when no daemon runs and omp read its store.
    #[serde(default)]
    daemon: Option<PsDaemonInfo>,
    reports: Vec<PsScopeReport>,
}

/// `PsDaemonInfo`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PsDaemonInfo {
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    build: Option<String>,
    #[serde(default)]
    started_at: Option<Millis>,
}

/// `PsScopeReport`.
#[derive(Debug, Deserialize)]
struct PsScopeReport {
    scope: PsUnitScope,
    #[serde(default)]
    units: Vec<UnitSnapshot>,
}

/// `UnitScope` (`daemon/daemon-types.ts`): `{kind: "global"}`, `{kind: "project", dir}` or
/// `{kind: "session", id}`.
#[derive(Debug, Deserialize)]
struct PsUnitScope {
    kind: String,
    #[serde(default)]
    dir: Option<String>,
    #[serde(default)]
    id: Option<String>,
}

/// One unit (`daemon/daemon-types.ts` `UnitSnapshot`): a listing's row, what `omp ps
/// stop|kill|restart --json` print, and `omp ps info --json` but its launch spec (`proc`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnitSnapshot {
    id: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    key: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    generation: Option<String>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    pids: Vec<u32>,
    #[serde(default)]
    created_at: Millis,
    #[serde(default)]
    started_at: Millis,
    #[serde(default)]
    ready_at: Option<Millis>,
    #[serde(default)]
    exited_at: Option<Millis>,
    #[serde(default)]
    exit_code: Option<i32>,
    #[serde(default)]
    exit_reason: Option<String>,
    #[serde(default)]
    restart_count: u32,
    #[serde(default)]
    output_bytes: u64,
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    ready_match: Option<String>,
    #[serde(default)]
    ready_pending: Vec<String>,
    #[serde(default)]
    leases: Option<u32>,
    #[serde(default)]
    idle_at: Option<Millis>,
    #[serde(default)]
    policy: Option<UnitPolicy>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default = "yes")]
    supervised: bool,
    #[serde(default)]
    adopted: bool,
}

/// `UnitPolicy`: what keeps a unit alive.
#[derive(Debug, Deserialize)]
struct UnitPolicy {
    #[serde(default)]
    hold: String,
}

fn units_list(board: PsBoard, at: Millis) -> ServiceList {
    let daemon_pid = board.daemon.as_ref().and_then(|d| d.pid);
    let mut scopes: Vec<ServiceScope> = board
        .reports
        .into_iter()
        .filter_map(|r| {
            let (services, others): (Vec<Service>, Vec<Service>) = r.units.into_iter().map(unit_wire).partition(|s| s.kind.as_deref() == Some("proc"));
            let (services, omp_units) = (bounded(services), bounded(others));
            if services.is_empty() && omp_units.is_empty() {
                return None;
            }
            let PsUnitScope { kind, dir, id } = r.scope;
            let (scope_kind, key) = match kind.as_str() {
                "project" => (ServiceScopeKind::Project, format!("project:{}", dir.as_deref().unwrap_or_default())),
                "session" => (ServiceScopeKind::Session, format!("session:{}", id.as_deref().unwrap_or_default())),
                "global" => (ServiceScopeKind::Global, "global".to_string()),
                // A scope kind newer than TeleFlock: shown with the machine's, under its own name.
                other => (ServiceScopeKind::Global, other.to_string()),
            };
            Some(ServiceScope {
                kind: scope_kind,
                service: (!matches!(kind.as_str(), "project" | "session" | "global")).then_some(kind),
                runtime_dir: key,
                project_dir: dir.filter(|d| !d.is_empty() && scope_kind == ServiceScopeKind::Project),
                repo: None,
                worktree: None,
                session: id.filter(|s| !s.is_empty() && scope_kind == ServiceScopeKind::Session),
                agent_id: None,
                broker_pid: daemon_pid,
                services,
                omp_units,
            })
        })
        .collect();
    sort_scopes(&mut scopes);
    let offline = board.daemon.is_none();
    ServiceList {
        scopes,
        at,
        daemon: board.daemon.map(|d| ServiceDaemon { pid: d.pid, build: d.build, started_at: d.started_at }),
        offline: offline.then_some(true),
    }
}

fn unit_wire(u: UnitSnapshot) -> Service {
    let running = live(&u.state);
    let hold = u.policy.map(|p| p.hold).filter(|h| !h.is_empty());
    let pids = if running { u.pids } else { Vec::new() };
    Service {
        name: if u.key.is_empty() { u.id.clone() } else { clip(&u.key, MAX_NAME) },
        label: Some(u.label).filter(|l| !l.is_empty() && *l != u.key).map(|l| clip(&l, MAX_NAME)),
        id: u.id,
        kind: Some(u.kind).filter(|k| !k.is_empty()),
        generation: u.generation,
        state: u.state,
        pid: pids.first().copied(),
        pids,
        created_at: u.created_at,
        started_at: u.started_at,
        ready_at: u.ready_at,
        exited_at: u.exited_at,
        exit_code: u.exit_code,
        exit_reason: u.exit_reason.map(|r| clip(&r, 300)),
        restart_count: u.restart_count,
        output_bytes: u.output_bytes,
        owner: u.owner,
        agent_id: None,
        ready_match: u.ready_match.map(|m| clip(&m, 300)),
        ready_pending: if running { u.ready_pending } else { Vec::new() },
        persist: matches!(hold.as_deref(), Some("persist" | "detached")),
        detached: hold.as_deref() == Some("detached"),
        hold,
        leases: u.leases,
        idle_at: u.idle_at.filter(|_| running),
        adopted: u.adopted.then_some(true),
        command: u.command.map(|c| clip(shell_command(&c), MAX_COMMAND)),
        cwd: u.cwd,
        supervised: u.supervised,
        ports: vec![],
        ipv6_ports: vec![],
        ports_unconfirmed: None,
    }
}

/// The command a `bash` service runs: omp launches it as `omp __omp_worker_shell_process
/// [--source <file>] [--cwd <dir>] -- <command>` (`exec/shell-process-protocol.ts`).
fn shell_command(command: &str) -> &str {
    command
        .find("__omp_worker_shell_process")
        .and_then(|at| command[at..].find(" -- ").map(|i| &command[at + i + 4..]))
        .filter(|c| !c.trim().is_empty())
        .unwrap_or(command)
}

// ── older omp: a broker per scope ──

/// Older omp's `omp ps --json`: its scopes (`cli/ps-cli.ts` `runList`, omp 18).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PsScope {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    project_dir: Option<String>,
    #[serde(default)]
    service: Option<String>,
    #[serde(default)]
    runtime_dir: String,
    #[serde(default)]
    broker_pid: Option<u32>,
    #[serde(default)]
    daemons: Vec<PsDaemon>,
}

/// One broker process (pi-tui `DaemonSnapshot` plus the listing's `command`, `cwd`, `supervised`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PsDaemon {
    name: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    created_at: Millis,
    #[serde(default)]
    started_at: Millis,
    #[serde(default)]
    ready_at: Option<Millis>,
    #[serde(default)]
    exited_at: Option<Millis>,
    #[serde(default)]
    exit_code: Option<i32>,
    #[serde(default)]
    exit_reason: Option<String>,
    #[serde(default)]
    restart_count: u32,
    #[serde(default)]
    output_bytes: u64,
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    ready_match: Option<String>,
    #[serde(default)]
    persist: bool,
    #[serde(default)]
    detached: bool,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    /// Absent in action results (a live broker answered).
    #[serde(default = "yes")]
    supervised: bool,
}

fn yes() -> bool {
    true
}

fn wire(d: PsDaemon) -> Service {
    Service {
        name: d.name,
        id: d.id,
        kind: None,
        label: None,
        generation: None,
        state: d.state,
        pid: d.pid,
        pids: vec![],
        created_at: d.created_at,
        started_at: d.started_at,
        ready_at: d.ready_at,
        exited_at: d.exited_at,
        exit_code: d.exit_code,
        exit_reason: d.exit_reason.map(|r| clip(&r, 300)),
        restart_count: d.restart_count,
        output_bytes: d.output_bytes,
        owner: d.owner,
        agent_id: None,
        ready_match: d.ready_match.map(|m| clip(&m, 300)),
        ready_pending: vec![],
        persist: d.persist,
        detached: d.detached,
        hold: None,
        leases: None,
        idle_at: None,
        adopted: None,
        command: d.command.map(|c| clip(&c, MAX_COMMAND)),
        cwd: d.cwd,
        supervised: d.supervised,
        ports: vec![],
        ipv6_ports: vec![],
        ports_unconfirmed: None,
    }
}

fn brokers_list(scopes: Vec<PsScope>, at: Millis) -> ServiceList {
    let mut out: Vec<ServiceScope> = scopes
        .into_iter()
        .filter_map(|s| {
            let services = bounded(s.daemons.into_iter().map(wire).collect());
            (!services.is_empty()).then(|| ServiceScope {
                kind: if s.kind == "global" { ServiceScopeKind::Global } else { ServiceScopeKind::Project },
                runtime_dir: s.runtime_dir,
                project_dir: s.project_dir.filter(|d| !d.is_empty()),
                repo: None,
                worktree: None,
                service: s.service.filter(|d| !d.is_empty()),
                session: None,
                agent_id: None,
                broker_pid: s.broker_pid,
                services,
                omp_units: vec![],
            })
        })
        .collect();
    sort_scopes(&mut out);
    ServiceList { scopes: out, at, daemon: None, offline: None }
}

/// Longest path kept of a ready line's address.
const MAX_READY_PATH: usize = 200;

/// A loopback `http(s)://` address in a ready line ([`ready_url`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ReadyUrl {
    pub port: u16,
    /// Its path when it is not `/` (`/admin/`).
    pub path: Option<String>,
    /// Its host is IPv6 (`[::1]`, `[::]`): where it listens when nothing else says.
    pub ipv6: bool,
}

/// The first loopback `http(s)://` address in a ready line (colours removed: dev servers print
/// their address in colour on a terminal): its port and its path when that is not `/`
/// (`Local: http://localhost:4200/admin/` → 4200, `/admin/`). A path is a plain absolute one:
/// printable ASCII up to the next space or quote, without its query or fragment, kept only up to
/// [`MAX_READY_PATH`]; one that starts `//` or holds a `\` is dropped, since a browser reads either
/// as another site's address (`//evil.example/`, `/\evil.example/`).
pub(crate) fn ready_url(line: &str) -> Option<ReadyUrl> {
    let line = strip_ansi(line);
    for scheme in ["http://", "https://"] {
        let mut rest = line.as_str();
        while let Some(i) = rest.find(scheme) {
            rest = &rest[i + scheme.len()..];
            for host in ["127.0.0.1:", "localhost:", "0.0.0.0:", "[::1]:", "[::]:"] {
                if let Some(after) = rest.strip_prefix(host) {
                    let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
                    if let Ok(port) = digits.parse::<u16>()
                        && port > 0
                    {
                        let tail = &after[digits.len()..];
                        let end = tail.find(|c: char| !c.is_ascii_graphic() || matches!(c, '"' | '\'' | '<' | '>' | '`' | '?' | '#')).unwrap_or(tail.len());
                        let path = Some(&tail[..end])
                            .filter(|p| p.starts_with('/') && !p.starts_with("//") && !p.contains('\\') && *p != "/" && p.len() <= MAX_READY_PATH)
                            .map(str::to_string);
                        return Some(ReadyUrl { port, path, ipv6: host.starts_with('[') });
                    }
                }
            }
        }
    }
    None
}

/// `omp ps logs` prints the log, then `[<name>: <state>]` (omp ≥ 19: the unit's key).
fn parse_logs(stdout: &str, name: &str, at: Millis) -> ServiceLogs {
    let text = stdout.trim_end_matches(['\n', '\r']);
    let prefix = format!("[{name}: ");
    let (body, state) = match text.rsplit_once('\n').map_or(("", text), |(b, l)| (b, l)) {
        (body, last) if last.starts_with(&prefix) && last.ends_with(']') => {
            (body, Some(last[prefix.len()..last.len() - 1].to_string()))
        }
        _ => (text, None),
    };
    let mut body = body.to_string();
    if body.len() > MAX_LOG {
        let mut cut = body.len() - MAX_LOG;
        while !body.is_char_boundary(cut) {
            cut += 1;
        }
        let start = body[cut..].find('\n').map_or(cut, |i| cut + i + 1);
        body = body[start..].to_string();
    }
    ServiceLogs { text: body, state, at }
}

// ─── ports ──────────────────────────────────────────────────────────────────────────────────

#[cfg(windows)]
mod windows;

/// Which TCP ports a process tree listens on that the host's loopback reaches as the tree's own,
/// and at which address. The host's listening sockets (Linux `/proc/net/tcp{,6}`: every user's,
/// each with its owner's uid; macOS `lsof`: this user's, with their pid and uid, and `netstat -an`:
/// every user's, the ones `lsof` doesn't list being someone else's; Windows `GetExtendedTcpTable`:
/// every user's, each with the pid of the process that created it, someone else's unless that
/// process runs as this user and started no later than the socket was bound), the ones the tree
/// holds (Linux `/proc/<pid>/fd` → `socket:[inode]`; elsewhere by pid, the tree from the process
/// list, on Windows a child its listed parent's only where that parent started no later), and the
/// sockets a connection to `127.0.0.1:<port>` or `[::1]:<port>` lands on: those bound to that
/// address, else those bound to every address of its family (an IPv6 one takes IPv4 too unless it
/// is IPv6-only, which no table says). A port counts at `127.0.0.1` when the sockets taking it
/// there are all IPv4 ones of the tree and of this user, else at `[::1]` likewise, else not at all:
/// another process, perhaps another user's, would answer the preview there.
mod ports {
    use std::collections::{HashMap, HashSet};
    use std::net::{Ipv4Addr, Ipv6Addr};

    /// Processes searched per tree (a dev server's workers and their children).
    const MAX_TREE: usize = 512;
    /// How long `lsof` or `netstat` may take.
    #[cfg(target_os = "macos")]
    const TABLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

    /// The host's loopback address a port is reached at.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Loopback {
        /// `127.0.0.1`.
        V4,
        /// `[::1]`.
        V6,
    }

    /// What a listening socket's address is to the host's loopback.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Bound {
        /// `127.0.0.1` (also as `::ffff:127.0.0.1`).
        V4Loopback,
        /// Every IPv4 address (`0.0.0.0`).
        V4Any,
        /// `::1`.
        V6Loopback,
        /// Every IPv6 address (`::`), and IPv4's too unless it is IPv6-only.
        V6Any,
        /// Another address (`127.0.0.2`, a LAN address): neither `127.0.0.1` nor `::1` reaches it.
        Other,
    }

    /// A listening TCP socket of the host.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct Listener {
        pub port: u16,
        pub bound: Bound,
        /// Its owner, where the table says (not Windows).
        pub uid: Option<u32>,
        /// What holds it: its inode (Linux), else its process's pid, or `OTHERS` where that is no
        /// process of this user's (macOS: one `lsof` doesn't list; Windows: one not verified as
        /// this user's).
        pub holder: u64,
    }

    /// The host's listening sockets and what the process trees asked about hold.
    #[derive(Debug, Default)]
    pub struct Table {
        pub listeners: Vec<Listener>,
        /// Root pid → what its tree (it and its descendants) holds, as [`Listener::holder`].
        pub held: HashMap<u32, HashSet<u64>>,
        /// This user's uid (tf-hostd's effective one): a socket another uid owns is never the tree's.
        /// None on Windows, whose table names no uids: its `read` checks each socket's process.
        pub me: Option<u32>,
    }

    impl Table {
        /// The ports the trees of `pids` listen on that the host's loopback reaches as theirs, each
        /// with the address it is reached at.
        pub fn ports(&self, pids: &[u32]) -> Vec<(u16, Loopback)> {
            let held: HashSet<u64> = pids.iter().filter_map(|p| self.held.get(p)).flatten().copied().collect();
            let ours = |l: &Listener| held.contains(&l.holder) && !matches!((self.me, l.uid), (Some(me), Some(uid)) if uid != me);
            let mut ports: Vec<u16> = self.listeners.iter().filter(|l| l.bound != Bound::Other && held.contains(&l.holder)).map(|l| l.port).collect();
            ports.sort_unstable();
            ports.dedup();
            ports.into_iter().filter_map(|port| self.reached(port, &ours).map(|at| (port, at))).collect()
        }

        /// Where the host's loopback reaches `port` with only `ours` answering: `127.0.0.1` when the
        /// sockets a connection there lands on are all IPv4 ones of `ours` (an IPv6 one taking it
        /// may be IPv6-only and refuse: not counted), else `[::1]` when those there are all `ours`.
        fn reached(&self, port: u16, ours: &impl Fn(&Listener) -> bool) -> Option<Loopback> {
            // Those bound as the first of `order` that any is.
            let taking = |order: &[Bound]| -> Vec<&Listener> {
                order.iter().map(|b| self.listeners.iter().filter(|l| l.port == port && l.bound == *b).collect::<Vec<_>>()).find(|on| !on.is_empty()).unwrap_or_default()
            };
            let v4 = taking(&[Bound::V4Loopback, Bound::V4Any, Bound::V6Any]);
            if v4.first().is_some_and(|l| l.bound != Bound::V6Any) && v4.iter().all(|l| ours(l)) {
                return Some(Loopback::V4);
            }
            let v6 = taking(&[Bound::V6Loopback, Bound::V6Any]);
            (!v6.is_empty() && v6.iter().all(|l| ours(l))).then_some(Loopback::V6)
        }
    }

    /// The host's listening sockets and what the trees of `roots` hold; why not where they can't be read.
    #[cfg(target_os = "linux")]
    pub async fn read(roots: Vec<u32>) -> Result<Table, String> {
        tokio::task::spawn_blocking(move || {
            let mut listeners = Vec::new();
            let mut read = false;
            for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
                if let Ok(text) = std::fs::read_to_string(file) {
                    read = true;
                    listeners.extend(parse_net(&text));
                }
            }
            if !read {
                return Err("TeleFlock can't read this host's socket table (/proc/net/tcp)".to_string());
            }
            let held = if roots.is_empty() || listeners.is_empty() {
                HashMap::new()
            } else {
                let children = children_of();
                roots.iter().map(|&root| (root, tree(root, &children, |_, _| true).into_iter().flat_map(socket_inodes).collect())).collect()
            };
            // SAFETY: geteuid cannot fail.
            Ok(Table { listeners, held, me: Some(unsafe { libc::geteuid() }) })
        })
        .await
        .unwrap_or_else(|e| Err(format!("TeleFlock couldn't read this host's socket table: {e}")))
    }

    #[cfg(target_os = "macos")]
    pub async fn read(roots: Vec<u32>) -> Result<Table, String> {
        use crate::ops::git::run_cmd;
        use std::path::Path;
        let failed = |tool: &str, why: String| format!("TeleFlock couldn't list this host's listening sockets ({tool}: {why})");
        let lsof = ["-nP", "-w", "-iTCP", "-sTCP:LISTEN", "-Fpuftn"];
        let netstat = ["-an", "-p", "tcp"];
        let (lsof, netstat) = tokio::join!(
            run_cmd(Path::new("/usr/sbin/lsof"), &lsof, None, &[], None, TABLE_TIMEOUT),
            run_cmd(Path::new("/usr/sbin/netstat"), &netstat, None, &[], None, TABLE_TIMEOUT),
        );
        let lsof = lsof.map_err(|e| failed("lsof", e.to_string()))?;
        // lsof says nothing and exits 1 when nothing of this user's listens.
        if !lsof.ok() && !(lsof.stdout.is_empty() && lsof.stderr.trim().is_empty()) {
            return Err(failed("lsof", crate::util::clip(&lsof.message(), 200)));
        }
        let netstat = netstat.map_err(|e| failed("netstat", e.to_string()))?;
        if !netstat.ok() {
            return Err(failed("netstat", crate::util::clip(&netstat.message(), 200)));
        }
        let listeners = with_others(parse_lsof(&lsof.stdout_str()), parse_netstat_bsd(&netstat.stdout_str()));
        let held = tokio::task::spawn_blocking(move || trees(&roots, |_, _| true)).await.unwrap_or_default();
        // SAFETY: geteuid cannot fail.
        Ok(Table { listeners, held, me: Some(unsafe { libc::geteuid() }) })
    }

    /// This user's listeners (`lsof`, without root) and, held by nobody of theirs, every other one
    /// the system lists (`netstat`, whoever's): each socket `netstat` lists that no listener of
    /// this user's of the same port and address accounts for is another user's.
    #[cfg(any(test, target_os = "macos"))]
    pub fn with_others(mut mine: Vec<Listener>, all: Vec<(u16, Bound)>) -> Vec<Listener> {
        let mut unmatched: Vec<(u16, Bound)> = mine.iter().map(|l| (l.port, l.bound)).collect();
        let others: Vec<Listener> = all
            .into_iter()
            .filter(|socket| match unmatched.iter().position(|m| m == socket) {
                Some(i) => {
                    unmatched.swap_remove(i);
                    false
                }
                None => true,
            })
            .map(|(port, bound)| Listener { port, bound, uid: None, holder: OTHERS })
            .collect();
        mine.extend(others);
        mine
    }

    /// What holds a socket no process of this user's holds (macOS: one whose pid `lsof` doesn't
    /// list; Windows: one whose process isn't verified as this user's). Never a tree's, it still
    /// takes its port.
    #[cfg(any(test, target_os = "macos", windows))]
    pub const OTHERS: u64 = u64::MAX;

    /// macOS `netstat -an -p tcp`: every listening TCP socket, whoever's (no pid or owner):
    /// `tcp4` / `tcp6` (IPv6 only) / `tcp46` (both), its address `<address>.<port>` (`*` for every
    /// address, an IPv6 scope after `%`).
    #[cfg(any(test, target_os = "macos"))]
    pub fn parse_netstat_bsd(text: &str) -> Vec<(u16, Bound)> {
        text.lines()
            .filter_map(|line| {
                let f: Vec<&str> = line.split_whitespace().collect();
                if f.len() < 6 || f[5] != "LISTEN" || !f[0].starts_with("tcp") {
                    return None;
                }
                let (addr, port) = f[3].rsplit_once('.')?;
                let bound = match (addr, f[0]) {
                    ("*", "tcp4") => Bound::V4Any,
                    ("*", _) => Bound::V6Any,
                    (addr, _) => printed_bound(addr.split('%').next()?).unwrap_or(Bound::Other),
                };
                Some((port.parse().ok()?, bound))
            })
            .collect()
    }

    /// Windows: `GetExtendedTcpTable`'s listening sockets (IPv4 and IPv6), each with the pid of the
    /// process that created it and when it was bound. Windows keeps that pid on a socket its
    /// creator handed on before exiting, and a process's parent pid after that parent exits; a later
    /// process, another user's or the tree's, may reuse either. So a socket is held by its pid only
    /// where that is a tree's process that runs as this user (its token's SID is tf-hostd's) and
    /// started no later than the socket was bound, any other by [`OTHERS`] ([`holder`]); and a child
    /// joins its listed parent's tree only where both start times are known and the parent's is no
    /// later ([`parent_of`]). Where the table gives a tree's socket no bind time (Windows before 10
    /// may not, Wine never does), nothing tells its creator from a later process with its pid: no
    /// table, so the ports are unconfirmed.
    #[cfg(windows)]
    pub async fn read(roots: Vec<u32>) -> Result<Table, String> {
        use super::windows;
        tokio::task::spawn_blocking(move || {
            let sockets = windows::listening().map_err(|e| format!("TeleFlock couldn't list this host's listening sockets ({e})"))?;
            let me = crate::secure::current_user_sid().map_err(|e| format!("TeleFlock couldn't read its own Windows user ({e})"))?;
            let mut started: HashMap<u32, Option<u64>> = HashMap::new();
            let held = trees(&roots, |parent, child| {
                let mut at = |pid: u32| *started.entry(pid).or_insert_with(|| windows::started(pid));
                parent_of(at(parent), at(child))
            });
            // Only a tree's process holds a tree's socket: no other process is opened.
            let in_trees: HashSet<u64> = held.values().flatten().copied().collect();
            let mut processes: HashMap<u32, Option<(u64, bool)>> = HashMap::new();
            let listeners: Vec<Listener> = sockets
                .into_iter()
                .map(|s| {
                    let in_tree = in_trees.contains(&u64::from(s.pid));
                    let held_by = holder(s.pid, s.bound_at, in_tree, || *processes.entry(s.pid).or_insert_with(|| windows::process(s.pid, &me)))
                        .ok_or_else(|| format!("TeleFlock can't tell which process listens on this host's ports (Windows gives no bind time for the socket on port {})", s.port))?;
                    let bound = match s.ip {
                        std::net::IpAddr::V4(ip) => v4(ip),
                        std::net::IpAddr::V6(ip) => v6(ip),
                    };
                    Ok(Listener { port: s.port, bound, uid: None, holder: held_by })
                })
                .collect::<Result<_, String>>()?;
            Ok(Table { listeners, held, me: None })
        })
        .await
        .unwrap_or_else(|e| Err(format!("TeleFlock couldn't read this host's socket table: {e}")))
    }

    /// [`Listener::holder`] of a socket in Windows' table: its creator's `pid` where that is a
    /// process of a tree asked about (`in_tree`) that runs as this user and started no later than
    /// the socket was bound (`process`: when it started and whether it runs as this user, none
    /// where it can't be opened or read), else [`OTHERS`]: one that started later reused the pid of
    /// the socket's exited creator. None where it is a tree's process but the table gives no bind
    /// time (`bound_at`).
    #[cfg(any(test, windows))]
    pub fn holder(pid: u32, bound_at: Option<u64>, in_tree: bool, process: impl FnOnce() -> Option<(u64, bool)>) -> Option<u64> {
        if !in_tree {
            return Some(OTHERS);
        }
        let bound = bound_at?;
        let ours = process().is_some_and(|(started, mine)| mine && started <= bound);
        Some(if ours { u64::from(pid) } else { OTHERS })
    }

    /// Whether a process is the child of the parent the process list names (Windows, which keeps
    /// an exited parent's pid there): both start times known, the parent's no later; a parent that
    /// started after its child reused that pid.
    #[cfg(any(test, windows))]
    pub fn parent_of(parent_started: Option<u64>, child_started: Option<u64>) -> bool {
        matches!((parent_started, child_started), (Some(parent), Some(child)) if parent <= child)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    pub async fn read(_roots: Vec<u32>) -> Result<Table, String> {
        Err("TeleFlock can't read this system's socket table".to_string())
    }

    /// `/proc/net/tcp{,6}`: its listening sockets, each held by its inode.
    #[cfg(any(test, target_os = "linux"))]
    pub fn parse_net(text: &str) -> Vec<Listener> {
        text.lines()
            .skip(1)
            .filter_map(|line| {
                // sl, local_address, rem_address, st, tx:rx, tr:when, retrnsmt, uid, timeout, inode
                let mut f = line.split_whitespace();
                let local = f.nth(1)?;
                if f.nth(1)? != "0A" {
                    return None;
                }
                let uid: u32 = f.nth(3)?.parse().ok()?;
                let inode: u64 = f.nth(1)?.parse().ok()?;
                let (addr, port) = local.split_once(':')?;
                let port = u16::from_str_radix(port, 16).ok()?;
                (inode != 0).then_some(Listener { port, bound: kernel_bound(addr)?, uid: Some(uid), holder: inode })
            })
            .collect()
    }

    /// A kernel-printed address (each 32-bit word as the native u32 it is in memory, 8 hex digits).
    #[cfg(any(test, target_os = "linux"))]
    fn kernel_bound(hex: &str) -> Option<Bound> {
        let word = |i: usize| hex.get(i * 8..i * 8 + 8).and_then(|w| u32::from_str_radix(w, 16).ok()).map(u32::to_ne_bytes);
        match hex.len() {
            8 => Some(v4(Ipv4Addr::from(word(0)?))),
            32 => {
                let mut bytes = [0u8; 16];
                for i in 0..4 {
                    bytes[i * 4..i * 4 + 4].copy_from_slice(&word(i)?);
                }
                Some(v6(Ipv6Addr::from(bytes)))
            }
            _ => None,
        }
    }

    fn v4(ip: Ipv4Addr) -> Bound {
        if ip == Ipv4Addr::LOCALHOST {
            Bound::V4Loopback
        } else if ip.is_unspecified() {
            Bound::V4Any
        } else {
            Bound::Other
        }
    }

    fn v6(ip: Ipv6Addr) -> Bound {
        match ip.to_ipv4_mapped() {
            Some(ip) => v4(ip),
            None if ip.is_loopback() => Bound::V6Loopback,
            None if ip.is_unspecified() => Bound::V6Any,
            None => Bound::Other,
        }
    }

    /// An address as `lsof` and `netstat` print it (`127.0.0.1`, `[::1]`, `0.0.0.0`, `[::]`).
    #[cfg(any(test, target_os = "macos"))]
    fn printed_bound(addr: &str) -> Option<Bound> {
        let addr = addr.strip_prefix('[').and_then(|a| a.strip_suffix(']')).unwrap_or(addr);
        match addr.parse::<std::net::IpAddr>().ok()? {
            std::net::IpAddr::V4(ip) => Some(v4(ip)),
            std::net::IpAddr::V6(ip) => Some(v6(ip)),
        }
    }

    /// `lsof -F puftn` of the listening TCP sockets: per process `p<pid>` and `u<uid>`, per socket
    /// `f<fd>`, `t<IPv4|IPv6>` and `n<address>:<port>` (`*` for every address); each held by its pid.
    #[cfg(any(test, target_os = "macos"))]
    pub fn parse_lsof(text: &str) -> Vec<Listener> {
        let mut out = Vec::new();
        let (mut pid, mut uid): (Option<u32>, Option<u32>) = (None, None);
        let (mut family, mut name): (Option<&str>, Option<&str>) = (None, None);
        for line in text.lines() {
            let Some(value) = line.get(1..) else { continue };
            match line.as_bytes().first() {
                Some(b'p' | b'f') => {
                    out.extend(lsof_listener(pid, uid, family.take(), name.take()));
                    if line.starts_with('p') {
                        pid = value.parse().ok();
                        uid = None;
                    }
                }
                Some(b'u') => uid = value.parse().ok(),
                Some(b't') => family = Some(value),
                Some(b'n') => name = Some(value),
                _ => {}
            }
        }
        out.extend(lsof_listener(pid, uid, family, name));
        out
    }

    #[cfg(any(test, target_os = "macos"))]
    fn lsof_listener(pid: Option<u32>, uid: Option<u32>, family: Option<&str>, name: Option<&str>) -> Option<Listener> {
        let (addr, port) = name?.split(' ').next()?.rsplit_once(':')?;
        let bound = match (addr, family?) {
            ("*", "IPv4") => Bound::V4Any,
            ("*", "IPv6") => Bound::V6Any,
            (addr, _) => printed_bound(addr)?,
        };
        Some(Listener { port: port.parse().ok()?, bound, uid, holder: u64::from(pid?) })
    }

    /// Root pid → the pids of its tree, from the process list: each child its listed parent's where
    /// `linked(parent, child)`.
    #[cfg(any(target_os = "macos", windows))]
    fn trees(roots: &[u32], mut linked: impl FnMut(u32, u32) -> bool) -> HashMap<u32, HashSet<u64>> {
        use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
        if roots.is_empty() {
            return HashMap::new();
        }
        let mut sys = System::new();
        sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, p) in sys.processes() {
            if let Some(parent) = p.parent() {
                children.entry(parent.as_u32()).or_default().push(pid.as_u32());
            }
        }
        roots.iter().map(|&root| (root, tree(root, &children, &mut linked).into_iter().map(u64::from).collect())).collect()
    }

    /// ppid → children, from every `/proc/<pid>/stat`.
    #[cfg(target_os = "linux")]
    fn children_of() -> HashMap<u32, Vec<u32>> {
        let mut map: HashMap<u32, Vec<u32>> = HashMap::new();
        let Ok(dir) = std::fs::read_dir("/proc") else { return map };
        for entry in dir.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
            let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { continue };
            if let Some(ppid) = stat_ppid(&stat) {
                map.entry(ppid).or_default().push(pid);
            }
        }
        map
    }

    /// The parent pid in `/proc/<pid>/stat` (after the `(comm)`, which may hold spaces and parens).
    #[cfg(any(test, target_os = "linux"))]
    pub fn stat_ppid(stat: &str) -> Option<u32> {
        let rest = &stat[stat.rfind(')')? + 1..];
        rest.split_whitespace().nth(1)?.parse().ok()
    }

    /// `root` and its descendants, breadth first, at most [`MAX_TREE`]: each child its parent lists
    /// where `linked(parent, child)`.
    pub fn tree(root: u32, children: &HashMap<u32, Vec<u32>>, mut linked: impl FnMut(u32, u32) -> bool) -> Vec<u32> {
        let mut out = vec![root];
        let mut seen: HashSet<u32> = HashSet::from([root]);
        let mut i = 0;
        while i < out.len() && out.len() < MAX_TREE {
            let parent = out[i];
            for &c in children.get(&parent).into_iter().flatten() {
                if out.len() < MAX_TREE && !seen.contains(&c) && linked(parent, c) {
                    seen.insert(c);
                    out.push(c);
                }
            }
            i += 1;
        }
        out
    }

    /// Socket inodes a process holds open.
    #[cfg(target_os = "linux")]
    fn socket_inodes(pid: u32) -> Vec<u64> {
        let Ok(dir) = std::fs::read_dir(format!("/proc/{pid}/fd")) else { return vec![] };
        dir.flatten()
            .filter_map(|e| std::fs::read_link(e.path()).ok())
            .filter_map(|link| {
                let s = link.to_str()?;
                s.strip_prefix("socket:[")?.strip_suffix(']')?.parse().ok()
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A sanitized `omp ps --all --json` of omp 19.7.0 (daemon 19.6.1): its shape and field sets
    /// as a real host printed them, with made-up ids, folders and commands.
    const BOARD: &str = include_str!("testdata/omp-ps-19.7.0.json");

    /// Trimmed from a real `omp ps --all --json` (omp 18.13.3).
    const PS: &str = r#"[
      { "kind": "project", "projectDir": "/root/TeleFlock", "runtimeDir": "/root/.omp/run/daemons/6d190fd66d150fe4", "brokerPid": 2437062,
        "daemons": [
          { "name": "omp.browser.headless", "id": "73ce", "state": "ready", "pid": 815962, "createdAt": 1793095575013,
            "startedAt": 1793095575013, "readyAt": 1793095575152, "restartCount": 0, "outputBytes": 18333,
            "readyMatch": "DevTools listening on ws://127.0.0.1:42881/devtools/browser/1126d2ab", "persist": false, "detached": false,
            "command": "/root/.omp/puppeteer/chrome --headless=new", "cwd": "/root/TeleFlock", "supervised": true },
          { "name": "subagents-vite", "id": "f094", "state": "failed", "createdAt": 1793276031840, "startedAt": 1793276031842,
            "readyAt": 1793276033353, "exitedAt": 1793276314129, "exitCode": 143, "restartCount": 0, "outputBytes": 164,
            "owner": "01a1878e-119b-710c-8e1c-281aace51370", "persist": false, "detached": false,
            "command": "/bin/bash -l -c bunx vite --host 127.0.0.1 --port 7434 --strictPort", "cwd": "/root/TeleFlock", "supervised": true },
          { "name": "vite-lastfixes2", "id": "ebb2", "state": "exited", "createdAt": 1793257387989, "startedAt": 1793257387993,
            "exitedAt": 1793257471325, "exitCode": 143, "restartCount": 0, "outputBytes": 163, "persist": false, "detached": false,
            "supervised": true },
          { "name": "lab-web", "id": "aa11", "state": "running", "pid": 4242, "createdAt": 1, "startedAt": 2, "restartCount": 1,
            "outputBytes": 10, "owner": "S1", "readyMatch": "Serving HTTP on 127.0.0.1 port 47591 (http://127.0.0.1:47591/) ...",
            "persist": false, "detached": false, "supervised": true }
        ] },
      { "kind": "project", "projectDir": "/tmp", "runtimeDir": "/root/.omp/run/daemons/0355", "brokerPid": 2497588, "daemons": [] },
      { "kind": "global", "service": "browser-relay", "runtimeDir": "/root/.omp/run/daemons/global/browser-relay",
        "daemons": [ { "name": "omp.browser.relay", "id": "018f", "state": "exited", "createdAt": 1793270899158,
          "startedAt": 1793270899159, "exitedAt": 1793271619927, "exitCode": 0, "restartCount": 0, "outputBytes": 241,
          "persist": false, "detached": false, "command": "/root/.local/bin/omp browser-relay --port 9224", "supervised": false } ] },
      { "kind": "project", "projectDir": "/root/a", "runtimeDir": "/r/a", "daemons": [
          { "name": "old", "id": "1", "state": "exited", "createdAt": 1, "startedAt": 1, "exitedAt": 5, "restartCount": 0,
            "outputBytes": 0, "persist": false, "detached": false, "supervised": false } ] }
    ]"#;

    fn names(services: &[Service]) -> Vec<(&str, &str)> {
        services.iter().map(|s| (s.label.as_deref().unwrap_or(&s.name), s.state.as_str())).collect()
    }

    #[test]
    fn reads_omp_19s_units_by_scope() {
        let (model, list) = parse_list(BOARD, 99).unwrap();
        assert_eq!((model, list.at, list.offline), (Model::Units, 99, None));
        let daemon = list.daemon.as_ref().unwrap();
        assert_eq!((daemon.pid, daemon.build.as_deref()), (Some(6100), Some("19.6.1+1797246912895944")));
        // The scope running a command first, then omp's order: global, projects, sessions.
        let keys: Vec<&str> = list.scopes.iter().map(|s| s.runtime_dir.as_str()).collect();
        assert_eq!(
            keys,
            ["project:/home/lab/src/shop", "global", "project:/home/lab/src/shop/.wt/fix-cart", "session:0198a1b2-0000-7000-8000-00000000000a", "session:0198a1b2-0000-7000-8000-00000000000b"]
        );
        let shop = &list.scopes[0];
        assert_eq!((shop.kind, shop.project_dir.as_deref(), shop.broker_pid), (ServiceScopeKind::Project, Some("/home/lab/src/shop"), Some(6100)));
        // The commands (`proc` units): live ones by name, then ended ones newest first; omp's own units apart.
        assert_eq!(names(&shop.services), [("api", "starting"), ("omp.browser.headless", "ready"), ("tunnel", "running"), ("web", "ready"), ("migrate", "failed"), ("preview", "exited")]);
        assert_eq!(names(&shop.omp_units), [("lsp rust-analyzer", "ready")]);
        let web = &shop.services[3];
        assert_eq!((web.id.as_str(), web.generation.as_deref()), ("5d0c1a7e-0000-4000-8000-000000000001", Some("9b1e0000-0000-4000-8000-000000000001")));
        assert_eq!((web.kind.as_deref(), web.label.as_deref(), web.pid, web.pids.as_slice()), (Some("proc"), None, Some(4242), &[4242, 4251][..]));
        assert_eq!((web.owner.as_deref(), web.restart_count, web.hold.as_deref(), web.leases), (Some("0198a1b2-0000-7000-8000-00000000000a"), 1, Some("leases"), Some(1)));
        // A `bash` service's command is the agent's, without omp's shell wrapper.
        assert_eq!(web.command.as_deref(), Some("bunx vite --host 127.0.0.1 --port 5173 --strictPort"));
        assert_eq!(web.ready_match.as_deref(), Some("➜  Local:   http://127.0.0.1:5173/"));
        let api = &shop.services[0];
        assert_eq!((api.ready_pending.as_slice(), api.ready_at), (&["port".to_string()][..], None));
        let tunnel = &shop.services[2];
        assert_eq!((tunnel.adopted, tunnel.supervised, tunnel.command.as_deref()), (Some(true), false, Some("/usr/bin/ssh -N -L 8443:127.0.0.1:443 lab@example.invalid")));
        assert_eq!((tunnel.hold.as_deref(), tunnel.persist, tunnel.detached), (Some("detached"), true, true));
        // An ended unit keeps no processes, however omp stored them.
        let migrate = &shop.services[4];
        assert_eq!((migrate.pid, migrate.pids.is_empty(), migrate.exit_code, migrate.exit_reason.as_deref()), (None, true, Some(1), Some("exit 1")));
        let global = &list.scopes[1];
        assert!(global.services.is_empty());
        assert_eq!(names(&global.omp_units), [("agent mesh", "ready"), ("mcp github", "ready"), ("mcp linear", "ready"), ("text prediction (/home/lab/.omp/agent)", "ready"), ("session leases", "ready")]);
        // omp's keys for its own units are opaque; the label names them.
        assert!(global.omp_units[1].name.starts_with("sha256:"), "{}", global.omp_units[1].name);
        let session = &list.scopes[3];
        assert_eq!((session.kind, session.session.as_deref(), session.project_dir.as_deref()), (ServiceScopeKind::Session, Some("0198a1b2-0000-7000-8000-00000000000a"), None));
        assert_eq!(names(&session.omp_units), [("js eval", "running"), ("python eval (python3)", "running")]);
        assert_eq!((session.omp_units[0].kind.as_deref(), session.omp_units[0].pid, session.omp_units[0].supervised), (Some("external"), Some(7001), false));
    }

    #[test]
    fn reads_omp_19s_store_without_a_daemon() {
        let json = r#"{ "reports": [ { "scope": { "kind": "project", "dir": "/p" }, "units": [
            { "id": "u1", "kind": "proc", "scope": { "kind": "project", "dir": "/p" }, "key": "web", "label": "web", "generation": "g1",
              "state": "exited", "pids": [12], "createdAt": 1, "startedAt": 2, "exitedAt": 3, "exitReason": "daemon exited", "restartCount": 0,
              "outputBytes": 0, "leases": 0, "policy": { "hold": "leases", "idleMs": 0, "onIdle": "stop", "restart": "no", "survive": "none" },
              "supervised": false } ] },
          { "scope": { "kind": "machine" }, "units": [ { "id": "u2", "kind": "infer", "key": "k", "label": "inference", "state": "ready" } ] } ] }"#;
        let (model, list) = parse_list(json, 0).unwrap();
        assert_eq!((model, list.offline, list.daemon.is_none()), (Model::Units, Some(true), true));
        let p = &list.scopes.iter().find(|s| s.kind == ServiceScopeKind::Project).unwrap();
        assert_eq!((p.broker_pid, p.services[0].exit_reason.as_deref(), p.services[0].pid), (None, Some("daemon exited"), None));
        // A scope kind newer than TeleFlock is shown with the machine's, under its own name.
        let other = list.scopes.iter().find(|s| s.service.as_deref() == Some("machine")).unwrap();
        assert_eq!((other.kind, other.runtime_dir.as_str(), other.omp_units[0].label.as_deref()), (ServiceScopeKind::Global, "machine", Some("inference")));
    }

    #[test]
    fn reads_older_omps_brokers() {
        let (model, list) = parse_list(PS, 99).unwrap();
        assert_eq!((model, list.at, list.daemon.is_none(), list.offline), (Model::Brokers, 99, true, None));
        // Empty scopes dropped; the scope with something running first, then omp's order.
        let keys: Vec<_> = list.scopes.iter().map(|s| s.project_dir.clone().or(s.service.clone()).unwrap()).collect();
        assert_eq!(keys, ["/root/TeleFlock", "browser-relay", "/root/a"]);
        let tf = &list.scopes[0];
        assert_eq!((tf.kind, tf.broker_pid, tf.omp_units.is_empty()), (ServiceScopeKind::Project, Some(2437062), true));
        // Live ones by name, then ended ones newest first.
        let names: Vec<_> = tf.services.iter().map(|s| (s.name.as_str(), s.state.as_str())).collect();
        assert_eq!(names, [("lab-web", "running"), ("omp.browser.headless", "ready"), ("subagents-vite", "failed"), ("vite-lastfixes2", "exited")]);
        let web = &tf.services[0];
        assert_eq!((web.pid, web.restart_count, web.owner.as_deref(), web.supervised, web.kind.as_deref()), (Some(4242), 1, Some("S1"), true, None));
        let vite = &tf.services[2];
        assert_eq!((vite.exit_code, vite.exited_at), (Some(143), Some(1793276314129)));
        assert_eq!(vite.command.as_deref(), Some("/bin/bash -l -c bunx vite --host 127.0.0.1 --port 7434 --strictPort"));
        let relay = &list.scopes[1];
        assert_eq!((relay.kind, relay.service.as_deref(), relay.services[0].supervised), (ServiceScopeKind::Global, Some("browser-relay"), false));
    }

    #[test]
    fn an_unknown_shape_is_said_plainly() {
        for (out, shape) in [("not json", "not JSON (8 bytes)"), ("\"text\"", "JSON string"), (r#"{"units": {}}"#, "object {units}"), (r#"[{"daemons": 3}]"#, "array of 1")] {
            let e = parse_list(out, 0).unwrap_err();
            assert_eq!(e.shape, shape, "{out}");
        }
        let e = unreadable(Some("19.7.0"));
        assert_eq!((e.code.as_str(), e.message.as_str()), ("unsupported", "TeleFlock can't read omp 19.7.0's services list yet"));
        assert!(!e.hint.unwrap_or_default().contains("invalid type"));
        assert_eq!(unreadable(None).message, "TeleFlock can't read this omp's services list yet");
        // A warning omp printed before its JSON doesn't hide it.
        assert!(parse_list("Warning: something\n{\"reports\": []}\n", 0).is_ok());
    }

    #[test]
    fn caps_ended_services_per_scope() {
        let daemons: Vec<String> = (0..30)
            .map(|i| format!(r#"{{ "name": "d{i}", "state": "exited", "createdAt": 1, "startedAt": 1, "exitedAt": {i}, "persist": false, "detached": false }}"#))
            .collect();
        let json = format!(r#"[{{ "kind": "project", "projectDir": "/p", "runtimeDir": "/r", "daemons": [{}] }}]"#, daemons.join(","));
        let s = &parse_list(&json, 0).unwrap().1.scopes[0].services;
        assert_eq!(s.len(), MAX_ENDED);
        assert_eq!((s[0].name.as_str(), s[MAX_ENDED - 1].name.as_str()), ("d29", "d10"));
        let units: Vec<String> = (0..30)
            .map(|i| format!(r#"{{ "id": "u{i}", "kind": "{}", "key": "d{i}", "state": "failed", "exitedAt": {i} }}"#, if i % 2 == 0 { "proc" } else { "external" }))
            .collect();
        let json = format!(r#"{{ "reports": [ {{ "scope": {{ "kind": "session", "id": "s" }}, "units": [{}] }} ] }}"#, units.join(","));
        let scope = &parse_list(&json, 0).unwrap().1.scopes[0];
        assert_eq!((scope.services.len(), scope.omp_units.len(), scope.services[0].name.as_str()), (15, 15, "d28"));
    }

    use ports::{Bound, Listener, Loopback, Table};

    /// A listening socket of `uid`, held by `holder` (an inode).
    fn sock(port: u16, bound: Bound, uid: u32, holder: u64) -> Listener {
        Listener { port, bound, uid: Some(uid), holder }
    }

    /// A table of this user (1000) where root pid → the holders of its tree.
    fn table(listeners: Vec<Listener>, held: &[(u32, &[u64])]) -> Table {
        Table { listeners, held: held.iter().map(|(root, h)| (*root, h.iter().copied().collect())).collect(), me: Some(1000) }
    }

    #[test]
    fn ports_come_from_every_process_of_a_unit() {
        let (_, list) = parse_list(BOARD, 0).unwrap();
        let shop = &list.scopes[0];
        let web = shop.services.iter().find(|s| s.name == "web").unwrap();
        let migrate = shop.services.iter().find(|s| s.name == "migrate").unwrap();
        // web's two processes (4242, its worker 4251): its page, HMR, a worker sharing the page's port.
        let t = Ok(table(
            vec![sock(5173, Bound::V4Loopback, 1000, 1), sock(24678, Bound::V4Any, 1000, 2), sock(5173, Bound::V4Loopback, 1000, 3), sock(9, Bound::V4Any, 1000, 9)],
            &[(4242, &[1]), (4251, &[2, 3]), (5001, &[9])],
        ));
        assert_eq!(ports_of(web, &t), Listening { ports: vec![5173, 24678], ipv6: vec![], unconfirmed: None });
        assert_eq!(ports_of(migrate, &t), Listening::default());
        // Without a table the ready line's port, unconfirmed: nothing says web is what answers there.
        let none = Err("TeleFlock couldn't list this host's listening sockets (lsof: boom)".to_string());
        assert_eq!(ports_of(web, &none), Listening { ports: vec![5173], ipv6: vec![], unconfirmed: Some("TeleFlock couldn't list this host's listening sockets (lsof: boom)".into()) });
        // A process omp names none of can't be looked up either.
        let mut adopted = web.clone();
        (adopted.pid, adopted.pids) = (None, vec![]);
        adopted.ready_match = Some("listening on http://[::1]:8443/".into());
        let found = ports_of(&adopted, &t);
        assert_eq!((found.ports, found.ipv6), (vec![8443], vec![8443]));
        assert!(found.unconfirmed.is_some_and(|w| w.contains("names no process")));
    }

    #[test]
    fn a_port_counts_where_only_the_tree_answers() {
        let at = |listeners: Vec<Listener>| table(listeners, &[(7, &[1, 2])]).ports(&[7]);
        // Vite on `localhost` where that is `::1` (Node ≥ 17): IPv6 loopback only.
        assert_eq!(at(vec![sock(5173, Bound::V6Loopback, 1000, 1)]), [(5173, Loopback::V6)]);
        // IPv4 loopback, every IPv4 address, both loopbacks: 127.0.0.1.
        assert_eq!(at(vec![sock(3000, Bound::V4Loopback, 1000, 1)]), [(3000, Loopback::V4)]);
        assert_eq!(at(vec![sock(3000, Bound::V4Any, 1000, 1)]), [(3000, Loopback::V4)]);
        assert_eq!(at(vec![sock(3000, Bound::V4Loopback, 1000, 1), sock(3000, Bound::V6Loopback, 1000, 2)]), [(3000, Loopback::V4)]);
        // `::` (Node's default): `[::1]` reaches it whether or not it takes IPv4 too.
        assert_eq!(at(vec![sock(3000, Bound::V6Any, 1000, 1)]), [(3000, Loopback::V6)]);
        // Another address only (127.0.0.2, a LAN address): no loopback reaches it.
        assert!(at(vec![sock(3000, Bound::Other, 1000, 1)]).is_empty());
    }

    #[test]
    fn a_port_another_users_process_answers_is_not_the_trees() {
        // Vite on [::1]:5173 only; another user took 127.0.0.1:5173: the preview goes to ::1.
        let t = table(vec![sock(5173, Bound::V4Loopback, 1001, 50), sock(5173, Bound::V6Loopback, 1000, 1)], &[(7, &[1])]);
        assert_eq!(t.ports(&[7]), [(5173, Loopback::V6)]);
        // Both loopbacks are someone else's (a more specific bind takes the connection): not at all.
        let t = table(vec![sock(3000, Bound::V4Any, 1000, 1), sock(3000, Bound::V4Loopback, 1001, 50)], &[(7, &[1])]);
        assert!(t.ports(&[7]).is_empty());
        let t = table(vec![sock(3000, Bound::V6Any, 1000, 1), sock(3000, Bound::V6Loopback, 1001, 50), sock(3000, Bound::V4Any, 1001, 51)], &[(7, &[1])]);
        assert!(t.ports(&[7]).is_empty());
        // Sockets shared out to another process of this user (SO_REUSEPORT) aren't all the tree's.
        let t = table(vec![sock(3000, Bound::V4Any, 1000, 1), sock(3000, Bound::V4Any, 1000, 60)], &[(7, &[1])]);
        assert!(t.ports(&[7]).is_empty());
        // A socket the tree holds but another uid owns (handed over, or a child run as another user).
        let t = table(vec![sock(3000, Bound::V4Loopback, 1001, 1)], &[(7, &[1])]);
        assert!(t.ports(&[7]).is_empty());
        // Where the table names no owners (Windows, whose `read` holds a socket by its pid only
        // where that process is verified as this user's, any other by OTHERS), the tree's own
        // socket is enough, and another's taking the port first keeps it from the tree.
        let mut t = table(vec![Listener { port: 3000, bound: Bound::V4Any, uid: None, holder: 7 }], &[(7, &[7])]);
        t.me = None;
        assert_eq!(t.ports(&[7]), [(3000, Loopback::V4)]);
        t.listeners.push(Listener { port: 3000, bound: Bound::V4Loopback, uid: None, holder: ports::OTHERS });
        assert!(t.ports(&[7]).is_empty());
    }

    #[test]
    fn project_folders_name_their_repository_and_worktree() {
        let tmp = std::env::temp_dir().join(format!("tf-services-names-{}", std::process::id()));
        let main = tmp.join("shop");
        let wt = tmp.join("wt/fix-cart");
        std::fs::create_dir_all(main.join(".git/worktrees/fix-cart")).unwrap();
        std::fs::create_dir_all(main.join("web/src")).unwrap();
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", main.join(".git/worktrees/fix-cart").display())).unwrap();
        let bare = tmp.join("lib.git");
        std::fs::create_dir_all(bare.join("worktrees/main")).unwrap();
        let bare_wt = tmp.join("lib-main");
        std::fs::create_dir_all(&bare_wt).unwrap();
        std::fs::write(bare_wt.join(".git"), "gitdir: ../lib.git/worktrees/main\n").unwrap();
        let plain = tmp.join("notes");
        std::fs::create_dir_all(&plain).unwrap();
        let some = |s: &str| Some(s.to_string());
        assert_eq!(project_names(&main), (some("shop"), None));
        assert_eq!(project_names(&main.join("web/src")), (some("shop"), None));
        assert_eq!(project_names(&wt), (some("shop"), some("fix-cart")));
        assert_eq!(project_names(&bare_wt), (some("lib"), some("main")));
        if !tmp.ancestors().any(|a| a.join(".git").exists()) {
            assert_eq!(project_names(&plain), (None, None));
        }
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn ready_line_ports() {
        let port = |line: &str| ready_url(line).map(|r| (r.port, r.ipv6));
        assert_eq!(port("  ➜  Local:   http://localhost:5173/"), Some((5173, false)));
        assert_eq!(port("Serving HTTP on 127.0.0.1 port 47591 (http://127.0.0.1:47591/) ..."), Some((47591, false)));
        assert_eq!(port("listening on https://[::1]:8443"), Some((8443, true)));
        // DevTools' websocket and other hosts are no preview.
        assert_eq!(port("DevTools listening on ws://127.0.0.1:42881/devtools"), None);
        assert_eq!(port("http://10.0.0.5:3000"), None);
    }

    #[test]
    fn a_ready_lines_path_never_names_another_site() {
        let path = |line: &str| ready_url(line).and_then(|r| r.path);
        assert_eq!(path("Local: http://localhost:5173/admin/"), Some("/admin/".into()));
        // A browser reads these as another site's address: the preview opens at the root.
        for (line, port) in [("Local: http://localhost:5173//login.evil.example/", 5173), ("Local: http://localhost:5173/\\evil.example/x", 5173), ("http://127.0.0.1:3000/a\\b", 3000)] {
            assert_eq!(ready_url(line).map(|r| (r.port, r.path)), Some((port, None)), "{line}");
        }
        // Encoded slashes are a path like any other on the server's own origin.
        assert_eq!(path("http://127.0.0.1:3000/%2F%2Fevil"), Some("/%2F%2Fevil".into()));
    }

    #[test]
    fn targets_follow_omps_rules() {
        // omp ≥ 19: the id; older omp: the name and its scope.
        let t = Target::new(Some("/root/TeleFlock"), None, "lab-web", Some("5d0c1a7e-0000-4000-8000-000000000001"), Some("9b1e0000-0000-4000-8000-000000000001")).unwrap();
        assert_eq!((t.id.as_deref(), t.generation.as_deref()), (Some("5d0c1a7e-0000-4000-8000-000000000001"), Some("9b1e0000-0000-4000-8000-000000000001")));
        assert_eq!(t.broker_args().unwrap(), ["lab-web", "--dir", "/root/TeleFlock"]);
        let g = Target::new(None, Some("browser-relay"), "omp.browser.relay", None, None).unwrap();
        assert_eq!(g.broker_args().unwrap(), ["omp.browser.relay", "--global", "browser-relay"]);
        // A session's unit has no folder: its id names it.
        let s = Target::new(None, None, "web", Some("u1"), None).unwrap();
        assert!(s.broker_args().is_err_and(|e| e.code == "invalid_params"));
        // With an id the name is only shown, never passed to omp.
        assert!(Target::new(None, None, "a b", Some("u1"), None).is_ok());
        assert!(Target::new(None, None, "a b", None, None).is_err());
        assert!(Target::new(Some("/p"), None, &"x".repeat(49), None, None).unwrap().broker_args().is_err());
        for (dir, global, name, id) in [
            (Some("/p"), None, "", None),
            (Some("relative"), None, "web", None),
            (None, Some("--all"), "web", None),
            (None, None, "web", None),
            (Some("/p"), Some("g"), "web", None),
            (None, None, "web", Some("-rf")),
            (None, None, "web", Some("a b")),
            (None, None, "web\n", Some("u1")),
        ] {
            assert!(Target::new(dir, global, name, id, None).is_err_and(|e| e.code == "invalid_params"), "{dir:?} {global:?} {name} {id:?}");
        }
        assert!(Target::new(None, None, "web", Some("u1"), Some("--json")).is_err());
    }

    const WEB: &str = "5d0c1a7e-0000-4000-8000-000000000001";
    const WEB_GEN: &str = "9b1e0000-0000-4000-8000-000000000001";

    /// What an action would run: its omp command line, or why none.
    fn act_on(list: &ServiceList, verb: &str, dir: Option<&str>, name: &str, id: Option<&str>, generation: Option<&str>) -> Result<Vec<String>, ApiError> {
        action_args(Model::Units, list, &Target::new(dir, None, name, id, generation)?, verb).map(|(args, _)| args)
    }

    #[test]
    fn actions_reach_omp_only_for_listed_commands() {
        let (_, list) = parse_list(BOARD, 0).unwrap();
        // A listed command, by id and the generation listed: the only argv that reaches omp.
        assert_eq!(act_on(&list, "stop", Some("/home/lab/src/shop"), "web", Some(WEB), Some(WEB_GEN)).unwrap(), ["ps", "stop", WEB, "--json"]);
        assert_eq!(act_on(&list, "restart", None, "web", Some(WEB), None).unwrap(), ["ps", "restart", WEB, "--json"]);
        // omp's own services and a session's registered processes never get a command line.
        for (verb, id, words) in [
            ("stop", "1f0e0000-0000-4000-8000-000000000102", "mcp github is one of omp's own services"),
            ("kill", "1f0e0000-0000-4000-8000-000000000105", "session leases is one of omp's own services"),
            ("restart", "1f0e0000-0000-4000-8000-000000000201", "lsp rust-analyzer is one of omp's own services"),
            ("kill", "1f0e0000-0000-4000-8000-000000000401", "js eval is a process an agent's session registered with omp"),
        ] {
            let e = act_on(&list, verb, None, "x", Some(id), None).unwrap_err();
            assert_eq!(e.code, "invalid_params", "{verb} {id}");
            assert!(e.message.starts_with(words), "{}", e.message);
        }
        // Not listed, or listed in another scope than the one named: nothing to act on.
        assert_eq!(act_on(&list, "stop", None, "web", Some("0198a1b2-0000-7000-8000-000000000000"), None).unwrap_err().code, "not_found");
        assert_eq!(act_on(&list, "stop", Some("/home/lab/src/other"), "web", Some(WEB), None).unwrap_err().code, "not_found");
        // An adopted process stops, but has no command to restart with.
        let tunnel = "1f0e0000-0000-4000-8000-000000000206";
        assert_eq!(act_on(&list, "stop", None, "tunnel", Some(tunnel), None).unwrap(), ["ps", "stop", tunnel, "--json"]);
        let e = act_on(&list, "restart", None, "tunnel", Some(tunnel), None).unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("invalid_params", "tunnel is a process omp adopted (o2ctl services add): omp has no command to restart it with"));
    }

    #[test]
    fn a_generation_that_cant_be_confirmed_stops_nothing() {
        let (_, mut list) = parse_list(BOARD, 0).unwrap();
        // Restarted since the list the client saw: another generation now.
        let e = act_on(&list, "stop", None, "web", Some(WEB), Some("9b1e0000-0000-4000-8000-0000000000ff")).unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("service_changed", "web was restarted since the list was read, so it was left running"));
        assert!(e.hint.is_some());
        assert_eq!(act_on(&list, "kill", None, "web", Some(WEB), Some("9b1e0000-0000-4000-8000-0000000000ff")).unwrap_err().code, "service_changed");
        // omp lists no generation for it: the one named can't be confirmed either.
        list.scopes[0].services.iter_mut().find(|s| s.id == WEB).unwrap().generation = None;
        assert_eq!(act_on(&list, "stop", None, "web", Some(WEB), Some(WEB_GEN)).unwrap_err().code, "service_changed");
        // omp's own check after its stop says the same.
        let e = omp_failure("ps stop", "web was restarted since it was listed and was left running; list it again");
        assert_eq!((e.code.as_str(), e.message.as_str()), ("service_changed", "web was restarted since the list was read, so it was left running"));
    }

    #[test]
    fn an_older_apps_scope_and_name_find_the_unit() {
        let (_, list) = parse_list(BOARD, 0).unwrap();
        assert_eq!(act_on(&list, "stop", Some("/home/lab/src/shop"), "web", None, None).unwrap(), ["ps", "stop", WEB, "--json"]);
        assert_eq!(act_on(&list, "stop", Some("/home/lab/src/other"), "web", None, None).unwrap_err().code, "not_found");
        // Older omp: its process by name and scope, once the list shows it there.
        let (model, old) = parse_list(PS, 0).unwrap();
        let named = |dir: &str, name: &str| action_args(model, &old, &Target::new(Some(dir), None, name, None, None).unwrap(), "stop").map(|(args, _)| args);
        assert_eq!(named("/root/TeleFlock", "lab-web").unwrap(), ["ps", "stop", "lab-web", "--dir", "/root/TeleFlock", "--json"]);
        assert_eq!(named("/root/TeleFlock", "gone").unwrap_err().code, "not_found");
    }

    #[test]
    fn logs_trailer_is_the_state() {
        let l = parse_logs("VITE ready\n  ➜  Local: http://127.0.0.1:5173/\n[web: ready]\n", "web", 7);
        assert_eq!((l.text.as_str(), l.state.as_deref(), l.at), ("VITE ready\n  ➜  Local: http://127.0.0.1:5173/", Some("ready"), 7));
        let empty = parse_logs("[web: exited]\n", "web", 7);
        assert_eq!((empty.text.as_str(), empty.state.as_deref()), ("", Some("exited")));
        let plain = parse_logs("no trailer\n", "web", 7);
        assert_eq!((plain.text.as_str(), plain.state), ("no trailer", None));
        let big = format!("{}\n[web: running]", "line\n".repeat(80_000));
        let l = parse_logs(&big, "web", 7);
        assert!(l.text.len() <= MAX_LOG && l.text.starts_with("line\n"), "{}", l.text.len());
    }

    #[test]
    fn omp_failures_map_to_codes() {
        assert_eq!(omp_failure("ps stop", "Unknown daemon web. Available: api").code, "not_found");
        assert_eq!(omp_failure("ps stop", "No unit named 5d0c. Run `omp ps --all` to list units.").code, "not_found");
        assert_eq!(omp_failure("ps logs", "Unknown unit 5d0c. Available: web").code, "not_found");
        assert_eq!(omp_failure("ps logs", "boom").code, "omp_error");
        assert_eq!(omp_failure("ps logs", "").message, "omp ps logs failed");
        let gone = Target::new(None, None, "web", Some("u1"), None).unwrap().gone(omp_failure("ps stop", "No unit named u1."));
        assert_eq!((gone.code.as_str(), gone.message.as_str()), ("not_found", "omp no longer lists web"));
    }

    #[test]
    fn shell_services_show_the_agents_command() {
        assert_eq!(shell_command("/home/lab/.local/bin/omp __omp_worker_shell_process --source /s/shell.sh -- exec python3 -m http.server 8739"), "exec python3 -m http.server 8739");
        assert_eq!(shell_command("/home/lab/.omp/puppeteer/chrome --headless=new -- x"), "/home/lab/.omp/puppeteer/chrome --headless=new -- x");
        assert_eq!(shell_command("omp __omp_worker_shell_process -- "), "omp __omp_worker_shell_process -- ");
    }

    #[test]
    fn proc_net_listening_sockets() {
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
           0: 0100007F:B867 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1001 1 0 100 0 0 10 0\n\
           1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1002 1 0 100 0 0 10 0\n\
           2: 0500000A:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1003 1 0 100 0 0 10 0\n\
           3: 0100007F:B867 0100007F:D2E4 01 00000000:00000000 00:00000000 00000000  1000        0 1004 1 0 100 0 0 10 0\n\
           4: 0200007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 1005 1 0 100 0 0 10 0\n";
        // 127.0.0.1:47207 and 0.0.0.0:8080 listen, each with its owner; 10.0.0.5:3000 and 127.0.0.2:8080
        // are other addresses; an established socket is no listener.
        assert_eq!(
            ports::parse_net(tcp),
            [sock(0xB867, Bound::V4Loopback, 1000, 1001), sock(8080, Bound::V4Any, 1000, 1002), sock(3000, Bound::Other, 1000, 1003), sock(8080, Bound::Other, 1001, 1005)]
        );
        let tcp6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
           0: 00000000000000000000000001000000:1F91 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2001 1 0 100 0 0 10 0\n\
           1: 00000000000000000000000000000000:1F92 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2002 1 0 100 0 0 10 0\n\
           2: 0000000000000000FFFF00000100007F:1F93 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 2003 1 0 100 0 0 10 0\n\
           3: B80D0120000000000000000001000000:1F94 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2004 1 0 100 0 0 10 0\n";
        // ::1, ::, ::ffff:127.0.0.1 (IPv4's loopback); 2001:db8::1 is another address.
        assert_eq!(
            ports::parse_net(tcp6),
            [sock(8081, Bound::V6Loopback, 1000, 2001), sock(8082, Bound::V6Any, 1000, 2002), sock(8083, Bound::V4Loopback, 1001, 2003), sock(8084, Bound::Other, 1000, 2004)]
        );
        // A port another user took on 127.0.0.1 while the tree's server listens on ::1 only, as the
        // kernel lists them: the preview goes to ::1.
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
           0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 3001 1 0 100 0 0 10 0\n";
        let tcp6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
           0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3002 1 0 100 0 0 10 0\n";
        let t = table([ports::parse_net(tcp), ports::parse_net(tcp6)].concat(), &[(7, &[3002])]);
        assert_eq!(t.ports(&[7]), [(5173, Loopback::V6)]);
    }

    #[test]
    fn lsof_and_netstat_listening_sockets() {
        // macOS: `lsof -nP -w -iTCP -sTCP:LISTEN -Fpuftn`.
        let lsof = "p4242\nu501\nf23\ntIPv6\nn[::1]:5173\nf24\ntIPv4\nn*:24678\np4251\nu501\nf9\ntIPv6\nn*:3000\nf10\ntIPv4\nn127.0.0.1:8080 (LISTEN)\nf11\ntIPv4\nn192.168.1.4:9000\n";
        let pid = |port: u16, bound: Bound, pid: u64| Listener { port, bound, uid: Some(501), holder: pid };
        assert_eq!(
            ports::parse_lsof(lsof),
            [pid(5173, Bound::V6Loopback, 4242), pid(24678, Bound::V4Any, 4242), pid(3000, Bound::V6Any, 4251), pid(8080, Bound::V4Loopback, 4251), pid(9000, Bound::Other, 4251)]
        );
        assert!(ports::parse_lsof("").is_empty());
        // macOS's `netstat -an -p tcp` lists every user's listeners: those lsof (this user's) doesn't
        // account for are another user's. Here: web on [::1]:5173 only, another user on 127.0.0.1:5173,
        // a second listener on *:3000 beside this user's (SO_REUSEPORT), a link-local one.
        let netstat = "Active Internet connections (including servers)\n\
            Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)    \n\
            tcp4       0      0  127.0.0.1.5173         *.*                    LISTEN     \n\
            tcp6       0      0  ::1.5173               *.*                    LISTEN     \n\
            tcp46      0      0  *.3000                 *.*                    LISTEN     \n\
            tcp46      0      0  *.3000                 *.*                    LISTEN     \n\
            tcp4       0      0  *.24678                *.*                    LISTEN     \n\
            tcp6       0      0  fe80::1%lo0.5000       *.*                    LISTEN     \n\
            tcp4       0      0  127.0.0.1.5173         127.0.0.1.50123        ESTABLISHED\n";
        let all = ports::parse_netstat_bsd(netstat);
        assert_eq!(all, [(5173, Bound::V4Loopback), (5173, Bound::V6Loopback), (3000, Bound::V6Any), (3000, Bound::V6Any), (24678, Bound::V4Any), (5000, Bound::Other)]);
        let mine = ports::parse_lsof("p4242\nu501\nf23\ntIPv6\nn[::1]:5173\nf24\ntIPv4\nn*:24678\nf25\ntIPv6\nn*:3000\n");
        let t = Table { listeners: ports::with_others(mine, all), held: HashMap::from([(4242, [4242].into())]), me: Some(501) };
        assert_eq!(t.ports(&[4242]), [(5173, Loopback::V6), (24678, Loopback::V4)]);
    }

    #[test]
    fn proc_tree_and_stat() {
        assert_eq!(ports::stat_ppid("4242 (bun (worker) x) S 4200 4242 4242 0 -1"), Some(4200));
        let children = HashMap::from([(1, vec![2, 3]), (2, vec![4]), (4, vec![1])]);
        assert_eq!(ports::tree(1, &children, |_, _| true), [1, 2, 3, 4]);
        assert_eq!(ports::tree(9, &children, |_, _| true), [9]);
    }

    /// Windows names a socket's creator by pid, which stays on the socket after that process hands
    /// it on and exits, for a later process to reuse.
    #[test]
    fn a_windows_socket_is_its_process_only_where_that_is_verified() {
        let of_tree = |bound_at, process| ports::holder(7, bound_at, true, move || process);
        // A tree's process of this user, started before the socket was bound or at the same time.
        assert_eq!(of_tree(Some(200), Some((100, true))), Some(7));
        assert_eq!(of_tree(Some(200), Some((200, true))), Some(7));
        // Started after it: it reused the pid of the socket's exited creator.
        assert_eq!(of_tree(Some(200), Some((300, true))), Some(ports::OTHERS));
        // Another user's, or one that can't be opened or read.
        assert_eq!(of_tree(Some(200), Some((100, false))), Some(ports::OTHERS));
        assert_eq!(of_tree(Some(200), None), Some(ports::OTHERS));
        // No bind time: nothing tells the creator from a later process with its pid.
        assert_eq!(of_tree(None, Some((100, true))), None);
        // A socket of no tree's process is someone else's, bind time or not, its process unopened.
        assert_eq!(ports::holder(8, Some(200), false, || unreachable!()), Some(ports::OTHERS));
        assert_eq!(ports::holder(8, None, false, || unreachable!()), Some(ports::OTHERS));
    }

    /// Windows keeps a process's parent pid after that parent exits: a later process reusing it,
    /// perhaps one of the tree's, would adopt the exited one's children, another user's among them.
    #[test]
    fn a_windows_tree_links_a_child_only_to_a_parent_that_started_first() {
        // 1 lists 2, 3, 5 and 8; 2 lists 4 and 6; 3 lists 7. 3 started before 1 (an orphan whose
        // exited parent's pid 1 reused), its child 7 too; 5 with 1; 4 and 8 can't be opened.
        let children = HashMap::from([(1, vec![2, 3, 5, 8]), (2, vec![4, 6]), (3, vec![7])]);
        let started: HashMap<u32, u64> = HashMap::from([(1, 100), (2, 150), (3, 50), (5, 100), (6, 160), (7, 60)]);
        let at = |pid| started.get(&pid).copied();
        let linked = |parent, child| ports::parent_of(at(parent), at(child));
        assert_eq!(ports::tree(1, &children, linked), [1, 2, 5, 6]);
        // A root whose start is unknown links no child.
        assert_eq!(ports::tree(9, &HashMap::from([(9, vec![2])]), linked), [9]);
    }

    #[cfg(any(target_os = "linux", windows))]
    #[tokio::test]
    async fn finds_a_real_listener() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let me = std::process::id();
        let found = ports::read(vec![me]).await.unwrap().ports(&[me]);
        assert!(found.contains(&(port, Loopback::V4)), "{found:?} {port}");
    }

    /// An IPv6-only server (Vite on `localhost` where that is `::1`) is reached at `[::1]`, never at
    /// `127.0.0.1`, where another process may listen.
    #[cfg(any(target_os = "linux", windows))]
    #[tokio::test]
    async fn an_ipv6_only_listener_is_reached_at_ipv6_loopback() {
        let Ok(l) = std::net::TcpListener::bind("[::1]:0") else { return }; // no IPv6 here
        let port = l.local_addr().unwrap().port();
        let me = std::process::id();
        let found = ports::read(vec![me]).await.unwrap().ports(&[me]);
        assert!(found.contains(&(port, Loopback::V6)), "{found:?} {port}");
        assert!(!found.contains(&(port, Loopback::V4)), "{found:?} {port}");
        drop(l);
    }

    /// A list read that runs long holds the others back only as long as they can wait: a Services
    /// action keeps its time for omp.
    #[tokio::test]
    async fn a_busy_list_read_gives_way_within_the_callers_time() {
        let held = CACHE.lock().await;
        let started = Instant::now();
        let e = cached_list(false, Duration::from_millis(100)).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), ("timeout", true));
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(held);
    }
}
