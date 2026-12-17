//! Suggest work's GitHub part: one `gh api graphql` read of the repository's issues labelled for
//! agents (labels whose name says so, `good first issue`, `help wanted`), its open issues that went
//! quiet, the signed-in account's open pull requests with their head's checks and mergeability,
//! and the default branch's head with its checks. A label for agents whose name holds no "agent"
//! (`ai-ok`, `copilot-ready`) is found among the repository's labels and read by a second search.
//!
//! Each issue comes with its author's association and its last comment's; a quiet one also with
//! who put its labels on it (`LabeledEvent`s), so one only an outsider opened and left is no work.
//! A member or a collaborator is of the team, and a label someone put on a quiet issue counts, only
//! once GitHub's permission check says they may push ([`confirm`]); a triage label never counts.
//! A check's log link is kept only on GitHub's own host.
//!
//! The first read is the answer: the second only adds to it, given what is left of the forge's
//! time, and is not asked without enough. gh exits 1 when GitHub reports an error beside data (a
//! label the query names that the repository lacks is `null`, a `NOT_FOUND`); the answer is read
//! whenever it holds `data`, any other error named as what it left out. A `null` repository is no
//! answer.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use tf_proto::{ApiError, Millis, SuggestionQuote};
use tokio::time::Instant;

use super::todos::{clip, one_line};
use super::{Check, Ci, ForgeScan, Issue, Pull, QUOTE_MAX, agentish, triage};
use crate::forge::cli::{gh, gh_failure};
use crate::forge::{Repo, github_role, own_link, unconfirmed, viewer_pushes, with_write};

const CALL_TIMEOUT: Duration = Duration::from_secs(20);

/// A check's fields, in a commit's `statusCheckRollup`.
const CHECKS: &str = "statusCheckRollup { state contexts(first: 40) { totalCount nodes { __typename \
... on CheckRun { name conclusion status detailsUrl checkSuite { workflowRun { workflow { name } } } } \
... on StatusContext { context state targetUrl } } } }";

/// What an issue brings: its facts, its author's association, labels, last comment and whether a
/// pull request closes it.
const ISSUE_FRAGMENT: &str = "fragment I on Issue { number title url createdAt updatedAt author { login } authorAssociation assignees(first: 5) { nodes { login } } \
labels(first: 10) { nodes { name } } comments(last: 1) { totalCount nodes { author { login } authorAssociation createdAt bodyText } } \
closedByPullRequestsReferences(first: 1) { totalCount } }";

/// Who put a quiet issue's labels on it.
const QUIET_FRAGMENT: &str = "fragment Q on Issue { timelineItems(itemTypes: [LABELED_EVENT], last: 10) { nodes { ... on LabeledEvent { actor { __typename login } label { name } } } } }";

/// The whole read: `$stale` and `$mine` are GitHub search words ([`stale_words`], [`mine_words`]).
pub(super) fn query() -> String {
    let issues = "issues(first: 8, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...I } }";
    format!(
        "query($owner: String!, $name: String!, $mine: String!, $stale: String!) {{ viewer {{ login }} \
repository(owner: $owner, name: $name) {{ nameWithOwner url viewerPermission \
defaultBranchRef {{ name target {{ ... on Commit {{ oid abbreviatedOid messageHeadline committedDate url {CHECKS} }} }} }} \
labels(first: 100) {{ nodes {{ name }} }} \
agents: labels(first: 10, query: \"agent\") {{ nodes {{ name {issues} }} }} \
goodFirst: label(name: \"good first issue\") {{ name {issues} }} \
helpWanted: label(name: \"help wanted\") {{ name {issues} }} }} \
stale: search(query: $stale, type: ISSUE, first: 10) {{ nodes {{ ...I ...Q }} }} \
mine: search(query: $mine, type: ISSUE, first: 15) {{ nodes {{ ...P }} }} }} {ISSUE_FRAGMENT} {QUIET_FRAGMENT} \
fragment P on PullRequest {{ number title url isDraft createdAt updatedAt headRefName baseRefName isCrossRepository mergeable \
commits(last: 1) {{ nodes {{ commit {{ oid abbreviatedOid {CHECKS} }} }} }} }}"
    )
}

/// Open issues untouched since `before` (`YYYY-MM-DD`), the most recently quiet first.
pub(super) fn stale_words(repo: &Repo, before: &str) -> String {
    format!("repo:{} is:issue is:open updated:<{before} sort:updated-desc", repo.path)
}

/// The signed-in account's open pull requests, the latest updated first.
pub(super) fn mine_words(repo: &Repo) -> String {
    format!("repo:{} is:pr is:open author:@me sort:updated-desc", repo.path)
}

/// Open issues with any of `labels` (GitHub's `label:"a","b"` is either), the latest updated first.
pub(super) fn labelled_words(repo: &Repo, labels: &[String]) -> String {
    let list: Vec<String> = labels.iter().map(|l| format!("\"{}\"", l.replace('"', ""))).collect();
    format!("repo:{} is:issue is:open label:{} sort:updated-desc", repo.path, list.join(","))
}

/// Issues with the labels for agents [`query`] could not name ([`labelled_words`] in `$q`).
pub(super) fn labelled_query() -> String {
    format!("query($q: String!) {{ search(query: $q, type: ISSUE, first: 8) {{ nodes {{ ...I }} }} }} {ISSUE_FRAGMENT}")
}

/// The repository's labels for agents that the `agents` read (names holding "agent") missed.
pub(super) fn missed_labels(data: &Value) -> Vec<String> {
    let read: Vec<String> = nodes(&data["repository"], "/agents/nodes").filter_map(|l| text(l, "name")).collect();
    nodes(&data["repository"], "/labels/nodes")
        .filter_map(|l| text(l, "name"))
        .filter(|n| agentish(n) && !read.iter().any(|r| r.eq_ignore_ascii_case(n)))
        .take(5)
        .collect()
}

pub(super) async fn read(cwd: &Path, repo: &Repo, stale_before: &str, deadline: Instant) -> Result<ForgeScan, ApiError> {
    read_with(
        repo,
        stale_before,
        deadline,
        |query: String, vars: Vec<(&'static str, String)>, timeout: Duration| async move { graphql(cwd, repo, &query, &vars, timeout).await },
        |logins: Vec<String>, until: Instant| async move { crate::forge::github_writers(repo, &logins, until).await },
    )
    .await
}

/// [`read`] with `call` answering each GraphQL read (its query, its variables, the time it may
/// take) and `writers` the permission checks (the logins asked, until when; who may push);
/// tests answer from recorded JSON.
pub(super) async fn read_with<F, Fut, W, WFut>(repo: &Repo, stale_before: &str, deadline: Instant, call: F, writers: W) -> Result<ForgeScan, ApiError>
where
    F: Fn(String, Vec<(&'static str, String)>, Duration) -> Fut,
    Fut: Future<Output = Result<Answer, ApiError>>,
    W: Fn(Vec<String>, Instant) -> WFut,
    WFut: Future<Output = HashSet<String>>,
{
    let (owner, name) = repo.path.split_once('/').unwrap_or((repo.path.as_str(), ""));
    let vars = vec![("owner", owner.to_string()), ("name", name.to_string()), ("mine", mine_words(repo)), ("stale", stale_words(repo, stale_before))];
    let first = call(query(), vars, CALL_TIMEOUT).await?;
    if first.data.get("repository").is_none_or(Value::is_null) {
        let why = first.error.or(first.missing).unwrap_or_else(|| format!("GitHub answered nothing about {}", repo.path));
        return Err(ApiError::new("gh_error", why));
    }
    let mut scan = parse(&first.data, repo);
    scan.partial = first.error;
    let missed = missed_labels(&first.data);
    if !missed.is_empty() {
        // The first read stands: the second only adds the issues of the labels it couldn't name.
        let more = match super::time_left(deadline, CALL_TIMEOUT) {
            Some(t) => call(labelled_query(), vec![("q", labelled_words(repo, &missed))], t).await,
            None => Err(ApiError::new("timeout", "no time was left to ask GitHub")),
        };
        match more {
            Ok(more) => {
                for i in nodes(&more.data, "/search/nodes").filter_map(issue) {
                    if let Some(l) = i.labels.iter().find(|l| missed.iter().any(|m| m.eq_ignore_ascii_case(l))).cloned()
                        && !scan.agents.iter().any(|(_, x)| x.number == i.number)
                    {
                        scan.agents.push((l, i));
                    }
                }
                scan.partial = scan.partial.or(more.error);
            }
            Err(e) => {
                scan.partial.get_or_insert_with(|| format!("the issues labelled {} weren't read ({})", missed.join(", "), one_line(&e.message)));
            }
        }
    }
    // Who may push, asked only when GitHub answers that to the signed-in account and time is left.
    let logins = to_confirm(&scan);
    let found = if !logins.is_empty() && viewer_pushes(&first.data["repository"]) && super::time_left(deadline, CALL_TIMEOUT).is_some() {
        writers(logins, deadline).await
    } else {
        HashSet::new()
    };
    confirm(&mut scan, &found);
    Ok(scan)
}

/// The scan's issues, each once per list it is in.
fn issues_mut(scan: &mut ForgeScan) -> impl Iterator<Item = &mut Issue> {
    scan.agents.iter_mut().map(|(_, i)| i).chain(scan.welcome.iter_mut().map(|(_, i)| i)).chain(scan.quiet.iter_mut())
}

/// The logins whose write access decides a role or a label ([`confirm`]): the issues' authors and
/// last commenters who are members or collaborators, the quiet issues' labellers.
pub(super) fn to_confirm(scan: &ForgeScan) -> Vec<String> {
    let issues = scan.agents.iter().map(|(_, i)| i).chain(scan.welcome.iter().map(|(_, i)| i)).chain(&scan.quiet);
    let mut out = Vec::new();
    for i in issues {
        if i.author_role.is_some_and(unconfirmed) {
            out.extend(i.author.clone());
        }
        if let Some(q) = &i.last
            && q.role.is_some_and(unconfirmed)
        {
            out.extend(q.author.clone());
        }
        out.extend(i.labellers.iter().cloned());
    }
    out
}

/// Roles and labels once `writers` (lowercase logins GitHub's permission check says may push) is
/// known: a member or a collaborator among them is of the team (else stays unconfirmed, outside
/// it), and a quiet issue one of them labelled is labelled by the team.
pub(super) fn confirm(scan: &mut ForgeScan, writers: &HashSet<String>) {
    let may = |login: Option<&String>| login.is_some_and(|l| writers.contains(&l.to_ascii_lowercase()));
    for i in issues_mut(scan) {
        i.author_role = i.author_role.map(|r| with_write(r, may(i.author.as_ref())));
        if let Some(q) = i.last.as_mut() {
            q.role = q.role.map(|r| with_write(r, may(q.author.as_ref())));
        }
        i.labelled_by_team = i.labellers.iter().any(|l| writers.contains(l));
    }
}

/// One GraphQL answer: its `data`, the first error GitHub reported beside it (`error`: the field it
/// names left `null`), and the first `NOT_FOUND` (a field that names nothing, left `null` too).
#[derive(Debug, Clone)]
pub(super) struct Answer {
    pub data: Value,
    pub error: Option<String>,
    pub missing: Option<String>,
}

/// What gh printed, read as GitHub's answer: whenever it holds `data`; else its first error.
pub(super) fn answer(v: Value) -> Result<Answer, Option<String>> {
    if v.get("data").is_none_or(Value::is_null) {
        return Err(first_error(&v).or_else(|| not_found(&v)));
    }
    Ok(Answer { error: first_error(&v), missing: not_found(&v), data: v["data"].clone() })
}

/// One `gh api graphql` with string variables, within `timeout`: GitHub's [`answer`].
async fn graphql(cwd: &Path, repo: &Repo, query: &str, vars: &[(&str, String)], timeout: Duration) -> Result<Answer, ApiError> {
    let mut args: Vec<String> = vec!["api".into(), "graphql".into(), "--hostname".into(), repo.host.clone(), "-f".into(), format!("query={query}")];
    for (k, v) in vars {
        args.push("-f".into());
        args.push(format!("{k}={v}"));
    }
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = gh(cwd, &argv, timeout).await?;
    match serde_json::from_slice::<Value>(&out.stdout).ok().map(answer) {
        Some(Ok(a)) => Ok(a),
        Some(Err(why)) => Err(ApiError::new("gh_error", why.unwrap_or_else(|| out.message()))),
        None if out.ok() => Err(ApiError::new("gh_error", "gh printed no answer from GitHub")),
        None => Err(gh_failure(&out)),
    }
}

/// The first `NOT_FOUND` error's words.
fn not_found(v: &Value) -> Option<String> {
    let e = v.get("errors")?.as_array()?.iter().find(|e| e.get("type").and_then(Value::as_str) == Some("NOT_FOUND"))?;
    e.get("message").and_then(Value::as_str).map(str::to_string)
}

/// The first GraphQL error that is not a `NOT_FOUND` (which leaves its field `null`).
fn first_error(v: &Value) -> Option<String> {
    v.get("errors")?.as_array()?.iter().find(|e| e.get("type").and_then(Value::as_str) != Some("NOT_FOUND")).map(|e| {
        let message = e.get("message").and_then(Value::as_str).unwrap_or("GitHub refused the query");
        // A rate limit keeps GitHub's type in the words the caller reads.
        match e.get("type").and_then(Value::as_str) {
            Some("RATE_LIMITED") if !message.to_lowercase().contains("rate limit") => format!("rate limit: {message}"),
            _ => message.to_string(),
        }
    })
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

fn time(v: &Value, key: &str) -> Option<Millis> {
    v.get(key)?.as_str()?.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond()).filter(|ms| *ms > 0)
}

fn nodes<'a>(v: &'a Value, pointer: &str) -> impl Iterator<Item = &'a Value> {
    v.pointer(pointer).and_then(Value::as_array).into_iter().flatten()
}

/// An author's role: GitHub's association, when the answer has it.
fn role(v: &Value) -> Option<tf_proto::ForgeRole> {
    v.get("authorAssociation").and_then(Value::as_str).map(github_role)
}

/// Who put a label the issue still has on it (its `LabeledEvent`s): people (no bot) other than
/// its author, and a label that takes the issue on, not one that sorts it ([`triage`]), lowercase.
/// Labelling takes only triage access, which a team's automation and people outside it may have:
/// one of them counts once GitHub says they may push ([`confirm`]).
fn labellers(v: &Value, labels: &[String], author: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = nodes(v, "/timelineItems/nodes")
        .filter_map(|e| {
            let login = e.pointer("/actor/login").and_then(Value::as_str).unwrap_or("");
            let label = e.pointer("/label/name").and_then(Value::as_str).unwrap_or("");
            let counts = e.pointer("/actor/__typename").and_then(Value::as_str) == Some("User")
                && !login.is_empty()
                && !login.ends_with("[bot]")
                && author.is_none_or(|a| !a.eq_ignore_ascii_case(login))
                && labels.iter().any(|l| l.eq_ignore_ascii_case(label))
                && !triage(label);
            counts.then(|| login.to_ascii_lowercase())
        })
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

fn issue(v: &Value) -> Option<Issue> {
    let number = u32::try_from(v.get("number")?.as_u64()?).ok()?;
    let last = v.pointer("/comments/nodes/0").and_then(|c| {
        let body = one_line(c.get("bodyText").and_then(Value::as_str).unwrap_or(""));
        (!body.is_empty()).then(|| SuggestionQuote {
            author: c.get("author").and_then(|a| text(a, "login")),
            role: role(c),
            at: time(c, "createdAt"),
            text: clip(&body, QUOTE_MAX),
        })
    });
    let author = v.get("author").and_then(|a| text(a, "login"));
    let labels: Vec<String> = nodes(v, "/labels/nodes").filter_map(|l| text(l, "name")).collect();
    Some(Issue {
        number,
        title: one_line(&text(v, "title").unwrap_or_default()),
        url: text(v, "url")?,
        created: time(v, "createdAt"),
        updated: time(v, "updatedAt"),
        assignees: nodes(v, "/assignees/nodes").filter_map(|a| text(a, "login")).collect(),
        labellers: labellers(v, &labels, author.as_deref()),
        // Once the labellers' access is known ([`confirm`]).
        labelled_by_team: false,
        labels,
        comments: v.pointer("/comments/totalCount").and_then(Value::as_u64).unwrap_or(0).min(u32::MAX as u64) as u32,
        last,
        linked: v.pointer("/closedByPullRequestsReferences/totalCount").and_then(Value::as_u64).unwrap_or(0) > 0,
        author_role: role(v),
        author,
        author_id: None,
    })
}

/// A commit's checks that failed, and how many it has: check runs that ended in failure, a time
/// out, a cancel or a startup failure (or wait for an action), commit statuses that failed or erred.
/// A log link stays only when it is on `repo`'s own host ([`own_link`]): any app may name any.
fn failing(rollup: Option<&Value>, repo: &Repo) -> (Vec<Check>, u32) {
    let Some(r) = rollup.filter(|r| !r.is_null()) else { return (Vec::new(), 0) };
    let total = r.pointer("/contexts/totalCount").and_then(Value::as_u64).unwrap_or(0).min(u32::MAX as u64) as u32;
    let mut out = Vec::new();
    for c in nodes(r, "/contexts/nodes") {
        let failed = match c.get("__typename").and_then(Value::as_str) {
            Some("CheckRun") => matches!(
                c.get("conclusion").and_then(Value::as_str),
                Some("FAILURE" | "TIMED_OUT" | "CANCELLED" | "STARTUP_FAILURE" | "ACTION_REQUIRED" | "STALE")
            ),
            Some("StatusContext") => matches!(c.get("state").and_then(Value::as_str), Some("FAILURE" | "ERROR")),
            _ => false,
        };
        if !failed {
            continue;
        }
        let (name, url) = match c.get("__typename").and_then(Value::as_str) {
            Some("CheckRun") => (text(c, "name"), text(c, "detailsUrl")),
            _ => (text(c, "context"), text(c, "targetUrl")),
        };
        let Some(name) = name else { continue };
        let workflow = c.pointer("/checkSuite/workflowRun/workflow/name").and_then(Value::as_str).map(one_line).filter(|w| !w.is_empty());
        // The same check of several runs (a matrix re-run) once.
        if out.iter().any(|x: &Check| x.name == name && x.workflow == workflow) {
            continue;
        }
        out.push(Check { name: clip(&one_line(&name), 100), workflow: workflow.map(|w| clip(&w, 80)), url: url.and_then(|u| own_link(&u, repo)) });
    }
    (out, total)
}

fn red(rollup: Option<&Value>) -> bool {
    matches!(rollup.and_then(|r| r.get("state")).and_then(Value::as_str), Some("FAILURE" | "ERROR"))
}

fn pull(v: &Value, repo: &Repo) -> Option<Pull> {
    let number = u32::try_from(v.get("number")?.as_u64()?).ok()?;
    let commit = v.pointer("/commits/nodes/0/commit");
    let rollup = commit.and_then(|c| c.get("statusCheckRollup")).filter(|r| !r.is_null());
    let (failing, total) = failing(rollup, repo);
    Some(Pull {
        number,
        title: one_line(&text(v, "title").unwrap_or_default()),
        url: text(v, "url")?,
        draft: v.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        updated: time(v, "updatedAt"),
        head: text(v, "headRefName").unwrap_or_default(),
        base: text(v, "baseRefName").unwrap_or_default(),
        cross_repo: v.get("isCrossRepository").and_then(Value::as_bool).unwrap_or(false),
        conflicts: v.get("mergeable").and_then(Value::as_str) == Some("CONFLICTING"),
        failing_state: red(rollup) || !failing.is_empty(),
        failing,
        checks_total: total,
        short: commit.and_then(|c| text(c, "abbreviatedOid")),
    })
}

/// The answer to [`query`] about `on`.
pub(super) fn parse(data: &Value, on: &Repo) -> ForgeScan {
    let repo = &data["repository"];
    let mut scan = ForgeScan { me: data.pointer("/viewer/login").and_then(Value::as_str).map(str::to_string), ..ForgeScan::default() };
    if let Some(def) = repo.get("defaultBranchRef").filter(|d| !d.is_null()) {
        scan.default_branch = text(def, "name");
        let target = &def["target"];
        let rollup = target.get("statusCheckRollup").filter(|r| !r.is_null());
        if let (Some(branch), Some(sha), Some(short)) = (text(def, "name"), text(target, "oid"), text(target, "abbreviatedOid")) {
            scan.ci_read = rollup.is_some();
            if red(rollup) {
                let (failing, total) = failing(rollup, on);
                scan.ci = Some(Ci {
                    branch,
                    sha,
                    short,
                    headline: clip(&one_line(&text(target, "messageHeadline").unwrap_or_default()), 160),
                    url: text(target, "url"),
                    at: time(target, "committedDate"),
                    failing,
                    total,
                });
            }
        }
    }
    for l in nodes(repo, "/agents/nodes") {
        let Some(name) = text(l, "name") else { continue };
        if !agentish(&name) {
            continue;
        }
        scan.agents.extend(nodes(l, "/issues/nodes").filter_map(issue).map(|i| (name.clone(), i)));
    }
    for key in ["goodFirst", "helpWanted"] {
        let l = &repo[key];
        let Some(name) = text(l, "name") else { continue };
        scan.welcome.extend(nodes(l, "/issues/nodes").filter_map(issue).map(|i| (name.clone(), i)));
    }
    scan.quiet = nodes(data, "/stale/nodes").filter_map(issue).collect();
    scan.pulls = nodes(data, "/mine/nodes").filter_map(|p| pull(p, on)).collect();
    scan
}
