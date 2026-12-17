//! GitLab's REST answers through `glab api` (its JSON is GitLab's own, stable across glab
//! versions; glab adds the sign-in of the host), read into the words the GitHub paths already
//! use: `OPEN` / `MERGED` / `CLOSED`, GitHub's merge states, check counts from the head pipeline's
//! jobs. A merge request's number is its `iid` (`!12`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde_json::Value;
use tf_proto::{ApiError, ChecksSummary, CleanupPr, Forge, Millis, PrInfo};

use super::Repo;
use super::cli::{glab, glab_failure};

/// One `glab api` read.
pub const API_TIMEOUT: Duration = Duration::from_secs(30);
/// Merge requests of one source branch read at once (newest first).
const BRANCH_MRS: u32 = 20;

/// Percent-encodes a path or query value for GitLab's REST paths (`group/sub/p` →
/// `group%2Fsub%2Fp`): everything but RFC 3986's unreserved characters.
pub fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `glab api --hostname <host> <path>`, as JSON.
pub async fn api(cwd: &Path, host: &str, path: &str, timeout: Duration) -> Result<Value, ApiError> {
    api_with(cwd, host, &[path], timeout).await
}

/// `glab api --hostname <host> <args…>` (a method, fields), as JSON (`null` for an empty answer).
pub async fn api_with(
    cwd: &Path,
    host: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<Value, ApiError> {
    let mut argv = vec!["api", "--hostname", host];
    argv.extend_from_slice(args);
    let out = glab(cwd, &argv, timeout).await?;
    if !out.ok() {
        return Err(glab_failure(&out, host));
    }
    if out.stdout.iter().all(u8::is_ascii_whitespace) {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&out.stdout)
        .map_err(|e| ApiError::new("glab_error", format!("unexpected glab answer: {e}")))
}

/// GitLab's merge request state in GitHub's words: `opened` → `OPEN`, `merged` → `MERGED`,
/// `closed` and `locked` → `CLOSED`.
pub fn state_word(state: &str) -> &'static str {
    match state {
        "merged" => "MERGED",
        "closed" | "locked" => "CLOSED",
        _ => "OPEN",
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// An open merge request's `detailed_merge_status` (GitLab ≥ 15.6; else the older
/// `merge_status`) as GitHub's `mergeStateStatus` and whether it can merge.
pub fn merge_state(mr: &Value) -> (Option<String>, Option<bool>) {
    if str_of(mr, "state") != Some("opened") {
        return (None, None);
    }
    let conflicts = mr
        .get("has_conflicts")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let (word, mergeable) = match str_of(mr, "detailed_merge_status") {
        Some(_) if conflicts => ("DIRTY", Some(false)),
        Some("mergeable") => ("CLEAN", Some(true)),
        Some("conflict") => ("DIRTY", Some(false)),
        Some("need_rebase") => ("BEHIND", Some(true)),
        Some("draft_status") => ("DRAFT", None),
        Some("checking" | "unchecked" | "preparing" | "approvals_syncing") => ("UNKNOWN", None),
        Some(_) => ("BLOCKED", None),
        None => match str_of(mr, "merge_status") {
            Some("can_be_merged") => ("CLEAN", Some(true)),
            Some("cannot_be_merged") => ("DIRTY", Some(false)),
            _ if conflicts => ("DIRTY", Some(false)),
            _ => ("UNKNOWN", None),
        },
    };
    (Some(word.to_string()), mergeable)
}

/// How one job counts in a check summary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobVerdict {
    Pass,
    Fail,
    Pending,
}

/// A job's `status` as GitHub's check buckets count it: `success`, `skipped`, `manual` and a
/// failure that is allowed pass; `failed` and `canceled` fail; the rest (`running`, `pending`,
/// `created`, `waiting_for_resource`, `preparing`, `scheduled`) pend.
pub fn job_verdict(status: &str, allow_failure: bool) -> JobVerdict {
    match status {
        "success" | "skipped" | "manual" => JobVerdict::Pass,
        "failed" if allow_failure => JobVerdict::Pass,
        "failed" | "canceled" | "canceling" => JobVerdict::Fail,
        _ => JobVerdict::Pending,
    }
}

/// The counts of a pipeline's jobs (`GET …/pipelines/:id/jobs`, which lists each job's latest
/// run); `None` without jobs.
pub fn checks_of_jobs(jobs: &Value) -> Option<ChecksSummary> {
    let jobs = jobs.as_array().filter(|a| !a.is_empty())?;
    let mut s = ChecksSummary {
        passed: 0,
        failed: 0,
        pending: 0,
    };
    for j in jobs {
        let allow = j
            .get("allow_failure")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        match job_verdict(str_of(j, "status").unwrap_or(""), allow) {
            JobVerdict::Pass => s.passed += 1,
            JobVerdict::Fail => s.failed += 1,
            JobVerdict::Pending => s.pending += 1,
        }
    }
    Some(s)
}

fn time(v: &Value, key: &str) -> Option<Millis> {
    str_of(v, key)?
        .parse::<jiff::Timestamp>()
        .ok()
        .map(|t| t.as_millisecond())
}

fn draft(mr: &Value) -> bool {
    mr.get("draft")
        .or_else(|| mr.get("work_in_progress"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// A merge request (`GET …/merge_requests/:iid` or a list's entry) as the Ship panel's and the
/// cards' `PrInfo`.
pub fn pr_info(mr: &Value, checks: Option<ChecksSummary>) -> Option<PrInfo> {
    let (merge_state, mergeable) = merge_state(mr);
    Some(PrInfo {
        number: mr.get("iid")?.as_u64()? as u32,
        url: str_of(mr, "web_url")?.to_string(),
        title: str_of(mr, "title").unwrap_or_default().to_string(),
        state: state_word(str_of(mr, "state").unwrap_or("opened")).to_string(),
        draft: draft(mr),
        mergeable,
        checks,
        merge_state,
        base_ref: str_of(mr, "target_branch").map(str::to_string),
        forge: Some(Forge::Gitlab),
        head_sha: str_of(mr, "sha").map(str::to_string),
    })
}

/// A merge request as Cleanup's `CleanupPr`.
pub fn cleanup_pr(mr: &Value) -> Option<CleanupPr> {
    let state = state_word(str_of(mr, "state").unwrap_or("opened"));
    Some(CleanupPr {
        number: mr.get("iid")?.as_u64()? as u32,
        url: str_of(mr, "web_url")?.to_string(),
        title: str_of(mr, "title").unwrap_or_default().to_string(),
        closed_at: match state {
            "MERGED" => time(mr, "merged_at").or_else(|| time(mr, "closed_at")),
            "CLOSED" => time(mr, "closed_at").or_else(|| time(mr, "updated_at")),
            _ => None,
        },
        draft: draft(mr),
        state: state.to_string(),
        forge: Some(Forge::Gitlab),
    })
}

/// A merged or closed merge request whose head commit is none of `heads` (the worktree's HEAD,
/// its upstream) belongs to an earlier use of the branch name, as Cleanup's GitHub rule says.
/// Open ones, and answers without a commit on either side, stand.
pub fn is_this_head(mr: &Value, heads: &[&str]) -> bool {
    if state_word(str_of(mr, "state").unwrap_or("opened")) == "OPEN" {
        return true;
    }
    let heads: Vec<&str> = heads.iter().copied().filter(|h| !h.is_empty()).collect();
    let Some(sha) = str_of(mr, "sha") else {
        return true;
    };
    heads.is_empty()
        || heads
            .iter()
            .any(|h| sha.starts_with(h) || h.starts_with(sha))
}

/// The branch's merge request among `mrs` (newest first), as gh picks a branch's pull request:
/// an open one first, else the newest merged or closed one that ends at one of `heads`.
pub fn pick<'a>(mrs: &'a [Value], heads: &[&str]) -> Option<&'a Value> {
    mrs.iter()
        .find(|m| str_of(m, "state") == Some("opened"))
        .or_else(|| mrs.iter().find(|m| is_this_head(m, heads)))
}

/// The merge requests whose source branch is `branch`, newest first: in the remote's project,
/// and when there are none and that project is a fork, those it opened in its parent.
pub async fn branch_mrs(
    cwd: &Path,
    repo: &Repo,
    branch: &str,
    timeout: Duration,
) -> Result<Vec<Value>, ApiError> {
    let list = |project: String| {
        format!(
            "projects/{project}/merge_requests?source_branch={}&state=all&order_by=updated_at&sort=desc&per_page={BRANCH_MRS}",
            encode(branch)
        )
    };
    let own = api(cwd, &repo.host, &list(repo.project_id()), timeout).await?;
    let own = own.as_array().cloned().unwrap_or_default();
    if !own.is_empty() {
        return Ok(own);
    }
    let project = api(
        cwd,
        &repo.host,
        &format!("projects/{}", repo.project_id()),
        timeout,
    )
    .await?;
    let (Some(id), Some(parent)) = (
        project.get("id").and_then(Value::as_u64),
        project
            .pointer("/forked_from_project/id")
            .and_then(Value::as_u64),
    ) else {
        return Ok(vec![]);
    };
    let theirs = api(cwd, &repo.host, &list(parent.to_string()), timeout).await?;
    Ok(theirs
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| m.get("source_project_id").and_then(Value::as_u64) == Some(id))
        .cloned()
        .collect())
}

static AUTO_FLAGS: LazyLock<Mutex<HashMap<PathBuf, Option<&'static str>>>> =
    LazyLock::new(Default::default);

/// The flag of `glab mr merge` that merges once the pipeline succeeds: `--auto-merge` (newer
/// glab, on by default), `--when-pipeline-succeeds` (older glab), or `None`. Read once per glab
/// binary from `glab mr merge --help`.
pub async fn auto_merge_flag(cwd: &Path) -> Option<&'static str> {
    let bin = super::cli::glab_bin().ok()?;
    if let Some(known) = AUTO_FLAGS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&bin)
    {
        return *known;
    }
    let out = super::cli::glab_with(
        &bin,
        cwd,
        &["mr", "merge", "--help"],
        &[],
        Duration::from_secs(15),
    )
    .await
    .ok()?;
    let help = format!("{}\n{}", out.stdout_str(), out.stderr);
    let flag = auto_flag_in(&help);
    AUTO_FLAGS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(bin, flag);
    flag
}

fn auto_flag_in(help: &str) -> Option<&'static str> {
    if help.contains("--auto-merge") {
        Some("--auto-merge")
    } else if help.contains("--when-pipeline-succeeds") {
        Some("--when-pipeline-succeeds")
    } else {
        None
    }
}

/// `glab mr merge` arguments that merge now instead of waiting for the pipeline
/// (`--auto-merge=false`), where this glab has the switch.
pub async fn auto_merge_off(cwd: &Path) -> Vec<String> {
    auto_merge_flag(cwd)
        .await
        .map(|f| vec![format!("{f}=false")])
        .unwrap_or_default()
}

/// A merge request's notes, oldest first (`GET …/merge_requests/:iid/notes`, up to 100 per page,
/// `page` from 1): GitLab's own JSON, each with `id`, `body`, `author.username`, `created_at`,
/// `updated_at`, `system` (GitLab's own event notes), `type` (`DiffNote` on a line, with its
/// `position`, `DiscussionNote` in a thread, `null` alone), `resolvable`, `resolved`.
pub async fn mr_notes(
    cwd: &Path,
    host: &str,
    project: &str,
    iid: u64,
    page: u32,
    timeout: Duration,
) -> Result<Vec<Value>, ApiError> {
    let path = format!(
        "projects/{project}/merge_requests/{iid}/notes?sort=asc&order_by=created_at&per_page=100&page={page}"
    );
    Ok(api(cwd, host, &path, timeout)
        .await?
        .as_array()
        .cloned()
        .unwrap_or_default())
}

/// One merge request (`GET …/merge_requests/:iid`) in its target project, whose `:id` the list
/// entries carry (`project_id`).
pub async fn mr(
    cwd: &Path,
    host: &str,
    project: &str,
    iid: u64,
    timeout: Duration,
) -> Result<Value, ApiError> {
    api(
        cwd,
        host,
        &format!("projects/{project}/merge_requests/{iid}"),
        timeout,
    )
    .await
}

/// A member's role as `members/all` answers it, by `access_level`: 50 and above owner, 40
/// maintainer, 30 developer, 20 reporter, 15 planner, 10 guest; below (minimal access), a
/// membership not active yet (awaiting a seat, an invitation not accepted), or a user who isn't
/// active (`state`: blocked, banned, deactivated; GitLab always says it): none.
pub fn member_role(member: &Value) -> tf_proto::ForgeRole {
    use tf_proto::ForgeRole as R;
    let active = member.get("state").and_then(Value::as_str) == Some("active");
    if !active
        || member
            .get("membership_state")
            .and_then(Value::as_str)
            .is_some_and(|s| s != "active")
    {
        return R::None;
    }
    match member.get("access_level").and_then(Value::as_u64).unwrap_or(0) {
        50.. => R::Owner,
        40..=49 => R::Maintainer,
        30..=39 => R::Developer,
        20..=29 => R::Reporter,
        15..=19 => R::Planner,
        10..=14 => R::Guest,
        _ => R::None,
    }
}

/// Who among the users `ids` has a role in the project (`project` its encoded path), its groups'
/// members included: `members/all` filtered to them (sorted, each once; at most 100).
pub fn members_path(project: &str, ids: &[u64]) -> String {
    let mut ids = ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    ids.truncate(100);
    let filter: String = ids.iter().map(|id| format!("user_ids%5B%5D={id}&")).collect();
    format!("projects/{project}/members/all?{filter}per_page=100")
}

/// The roles a [`members_path`] answer gives, by user id: whoever it leaves out is no member.
pub fn member_roles(members: &Value) -> HashMap<u64, tf_proto::ForgeRole> {
    members
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m.get("id")?.as_u64()?, member_role(m))))
        .collect()
}

/// The check counts of a merge request's head pipeline (`None` without one).
pub async fn head_checks(
    cwd: &Path,
    host: &str,
    mr: &Value,
    timeout: Duration,
) -> Result<Option<ChecksSummary>, ApiError> {
    let (Some(project), Some(pipeline)) = (
        mr.get("project_id").and_then(Value::as_u64),
        mr.pointer("/head_pipeline/id").and_then(Value::as_u64),
    ) else {
        return Ok(None);
    };
    let jobs = api(
        cwd,
        host,
        &format!("projects/{project}/pipelines/{pipeline}/jobs?per_page=100"),
        timeout,
    )
    .await?;
    Ok(checks_of_jobs(&jobs).or_else(|| {
        // A pipeline without jobs it lists (child pipelines only): its own status counts once.
        let status = mr
            .pointer("/head_pipeline/status")
            .and_then(Value::as_str)?;
        let mut s = ChecksSummary {
            passed: 0,
            failed: 0,
            pending: 0,
        };
        match job_verdict(status, false) {
            JobVerdict::Pass => s.passed = 1,
            JobVerdict::Fail => s.failed = 1,
            JobVerdict::Pending => s.pending = 1,
        }
        Some(s)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/forge/testdata")
            .join(name);
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap()
    }

    #[test]
    fn encodes_paths_and_values() {
        assert_eq!(encode("group/sub/proj"), "group%2Fsub%2Fproj");
        assert_eq!(encode("feat/x y+z"), "feat%2Fx%20y%2Bz");
        assert_eq!(encode("a-b_c.d~e"), "a-b_c.d~e");
    }

    #[test]
    fn an_open_merge_request_with_its_pipeline() {
        let mr = fixture("glab-mr-open.json");
        let checks = checks_of_jobs(&fixture("glab-jobs.json"));
        assert_eq!(
            checks,
            Some(ChecksSummary {
                passed: 3,
                failed: 1,
                pending: 2
            }),
            "an allowed failure and a manual job pass, a cancelled one fails"
        );
        let pr = pr_info(&mr, checks).unwrap();
        assert_eq!((pr.number, pr.state.as_str(), pr.draft), (7, "OPEN", true));
        assert_eq!(
            pr.url,
            "https://gitlab.example.com/lab/sub/repo/-/merge_requests/7"
        );
        assert_eq!(
            (pr.merge_state.as_deref(), pr.mergeable),
            (Some("BEHIND"), Some(true))
        );
        assert_eq!(
            (pr.base_ref.as_deref(), pr.head_sha.as_deref(), pr.forge),
            (
                Some("main"),
                Some("1f3c9a0d2b4e5f60718293a4b5c6d7e8f9012345"),
                Some(Forge::Gitlab)
            )
        );
    }

    #[test]
    fn merge_states_in_githubs_words() {
        let open = |status: &str, conflicts: bool| {
            merge_state(
                &serde_json::json!({"state": "opened", "detailed_merge_status": status, "has_conflicts": conflicts}),
            )
        };
        assert_eq!(open("mergeable", false), (Some("CLEAN".into()), Some(true)));
        assert_eq!(
            open("mergeable", true),
            (Some("DIRTY".into()), Some(false)),
            "conflicts win"
        );
        assert_eq!(open("conflict", false), (Some("DIRTY".into()), Some(false)));
        assert_eq!(
            open("need_rebase", false),
            (Some("BEHIND".into()), Some(true))
        );
        assert_eq!(open("not_approved", false), (Some("BLOCKED".into()), None));
        assert_eq!(
            open("ci_still_running", false),
            (Some("BLOCKED".into()), None)
        );
        assert_eq!(
            open("discussions_not_resolved", false),
            (Some("BLOCKED".into()), None)
        );
        assert_eq!(open("draft_status", false), (Some("DRAFT".into()), None));
        assert_eq!(open("checking", false), (Some("UNKNOWN".into()), None));
        let old = merge_state(
            &serde_json::json!({"state": "opened", "merge_status": "cannot_be_merged"}),
        );
        assert_eq!(
            old,
            (Some("DIRTY".into()), Some(false)),
            "GitLab before detailed_merge_status"
        );
        assert_eq!(
            merge_state(
                &serde_json::json!({"state": "merged", "detailed_merge_status": "not_open"})
            ),
            (None, None)
        );
    }

    #[test]
    fn settled_merge_requests_for_cleanup() {
        let merged = cleanup_pr(&fixture("glab-mr-merged.json")).unwrap();
        assert_eq!(
            (
                merged.number,
                merged.state.as_str(),
                merged.closed_at,
                merged.forge
            ),
            (5, "MERGED", Some(1_792_497_600_000), Some(Forge::Gitlab))
        );
        let closed = cleanup_pr(&serde_json::json!({"iid": 3, "web_url": "u", "state": "closed", "closed_at": "2026-10-01T00:00:00Z", "work_in_progress": true})).unwrap();
        assert_eq!(
            (
                closed.state.as_str(),
                closed.draft,
                closed.closed_at.is_some()
            ),
            ("CLOSED", true, true)
        );
        let locked =
            cleanup_pr(&serde_json::json!({"iid": 4, "web_url": "u", "state": "locked"})).unwrap();
        assert_eq!(locked.state, "CLOSED");
        assert_eq!(cleanup_pr(&serde_json::json!({"web_url": "u"})), None);
    }

    #[test]
    fn the_branchs_merge_request_by_its_head() {
        let mrs: Vec<Value> = fixture("glab-mr-list.json").as_array().unwrap().clone();
        let iid = |v: Option<&Value>| v.and_then(|m| m.get("iid")).and_then(Value::as_u64);
        // The list holds a merged !5 (head 9a8b7c6…) and a closed !2 of an earlier use of the name.
        assert_eq!(iid(pick(&mrs, &["9a8b7c6"])), Some(5));
        assert_eq!(
            iid(pick(&mrs, &["0000000", "deadbeef00"])),
            Some(2),
            "the upstream's head counts too"
        );
        assert_eq!(
            iid(pick(&mrs, &["1234567"])),
            None,
            "settled ones of other heads are not this worktree's"
        );
        assert_eq!(
            iid(pick(&mrs, &[])),
            Some(5),
            "without a head the newest stands"
        );
        let with_open: Vec<Value> =
            std::iter::once(serde_json::json!({"iid": 9, "state": "opened", "sha": "ffff"}))
                .chain(mrs.iter().cloned())
                .collect();
        assert_eq!(
            iid(pick(&with_open, &["1234567"])),
            Some(9),
            "an open one first, whatever its head"
        );
    }

    #[test]
    fn the_auto_merge_switch_by_glab_version() {
        assert_eq!(
            auto_flag_in(
                "      --auto-merge              Set auto-merge. (default true)\n  -d, --remove-source-branch"
            ),
            Some("--auto-merge")
        );
        assert_eq!(
            auto_flag_in(
                "  --when-pipeline-succeeds   Merge only when pipeline succeeds (default true)"
            ),
            Some("--when-pipeline-succeeds")
        );
        assert_eq!(auto_flag_in("  -s, --squash"), None);
    }

    #[test]
    fn job_verdicts() {
        assert_eq!(job_verdict("failed", true), JobVerdict::Pass);
        assert_eq!(job_verdict("canceled", false), JobVerdict::Fail);
        assert_eq!(
            job_verdict("waiting_for_resource", false),
            JobVerdict::Pending
        );
        assert_eq!(job_verdict("manual", false), JobVerdict::Pass);
        assert_eq!(checks_of_jobs(&serde_json::json!([])), None);
    }
}
