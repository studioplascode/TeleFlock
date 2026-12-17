//! The GitLab CLI's sign-in on this host (`glab.authStatus`, `glab.authStart`; architecture §3.14
//! and §3.41) and the Host setup item it completes (`sign-in-glab`).
//!
//! `glab.authStart` runs `glab auth login --web` with stdin closed and piped output as a sign-in
//! flow ([`authflow`], kind [`KIND`]). glab is given a browser that can't start ([`NO_BROWSER`]),
//! so it prints its authorization URL (`Failed opening a browser at <url>`); the flow publishes
//! it, and the URL's loopback `redirect_uri` (`http://localhost:7171/auth/redirect`, glab's
//! callback server on this host) gives the flow its `callbackPort`: the app's same-port tunnel
//! carries the browser's redirect back here. `glab auth status` asks every GitLab host about its
//! token, so its answer is cached ([`STATUS_TTL`]) and the setup checklist waits for an uncached
//! one only briefly ([`SETUP_WAIT`]); a slower one lands in the background and republishes the
//! checklist.
//!
//! What each glab does differs by version (glab's source, gitlab.com/gitlab-org/cli,
//! `internal/commands/auth/{login,status}`): `--web` from 1.90 ([`WEB_SINCE`]), `auth status
//! --all` from 1.79 ([`ALL_SINCE`]; before, it always listed every host), `--output json` from
//! 1.122 ([`JSON_SINCE`]), the keyring as default storage and `--insecure-storage` from 1.111
//! ([`FILE_STORAGE_SINCE`]), `--setup-git-credential-helper` from 1.124 ([`GIT_HELPER_SINCE`]).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;
use tf_proto::{
    ApiError, AuthFlow, AuthFlowState, AuthPaste, Forge, GhAccount, GlabAuthStartParams,
    GlabAuthStatus, HostMethod, SetupIssue, Severity,
};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, watch};

use crate::authflow::{self, FlowCtl, FlowInput, LoopbackRedirect};
use crate::forge::cli::{self, GLAB_ENV};
use crate::forge::hosts;
use crate::ops::fs::home_dir;
use crate::ops::gh_auth::{host_name, version_at_least};
use crate::ops::git::{CmdOut, resolve_bin, run_cmd};
use crate::ops::tools::{self, TreeGuard, strip_ansi};
use crate::ops::{Ctx, to_value};
use crate::util::clip;

/// `AuthFlow.kind` of GitLab CLI sign-ins.
pub const KIND: &str = "glab";
/// Setup issue: glab is installed but has no working sign-in (completed with `glab.authStart`).
pub const ISSUE_SIGN_IN: &str = "sign-in-glab";

const DEFAULT_HOST: &str = "gitlab.com";
/// glab's callback server waits for the browser until it is stopped; the flow stops it after as
/// long as omp's callback servers wait (`authflow`'s countdown for a loopback redirect).
const SIGN_IN_TTL: Duration = Duration::from_secs(5 * 60);
/// `glab auth status` asks every GitLab host about its token: its answer is reused this long.
const STATUS_TTL: Duration = Duration::from_secs(60);
/// How long the setup checklist waits for a `glab auth status` that isn't cached (the first host
/// probe of a session must fit in 3 s); a slower one lands in the background.
const SETUP_WAIT: Duration = Duration::from_millis(1500);
/// `glab auth status` (one API call per host).
const NET_TIMEOUT: Duration = Duration::from_secs(20);
/// Local runs (`glab --version`, `git config`).
const LOCAL_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the output glab printed before it exited may still take to arrive.
const DRAIN: Duration = Duration::from_millis(500);
/// The first glab with `glab auth login --web` (older ones sign in through the browser only when
/// asked on a terminal).
const WEB_SINCE: (u32, u32, u32) = (1, 90, 0);
/// The first glab whose `glab auth status` checks only the default host unless told `--all`.
const ALL_SINCE: (u32, u32, u32) = (1, 79, 0);
/// The first glab with `glab auth status --output json`.
const JSON_SINCE: (u32, u32, u32) = (1, 122, 0);
/// The first glab that stores tokens in the system keyring by default (and knows
/// `--insecure-storage`). A locked keyring can't answer the daemon's glab runs, and on Linux it
/// may ask on the desktop with nobody there: the sign-in keeps the token in glab's config file,
/// where older glab kept it anyway.
const FILE_STORAGE_SINCE: (u32, u32, u32) = (1, 111, 0);
/// The first glab that sets itself up as git's credential helper for the host on its own
/// (`--setup-git-credential-helper`).
const GIT_HELPER_SINCE: (u32, u32, u32) = (1, 124, 0);
/// glab opens its authorization URL with `$GLAB_BROWSER` (else `$BROWSER`): a program that
/// doesn't exist, so glab prints the URL instead and nothing opens on the host.
const NO_BROWSER: &str = "teleflock-opens-sign-in-pages-on-the-device";
/// What glab logs when that launcher fails, followed by the authorization URL (glab 1.90 to 1.140).
const BROWSER_FAILED: &str = "Failed opening a browser at ";
/// The variables glab takes a token from before its own sign-ins (`GITLAB_TOKEN` first).
const ENV_TOKENS: [&str; 3] = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"];
/// An account line for a host glab knows without a token.
const NOT_SIGNED_IN: &str = "not signed in";
/// Every git run here.
const GIT_ENV: &[(&str, &str)] = &[("LC_ALL", "C"), ("GIT_TERMINAL_PROMPT", "0")];

fn env_with<'a>(
    base: &[(&'a str, &'a str)],
    extra: &[(&'a str, &'a str)],
) -> Vec<(&'a str, &'a str)> {
    base.iter().chain(extra).copied().collect()
}

/// `glab.*` requests.
pub async fn handle(ctx: &Ctx, req: HostMethod) -> Result<Value, ApiError> {
    match req {
        HostMethod::GlabAuthStatusReq(_) => to_value(auth_status(ctx).await?),
        HostMethod::GlabAuthStart(p) => to_value(auth_start(ctx, p).await?),
        other => Err(ApiError::new(
            "unknown_method",
            format!("{} is not a glab method", other.name()),
        )),
    }
}

// ───────────────────────────── versions ─────────────────────────────

/// `1.140.0` from `glab 1.140.0 (4f7fcdcd0)` (glab ≥ 1.79), `glab version 1.36.0` or
/// `Current glab version: 1.46.0`: the first word that is a version.
fn parse_version(line: &str) -> Option<String> {
    line.split_whitespace()
        .map(|w| w.trim_start_matches('v'))
        .find(|w| w.contains('.') && w.starts_with(|c: char| c.is_ascii_digit()))
        .map(str::to_string)
}

async fn glab_version(bin: &Path, env: &[(&str, &str)]) -> Option<String> {
    let out = tools::run(bin, &["--version"], LOCAL_TIMEOUT, env, &[])
        .await
        .ok()?;
    (out.code == 0)
        .then(|| {
            out.stdout
                .lines()
                .find(|l| !l.trim().is_empty())
                .and_then(parse_version)
        })
        .flatten()
}

/// `version` (`None`: unknown, taken as the newest glab) is `min` or later.
fn since(version: Option<&str>, min: (u32, u32, u32)) -> bool {
    version
        .and_then(|v| version_at_least(v, min))
        .unwrap_or(true)
}

/// glab is too old for `--web`: the sign-in can't run from the app.
fn too_old(version: &str) -> ApiError {
    ApiError::new(
        "glab_error",
        format!("glab {version} can't sign in from the app: that needs glab 1.90 or later (`glab auth login --web`)"),
    )
    .with_hint("Update glab on the host, or run `glab auth login` in a terminal there.")
}

// ───────────────────────────── glab auth status ─────────────────────────────

/// How one host's sign-in stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    /// glab's check passed.
    Ok,
    /// glab couldn't ask GitLab (unreachable, TLS): signed in as far as anyone can tell.
    Unchecked,
    /// The token doesn't work, or there is none.
    Failed,
}

#[derive(Debug, Clone, PartialEq)]
struct Entry {
    account: GhAccount,
    standing: Standing,
}

fn entry(
    host: String,
    login: Option<String>,
    standing: Standing,
    error: Option<String>,
    token_source: Option<String>,
    git_protocol: Option<String>,
) -> Entry {
    Entry {
        account: GhAccount {
            host,
            login: login.unwrap_or_default(),
            active: true,
            ok: standing == Standing::Ok,
            error,
            token_source,
            scopes: None,
            git_protocol,
        },
        standing,
    }
}

/// What glab's error for a host's API call says about its token.
fn judge(error: &str) -> (Standing, String) {
    let e = error.trim();
    let lower = e.to_ascii_lowercase();
    let any = |words: &[&str]| words.iter().any(|w| lower.contains(w));
    if e.is_empty() {
        (Standing::Failed, "its token doesn't work".into())
    } else if any(&[
        "401",
        "unauthorized",
        "invalid_token",
        "invalid_grant",
        "token is expired",
        "revoked",
    ]) {
        (
            Standing::Failed,
            "GitLab no longer accepts its token".into(),
        )
    } else if any(&["could not read the token", "keyring"]) {
        (
            Standing::Failed,
            "glab can't read its token from the system keyring".into(),
        )
    } else if any(&[
        "dial tcp",
        "no such host",
        "connection refused",
        "connection reset",
        "network is unreachable",
        "timeout",
        "deadline exceeded",
        "tls",
        "x509",
        "certificate",
        "eof",
    ]) {
        (
            Standing::Unchecked,
            format!("GitLab didn't answer: {}", clip(e, 160)),
        )
    } else {
        (Standing::Failed, clip(e, 160))
    }
}

/// Working sign-ins first, then unchecked ones, then the rest; gitlab.com's first within each.
fn sort_entries(entries: &mut [Entry]) {
    let rank = |s: Standing| match s {
        Standing::Ok => 0,
        Standing::Unchecked => 1,
        Standing::Failed => 2,
    };
    entries.sort_by_key(|e| (rank(e.standing), e.account.host != DEFAULT_HOST));
}

/// `token_source` of the JSON (`keyring`, `environment`, `config_file`; `none`: no token).
fn json_source(s: &str) -> Option<String> {
    match s {
        "none" => None,
        "config_file" => Some("config file".into()),
        "environment" => Some("environment variable".into()),
        other => Some(other.to_string()),
    }
}

/// `glab auth status --all --output json` (glab ≥ 1.122; it exits 1 when a host fails, the JSON
/// still on stdout): `{"hosts":[{host, state: success|error, user, error, token_source, git_protocol, …}]}`.
fn parse_status_json(stdout: &str) -> Option<Vec<Entry>> {
    let v: Value = serde_json::from_str(stdout.trim()).ok()?;
    let mut out = Vec::new();
    for h in v.get("hosts")?.as_array()? {
        let s = |k: &str| {
            h.get(k)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let Some(host) = s("host") else { continue };
        let source = s("token_source");
        let (standing, error) = if source.as_deref() == Some("none") {
            (Standing::Failed, Some(NOT_SIGNED_IN.to_string()))
        } else if s("state").as_deref() == Some("success") {
            (Standing::Ok, None)
        } else {
            let (standing, why) = judge(&s("error").unwrap_or_default());
            (standing, Some(why))
        };
        let login = if source.as_deref() == Some("none") {
            None
        } else {
            s("user")
        };
        out.push(entry(
            host,
            login,
            standing,
            error,
            source.as_deref().and_then(json_source),
            s("git_protocol"),
        ));
    }
    sort_entries(&mut out);
    Some(out)
}

/// A line without its status mark (`✓ `, `x `, `! `, `- `).
fn strip_icon(t: &str) -> &str {
    for icon in ["✓ ", "✔ ", "! ", "x ", "X ", "- ", "* "] {
        if let Some(r) = t.strip_prefix(icon) {
            return r.trim_start();
        }
    }
    t
}

/// `(login, source)` of `lab-user (/home/u/.config/glab-cli/config.yml)`.
fn split_who(rest: &str) -> (String, Option<String>) {
    let rest = rest.trim();
    match rest.rfind(" (") {
        Some(i) if rest.ends_with(')') => (
            rest[..i].trim().to_string(),
            Some(rest[i + 2..rest.len() - 1].to_string()),
        ),
        _ => (rest.to_string(), None),
    }
}

/// One host of the text output, as it is read.
struct TextHost {
    host: String,
    login: Option<String>,
    source: Option<String>,
    standing: Option<(Standing, Option<String>)>,
    git_protocol: Option<String>,
    no_token: bool,
}

impl TextHost {
    fn entry(self) -> Entry {
        let (standing, error) = if self.no_token {
            (Standing::Failed, Some(NOT_SIGNED_IN.to_string()))
        } else {
            self.standing
                .unwrap_or((Standing::Failed, Some("glab couldn't check it".into())))
        };
        let login = if self.no_token { None } else { self.login };
        entry(
            self.host,
            login,
            standing,
            error,
            self.source,
            self.git_protocol,
        )
    }
}

/// `glab auth status [--all]` text (on stderr), every version: a line with the host, then
/// indented lines about it: `✓ Logged in to <host> as <user> (<token source>)`,
/// `x <host>: API call failed: <error>` (`api call failed` before 1.44),
/// `x <host>: failed to initialize api client: …`, `x <host>: could not read the token: …`
/// (1.120+), `✓ Git operations for <host> configured to use <protocol> protocol.`,
/// `✓ Token found in <where>: ***` (1.120+; `✓ Token found: ***`, `✓ Token: ***` before), and
/// `! No token found (…)` (1.70+), `! No token provided in configuration file.` (1.44–1.69),
/// `x No token provided` (before 1.44). `! Invalid token provided…` (before 1.70) only judged the
/// token's format and is skipped, as are the API endpoints and glab's closing error.
fn parse_status_text(text: &str) -> Vec<Entry> {
    let mut hosts: Vec<TextHost> = Vec::new();
    for raw in text.lines() {
        let line = strip_ansi(raw);
        let line = line.trim_end();
        if line.trim().is_empty() {
            continue;
        }
        if !line.starts_with(char::is_whitespace) {
            // A host line; anything else unindented (glab's closing words) ends the hosts.
            if let Ok(host) = host_name(line) {
                hosts.push(TextHost {
                    host,
                    login: None,
                    source: None,
                    standing: None,
                    git_protocol: None,
                    no_token: false,
                });
            }
            continue;
        }
        let Some(cur) = hosts.last_mut() else {
            continue;
        };
        let body = strip_icon(line.trim());
        if let Some(rest) = body.strip_prefix("Logged in to ") {
            if let Some((_, who)) = rest.split_once(" as ") {
                let (login, source) = split_who(who);
                cur.login = Some(login);
                cur.source = source;
                cur.standing = Some((Standing::Ok, None));
            }
        } else if let Some((h, what)) = body.split_once(": ")
            && h.eq_ignore_ascii_case(&cur.host)
        {
            let lower = what.to_ascii_lowercase();
            if let Some(e) = lower
                .strip_prefix("api call failed: ")
                .map(|_| &what["api call failed: ".len()..])
            {
                let (standing, why) = judge(e);
                cur.standing = Some((standing, Some(why)));
            } else if lower.starts_with("could not read the token") {
                cur.standing = Some((
                    Standing::Failed,
                    Some("glab can't read its token from the system keyring".into()),
                ));
            } else {
                cur.standing = Some((Standing::Failed, Some(clip(what, 160))));
            }
        } else if let Some(rest) = body
            .strip_prefix("Git operations for ")
            .and_then(|r| r.split_once(" configured to use "))
        {
            cur.git_protocol = rest.1.split_whitespace().next().map(str::to_string);
        } else if body.starts_with("No token found") || body.starts_with("No token provided") {
            cur.no_token = true;
        } else if let Some(rest) = body.strip_prefix("Token found in ")
            && cur.source.is_none()
        {
            cur.source = rest.rsplit_once(": ").map(|(w, _)| w.to_string());
        }
    }
    let mut out: Vec<Entry> = hosts.into_iter().map(TextHost::entry).collect();
    sort_entries(&mut out);
    out
}

/// glab says no host is configured at all (every version's wording).
fn no_hosts(text: &str) -> bool {
    text.to_ascii_lowercase().contains("no gitlab instance")
}

fn unknown_flag(text: &str) -> bool {
    text.to_ascii_lowercase().contains("unknown flag")
}

fn status_error(out: &tools::Out) -> ApiError {
    let said = cli::glab_said(&out.text);
    let msg = if said.is_empty() {
        format!("glab auth status failed (exit {})", out.code)
    } else {
        said
    };
    ApiError::new("glab_error", msg)
}

fn run_error(e: String) -> ApiError {
    if e.contains("timed out") {
        ApiError::new("timeout", e).retryable()
    } else {
        ApiError::new("glab_error", e)
    }
}

/// glab's hosts: its JSON where glab has it, else its text (of every host: `--all` where glab
/// needs it).
async fn auth_entries(
    bin: &Path,
    env: &[(&str, &str)],
    version: Option<&str>,
) -> Result<Vec<Entry>, ApiError> {
    if since(version, JSON_SINCE) {
        let out = tools::run(
            bin,
            &["auth", "status", "--all", "--output", "json"],
            NET_TIMEOUT,
            env,
            &[],
        )
        .await
        .map_err(run_error)?;
        if let Some(entries) = parse_status_json(&out.stdout) {
            return Ok(entries);
        }
        if no_hosts(&out.text) {
            return Ok(Vec::new());
        }
        if !unknown_flag(&out.text) {
            return Err(status_error(&out));
        }
    }
    let all = since(version, ALL_SINCE);
    let mut out = tools::run(
        bin,
        if all {
            &["auth", "status", "--all"][..]
        } else {
            &["auth", "status"][..]
        },
        NET_TIMEOUT,
        env,
        &[],
    )
    .await
    .map_err(run_error)?;
    if all && unknown_flag(&out.text) {
        out = tools::run(bin, &["auth", "status"], NET_TIMEOUT, env, &[])
            .await
            .map_err(run_error)?;
    }
    let entries = parse_status_text(&out.text);
    if entries.is_empty() && !no_hosts(&out.text) && out.code != 0 {
        return Err(status_error(&out));
    }
    Ok(entries)
}

/// git hands HTTPS credentials to glab (`!<glab> auth git-credential` as a
/// `credential.<url>.helper`; gh's helper doesn't count).
async fn credential_helper(extra: &[(&str, &str)]) -> bool {
    let Some(git) = resolve_bin("git") else {
        return false;
    };
    let env = env_with(GIT_ENV, extra);
    match run_cmd(
        &git,
        &[
            "config",
            "--global",
            "--get-regexp",
            r"^credential\..*helper$",
        ],
        None,
        &env,
        None,
        LOCAL_TIMEOUT,
    )
    .await
    {
        Ok(out) if out.ok() => out.stdout_str().lines().any(|l| {
            l.split_once(' ')
                .is_some_and(|(_, v)| cli::helper_runs(v, "glab"))
        }),
        _ => false,
    }
}

/// One look at glab's sign-in.
#[derive(Debug)]
struct Probe {
    version: Option<String>,
    /// `Err`: glab couldn't tell (it timed out, its output was unreadable).
    entries: Result<Vec<Entry>, ApiError>,
    git_helper: bool,
}

impl Probe {
    /// A working sign-in, or one glab couldn't check (GitLab unreachable); `None`: glab couldn't tell.
    fn signed_in(&self) -> Option<bool> {
        self.entries
            .as_ref()
            .ok()
            .map(|e| e.iter().any(|e| e.standing != Standing::Failed))
    }

    /// The account that works on `host`.
    fn login_on(&self, host: &str) -> Option<String> {
        self.entries
            .as_ref()
            .ok()?
            .iter()
            .find(|e| {
                e.account.host == host && e.standing == Standing::Ok && !e.account.login.is_empty()
            })
            .map(|e| e.account.login.clone())
    }

    fn status(&self, flows: Vec<AuthFlow>) -> Result<GlabAuthStatus, ApiError> {
        let entries = self.entries.as_ref().map_err(Clone::clone)?;
        Ok(GlabAuthStatus {
            installed: true,
            version: self.version.clone(),
            accounts: entries.iter().map(|e| e.account.clone()).collect(),
            git_credential_helper: self.git_helper,
            flows,
        })
    }
}

async fn run_probe(bin: &Path, extra: &[(&str, &str)]) -> Probe {
    let env = env_with(GLAB_ENV, extra);
    let version = glab_version(bin, &env).await;
    let entries = auth_entries(bin, &env, version.as_deref()).await;
    if let Ok(list) = &entries {
        // Self-managed hosts glab signs in to count as GitLab hosts (`RepoInfo.forge`).
        hosts::note(Forge::Gitlab, list.iter().map(|e| e.account.host.clone()));
    }
    let git_helper = credential_helper(extra).await;
    Probe {
        version,
        entries,
        git_helper,
    }
}

// ───────────────────────────── cache ─────────────────────────────

#[derive(Default)]
struct Slot {
    last: Option<(Instant, Arc<Probe>)>,
    /// A probe running now: flips to `true` once it is stored.
    running: Option<watch::Receiver<bool>>,
    /// Sessions whose checklist stopped waiting for the running probe: republished when it lands.
    republish: Vec<Weak<Ctx>>,
}

#[derive(Default)]
struct Cache {
    /// Per glab binary.
    slots: HashMap<PathBuf, Slot>,
    /// Bumped by [`invalidate`]: a probe that started before it is not kept.
    generation: u64,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);

fn cache() -> MutexGuard<'static, Cache> {
    CACHE.lock().unwrap_or_else(|p| p.into_inner())
}

/// Forgets every cached answer (a sign-in changed them).
fn invalidate() {
    let mut c = cache();
    c.generation += 1;
    for slot in c.slots.values_mut() {
        slot.last = None;
        slot.running = None;
    }
}

/// glab's sign-in as cached, refreshed when older than [`STATUS_TTL`]. Waits for the refresh up to
/// `wait` (`None`: until it lands); after that answers the previous look (or `None`), and
/// republishes `ctx`'s checklist once the refresh lands.
async fn probe(bin: &Path, wait: Option<Duration>, ctx: Option<&Ctx>) -> Option<Arc<Probe>> {
    let mut done = {
        let mut c = cache();
        let generation = c.generation;
        let slot = c.slots.entry(bin.to_path_buf()).or_default();
        if let Some((at, p)) = &slot.last
            && at.elapsed() < STATUS_TTL
        {
            return Some(p.clone());
        }
        match slot.running.as_ref().filter(|rx| rx.has_changed().is_ok()) {
            Some(rx) => rx.clone(),
            None => {
                let (tx, rx) = watch::channel(false);
                slot.running = Some(rx.clone());
                let bin = bin.to_path_buf();
                tokio::spawn(async move {
                    let probe = Arc::new(run_probe(&bin, &[]).await);
                    let republish = {
                        let mut c = cache();
                        if c.generation == generation {
                            let slot = c.slots.entry(bin).or_default();
                            slot.last = Some((Instant::now(), probe));
                            slot.running = None;
                            std::mem::take(&mut slot.republish)
                        } else {
                            Vec::new()
                        }
                    };
                    let _ = tx.send(true);
                    republish_later(republish);
                });
                rx
            }
        }
    };
    let landed = match wait {
        None => done.wait_for(|d| *d).await.is_ok(),
        Some(w) => matches!(
            tokio::time::timeout(w, done.wait_for(|d| *d)).await,
            Ok(Ok(_))
        ),
    };
    let mut c = cache();
    let slot = c.slots.entry(bin.to_path_buf()).or_default();
    if !landed && let Some(ctx) = ctx {
        let me = Arc::downgrade(&ctx.arc());
        if !slot.republish.iter().any(|w| w.ptr_eq(&me)) {
            slot.republish.push(me);
        }
    }
    slot.last.as_ref().map(|(_, p)| p.clone())
}

/// Republishes the checklists that stopped waiting for a look that landed now. Not inlined in
/// [`probe`]: `publish` awaits the checklist, which awaits `probe` (an async type cycle).
fn republish_later(ctxs: Vec<Weak<Ctx>>) {
    if ctxs.is_empty() {
        return;
    }
    tokio::spawn(async move {
        for ctx in ctxs.iter().filter_map(Weak::upgrade) {
            crate::ops::host::publish(&ctx).await;
        }
    });
}

/// Looks again now (after a sign-in) and keeps the answer.
async fn refresh_now(bin: &Path, extra: &[(&str, &str)]) -> Arc<Probe> {
    invalidate();
    let generation = cache().generation;
    let probe = Arc::new(run_probe(bin, extra).await);
    let mut c = cache();
    if c.generation == generation {
        c.slots.entry(bin.to_path_buf()).or_default().last = Some((Instant::now(), probe.clone()));
    }
    probe
}

/// glab's sign-in as last looked at, without looking (`None`: no glab, or no look yet): the
/// `signedIn` of [`super::cli_status`].
pub fn cached_signed_in() -> Option<bool> {
    let bin = resolve_bin("glab")?;
    let c = cache();
    c.slots.get(&bin)?.last.as_ref()?.1.signed_in()
}

/// `glab.authStatus`.
pub(crate) async fn auth_status(ctx: &Ctx) -> Result<GlabAuthStatus, ApiError> {
    let flows: Vec<AuthFlow> = authflow::list()
        .into_iter()
        .filter(|f| f.kind == KIND)
        .collect();
    let Some(bin) = resolve_bin("glab") else {
        return Ok(GlabAuthStatus {
            installed: false,
            version: None,
            accounts: Vec::new(),
            git_credential_helper: false,
            flows,
        });
    };
    match probe(&bin, None, Some(ctx)).await {
        Some(p) => p.status(flows),
        None => Err(ApiError::new("glab_error", "couldn't read glab's sign-in").retryable()),
    }
}

// ───────────────────────────── glab auth login ─────────────────────────────

/// What `glab auth login --web` prints (stderr).
#[derive(Debug, Clone, PartialEq, Eq)]
enum LoginEvent {
    /// The authorization URL glab couldn't open (`BROWSER_FAILED <url>`).
    Url(String),
    /// What a self-managed GitLab's OAuth application needs when the browser shows an error
    /// instead of coming back: `(redirect URI, scopes)`.
    AppHint(String, String),
    /// `✓ Logged in as <user>`.
    LoggedIn(String),
    /// Where glab stored the token: the system keyring (`true`) or its config file (glab ≥ 1.111).
    Stored(bool),
    /// `✓ Configuration saved to <path>`.
    Saved(String),
    /// `✓ Configured Git to authenticate with glab for <host>.` (`--setup-git-credential-helper`).
    GitConfigured,
    /// A token variable in glab's environment comes before its sign-ins (`GITLAB_TOKEN`).
    EnvToken(String),
}

/// Events of one line glab printed.
fn login_line(line: &str) -> Vec<LoginEvent> {
    // Indented lines explain the line before them; glab's error block (fang) is indented too and
    // only matters when glab fails (`failure_reason`).
    if line.starts_with(char::is_whitespace) || line.trim().is_empty() {
        return Vec::new();
    }
    let body = strip_icon(line.trim());
    let mut out = Vec::new();
    if let Some(url) = body.strip_prefix(BROWSER_FAILED) {
        out.extend(
            url.split_whitespace()
                .next()
                .map(|u| LoginEvent::Url(u.to_string())),
        );
    } else if body.starts_with("If the browser shows an error instead of returning here") {
        let uri = body
            .split_once("has redirect URI ")
            .and_then(|(_, r)| r.split_once(" and the scopes "));
        if let Some((uri, scopes)) = uri {
            out.push(LoginEvent::AppHint(
                uri.trim().to_string(),
                scopes.trim().trim_end_matches('.').to_string(),
            ));
        }
    } else if let Some(login) = body.strip_prefix("Logged in as ") {
        out.push(LoginEvent::LoggedIn(
            login.trim().trim_end_matches('.').to_string(),
        ));
    } else if body.starts_with("Stored your credentials in the operating system keyring") {
        out.push(LoginEvent::Stored(true));
    } else if body.starts_with("Stored your credentials in the configuration file")
        || body.contains("Storing credentials as plaintext")
    {
        out.push(LoginEvent::Stored(false));
    } else if let Some(path) = body.strip_prefix("Configuration saved to ") {
        out.push(LoginEvent::Saved(path.trim().to_string()));
    } else if body.starts_with("Configured Git to authenticate with glab") {
        out.push(LoginEvent::GitConfigured);
    } else if let Some(rest) = body.strip_prefix("The environment variable ")
        && rest.contains(" is set and takes precedence")
    {
        out.extend(
            rest.split_whitespace()
                .next()
                .map(|v| LoginEvent::EnvToken(v.to_string())),
        );
    } else if let Some((_, rest)) = body.split_once("One of ")
        && let Some((vars, _)) = rest.split_once(" environment variables is set")
    {
        out.push(LoginEvent::EnvToken(vars.trim().to_string()));
    }
    out
}

/// Splits one output stream of `glab auth login` into lines (escape sequences removed).
struct LoginParser {
    partial: Vec<u8>,
}

impl LoginParser {
    fn new() -> Self {
        Self {
            partial: Vec::new(),
        }
    }

    fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.partial.extend_from_slice(bytes);
        let mut out = Vec::new();
        while let Some(i) = self.partial.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.partial.drain(..=i).collect();
            out.push(strip_ansi(
                String::from_utf8_lossy(&line).trim_end_matches(['\r', '\n']),
            ));
        }
        out
    }

    /// The unterminated rest, once glab exited.
    fn finish(&mut self) -> Option<String> {
        let rest = std::mem::take(&mut self.partial);
        (!rest.is_empty())
            .then(|| strip_ansi(String::from_utf8_lossy(&rest).trim_end_matches(['\r', '\n'])))
    }
}

/// What glab said when it failed: the lines after its last `ERROR` badge (glab ≥ 1.79 prints
/// errors through fang), else its last line; without fang's `Could not sign in!` heading.
fn glab_error(said: &[String]) -> Option<String> {
    let text = match said.iter().rposition(|l| l.trim() == "ERROR") {
        Some(i) => cli::glab_said(&said[i + 1..].join("\n")),
        None => said
            .iter()
            .rev()
            .map(|l| l.trim())
            .find(|l| !l.is_empty() && !l.starts_with("DEPRECATION WARNING"))
            .map(str::to_string)?,
    };
    let text = text
        .strip_prefix("Could not sign in!")
        .map_or(text.as_str(), str::trim_start)
        .trim();
    (!text.is_empty()).then(|| clip(text, 300))
}

/// Why a sign-in failed, from what glab said: the usual causes in plain words, else glab's own.
fn failure_reason(said: &[String], host: &str, env_token: Option<&str>) -> String {
    // glab's words without the authorization address, which carries `client_id=` itself.
    let all = said
        .iter()
        .filter(|l| !l.trim_start().starts_with(BROWSER_FAILED))
        .map(|l| l.to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join("\n");
    if all.contains("client_id") {
        return format!(
            "{host} has no OAuth application glab can sign in with, so the sign-in can't run from the app. Create a personal access token on {host} (scopes api and write_repository), then run `glab auth login --hostname {host} --stdin` in a terminal on the host and paste it (then Ctrl-D). Or have an admin set up an OAuth application for glab and run `glab config set client_id <id> -g --host {host}` first."
        );
    }
    if all.contains("address already in use") {
        return "Port 7171 on this host is taken (another glab sign-in, or another program), and glab's sign-in needs it. Finish or cancel the other sign-in, then try again.".into();
    }
    if all.contains("unknown flag") {
        return "This glab can't sign in from the app: that needs glab 1.90 or later (`glab auth login --web`). Update glab, or run `glab auth login` in a terminal on the host.".into();
    }
    if let Some(var) = env_token
        && (all.contains("401") || all.contains("unauthorized"))
    {
        return format!(
            "{var} in tf-hostd's environment comes before glab's own sign-in, and GitLab doesn't accept it. Remove it from tf-hostd's environment to store a sign-in."
        );
    }
    glab_error(said).unwrap_or_else(|| "glab stopped without saying why".into())
}

/// The done message: who signed in, where glab keeps it, and how git's setup went.
fn done_message(host: &str, s: &SignIn, git: Option<Result<(), String>>) -> String {
    let mut msg = match &s.login {
        Some(l) => format!("Signed in to {host} as {l}."),
        None => format!("Signed in to {host}."),
    };
    match (s.keyring, &s.config_file) {
        (Some(true), _) => msg.push_str(" glab keeps the token in the system keyring."),
        (_, Some(path)) => msg.push_str(&format!(
            " glab keeps the token in its config file ({path})."
        )),
        _ => msg.push_str(" glab keeps the token in its config file."),
    }
    if let Some(var) = &s.env_token {
        msg.push_str(&format!(
            " {var} in tf-hostd's environment still comes before it where it applies."
        ));
    }
    match git {
        Some(Ok(())) => msg.push_str(&format!(" git uses it for HTTPS to {host}.")),
        Some(Err(e)) => msg.push_str(&format!(" Couldn't set git up to use it: {e}")),
        None => {}
    }
    msg
}

/// glab's host names: `gitlab.com`, `gitlab.example.com[:port]`.
fn check_host(h: &str) -> Result<String, ApiError> {
    host_name(h).map_err(|h| {
        ApiError::new(
            "invalid_params",
            format!("hostname: `{h}` is not a GitLab host name"),
        )
    })
}

/// What a sign-in runs with.
struct Run {
    bin: PathBuf,
    host: String,
    /// glab's version (`None`: unknown, taken as the newest).
    version: Option<String>,
    setup_git: bool,
    /// No-op browser openers (`accounts::no_browser_dir`), first on glab's `PATH`.
    shim: Option<PathBuf>,
    /// Extra environment (tests: `GLAB_CONFIG_DIR`, `GIT_CONFIG_GLOBAL`).
    env: Vec<(String, String)>,
    /// The session whose checklist is republished once signed in.
    ctx: Option<Weak<Ctx>>,
}

impl Run {
    fn extra(&self) -> Vec<(&str, &str)> {
        self.env
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect()
    }

    /// glab sets git up itself (`--setup-git-credential-helper`).
    fn git_flag(&self) -> bool {
        self.setup_git && since(self.version.as_deref(), GIT_HELPER_SINCE)
    }

    fn args(&self) -> Vec<&str> {
        let mut args = vec![
            "auth",
            "login",
            "--hostname",
            self.host.as_str(),
            "--web",
            "--git-protocol",
            "https",
        ];
        if since(self.version.as_deref(), FILE_STORAGE_SINCE) {
            args.push("--insecure-storage");
        }
        if self.git_flag() {
            args.push("--setup-git-credential-helper");
        }
        args
    }

    fn command(&self) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(&self.bin);
        cmd.args(self.args())
            .current_dir(home_dir())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in GLAB_ENV {
            cmd.env(k, v);
        }
        cmd.env("GLAB_BROWSER", NO_BROWSER)
            .env("BROWSER", NO_BROWSER);
        if let Some(dir) = &self.shim {
            let path = std::env::var_os("PATH").unwrap_or_default();
            let joined = std::env::join_paths(
                std::iter::once(dir.clone()).chain(std::env::split_paths(&path)),
            )
            .unwrap_or(path);
            cmd.env("PATH", joined);
        }
        for (k, v) in &self.env {
            cmd.env(k, v);
        }
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        cmd
    }
}

/// Serializes starting sign-ins (one running sign-in per GitLab host).
static STARTING: Mutex<()> = Mutex::new(());

/// The host's sign-in that still runs.
fn running(host: &str) -> Option<AuthFlow> {
    authflow::list()
        .into_iter()
        .find(|f| f.kind == KIND && f.subject.as_deref() == Some(host) && !f.state.is_final())
}

/// Starts `glab auth login` for `host` as a flow, or returns the host's sign-in that still runs.
fn start_sign_in(run: Run) -> AuthFlow {
    let _one = STARTING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(f) = running(&run.host) {
        return f;
    }
    let ctl = authflow::start(
        KIND,
        format!("GitLab ({})", run.host),
        Some(run.host.clone()),
        SIGN_IN_TTL,
    );
    ctl.update(|f| f.message = Some("Starting glab…".into()));
    let flow = ctl.snapshot();
    tracing::info!(host = %run.host, flow = ctl.id(), version = ?run.version, "glab sign-in started");
    tokio::spawn(drive(ctl, run));
    flow
}

/// `glab.authStart`.
pub(crate) async fn auth_start(ctx: &Ctx, p: GlabAuthStartParams) -> Result<AuthFlow, ApiError> {
    let host = check_host(p.hostname.as_deref().unwrap_or(DEFAULT_HOST))?;
    let bin = resolve_bin("glab").ok_or_else(cli::no_glab)?;
    if let Some(f) = running(&host) {
        return Ok(f);
    }
    let version = glab_version(&bin, GLAB_ENV).await;
    if let Some(v) = version.as_deref()
        && !since(Some(v), WEB_SINCE)
    {
        return Err(too_old(v));
    }
    Ok(start_sign_in(Run {
        bin,
        host,
        version,
        setup_git: p.setup_git.unwrap_or(true),
        shim: crate::ops::accounts::no_browser_dir(&ctx.paths.run),
        env: Vec::new(),
        ctx: Some(Arc::downgrade(&ctx.arc())),
    }))
}

/// A running sign-in's progress.
struct SignIn {
    host: String,
    redirect: Option<LoopbackRedirect>,
    login: Option<String>,
    /// Where glab stored the token (`true`: the system keyring), when it said.
    keyring: Option<bool>,
    config_file: Option<String>,
    env_token: Option<String>,
    /// What glab printed, last lines (the reason when it fails).
    said: VecDeque<String>,
}

impl SignIn {
    fn new(host: &str) -> Self {
        Self {
            host: host.to_string(),
            redirect: None,
            login: None,
            keyring: None,
            config_file: None,
            env_token: None,
            said: VecDeque::new(),
        }
    }

    fn line(&mut self, ctl: &FlowCtl, line: String) {
        for ev in login_line(&line) {
            self.event(ctl, ev);
        }
        if self.said.len() == 40 {
            self.said.pop_front();
        }
        self.said.push_back(line);
    }

    fn event(&mut self, ctl: &FlowCtl, ev: LoginEvent) {
        match ev {
            LoginEvent::Url(url) if self.login.is_none() => {
                self.redirect = ctl.publish_url(&url, None);
                let message = if self.redirect.is_some() {
                    "Waiting for you to approve it in the browser…"
                } else {
                    "Waiting for you to sign in in the browser…"
                };
                ctl.update(|f| f.message = Some(message.into()));
            }
            LoginEvent::Url(_) => {}
            LoginEvent::AppHint(uri, scopes) => {
                let host = &self.host;
                ctl.update(|f| {
                    f.instructions = Some(format!(
                        "If GitLab shows an error instead of coming back here, the OAuth application glab uses on {host} needs the redirect URI {uri} and the scopes {scopes}."
                    ))
                });
            }
            LoginEvent::LoggedIn(login) => {
                // GitLab approved it and glab stored it: nothing to open or paste anymore.
                ctl.update(|f| {
                    f.url = None;
                    f.callback_port = None;
                    f.redirect_uri = None;
                    f.instructions = None;
                    f.paste = AuthPaste::None;
                    f.message = Some(format!("Signed in as {login}."));
                });
                self.login = Some(login);
            }
            LoginEvent::Stored(keyring) => self.keyring = Some(keyring),
            LoginEvent::Saved(path) => self.config_file = Some(path),
            LoginEvent::GitConfigured => {}
            LoginEvent::EnvToken(var) => self.env_token = Some(var),
        }
    }

    /// A pasted address (or code): delivered to glab's callback server as the browser would.
    async fn input(&self, input: FlowInput) {
        let verdict = match &self.redirect {
            Some(r) => match authflow::check_paste(r, &input.text) {
                Ok(()) => authflow::replay_redirect(r, &input.text).await.map(|_| ()),
                Err(e) => Err(e),
            },
            None => Err(ApiError::new(
                "invalid_params",
                "glab hasn't shown its sign-in page yet; there is nothing to paste",
            )),
        };
        input.reply(verdict);
    }
}

enum Chunk {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
}

fn read_into<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    mut pipe: R,
    tx: mpsc::Sender<Chunk>,
    wrap: fn(Vec<u8>) -> Chunk,
) {
    tokio::spawn(async move {
        let mut buf = vec![0u8; 8192];
        loop {
            match pipe.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(wrap(buf[..n].to_vec())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
}

/// glab's value of `credential.https://<host>.helper` for `bin` (`!<glab> auth git-credential`,
/// its path quoted as glab quotes it).
fn helper_value(bin: &Path) -> String {
    let exe = bin.to_string_lossy();
    let exe = if exe.contains([' ', '$']) {
        format!("'{exe}'")
    } else {
        exe.into_owned()
    };
    format!("!{exe} auth git-credential")
}

async fn git_config(git: &Path, env: &[(&str, &str)], args: &[&str]) -> Result<CmdOut, String> {
    let all: Vec<&str> = ["config", "--global"].iter().chain(args).copied().collect();
    run_cmd(git, &all, None, env, None, LOCAL_TIMEOUT)
        .await
        .map_err(|e| format!("couldn't run git: {e}"))
}

/// What `--setup-git-credential-helper` does (glab ≥ 1.124), for older glab: git hands HTTPS
/// credentials for the host to glab (`credential.https://<host>.helper`: an empty value that drops
/// the helpers before it, then glab's), unless glab already is the host's helper.
async fn setup_git(run: &Run) -> Result<(), String> {
    let git = resolve_bin("git").ok_or("git is not installed")?;
    let env = env_with(GIT_ENV, &run.extra());
    let key = format!("credential.https://{}.helper", run.host);
    let now = git_config(&git, &env, &["--get-all", &key]).await?;
    if now.ok()
        && now
            .stdout_str()
            .lines()
            .last()
            .is_some_and(|v| cli::helper_runs(v, "glab"))
    {
        return Ok(());
    }
    let value = helper_value(&run.bin);
    for args in [
        ["--replace-all", key.as_str(), ""],
        ["--add", key.as_str(), value.as_str()],
    ] {
        let out = git_config(&git, &env, &args).await?;
        if !out.ok() {
            return Err(format!(
                "git config --global {} {key} failed: {}",
                args[0],
                out.message()
            ));
        }
    }
    Ok(())
}

async fn drive(mut ctl: FlowCtl, run: Run) {
    if ctl.is_final() {
        return;
    }
    let mut child = match run.command().spawn() {
        Ok(child) => child,
        Err(e) => {
            ctl.finish(
                AuthFlowState::Failed,
                Some(format!("couldn't start glab: {e}")),
            );
            return;
        }
    };
    let mut tree = TreeGuard(child.id());
    let (tx, mut rx) = mpsc::channel::<Chunk>(64);
    if let Some(out) = child.stdout.take() {
        read_into(out, tx.clone(), Chunk::Stdout);
    }
    if let Some(err) = child.stderr.take() {
        read_into(err, tx.clone(), Chunk::Stderr);
    }
    drop(tx);
    let (mut out, mut err) = (LoginParser::new(), LoginParser::new());
    let mut s = SignIn::new(&run.host);
    let mut open = true;
    let started = Instant::now();
    let status = loop {
        tokio::select! {
            chunk = rx.recv(), if open => match chunk {
                Some(Chunk::Stdout(b)) => out.feed(&b).into_iter().for_each(|l| s.line(&ctl, l)),
                Some(Chunk::Stderr(b)) => err.feed(&b).into_iter().for_each(|l| s.line(&ctl, l)),
                None => open = false,
            },
            input = ctl.next_input() => match input {
                Some(input) => s.input(input).await,
                // Cancelled or expired: the guard kills glab's whole process group.
                None => break None,
            },
            status = child.wait() => break Some(status),
        }
    };
    let Some(status) = status else {
        drop(tree);
        tracing::info!(host = %run.host, "glab sign-in stopped: {:?}", ctl.snapshot().state);
        return;
    };
    // Exited: what it printed last may still be in the pipes.
    tree.0 = None;
    let drain = tokio::time::Instant::now() + DRAIN;
    while open {
        match tokio::time::timeout_at(drain, rx.recv()).await {
            Ok(Some(Chunk::Stdout(b))) => out.feed(&b).into_iter().for_each(|l| s.line(&ctl, l)),
            Ok(Some(Chunk::Stderr(b))) => err.feed(&b).into_iter().for_each(|l| s.line(&ctl, l)),
            _ => open = false,
        }
    }
    for line in out.finish().into_iter().chain(err.finish()) {
        s.line(&ctl, line);
    }
    let said: Vec<String> = s.said.iter().cloned().collect();
    let code = status.ok().and_then(|s| s.code());
    // glab ≥ 1.124 fails the run when git's setup fails, after it stored the sign-in.
    const GIT_FAILED: &str = "failed to configure the Git credential helper: ";
    let git_failed = run
        .git_flag()
        .then(|| glab_error(&said))
        .flatten()
        .and_then(|e| {
            e.split_once(GIT_FAILED)
                .map(|(_, why)| why.trim_end_matches('.').to_string())
        });
    if code != Some(0) && git_failed.is_none() {
        let reason = failure_reason(&said, &run.host, s.env_token.as_deref());
        ctl.finish(AuthFlowState::Failed, Some(reason));
        tracing::info!(host = %run.host, code, secs = started.elapsed().as_secs(), "glab sign-in failed");
        return;
    }
    ctl.update(|f| {
        f.url = None;
        f.callback_port = None;
        f.redirect_uri = None;
        f.instructions = None;
        f.paste = AuthPaste::None;
        f.message = Some(if run.setup_git && !run.git_flag() {
            "Setting up git to use it…".into()
        } else {
            "Checking the sign-in…".into()
        });
    });
    // A cancel that came after glab stored the sign-in leaves git alone.
    let git = match (run.setup_git && !ctl.is_final(), git_failed) {
        (false, _) => None,
        (true, Some(why)) => Some(Err(why)),
        (true, None) if run.git_flag() => Some(Ok(())),
        (true, None) => Some(setup_git(&run).await),
    };
    // Before `done`: the app reads the checklist again right then.
    let extra = run.extra();
    let fresh = refresh_now(&run.bin, &extra).await;
    if s.login.is_none() {
        s.login = fresh.login_on(&run.host);
    }
    let message = done_message(&run.host, &s, git);
    let login = s.login.clone();
    ctl.update(|f| f.account = login);
    ctl.finish(AuthFlowState::Done, Some(message));
    tracing::info!(host = %run.host, secs = started.elapsed().as_secs(), "glab sign-in done");
    if let Some(ctx) = run.ctx.as_ref().and_then(Weak::upgrade) {
        crate::ops::host::publish(&ctx).await;
    }
}

// ───────────────────────────── Host setup ─────────────────────────────

/// glab's part of the setup checklist.
pub(crate) struct SetupPart {
    pub issue: Option<SetupIssue>,
    pub glab_signed_in: Option<bool>,
}

/// glab's token comes from tf-hostd's environment: signing in can't change what glab uses.
fn env_token() -> bool {
    ENV_TOKENS
        .iter()
        .any(|k| std::env::var_os(k).is_some_and(|v| !v.is_empty()))
}

fn sign_in_issue(entries: &[Entry], version: Option<&str>, on_gitlab: bool) -> SetupIssue {
    let state = match entries.iter().find(|e| {
        e.standing == Standing::Failed && e.account.error.as_deref() != Some(NOT_SIGNED_IN)
    }) {
        Some(e) => {
            let who = if e.account.login.is_empty() {
                String::new()
            } else {
                format!(" as {}", e.account.login)
            };
            format!(
                "Its sign-in{who} on {} no longer works ({}).",
                e.account.host,
                e.account
                    .error
                    .as_deref()
                    .unwrap_or("its token doesn't work")
            )
        }
        None => "It is not signed in on this host.".into(),
    };
    let how = match version {
        Some(v) if !since(Some(v), WEB_SINCE) => {
            format!("This glab ({v}) is too old to sign in from the app (that needs glab 1.90 or later): update it, or run `glab auth login` on the host.")
        }
        _ => "Sign in from Host setup in the app through your browser (or run `glab auth login` on the host).".into(),
    };
    SetupIssue {
        id: ISSUE_SIGN_IN.into(),
        severity: Severity::Info,
        title: "Sign in to GitLab".into(),
        detail: format!(
            "Merge request status, pipelines and merges on the board come from the GitLab CLI for repositories on GitLab. {state} {how}"
        ),
        fixable: false,
        recommended: on_gitlab,
    }
}

/// The checklist part from glab's hosts (`Err`: glab couldn't tell): the sign-in item when no
/// host works, unless a token in tf-hostd's environment decides; recommended when a repository on
/// the board is on GitLab.
fn setup_from(
    entries: Result<&[Entry], ()>,
    version: Option<&str>,
    env_token: bool,
    on_gitlab: bool,
) -> SetupPart {
    let Ok(entries) = entries else {
        return SetupPart {
            issue: None,
            glab_signed_in: None,
        };
    };
    let signed_in = entries.iter().any(|e| e.standing != Standing::Failed);
    let issue = (!signed_in && !env_token).then(|| sign_in_issue(entries, version, on_gitlab));
    SetupPart {
        issue,
        glab_signed_in: Some(signed_in),
    }
}

/// Host setup's glab item (`ops::host::setup_status`); `on_gitlab`: a repository on the board is
/// on GitLab. Nothing without glab (`install-glab` is the install's item).
pub(crate) async fn setup(ctx: &Ctx, on_gitlab: bool) -> SetupPart {
    let Some(bin) = resolve_bin("glab") else {
        return SetupPart {
            issue: None,
            glab_signed_in: None,
        };
    };
    match probe(&bin, Some(SETUP_WAIT), Some(ctx)).await {
        Some(p) => setup_from(
            p.entries.as_ref().map(Vec::as_slice).map_err(|_| ()),
            p.version.as_deref(),
            env_token(),
            on_gitlab,
        ),
        None => SetupPart {
            issue: None,
            glab_signed_in: None,
        },
    }
}

#[cfg(test)]
mod tests;
