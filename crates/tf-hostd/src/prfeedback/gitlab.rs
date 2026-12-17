//! GitLab's side of PR feedback, through the forge layer's `glab api` (`forge::gitlab`): a merge
//! request's notes (oldest first, read from the page that holds the newest; GitLab answers no
//! ETags there, so each look reads that page again), its open merge requests, and who may write
//! to the project (a member's role: Developer or above). System notes (pushes, label changes) are
//! no feedback.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tf_proto::{ApiError, Forge, PrFeedbackKind};

use super::store::{Cursor, Found, Me, OpenPull};
use crate::forge::{self, gitlab};

const TIMEOUT: Duration = Duration::from_secs(30);
const PER_PAGE: usize = 100;
const PAGES: u32 = 10;
/// A member's role and the signed-in username are asked again after this long.
const TTL: Duration = Duration::from_secs(600);

/// The forge repository of a GitLab key (`host/group/…/name`).
pub fn repo_of(key: &str) -> Option<forge::Repo> {
    let (host, path) = key.split_once('/')?;
    path.contains('/').then(|| forge::Repo {
        forge: Forge::Gitlab,
        host: host.to_string(),
        path: path.to_string(),
        remote: String::new(),
    })
}

/// The key of a GitLab repository: `host/group/…/name` (what pull request sets name it).
pub fn key_of(repo: &forge::Repo) -> String {
    format!("{}/{}", repo.host, repo.path)
}

/// The project's open merge requests (its first 300).
pub async fn open_mrs(dir: &Path, repo: &forge::Repo) -> Result<Vec<OpenPull>, ApiError> {
    let mut out = Vec::new();
    for page in 1..=3u32 {
        let path = format!(
            "projects/{}/merge_requests?state=opened&per_page={PER_PAGE}&page={page}",
            repo.project_id()
        );
        let list = gitlab::api(dir, &repo.host, &path, TIMEOUT).await?;
        let list = list.as_array().cloned().unwrap_or_default();
        let n = list.len();
        out.extend(list.iter().filter_map(open_mr));
        if n < PER_PAGE {
            break;
        }
    }
    Ok(out)
}

fn open_mr(v: &Value) -> Option<OpenPull> {
    let number = u32::try_from(v.get("iid")?.as_u64()?).ok()?;
    let own = v
        .get("source_project_id")
        .and_then(Value::as_u64)
        .is_some_and(|s| Some(s) == v.get("project_id").and_then(Value::as_u64));
    Some(OpenPull {
        number,
        title: text(v.get("title")),
        url: text(v.get("web_url")),
        head: text(v.get("source_branch")),
        own,
    })
}

/// The new notes of merge request `iid` (oldest first) from the cursor's page on, and where the
/// list got to. The first read walks to its last page and takes the baseline: it returns every
/// note, for the caller to keep what came after the merge request's watch began.
pub async fn notes(
    dir: &Path,
    repo: &forge::Repo,
    iid: u32,
    prev: &Cursor,
) -> Result<(Cursor, Vec<Value>), ApiError> {
    let mut page = prev.page.max(1);
    let mut all = Vec::new();
    let mut count;
    let first = gitlab::mr_notes(
        dir,
        &repo.host,
        &repo.project_id(),
        u64::from(iid),
        page,
        TIMEOUT,
    )
    .await?;
    count = first.len();
    all.extend(first);
    for _ in 1..PAGES {
        if count < PER_PAGE {
            break;
        }
        let more = gitlab::mr_notes(
            dir,
            &repo.host,
            &repo.project_id(),
            u64::from(iid),
            page + 1,
            TIMEOUT,
        )
        .await?;
        if more.is_empty() {
            break;
        }
        page += 1;
        count = more.len();
        all.extend(more);
    }
    let top = all
        .iter()
        .filter_map(|v| v.get("id").and_then(Value::as_u64))
        .max()
        .unwrap_or(0)
        .max(prev.seen);
    let next = Cursor {
        page,
        etag: None,
        count,
        seen: top,
        based: true,
    };
    if !prev.based {
        return Ok((next, all));
    }
    let new = all
        .into_iter()
        .filter(|v| {
            v.get("id")
                .and_then(Value::as_u64)
                .is_some_and(|i| i > prev.seen)
        })
        .collect();
    Ok((next, new))
}

/// A note as feedback (its author's role comes later, [`access`]), and its author's user id. A
/// bot by its name only (`project_12_bot_…`) is called one, but only GitLab's own `bot: true`
/// lets a repository's bot list trust it (anyone may register a listed bot's name).
pub fn note(v: &Value, mr_url: &str) -> Option<(Found, Option<u64>)> {
    if v.get("system").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let id = v.get("id")?.as_u64()?;
    let username = text(v.pointer("/author/username"));
    let forge_bot = v.pointer("/author/bot").and_then(Value::as_bool) == Some(true);
    let bot = forge_bot || looks_like_bot(&username);
    let diff = v.get("type").and_then(Value::as_str) == Some("DiffNote");
    let pos = v.get("position");
    let path = pos
        .and_then(|p| p.get("new_path").or_else(|| p.get("old_path")))
        .and_then(Value::as_str)
        .map(str::to_string);
    let line = pos
        .and_then(|p| {
            p.get("new_line")
                .and_then(Value::as_u64)
                .or_else(|| p.get("old_line").and_then(Value::as_u64))
        })
        .and_then(|l| u32::try_from(l).ok());
    let user = v.pointer("/author/id").and_then(Value::as_u64);
    let found = Found {
        source: format!("gl:{id}"),
        kind: if diff {
            PrFeedbackKind::Line
        } else {
            PrFeedbackKind::Comment
        },
        author: username,
        author_id: user,
        bot,
        forge_bot,
        access: None,
        write: false,
        verdict: None,
        path: if diff { path } else { None },
        line: if diff { line } else { None },
        text: text(v.get("body")),
        url: if mr_url.is_empty() {
            String::new()
        } else {
            format!("{mr_url}#note_{id}")
        },
        at: v
            .get("created_at")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<jiff::Timestamp>().ok())
            .map_or(0, |t| t.as_millisecond()),
    };
    Some((found, user))
}

/// GitLab's bot users: project and group access tokens (`project_12_bot_…`), service accounts
/// named so.
pub(crate) fn looks_like_bot(username: &str) -> bool {
    let u = username.to_ascii_lowercase();
    u.ends_with("[bot]")
        || u.ends_with("-bot")
        || u.ends_with("_bot")
        || (u.starts_with("project_") || u.starts_with("group_")) && u.contains("_bot")
}

/// A member's role in words and whether it may write (Developer and above).
pub fn role(level: u64) -> (String, bool) {
    let words = match level {
        50.. => "owner",
        40..=49 => "maintainer",
        30..=39 => "developer",
        20..=29 => "reporter",
        10..=19 => "guest",
        _ => "none",
    };
    (words.to_string(), level >= 30)
}

/// A member's access level as `members/all/<id>` answers it; none while the membership is not
/// active (awaiting a free seat, an invitation not accepted: no access yet).
pub fn member_level(member: &Value) -> Option<u64> {
    if member
        .get("membership_state")
        .and_then(Value::as_str)
        .is_some_and(|s| s != "active")
    {
        return None;
    }
    member.get("access_level").and_then(Value::as_u64)
}

type Cached<T> = Mutex<HashMap<String, (Instant, T)>>;
static ROLES: LazyLock<Cached<Option<u64>>> = LazyLock::new(Default::default);
static ME: LazyLock<Cached<Option<Me>>> = LazyLock::new(Default::default);
/// The last account glab could say per host: a failed lookup falls back to it.
static LAST_ME: LazyLock<Mutex<HashMap<String, Me>>> = LazyLock::new(Default::default);
/// A failed lookup of the signed-in account is tried again after this long.
const ME_RETRY: Duration = Duration::from_secs(120);

/// The access level of user `user` in the project (inherited from groups too); none for a
/// non-member or when GitLab can't say.
pub async fn access(dir: &Path, repo: &forge::Repo, user: u64) -> Option<u64> {
    let key = format!("{}/{}#{user}", repo.host, repo.path);
    if let Some((at, level)) = ROLES.lock().unwrap().get(&key).cloned()
        && at.elapsed() < TTL
    {
        return level;
    }
    let path = format!("projects/{}/members/all/{user}", repo.project_id());
    let level = match gitlab::api(dir, &repo.host, &path, TIMEOUT).await {
        Ok(v) => member_level(&v),
        Err(_) => None,
    };
    ROLES.lock().unwrap().insert(key, (Instant::now(), level));
    level
}

/// The account glab is signed in with on `host` (its username and numeric id): the user's, and
/// the agents' notes are written with it. When glab can't say, the last one it could (none before
/// it ever could: nothing is admitted then).
pub async fn me(dir: &Path, host: &str) -> Option<Me> {
    let cached = ME
        .lock()
        .unwrap()
        .get(host)
        .filter(|(at, me)| at.elapsed() < if me.is_some() { TTL } else { ME_RETRY })
        .map(|(_, me)| me.clone());
    let me = match cached {
        Some(me) => me,
        None => {
            let me = gitlab::api(dir, host, "user", TIMEOUT)
                .await
                .ok()
                .and_then(|v| {
                    let login = v.get("username").and_then(Value::as_str)?;
                    (!login.is_empty()).then(|| Me {
                        login: login.to_string(),
                        id: v.get("id").and_then(Value::as_u64),
                    })
                });
            ME.lock()
                .unwrap()
                .insert(host.to_string(), (Instant::now(), me.clone()));
            if let Some(u) = &me {
                LAST_ME.lock().unwrap().insert(host.to_string(), u.clone());
            }
            me
        }
    };
    me.or_else(|| LAST_ME.lock().unwrap().get(host).cloned())
}

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().to_string()
}
