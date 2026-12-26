//! `gh.*` methods: pull request status, create and merge for the board's cards and Review's
//! Ship panel, through the GitHub CLI, or through the GitLab CLI for a repository on GitLab
//! (architecture §3.41: its merge request in the same shapes, `forge: gitlab`). Their sign-ins
//! live in [`crate::ops::gh_auth`] (`gh.authStatus`, `gh.authStart`) and
//! [`crate::forge::glab_auth`] (`glab.authStatus`, `glab.authStart`).

use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use tf_proto::{ApiError, ChecksSummary, Empty, Forge, HostMethod, MergeMethod, PrCreateParams, PrInfo, PrMergeParams, PrStatusResult};

use crate::clients::ClientHandle;
use crate::forge::cli::{gh, gh_failure, glab, glab_failure, is_no_pr};
use crate::forge::{self, gitlab, Repo};
use crate::ops::fs::resolve_path;
use crate::ops::git;
use crate::ops::gh_auth;
use crate::ops::{to_value, Ctx};

const PR_FIELDS: &str = "number,url,title,state,isDraft,mergeable,statusCheckRollup,mergeStateStatus,baseRefName";
/// One read. Public, like [`GH_SLOW`], for the app's request timeouts (tf-client `timeout_for`).
pub const GH_TIMEOUT: Duration = Duration::from_secs(60);
/// `gh pr create` and `gh pr merge`, `glab`'s alike.
pub const GH_SLOW: Duration = Duration::from_secs(180);
const QUICK: Duration = Duration::from_secs(10);

pub async fn handle(ctx: &Ctx, req: HostMethod, _client: &ClientHandle) -> Result<Value, ApiError> {
    match req {
        HostMethod::GhPrStatus(p) => to_value(pr_status(&resolve_path(&p.cwd)?).await?),
        HostMethod::GhPrCreate(p) => to_value(pr_create(&p).await?),
        HostMethod::GhPrMerge(p) => to_value(pr_merge(&p).await?),
        HostMethod::GhAuthStatusReq(_) => to_value(gh_auth::auth_status(ctx).await?),
        HostMethod::GhAuthStart(p) => to_value(gh_auth::auth_start(ctx, p).await?),
        other => Err(ApiError::new("unknown_method", format!("{} is not a gh method", other.name()))),
    }
}

/// Parses `gh pr view --json` with [`PR_FIELDS`].
pub(crate) fn parse_pr(v: &Value) -> Option<PrInfo> {
    let mergeable = match v.get("mergeable").and_then(Value::as_str) {
        Some("MERGEABLE") => Some(true),
        Some("CONFLICTING") => Some(false),
        _ => None,
    };
    let checks = v.get("statusCheckRollup").and_then(Value::as_array).filter(|a| !a.is_empty()).map(|items| {
        let mut s = ChecksSummary { passed: 0, failed: 0, pending: 0 };
        for it in items {
            // CheckRun: status + conclusion; StatusContext: state.
            let conclusion = it.get("conclusion").and_then(Value::as_str).unwrap_or("");
            let status = it.get("status").and_then(Value::as_str).unwrap_or("");
            let state = it.get("state").and_then(Value::as_str).unwrap_or("");
            let verdict = if !state.is_empty() { state } else if status == "COMPLETED" || !conclusion.is_empty() { conclusion } else { "PENDING" };
            match verdict {
                "SUCCESS" | "NEUTRAL" | "SKIPPED" => s.passed += 1,
                "FAILURE" | "ERROR" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" | "STALE" => s.failed += 1,
                _ => s.pending += 1,
            }
        }
        s
    });
    Some(PrInfo {
        number: v.get("number")?.as_u64()? as u32,
        url: v.get("url")?.as_str()?.to_string(),
        title: v.get("title").and_then(Value::as_str).unwrap_or_default().to_string(),
        state: v.get("state").and_then(Value::as_str).unwrap_or("OPEN").to_string(),
        draft: v.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        mergeable,
        checks,
        merge_state: v.get("mergeStateStatus").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
        base_ref: v.get("baseRefName").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
        forge: None,
        head_sha: v.get("headRefOid").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
    })
}

async fn view(cwd: &Path, selector: Option<&str>) -> Result<Option<PrInfo>, ApiError> {
    let mut args = vec!["pr", "view"];
    if let Some(s) = selector {
        args.push(s);
    }
    let fields = format!("{PR_FIELDS},headRefOid");
    args.extend(["--json", fields.as_str()]);
    let out = gh(cwd, &args, GH_TIMEOUT).await?;
    if !out.ok() {
        return if is_no_pr(&out) { Ok(None) } else { Err(gh_failure(&out)) };
    }
    let v: Value = serde_json::from_slice(&out.stdout).map_err(|e| ApiError::new("gh_error", format!("unexpected gh output: {e}")))?;
    Ok(parse_pr(&v))
}

pub async fn pr_status(cwd: &Path) -> Result<PrStatusResult, ApiError> {
    let root = git::toplevel(cwd).await?;
    if let Some(repo) = forge::gitlab_repo(&root).await {
        return Ok(PrStatusResult { pr: mr_status(&root, &repo).await?, forge: Some(Forge::Gitlab) });
    }
    Ok(PrStatusResult { pr: view(&root, None).await?, forge: None })
}

pub async fn pr_create(p: &PrCreateParams) -> Result<PrInfo, ApiError> {
    if p.title.trim().is_empty() {
        return Err(ApiError::new("invalid_params", "pull request title is empty"));
    }
    let root = git::toplevel(&resolve_path(&p.cwd)?).await?;
    if let Some(repo) = forge::gitlab_repo(&root).await {
        return mr_create(&root, &repo, p).await;
    }
    let mut args = vec!["pr", "create", "--title", p.title.trim(), "--body", p.body.as_str()];
    if p.draft {
        args.push("--draft");
    }
    if let Some(base) = p.base.as_deref().filter(|b| !b.trim().is_empty()) {
        args.extend(["--base", base]);
    }
    let out = gh(&root, &args, GH_SLOW).await?;
    if !out.ok() {
        return Err(gh_failure(&out));
    }
    // gh prints the new PR URL as the last stdout line.
    let stdout = out.stdout_str();
    let url = stdout.lines().rev().map(str::trim).find(|l| l.starts_with("http")).map(str::to_string);
    match view(&root, url.as_deref()).await? {
        Some(pr) => Ok(pr),
        None => Err(ApiError::new("gh_error", "the pull request was created but could not be read back").with_hint(url.unwrap_or_default())),
    }
}

pub async fn pr_merge(p: &PrMergeParams) -> Result<Empty, ApiError> {
    let root = git::toplevel(&resolve_path(&p.cwd)?).await?;
    if let Some(repo) = forge::gitlab_repo(&root).await {
        return mr_merge(&root, &repo, p).await;
    }
    let method = match p.method {
        MergeMethod::Merge => "--merge",
        MergeMethod::Squash => "--squash",
        MergeMethod::Rebase => "--rebase",
    };
    let mut args = vec!["pr", "merge", method];
    if p.delete_branch {
        args.push("--delete-branch");
    }
    if let Some(head) = p.head.as_deref().filter(|h| !h.is_empty()) {
        args.extend(["--match-head-commit", head]);
    }
    let out = gh(&root, &args, GH_SLOW).await?;
    if !out.ok() {
        let mut err = gh_failure(&out);
        let lower = err.message.to_lowercase();
        // In a linked worktree, gh cannot switch the local checkout to the base branch
        // after deleting; the remote merge itself already succeeded in that case.
        if p.delete_branch && (lower.contains("is already used by worktree") || lower.contains("already checked out")) {
            err.hint = Some("The PR was merged, but the local branch could not be deleted because it is checked out in a worktree. Remove the worktree to finish.".into());
        }
        return Err(err);
    }
    Ok(Empty {})
}

// ───────────────────────────── GitLab ─────────────────────────────

/// The checkout's branch and the commits a settled merge request of it may end at: HEAD and the
/// branch's remote-tracking ref (a merge that rebased the branch on GitLab ends at the rebased
/// head, which a fetch brings).
async fn branch_heads(root: &Path, repo: &Repo) -> Result<Option<(String, Vec<String>)>, ApiError> {
    let head = git::git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"], QUICK).await?;
    if !head.ok() {
        return Ok(None);
    }
    let branch = head.line();
    let tracking = format!("refs/remotes/{}/{branch}", repo.remote);
    let upstream_args = ["rev-parse", "--verify", "--quiet", tracking.as_str()];
    let (sha, upstream) = tokio::join!(git::git(root, &["rev-parse", "--verify", "--quiet", "HEAD"], QUICK), git::git(root, &upstream_args, QUICK));
    let heads = [sha, upstream].into_iter().filter_map(|o| o.ok().filter(|o| o.ok()).map(|o| o.line())).filter(|s| !s.is_empty()).collect();
    Ok(Some((branch, heads)))
}

/// The branch's merge request: an open one, read whole with its pipeline's checks; else a merged
/// or closed one that ends at the checkout's head ([`gitlab::pick`]).
async fn mr_status(root: &Path, repo: &Repo) -> Result<Option<PrInfo>, ApiError> {
    let Some((branch, heads)) = branch_heads(root, repo).await? else { return Ok(None) };
    let mrs = gitlab::branch_mrs(root, repo, &branch, gitlab::API_TIMEOUT).await?;
    let heads: Vec<&str> = heads.iter().map(String::as_str).collect();
    let Some(found) = gitlab::pick(&mrs, &heads) else { return Ok(None) };
    if found.get("state").and_then(Value::as_str) != Some("opened") {
        return Ok(gitlab::pr_info(found, None));
    }
    let (Some(project), Some(iid)) = (found.get("project_id").and_then(Value::as_u64), found.get("iid").and_then(Value::as_u64)) else {
        return Ok(gitlab::pr_info(found, None));
    };
    let full = gitlab::mr(root, &repo.host, &project.to_string(), iid, gitlab::API_TIMEOUT).await?;
    let checks = gitlab::head_checks(root, &repo.host, &full, gitlab::API_TIMEOUT).await?;
    Ok(gitlab::pr_info(&full, checks))
}

/// The open merge request of the checkout's branch, read whole.
async fn open_mr(root: &Path, repo: &Repo) -> Result<Value, ApiError> {
    let none = || ApiError::new("glab_error", "there is no open merge request for this branch").with_hint("Create one first.");
    let Some((branch, _)) = branch_heads(root, repo).await? else { return Err(none()) };
    let mrs = gitlab::branch_mrs(root, repo, &branch, gitlab::API_TIMEOUT).await?;
    let found = mrs.iter().find(|m| m.get("state").and_then(Value::as_str) == Some("opened")).ok_or_else(none)?;
    let project = found.get("project_id").and_then(Value::as_u64).ok_or_else(none)?;
    let iid = found.get("iid").and_then(Value::as_u64).ok_or_else(none)?;
    gitlab::mr(root, &repo.host, &project.to_string(), iid, gitlab::API_TIMEOUT).await
}

/// `glab mr create` for the checkout's branch: title, description, draft, target branch (else
/// the project's default), never pushing (as gh, the branch must be on the remote first).
async fn mr_create(root: &Path, repo: &Repo, p: &PrCreateParams) -> Result<PrInfo, ApiError> {
    let Some((branch, _)) = branch_heads(root, repo).await? else {
        return Err(ApiError::new("invalid_params", "the checkout is not on a branch").with_hint("Check out a branch before creating a merge request."));
    };
    let target = repo.glab_arg();
    // glab opens an editor for a description of `-`; Markdown shows `\-` as that dash.
    let body = if p.body.trim() == "-" { "\\-" } else { p.body.as_str() };
    let mut args = vec!["mr", "create", "--title", p.title.trim(), "--description", body, "--source-branch", branch.as_str(), "--yes", "-R", target.as_str()];
    if p.draft {
        args.push("--draft");
    }
    if let Some(base) = p.base.as_deref().filter(|b| !b.trim().is_empty()) {
        args.extend(["--target-branch", base]);
    }
    let out = glab(root, &args, GH_SLOW).await?;
    if !out.ok() {
        let mut err = glab_failure(&out, &repo.host);
        let lower = out.message().to_lowercase();
        if lower.contains("push") || lower.contains("source branch") && lower.contains("not") || lower.contains("does not exist") {
            err.hint = Some("Push the branch (with at least one commit beyond the target) before creating a merge request.".into());
        }
        return Err(err);
    }
    // glab prints the new merge request's address (`…/-/merge_requests/<iid>`).
    let printed = format!("{}\n{}", out.stdout_str(), out.stderr);
    let iid = printed.split_whitespace().find_map(|w| match forge::remote::change_url(w) {
        Some((Forge::Gitlab, _, _, n)) => Some(n),
        _ => None,
    });
    let read_back = match iid {
        Some(iid) => gitlab::mr(root, &repo.host, &repo.project_id(), iid, gitlab::API_TIMEOUT).await.ok(),
        None => open_mr(root, repo).await.ok(),
    };
    match read_back {
        Some(mr) => {
            let checks = gitlab::head_checks(root, &repo.host, &mr, gitlab::API_TIMEOUT).await.unwrap_or(None);
            gitlab::pr_info(&mr, checks).ok_or_else(|| ApiError::new("glab_error", "unexpected glab answer"))
        }
        None => Err(ApiError::new("glab_error", "the merge request was created but could not be read back").with_hint(printed.trim().to_string())),
    }
}

/// `glab mr merge` of the branch's open merge request: merge or squash (GitLab's project merge
/// method decides how), the source branch removed on request, pinned to the head the user saw.
/// Never waits for the pipeline instead of merging (`--auto-merge=false`): the Ship panel merges
/// now or says why not.
async fn mr_merge(root: &Path, repo: &Repo, p: &PrMergeParams) -> Result<Empty, ApiError> {
    if p.method == MergeMethod::Rebase {
        return Err(ApiError::new("invalid_params", "GitLab merges with a merge commit or a squash")
            .with_hint("Pick Merge or Squash: the project's merge method (merge commit, semi-linear, fast-forward) decides the rest."));
    }
    let mr = open_mr(root, repo).await?;
    let iid = mr.get("iid").and_then(Value::as_u64).unwrap_or_default().to_string();
    let head = p.head.clone().filter(|h| !h.is_empty()).or_else(|| mr.get("sha").and_then(Value::as_str).map(str::to_string));
    let target = repo.glab_arg();
    let mut args = vec!["mr", "merge", iid.as_str(), "-R", target.as_str(), "--yes"];
    if p.method == MergeMethod::Squash {
        args.push("--squash");
    }
    if p.delete_branch {
        args.push("--remove-source-branch");
    }
    if let Some(head) = head.as_deref() {
        args.extend(["--sha", head]);
    }
    let auto_flag = gitlab::auto_merge_off(root).await;
    args.extend(auto_flag.iter().map(String::as_str));
    let out = glab(root, &args, GH_SLOW).await?;
    if !out.ok() {
        return Err(glab_failure(&out, &repo.host));
    }
    Ok(Empty {})
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_pr_view_json() {
        let v = json!({
            "number": 42, "url": "https://github.com/o/r/pull/42", "title": "Add thing", "state": "OPEN",
            "isDraft": true, "mergeable": "CONFLICTING", "mergeStateStatus": "DIRTY", "baseRefName": "main", "headRefOid": "abc123",
            "statusCheckRollup": [
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS"},
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE"},
                {"__typename": "CheckRun", "status": "IN_PROGRESS", "conclusion": ""},
                {"__typename": "StatusContext", "state": "SUCCESS"},
                {"__typename": "StatusContext", "state": "PENDING"},
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SKIPPED"}
            ]
        });
        let pr = parse_pr(&v).unwrap();
        assert_eq!(pr.number, 42);
        assert!(pr.draft);
        assert_eq!(pr.mergeable, Some(false));
        assert_eq!((pr.merge_state.as_deref(), pr.base_ref.as_deref(), pr.head_sha.as_deref(), pr.forge), (Some("DIRTY"), Some("main"), Some("abc123"), None));
        assert_eq!(pr.checks, Some(ChecksSummary { passed: 3, failed: 1, pending: 2 }));
        let none = parse_pr(&json!({"number": 1, "url": "u", "title": "t", "state": "MERGED", "isDraft": false, "mergeable": "UNKNOWN", "statusCheckRollup": []})).unwrap();
        assert_eq!((none.mergeable, none.checks, none.merge_state, none.base_ref), (None, None, None, None));
    }

    #[tokio::test]
    async fn status_without_github_remote_is_gh_error() {
        if git::resolve_bin("gh").is_none() {
            return;
        }
        let td = crate::ops::git::tests::fixture();
        let err = pr_status(td.path()).await.unwrap_err();
        assert_eq!(err.code, "gh_error");
    }
}
