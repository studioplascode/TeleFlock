//! Suggest work (architecture §3.49; wire types `tf_proto::suggest`): `suggest.work` scans a
//! repository on request, bounded and read-only, and answers a few concrete tasks with their
//! evidence, best first.
//!
//! Sources: TODO, FIXME and HACK clusters in the files new tasks start from ([`todos`]); on GitHub
//! ([`github`]) or GitLab ([`gitlab`]) the issues labelled for agents or quiet for a month, the
//! signed-in account's open pull or merge requests with failing checks or conflicts, and the
//! default branch's failing checks. Each part is read once per [`TTL`] (`refresh` reads again);
//! nothing is read without a request and nothing is kept on disk. A big repository's comments are
//! read in a sample spread over its folders, the forge's later reads get only the time its first
//! left ([`time_left`]), and what was read only in part is named in `skipped` (`partial`).
//! Suggestions Dispatch sent that are under way (`skip`) are left out before ranking. Ranking
//! ([`rank`]) goes by evidence, never pads (an answer may hold none) and keeps a mix: at most
//! [`SUGGESTIONS_MAX`], [`PER_KIND`] of a kind. Each suggestion's task is drafted by [`prompt`],
//! everything from the repository or the forge quoted inside it as data. A quiet issue is
//! suggested only when one of the repository's team (who may push to it: [`ForgeRole::team`])
//! opened it or put a label on it that takes it on, not one that only sorts it ([`triage`]):
//! anyone may open an issue and leave it, and a triage bot or a reporter may label it.
//!
//! `suggest.peek` ([`peek`]) reads a file a suggestion quotes from the working tree, for a peek
//! in place: a tracked file only, and only where it resolves inside the checkout, checked again on
//! the file as it was opened ([`open_inside`]).

mod github;
mod gitlab;
mod prompt;
#[cfg(test)]
mod tests;
mod todos;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;
use tf_proto::{
    ApiError, Forge, ForgeRepoRef, ForgeRole, FsReadResult, HostMethod, Millis, SUGGEST_BUSY_MAX, SUGGEST_SKIP_MAX, SUGGESTIONS_MAX,
    SuggestLooked, SuggestPeekParams, SuggestSkip, SuggestWorkParams, Suggestion, SuggestionKind, SuggestionQuote, SuggestionSource,
    SuggestionSourceKind, WorkSuggestions,
};

use crate::forge::{self, Repo};
use crate::ops::git::{default_branch, git};
use crate::ops::pulls::github::is_rate_limited;
use crate::ops::to_value;
use crate::util::now_ms;

use prompt::At;
use todos::{Cluster, clip};

/// A part's scan answers again for this long.
const TTL: Duration = Duration::from_secs(120);
/// Scans kept per part.
const CACHE_MAX: usize = 64;
/// The forge part's time (the app's request times out at 30 s): each read is given what is left of
/// it ([`time_left`]), so a slow later read never costs what an earlier one read.
const FORGE_BUDGET: Duration = Duration::from_secs(22);
/// A forge read starts only with this much of [`FORGE_BUDGET`] left.
const MIN_CALL: Duration = Duration::from_secs(2);
const QUICK: Duration = Duration::from_secs(10);
/// An issue untouched this long is quiet.
const QUIET_DAYS: i64 = 30;
/// An issue's last comment, as quoted in the panel.
const QUOTE_MAX: usize = 160;
/// Most suggestions of one kind.
const PER_KIND: [(SuggestionKind, usize); 4] = [(SuggestionKind::Todo, 3), (SuggestionKind::Issue, 4), (SuggestionKind::Pull, 3), (SuggestionKind::Ci, 1)];
/// Sources one suggestion lists.
const SOURCES_MAX: usize = 10;
const CHECKS_SHOWN: usize = 6;
/// What a peek reads of a file by default, and at most.
const PEEK_DEFAULT: u64 = 256 * 1024;
const PEEK_MAX: u64 = 1024 * 1024;
/// A `busy` branch longer than this is left out of the request (no branch a forge names is).
const BUSY_BRANCH_MAX: usize = 255;
/// A `skip` id longer than any suggestion's (`todo:` and a folder's path) is left out of the request.
const SKIP_ID_MAX: usize = "todo:".len() + todos::PATH_MAX_BYTES + 1;

const DAY: Millis = 86_400_000;

pub async fn handle(req: HostMethod) -> Result<Value, ApiError> {
    match req {
        HostMethod::SuggestWork(p) => to_value(work(&p).await?),
        HostMethod::SuggestPeek(p) => to_value(peek(&p).await?),
        other => Err(ApiError::new("unknown_method", format!("unknown method `{}`", other.name()))),
    }
}

// ───────────────────────────── what the forge said ─────────────────────────────

#[derive(Debug, Clone, PartialEq)]
struct Issue {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub created: Option<Millis>,
    pub updated: Option<Millis>,
    pub assignees: Vec<String>,
    pub labels: Vec<String>,
    pub comments: u32,
    pub last: Option<SuggestionQuote>,
    /// A pull or merge request that closes it is open.
    pub linked: bool,
    /// Who opened it (GitLab: also their user id, to look their role up), and their role.
    pub author: Option<String>,
    pub author_id: Option<u64>,
    pub author_role: Option<ForgeRole>,
    /// GitHub: who put a label it still has on it (people other than its author, no bot, no
    /// [`triage`] label), lowercase logins: whether one of them may push decides
    /// [`Issue::labelled_by_team`].
    pub labellers: Vec<String>,
    /// One of the repository's team (not a bot, not its author) put a label it still has on it,
    /// one that takes it on ([`triage`] labels aside).
    pub labelled_by_team: bool,
}

/// Why an issue may be suggested.
#[derive(Debug, Clone, PartialEq)]
enum IssueReason {
    /// A label for agents (its name).
    Agents(String),
    /// `good first issue`, `help wanted`.
    Welcome(String),
    /// Untouched for [`QUIET_DAYS`].
    Quiet,
}

#[derive(Debug, Clone, PartialEq)]
struct Check {
    pub name: String,
    /// Its workflow (GitLab: its stage).
    pub workflow: Option<String>,
    /// Its log.
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct Pull {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub draft: bool,
    pub updated: Option<Millis>,
    pub head: String,
    pub base: String,
    pub cross_repo: bool,
    pub conflicts: bool,
    /// Its head's checks failed.
    pub failing_state: bool,
    pub failing: Vec<Check>,
    pub checks_total: u32,
    /// Its head, abbreviated.
    pub short: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct Ci {
    pub branch: String,
    pub sha: String,
    pub short: String,
    pub headline: String,
    pub url: Option<String>,
    pub at: Option<Millis>,
    pub failing: Vec<Check>,
    pub total: u32,
}

/// One read of the forge.
#[derive(Debug, Clone, Default, PartialEq)]
struct ForgeScan {
    /// The signed-in account.
    pub me: Option<String>,
    pub default_branch: Option<String>,
    /// Issues by the label that brought them.
    pub agents: Vec<(String, Issue)>,
    pub welcome: Vec<(String, Issue)>,
    pub quiet: Vec<Issue>,
    pub pulls: Vec<Pull>,
    /// The default branch's failing checks.
    pub ci: Option<Ci>,
    pub ci_read: bool,
    /// What the forge's answer left out, in words (a part it refused, one not read in time).
    pub partial: Option<String>,
}

impl ForgeScan {
    /// Open issues looked at, each once (one may come under two labels).
    fn issues_read(&self) -> u32 {
        let all = self.agents.iter().map(|(_, i)| i).chain(self.welcome.iter().map(|(_, i)| i)).chain(&self.quiet);
        all.map(|i| i.number).collect::<HashSet<_>>().len() as u32
    }
}

/// What is left of the forge's time for one read, at most `cap`; `None` when less than
/// [`MIN_CALL`] is left (the read is not started).
fn time_left(deadline: tokio::time::Instant, cap: Duration) -> Option<Duration> {
    let left = deadline.saturating_duration_since(tokio::time::Instant::now());
    (left >= MIN_CALL).then(|| left.min(cap))
}

/// A label that says its issues are for agents: `agent-ok`, `agents: ready`, `good for agents`,
/// `ai-friendly`, `ready-for-agent`, … (not a topic such as `agent` or `ai`).
fn agentish(name: &str) -> bool {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:(?:good|ready|ok)-for-(?:an-)?(?:agents?|ai|llms?|copilot|codex)|(?:agents?|ai|llms?|copilot|codex)-(?:ok|ready|friendly|able|welcome|candidate|safe))$")
            .expect("agent label pattern")
    });
    let mut n = name.trim().to_lowercase().replace(['_', ' ', ':', '/', '.'], "-");
    while n.contains("--") {
        n = n.replace("--", "-");
    }
    RE.is_match(n.trim_matches('-'))
}

/// `label` says one of `words` (`blocked`, `needs info`): as whole words, case and `-`, `_`, `:`,
/// `/` aside (`status: blocked`, `Needs-Info`).
fn label_says(label: &str, words: &[&str]) -> bool {
    let l = label.to_lowercase().replace(['-', '_', ':', '/'], " ");
    let l = l.split_whitespace().collect::<Vec<_>>().join(" ");
    words.iter().any(|w| l == *w || l.starts_with(&format!("{w} ")) || l.ends_with(&format!(" {w}")) || l.contains(&format!(" {w} ")))
}

/// A label that says not to start now: blocked, won't fix, a question, waiting, a tracking issue.
fn holds_back(label: &str) -> bool {
    label_says(
        label,
        &["blocked", "wontfix", "won't fix", "wont fix", "duplicate", "invalid", "question", "discussion", "needs info", "needs design", "on hold", "waiting", "epic", "tracking", "meta"],
    )
}

/// A label that sorts an issue rather than takes it on: triage and its verdicts (`needs-triage`,
/// `unconfirmed`, `needs repro`, `cannot reproduce`, `spam`, `stale`, `not planned`, `wontfix`,
/// `duplicate`, `invalid`, `question`). Whoever put it on (a triage bot driven by anyone's command,
/// a token's user), it says nothing of the team wanting the work done.
fn triage(label: &str) -> bool {
    label_says(
        label,
        &[
            "needs triage",
            "triage",
            "unconfirmed",
            "needs repro",
            "needs reproduction",
            "cannot reproduce",
            "can't reproduce",
            "cant reproduce",
            "spam",
            "stale",
            "not planned",
            "wontfix",
            "won't fix",
            "wont fix",
            "duplicate",
            "invalid",
            "question",
        ],
    )
}

// ───────────────────────────── the request ─────────────────────────────

/// Branches agents work on now, and the issues those are named after (`issue-142-…`).
#[derive(Debug, Default)]
struct Busy {
    branches: HashSet<String>,
    issues: HashSet<u32>,
}

impl Busy {
    fn of<'a>(list: impl IntoIterator<Item = &'a String>) -> Self {
        static ISSUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^issue-(\d{1,9})(?:-|$)").expect("issue branch pattern"));
        let mut b = Busy::default();
        for name in list {
            if let Some(n) = ISSUE.captures(name).and_then(|c| c[1].parse().ok()) {
                b.issues.insert(n);
            }
            b.branches.insert(name.clone());
        }
        b
    }
}

/// What was read: the commit's sha for `git grep` (`None`: the working tree), the words for it, the
/// commit to link files at, the revision whose history dates files.
#[derive(Debug, Clone)]
struct Read {
    pub rev: Option<String>,
    pub at: At,
    pub link: Option<String>,
    pub log_rev: String,
}

fn validate(p: &SuggestWorkParams) -> Result<(), ApiError> {
    let dir = Path::new(&p.cwd);
    if !dir.is_absolute() {
        return Err(ApiError::new("invalid_params", "cwd: an absolute folder of the checkout"));
    }
    if !dir.is_dir() {
        return Err(ApiError::new("not_found", format!("{} is not a folder on this host", p.cwd)));
    }
    if let Some(base) = &p.base {
        let ok = !base.is_empty()
            && base.len() <= 200
            && !base.starts_with('-')
            && base.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-' | '+' | '@' | '{' | '}' | '^' | '~'));
        if !ok {
            return Err(ApiError::new("invalid_params", "base: a branch or commit name"));
        }
    }
    // An entry too long to name anything is left out ([`busy_of`], [`skip_ids`]), never the call.
    if p.busy.as_ref().is_some_and(|b| b.len() > SUGGEST_BUSY_MAX) {
        return Err(ApiError::new("invalid_params", format!("busy: at most {SUGGEST_BUSY_MAX} branch names")));
    }
    if p.skip.as_ref().is_some_and(|s| s.len() > SUGGEST_SKIP_MAX) {
        return Err(ApiError::new("invalid_params", format!("skip: at most {SUGGEST_SKIP_MAX} suggestions")));
    }
    Ok(())
}

/// The request's `busy` branches, each one a forge may name ([`BUSY_BRANCH_MAX`]): a longer one
/// names none and is left out.
fn busy_of(p: &SuggestWorkParams) -> Busy {
    Busy::of(p.busy.iter().flatten().filter(|b| b.len() <= BUSY_BRANCH_MAX))
}

/// The request's `skip` ids, each one a suggestion may have ([`SKIP_ID_MAX`]): a longer one is no
/// suggestion's and is left out.
fn skip_ids(p: &SuggestWorkParams) -> HashSet<&str> {
    p.skip.iter().flatten().map(String::as_str).filter(|s| s.len() <= SKIP_ID_MAX).collect()
}

/// The checkout's root.
async fn root_of(cwd: &str) -> Result<PathBuf, ApiError> {
    let out = git(Path::new(cwd), &["rev-parse", "--show-toplevel"], QUICK).await?;
    if !out.ok() || out.line().is_empty() {
        return Err(ApiError::new("git_error", format!("{cwd} is not a git repository")));
    }
    Ok(PathBuf::from(out.line()))
}

async fn rev_parse(root: &Path, args: &[&str]) -> Option<String> {
    let out = git(root, args, QUICK).await.ok()?;
    let line = out.line();
    (out.ok() && !line.is_empty()).then_some(line)
}

/// What a scan reads: the base's commit, or the working tree in place.
async fn read_of(root: &Path, base: Option<&str>, in_place: bool) -> Result<Read, ApiError> {
    if in_place {
        let head = rev_parse(root, &["rev-parse", "--verify", "--quiet", "HEAD"]).await;
        // Files link to the commit only when the forge has it.
        let pushed = match &head {
            Some(_) => git(root, &["merge-base", "--is-ancestor", "HEAD", "@{upstream}"], QUICK).await.is_ok_and(|o| o.ok()),
            None => false,
        };
        let short = head.as_ref().map(|h| h.chars().take(7).collect());
        return Ok(Read { rev: None, at: At { base: None, short }, link: head.filter(|_| pushed), log_rev: "HEAD".into() });
    }
    let base = match base {
        Some(b) => b.to_string(),
        None => default_branch(root).await.map(|d| d.base).unwrap_or_else(|| "HEAD".into()),
    };
    let spec = format!("{base}^{{commit}}");
    let sha = rev_parse(root, &["rev-parse", "--verify", "--quiet", &spec])
        .await
        .ok_or_else(|| ApiError::new("git_error", format!("{base} names no commit in this repository")))?;
    let full = rev_parse(root, &["rev-parse", "--symbolic-full-name", &base]).await.unwrap_or_default();
    let link = full.starts_with("refs/remotes/").then(|| sha.clone());
    Ok(Read { at: At { base: Some(base), short: Some(sha.chars().take(7).collect()) }, link, log_rev: sha.clone(), rev: Some(sha) })
}

// ───────────────────────────── the cache ─────────────────────────────

/// The comments' clusters of one commit (or working tree), dated.
#[derive(Debug)]
struct Files {
    clusters: Vec<Cluster>,
    found: u32,
    skip: Option<SuggestSkip>,
}

#[derive(Debug)]
struct Forged {
    scan: Result<ForgeScan, SuggestSkip>,
}

struct Slot<T> {
    at: Instant,
    ms: Millis,
    value: Arc<T>,
}

struct Cache<T> {
    slots: Mutex<HashMap<String, Slot<T>>>,
}

impl<T> Cache<T> {
    fn new() -> Self {
        Self { slots: Mutex::new(HashMap::new()) }
    }

    fn get(&self, key: &str) -> Option<(Arc<T>, Millis)> {
        let slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
        slots.get(key).filter(|s| s.at.elapsed() < TTL).map(|s| (s.value.clone(), s.ms))
    }

    fn put(&self, key: String, value: Arc<T>, ms: Millis) {
        let mut slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
        if slots.len() >= CACHE_MAX
            && let Some(oldest) = slots.iter().min_by_key(|(_, s)| s.at).map(|(k, _)| k.clone())
        {
            slots.remove(&oldest);
        }
        slots.insert(key, Slot { at: Instant::now(), ms, value });
    }
}

static FILES: LazyLock<Cache<Files>> = LazyLock::new(Cache::new);
static FORGE: LazyLock<Cache<Forged>> = LazyLock::new(Cache::new);

// ───────────────────────────── the scan ─────────────────────────────

async fn work(p: &SuggestWorkParams) -> Result<WorkSuggestions, ApiError> {
    validate(p)?;
    let root = root_of(&p.cwd).await?;
    let in_place = p.in_place == Some(true);
    let read = read_of(&root, p.base.as_deref(), in_place).await?;
    let refresh = p.refresh == Some(true);
    let repo = forge::detect(&root).await.ok().flatten();
    let files_key = format!("{}\u{0}{}", root.display(), read.rev.as_deref().unwrap_or("@worktree"));
    let forge_key = repo.as_ref().map(|r| format!("{}/{}", r.host, r.path.to_lowercase()));

    let files = async {
        if !refresh && let Some(hit) = FILES.get(&files_key) {
            return hit;
        }
        let ms = now_ms();
        let value = Arc::new(scan_files(&root, &read).await);
        FILES.put(files_key.clone(), value.clone(), ms);
        (value, ms)
    };
    let forged = async {
        let (Some(repo), Some(key)) = (&repo, &forge_key) else {
            return None;
        };
        if !refresh && let Some(hit) = FORGE.get(key) {
            return Some(hit);
        }
        let ms = now_ms();
        let value = Arc::new(Forged { scan: scan_forge(&root, repo).await });
        FORGE.put(key.clone(), value.clone(), ms);
        Some((value, ms))
    };
    let ((files, files_ms), forged) = tokio::join!(files, forged);

    let now = now_ms();
    let busy = busy_of(p);
    let skip = skip_ids(p);
    let mut cands = todo_candidates(&files.clusters, &read, repo.as_ref(), now);
    let mut skipped: Vec<SuggestSkip> = files.skip.iter().cloned().collect();
    let mut looked = SuggestLooked { todos: files.found, issues: 0, pulls: 0, ci: false };
    let mut at = files_ms;
    match (&repo, &forged) {
        (Some(repo), Some((f, ms))) => {
            at = at.min(*ms);
            match &f.scan {
                Ok(scan) => {
                    looked.issues = scan.issues_read();
                    looked.pulls = scan.pulls.len() as u32;
                    looked.ci = scan.ci_read;
                    cands.extend(forge_candidates(scan, repo, &busy, now));
                    if let Some(what) = &scan.partial {
                        skipped.push(SuggestSkip {
                            what: "forge".into(),
                            code: "partial".into(),
                            message: clip(&todos::one_line(&format!("Part of {}'s answer is missing: {what}", forge_name(repo.forge))), 300),
                            hint: None,
                        });
                    }
                }
                Err(skip) => skipped.push(skip.clone()),
            }
        }
        _ => skipped.push(SuggestSkip {
            what: "forge".into(),
            code: "no_remote".into(),
            message: "The repository has no remote on GitHub or GitLab".into(),
            hint: Some("Issues and pull requests are read from the forge the checkout's remote (origin) names.".into()),
        }),
    }
    // Suggestions under way make room for the next best.
    cands.retain(|c| !skip.contains(c.s.id.as_str()));
    Ok(WorkSuggestions {
        repo: repo.as_ref().map(|r| ForgeRepoRef { forge: r.forge, name: r.display(), url: r.web_url() }),
        root: root.display().to_string(),
        base: read.at.base.clone(),
        commit: read.rev.clone(),
        suggestions: rank(cands),
        skipped,
        looked,
        at,
    })
}

async fn scan_files(root: &Path, read: &Read) -> Files {
    let found = match todos::scan(root, read.rev.as_deref()).await {
        Ok(f) => f,
        Err(e) => {
            return Files {
                clusters: Vec::new(),
                found: 0,
                skip: Some(SuggestSkip { what: "files".into(), code: e.code, message: format!("TODO comments weren't read: {}", e.message), hint: e.hint }),
            };
        }
    };
    let mut clusters = todos::clusters(&found.markers);
    // Dates only for the clusters that can make it.
    clusters.truncate(PER_KIND[0].1 * 3);
    let dates = futures::future::join_all(clusters.iter().map(|c| todos::last_change(root, &read.log_rev, &c.files))).await;
    for (c, d) in clusters.iter_mut().zip(dates) {
        c.changed = d;
    }
    Files { clusters, found: found.markers.len() as u32, skip: partial_read(&found) }
}

/// A read of the comments that stopped short, in words: a sample (spread over the folders when
/// every file was counted first), or git stopped before it had printed them all.
fn partial_read(found: &todos::Found) -> Option<SuggestSkip> {
    let message = match (found.sampled, found.counted, found.cut) {
        (true, true, _) => format!(
            "Read a sample of the TODO comments, spread over the folders: {} lines hold TODO, FIXME or HACK, more than one read takes",
            thousands(found.lines)
        ),
        (true, false, _) => "Read a sample of the TODO comments: there are too many files to count them all in time, so it leans to the folders that come first by name".to_string(),
        (false, _, true) => "Read part of the TODO comments: git was stopped before it had printed them all".to_string(),
        (false, _, false) => return None,
    };
    Some(SuggestSkip { what: "files".into(), code: "partial".into(), message, hint: None })
}

/// `14,213`.
fn thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// The date before which an open issue counts as quiet.
fn quiet_before(now: Millis) -> String {
    jiff::Timestamp::from_millisecond(now - QUIET_DAYS * DAY).map(|t| t.strftime("%Y-%m-%d").to_string()).unwrap_or_else(|_| "2000-01-01".into())
}

/// The forge's part within [`FORGE_BUDGET`]: its first read is the answer, the later ones (each
/// given the time left) only add to it.
async fn scan_forge(root: &Path, repo: &Repo) -> Result<ForgeScan, SuggestSkip> {
    let before = quiet_before(now_ms());
    let deadline = tokio::time::Instant::now() + FORGE_BUDGET;
    let read = match repo.forge {
        Forge::Github => github::read(root, repo, &before, deadline).await,
        Forge::Gitlab => gitlab::read(root, repo, &before, deadline).await,
    };
    read.map_err(|e| skip_of(e, repo))
}

fn forge_name(forge: Forge) -> &'static str {
    match forge {
        Forge::Github => "GitHub",
        Forge::Gitlab => "GitLab",
    }
}

/// A forge read's failure in the typed words of the references (§3.45).
fn skip_of(e: ApiError, repo: &Repo) -> SuggestSkip {
    let words = format!("{} {}", e.message, e.hint.as_deref().unwrap_or_default()).to_lowercase();
    let (code, message, hint) = if is_rate_limited(&words) {
        ("rate_limited".to_string(), format!("{} limits how often TeleFlock may ask it", forge_name(repo.forge)), Some("Try again in a few minutes.".to_string()))
    } else if e.code == "timeout" {
        ("timeout".to_string(), format!("{} took too long to answer", forge_name(repo.forge)), Some("Try again in a moment.".to_string()))
    } else {
        match repo.forge {
            Forge::Github if words.contains("not installed") || words.contains("failed to run gh") => (
                "cli_missing".into(),
                "gh (the GitHub CLI) is not installed on this host".into(),
                Some("Install it from Host setup in the app, then sign in to GitHub there.".into()),
            ),
            Forge::Github
                if ["gh auth login", "not logged into", "authentication required", "requires authentication", "http 401", "bad credentials"]
                    .iter()
                    .any(|w| words.contains(w)) =>
            {
                (
                    "not_signed_in".into(),
                    format!("gh has no working sign-in for {}", repo.host),
                    Some("Sign in to GitHub from Host setup in the app (or run `gh auth login` on the host).".into()),
                )
            }
            Forge::Gitlab => match crate::forge::cli::glab_down(&e) {
                Some(crate::forge::cli::GlabDown::Missing) => ("cli_missing".into(), e.message.clone(), e.hint.clone()),
                Some(crate::forge::cli::GlabDown::SignedOut) => ("not_signed_in".into(), e.message.clone(), e.hint.clone()),
                None => (e.code.clone(), e.message.clone(), e.hint.clone()),
            },
            _ => (e.code.clone(), e.message.clone(), e.hint.clone()),
        }
    };
    SuggestSkip { what: "forge".into(), code, message: clip(&todos::one_line(&message), 300), hint }
}

// ───────────────────────────── candidates ─────────────────────────────

#[derive(Debug, Clone)]
struct Candidate {
    pub score: f32,
    pub s: Suggestion,
}

/// A path's URL segments, each percent-encoded.
fn url_path(path: &str) -> String {
    path.split('/').map(crate::forge::gitlab::encode).collect::<Vec<_>>().join("/")
}

/// A file's line on the forge, at the commit read.
fn blob_url(repo: Option<&Repo>, sha: Option<&str>, path: &str, line: u32) -> Option<String> {
    let (repo, sha) = (repo?, sha?);
    let page = match repo.forge {
        Forge::Github => "blob",
        Forge::Gitlab => "-/blob",
    };
    Some(format!("{}/{page}/{sha}/{}#L{line}", repo.web_url(), url_path(path)))
}

fn todo_candidates(clusters: &[Cluster], read: &Read, repo: Option<&Repo>, now: Millis) -> Vec<Candidate> {
    let now_s = now / 1000;
    clusters
        .iter()
        .map(|c| {
            let lone = c.total == 1;
            let mut score = if lone { (1.5 + c.weight).min(4.5) } else { (2.5 + 1.6 * (1.0 + c.weight).ln()).min(7.5) };
            if c.changed.is_some_and(|t| now_s - t > 180 * 86_400) {
                score += 0.3;
            }
            let mut shown = c.markers.clone();
            shown.sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));
            let sources = shown
                .iter()
                .map(|m| SuggestionSource {
                    kind: SuggestionSourceKind::File,
                    label: format!("{}:{}", m.path.rsplit('/').next().unwrap_or(&m.path), m.line),
                    path: Some(m.path.clone()),
                    line: Some(m.line),
                    number: None,
                    url: blob_url(repo, read.link.as_deref(), &m.path, m.line),
                    // The comment as the task quotes it, for the panel to show before a send.
                    note: Some(format!(
                        "{}{}{}",
                        m.tag.word(),
                        m.owner.as_deref().map(|o| format!("({o})")).unwrap_or_default(),
                        if m.text.is_empty() { String::new() } else { format!(": {}", m.text) }
                    )),
                })
                .collect();
            Candidate {
                score,
                s: Suggestion {
                    id: format!("todo:{}", c.area),
                    kind: SuggestionKind::Todo,
                    title: prompt::todo_title(c),
                    why: prompt::todo_why(c, now_s),
                    prompt: prompt::todo_prompt(c, &read.at),
                    sources,
                    quote: None,
                    issue: None,
                    author: None,
                    author_role: None,
                    branch: None,
                },
            }
        })
        .collect()
}

fn issue_source(i: &Issue) -> SuggestionSource {
    SuggestionSource {
        kind: SuggestionSourceKind::Issue,
        label: format!("#{}", i.number),
        path: None,
        line: None,
        number: Some(i.number),
        url: Some(i.url.clone()),
        note: Some(clip(&i.title, 160)),
    }
}

fn check_sources(checks: &[Check]) -> impl Iterator<Item = SuggestionSource> + '_ {
    checks.iter().take(CHECKS_SHOWN).map(|c| SuggestionSource {
        kind: SuggestionSourceKind::Check,
        label: clip(&c.name, 48),
        path: None,
        line: None,
        number: None,
        url: c.url.clone(),
        note: c.workflow.clone(),
    })
}

fn forge_candidates(scan: &ForgeScan, repo: &Repo, busy: &Busy, now: Millis) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    let me = scan.me.as_deref();
    // Issues: the strongest reason each.
    let mut seen: HashSet<u32> = HashSet::new();
    let reasons = scan
        .agents
        .iter()
        .map(|(l, i)| (IssueReason::Agents(l.clone()), i))
        .chain(scan.welcome.iter().map(|(l, i)| (IssueReason::Welcome(l.clone()), i)))
        .chain(scan.quiet.iter().map(|i| (IssueReason::Quiet, i)));
    for (reason, i) in reasons {
        if !seen.insert(i.number) {
            continue;
        }
        let someone_else = !i.assignees.is_empty() && me.is_none_or(|m| !i.assignees.iter().any(|a| a.eq_ignore_ascii_case(m)));
        if i.linked || someone_else || busy.issues.contains(&i.number) || i.labels.iter().any(|l| holds_back(l)) {
            continue;
        }
        // Anyone may open an issue and leave it: a quiet one is work only when the team opened or labelled it.
        if matches!(reason, IssueReason::Quiet) && !(i.author_role.is_some_and(ForgeRole::team) || i.labelled_by_team) {
            continue;
        }
        let mine = me.is_some_and(|m| i.assignees.iter().any(|a| a.eq_ignore_ascii_case(m)));
        let age = i.created.map_or(0, |c| now - c);
        let fresh = i.updated.is_some_and(|u| now - u < 14 * DAY);
        let mut score = match &reason {
            IssueReason::Agents(_) => 8.0,
            IssueReason::Welcome(l) if l.eq_ignore_ascii_case("good first issue") => 6.5,
            IssueReason::Welcome(_) => 6.0,
            IssueReason::Quiet => {
                let mut s = 4.0;
                if i.labels.iter().any(|l| l.eq_ignore_ascii_case("bug")) {
                    s += 0.5;
                }
                if i.comments >= 3 {
                    s += 0.5;
                }
                s
            }
        };
        if !matches!(reason, IssueReason::Quiet) && fresh {
            score += 0.3;
        }
        if mine {
            score += 0.3;
        }
        if age > 365 * DAY {
            score -= if matches!(reason, IssueReason::Quiet) { 1.0 } else { 0.5 };
        }
        out.push(Candidate {
            score,
            s: Suggestion {
                id: format!("issue:{}", i.number),
                kind: SuggestionKind::Issue,
                title: clip(&i.title, 120),
                why: prompt::issue_why(i, &reason, now),
                prompt: prompt::issue_prompt(i, &reason, now),
                sources: vec![issue_source(i)],
                quote: i.last.clone(),
                issue: Some(i.number),
                author: i.author.clone(),
                author_role: i.author_role,
                branch: None,
            },
        });
    }
    // The account's pull or merge requests that need work.
    let sign = if repo.forge == Forge::Gitlab { "!" } else { "#" };
    for p in &scan.pulls {
        if !(p.failing_state || p.conflicts) || busy.branches.contains(&p.head) {
            continue;
        }
        let mut score = if p.failing_state { 9.0 } else { 7.0 };
        if p.failing_state && p.conflicts {
            score += 0.2;
        }
        if p.updated.is_some_and(|u| now - u < 3 * DAY) {
            score += 0.3;
        }
        if p.draft {
            score -= 1.0;
        }
        let mut sources = vec![SuggestionSource {
            kind: SuggestionSourceKind::Pull,
            label: format!("{sign}{}", p.number),
            path: None,
            line: None,
            number: Some(p.number),
            url: Some(p.url.clone()),
            note: Some(clip(&p.title, 160)),
        }];
        sources.extend(check_sources(&p.failing));
        sources.truncate(SOURCES_MAX);
        out.push(Candidate {
            score,
            s: Suggestion {
                id: format!("pull:{}", p.number),
                kind: SuggestionKind::Pull,
                title: prompt::pull_title(p),
                why: prompt::pull_why(p, scan.default_branch.as_deref(), now),
                prompt: prompt::pull_prompt(p, repo.forge),
                sources,
                quote: None,
                issue: None,
                author: None,
                author_role: None,
                branch: Some(p.head.clone()),
            },
        });
    }
    // The default branch.
    if let Some(ci) = &scan.ci {
        let mut sources = vec![SuggestionSource {
            kind: SuggestionSourceKind::Commit,
            label: ci.short.clone(),
            path: None,
            line: None,
            number: None,
            url: ci.url.clone(),
            note: (!ci.headline.is_empty()).then(|| ci.headline.clone()),
        }];
        sources.extend(check_sources(&ci.failing));
        sources.truncate(SOURCES_MAX);
        out.push(Candidate {
            score: 8.5,
            s: Suggestion {
                id: format!("ci:{}", ci.branch),
                kind: SuggestionKind::Ci,
                title: prompt::ci_title(ci),
                why: prompt::ci_why(ci, now),
                prompt: prompt::ci_prompt(ci, repo.forge),
                sources,
                quote: None,
                issue: None,
                author: None,
                author_role: None,
                branch: None,
            },
        });
    }
    out
}

// ───────────────────────────── a peek in place ─────────────────────────────

/// `suggest.peek`: the working tree's copy of a file a suggestion quotes. The path must be a plain
/// path inside the repository ([`todos::plain_path`]) that git tracks in the checkout, and it must
/// resolve (symlinks followed) to a regular file inside the checkout and outside its `.git`, the
/// file opened checked again ([`open_inside`]).
async fn peek(p: &SuggestPeekParams) -> Result<FsReadResult, ApiError> {
    if !Path::new(&p.cwd).is_absolute() {
        return Err(ApiError::new("invalid_params", "cwd: an absolute folder of the checkout"));
    }
    if !todos::plain_path(&p.path) {
        return Err(ApiError::new("invalid_params", format!("`{}` is not a path inside the repository", todos::one_line(&p.path))));
    }
    let root = root_of(&p.cwd).await?;
    let literal = format!(":(literal){}", p.path);
    let out = git(&root, &["ls-files", "-z", "--", &literal], QUICK).await?;
    if !out.ok() || !out.stdout.split(|b| *b == 0).any(|f| f == p.path.as_bytes()) {
        return Err(ApiError::new("not_found", format!("`{}` is not a file git tracks in this checkout", p.path)));
    }
    let relative = p.path.clone();
    let cap = p.max_bytes.unwrap_or(PEEK_DEFAULT).clamp(1, PEEK_MAX);
    // Read from the file opened and checked, never from a path looked up again.
    tokio::task::spawn_blocking(move || {
        let (file, path, size) = open_inside(&root, &relative)?;
        crate::ops::fs::read_open(file, size, &path, cap, None)
    })
    .await
    .map_err(|e| ApiError::new("internal", e.to_string()))?
}

/// `relative` under `root` opened for reading, then checked as it was opened: a regular file inside
/// `root` and outside its `.git`, with its real path and size. Its real path is resolved first (a
/// link inside the checkout is followed) and must be inside; that path is opened without following
/// a link at its end and without blocking (a FIFO swapped in can't hold the thread; Windows: a link
/// at its end opens as the link), and what was opened must be a regular file and the one the path
/// names when resolved again ([`same_file`]). A link or another file swapped in anywhere on the way
/// meanwhile is refused.
pub(super) fn open_inside(root: &Path, relative: &str) -> Result<(std::fs::File, PathBuf, u64), ApiError> {
    let gone = |e: std::io::Error| ApiError::new("not_found", format!("`{relative}` can't be read in this checkout: {e}"));
    let top = root.canonicalize().map_err(gone)?;
    let resolve = || -> Result<PathBuf, ApiError> {
        let file = top.join(relative).canonicalize().map_err(gone)?;
        let escapes = match file.strip_prefix(&top) {
            Ok(rest) => rest.components().any(|c| c.as_os_str().to_str().is_none_or(|s| s.eq_ignore_ascii_case(".git"))),
            Err(_) => true,
        };
        if escapes {
            return Err(ApiError::new("invalid_params", format!("`{relative}` leads outside the checkout's files")));
        }
        Ok(file)
    };
    let path = resolve()?;
    let file = open_no_follow(&path).map_err(gone)?;
    let meta = file.metadata().map_err(gone)?;
    if !meta.is_file() {
        return Err(ApiError::new("invalid_params", format!("`{relative}` is not a file")));
    }
    if !same_file(&file, &meta, &resolve()?).map_err(gone)? {
        return Err(ApiError::new("invalid_params", format!("`{relative}` changed while it was opened")));
    }
    Ok((file, path, meta.len()))
}

/// `path` opened for reading: a link at its end is not followed (`O_NOFOLLOW`: opening one fails),
/// a FIFO doesn't block (`O_NONBLOCK`), a terminal doesn't become the daemon's (`O_NOCTTY`).
#[cfg(unix)]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY).open(path)
}

/// `path` opened for reading, a link (or junction) at its end opened as itself.
#[cfg(windows)]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT).open(path)
}

/// The file opened (`opened`: its metadata) is the one `path` names now: the same device and inode.
#[cfg(unix)]
fn same_file(_file: &std::fs::File, opened: &std::fs::Metadata, path: &Path) -> std::io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let now = std::fs::metadata(path)?;
    Ok(now.dev() == opened.dev() && now.ino() == opened.ino())
}

/// The file opened is the one `path` names now: the path the system gives its handle (as
/// `canonicalize` gives one) is `path`.
#[cfg(windows)]
fn same_file(file: &std::fs::File, _opened: &std::fs::Metadata, path: &Path) -> std::io::Result<bool> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{FILE_NAME_NORMALIZED, GetFinalPathNameByHandleW, VOLUME_NAME_DOS};
    let mut buf = vec![0u16; 512];
    loop {
        // SAFETY: the handle stays open for `file`'s life; `buf` holds `buf.len()` u16s.
        let n = unsafe { GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS) } as usize;
        if n == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if n < buf.len() {
            buf.truncate(n);
            return Ok(PathBuf::from(std::ffi::OsString::from_wide(&buf)) == path);
        }
        buf.resize(n, 0);
    }
}

/// Best first, at most [`SUGGESTIONS_MAX`] and [`PER_KIND`] of a kind; never more than there are.
fn rank(mut cands: Vec<Candidate>) -> Vec<Suggestion> {
    cands.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.s.id.cmp(&b.s.id)));
    let mut taken: HashMap<SuggestionKind, usize> = HashMap::new();
    let mut out = Vec::new();
    for c in cands {
        let cap = PER_KIND.iter().find(|(k, _)| *k == c.s.kind).map_or(1, |(_, n)| *n);
        let n = taken.entry(c.s.kind).or_default();
        if *n >= cap || out.iter().any(|s: &Suggestion| s.id == c.s.id) {
            continue;
        }
        *n += 1;
        out.push(c.s);
        if out.len() >= SUGGESTIONS_MAX {
            break;
        }
    }
    out
}
