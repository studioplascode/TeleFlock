//! References on GitLab, through `glab api` (GitLab's own REST answers): issues (`#12`) and merge
//! requests (`!7`) of the project read a list call per kind (`iids[]`), the open ones the `#`
//! picker lists (a call per kind, merged by their last update), an issue with its notes. With
//! `detail`, each open merge request's head pipeline (its jobs counted as `gh.prStatus` counts
//! them, `forge::gitlab::head_checks`) and approvals are read too.

use std::collections::HashMap;
use std::path::Path;

use futures::StreamExt;
use serde_json::Value;
use tf_proto::{
    ApiError, ForgeComment, ForgeIssue, ForgeItem, ForgeItemKind, ForgeItemState, ForgeItemsParams,
    ForgeLabel, ForgeReview, ForgeRole, Millis,
};

use super::{
    BODY_MAX, CALL_TIMEOUT, COMMENT_MAX, COMMENTS, IMAGES, clip_text, excerpt, images_in, repo_ref,
};
use crate::forge::Repo;
use crate::forge::gitlab::{self as gl, encode};

/// Open merge requests whose pipeline and approvals are read at once.
const PARALLEL: usize = 4;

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

fn usernames(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|u| text(u, "username"))
        .collect()
}

/// Labels as names (`labels`) or, with `with_labels_details`, objects with their color (`#d9534f`).
fn labels(v: Option<&Value>) -> Vec<ForgeLabel> {
    v.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|l| match l {
            Value::String(name) if !name.is_empty() => Some(ForgeLabel {
                name: name.clone(),
                color: None,
            }),
            Value::Object(_) => Some(ForgeLabel {
                name: text(l, "name")?,
                color: text(l, "color")
                    .map(|c| c.trim_start_matches('#').to_string())
                    .filter(|c| !c.is_empty()),
            }),
            _ => None,
        })
        .collect()
}

/// An issue or a merge request (`GET …/issues`, `…/merge_requests`, or one of them) as a chip and a
/// hover card show it. GitLab sends the description with every one: an issue is read whole, a merge
/// request but for its checks and review.
pub(super) fn parse_item(v: &Value, kind: ForgeItemKind) -> Option<ForgeItem> {
    let number = u32::try_from(v.get("iid")?.as_u64()?).ok()?;
    let pull = kind == ForgeItemKind::Pull;
    let state = match v.get("state").and_then(Value::as_str) {
        Some("merged") if pull => ForgeItemState::Merged,
        Some("closed" | "locked") => ForgeItemState::Closed,
        _ => ForgeItemState::Open,
    };
    let draft = pull
        && (v.get("draft").and_then(Value::as_bool).unwrap_or(false)
            || v.get("work_in_progress")
                .and_then(Value::as_bool)
                .unwrap_or(false));
    let source = v.get("source_project_id").and_then(Value::as_u64);
    let target = v
        .get("target_project_id")
        .or_else(|| v.get("project_id"))
        .and_then(Value::as_u64);
    Some(ForgeItem {
        id: format!("{}{number}", if pull { '!' } else { '#' }),
        kind,
        number,
        title: text(v, "title").unwrap_or_default(),
        state,
        draft,
        state_reason: None,
        url: text(v, "web_url")?,
        author: v.get("author").and_then(|a| text(a, "username")),
        labels: labels(v.get("labels")),
        assignees: usernames(v.get("assignees")),
        created_at: time(v, "created_at"),
        updated_at: time(v, "updated_at"),
        closed_at: time(v, "merged_at").or_else(|| time(v, "closed_at")),
        comments: v
            .get("user_notes_count")
            .and_then(Value::as_u64)
            .map(|n| n.min(u32::MAX as u64) as u32),
        excerpt: v
            .get("description")
            .and_then(Value::as_str)
            .map(super::plain)
            .as_deref()
            .and_then(excerpt),
        head_ref: pull.then(|| text(v, "source_branch")).flatten(),
        base_ref: pull.then(|| text(v, "target_branch")).flatten(),
        cross_repo: pull && source.is_some() && target.is_some() && source != target,
        checks: None,
        review: None,
        detailed: !pull,
    })
}

/// A merge request's approvals (`GET …/merge_requests/:iid/approvals`) as a review: none left to
/// give with someone's approval is `approved`, some left `required`.
pub(super) fn review_of(approvals: &Value) -> Option<ForgeReview> {
    let left = approvals
        .get("approvals_left")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let approved = approvals
        .get("approved_by")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    if left > 0 {
        Some(ForgeReview::Required)
    } else if approved {
        Some(ForgeReview::Approved)
    } else {
        None
    }
}

/// `projects/<id>/<kind>?iids[]=…`: those of the numbers that exist.
fn by_iids_path(repo: &Repo, kind: &str, numbers: &[u32]) -> String {
    let iids: Vec<String> = numbers.iter().map(|n| format!("iids%5B%5D={n}")).collect();
    format!(
        "projects/{}/{kind}?{}&with_labels_details=true&per_page=100",
        repo.project_id(),
        iids.join("&")
    )
}

/// The `#` picker's list path of one kind (`issues`, `merge_requests`): the open ones, the latest
/// updated first, narrowed by the user's words, label and assignee.
pub(super) fn list_path(repo: &Repo, kind: &str, p: &ForgeItemsParams, limit: u32) -> String {
    let mut q = vec![
        "state=opened".to_string(),
        "order_by=updated_at".to_string(),
        "sort=desc".to_string(),
        "with_labels_details=true".to_string(),
        format!("per_page={limit}"),
    ];
    if let Some(words) = p.query.as_deref().map(str::trim).filter(|w| !w.is_empty()) {
        q.push(format!("search={}", encode(words)));
    }
    if let Some(label) = p.label.as_deref().map(str::trim).filter(|l| !l.is_empty()) {
        q.push(format!("labels={}", encode(label)));
    }
    if p.mine == Some(true) {
        q.push("scope=assigned_to_me".to_string());
    }
    format!("projects/{}/{kind}?{}", repo.project_id(), q.join("&"))
}

/// What `issues` (`#n`) and `mrs` (`!n`) name in the project: an item, or `None` for nothing.
/// `detail`: open merge requests with their head pipeline's checks and their approvals.
pub(super) async fn resolve(
    cwd: &Path,
    repo: &Repo,
    issues: &[u32],
    mrs: &[u32],
    detail: bool,
) -> Result<Vec<(String, Option<ForgeItem>)>, ApiError> {
    let mut out = Vec::new();
    for (numbers, kind, path_kind, sigil) in [
        (issues, ForgeItemKind::Issue, "issues", '#'),
        (mrs, ForgeItemKind::Pull, "merge_requests", '!'),
    ] {
        if numbers.is_empty() {
            continue;
        }
        let answer = gl::api(
            cwd,
            &repo.host,
            &by_iids_path(repo, path_kind, numbers),
            CALL_TIMEOUT,
        )
        .await?;
        let mut found: Vec<ForgeItem> = answer
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| parse_item(v, kind))
            .collect();
        if detail && kind == ForgeItemKind::Pull {
            found = enrich(cwd, repo, found).await;
        }
        for &n in numbers {
            out.push((
                format!("{sigil}{n}"),
                found.iter().find(|i| i.number == n).cloned(),
            ));
        }
    }
    Ok(out)
}

/// Open merge requests with their head pipeline's checks and their approvals; one that can't be
/// read stays as it was (`detailed` false).
async fn enrich(cwd: &Path, repo: &Repo, items: Vec<ForgeItem>) -> Vec<ForgeItem> {
    futures::stream::iter(items)
        .map(|mut item| async move {
            if item.state != ForgeItemState::Open {
                item.detailed = true;
                return item;
            }
            let project = repo.project_id();
            let approvals_path = format!(
                "projects/{project}/merge_requests/{}/approvals",
                item.number
            );
            let (mr, approvals) = tokio::join!(
                gl::mr(
                    cwd,
                    &repo.host,
                    &project,
                    u64::from(item.number),
                    CALL_TIMEOUT
                ),
                gl::api(cwd, &repo.host, &approvals_path, CALL_TIMEOUT)
            );
            let Ok(mr) = mr else { return item };
            let Ok(checks) = gl::head_checks(cwd, &repo.host, &mr, CALL_TIMEOUT).await else {
                return item;
            };
            item.checks = checks;
            item.review = approvals.ok().as_ref().and_then(review_of);
            item.detailed = true;
            item
        })
        .buffered(PARALLEL)
        .collect()
        .await
}

/// The open issues and merge requests the `#` picker lists, the latest updated first.
pub(super) async fn list(
    cwd: &Path,
    repo: &Repo,
    p: &ForgeItemsParams,
    limit: u32,
) -> Result<Vec<ForgeItem>, ApiError> {
    let want = |k: ForgeItemKind| p.kind.is_none_or(|x| x == k);
    let issues = async {
        if want(ForgeItemKind::Issue) {
            gl::api(
                cwd,
                &repo.host,
                &list_path(repo, "issues", p, limit),
                CALL_TIMEOUT,
            )
            .await
            .map(Some)
        } else {
            Ok(None)
        }
    };
    let mrs = async {
        if want(ForgeItemKind::Pull) {
            gl::api(
                cwd,
                &repo.host,
                &list_path(repo, "merge_requests", p, limit),
                CALL_TIMEOUT,
            )
            .await
            .map(Some)
        } else {
            Ok(None)
        }
    };
    let (issues, mrs) = tokio::join!(issues, mrs);
    let mut items: Vec<ForgeItem> = Vec::new();
    for (answer, kind) in [(issues?, ForgeItemKind::Issue), (mrs?, ForgeItemKind::Pull)] {
        items.extend(
            answer
                .as_ref()
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|v| parse_item(v, kind)),
        );
    }
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    items.truncate(limit as usize);
    Ok(items)
}

/// Issue `number` with its description and its newest notes (system notes left out), each author's
/// role in the project as `members/all` says it (unknown when that read fails).
pub(super) async fn issue(cwd: &Path, repo: &Repo, number: u32) -> Result<ForgeIssue, ApiError> {
    let project = repo.project_id();
    let issue_path = format!("projects/{project}/issues/{number}?with_labels_details=true");
    let notes_path = format!(
        "projects/{project}/issues/{number}/notes?sort=desc&order_by=created_at&per_page=100"
    );
    let (issue, notes) = tokio::join!(
        gl::api(cwd, &repo.host, &issue_path, CALL_TIMEOUT),
        gl::api(cwd, &repo.host, &notes_path, CALL_TIMEOUT)
    );
    let issue = issue.map_err(|e| {
        if e.message.contains("404") {
            ApiError::new(
                "not_found",
                format!("#{number} is not an issue of {}", repo.display()),
            )
        } else {
            e
        }
    })?;
    let notes = notes?;
    let ids: Vec<u64> = std::iter::once(&issue)
        .chain(shown_notes(&notes))
        .filter_map(|v| v.pointer("/author/id").and_then(Value::as_u64))
        .collect();
    let roles = match ids.is_empty() {
        true => None,
        false => gl::api(cwd, &repo.host, &gl::members_path(&project, &ids), CALL_TIMEOUT)
            .await
            .ok()
            .map(|m| gl::member_roles(&m)),
    };
    parse_issue(repo, &issue, &notes, roles.as_ref()).ok_or_else(|| {
        ApiError::new(
            "glab_error",
            "unexpected glab answer: no issue number or address",
        )
    })
}

/// The notes an issue's comments are: someone wrote them (system notes left out), the newest
/// [`COMMENTS`], newest first as GitLab sends them.
fn shown_notes(notes: &Value) -> impl Iterator<Item = &Value> {
    notes
        .as_array()
        .into_iter()
        .flatten()
        .filter(|n| n.get("system").and_then(Value::as_bool) != Some(true))
        .take(COMMENTS)
}

/// An issue (`GET …/issues/:iid`) and its notes, newest first (`GET …/notes?sort=desc`); `roles`
/// the project's members among their authors (none there: no member), `None` when unknown.
pub(super) fn parse_issue(
    repo: &Repo,
    issue: &Value,
    notes: &Value,
    roles: Option<&HashMap<u64, ForgeRole>>,
) -> Option<ForgeIssue> {
    let role = |v: &Value| -> Option<ForgeRole> {
        let id = v.pointer("/author/id").and_then(Value::as_u64)?;
        Some(roles?.get(&id).copied().unwrap_or(ForgeRole::None))
    };
    let item = parse_item(issue, ForgeItemKind::Issue)?;
    let (body, mut cut) = clip_text(
        issue
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or(""),
        BODY_MAX,
    );
    let all: Vec<&Value> = notes
        .as_array()
        .into_iter()
        .flatten()
        .filter(|n| n.get("system").and_then(Value::as_bool) != Some(true))
        .collect();
    let mut comments: Vec<ForgeComment> = shown_notes(notes)
        .map(|c| {
            let raw = c.get("body").and_then(Value::as_str).unwrap_or("");
            let (body, clipped) = clip_text(raw, COMMENT_MAX);
            cut |= clipped;
            ForgeComment {
                id: c.get("id").and_then(Value::as_u64).map(|id| id.to_string()),
                rev: Some(crate::prfeedback::issues::rev(raw)),
                author: c.get("author").and_then(|a| text(a, "username")),
                role: role(c),
                at: time(c, "created_at"),
                body,
            }
        })
        .collect();
    comments.reverse();
    let total = item
        .comments
        .map_or(all.len(), |n| (n as usize).max(all.len()));
    let mut images = images_in(&body, repo);
    for c in &comments {
        for i in images_in(&c.body, repo) {
            if !images.contains(&i) {
                images.push(i);
            }
        }
    }
    images.truncate(IMAGES);
    Some(ForgeIssue {
        repo: repo_ref(repo),
        more_comments: total.saturating_sub(comments.len()) as u32,
        author_role: role(issue),
        item,
        body,
        comments,
        images,
        cut,
        read_at: None,
    })
}
