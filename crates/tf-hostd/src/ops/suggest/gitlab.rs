//! Suggest work's GitLab part, through `glab api` (GitLab's REST): the project (its default
//! branch), the signed-in account, issues labelled for agents (the project's labels whose name
//! says so, `good first issue`, `help wanted`) and those that went quiet, the account's open merge
//! requests; then each merge request's newest pipelines (its own read, so one outside the
//! project's latest still counts: its head commit's or its merged result's newest) and the default
//! branch's newest pipeline. Then what refines that: the jobs of the pipelines that failed, the
//! last note of each issue that may be suggested and who put the quiet ones' labels on them
//! (`resource_label_events`), and last whether the authors and labellers have a role in the
//! project (`members/all`, one read): a quiet issue no Developer, Maintainer or Owner opened or
//! labelled (a triage label aside) is no work.
//! At most [`AT_ONCE`] reads run at a time, each given what is left of the forge's time when it
//! starts and none started without enough. A read that fails or can't start leaves its part out
//! (unread roles leave the quiet issues out; a missing list or pipeline is named in
//! `ForgeScan::partial`); the project read failing fails the whole part. A job's log link is kept
//! only on the project's own host.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use futures::{StreamExt, stream};
use serde_json::Value;
use tf_proto::{ApiError, ForgeRole, Millis, SuggestionQuote};
use tokio::time::Instant;

use super::todos::{clip, one_line};
use super::{Check, Ci, ForgeScan, Issue, Pull, QUOTE_MAX, agentish, triage};
use crate::forge::gitlab::{api, encode, member_roles, members_path};
use crate::forge::{Repo, own_link};

const CALL_TIMEOUT: Duration = Duration::from_secs(15);
/// Reads running at once.
const AT_ONCE: usize = 6;
/// A merge request's newest pipelines read (the newest for its head or merged result among them).
const MR_PIPELINES: u32 = 5;
/// Issues read per label, and quiet ones.
const PER_LABEL: u32 = 8;
const QUIET: u32 = 10;
/// Agent labels read at most.
const AGENT_LABELS: usize = 3;
/// Failing pipelines whose jobs are read.
const FAILED_PIPELINES: usize = 4;
/// Issues whose last note is read.
const NOTES: usize = 6;

/// The welcoming labels GitLab projects use, as GitHub names them.
const WELCOME: &[&str] = &["good first issue", "help wanted"];

fn s(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

fn time(v: &Value, key: &str) -> Option<Millis> {
    v.get(key)?.as_str()?.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond()).filter(|ms| *ms > 0)
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}

pub(super) fn issue(v: &Value) -> Option<Issue> {
    let number = u32::try_from(v.get("iid")?.as_u64()?).ok()?;
    Some(Issue {
        author: v.get("author").and_then(|a| s(a, "username")),
        author_id: v.pointer("/author/id").and_then(Value::as_u64),
        // Read last, with the members (`read_with`).
        author_role: None,
        // GitLab names who labelled it by user id ([`labellers`]).
        labellers: Vec::new(),
        labelled_by_team: false,
        number,
        title: one_line(&s(v, "title").unwrap_or_default()),
        url: s(v, "web_url")?,
        created: time(v, "created_at"),
        updated: time(v, "updated_at"),
        assignees: list(&v["assignees"]).iter().filter_map(|a| s(a, "username")).collect(),
        labels: list(&v["labels"])
            .iter()
            .filter_map(|l| l.as_str().map(str::to_string).or_else(|| s(l, "name")))
            .collect(),
        comments: v.get("user_notes_count").and_then(Value::as_u64).unwrap_or(0).min(u32::MAX as u64) as u32,
        last: None,
        linked: v.get("merge_requests_count").and_then(Value::as_u64).unwrap_or(0) > 0,
    })
}

/// A merge request of the list; its pipeline's verdict comes from [`mr_pipeline`].
pub(super) fn pull(v: &Value) -> Option<Pull> {
    let number = u32::try_from(v.get("iid")?.as_u64()?).ok()?;
    let sha = s(v, "sha");
    Some(Pull {
        number,
        title: one_line(&s(v, "title").unwrap_or_default()),
        url: s(v, "web_url")?,
        draft: v.get("draft").or_else(|| v.get("work_in_progress")).and_then(Value::as_bool).unwrap_or(false),
        updated: time(v, "updated_at"),
        head: s(v, "source_branch").unwrap_or_default(),
        base: s(v, "target_branch").unwrap_or_default(),
        cross_repo: matches!((v.get("source_project_id"), v.get("target_project_id")), (Some(a), Some(b)) if a != b),
        conflicts: v.get("has_conflicts").and_then(Value::as_bool).unwrap_or(false)
            || s(v, "detailed_merge_status").as_deref() == Some("conflict"),
        failing_state: false,
        failing: Vec::new(),
        checks_total: 0,
        short: sha.map(|x| x.chars().take(8).collect()),
    })
}

/// Merge request `iid`'s newest pipeline among its own (`pipelines`, newest first): one that ran for
/// its head commit `sha`, or for its merged result (`refs/merge-requests/<iid>/merge`, a commit of
/// its own).
pub(super) fn mr_pipeline<'a>(pipelines: &'a Value, iid: u32, sha: &str) -> Option<&'a Value> {
    let merged = format!("refs/merge-requests/{iid}/merge");
    list(pipelines).iter().find(|p| {
        (!sha.is_empty() && p.get("sha").and_then(Value::as_str).is_some_and(|x| x.starts_with(sha)))
            || p.get("ref").and_then(Value::as_str) == Some(merged.as_str())
    })
}

fn failed(pipeline: &Value) -> bool {
    pipeline.get("status").and_then(Value::as_str) == Some("failed")
}

/// A failed pipeline's jobs that failed for real (an allowed failure doesn't count), each once; a
/// log link only on `repo`'s own host.
pub(super) fn failed_jobs(jobs: &Value, repo: &Repo) -> Vec<Check> {
    let mut out: Vec<Check> = Vec::new();
    for j in list(jobs) {
        if j.get("status").and_then(Value::as_str) != Some("failed") || j.get("allow_failure").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(name) = s(j, "name") else { continue };
        if out.iter().any(|c| c.name == name) {
            continue;
        }
        out.push(Check {
            name: clip(&one_line(&name), 100),
            workflow: s(j, "stage").map(|w| clip(&one_line(&w), 80)),
            url: s(j, "web_url").and_then(|u| own_link(&u, repo)),
        });
    }
    out
}

/// An issue's last note that someone wrote (system notes left out), newest first in `notes`, and
/// its author's user id (their role is read with the members).
pub(super) fn last_note(notes: &Value) -> Option<(SuggestionQuote, Option<u64>)> {
    list(notes).iter().filter(|n| n.get("system").and_then(Value::as_bool) != Some(true)).find_map(|n| {
        let body = one_line(n.get("body").and_then(Value::as_str).unwrap_or(""));
        (!body.is_empty()).then(|| {
            let quote = SuggestionQuote { author: n.get("author").and_then(|a| s(a, "username")), role: None, at: time(n, "created_at"), text: clip(&body, QUOTE_MAX) };
            (quote, n.pointer("/author/id").and_then(Value::as_u64))
        })
    })
}

/// A project's bot (an access token's user, a service account), whatever its role: its labels are
/// automation's, not the team's.
fn bot(user: &Value) -> bool {
    let name = user.get("username").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    let token_user = ["project_", "group_"].iter().any(|p| name.strip_prefix(p).is_some_and(|rest| rest.split('_').nth(1) == Some("bot")));
    user.get("bot").and_then(Value::as_bool) == Some(true)
        || token_user
        || name.starts_with("service_account")
        || name.ends_with("[bot]")
        || name.ends_with("-bot")
        || name.ends_with("_bot")
}

/// The users who added a label the issue still has (its `resource_label_events`), other than its
/// author and no bot, a label that takes the issue on rather than sorts it ([`triage`]): whether one
/// of them is a Developer or more decides whether the team labelled it.
pub(super) fn labellers(events: &Value, issue: &Issue) -> Vec<u64> {
    list(events)
        .iter()
        .filter(|e| e.get("action").and_then(Value::as_str) == Some("add"))
        .filter(|e| {
            e.pointer("/label/name").and_then(Value::as_str).is_some_and(|l| !triage(l) && issue.labels.iter().any(|x| x.eq_ignore_ascii_case(l)))
        })
        .filter(|e| !bot(&e["user"]))
        .filter_map(|e| e.pointer("/user/id").and_then(Value::as_u64))
        .filter(|id| Some(*id) != issue.author_id)
        .collect()
}

pub(super) async fn read(cwd: &Path, repo: &Repo, stale_before: &str, deadline: Instant) -> Result<ForgeScan, ApiError> {
    let host = repo.host.as_str();
    read_with(repo, stale_before, deadline, |path: String, timeout: Duration| async move { api(cwd, host, &path, timeout).await }).await
}

/// `paths` read at most [`AT_ONCE`] at a time, the answers in their order: each read is given what
/// is left of the forge's time when it starts, and none starts without enough.
async fn wave<F, Fut>(get: &F, paths: Vec<String>, deadline: Instant) -> Vec<Result<Value, ApiError>>
where
    F: Fn(String, Duration) -> Fut,
    Fut: Future<Output = Result<Value, ApiError>>,
{
    stream::iter(paths)
        .map(|path| async move {
            match super::time_left(deadline, CALL_TIMEOUT) {
                Some(t) => get(path, t).await,
                None => Err(ApiError::new("timeout", "no time was left to ask GitLab")),
            }
        })
        .buffered(AT_ONCE)
        .collect()
        .await
}

/// The first part of the answer that is missing, in words.
fn note(missing: &mut Option<String>, what: &str, e: &ApiError) {
    missing.get_or_insert_with(|| format!("{what} weren't read ({})", one_line(&e.message)));
}

/// [`read`] with `get` answering each REST path within the time it is given (tests answer from
/// recorded JSON).
pub(super) async fn read_with<F, Fut>(repo: &Repo, stale_before: &str, deadline: Instant, get: F) -> Result<ForgeScan, ApiError>
where
    F: Fn(String, Duration) -> Fut,
    Fut: Future<Output = Result<Value, ApiError>>,
{
    let p = format!("projects/{}", repo.project_id());
    let get = &get;
    let mut missing: Option<String> = None;

    // First: what everything else follows from.
    let quiet_since = encode(&format!("{stale_before}T00:00:00Z"));
    let (project, me, labels, quiet, mrs) = tokio::join!(
        get(p.clone(), CALL_TIMEOUT),
        get("user".into(), CALL_TIMEOUT),
        get(format!("{p}/labels?per_page=100"), CALL_TIMEOUT),
        get(format!("{p}/issues?state=opened&updated_before={quiet_since}&order_by=updated_at&sort=desc&per_page={QUIET}"), CALL_TIMEOUT),
        get(format!("{p}/merge_requests?state=opened&scope=created_by_me&order_by=updated_at&sort=desc&per_page=15"), CALL_TIMEOUT),
    );
    let project = project?;
    let mut scan = ForgeScan {
        me: me.ok().and_then(|u| s(&u, "username")),
        default_branch: s(&project, "default_branch"),
        ..ForgeScan::default()
    };
    let agent_labels: Vec<String> = match &labels {
        Ok(l) => list(l).iter().filter_map(|x| s(x, "name")).filter(|n| agentish(n)).take(AGENT_LABELS).collect(),
        Err(e) => {
            note(&mut missing, "the project's labels", e);
            Vec::new()
        }
    };
    match &quiet {
        Ok(q) => scan.quiet = list(q).iter().filter_map(issue).collect(),
        Err(e) => note(&mut missing, "the quiet issues", e),
    }
    // Each merge request with its head commit, for its pipelines.
    let mut heads: Vec<String> = Vec::new();
    match &mrs {
        Ok(m) => {
            for raw in list(m) {
                if let Some(pr) = pull(raw) {
                    heads.push(s(raw, "sha").unwrap_or_default());
                    scan.pulls.push(pr);
                }
            }
        }
        Err(e) => note(&mut missing, "your merge requests", e),
    }

    // Second: each merge request's newest pipelines, the labelled issues, the default branch's newest pipeline.
    let labels_read: Vec<String> = agent_labels.iter().cloned().chain(WELCOME.iter().map(|l| l.to_string())).collect();
    let mut paths: Vec<String> = scan.pulls.iter().map(|pr| format!("{p}/merge_requests/{}/pipelines?per_page={MR_PIPELINES}", pr.number)).collect();
    paths.extend(labels_read.iter().map(|l| format!("{p}/issues?state=opened&labels={}&order_by=updated_at&sort=desc&per_page={PER_LABEL}", encode(l))));
    paths.extend(scan.default_branch.iter().map(|b| format!("{p}/pipelines?ref={}&per_page=1&order_by=id&sort=desc", encode(b))));
    let mut answers = wave(get, paths, deadline).await.into_iter();
    let mut failing_runs: Vec<(u32, u64)> = Vec::new();
    for (pr, head) in scan.pulls.iter_mut().zip(&heads) {
        match answers.next() {
            Some(Ok(runs)) => {
                if let Some(run) = mr_pipeline(&runs, pr.number, head)
                    && failed(run)
                    && let Some(id) = run.get("id").and_then(Value::as_u64)
                {
                    pr.failing_state = true;
                    failing_runs.push((pr.number, id));
                }
            }
            Some(Err(e)) => note(&mut missing, &format!("merge request !{}'s pipelines", pr.number), &e),
            None => {}
        }
    }
    for (i, name) in labels_read.iter().enumerate() {
        match answers.next() {
            Some(Ok(v)) => {
                let issues = list(&v).iter().filter_map(issue).map(|x| (name.clone(), x));
                if i < agent_labels.len() {
                    scan.agents.extend(issues);
                } else {
                    scan.welcome.extend(issues);
                }
            }
            Some(Err(e)) => note(&mut missing, &format!("the issues labelled {name}"), &e),
            None => {}
        }
    }
    let mut ci_run: Option<(Value, u64)> = None;
    if scan.default_branch.is_some() {
        match answers.next() {
            Some(Ok(v)) => {
                if let Some(run) = list(&v).first() {
                    scan.ci_read = true;
                    if failed(run)
                        && let Some(id) = run.get("id").and_then(Value::as_u64)
                    {
                        ci_run = Some((run.clone(), id));
                    }
                }
            }
            Some(Err(e)) => note(&mut missing, "the default branch's pipelines", &e),
            None => {}
        }
    }

    // Third, what refines it: the failing pipelines' jobs, the newest notes of the issues that may be
    // suggested, who labelled the quiet ones, the red commit's headline.
    let mut job_ids: Vec<u64> = failing_runs.iter().map(|(_, id)| *id).take(FAILED_PIPELINES).collect();
    job_ids.extend(ci_run.as_ref().map(|(_, id)| *id));
    let mut wanted: Vec<u32> = Vec::new();
    for i in scan.agents.iter().map(|(_, i)| i).chain(scan.welcome.iter().map(|(_, i)| i)).chain(scan.quiet.iter()) {
        if i.comments > 0 && !wanted.contains(&i.number) && wanted.len() < NOTES {
            wanted.push(i.number);
        }
    }
    let quiet_ids: Vec<u32> = scan.quiet.iter().map(|i| i.number).collect();
    let ci_sha = ci_run.as_ref().and_then(|(run, _)| s(run, "sha"));
    let mut paths: Vec<String> = job_ids.iter().map(|id| format!("{p}/pipelines/{id}/jobs?scope%5B%5D=failed&per_page=30")).collect();
    paths.extend(wanted.iter().map(|n| format!("{p}/issues/{n}/notes?sort=desc&order_by=created_at&per_page=10")));
    paths.extend(quiet_ids.iter().map(|n| format!("{p}/issues/{n}/resource_label_events?per_page=100")));
    paths.extend(ci_sha.iter().map(|sha| format!("{p}/repository/commits/{}", encode(sha))));
    let mut answers = wave(get, paths, deadline).await.into_iter();
    let jobs: Vec<(u64, Vec<Check>)> = job_ids.iter().map(|id| (*id, answers.next().and_then(Result::ok).map(|v| failed_jobs(&v, repo)).unwrap_or_default())).collect();
    let notes: Vec<Option<Value>> = wanted.iter().map(|_| answers.next().and_then(Result::ok)).collect();
    let events: Vec<Option<Value>> = quiet_ids.iter().map(|_| answers.next().and_then(Result::ok)).collect();
    let commit: Option<Value> = answers.next().and_then(Result::ok);
    for (number, id) in &failing_runs {
        if let Some(pr) = scan.pulls.iter_mut().find(|x| x.number == *number)
            && let Some((_, checks)) = jobs.iter().find(|(j, _)| j == id)
        {
            pr.failing = checks.clone();
        }
    }
    if let (Some((run, id)), Some(branch)) = (&ci_run, scan.default_branch.clone()) {
        let sha = s(run, "sha").unwrap_or_default();
        scan.ci = Some(Ci {
            branch,
            short: sha.chars().take(8).collect(),
            headline: commit.as_ref().and_then(|c| s(c, "title")).map(|t| clip(&one_line(&t), 160)).unwrap_or_default(),
            url: commit.as_ref().and_then(|c| s(c, "web_url")).or_else(|| s(run, "web_url")),
            at: commit.as_ref().and_then(|c| time(c, "committed_date")).or_else(|| time(run, "updated_at")),
            failing: jobs.iter().find(|(j, _)| j == id).map(|(_, c)| c.clone()).unwrap_or_default(),
            total: 0,
            sha,
        });
    }
    let mut last_by: HashMap<u32, u64> = HashMap::new();
    for (n, read) in wanted.iter().zip(notes) {
        let Some((q, author)) = read.as_ref().and_then(last_note) else { continue };
        last_by.extend(author.map(|a| (*n, a)));
        for i in scan.agents.iter_mut().map(|(_, i)| i).chain(scan.welcome.iter_mut().map(|(_, i)| i)).chain(scan.quiet.iter_mut()) {
            if i.number == *n {
                i.last = Some(q.clone());
            }
        }
    }
    let mut labelled_by: HashMap<u32, Vec<u64>> = HashMap::new();
    for (n, read) in quiet_ids.iter().zip(events) {
        if let (Some(v), Some(i)) = (read, scan.quiet.iter().find(|i| i.number == *n)) {
            labelled_by.insert(*n, labellers(&v, i));
        }
    }

    // Last: which of their authors and labellers have a role in the project.
    let issues = scan.agents.iter().map(|(_, i)| i).chain(scan.welcome.iter().map(|(_, i)| i)).chain(scan.quiet.iter());
    let ids: Vec<u64> = issues.filter_map(|i| i.author_id).chain(last_by.values().copied()).chain(labelled_by.values().flatten().copied()).collect();
    let members = if ids.is_empty() { Vec::new() } else { wave(get, vec![members_path(&repo.project_id(), &ids)], deadline).await };
    for read in members {
        match read {
            Ok(members) => {
                let roles = member_roles(&members);
                let role = |id: u64| roles.get(&id).copied().unwrap_or(ForgeRole::None);
                for i in scan.agents.iter_mut().map(|(_, i)| i).chain(scan.welcome.iter_mut().map(|(_, i)| i)).chain(scan.quiet.iter_mut()) {
                    i.author_role = i.author_id.map(role);
                    if let (Some(q), Some(id)) = (i.last.as_mut(), last_by.get(&i.number)) {
                        q.role = Some(role(*id));
                    }
                    i.labelled_by_team = labelled_by.get(&i.number).is_some_and(|ids| ids.iter().any(|id| role(*id).team()));
                }
            }
            // Without roles no quiet issue is suggested: say so when there were some.
            Err(e) if !scan.quiet.is_empty() => {
                missing.get_or_insert_with(|| format!("the authors' roles weren't read ({}), so quiet issues are left out", one_line(&e.message)));
            }
            Err(_) => {}
        }
    }
    scan.partial = missing;
    Ok(scan)
}
