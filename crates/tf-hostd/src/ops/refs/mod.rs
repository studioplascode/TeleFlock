//! Issue and pull request references (architecture §3.45; wire types `tf_proto::refs`).
//!
//! `forge.refs` resolves `#12` / `!7` against the repository a checkout's remote names on GitHub or
//! GitLab (`crate::forge::detect`), `forge.items` lists its open issues and pull or merge requests
//! for the composers' `#` picker, `forge.issue` reads an issue's description and comments for a
//! task that works on it. GitHub through `gh api graphql` ([`github`]), GitLab through `glab api`
//! ([`gitlab`]).
//!
//! One cache for the daemon, so every device and message naming the same reference shares one
//! read: an open item for [`OPEN_TTL`], a closed or merged one [`ENDED_TTL`], a number that names
//! nothing [`MISSING_TTL`]. Reads of one repository go one at a time (whoever waits takes the
//! cache's answer after). A picker list older than [`LIST_TTL`] answers at once while a newer one is
//! read ([`Readings`]). A forge that limits the rate holds every read of its host back for a while
//! (`Backoff`), during which, as after any failed read, the last answers serve as `stale`. Failures
//! are typed: `no_remote`, `cli_missing`, `not_signed_in`, `rate_limited`.

mod github;
mod gitlab;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;
use tf_proto::{
    ApiError, Forge, ForgeIssue, ForgeIssueParams, ForgeItem, ForgeItemState, ForgeItemsParams,
    ForgeItemsResult, ForgeRefsParams, ForgeRefsResult, ForgeRepoRef, HostMethod, ITEMS_PER_CALL,
    Millis, REFS_PER_CALL,
};

use crate::forge::cli::{GlabDown, glab_down};
use crate::forge::{self, Repo};
use crate::ops::pulls::github::{Backoff, is_rate_limited};
use crate::ops::readings::{Readings, wait_of};
use crate::ops::to_value;
use crate::util::now_ms;

/// One gh or glab call.
pub(super) const CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// An open issue or pull request is read again after this long.
const OPEN_TTL: Duration = Duration::from_secs(60);
/// Closed or merged: little changes.
const ENDED_TTL: Duration = Duration::from_secs(600);
/// A number that named nothing.
const MISSING_TTL: Duration = Duration::from_secs(120);
/// A `#` picker list is read again after this long.
const LIST_TTL: Duration = Duration::from_secs(30);
/// `refresh` reads again only what is at least this old.
const REFRESH_MIN: Duration = Duration::from_secs(10);
/// [`known_open`] names an item read at most this long ago.
const KNOWN_FOR: Duration = Duration::from_secs(24 * 3600);
/// Items kept before the oldest go.
const MAX_ITEMS: usize = 4_000;
const MAX_LISTS: usize = 200;
/// A picker list's default length.
const DEFAULT_LIMIT: u32 = 30;
/// An issue's description, a comment, the comments and the images `forge.issue` sends.
pub(super) const BODY_MAX: usize = 20_000;
pub(super) const COMMENT_MAX: usize = 4_000;
pub(super) const COMMENTS: usize = 50;
pub(super) const IMAGES: usize = 20;
/// A hover card's excerpt of a description.
const EXCERPT_MAX: usize = 300;

pub async fn handle(req: HostMethod) -> Result<Value, ApiError> {
    match req {
        HostMethod::ForgeRefs(p) => to_value(refs(&p).await?),
        HostMethod::ForgeItems(p) => to_value(items(p).await?),
        HostMethod::ForgeIssueGet(p) => to_value(issue(&p).await?),
        other => Err(ApiError::new(
            "unknown_method",
            format!("unknown method `{}`", other.name()),
        )),
    }
}

// ───────────────────────────── the repository ─────────────────────────────

/// The forge repository of the checkout at `cwd`.
async fn repo_of(cwd: &str) -> Result<Repo, ApiError> {
    let dir = Path::new(cwd);
    if !dir.is_absolute() {
        return Err(ApiError::new(
            "invalid_params",
            "cwd: an absolute folder of the checkout",
        ));
    }
    if !dir.is_dir() {
        return Err(ApiError::new(
            "not_found",
            format!("{cwd} is not a folder on this host"),
        ));
    }
    forge::detect(dir).await?.ok_or_else(|| {
        ApiError::new("no_remote", format!("{cwd} has no remote on GitHub or GitLab"))
            .with_hint("References like #12 are looked up in the repository the checkout's remote (origin) names on GitHub or GitLab.")
    })
}

pub(super) fn repo_ref(repo: &Repo) -> ForgeRepoRef {
    ForgeRepoRef {
        forge: repo.forge,
        name: repo.display(),
        url: repo.web_url(),
    }
}

fn repo_key(repo: &Repo) -> String {
    format!("{}/{}", repo.host, repo.path.to_lowercase())
}

fn forge_name(forge: Forge) -> &'static str {
    match forge {
        Forge::Github => "GitHub",
        Forge::Gitlab => "GitLab",
    }
}

// ───────────────────────────── failures ─────────────────────────────

fn rate_limited(forge: Forge, until: Millis) -> ApiError {
    let s = ((until - now_ms()).max(0) + 999) / 1000;
    ApiError::new(
        "rate_limited",
        format!(
            "{} limits how often TeleFlock may ask it; it asks again in {s} s",
            forge_name(forge)
        ),
    )
    .retryable()
}

/// gh's words for a sign-in that is missing or does not work.
fn gh_signed_out(words: &str) -> bool {
    [
        "gh auth login",
        "not logged into",
        "authentication required",
        "requires authentication",
        "http 401",
        "bad credentials",
    ]
    .iter()
    .any(|w| words.contains(w))
}

/// A failed read in the typed words: `cli_missing`, `not_signed_in` (the hint says where to sign
/// in), the rest as gh or glab said it. Rate limits are told apart by the caller.
pub(super) fn typed(e: ApiError, repo: &Repo) -> ApiError {
    if e.code != "gh_error" && e.code != "glab_error" {
        return e;
    }
    match repo.forge {
        Forge::Github => {
            let words =
                format!("{} {}", e.message, e.hint.as_deref().unwrap_or_default()).to_lowercase();
            if words.contains("not installed") {
                ApiError::new(
                    "cli_missing",
                    "gh (the GitHub CLI) is not installed on this host",
                )
                .with_hint("Install it from Host setup in the app, then sign in to GitHub there.")
            } else if gh_signed_out(&words) {
                ApiError::new("not_signed_in", format!("gh has no working sign-in for {}", repo.host))
                    .with_hint("Sign in to GitHub from Host setup in the app (or run `gh auth login` on the host).")
            } else {
                e
            }
        }
        Forge::Gitlab => match glab_down(&e) {
            Some(GlabDown::Missing) => ApiError {
                code: "cli_missing".into(),
                ..e
            },
            Some(GlabDown::SignedOut) => ApiError {
                code: "not_signed_in".into(),
                ..e
            },
            None => e,
        },
    }
}

// ───────────────────────────── the cache ─────────────────────────────

#[derive(Clone)]
struct Slot {
    at: Instant,
    /// `None`: the reference named nothing.
    item: Option<ForgeItem>,
}

impl Slot {
    fn ttl(&self) -> Duration {
        match &self.item {
            None => MISSING_TTL,
            Some(i) if i.state == ForgeItemState::Open => OPEN_TTL,
            Some(_) => ENDED_TTL,
        }
    }

    /// Good for an answer now: young enough, and as detailed as asked.
    fn serves(&self, refresh: bool, detail: bool) -> bool {
        let fresh = self.at.elapsed()
            < if refresh {
                REFRESH_MIN.min(self.ttl())
            } else {
                self.ttl()
            };
        fresh && (!detail || self.item.as_ref().is_none_or(|i| i.detailed))
    }
}

#[derive(Default)]
struct Cache {
    /// `<repo key>\0<#12>`.
    items: Mutex<HashMap<String, Slot>>,
    /// One read at a time per repository.
    gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Rate-limit pauses, by forge host.
    backoff: Mutex<HashMap<String, Backoff>>,
}

static CACHE: LazyLock<Cache> = LazyLock::new(Cache::default);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Cache {
    fn gate(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        lock(&self.gates)
            .entry(key.to_string())
            .or_default()
            .clone()
    }

    fn slot(&self, key: &str, id: &str) -> Option<Slot> {
        lock(&self.items).get(&format!("{key}\0{id}")).cloned()
    }

    fn keep(&self, key: &str, id: &str, item: Option<ForgeItem>) {
        let mut items = lock(&self.items);
        if items.len() >= MAX_ITEMS {
            items.retain(|_, s| s.at.elapsed() < OPEN_TTL);
        }
        items.insert(
            format!("{key}\0{id}"),
            Slot {
                at: Instant::now(),
                item,
            },
        );
    }

    /// An item read in a list or with an issue: a chip of it resolves without another read. A
    /// detailed answer is never replaced by a plainer one that is no newer in substance.
    fn learn(&self, key: &str, item: &ForgeItem) {
        if let Some(s) = self.slot(key, &item.id)
            && s.item
                .as_ref()
                .is_some_and(|i| i.detailed && !item.detailed && i.updated_at == item.updated_at)
        {
            return;
        }
        self.keep(key, &item.id.clone(), Some(item.clone()));
    }

    /// The open items of repository `key` kept at most [`KNOWN_FOR`] ago, the newest change first.
    fn open(&self, key: &str) -> Vec<ForgeItem> {
        let of = format!("{key}\0");
        let mut open: Vec<ForgeItem> = lock(&self.items)
            .iter()
            .filter(|(k, s)| k.starts_with(&of) && s.at.elapsed() < KNOWN_FOR)
            .filter_map(|(_, s)| s.item.as_ref().filter(|i| i.state == ForgeItemState::Open).cloned())
            .collect();
        open.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.number.cmp(&a.number)));
        open
    }

    fn blocked(&self, host: &str) -> Option<Millis> {
        lock(&self.backoff)
            .get(host)
            .and_then(|b| b.blocked(Instant::now()))
    }

    /// A read of `host` failed: a rate limit pauses its reads ([`Backoff`]), and says until when.
    fn failed(&self, host: &str, e: &ApiError) -> Option<Millis> {
        if !is_rate_limited(&e.message) {
            return None;
        }
        let mut all = lock(&self.backoff);
        let b = all.entry(host.to_string()).or_default();
        b.hit(Instant::now(), now_ms());
        b.blocked(Instant::now())
    }

    fn answered(&self, host: &str) {
        if let Some(b) = lock(&self.backoff).get_mut(host) {
            b.ok();
        }
    }
}

/// The open issues and pull or merge requests of `repo` this daemon has read lately, for a chip, a
/// picker or a task, the newest change first. Asks the forge nothing.
pub(super) fn known_open(repo: &Repo) -> Vec<ForgeItem> {
    CACHE.open(&repo_key(repo))
}

// ───────────────────────────── forge.refs ─────────────────────────────

/// `#12` → ('#', 12); `!7` → ('!', 7). Numbers start at 1, without leading zeros.
pub(super) fn parse_ref(s: &str) -> Option<(char, u32)> {
    let s = s.trim();
    let mut chars = s.chars();
    let sigil = chars.next().filter(|c| *c == '#' || *c == '!')?;
    let digits = chars.as_str();
    if digits.is_empty()
        || digits.len() > 9
        || digits.starts_with('0')
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((sigil, digits.parse().ok()?))
}

async fn refs(p: &ForgeRefsParams) -> Result<ForgeRefsResult, ApiError> {
    if p.refs.len() > REFS_PER_CALL {
        return Err(ApiError::new(
            "invalid_params",
            format!("refs: at most {REFS_PER_CALL} at once"),
        ));
    }
    let repo = repo_of(&p.cwd).await?;
    let mut asked: Vec<String> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    for r in &p.refs {
        match parse_ref(r) {
            // GitHub names no merge request: `!7` is text there.
            Some(('!', _)) if repo.forge == Forge::Github => missing.push(r.trim().to_string()),
            Some((sigil, n)) => {
                let id = format!("{sigil}{n}");
                if !asked.contains(&id) {
                    asked.push(id);
                }
            }
            None => missing.push(r.trim().to_string()),
        }
    }
    let (found, stale) = resolve(
        &p.cwd,
        &repo,
        &asked,
        p.refresh == Some(true),
        p.detail == Some(true),
    )
    .await?;
    let mut items = Vec::new();
    for (id, item) in found {
        match item {
            Some(i) => items.push(i),
            None => missing.push(id),
        }
    }
    Ok(ForgeRefsResult {
        repo: repo_ref(&repo),
        items,
        missing,
        stale,
    })
}

/// What `ids` name in `repo`, from the cache or the forge (one read for whatever the cache can't
/// answer); `stale` when the last answers stood in for a read that failed.
async fn resolve(
    cwd: &str,
    repo: &Repo,
    ids: &[String],
    refresh: bool,
    detail: bool,
) -> Result<(Vec<(String, Option<ForgeItem>)>, bool), ApiError> {
    let key = repo_key(repo);
    let wanted = |id: &String| {
        CACHE
            .slot(&key, id)
            .is_none_or(|s| !s.serves(refresh, detail))
    };
    let mut stale = false;
    if ids.iter().any(wanted) {
        let gate = CACHE.gate(&key);
        let _one = gate.lock().await;
        // Whoever read meanwhile may have answered it.
        let need: Vec<String> = ids.iter().filter(|id| wanted(id)).cloned().collect();
        if !need.is_empty() {
            let read = match CACHE.blocked(&repo.host) {
                Some(until) => Err(rate_limited(repo.forge, until)),
                None => fetch(Path::new(cwd), repo, &need, detail)
                    .await
                    .map_err(|e| match CACHE.failed(&repo.host, &e) {
                        Some(until) => rate_limited(repo.forge, until),
                        None => typed(e, repo),
                    }),
            };
            match read {
                Ok(found) => {
                    CACHE.answered(&repo.host);
                    for (id, item) in found {
                        CACHE.keep(&key, &id, item);
                    }
                }
                // The last answers stand in, when there is one for every reference.
                Err(e) if need.iter().all(|id| CACHE.slot(&key, id).is_some()) => {
                    tracing::debug!(repo = %repo.display(), "references served stale: {e}");
                    stale = true;
                }
                Err(e) => return Err(e),
            }
        }
    }
    Ok((
        ids.iter()
            .map(|id| (id.clone(), CACHE.slot(&key, id).and_then(|s| s.item)))
            .collect(),
        stale,
    ))
}

/// One read of `ids` (`#n`, GitLab's `!n`) from the forge.
async fn fetch(
    cwd: &Path,
    repo: &Repo,
    ids: &[String],
    detail: bool,
) -> Result<Vec<(String, Option<ForgeItem>)>, ApiError> {
    let parsed: Vec<(char, u32)> = ids.iter().filter_map(|id| parse_ref(id)).collect();
    match repo.forge {
        Forge::Github => {
            let numbers: Vec<u32> = parsed
                .iter()
                .filter(|(s, _)| *s == '#')
                .map(|(_, n)| *n)
                .collect();
            Ok(github::resolve(cwd, repo, &numbers)
                .await?
                .into_iter()
                .map(|(n, item)| (format!("#{n}"), item))
                .collect())
        }
        Forge::Gitlab => {
            let of = |sigil: char| -> Vec<u32> {
                parsed
                    .iter()
                    .filter(|(s, _)| *s == sigil)
                    .map(|(_, n)| *n)
                    .collect()
            };
            gitlab::resolve(cwd, repo, &of('#'), &of('!'), detail).await
        }
    }
}

// ───────────────────────────── forge.items ─────────────────────────────

/// A query that is a number (`142`, `#142`, `!142`): the number.
fn number_in(query: Option<&str>) -> Option<u32> {
    let q = query?.trim();
    let digits = q.strip_prefix(['#', '!']).unwrap_or(q);
    parse_ref(&format!("#{digits}")).map(|(_, n)| n)
}

static LISTS: LazyLock<Readings<String, Vec<ForgeItem>>> =
    LazyLock::new(|| Readings::new(LIST_TTL, MAX_LISTS));

async fn items(p: ForgeItemsParams) -> Result<ForgeItemsResult, ApiError> {
    let repo = repo_of(&p.cwd).await?;
    let limit = p.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, ITEMS_PER_CALL);
    let key = format!(
        "{}\0{:?}\0{}\0{}\0{}\0{limit}",
        repo_key(&repo),
        p.kind,
        p.mine == Some(true),
        p.label.as_deref().unwrap_or("").trim(),
        p.query.as_deref().unwrap_or("").trim()
    );
    let wait = wait_of(p.wait_ms);
    let read = read_items(p, repo.clone(), limit);
    let (items, refreshing) = match LISTS.get(key.clone(), wait, read).await {
        Ok(got) => got,
        // The last list stands in while the forge is unavailable.
        Err(e) => (LISTS.last(&key).ok_or(e)?, false),
    };
    Ok(ForgeItemsResult {
        repo: repo_ref(&repo),
        items,
        refreshing,
    })
}

/// A list from the forge; for a number typed, side by side with it, what that names: it comes
/// first, whatever its state.
async fn read_items(
    p: ForgeItemsParams,
    repo: Repo,
    limit: u32,
) -> Result<Vec<ForgeItem>, ApiError> {
    let listed = async {
        if let Some(until) = CACHE.blocked(&repo.host) {
            return Err(rate_limited(repo.forge, until));
        }
        let listed = match repo.forge {
            Forge::Github => github::list(Path::new(&p.cwd), &repo, &p, limit).await,
            Forge::Gitlab => gitlab::list(Path::new(&p.cwd), &repo, &p, limit).await,
        }
        .map_err(|e| match CACHE.failed(&repo.host, &e) {
            Some(until) => rate_limited(repo.forge, until),
            None => typed(e, &repo),
        })?;
        CACHE.answered(&repo.host);
        Ok(listed)
    };
    let named = async {
        let Some(n) = number_in(p.query.as_deref()) else {
            return Vec::new();
        };
        let mut ids = vec![format!("#{n}")];
        if repo.forge == Forge::Gitlab {
            ids.push(format!("!{n}"));
        }
        let Ok((found, _)) = resolve(&p.cwd, &repo, &ids, false, false).await else {
            return Vec::new();
        };
        found
            .into_iter()
            .filter_map(|(_, i)| i)
            .filter(|i| p.kind.is_none_or(|k| k == i.kind))
            .collect()
    };
    let (listed, named) = tokio::join!(listed, named);
    let mut listed = listed?;
    let key = repo_key(&repo);
    for i in &listed {
        CACHE.learn(&key, i);
    }
    listed.retain(|i| !named.iter().any(|x| x.id == i.id));
    listed.splice(0..0, named);
    listed.truncate(limit as usize);
    Ok(listed)
}

// ───────────────────────────── forge.issue ─────────────────────────────

async fn issue(p: &ForgeIssueParams) -> Result<ForgeIssue, ApiError> {
    let repo = repo_of(&p.cwd).await?;
    if p.number == 0 {
        return Err(ApiError::new("invalid_params", "number: an issue's number"));
    }
    if let Some(until) = CACHE.blocked(&repo.host) {
        return Err(rate_limited(repo.forge, until));
    }
    let cwd = Path::new(&p.cwd);
    // Whatever was written after the read began may be missing from it: new to the task's agent.
    let started = crate::util::now_ms();
    let read = match repo.forge {
        Forge::Github => github::issue(cwd, &repo, p.number).await,
        Forge::Gitlab => gitlab::issue(cwd, &repo, p.number).await,
    };
    match read {
        Ok(mut issue) => {
            CACHE.answered(&repo.host);
            CACHE.learn(&repo_key(&repo), &issue.item);
            issue.read_at = Some(started);
            Ok(issue)
        }
        Err(e) => Err(match CACHE.failed(&repo.host, &e) {
            Some(until) => rate_limited(repo.forge, until),
            None => typed(e, &repo),
        }),
    }
}

// ───────────────────────────── text ─────────────────────────────

/// `s` cut at `max` characters (a line saying so after it); whether it was cut.
pub(super) fn clip_text(s: &str, max: usize) -> (String, bool) {
    let s = s.trim_end();
    match s.char_indices().nth(max) {
        None => (s.to_string(), false),
        Some((at, _)) => (format!("{}\n[…cut at {max} characters]", &s[..at]), true),
    }
}

/// The title of an alert (`> [!IMPORTANT]`) in GitHub's plain text, which runs it into the text
/// after it (`ImportantBefore the merge …`).
static ALERT_TITLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^[ \t]*(Note|Tip|Important|Warning|Caution)([^\s\p{Ll}\p{P}]\S*)")
        .expect("alert title pattern")
});

/// A description's start as one line of plain text (at most [`EXCERPT_MAX`] characters); `None`
/// for an empty one.
pub(super) fn excerpt(text: &str) -> Option<String> {
    let text = ALERT_TITLE.replace_all(text, |c: &regex::Captures| match (&c[1], &c[2]) {
        // Tiptap, the editor.
        ("Tip", rest) if rest.starts_with("Tap") => c[0].to_string(),
        (title, rest) => format!("{title}: {rest}"),
    });
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return None;
    }
    Some(crate::util::clip(&line, EXCERPT_MAX))
}

static MD_IMAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!\[[^\]\n]*\]\(\s*<?([^)\s>]+)").expect("image pattern"));
static HTML_IMAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<img\b[^>]*?\bsrc\s*=\s*["']([^"'\s]+)["']"#).expect("img pattern")
});
/// A whole `![alt](src)`, its closing parenthesis included.
static MD_IMAGE_WHOLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!\[[^\]\n]*\]\([^)\n]*\)").expect("whole image pattern"));
static MD_LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([^\]\n]*)\]\([^)\n]*\)").expect("link pattern"));
static HTML_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"</?[A-Za-z][^>\n]*>").expect("tag pattern"));
static LINE_MARK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+\[[ xX]\][ \t]+)")
        .expect("line mark pattern")
});

/// Markdown as plain text, roughly (GitLab sends no plain body): images go, links keep their text,
/// tags, heading, quote and task marks, backticks and emphasis marks go.
pub(crate) fn plain(md: &str) -> String {
    let s = MD_IMAGE_WHOLE.replace_all(md, " ");
    let s = MD_LINK.replace_all(&s, "$1");
    let s = HTML_TAG.replace_all(&s, " ");
    let s = LINE_MARK.replace_all(&s, "");
    s.replace("```", " ")
        .replace(['`', '*'], "")
        .replace("__", "")
}

/// The images a Markdown text shows (`![alt](src)`, `<img src>`) that the forge itself keeps (what
/// people attach to an issue or a comment, [`forge_upload`]), as absolute addresses: `/uploads/…`
/// under the project's page (GitLab's uploads), other `/…` paths on the forge's host. Anything else
/// (another host, a relative path, another scheme) is left out: it stays in the text, where it was
/// written, and nobody is invited to open it.
pub(super) fn images_in(md: &str, repo: &Repo) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in MD_IMAGE
        .captures_iter(md)
        .chain(HTML_IMAGE.captures_iter(md))
    {
        let src = c[1].trim();
        let url = if src.starts_with("https://") || src.starts_with("http://") {
            src.to_string()
        } else if let Some(rest) = src.strip_prefix("//") {
            format!("https://{rest}")
        } else if src.starts_with("/uploads/") {
            format!("{}{src}", repo.web_url())
        } else if src.starts_with('/') {
            format!("https://{}{src}", repo.host)
        } else {
            continue;
        };
        if forge_upload(&url, repo) && !out.contains(&url) {
            out.push(url);
        }
    }
    out
}

/// An address the forge keeps uploads at: GitHub's `github.com/user-attachments/…` and
/// `user-images.githubusercontent.com/…` (a GitHub Enterprise host's own `/user-attachments/…`), a
/// GitLab instance's `/uploads/…` on its own host. https only, no user info, the forge's port.
fn forge_upload(url: &str, repo: &Repo) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    let authority = authority.to_ascii_lowercase();
    if authority.contains('@') {
        return false;
    }
    let host = repo.host.to_ascii_lowercase();
    match repo.forge {
        Forge::Github => {
            ((authority == "github.com" || authority == host)
                && path.starts_with("user-attachments/"))
                || authority == "user-images.githubusercontent.com"
        }
        Forge::Gitlab => authority == host && format!("/{path}").contains("/uploads/"),
    }
}
