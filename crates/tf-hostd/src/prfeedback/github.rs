//! GitHub's side of PR feedback: everything is read through the automations' GitHub watch client
//! (`automations::github::{Api, Gh}`: `gh api --include` on the host, conditional on the ETag of
//! the previous answer, so GitHub's 304 costs no rate limit, and a used-up rate limit names when
//! reads may go on).
//!
//! Per watched repository a look reads its open pull requests (one list) and two repository-wide
//! feeds, its review comments and its pull request comments (each oldest first from its
//! high-water mark, the first page conditional on its ETag, a read too long for one round going on
//! from where it stopped); per pull request it follows, its reviews (oldest first, from the page
//! that holds the newest). The first read of a feed or a list only takes a baseline: what is there
//! then is never routed. GitHub's ids grow, so whatever has a higher id than the highest seen is
//! new.

use serde_json::Value;
use tf_proto::{Millis, PrFeedbackKind, PrReviewVerdict};

use super::store::{Cursor, Feed, Found, Me, OpenPull, READ_MARGIN_MS};
use crate::automations::github::{Api, Fail, list, write_access};

/// The account gh is signed in with on `repo`'s GitHub host (its login and numeric id,
/// `automations::github::account`): the user's, which the agents post with too.
pub(crate) async fn me(repo: &str) -> Option<Me> {
    crate::automations::github::account(repo)
        .await
        .map(|(login, id)| Me { login, id })
}

/// A feed's first page, and the pages after it.
const FEED_PER_PAGE: usize = 50;
const FEED_PAGES: u32 = 4;
/// An ascending list's page size, and the most pages one look reads.
const LIST_PER_PAGE: usize = 100;
const LIST_PAGES: u32 = 10;
/// The open pull requests one look reads.
const OPEN_PAGES: u32 = 3;

/// The open pull requests of `path` (`owner/name`), and the list's ETag; `None` while it is the
/// one `etag` stands for.
pub(crate) async fn open_pulls(
    api: &impl Api,
    path: &str,
    etag: Option<&str>,
) -> Result<Option<(Vec<OpenPull>, Option<String>)>, Fail> {
    let first = format!("repos/{path}/pulls?state=open&per_page={LIST_PER_PAGE}");
    let Some((mut items, etag)) = list(api, &first, etag).await? else {
        return Ok(None);
    };
    let mut page = 1;
    let mut last = items.len();
    while last == LIST_PER_PAGE && page < OPEN_PAGES {
        page += 1;
        let Some((more, _)) = list(api, &format!("{first}&page={page}"), None).await? else {
            break;
        };
        last = more.len();
        items.extend(more);
    }
    Ok(Some((
        items.iter().filter_map(|v| open_pull(v, path)).collect(),
        etag,
    )))
}

fn open_pull(v: &Value, path: &str) -> Option<OpenPull> {
    let number = u32::try_from(v.get("number")?.as_u64()?).ok()?;
    let head = text(v.pointer("/head/ref"));
    let own = v
        .pointer("/head/repo/full_name")
        .and_then(Value::as_str)
        .is_some_and(|n| n.eq_ignore_ascii_case(path));
    // A pull request from the repository's default branch is nobody's agent branch.
    let default = v
        .pointer("/head/repo/default_branch")
        .and_then(Value::as_str);
    if head.is_empty() || default == Some(head.as_str()) {
        return None;
    }
    Some(OpenPull {
        number,
        title: text(v.get("title")),
        url: text(v.get("html_url")),
        head,
        own,
    })
}

/// The new entries of a repository-wide comment feed at `base` (`repos/<path>/pulls/comments`,
/// `repos/<path>/issues/comments`), oldest first, and where the feed got to (`now`: the host's
/// clock). The first read takes the baseline from the newest page: its highest id (no entries).
/// Later reads list what was updated since the feed's high-water mark, oldest first, the first
/// page conditional on its ETag (a 304 costs no rate limit), at most [`FEED_PAGES`] pages a
/// round: a read that stops short goes on from its last page the next round (read again: edits
/// and deletions shift the pages), and once a read that filled its first page (or took more than
/// a round) is done, the mark moves to when it began less `READ_MARGIN_MS`, so a flood never
/// closes the window for what comes after it.
pub(crate) async fn feed(
    api: &impl Api,
    base: &str,
    prev: &Feed,
    now: Millis,
) -> Result<(Feed, Vec<Value>), Fail> {
    let mark = |t: Millis| (t - READ_MARGIN_MS).div_euclid(60_000) * 60_000;
    if !prev.based {
        let newest = format!("{base}?sort=created&direction=desc&per_page={FEED_PER_PAGE}");
        let (page1, _) = list(api, &newest, None).await?.unwrap_or_default();
        let based = Feed {
            seen: page1.iter().filter_map(id).max().unwrap_or(0),
            based: true,
            since: mark(now),
            ..Feed::default()
        };
        return Ok((based, Vec::new()));
    }
    // A feed based before it had a mark goes on from now.
    let since = if prev.since > 0 { prev.since } else { mark(now) };
    let at = jiff::Timestamp::from_millisecond(since).unwrap_or(jiff::Timestamp::UNIX_EPOCH);
    let first = format!(
        "{base}?sort=created&direction=asc&since={}&per_page={FEED_PER_PAGE}",
        at.strftime("%Y-%m-%dT%H:%M:%SZ")
    );
    let url = |p: u32| {
        if p == 1 {
            first.clone()
        } else {
            format!("{first}&page={p}")
        }
    };
    let page = prev.page.max(1);
    let etag = prev.etag.as_deref().filter(|_| page == 1 && prev.since > 0);
    let Some((mut all, etag)) = list(api, &url(page), etag).await? else {
        return Ok((prev.clone(), Vec::new()));
    };
    let full = page == 1 && all.len() >= FEED_PER_PAGE;
    let mut at_page = page;
    let mut last = all.len();
    while last >= FEED_PER_PAGE && at_page < page + FEED_PAGES - 1 {
        at_page += 1;
        let Some((more, _)) = list(api, &url(at_page), None).await? else {
            break;
        };
        last = more.len();
        all.extend(more);
    }
    let top = all.iter().filter_map(id).max().unwrap_or(0);
    let new: Vec<Value> = all
        .into_iter()
        .filter(|v| id(v).is_some_and(|i| i > prev.seen))
        .collect();
    let began = if page > 1 { prev.began } else { now };
    let mut next = Feed {
        etag: None,
        seen: prev.seen.max(top),
        based: true,
        since,
        page: 0,
        began: 0,
    };
    if last >= FEED_PER_PAGE {
        next.page = at_page;
        next.began = began;
    } else if (full || page > 1) && mark(began) > since {
        next.since = mark(began);
    } else {
        next.etag = etag.filter(|_| page == 1 && !full);
    }
    Ok((next, new))
}

/// The new entries of an oldest-first list at `base` (`repos/<path>/pulls/<n>/reviews`), oldest
/// first, read from the cursor's page on, and where the list got to. The first read walks to its
/// last page and takes the baseline: it returns every entry, for the caller to keep what came after
/// the pull request's watch began.
pub(crate) async fn ascending(
    api: &impl Api,
    base: &str,
    prev: &Cursor,
) -> Result<(Cursor, Vec<Value>), Fail> {
    let at = |page: u32| format!("{base}?per_page={LIST_PER_PAGE}&page={page}");
    let mut page = prev.page.max(1);
    let etag = prev.etag.as_deref().filter(|_| prev.based);
    let mut all = Vec::new();
    // Unchanged, the page holds what it held: when that filled it, what is newer is on the next.
    let (mut count, mut etag) = match list(api, &at(page), etag).await? {
        Some((entries, etag)) => {
            let n = entries.len();
            all.extend(entries);
            (n, etag)
        }
        None => (prev.count, prev.etag.clone()),
    };
    for _ in 1..LIST_PAGES {
        if count < LIST_PER_PAGE {
            break;
        }
        let Some((more, more_etag)) = list(api, &at(page + 1), None).await? else {
            break;
        };
        if more.is_empty() {
            break;
        }
        page += 1;
        etag = more_etag;
        count = more.len();
        all.extend(more);
    }
    let top = all.iter().filter_map(id).max().unwrap_or(0).max(prev.seen);
    let next = Cursor {
        page,
        etag,
        count,
        seen: top,
        based: true,
    };
    if !prev.based {
        return Ok((next, all));
    }
    let new = all
        .into_iter()
        .filter(|v| id(v).is_some_and(|i| i > prev.seen))
        .collect();
    Ok((next, new))
}

fn id(v: &Value) -> Option<u64> {
    v.get("id")?.as_u64()
}

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().to_string()
}

fn time(v: Option<&Value>) -> Millis {
    v.and_then(Value::as_str)
        .and_then(|s| s.parse::<jiff::Timestamp>().ok())
        .map_or(0, |t| t.as_millisecond())
}

/// The trailing number of a URL (`…/pulls/42`, `…/issues/42`).
fn number_of(url: &str) -> Option<u32> {
    url.rsplit('/').next()?.parse().ok()
}

/// GitHub's author association in words. It says nothing of access (an organization's member may
/// only read the repository, a collaborator only triage it): write access is GitHub's permission
/// check ([`resolve_write`]).
pub fn association(v: Option<&Value>) -> Option<String> {
    let words = match v.and_then(Value::as_str)? {
        "OWNER" => "owner",
        "MEMBER" => "member",
        "COLLABORATOR" => "collaborator",
        "CONTRIBUTOR" => "contributor",
        "FIRST_TIME_CONTRIBUTOR" => "first-time contributor",
        "FIRST_TIMER" => "first-time GitHub user",
        "MANNEQUIN" => "mannequin",
        _ => "no association",
    };
    Some(words.to_string())
}

/// Whether each author of `found` (on `repo`, as triggers name it) may push to the repository, as
/// GitHub's permission check says (`automations::github::write_access`: admin, maintain or write;
/// cached an hour): `write`, and their role after their association in `access` (`member, read
/// access`). A bot keeps what it has (its own list decides); an author GitHub can't say for has no
/// write access.
pub(super) async fn resolve_write(api: &impl Api, repo: &str, found: &mut [Found]) {
    for f in found.iter_mut().filter(|f| !f.bot && !f.author.is_empty()) {
        f.write = false;
        if let Ok(a) = write_access(api, repo, &f.author).await {
            f.write = a.write;
            let role = if a.role == "none" {
                "no access".to_string()
            } else {
                format!("{} access", a.role)
            };
            f.access = Some(match f.access.take() {
                Some(association) => format!("{association}, {role}"),
                None => role,
            });
        }
    }
}

/// Who wrote it: login, numeric id, and whether it is a bot (GitHub's `Bot` type; a login with
/// `[bot]` can't be a person's).
fn author(v: &Value) -> (String, Option<u64>, bool) {
    let login = text(v.pointer("/user/login"));
    let bot =
        v.pointer("/user/type").and_then(Value::as_str) == Some("Bot") || login.ends_with("[bot]");
    (login, v.pointer("/user/id").and_then(Value::as_u64), bot)
}

/// A review comment (on a line of the changes) and the pull request it is on.
pub fn review_comment(v: &Value) -> Option<(u32, Found)> {
    let id = id(v)?;
    let number = number_of(v.get("pull_request_url")?.as_str()?)?;
    let (author, author_id, bot) = author(v);
    let access = association(v.get("author_association"));
    let line = ["line", "original_line"]
        .iter()
        .find_map(|k| v.get(*k).and_then(Value::as_u64))
        .and_then(|l| u32::try_from(l).ok());
    let path = v.get("path").and_then(Value::as_str).map(str::to_string);
    Some((
        number,
        Found {
            source: format!("rc:{id}"),
            kind: PrFeedbackKind::Line,
            author,
            author_id,
            bot,
            forge_bot: bot,
            access,
            write: false,
            verdict: None,
            path,
            line,
            text: text(v.get("body")),
            url: text(v.get("html_url")),
            at: time(v.get("created_at")),
        },
    ))
}

/// A comment in a pull request's conversation and its number; issues' comments are none.
pub fn issue_comment(v: &Value) -> Option<(u32, Found)> {
    let id = id(v)?;
    let url = text(v.get("html_url"));
    if !url.contains("/pull/") {
        return None;
    }
    let number = number_of(v.get("issue_url")?.as_str()?)?;
    let (author, author_id, bot) = author(v);
    let access = association(v.get("author_association"));
    Some((
        number,
        Found {
            source: format!("ic:{id}"),
            kind: PrFeedbackKind::Comment,
            author,
            author_id,
            bot,
            forge_bot: bot,
            access,
            write: false,
            verdict: None,
            path: None,
            line: None,
            text: text(v.get("body")),
            url,
            at: time(v.get("created_at")),
        },
    ))
}

/// A submitted review that says something: its summary with its verdict. A review without a summary
/// is only the frame of its line comments (they come on their own), pending ones are the author's
/// draft and dismissed ones were taken back.
pub fn review(v: &Value) -> Option<Found> {
    let id = id(v)?;
    let verdict = match v.get("state").and_then(Value::as_str)? {
        "APPROVED" => PrReviewVerdict::Approved,
        "CHANGES_REQUESTED" => PrReviewVerdict::ChangesRequested,
        "COMMENTED" => PrReviewVerdict::Commented,
        _ => return None,
    };
    let body = text(v.get("body"));
    if body.trim().is_empty() {
        return None;
    }
    let (author, author_id, bot) = author(v);
    let access = association(v.get("author_association"));
    Some(Found {
        source: format!("rv:{id}"),
        kind: PrFeedbackKind::Review,
        author,
        author_id,
        bot,
        forge_bot: bot,
        access,
        write: false,
        verdict: Some(verdict),
        path: None,
        line: None,
        text: body,
        url: text(v.get("html_url")),
        at: time(v.get("submitted_at")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automations::github::Reply;
    use serde_json::json;

    /// GitHub's permission check, scripted per login (`permission`, `role_name`); for any other
    /// login GitHub refuses to say.
    struct Permissions(&'static [(&'static str, &'static str, &'static str)]);

    impl Api for Permissions {
        async fn get(&self, path: &str, _etag: Option<&str>) -> Result<Reply, Fail> {
            let login = path
                .trim_end_matches("/permission")
                .rsplit('/')
                .next()
                .unwrap_or_default();
            match self.0.iter().find(|(l, ..)| *l == login) {
                Some((_, permission, role)) => Ok(Reply::Fresh {
                    body: json!({ "permission": permission, "role_name": role }),
                    etag: None,
                }),
                None => Err(Fail {
                    message: "Must have push access to view collaborator permission. (HTTP 403)"
                        .into(),
                    retry_at: None,
                }),
            }
        }

        fn skew(&self) -> Option<Millis> {
            None
        }
    }

    /// A comment in pull request #4's conversation by `login`, with GitHub's `association`.
    fn comment(id: u64, login: &str, association: &str) -> Found {
        let v = json!({
            "id": id,
            "html_url": format!("https://github.com/trust-lab/app/pull/4#issuecomment-{id}"),
            "issue_url": "https://api.github.com/repos/trust-lab/app/issues/4",
            "user": { "login": login, "type": if login.ends_with("[bot]") { "Bot" } else { "User" } },
            "author_association": association,
            "body": "Please rename this.",
            "created_at": "2026-12-17T10:00:00Z"
        });
        issue_comment(&v).expect("a pull request's comment").1
    }

    /// Trust is GitHub's permission check, never the association: an organization's member who may
    /// only read, and a collaborator who may only triage, are untrusted; write through a team, and
    /// maintain, are trusted; an author GitHub can't say for is untrusted. A bot is its list's.
    #[tokio::test]
    async fn trust_is_write_access_not_the_association() {
        let github = Permissions(&[
            ("mara", "read", "read"),
            ("rex", "read", "triage"),
            ("wade", "write", "write"),
            ("maya", "write", "maintain"),
        ]);
        let mut found = vec![
            comment(1, "mara", "MEMBER"),
            comment(2, "rex", "COLLABORATOR"),
            comment(3, "wade", "MEMBER"),
            comment(4, "maya", "COLLABORATOR"),
            comment(5, "erin", "OWNER"),
            comment(6, "lint[bot]", "NONE"),
        ];
        assert!(
            found.iter().all(|f| !f.write),
            "the association alone trusts nobody"
        );
        resolve_write(&github, "trust-lab/app", &mut found).await;
        let got: Vec<(&str, bool, Option<&str>)> = found
            .iter()
            .map(|f| (f.author.as_str(), f.write, f.access.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                ("mara", false, Some("member, read access")),
                ("rex", false, Some("collaborator, triage access")),
                ("wade", true, Some("member, write access")),
                ("maya", true, Some("collaborator, maintain access")),
                ("erin", false, Some("owner")),
                ("lint[bot]", false, Some("no association")),
            ]
        );
    }
}
