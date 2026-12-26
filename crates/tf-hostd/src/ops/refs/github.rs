//! References on GitHub, through `gh api graphql` (one call each): several numbers at once
//! (`issueOrPullRequest`, aliased per number), the open issues and pull requests the `#` picker
//! lists (`search`, type ISSUE: both kinds in one), an issue with its comments. Every answer
//! carries what a chip and a hover card show, a pull request's checks counted by state and its
//! review decision included; a picker's row only what the picker and a chip show ([`fields`]).
//!
//! gh exits 1 when GitHub reports an error next to data (a number that names nothing is a
//! `NOT_FOUND` at its alias) but prints the whole answer all the same: the data is read, and only
//! errors other than `NOT_FOUND` fail the call.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use tf_proto::{
    ApiError, ChecksSummary, ForgeComment, ForgeIssue, ForgeItem, ForgeItemKind, ForgeItemState,
    ForgeItemsParams, ForgeLabel, ForgeReview, Millis,
};

use super::{
    BODY_MAX, CALL_TIMEOUT, COMMENT_MAX, COMMENTS, clip_text, excerpt, images_in, repo_ref,
};
use crate::forge::Repo;
use crate::forge::cli::{gh, gh_failure};

/// What a chip and a hover card show of an issue or a pull request. A picker's rows go without the
/// description and the checks: for 30 of a busy repository's that was 97 % of the answer (470 KB)
/// and more than half of the time GitHub took. A hover card reads them with its own item.
fn fields(row: bool) -> String {
    const BOTH: &str = "number title url state createdAt updatedAt closedAt author { login } \
labels(first: 10) { nodes { name color } } assignees(first: 10) { nodes { login } } comments { totalCount }";
    const CHECKS: &str = "commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 1) { \
checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } }";
    let (body, checks) = if row { ("", "") } else { ("bodyText", CHECKS) };
    format!(
        "fragment F on IssueOrPullRequest {{ __typename \
... on Issue {{ {BOTH} stateReason {body} }} \
... on PullRequest {{ {BOTH} isDraft mergedAt headRefName baseRefName isCrossRepository reviewDecision {body} {checks} }} }}"
    )
}

/// `numbers` in one query, each under its own alias (`r12`).
pub(super) fn refs_query(numbers: &[u32]) -> String {
    let mut q = String::from(
        "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { nameWithOwner url",
    );
    for n in numbers {
        q.push_str(&format!(
            " r{n}: issueOrPullRequest(number: {n}) {{ ...F }}"
        ));
    }
    q.push_str(" } } ");
    q.push_str(&fields(false));
    q
}

/// The `#` picker's rows.
pub(super) fn list_query() -> String {
    format!(
        "query($q: String!, $n: Int!) {{ search(query: $q, type: ISSUE, first: $n) {{ nodes {{ ...F }} }} }} {}",
        fields(true)
    )
}

const ISSUE_QUERY: &str = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { nameWithOwner url viewerPermission \
issue(number: $number) { ...F body authorAssociation thread: comments(last: 50) { totalCount nodes { id author { login } authorAssociation createdAt body } } } } } ";

/// An issue's whole read, the app's request (30 s) with room to spare: the permission checks of its
/// members and collaborators get what the GraphQL read left of it, at most [`CHECKS_TIME`].
const ISSUE_TIME: Duration = Duration::from_secs(26);
const CHECKS_TIME: Duration = Duration::from_secs(8);

/// GitHub's search words for the `#` picker: the repository's open ones, the latest updated first,
/// narrowed by kind, assignee (`@me`), label and the user's words.
pub(super) fn search_words(repo: &Repo, p: &ForgeItemsParams) -> String {
    let mut q = format!("repo:{} is:open sort:updated-desc", repo.path);
    match p.kind {
        Some(ForgeItemKind::Issue) => q.push_str(" is:issue"),
        Some(ForgeItemKind::Pull) => q.push_str(" is:pr"),
        None => {}
    }
    if p.mine == Some(true) {
        q.push_str(" assignee:@me");
    }
    if let Some(label) = p
        .label
        .as_deref()
        .map(|l| l.replace('"', ""))
        .filter(|l| !l.trim().is_empty())
    {
        q.push_str(&format!(" label:\"{}\"", label.trim()));
    }
    if let Some(words) = p.query.as_deref().map(str::trim).filter(|w| !w.is_empty()) {
        q.push(' ');
        q.push_str(words);
    }
    q
}

/// `owner` and `name` of the repository.
fn owner_name(repo: &Repo) -> (&str, &str) {
    repo.path
        .split_once('/')
        .unwrap_or((repo.path.as_str(), ""))
}

/// One `gh api graphql`: its `data`, and the aliases (or fields) GitHub reported `NOT_FOUND`.
/// Strings go as raw fields (`-f`: never read from a file), numbers as typed ones.
async fn graphql(
    cwd: &Path,
    repo: &Repo,
    query: &str,
    strings: &[(&str, &str)],
    numbers: &[(&str, u32)],
) -> Result<(Value, Vec<String>), ApiError> {
    let mut args: Vec<String> = vec![
        "api".into(),
        "graphql".into(),
        "--hostname".into(),
        repo.host.clone(),
        "-f".into(),
        format!("query={query}"),
    ];
    for (k, v) in strings {
        args.push("-f".into());
        args.push(format!("{k}={v}"));
    }
    for (k, v) in numbers {
        args.push("-F".into());
        args.push(format!("{k}={v}"));
    }
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = gh(cwd, &argv, CALL_TIMEOUT).await?;
    let answer: Option<Value> = serde_json::from_slice(&out.stdout).ok();
    match answer {
        Some(v) if v.get("data").is_some_and(|d| !d.is_null()) => {
            let (missing, other) = errors_of(&v);
            if let Some(message) = other {
                return Err(ApiError::new("gh_error", message));
            }
            Ok((v["data"].clone(), missing))
        }
        Some(v) => Err(ApiError::new(
            "gh_error",
            errors_of(&v).1.unwrap_or_else(|| out.message()),
        )),
        None if out.ok() => Err(ApiError::new(
            "gh_error",
            "gh printed no answer from GitHub",
        )),
        None => Err(gh_failure(&out)),
    }
}

/// GraphQL `errors`: the last path element of each `NOT_FOUND`, and the first other error's message.
pub(super) fn errors_of(v: &Value) -> (Vec<String>, Option<String>) {
    let mut missing = Vec::new();
    let mut other = None;
    for e in v
        .get("errors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if e.get("type").and_then(Value::as_str) == Some("NOT_FOUND") {
            if let Some(last) = e
                .get("path")
                .and_then(Value::as_array)
                .and_then(|p| p.last())
                .and_then(Value::as_str)
            {
                missing.push(last.to_string());
            }
        } else if other.is_none() {
            other = Some(
                e.get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("GitHub refused the query")
                    .to_string(),
            );
        }
    }
    (missing, other)
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn time(v: &Value, key: &str) -> Option<Millis> {
    v.get(key)?
        .as_str()?
        .parse::<jiff::Timestamp>()
        .ok()
        .map(|t| t.as_millisecond())
        .filter(|ms| *ms > 0)
}

fn logins(v: Option<&Value>) -> Vec<String> {
    v.and_then(|c| c.get("nodes"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|n| text(n, "login"))
        .collect()
}

/// The counts of a head commit's check runs and commit statuses by state, as `gh.prStatus` counts
/// them: skipped, neutral and completed ones pass, cancelled ones fail. `None` without checks.
pub(super) fn checks_of(rollup: Option<&Value>) -> Option<ChecksSummary> {
    let contexts = rollup?.get("contexts")?;
    let mut s = ChecksSummary {
        passed: 0,
        failed: 0,
        pending: 0,
    };
    for list in ["checkRunCountsByState", "statusContextCountsByState"] {
        for e in contexts
            .get(list)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let n = e
                .get("count")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(u32::MAX as u64) as u32;
            match e.get("state").and_then(Value::as_str).unwrap_or("") {
                "SUCCESS" | "SKIPPED" | "NEUTRAL" | "COMPLETED" => s.passed += n,
                "FAILURE" | "ERROR" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
                | "STALE" | "CANCELLED" => s.failed += n,
                _ => s.pending += n,
            }
        }
    }
    (s.passed + s.failed + s.pending > 0).then_some(s)
}

fn review_of(decision: Option<&str>) -> Option<ForgeReview> {
    match decision? {
        "APPROVED" => Some(ForgeReview::Approved),
        "CHANGES_REQUESTED" => Some(ForgeReview::ChangesRequested),
        "REVIEW_REQUIRED" => Some(ForgeReview::Required),
        _ => None,
    }
}

/// An `Issue` or a `PullRequest` as [`fields`] reads it.
pub(super) fn parse_item(v: &Value) -> Option<ForgeItem> {
    let pull = match v.get("__typename").and_then(Value::as_str)? {
        "Issue" => false,
        "PullRequest" => true,
        _ => return None,
    };
    let number = u32::try_from(v.get("number")?.as_u64()?).ok()?;
    let state = match v.get("state").and_then(Value::as_str) {
        Some("MERGED") => ForgeItemState::Merged,
        Some("CLOSED") => ForgeItemState::Closed,
        _ => ForgeItemState::Open,
    };
    let state_reason = (state == ForgeItemState::Closed && !pull)
        .then(|| match v.get("stateReason").and_then(Value::as_str) {
            Some("COMPLETED") => Some("completed"),
            Some("NOT_PLANNED") => Some("notPlanned"),
            Some("DUPLICATE") => Some("duplicate"),
            _ => None,
        })
        .flatten()
        .map(str::to_string);
    let rollup = v
        .pointer("/commits/nodes/0/commit/statusCheckRollup")
        .filter(|r| !r.is_null());
    Some(ForgeItem {
        id: format!("#{number}"),
        kind: if pull {
            ForgeItemKind::Pull
        } else {
            ForgeItemKind::Issue
        },
        number,
        title: text(v, "title").unwrap_or_default(),
        state,
        draft: pull && v.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        state_reason,
        url: text(v, "url")?,
        author: v.get("author").and_then(|a| text(a, "login")),
        labels: v
            .pointer("/labels/nodes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|l| {
                Some(ForgeLabel {
                    name: text(l, "name")?,
                    color: text(l, "color"),
                })
            })
            .collect(),
        assignees: logins(v.get("assignees")),
        created_at: time(v, "createdAt"),
        updated_at: time(v, "updatedAt"),
        closed_at: time(v, "mergedAt").or_else(|| time(v, "closedAt")),
        comments: v
            .pointer("/comments/totalCount")
            .and_then(Value::as_u64)
            .map(|n| n.min(u32::MAX as u64) as u32),
        excerpt: v.get("bodyText").and_then(Value::as_str).and_then(excerpt),
        head_ref: pull.then(|| text(v, "headRefName")).flatten(),
        base_ref: pull.then(|| text(v, "baseRefName")).flatten(),
        cross_repo: pull
            && v.get("isCrossRepository")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        checks: if pull { checks_of(rollup) } else { None },
        review: if pull {
            review_of(v.get("reviewDecision").and_then(Value::as_str))
        } else {
            None
        },
        detailed: v.get("bodyText").is_some(),
    })
}

/// What `numbers` name in `repo`: an item, or `None` for nothing (GitHub's `NOT_FOUND`).
pub(super) async fn resolve(
    cwd: &Path,
    repo: &Repo,
    numbers: &[u32],
) -> Result<Vec<(u32, Option<ForgeItem>)>, ApiError> {
    let (owner, name) = owner_name(repo);
    let (data, _) = graphql(
        cwd,
        repo,
        &refs_query(numbers),
        &[("owner", owner), ("name", name)],
        &[],
    )
    .await?;
    Ok(resolved(&data, numbers))
}

/// The answer to [`refs_query`]: each number's item, `None` where its alias is null.
pub(super) fn resolved(data: &Value, numbers: &[u32]) -> Vec<(u32, Option<ForgeItem>)> {
    let repository = data.get("repository");
    numbers
        .iter()
        .map(|&n| {
            (
                n,
                repository
                    .and_then(|r| r.get(format!("r{n}")))
                    .and_then(parse_item),
            )
        })
        .collect()
}

/// The repository's open issues and pull requests the `#` picker lists (GitHub's search).
pub(super) async fn list(
    cwd: &Path,
    repo: &Repo,
    p: &ForgeItemsParams,
    limit: u32,
) -> Result<Vec<ForgeItem>, ApiError> {
    let words = search_words(repo, p);
    let (data, _) = graphql(
        cwd,
        repo,
        &list_query(),
        &[("q", &words)],
        &[("n", limit)],
    )
    .await?;
    Ok(data
        .pointer("/search/nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(parse_item)
        .collect())
}

/// Issue `number` with its description and comments; `not_found` for a number that is no issue (a
/// pull request's included). A member or a collaborator among its author and commenters is of the
/// team only once GitHub's permission check says they may push ([`confirm`]).
pub(super) async fn issue(cwd: &Path, repo: &Repo, number: u32) -> Result<ForgeIssue, ApiError> {
    let start = tokio::time::Instant::now();
    let (owner, name) = owner_name(repo);
    let (data, _) = graphql(
        cwd,
        repo,
        &format!("{ISSUE_QUERY}{}", fields(false)),
        &[("owner", owner), ("name", name)],
        &[("number", number)],
    )
    .await?;
    let mut issue = parse_issue(repo, &data).ok_or_else(|| {
        ApiError::new(
            "not_found",
            format!("#{number} is not an issue of {}", repo.display()),
        )
    })?;
    let logins = unconfirmed_logins(&issue);
    if !logins.is_empty() && crate::forge::viewer_pushes(&data["repository"]) {
        let deadline = (start + ISSUE_TIME).min(tokio::time::Instant::now() + CHECKS_TIME);
        confirm(
            &mut issue,
            &crate::forge::github_writers(repo, &logins, deadline).await,
        );
    }
    Ok(issue)
}

/// An author's role: GitHub's association (`authorAssociation`) where the answer has one, a
/// member or a collaborator unconfirmed ([`crate::forge::github_role`]).
fn role(v: &Value) -> Option<tf_proto::ForgeRole> {
    v.get("authorAssociation").and_then(Value::as_str).map(crate::forge::github_role)
}

/// The issue's author and commenters whose write access decides their role: its members and
/// collaborators ([`crate::forge::unconfirmed`]).
pub(super) fn unconfirmed_logins(issue: &ForgeIssue) -> Vec<String> {
    let author = (issue.item.author.as_deref(), issue.author_role);
    let comments = issue.comments.iter().map(|c| (c.author.as_deref(), c.role));
    std::iter::once(author)
        .chain(comments)
        .filter_map(|(login, role)| match (login, role) {
            (Some(l), Some(r)) if crate::forge::unconfirmed(r) => Some(l.to_string()),
            _ => None,
        })
        .collect()
}

/// Roles once `writers` (lowercase logins GitHub says may push) is known: a member or a
/// collaborator among them is of the team, the others stay unconfirmed.
pub(super) fn confirm(issue: &mut ForgeIssue, writers: &HashSet<String>) {
    let confirmed = |r: tf_proto::ForgeRole, login: Option<&str>| {
        let write = login.is_some_and(|l| writers.contains(&l.to_ascii_lowercase()));
        crate::forge::with_write(r, write)
    };
    if let Some(r) = issue.author_role {
        issue.author_role = Some(confirmed(r, issue.item.author.as_deref()));
    }
    for c in &mut issue.comments {
        if let Some(r) = c.role {
            c.role = Some(confirmed(r, c.author.as_deref()));
        }
    }
}

/// The answer to `ISSUE_QUERY`.
pub(super) fn parse_issue(repo: &Repo, data: &Value) -> Option<ForgeIssue> {
    let v = data.pointer("/repository/issue").filter(|i| !i.is_null())?;
    let item = parse_item(v)?;
    let (body, mut cut) = clip_text(
        v.get("body").and_then(Value::as_str).unwrap_or(""),
        BODY_MAX,
    );
    let total = v
        .pointer("/thread/totalCount")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let nodes: Vec<&Value> = v
        .pointer("/thread/nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .collect();
    let shown = &nodes[nodes.len().saturating_sub(COMMENTS)..];
    let comments: Vec<ForgeComment> = shown
        .iter()
        .map(|c| {
            let raw = c.get("body").and_then(Value::as_str).unwrap_or("");
            let (body, clipped) = clip_text(raw, COMMENT_MAX);
            cut |= clipped;
            ForgeComment {
                // The node id: what the REST API calls `node_id` (PR feedback's issue watch).
                id: c.get("id").and_then(Value::as_str).map(str::to_string),
                rev: Some(crate::prfeedback::issues::rev(raw)),
                author: c.get("author").and_then(|a| text(a, "login")),
                role: role(c),
                at: time(c, "createdAt"),
                body,
            }
        })
        .collect();
    let mut images = images_in(&body, repo);
    for c in &comments {
        for i in images_in(&c.body, repo) {
            if !images.contains(&i) {
                images.push(i);
            }
        }
    }
    images.truncate(super::IMAGES);
    Some(ForgeIssue {
        repo: repo_ref(repo),
        more_comments: total.saturating_sub(comments.len()) as u32,
        author_role: role(v),
        item,
        body,
        comments,
        images,
        cut,
        read_at: None,
    })
}
