//! Merge requests as GitLab has them, through glab on the host (§3.40 "GitLab"): `glab api` reads
//! of a merge request, its approvals, its head pipeline's jobs and its diffs, made into the
//! `PullRequest` the GitHub path makes; the project's merge settings with what review can't do
//! there; a merge request's changes as a patch when no checkout has its commits; and
//! `glab mr merge`. Which repository is on GitLab, the glab runner and GitLab's states in GitHub's
//! words are `crate::forge`'s.

use std::path::Path;

use serde_json::Value;
use tf_proto::{
    ApiError, ChangedFile, CheckBucket, FileStatus, Forge, MergeMethod, Millis, PullApprovals,
    PullAutoMerge, PullCheck, PullFile, PullMergeParams, PullRepo, PullRequest,
};

use super::github::summary;
use crate::forge::Repo;
use crate::forge::gitlab::{self as gl, API_TIMEOUT};
use crate::ops::git::DIFF_CAP_BYTES;

/// Files read with a merge request: one page, as GitHub's `files` stop at 100.
const FILES: usize = 100;
/// Pages of diffs a patch is made of at most.
const PATCH_PAGES: u32 = 10;

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn ts(v: &Value, key: &str) -> Option<Millis> {
    str_of(v, key)?
        .parse::<jiff::Timestamp>()
        .ok()
        .map(|t| t.as_millisecond())
}

fn user(v: &Value, key: &str) -> Option<String> {
    str_of(v.get(key)?, "username").map(str::to_string)
}

fn count(v: &Value, key: &str) -> u32 {
    v.get(key)
        .and_then(Value::as_u64)
        .map_or(0, |n| n.min(u32::MAX as u64) as u32)
}

fn flag(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn array(v: Value) -> Vec<Value> {
    match v {
        Value::Array(a) => a,
        _ => Vec::new(),
    }
}

/// A job's (or a pipeline's) status as gh buckets checks, with the state shown: a failure the
/// pipeline allows passes (`FAILED (allowed)`), `manual` and `skipped` jobs are skipped.
pub(crate) fn job_check(status: &str, allow_failure: bool) -> (CheckBucket, String) {
    let state = status.to_ascii_uppercase();
    match status {
        "success" => (CheckBucket::Pass, state),
        "failed" if allow_failure => (CheckBucket::Pass, format!("{state} (allowed)")),
        "failed" => (CheckBucket::Fail, state),
        "canceled" | "canceling" => (CheckBucket::Cancel, state),
        "skipped" | "manual" => (CheckBucket::Skipping, state),
        _ => (CheckBucket::Pending, state),
    }
}

/// A pipeline's jobs (`GET …/pipelines/:id/jobs`: each job's latest run) as checks, in the
/// pipeline's order: the job's stage as its workflow, its log as its URL.
pub(crate) fn checks_of_jobs(jobs: &Value) -> Vec<PullCheck> {
    let mut list: Vec<&Value> = jobs.as_array().into_iter().flatten().collect();
    list.sort_by_key(|j| j.get("id").and_then(Value::as_u64).unwrap_or(0));
    list.into_iter()
        .filter_map(|j| {
            let (bucket, state) = job_check(
                str_of(j, "status").unwrap_or("created"),
                flag(j, "allow_failure"),
            );
            Some(PullCheck {
                name: str_of(j, "name")?.to_string(),
                workflow: str_of(j, "stage").map(str::to_string),
                bucket,
                state,
                url: str_of(j, "web_url").map(str::to_string),
                started_at: ts(j, "started_at"),
                completed_at: ts(j, "finished_at"),
            })
        })
        .collect()
}

/// The head pipeline as one check, when its jobs can't be listed (it has none of its own, or
/// glab's account may not read them).
fn pipeline_check(mr: &Value) -> Option<PullCheck> {
    let p = mr.get("head_pipeline").filter(|p| p.is_object())?;
    let (bucket, state) = job_check(str_of(p, "status")?, false);
    Some(PullCheck {
        name: "pipeline".into(),
        workflow: None,
        bucket,
        state,
        url: str_of(p, "web_url").map(str::to_string),
        started_at: ts(p, "started_at"),
        completed_at: ts(p, "finished_at"),
    })
}

/// `GET …/merge_requests/:iid/approvals`.
pub(crate) fn approvals_of(v: &Value) -> PullApprovals {
    PullApprovals {
        approved: flag(v, "approved"),
        required: count(v, "approvals_required"),
        left: count(v, "approvals_left"),
        by: v
            .get("approved_by")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|a| user(a, "user"))
            .collect(),
    }
}

/// GitHub's review decision from GitLab's approvals: review required while some are missing,
/// approved once none is (and some were required or given).
fn decision(a: &PullApprovals) -> Option<String> {
    if a.left > 0 {
        Some("REVIEW_REQUIRED".into())
    } else if a.approved && (a.required > 0 || !a.by.is_empty()) {
        Some("APPROVED".into())
    } else {
        None
    }
}

/// The lines a diff entry adds and removes: its `diff` holds hunks (anything before the first
/// `@@` is a header).
fn line_counts(diff: &str) -> (u32, u32) {
    let mut hunks = false;
    let (mut added, mut removed) = (0, 0);
    for l in diff.lines() {
        if l.starts_with("@@") {
            hunks = true;
        } else if hunks && l.starts_with('+') {
            added += 1;
        } else if hunks && l.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

/// A merge request (`GET …/merge_requests/:iid`) with its approvals, its head pipeline's jobs and
/// its first page of diffs, as the `PullRequest` the GitHub path makes. Its number is its iid.
pub(crate) fn parse_mr(
    mr: &Value,
    approvals: Option<&Value>,
    jobs: Option<&Value>,
    diffs: &[Value],
) -> Option<PullRequest> {
    let mut checks = jobs.map(checks_of_jobs).unwrap_or_default();
    if checks.is_empty() {
        checks.extend(pipeline_check(mr));
    }
    let approvals = approvals.map(approvals_of);
    let files: Vec<PullFile> = diffs
        .iter()
        .filter_map(|d| {
            let (additions, deletions) = line_counts(str_of(d, "diff").unwrap_or_default());
            Some(PullFile {
                path: str_of(d, "new_path")
                    .or_else(|| str_of(d, "old_path"))?
                    .to_string(),
                additions,
                deletions,
            })
        })
        .collect();
    let (merge_state, mergeable) = gl::merge_state(mr);
    // "1000+" past GitLab's limit.
    let listed = str_of(mr, "changes_count")
        .and_then(|c| c.trim_end_matches('+').parse::<u32>().ok())
        .unwrap_or(0);
    let auto_merge = flag(mr, "merge_when_pipeline_succeeds").then(|| PullAutoMerge {
        method: Some(if flag(mr, "squash") {
            MergeMethod::Squash
        } else {
            MergeMethod::Merge
        }),
        by: user(mr, "merge_user"),
        at: None,
    });
    let project = |key: &str| mr.get(key).and_then(Value::as_u64);
    let refs = mr.get("diff_refs").filter(|r| r.is_object());
    Some(PullRequest {
        number: u32::try_from(mr.get("iid")?.as_u64()?).ok()?,
        url: str_of(mr, "web_url")?.to_string(),
        title: str_of(mr, "title").unwrap_or_default().to_string(),
        body: str_of(mr, "description").unwrap_or_default().to_string(),
        state: gl::state_word(str_of(mr, "state").unwrap_or("opened")).to_string(),
        draft: mr
            .get("draft")
            .or_else(|| mr.get("work_in_progress"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        author: user(mr, "author"),
        base_ref: str_of(mr, "target_branch").unwrap_or_default().to_string(),
        base_oid: refs.and_then(|r| str_of(r, "base_sha")).map(str::to_string),
        head_ref: str_of(mr, "source_branch").unwrap_or_default().to_string(),
        head_oid: str_of(mr, "sha")
            .or_else(|| refs.and_then(|r| str_of(r, "head_sha")))
            .unwrap_or_default()
            .to_string(),
        head_owner: None,
        cross_repo: matches!(
            (project("source_project_id"), project("target_project_id")),
            (Some(s), Some(t)) if s != t
        ),
        mergeable,
        merge_state,
        review_decision: approvals.as_ref().and_then(decision),
        reviews: Vec::new(),
        approvals,
        checks_summary: summary(&checks),
        checks,
        additions: files.iter().map(|f| f.additions).sum(),
        deletions: files.iter().map(|f| f.deletions).sum(),
        changed_files: listed.max(files.len() as u32),
        files,
        labels: mr
            .get("labels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|l| l.as_str().or_else(|| str_of(l, "name")).map(str::to_string))
            .collect(),
        auto_merge,
        created_at: ts(mr, "created_at"),
        updated_at: ts(mr, "updated_at"),
        merged_at: ts(mr, "merged_at"),
        closed_at: ts(mr, "closed_at"),
        merged_by: (str_of(mr, "state") == Some("merged"))
            .then(|| user(mr, "merge_user").or_else(|| user(mr, "merged_by")))
            .flatten(),
    })
}

/// The project's merge settings (`GET /projects/:id`): GitLab merges or squashes (as its squash
/// option allows; it has no rebase merge), and what review can't do there that it does on GitHub.
pub(crate) fn parse_project(v: &Value) -> Option<PullRepo> {
    let squash = str_of(v, "squash_option").unwrap_or("default_off");
    let methods = match squash {
        "never" => vec![MergeMethod::Merge],
        "always" => vec![MergeMethod::Squash],
        _ => vec![MergeMethod::Merge, MergeMethod::Squash],
    };
    let mut limits: Vec<String> = vec![
        "no rebase merge".into(),
        "stacks are found by target branch only".into(),
        "checks are the head pipeline's jobs, without child pipelines".into(),
    ];
    match str_of(v, "merge_method") {
        Some("ff") => limits
            .push("fast-forward merges only: a branch behind its target is rebased first".into()),
        Some("rebase_merge") => {
            limits.push("semi-linear history: a branch behind its target is rebased first".into())
        }
        _ => {}
    }
    let access = ["project_access", "group_access"]
        .iter()
        .filter_map(|k| {
            v.pointer(&format!("/permissions/{k}/access_level"))?
                .as_u64()
        })
        .max();
    Some(PullRepo {
        name_with_owner: str_of(v, "path_with_namespace")?.to_string(),
        default_branch: str_of(v, "default_branch").map(str::to_string),
        methods,
        default_method: Some(match squash {
            "always" | "default_on" => MergeMethod::Squash,
            _ => MergeMethod::Merge,
        }),
        // GitLab's project setting only ticks "Delete source branch" by default: the user decides.
        delete_branch_on_merge: false,
        viewer_permission: access.map(|a| {
            match a {
                50.. => "ADMIN",
                40.. => "MAINTAIN",
                30.. => "WRITE",
                20.. => "TRIAGE",
                _ => "READ",
            }
            .to_string()
        }),
        forge: Some(Forge::Gitlab),
        limits,
    })
}

/// A 404 from GitLab.
fn is_404(e: &ApiError) -> bool {
    e.code == "glab_error" && e.message.contains("404")
}

/// One page of a merge request's diffs (`GET …/diffs`, GitLab ≥ 15.7), and whether another may
/// follow; before 15.7 its `changes` (every file at once, as the only page).
async fn diffs(
    cwd: &Path,
    repo: &Repo,
    iid: u32,
    page: u32,
) -> Result<(Vec<Value>, bool), ApiError> {
    let base = format!("projects/{}/merge_requests/{iid}", repo.project_id());
    let path = format!("{base}/diffs?per_page={FILES}&page={page}");
    match gl::api(cwd, &repo.host, &path, API_TIMEOUT).await {
        Ok(v) => {
            let list = array(v);
            let more = list.len() == FILES;
            Ok((list, more))
        }
        Err(e) if page == 1 && is_404(&e) => {
            let mut v = gl::api(cwd, &repo.host, &format!("{base}/changes"), API_TIMEOUT).await?;
            Ok((array(v["changes"].take()), false))
        }
        Err(e) => Err(e),
    }
}

/// Merge request `iid` of `repo`: the merge request, then its approvals, its head pipeline's jobs
/// and its first page of diffs at once. Approvals and jobs glab's account may not read are left
/// out (the pipeline's own status stands in for its jobs); anything else failing fails the read.
pub(crate) async fn fetch_mr(cwd: &Path, repo: &Repo, iid: u32) -> Result<PullRequest, ApiError> {
    let id = repo.project_id();
    let mr = gl::mr(cwd, &repo.host, &id, u64::from(iid), API_TIMEOUT)
        .await
        .map_err(|e| {
            if is_404(&e) && !e.message.to_lowercase().contains("project") {
                ApiError::new(
                    "not_found",
                    format!(
                        "!{iid} is not a merge request of {}/{}",
                        repo.host, repo.path
                    ),
                )
            } else {
                e
            }
        })?;
    let pipeline = mr.pointer("/head_pipeline/id").and_then(Value::as_u64);
    // A fork's pipeline runs in the fork.
    let pipeline_project = mr
        .pointer("/head_pipeline/project_id")
        .and_then(Value::as_u64)
        .map_or_else(|| id.clone(), |p| p.to_string());
    let jobs = async {
        let path = format!(
            "projects/{pipeline_project}/pipelines/{}/jobs?per_page=100",
            pipeline?
        );
        gl::api(cwd, &repo.host, &path, API_TIMEOUT).await.ok()
    };
    let approvals = format!("projects/{id}/merge_requests/{iid}/approvals");
    let (approvals, jobs, diffs) = tokio::join!(
        gl::api(cwd, &repo.host, &approvals, API_TIMEOUT),
        jobs,
        diffs(cwd, repo, iid, 1)
    );
    parse_mr(&mr, approvals.ok().as_ref(), jobs.as_ref(), &diffs?.0).ok_or_else(|| {
        ApiError::new(
            "glab_error",
            "unexpected glab answer: no merge request iid or URL",
        )
    })
}

/// The project's merge settings; `Ok(None)` when GitLab's answer has none.
pub(crate) async fn project(cwd: &Path, repo: &Repo) -> Result<Option<PullRepo>, ApiError> {
    let v = gl::api(
        cwd,
        &repo.host,
        &format!("projects/{}", repo.project_id()),
        API_TIMEOUT,
    )
    .await?;
    Ok(parse_project(&v))
}

/// The project `repo` was forked from, where its merge requests usually go; `None` for a project
/// that is no fork (or that glab can't read).
pub(crate) async fn parent(cwd: &Path, repo: &Repo) -> Option<Repo> {
    let v = gl::api(
        cwd,
        &repo.host,
        &format!("projects/{}", repo.project_id()),
        API_TIMEOUT,
    )
    .await
    .ok()?;
    let path = v
        .pointer("/forked_from_project/path_with_namespace")?
        .as_str()?;
    Some(Repo {
        path: path.to_string(),
        ..repo.clone()
    })
}

/// One file of a merge request's diffs, appended to a git patch, and its counts.
fn push_file(d: &Value, patch: &mut String, files: &mut Vec<ChangedFile>) {
    let Some(new) = str_of(d, "new_path") else {
        return;
    };
    let old = str_of(d, "old_path").unwrap_or(new);
    let (added_file, deleted, renamed) = (
        flag(d, "new_file"),
        flag(d, "deleted_file"),
        flag(d, "renamed_file"),
    );
    let body = str_of(d, "diff").unwrap_or_default();
    patch.push_str(&format!("diff --git a/{old} b/{new}\n"));
    if added_file {
        patch.push_str(&format!(
            "new file mode {}\n",
            str_of(d, "b_mode").unwrap_or("100644")
        ));
    } else if deleted {
        patch.push_str(&format!(
            "deleted file mode {}\n",
            str_of(d, "a_mode").unwrap_or("100644")
        ));
    } else if renamed {
        patch.push_str(&format!("rename from {old}\nrename to {new}\n"));
    }
    if !body.is_empty() {
        let from = if added_file {
            "/dev/null".to_string()
        } else {
            format!("a/{old}")
        };
        let to = if deleted {
            "/dev/null".to_string()
        } else {
            format!("b/{new}")
        };
        patch.push_str(&format!("--- {from}\n+++ {to}\n{body}"));
        if !body.ends_with('\n') {
            patch.push('\n');
        }
    }
    let (added, removed) = line_counts(body);
    files.push(ChangedFile {
        path: new.to_string(),
        added,
        removed,
        status: if added_file {
            FileStatus::Added
        } else if deleted {
            FileStatus::Deleted
        } else if renamed {
            FileStatus::Renamed
        } else {
            FileStatus::Modified
        },
        old_path: renamed.then(|| old.to_string()),
    });
}

/// Diffs of a merge request appended to a git patch, with each file's counts.
pub(crate) fn patch_of(diffs: &[Value], patch: &mut String, files: &mut Vec<ChangedFile>) {
    for d in diffs {
        push_file(d, patch, files);
    }
}

/// A merge request's changes when no checkout on the host has its commits: GitLab's own diff (from
/// the merge base) as a git patch with each file's counts, read page by page: at most
/// [`PATCH_PAGES`], until the patch passes `git.diff`'s cap.
pub(crate) async fn patch(
    cwd: &Path,
    repo: &Repo,
    iid: u32,
) -> Result<(String, Vec<ChangedFile>), ApiError> {
    let mut patch = String::new();
    let mut files = Vec::new();
    for page in 1..=PATCH_PAGES {
        let (list, more) = diffs(cwd, repo, iid, page).await?;
        patch_of(&list, &mut patch, &mut files);
        if !more || patch.len() > DIFF_CAP_BYTES {
            break;
        }
    }
    Ok((patch, files))
}

/// `glab mr merge` arguments (§3.40 "Merge it yourself"): merge or squash (the project's merge
/// method does the rest), the source branch removed on request, pinned to the reviewed head, at
/// once or once the pipeline succeeds (`auto_flag`: this glab's flag for it, from
/// `glab mr merge --help`; set false to merge now, since newer glab defaults it on). Never
/// `--rebase`: glab's rebases the branch, which is no way to merge.
pub(crate) fn merge_args(
    iid: u32,
    repo: &Repo,
    p: &PullMergeParams,
    auto_flag: Option<&str>,
) -> Result<Vec<String>, ApiError> {
    let squash = match p.method {
        MergeMethod::Merge => false,
        MergeMethod::Squash => true,
        MergeMethod::Rebase => {
            return Err(
                ApiError::new("invalid_params", "GitLab has no rebase merge").with_hint(
                    "Merge or squash it; to rebase the branch onto its target first, tell the agent",
                ),
            );
        }
    };
    let mut args: Vec<String> = vec![
        "mr".into(),
        "merge".into(),
        iid.to_string(),
        "-R".into(),
        repo.glab_arg(),
        "--yes".into(),
    ];
    if squash {
        args.push("--squash".into());
    }
    if p.delete_branch {
        args.push("--remove-source-branch".into());
    }
    if let Some(head) = p.head.as_deref() {
        args.extend(["--sha".into(), head.to_string()]);
    }
    match (auto_flag, p.auto) {
        (Some(f), true) => args.push(f.to_string()),
        (Some(f), false) => args.push(format!("{f}=false")),
        (None, true) => {
            return Err(ApiError::new(
                "glab_error",
                "this glab can't merge when the pipeline succeeds",
            )
            .with_hint("Update glab on the host, or merge once the pipeline passed"));
        }
        (None, false) => {}
    }
    Ok(args)
}

/// Turns "merge when the pipeline succeeds" off.
pub(crate) async fn cancel_auto(cwd: &Path, repo: &Repo, iid: u32) -> Result<(), ApiError> {
    let path = format!(
        "projects/{}/merge_requests/{iid}/cancel_merge_when_pipeline_succeeds",
        repo.project_id()
    );
    gl::api_with(cwd, &repo.host, &["-X", "POST", &path], API_TIMEOUT)
        .await
        .map(|_| ())
}

/// The hint for a refused merge, by glab's (GitLab's) words; `behind`: GitLab last said the branch
/// needs a rebase.
pub(crate) fn merge_hint(message: &str, behind: bool) -> Option<&'static str> {
    let l = message.to_lowercase();
    let refused = [
        "405",
        "406",
        "422",
        "method not allowed",
        "not acceptable",
        "cannot be merged",
        "not mergeable",
    ]
    .iter()
    .any(|w| l.contains(w));
    if l.contains("sha does not match") {
        Some("The branch moved since you reviewed it: look at the new commits, then merge again")
    } else if l.contains("conflict") {
        Some(
            "It conflicts with its target branch: tell the agent to rebase it and resolve the conflicts",
        )
    } else if l.contains("rebase") || refused && behind {
        Some("GitLab needs the branch rebased first: tell the agent")
    } else if refused {
        Some(
            "GitLab can't merge it yet (its pipeline, approvals or open threads): merge when the pipeline succeeds, or tell the agent",
        )
    } else {
        None
    }
}
