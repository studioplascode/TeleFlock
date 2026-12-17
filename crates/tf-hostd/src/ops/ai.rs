//! `ai.complete`: one completion from an omp model role (naming, drafting, Rambler).
//!
//! hostd runs omp without tools, extensions, skills, rules, LSP, session or title, in a fresh
//! context per call, with the model and thinking level omp has for the role (nothing is lowered:
//! a role set to a high thinking level thinks that long). The normal path is an `omp --mode rpc` worker with the call's role and system
//! prompt (`ai_pool.rs`). A worker is kept after a call only for a (role, system, cwd) that was
//! prewarmed (`ai.prewarm`) or called before within 2 min, so a repeated or announced call finds omp
//! started (its 1–2.5 s startup is not part of the call) and a one-off call leaves no process behind.
//! Without a usable worker
//! (omp too old for RPC, a worker that died, a rejected prompt, a prompt over 256 KiB) the call runs
//! `omp --mode json` once: the prompt on stdin, the JSONL event stream read until `agent_end` (fallback:
//! the assistant `message_end` when the stream ends first), the child killed as soon as the answer
//! is in (omp otherwise lingers several seconds). Both paths take the final assistant text. A failed
//! attempt with another role is retried once with `smol` while time remains. At most 3 calls run per
//! daemon ([`Pool::slot`]); queue time counts against the call's budget.
//!
//! A call without `callId` ends with its request, at `timeoutMs`. A call with a `callId` (Rambler) is
//! [`Calls`]'s: it runs on its own task with a budget that follows omp's activity (it ends after
//! `silenceMs` without a line from omp, or after `capMs` in all), and each request (`ai.complete`, then
//! `ai.wait`) answers within its own `timeoutMs`: the answer, or `pending` with the call's progress.
//! `ai.cancel` stops it; a call no request waits for stops by itself.
//!
//! Privacy: the prompt and system text go only to omp (and from there to the user's own model
//! provider). They are never logged, stored or echoed in errors.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::Value;
use tf_proto::{ai_request_ms, AiCancelResult, AiCompleteParams, AiCompleteResult, AiPhase, AiPrewarmParams, AiPrewarmResult, AiProgress, AiWaitParams, ApiError, HostMethod};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::watch;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::clients::ClientHandle;
use crate::ops::fs::home_dir;
use crate::ops::ai_pool::{self, Activity, Budget, Failure, Key, Pool, Stage, Warmth};
use crate::ops::host::omp_bin;
use crate::ops::{to_value, Ctx};

const DEFAULT_ROLE: &str = "tiny";
const FALLBACK_ROLE: &str = "smol";
/// Calls with a `callId`: give up after this long without a line from omp (`silenceMs`; default, bounds). A
/// model at a high thinking level can reason for a long while before the provider streams anything back.
const SILENCE_DEFAULT_MS: u32 = 90_000;
const SILENCE_MIN_MS: u32 = 10_000;
const SILENCE_MAX_MS: u32 = 600_000;
/// Calls with a `callId`: give up after this long in all (`capMs`; default, bounds).
const CAP_DEFAULT_MS: u32 = 600_000;
const CAP_MIN_MS: u32 = 10_000;
const CAP_MAX_MS: u32 = 1_800_000;
/// The fallback role is only tried with at least this much time left.
const RETRY_MIN: Duration = Duration::from_millis(1_500);
/// Characters of stderr / error text returned with `ai_failed`.
const ERR_TAIL: usize = 300;
/// stderr bytes kept while the child runs.
const STDERR_CAP: usize = 16 * 1024;

/// The daemon's warm omp workers.
static POOL: LazyLock<Pool> = LazyLock::new(|| Pool::new(Default::default()));

/// The daemon's calls with a `callId`.
static CALLS: LazyLock<Calls> = LazyLock::new(|| Calls::new(Default::default()));

pub async fn handle(_ctx: &Ctx, req: HostMethod, _client: &ClientHandle) -> Result<Value, ApiError> {
    match req {
        HostMethod::AiComplete(p) => to_value(complete(&p).await?),
        HostMethod::AiWait(p) => to_value(CALLS.wait(&p).await?),
        HostMethod::AiCancel(p) => to_value(CALLS.cancel(&p.call_id)?),
        HostMethod::AiPrewarm(p) => to_value(prewarm(&POOL, &p)?),
        other => Err(ApiError::new("unknown_method", format!("{} is not an ai method", other.name()))),
    }
}

/// omp's working directory: `cwd` when it is a directory, else home.
fn cwd_of(cwd: Option<&str>) -> PathBuf {
    cwd.map(PathBuf::from).filter(|d| d.is_dir()).unwrap_or_else(home_dir)
}

/// The worker key a call with these parameters uses.
fn key_of(role: &str, system: &str, cwd: Option<&str>) -> Key {
    Key { role: role.to_string(), system: one_line(system), cwd: cwd_of(cwd) }
}

/// `ai.prewarm`: starts the worker for these parameters (nothing is waited for).
fn prewarm(pool: &Pool, p: &AiPrewarmParams) -> Result<AiPrewarmResult, ApiError> {
    let role = p.role.as_deref().unwrap_or(DEFAULT_ROLE);
    if !valid_role(role) {
        return Err(ApiError::new("invalid_params", format!("ai.prewarm: invalid role `{role}`")));
    }
    let Some(bin) = omp_bin() else { return Err(unavailable("omp is not installed on this host")) };
    let warmth = pool.ensure_warm(&bin, &key_of(role, &p.system, p.cwd.as_deref()));
    tracing::debug!(task = %p.task.chars().take(32).collect::<String>(), role, ?warmth, "ai.prewarm");
    Ok(AiPrewarmResult { ready: warmth == Warmth::Ready })
}

/// Runs one completion (see the module docs).
pub async fn complete(p: &AiCompleteParams) -> Result<AiCompleteResult, ApiError> {
    let role = p.role.as_deref().unwrap_or(DEFAULT_ROLE);
    if !valid_role(role) {
        return Err(ApiError::new("invalid_params", format!("ai.complete: invalid role `{role}`")));
    }
    let Some(bin) = omp_bin() else { return Err(unavailable("omp is not installed on this host")) };
    match p.call_id.as_deref() {
        Some(id) => CALLS.start(&POOL, bin, p, id, role).await,
        None => classic(&POOL, &bin, p, role).await,
    }
}

/// A call without `callId`: it ends with its request, at `timeoutMs`.
async fn classic(pool: &Pool, bin: &Path, p: &AiCompleteParams, role: &str) -> Result<AiCompleteResult, ApiError> {
    let started = Instant::now();
    let limit = clamp_timeout(p.timeout_ms);
    let budget = Budget { cap: started + limit, silence: None, limit, activity: None };
    let res = run(pool, bin, p, role, &budget).await.map(|(answer, used)| finished(answer, used, started));
    log_call(p, role, started, &res);
    res
}

fn finished(answer: Answer, role: &str, started: Instant) -> AiCompleteResult {
    AiCompleteResult { text: answer.text, model: answer.model, ms: ms_since(started), role: Some(role.to_string()), pending: None, progress: None }
}

/// One line per call: task, role, model, time, outcome (never prompt or system text).
fn log_call(p: &AiCompleteParams, role: &str, started: Instant, res: &Result<AiCompleteResult, ApiError>) {
    let task: String = p.task.chars().take(32).collect();
    let ms = ms_since(started);
    match res {
        Ok(r) => tracing::info!(task = %task, role = r.role.as_deref().unwrap_or(role), model = r.model.as_deref().unwrap_or("?"), ms, outcome = "ok", "ai.complete"),
        Err(e) => tracing::info!(task = %task, role, ms, outcome = %e.code, "ai.complete"),
    }
}

fn ms_since(started: Instant) -> u32 {
    started.elapsed().as_millis().min(u32::MAX as u128) as u32
}

/// Queue + attempts. Returns the answer and the role that produced it.
async fn run<'a>(pool: &Pool, bin: &Path, p: &AiCompleteParams, role: &'a str, budget: &Budget) -> Result<(Answer, &'a str), ApiError> {
    let cwd = cwd_of(p.cwd.as_deref());
    let Some(_slot) = pool.slot(budget.cap).await else { return Err(timed_out(budget)) };
    let system = one_line(&p.system);
    let roles: &[&'a str] = if role == FALLBACK_ROLE { &[role] } else { &[role, FALLBACK_ROLE] };
    let mut last: Option<Attempt> = None;
    let (mut tried, mut unresolved) = (0, 0);
    for (i, r) in roles.iter().copied().enumerate() {
        if i > 0 && budget.left() < RETRY_MIN {
            break;
        }
        if let Some(a) = &budget.activity {
            a.role(r);
        }
        tried += 1;
        match attempt(pool, bin, r, &system, &p.prompt, &cwd, budget).await {
            Ok(answer) => return Ok((answer, r)),
            Err(Attempt::Missing) => return Err(unavailable("omp is not installed on this host")),
            Err(Attempt::TimedOut) => return Err(timed_out(budget)),
            Err(a) => {
                if matches!(a, Attempt::Unresolved) {
                    unresolved += 1;
                }
                tracing::debug!(role = r, "ai.complete attempt failed");
                last = Some(a);
            }
        }
    }
    if unresolved == tried {
        return Err(ApiError::new("ai_unavailable", format!("omp has no `{role}` model role on this host"))
            .with_hint("Assign omp's tiny (or smol) model role on the host (`omp config`), with omp ≥ 18.12"));
    }
    Err(match last {
        Some(Attempt::Failed(msg)) if !msg.is_empty() => ApiError::new("ai_failed", format!("omp failed: {msg}")),
        _ => ApiError::new("ai_failed", "omp failed"),
    })
}

fn unavailable(msg: &str) -> ApiError {
    ApiError::new("ai_unavailable", msg).with_hint("Install omp ≥ 18.12 on the host")
}

/// The call ran out of time: its fixed deadline, or (calls with a `callId`) omp falling silent or the cap.
/// The message names the role and the model omp runs it with, as far as omp said.
fn timed_out(budget: &Budget) -> ApiError {
    let msg = match (&budget.activity, budget.silence) {
        (Some(a), Some(silence)) if !budget.left().is_zero() => format!("{} went quiet: nothing from omp for {}", a.who(), span(silence)),
        (Some(a), _) => format!("{} was still working after {}", a.who(), span(budget.limit)),
        (None, _) => format!("omp's model did not answer within {} s", budget.limit.as_secs()),
    };
    ApiError::new("timeout", msg).retryable()
}

/// `90 s`, `10 min`, `1 min 30 s`.
fn span(d: Duration) -> String {
    let s = d.as_secs();
    match (s / 60, s % 60) {
        (0, s) => format!("{s} s"),
        (m, 0) => format!("{m} min"),
        (m, s) => format!("{m} min {s} s"),
    }
}

/// Role names omp accepts after `@` (and nothing that could read as a flag or path).
pub(crate) fn valid_role(role: &str) -> bool {
    let b = role.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// How long one request waits (`timeoutMs`, the same default and clamp clients time it by).
pub(crate) fn clamp_timeout(ms: Option<u32>) -> Duration {
    Duration::from_millis(ai_request_ms(ms) as u64)
}

/// A call's progress-based budget: (`silenceMs`, `capMs`) with defaults and bounds.
fn call_budget(p: &AiCompleteParams) -> (Duration, Duration) {
    let silence = p.silence_ms.unwrap_or(SILENCE_DEFAULT_MS).clamp(SILENCE_MIN_MS, SILENCE_MAX_MS);
    let cap = p.cap_ms.unwrap_or(CAP_DEFAULT_MS).clamp(CAP_MIN_MS, CAP_MAX_MS);
    (Duration::from_millis(silence as u64), Duration::from_millis(cap as u64))
}

// ───────────────────────────── calls with a callId ─────────────────────────────

/// How [`Calls`] keeps its calls.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CallLimits {
    /// A request answers `pending` for a changed stage no sooner than this after it began, so a call that
    /// is done within it gets its answer in one request.
    pub early: Duration,
    /// A finished call's answer stays this long for an `ai.wait` (its answer lost with a dropped link).
    pub keep: Duration,
    /// A call no request waited for this long is stopped: its client went away.
    pub orphan: Duration,
    /// Calls held at once, running or kept.
    pub max: usize,
}

impl Default for CallLimits {
    fn default() -> Self {
        CallLimits { early: Duration::from_secs(2), keep: Duration::from_secs(60), orphan: Duration::from_secs(60), max: 16 }
    }
}

/// Calls with a `callId`, by id: each runs on its own task and outlives the requests waiting for it.
#[derive(Clone)]
pub(crate) struct Calls {
    limits: CallLimits,
    map: Arc<Mutex<HashMap<String, Arc<Call>>>>,
}

pub(crate) struct Call {
    activity: Arc<Activity>,
    done: watch::Receiver<Option<Result<AiCompleteResult, ApiError>>>,
    stop: CancellationToken,
    /// Requests waiting for it now, and since when none has (a call nobody waits for is stopped).
    waiters: Mutex<(usize, Instant)>,
    /// The stage the last `pending` answer reported: a change since then ends the next wait sooner.
    reported: Mutex<Stage>,
}

/// Counts one request waiting for a call while it lives.
struct Waiting<'a>(&'a Call);

impl<'a> Waiting<'a> {
    fn new(call: &'a Call) -> Self {
        lock(&call.waiters).0 += 1;
        Waiting(call)
    }
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        let mut w = lock(&self.0.waiters);
        w.0 -= 1;
        w.1 = Instant::now();
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Calls {
    pub(crate) fn new(limits: CallLimits) -> Calls {
        Calls { limits, map: Arc::default() }
    }

    /// `ai.complete` with a `callId`: starts the call (or finds the one running under that id) and waits for it.
    async fn start(&self, pool: &Pool, bin: PathBuf, p: &AiCompleteParams, id: &str, role: &str) -> Result<AiCompleteResult, ApiError> {
        check_id(id)?;
        let call = self.open(pool, bin, p, id, role, call_budget(p))?;
        self.wait_on(&call, clamp_timeout(p.timeout_ms)).await
    }

    /// The call running (or kept) under `id`, else a new one with this (silence, cap) budget, started now.
    pub(crate) fn open(&self, pool: &Pool, bin: PathBuf, p: &AiCompleteParams, id: &str, role: &str, (silence, cap): (Duration, Duration)) -> Result<Arc<Call>, ApiError> {
        let mut map = lock(&self.map);
        if let Some(call) = map.get(id) {
            return Ok(call.clone());
        }
        if map.len() >= self.limits.max {
            return Err(ApiError::new("busy", "Too many AI calls are running on this host").retryable());
        }
        let activity = Activity::new(role);
        let (tx, done) = watch::channel(None);
        let call = Arc::new(Call {
            reported: Mutex::new(activity.stage()),
            activity,
            done,
            stop: CancellationToken::new(),
            waiters: Mutex::new((0, Instant::now())),
        });
        map.insert(id.to_string(), call.clone());
        drop(map);
        let (calls, pool, p, id, role, this) = (self.clone(), pool.clone(), p.clone(), id.to_string(), role.to_string(), call.clone());
        tokio::spawn(async move {
            let started = Instant::now();
            let budget = Budget { cap: started + cap, silence: Some(silence), limit: cap, activity: Some(this.activity.clone()) };
            let res = tokio::select! {
                r = run(&pool, &bin, &p, &role, &budget) => r.map(|(answer, used)| finished(answer, used, started)),
                () = this.stop.cancelled() => Err(ApiError::new("cancelled", "The AI call was cancelled")),
                () = calls.orphaned(&this) => Err(ApiError::new("timeout", format!("No one waited for the AI call for {}", span(calls.limits.orphan)))),
            };
            log_call(&p, &role, started, &res);
            let _ = tx.send(Some(res));
            tokio::time::sleep(calls.limits.keep).await;
            let mut map = lock(&calls.map);
            if map.get(&id).is_some_and(|c| Arc::ptr_eq(c, &this)) {
                map.remove(&id);
            }
        });
        Ok(call)
    }

    /// Resolves once no request has waited for `call` for [`CallLimits::orphan`].
    async fn orphaned(&self, call: &Call) {
        let every = (self.limits.orphan / 4).clamp(Duration::from_millis(10), Duration::from_secs(5));
        loop {
            tokio::time::sleep(every).await;
            let (waiting, since) = *lock(&call.waiters);
            if waiting == 0 && since.elapsed() >= self.limits.orphan {
                return;
            }
        }
    }

    /// One request's wait for `call`: its answer or error, else `pending` with its progress after `limit`, or
    /// sooner once its stage differs from the one last reported (and the request waited [`CallLimits::early`]).
    pub(crate) async fn wait_on(&self, call: &Call, limit: Duration) -> Result<AiCompleteResult, ApiError> {
        let _waiting = Waiting::new(call);
        let start = Instant::now();
        let deadline = start + limit;
        let mut done = call.done.clone();
        let mut stage = call.activity.subscribe();
        loop {
            if let Some(res) = done.borrow_and_update().clone() {
                return res;
            }
            let changed = *stage.borrow_and_update() != *lock(&call.reported);
            let until = if changed { (start + self.limits.early).min(deadline) } else { deadline };
            tokio::select! {
                r = done.changed() => {
                    if r.is_err() {
                        return Err(ApiError::new("internal", "The AI call ended without an answer"));
                    }
                }
                // The call holds the stage's sender: this never ends while `call` is borrowed.
                _ = stage.changed() => {}
                () = tokio::time::sleep_until(until) => {
                    let progress = call.activity.progress();
                    *lock(&call.reported) = call.activity.stage();
                    return Ok(pending(progress));
                }
            }
        }
    }

    /// `ai.wait`.
    async fn wait(&self, p: &AiWaitParams) -> Result<AiCompleteResult, ApiError> {
        check_id(&p.call_id)?;
        let call = lock(&self.map).get(&p.call_id).cloned();
        let Some(call) = call else {
            return Err(ApiError::new("not_found", "This host no longer has that AI call (it ended a while ago, or the host restarted)"));
        };
        self.wait_on(&call, clamp_timeout(p.timeout_ms)).await
    }

    /// `ai.cancel`: stops the call running under `id` (its answer is dropped; a finished one stays as it is).
    pub(crate) fn cancel(&self, id: &str) -> Result<AiCancelResult, ApiError> {
        check_id(id)?;
        let running = lock(&self.map).get(id).filter(|c| c.done.borrow().is_none()).cloned();
        if let Some(call) = &running {
            call.stop.cancel();
        }
        Ok(AiCancelResult { cancelled: running.is_some() })
    }
}

fn pending(progress: AiProgress) -> AiCompleteResult {
    AiCompleteResult { text: String::new(), model: progress.model.clone(), ms: progress.elapsed_ms, role: Some(progress.role.clone()), pending: Some(true), progress: Some(progress) }
}

/// `callId`: 1–64 of `[A-Za-z0-9_-]`.
fn check_id(id: &str) -> Result<(), ApiError> {
    if !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        Ok(())
    } else {
        Err(ApiError::new("invalid_params", "callId: 1–64 characters of A–Z, a–z, 0–9, _ and -"))
    }
}

/// A completion tf-hostd asks for itself, with no request waiting for it (suggested replies,
/// `crate::replies`): its budget follows omp's activity as a call with a `callId` does (it ends after
/// `silence` without a line from omp, or after `cap` in all), and nothing stops it for want of a waiter.
pub(crate) async fn complete_unattended(p: &AiCompleteParams, silence: Duration, cap: Duration) -> Result<AiCompleteResult, ApiError> {
    let role = p.role.as_deref().unwrap_or(DEFAULT_ROLE);
    if !valid_role(role) {
        return Err(ApiError::new("invalid_params", format!("ai.complete: invalid role `{role}`")));
    }
    let Some(bin) = omp_bin() else { return Err(unavailable("omp is not installed on this host")) };
    let started = Instant::now();
    let budget = Budget { cap: started + cap, silence: Some(silence), limit: cap, activity: Some(Activity::new(role)) };
    let res = run(&POOL, &bin, p, role, &budget).await.map(|(answer, used)| finished(answer, used, started));
    log_call(p, role, started, &res);
    res
}

// ───────────────────────────── one omp run ─────────────────────────────

#[derive(Debug)]
enum Attempt {
    /// The omp binary could not be spawned (not found).
    Missing,
    /// omp does not know the role (`Model "@<role>" not found`).
    Unresolved,
    TimedOut,
    /// Exit / error event / empty answer: short error tail (never prompt text).
    Failed(String),
}

/// One attempt with one role: a warm worker when there is a usable one, else a fresh `--mode json` omp.
async fn attempt(pool: &Pool, bin: &Path, role: &str, system: &str, prompt: &str, cwd: &Path, budget: &Budget) -> Result<Answer, Attempt> {
    budget.phase(AiPhase::Starting);
    if prompt.len() <= ai_pool::MAX_PROMPT_BYTES {
        let key = Key { role: role.to_string(), system: system.to_string(), cwd: cwd.to_path_buf() };
        let asked = match pool.acquire(bin, &key, budget).await {
            Ok(mut lease) => {
                let res = lease.ask(prompt, budget).await;
                if res.is_ok() {
                    lease.release();
                }
                res
            }
            Err(f) => Err(f),
        };
        match asked {
            Ok(answer) => return Ok(answer),
            Err(Failure::Missing) => return Err(Attempt::Missing),
            Err(Failure::Unresolved) => return Err(Attempt::Unresolved),
            Err(Failure::TimedOut) => return Err(Attempt::TimedOut),
            Err(Failure::Model(msg)) => return Err(Attempt::Failed(tail(&msg))),
            // No usable worker: a fresh omp runs the call and reports what is wrong.
            Err(Failure::Broken) => tracing::debug!(role, "ai worker unusable; running a fresh omp"),
        }
    }
    budget.phase(AiPhase::Starting);
    one_shot(bin, role, system, prompt, cwd, budget).await
}

/// One fresh `omp --mode json` run, killed as soon as it answered. Its first line means omp started and
/// runs the prompt (it reads stdin once initialized).
async fn one_shot(bin: &Path, role: &str, system: &str, prompt: &str, cwd: &Path, budget: &Budget) -> Result<Answer, Attempt> {
    let model = format!("@{role}");
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args([
        "--mode", "json", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--no-title",
        "--model", &model, "--system-prompt", system,
    ])
    .current_dir(cwd)
    .env("NO_COLOR", "1")
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: never flash a console window from the background daemon.
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(Attempt::Missing),
        Err(e) => return Err(Attempt::Failed(tail(&e.to_string()))),
    };
    if let Some(mut stdin) = child.stdin.take() {
        let input = prompt.as_bytes().to_vec();
        tokio::spawn(async move {
            let _ = stdin.write_all(&input).await;
            let _ = stdin.shutdown().await;
        });
    }
    let stderr = child.stderr.take().map(|mut err| {
        tokio::spawn(async move {
            let mut kept = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                kept.extend_from_slice(&buf[..n]);
                if kept.len() > STDERR_CAP {
                    kept.drain(..kept.len() - STDERR_CAP);
                }
            }
            String::from_utf8_lossy(&kept).into_owned()
        })
    });
    let Some(stdout) = child.stdout.take() else { return Err(Attempt::Failed("no stdout".into())) };
    let mut lines = BufReader::new(stdout).lines();
    let mut stream = Stream::default();
    let mut first = true;
    let outcome = loop {
        match tokio::time::timeout_at(budget.next_line_by(), lines.next_line()).await {
            Err(_) => {
                let _ = child.kill().await;
                return Err(Attempt::TimedOut);
            }
            Ok(Ok(Some(line))) => {
                budget.saw_line();
                if std::mem::take(&mut first) {
                    budget.phase(AiPhase::Waiting);
                }
                // `--mode json` streams whole snapshots in `message_update`s: only what they stream matters.
                if line_type(&line) == Some("message_update") {
                    if let Some(phase) = update_phase(&line) {
                        budget.phase(phase);
                    }
                    continue;
                }
                let Ok(ev) = serde_json::from_str::<Value>(line.trim()) else { continue };
                if let Some(model) = started_model(&ev) {
                    budget.model(Some(&model), None);
                }
                if let Some(done) = stream.event(&ev) {
                    break Some(done);
                }
            }
            Ok(Ok(None)) | Ok(Err(_)) => break None,
        }
    };
    if let Some(done) = outcome {
        // The answer is in; omp would otherwise linger for seconds.
        let _ = child.kill().await;
        return done.map_err(|e| Attempt::Failed(tail(&e)));
    }
    // stdout closed without `agent_end`: wait for the exit, then use what streamed.
    let status = match tokio::time::timeout_at(budget.cap, child.wait()).await {
        Ok(Ok(s)) => Some(s),
        Ok(Err(_)) => None,
        Err(_) => {
            let _ = child.kill().await;
            return Err(Attempt::TimedOut);
        }
    };
    let err_text = match stderr {
        Some(h) => tokio::time::timeout(Duration::from_millis(500), h).await.ok().and_then(Result::ok).unwrap_or_default(),
        None => String::new(),
    };
    let exited_ok = status.is_some_and(|s| s.success());
    match stream.finish() {
        Ok(answer) if exited_ok => Ok(answer),
        res => {
            if unresolved_role(&err_text, role) {
                return Err(Attempt::Unresolved);
            }
            // The stream's own error first, then stderr, then the exit status.
            let msg = match res {
                Err(e) if !e.is_empty() => e,
                _ if !err_text.trim().is_empty() => err_text,
                _ => format!("omp exited with {}", status.and_then(|s| s.code()).map_or("a signal".to_string(), |c| format!("code {c}"))),
            };
            Err(Attempt::Failed(tail(&msg)))
        }
    }
}

/// omp's message for an unknown model / role: `Model "@<role>" not found`.
pub(crate) fn unresolved_role(stderr: &str, role: &str) -> bool {
    stderr.contains(&format!("\"@{role}\" not found"))
}

/// `--system-prompt` without CR/LF: Rust refuses line breaks in arguments to batch files
/// (`omp.cmd`, Windows npm installs), so a multi-line system prompt would never spawn there.
pub(crate) fn one_line(s: &str) -> String {
    s.replace("\r\n", " ").replace(['\r', '\n'], " ")
}

/// Last [`ERR_TAIL`] characters of `s`, trimmed, on one line.
fn tail(s: &str) -> String {
    let s = s.trim();
    let n = s.chars().count();
    let t: String = if n > ERR_TAIL { s.chars().skip(n - ERR_TAIL).collect() } else { s.to_string() };
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ───────────────────────────── JSONL extraction ─────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Answer {
    pub text: String,
    /// `provider/model` of the answering message.
    pub model: Option<String>,
}

/// Incremental reader of omp's event stream (`--mode json`, or a worker's RPC events).
#[derive(Debug, Default)]
pub(crate) struct Stream {
    /// Last assistant `message_end` (used when `agent_end` never comes).
    last: Option<Result<Answer, String>>,
}

impl Stream {
    /// Feeds one stdout line; `Some` once the final answer (or a fatal error) is known.
    #[cfg(test)]
    pub(crate) fn feed(&mut self, line: &str) -> Option<Result<Answer, String>> {
        let line = line.trim();
        if !line.starts_with('{') {
            return None;
        }
        let Ok(ev) = serde_json::from_str::<Value>(line) else { return None };
        self.event(&ev)
    }

    /// Feeds one parsed event; `Some` once the final answer (or a fatal error) is known.
    pub(crate) fn event(&mut self, ev: &Value) -> Option<Result<Answer, String>> {
        match ev.get("type").and_then(Value::as_str)? {
            "agent_end" => {
                let last = ev
                    .get("messages")
                    .and_then(Value::as_array)
                    .and_then(|m| m.iter().rev().find(|m| m.get("role").and_then(Value::as_str) == Some("assistant")));
                Some(match last {
                    Some(m) => message_answer(m),
                    None => self.last.take().unwrap_or_else(|| Err("no answer".into())),
                })
            }
            "message_end" => {
                let m = ev.get("message")?;
                if m.get("role").and_then(Value::as_str) == Some("assistant") {
                    self.last = Some(message_answer(m));
                }
                None
            }
            "error" => {
                let msg = ["error", "message"]
                    .iter()
                    .find_map(|k| match ev.get(*k) {
                        Some(Value::String(s)) => Some(s.clone()),
                        Some(v @ Value::Object(_)) => v.get("message").and_then(Value::as_str).map(str::to_string),
                        _ => None,
                    })
                    .unwrap_or_else(|| "omp reported an error".into());
                Some(Err(msg))
            }
            _ => None,
        }
    }

    /// End of stream without `agent_end`.
    pub(crate) fn finish(self) -> Result<Answer, String> {
        self.last.unwrap_or_else(|| Err(String::new()))
    }
}

/// The `type` of an omp event line, read without parsing the line: omp writes `type` first. `None` for a line
/// laid out otherwise (the caller then parses it).
pub(crate) fn line_type(line: &str) -> Option<&str> {
    let rest = line.trim_start().strip_prefix("{\"type\":\"")?;
    rest.split_once('"').map(|(t, _)| t)
}

/// What a `message_update` line streams (its `assistantMessageEvent.type`): reasoning or the answer. Found
/// without parsing: a key with unescaped quotes cannot occur inside the message's strings.
pub(crate) fn update_phase(line: &str) -> Option<AiPhase> {
    const KEY: &str = "\"assistantMessageEvent\":{\"type\":\"";
    let kind = &line[line.find(KEY)? + KEY.len()..];
    if kind.starts_with("thinking") {
        Some(AiPhase::Thinking)
    } else if kind.starts_with("text") {
        Some(AiPhase::Writing)
    } else {
        None
    }
}

/// The model an assistant `message_start` names: the one omp asks now.
pub(crate) fn started_model(ev: &Value) -> Option<String> {
    if ev.get("type").and_then(Value::as_str) != Some("message_start") {
        return None;
    }
    let m = ev.get("message")?;
    if m.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    message_model(m)
}

/// `provider/id` of a model object (`get_state`'s `model`).
pub(crate) fn model_of(m: &Value) -> Option<String> {
    let id = m.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    Some(match m.get("provider").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(p) => format!("{p}/{id}"),
        None => id.to_string(),
    })
}

/// `provider/model` of an assistant message.
fn message_model(m: &Value) -> Option<String> {
    let model = m.get("model").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    Some(match m.get("provider").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(p) => format!("{p}/{model}"),
        None => model.to_string(),
    })
}

/// The text of one assistant message (`content[]` items of type `text`; thinking ignored).
fn message_answer(m: &Value) -> Result<Answer, String> {
    let stop = m.get("stopReason").and_then(Value::as_str).unwrap_or("");
    if stop == "error" || stop == "aborted" {
        let msg = m.get("errorMessage").and_then(Value::as_str).unwrap_or(stop);
        return Err(msg.to_string());
    }
    let text: String = m
        .get("content")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|c| c.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|c| c.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .or_else(|| m.get("content").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();
    let text = text.trim();
    if text.is_empty() {
        return Err("empty answer".into());
    }
    Ok(Answer { text: text.to_string(), model: message_model(m) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_stream(lines: &[&str]) -> Result<Answer, String> {
        let mut s = Stream::default();
        for l in lines {
            if let Some(done) = s.feed(l) {
                return done;
            }
        }
        s.finish()
    }

    const USER_END: &str = r#"{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"Add offline caching\n"}]}}"#;

    #[test]
    fn agent_end_takes_last_assistant_text_without_thinking() {
        let end = r#"{"type":"agent_end","messages":[{"role":"user","content":[{"type":"text","text":"Add offline caching"}]},{"role":"assistant","content":[{"type":"thinking","thinking":"**Selecting slug**"},{"type":"text","text":"offline-client"},{"type":"text","text":"-caching\n"}],"provider":"openai-codex","model":"gpt-6-luna","stopReason":"stop"}]}"#;
        let got = run_stream(&[r#"{"type":"session","version":3}"#, r#"{"type":"agent_start"}"#, USER_END, "not json", end, r#"{"type":"advisor_yielded"}"#]);
        assert_eq!(got, Ok(Answer { text: "offline-client-caching".into(), model: Some("openai-codex/gpt-6-luna".into()) }));
    }

    #[test]
    fn message_end_is_the_fallback_when_agent_end_never_comes() {
        let msg = r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":" fix-login-redirect "}],"model":"tiny-1"}}"#;
        assert_eq!(run_stream(&[USER_END, msg]), Ok(Answer { text: "fix-login-redirect".into(), model: Some("tiny-1".into()) }));
        // The user's own message_end is never an answer.
        assert_eq!(run_stream(&[USER_END]), Err(String::new()));
    }

    #[test]
    fn thinking_only_is_empty() {
        let end = r#"{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"offline-cache"}]}]}"#;
        assert_eq!(run_stream(&[end]), Err("empty answer".into()));
        let blank = r#"{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"  \n"}]}]}"#;
        assert_eq!(run_stream(&[blank]), Err("empty answer".into()));
    }

    #[test]
    fn error_events_and_error_stops_fail() {
        assert_eq!(run_stream(&[r#"{"type":"error","error":"No API key for provider"}"#]), Err("No API key for provider".into()));
        assert_eq!(run_stream(&[r#"{"type":"error","error":{"message":"boom"}}"#]), Err("boom".into()));
        let end = r#"{"type":"agent_end","messages":[{"role":"assistant","content":[],"stopReason":"error","errorMessage":"429 rate limited"}]}"#;
        assert_eq!(run_stream(&[end]), Err("429 rate limited".into()));
        // A retried error message_end is superseded by the next one.
        let bad = r#"{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"overloaded"}}"#;
        let good = r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}"#;
        assert_eq!(run_stream(&[bad, good]).map(|a| a.text), Ok("ok".into()));
        assert_eq!(run_stream(&[bad]), Err("overloaded".into()));
    }

    #[test]
    fn roles_are_validated() {
        for ok in ["tiny", "smol", "a", "slow-2", "abcdefghijklmnopqrstuvwxyz012345"] {
            assert!(valid_role(ok), "{ok}");
        }
        for bad in ["", "Tiny", "-tiny", "1tiny", "ti ny", "tiny/x", "@tiny", "abcdefghijklmnopqrstuvwxyz0123456", "tïny"] {
            assert!(!valid_role(bad), "{bad}");
        }
    }

    #[test]
    fn timeouts_are_clamped() {
        assert_eq!(clamp_timeout(None), Duration::from_millis(20_000));
        assert_eq!(clamp_timeout(Some(0)), Duration::from_millis(2_000));
        assert_eq!(clamp_timeout(Some(5_000)), Duration::from_millis(5_000));
        assert_eq!(clamp_timeout(Some(600_000)), Duration::from_millis(60_000));
    }

    #[test]
    fn system_prompts_are_flattened() {
        assert_eq!(one_line("Reply in this format:\r\nTitle: x\nBody:\ry"), "Reply in this format: Title: x Body: y");
        assert_eq!(one_line("plain"), "plain");
    }

    #[test]
    fn unresolved_roles_and_tails() {
        assert!(unresolved_role("Model \"@zzz\" not found\n\nRun `omp models find <pattern>`", "zzz"));
        assert!(!unresolved_role("Model \"@zzz\" not found", "tiny"));
        let long = "x".repeat(400) + "\nend";
        let t = tail(&long);
        assert_eq!(t.chars().count(), ERR_TAIL);
        assert!(t.ends_with("x end"));
    }

    #[test]
    fn event_lines_are_classified_without_parsing() {
        let think = r#"{"type":"message_update","message":{"role":"assistant"},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"\"type\":\"text_delta\""},"messageId":"m1"}"#;
        assert_eq!((line_type(think), update_phase(think)), (Some("message_update"), Some(AiPhase::Thinking)));
        // A full snapshot first (omp without delta updates): its text never reads as the event's own type.
        let write = r#"{"type":"message_update","message":{"role":"assistant","content":[{"type":"thinking","thinking":"\"assistantMessageEvent\":{\"type\":\"thinking\""}]},"assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"ok"}}"#;
        assert_eq!(update_phase(write), Some(AiPhase::Writing));
        assert_eq!(update_phase(r#"{"type":"message_update","assistantMessageEvent":{"type":"start"}}"#), None);
        assert_eq!(line_type(r#"  {"type":"response","id":"tf-2"}"#), Some("response"));
        // Laid out otherwise: the caller parses it.
        assert_eq!(line_type(r#"{"id":"tf-2","type":"response"}"#), None);
        assert_eq!(line_type("not json"), None);
        let start = serde_json::json!({"type":"message_start","message":{"role":"assistant","provider":"openai-codex","model":"gpt-6-luna","content":[]}});
        assert_eq!(started_model(&start).as_deref(), Some("openai-codex/gpt-6-luna"));
        assert_eq!(started_model(&serde_json::json!({"type":"message_start","message":{"role":"user","model":"x"}})), None);
        assert_eq!(model_of(&serde_json::json!({"provider":"mock","id":"m"})).as_deref(), Some("mock/m"));
    }

    #[test]
    fn spans_and_call_ids() {
        assert_eq!((span(Duration::from_secs(90)), span(Duration::from_secs(600)), span(Duration::from_millis(45_900))), ("1 min 30 s".into(), "10 min".into(), "45 s".into()));
        assert!(check_id("aB3_-x").is_ok() && check_id(&"a".repeat(64)).is_ok());
        for bad in ["", "a b", "a/b", "ü", &"a".repeat(65)] {
            assert_eq!(check_id(bad).unwrap_err().code, "invalid_params", "{bad}");
        }
        let p = AiCompleteParams { task: "ramble".into(), system: "s".into(), prompt: "p".into(), role: None, timeout_ms: None, cwd: None, call_id: None, silence_ms: Some(1), cap_ms: Some(u32::MAX) };
        assert_eq!(call_budget(&p), (Duration::from_secs(10), Duration::from_secs(1_800)));
        let p = AiCompleteParams { silence_ms: None, cap_ms: None, ..p };
        assert_eq!(call_budget(&p), (Duration::from_secs(90), Duration::from_secs(600)));
    }

    #[cfg(unix)]
    mod pooled {
        use super::*;
        use crate::ops::ai_pool::{fake, Limits};

        fn pool() -> Pool {
            Pool::new(Limits { warm: 3, idle_ttl: Duration::from_secs(60), max_uses: 40, calls: 3 })
        }

        fn soon() -> Budget {
            Budget::until(Instant::now() + Duration::from_secs(10))
        }

        #[tokio::test]
        async fn a_repeated_call_is_served_by_a_kept_worker_and_answers_come_from_rpc_events() {
            let td = tempfile::tempdir().unwrap();
            let bin = fake::omp(td.path(), "", "");
            let pool = pool();
            let cwd = std::env::temp_dir();
            let a = attempt(&pool, &bin, "tiny", "Rewrite", "first", &cwd, &soon()).await.unwrap();
            let b = attempt(&pool, &bin, "tiny", "Rewrite", "second", &cwd, &soon()).await.unwrap();
            let c = attempt(&pool, &bin, "tiny", "Rewrite", "third", &cwd, &soon()).await.unwrap();
            assert_eq!((a.text.as_str(), b.text.as_str(), c.text.as_str()), ("echo: first", "echo: second", "echo: third"));
            assert_eq!(a.model.as_deref(), Some("mock/m"));
            // The first call's worker ended with it; the second's stayed for the third.
            assert_eq!(fake::spawns(td.path()).len(), 2);
            // Another system prompt is another worker.
            attempt(&pool, &bin, "tiny", "Name it", "fourth", &cwd, &soon()).await.unwrap();
            assert_eq!(fake::spawns(td.path()).len(), 3);
        }

        #[tokio::test]
        async fn a_broken_worker_falls_back_to_a_fresh_json_run() {
            let td = tempfile::tempdir().unwrap();
            let bin = td.path().join("omp");
            crate::test_exe::write_exe(
                &bin,
                format!(
                    r#"#!/bin/sh
echo "$2" >> {d}/modes
if [ "$2" = rpc ]; then echo boom >&2; exit 1; fi
cat > /dev/null
printf '{{"type":"agent_end","messages":[{{"role":"assistant","content":[{{"type":"text","text":"json answer"}}]}}]}}\n'
sleep 5
"#,
                    d = td.path().display()
                ),
            );
            let pool = pool();
            let cwd = std::env::temp_dir();
            let started = std::time::Instant::now();
            let a = attempt(&pool, &bin, "tiny", "Rewrite", "hi", &cwd, &soon()).await.unwrap();
            assert_eq!(a.text, "json answer");
            assert!(started.elapsed() < Duration::from_secs(3), "killed once answered");
            assert_eq!(std::fs::read_to_string(td.path().join("modes")).unwrap(), "rpc\njson\n");
            // A prompt too long for omp's RPC frames never tries a worker.
            std::fs::remove_file(td.path().join("modes")).unwrap();
            let long = "x".repeat(ai_pool::MAX_PROMPT_BYTES + 1);
            attempt(&pool, &bin, "tiny", "Rewrite", &long, &cwd, &soon()).await.unwrap();
            assert_eq!(std::fs::read_to_string(td.path().join("modes")).unwrap(), "json\n");
        }

        #[tokio::test]
        async fn worker_failures_keep_their_meaning() {
            let cwd = std::env::temp_dir();
            let pool = pool();
            // A role omp does not have is not retried as a fresh run.
            let td = tempfile::tempdir().unwrap();
            let bin = fake::omp(td.path(), r#"echo 'Model "@zzz" not found' >&2; exit 1"#, "");
            assert!(matches!(attempt(&pool, &bin, "zzz", "Rewrite", "hi", &cwd, &soon()).await, Err(Attempt::Unresolved)));
            assert_eq!(fake::spawns(td.path()).len(), 1);
            // omp's own words for a model that failed.
            let td = tempfile::tempdir().unwrap();
            let bin = fake::omp(
                td.path(),
                "",
                r#"printf '{"type":"response","id":"%s","command":"prompt","success":true}\n{"type":"agent_end","messages":[{"role":"assistant","content":[],"stopReason":"error","errorMessage":"429 rate limited"}]}\n' "$id"; continue"#,
            );
            assert!(matches!(attempt(&pool, &bin, "tiny", "Rewrite", "hi", &cwd, &soon()).await, Err(Attempt::Failed(m)) if m == "429 rate limited"));
            // Slower than the caller allows.
            let td = tempfile::tempdir().unwrap();
            std::fs::write(td.path().join("delay"), "5").unwrap();
            let bin = fake::omp(td.path(), "", "");
            let started = std::time::Instant::now();
            assert!(matches!(attempt(&pool, &bin, "tiny", "Rewrite", "hi", &cwd, &Budget::until(Instant::now() + Duration::from_millis(300))).await, Err(Attempt::TimedOut)));
            assert!(started.elapsed() < Duration::from_secs(3));
        }

        /// A delta `message_update` of omp's reasoning, and of its answer (shell lines for the fake omp).
        const THINK: &str = r#"printf '{"type":"message_update","message":{"role":"assistant"},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"hm"}}\n'"#;
        const WRITE: &str = r#"printf '{"type":"message_update","message":{"role":"assistant"},"assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"ok"}}\n'"#;

        fn calls(orphan_ms: u64) -> Calls {
            Calls::new(CallLimits { early: Duration::from_millis(200), keep: Duration::from_millis(600), orphan: Duration::from_millis(orphan_ms), max: 4 })
        }

        fn params(prompt: &str) -> AiCompleteParams {
            AiCompleteParams { task: "ramble".into(), system: "Rewrite".into(), prompt: prompt.into(), role: Some("tiny".into()), timeout_ms: None, cwd: None, call_id: Some("c1".into()), silence_ms: None, cap_ms: None }
        }

        /// (silence, cap) roomy enough for any of these fakes.
        const ROOMY: (Duration, Duration) = (Duration::from_secs(5), Duration::from_secs(20));

        async fn until(what: &str, mut cond: impl FnMut() -> bool) {
            for _ in 0..200 {
                if cond() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("timed out waiting for {what}");
        }

        /// A call that takes longer than its requests: `pending` with where it is, sooner when that changes, then the
        /// answer; the answer stays for a repeated wait, then the call is gone.
        #[tokio::test]
        async fn a_call_with_an_id_reports_progress_until_its_answer() {
            let td = tempfile::tempdir().unwrap();
            let bin = fake::omp(td.path(), "", &format!("for i in 1 2 3 4 5 6; do {THINK}; sleep 0.2; done; {WRITE}"));
            let (calls, pool) = (calls(5_000), pool());
            let call = calls.open(&pool, bin, &params("hi"), "c1", "tiny", ROOMY).unwrap();
            let t = std::time::Instant::now();
            let first = calls.wait_on(&call, Duration::from_secs(5)).await.unwrap();
            assert!(t.elapsed() < Duration::from_secs(1), "a changed stage answers early: {:?}", t.elapsed());
            let p = first.progress.clone().expect("progress");
            assert_eq!((first.pending, first.text.as_str(), p.role.as_str()), (Some(true), "", "tiny"));
            assert_ne!(p.phase, AiPhase::Queued);
            let mut phases = vec![p.phase];
            let answer = loop {
                let r = calls.wait_on(&call, Duration::from_secs(5)).await.unwrap();
                match r.progress {
                    Some(p) => phases.push(p.phase),
                    None => break r,
                }
            };
            assert!(phases.contains(&AiPhase::Thinking), "{phases:?}");
            assert_eq!((answer.text.as_str(), answer.role.as_deref(), answer.model.as_deref(), answer.pending), ("echo: hi", Some("tiny"), Some("mock/m"), None));
            // Its answer lost with a link: asked again, it is still there.
            let again = calls.wait(&AiWaitParams { call_id: "c1".into(), timeout_ms: None }).await.unwrap();
            assert_eq!(again.text, "echo: hi");
            tokio::time::sleep(Duration::from_millis(800)).await;
            assert_eq!(calls.wait(&AiWaitParams { call_id: "c1".into(), timeout_ms: None }).await.unwrap_err().code, "not_found");
        }

        #[tokio::test]
        async fn the_same_id_is_the_same_call() {
            let td = tempfile::tempdir().unwrap();
            let bin = fake::omp(td.path(), "", "");
            let (calls, pool) = (calls(5_000), pool());
            let a = calls.open(&pool, bin.clone(), &params("x"), "same", "tiny", ROOMY).unwrap();
            let b = calls.open(&pool, bin, &params("x"), "same", "tiny", ROOMY).unwrap();
            assert!(Arc::ptr_eq(&a, &b));
            let answer = loop {
                let r = calls.wait_on(&b, Duration::from_secs(5)).await.unwrap();
                if r.pending.is_none() {
                    break r;
                }
            };
            assert_eq!(answer.text, "echo: x");
            assert_eq!(fake::spawns(td.path()).len(), 1);
            assert_eq!(calls.wait(&AiWaitParams { call_id: "other".into(), timeout_ms: None }).await.unwrap_err().code, "not_found");
        }

        #[tokio::test]
        async fn cancel_stops_the_call_and_its_omp() {
            let td = tempfile::tempdir().unwrap();
            std::fs::write(td.path().join("delay"), "5").unwrap();
            let bin = fake::omp(td.path(), "", "");
            let (calls, pool) = (calls(5_000), pool());
            let call = calls.open(&pool, bin, &params("x"), "c1", "tiny", ROOMY).unwrap();
            assert_eq!(calls.wait_on(&call, Duration::from_millis(400)).await.unwrap().pending, Some(true));
            assert!(calls.cancel("c1").unwrap().cancelled);
            assert_eq!(calls.wait_on(&call, Duration::from_secs(2)).await.unwrap_err().code, "cancelled");
            for pid in fake::spawns(td.path()) {
                until("its omp to end", || !fake::alive(pid)).await;
            }
            assert!(!calls.cancel("c1").unwrap().cancelled, "a finished call is not running");
        }

        #[tokio::test]
        async fn a_call_nobody_waits_for_stops() {
            let td = tempfile::tempdir().unwrap();
            std::fs::write(td.path().join("delay"), "5").unwrap();
            let bin = fake::omp(td.path(), "", "");
            let (calls, pool) = (calls(300), pool());
            let call = calls.open(&pool, bin, &params("x"), "c1", "tiny", ROOMY).unwrap();
            until("the call to give up", || call.done.borrow().is_some()).await;
            let err = calls.wait_on(&call, Duration::from_secs(1)).await.unwrap_err();
            assert!(err.message.starts_with("No one waited"), "{}", err.message);
            for pid in fake::spawns(td.path()) {
                until("its omp to end", || !fake::alive(pid)).await;
            }
        }

        /// The budget follows omp: silence ends a call long before its cap, the cap ends one that never stops; the
        /// message names the role and the model and thinking level omp runs it with.
        #[tokio::test]
        async fn silence_and_the_cap_end_a_call_naming_role_and_model() {
            let td = tempfile::tempdir().unwrap();
            std::fs::write(td.path().join("delay"), "4").unwrap();
            let bin = fake::omp(td.path(), "", "");
            let (calls, pool) = (calls(5_000), pool());
            let t = std::time::Instant::now();
            let call = calls.open(&pool, bin, &params("x"), "quiet", "tiny", (Duration::from_secs(1), Duration::from_secs(20))).unwrap();
            let err = loop {
                match calls.wait_on(&call, Duration::from_secs(5)).await {
                    Ok(r) => assert_eq!(r.pending, Some(true)),
                    Err(e) => break e,
                }
            };
            assert_eq!((err.code.as_str(), err.message.as_str()), ("timeout", "tiny (mock/m:max) went quiet: nothing from omp for 1 s"));
            assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());

            let td = tempfile::tempdir().unwrap();
            let bin = fake::omp(td.path(), "", &format!("for i in $(seq 1 60); do {THINK}; sleep 0.1; done"));
            let t = std::time::Instant::now();
            let call = calls.open(&pool, bin, &params("x"), "long", "tiny", (Duration::from_secs(1), Duration::from_millis(1_500))).unwrap();
            let err = loop {
                match calls.wait_on(&call, Duration::from_secs(5)).await {
                    Ok(r) => assert_eq!(r.pending, Some(true)),
                    Err(e) => break e,
                }
            };
            assert_eq!(err.message, "tiny (mock/m:max) was still working after 1 s");
            assert!(t.elapsed() >= Duration::from_millis(1_400) && t.elapsed() < Duration::from_secs(4), "{:?}", t.elapsed());
        }

        #[test]
        fn prewarm_and_calls_agree_on_the_worker() {
            let a = key_of("tiny", "Line one\nLine two", None);
            assert_eq!(a, key_of("tiny", "Line one\r\nLine two", None));
            assert_ne!(a, key_of("smol", "Line one\nLine two", None));
            assert_ne!(a, key_of("tiny", "Other", None));
            assert_eq!(a.cwd, key_of("tiny", "x", Some("/does/not/exist")).cwd, "an unusable cwd means home, as in a call");
        }
    }

    /// Calls the real omp on this machine: `cargo test -p tf-hostd ai -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore = "needs omp with a configured tiny role"]
    async fn ai_real_omp_branch_slug() {
        let p = AiCompleteParams {
            task: "branch".into(),
            system: "Reply with ONLY a kebab-case git branch slug of 2-5 words describing the task. No prefix, no quotes.".into(),
            prompt: "Add offline caching to the client".into(),
            role: None,
            timeout_ms: Some(40_000),
            cwd: None,
            call_id: None,
            silence_ms: None,
            cap_ms: None,
        };
        let res = complete(&p).await.expect("omp answered");
        println!("slug={} model={:?} ms={}", res.text, res.model, res.ms);
        assert!(!res.text.is_empty());
        assert!(res.ms < 40_000);
    }
}
