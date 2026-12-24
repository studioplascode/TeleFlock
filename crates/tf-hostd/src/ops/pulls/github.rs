//! Pull requests and repositories as GitHub has them, through `gh` on the host (§3.40 "Live data"):
//! `gh pr view --json …` parsed into [`PullRequest`], the repository's merge settings, and one cache
//! for the daemon, so every device and set showing a pull request shares one read and GitHub's rate
//! limits hold every read back for a while. GitLab's merge requests go through the same cache
//! ([`super::gitlab`] reads them), by forge, repository and number, with their own rate-limit pause.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tf_proto::{
    ApiError, CheckBucket, ChecksSummary, Forge, MergeMethod, Millis, PullAutoMerge, PullCheck,
    PullFile, PullRepo, PullRequest, PullReview,
};

use super::{SetRepo, Words};
use crate::forge::cli::{gh, gh_failure, is_no_pr};
use crate::forge::{Repo, remote};
use crate::util::now_ms;

/// What `gh pr view --json` is asked for.
pub(crate) const PULL_FIELDS: &str = "number,url,title,body,state,isDraft,author,baseRefName,baseRefOid,headRefName,headRefOid,headRepositoryOwner,\
isCrossRepository,mergeable,mergeStateStatus,reviewDecision,latestReviews,statusCheckRollup,additions,deletions,changedFiles,files,labels,\
createdAt,updatedAt,mergedAt,closedAt,mergedBy,autoMergeRequest";
const REPO_FIELDS: &str = "nameWithOwner,url,defaultBranchRef,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,viewerDefaultMergeMethod,deleteBranchOnMerge,viewerPermission";

pub(crate) const GH_TIMEOUT: Duration = Duration::from_secs(45);
/// A pull request whose checks run, whose mergeability GitHub still computes or that waits to
/// auto-merge is read again after this long.
const TTL_MOVING: Duration = Duration::from_secs(15);
const TTL_SETTLED: Duration = Duration::from_secs(60);
/// Merged or closed: little changes.
const TTL_ENDED: Duration = Duration::from_secs(600);
/// `refresh` reads again only an answer at least this old.
const REFRESH_MIN: Duration = Duration::from_secs(5);
const REPO_TTL: Duration = Duration::from_secs(600);
/// GitHub's rate limits: no read for this long after the first hit, doubling up to [`BACKOFF_MAX`].
const BACKOFF_MIN: Duration = Duration::from_secs(60);
const BACKOFF_MAX: Duration = Duration::from_secs(900);

/// A GitHub time; GitHub's zero time (`0001-01-01T00:00:00Z`, a check run still running) is none.
fn ts(v: Option<&Value>) -> Option<Millis> {
    v?.as_str()?
        .parse::<jiff::Timestamp>()
        .ok()
        .map(|t| t.as_millisecond())
        .filter(|ms| *ms > 0)
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn login(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(|a| a.get("login"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn count(v: &Value, key: &str) -> u32 {
    v.get(key)
        .and_then(Value::as_u64)
        .map_or(0, |n| n.min(u32::MAX as u64) as u32)
}

/// GitHub's merge method words (`MERGE`, `SQUASH`, `REBASE`).
pub(crate) fn method_of(s: &str) -> Option<MergeMethod> {
    match s {
        "MERGE" => Some(MergeMethod::Merge),
        "SQUASH" => Some(MergeMethod::Squash),
        "REBASE" => Some(MergeMethod::Rebase),
        _ => None,
    }
}

/// A check's state as `gh pr checks` buckets it (gh's `aggregate.go`), with `STARTUP_FAILURE` and
/// `STALE` failing as `gh.prStatus` counts them: neither will ever pass by itself.
pub(crate) fn bucket(state: &str) -> CheckBucket {
    match state {
        "SUCCESS" => CheckBucket::Pass,
        "SKIPPED" | "NEUTRAL" => CheckBucket::Skipping,
        "ERROR" | "FAILURE" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" | "STALE" => {
            CheckBucket::Fail
        }
        "CANCELLED" => CheckBucket::Cancel,
        _ => CheckBucket::Pending,
    }
}

/// `statusCheckRollup`: check runs (`status` + `conclusion`) and commit statuses (`state`), one per
/// name and workflow (the newest, as gh keeps them).
pub(crate) fn checks_of(rollup: Option<&Value>) -> Vec<PullCheck> {
    let mut out: Vec<PullCheck> = Vec::new();
    for it in rollup.and_then(Value::as_array).into_iter().flatten() {
        let commit_status = it.get("__typename").and_then(Value::as_str) == Some("StatusContext")
            || it.get("context").is_some();
        let (name, state, url, workflow) = if commit_status {
            (
                text(it, "context").unwrap_or_default(),
                text(it, "state").unwrap_or_else(|| "PENDING".into()),
                text(it, "targetUrl"),
                None,
            )
        } else {
            let status = text(it, "status").unwrap_or_default();
            let conclusion = text(it, "conclusion").unwrap_or_default();
            let state = if status == "COMPLETED" || !conclusion.is_empty() {
                if conclusion.is_empty() {
                    "NEUTRAL".to_string()
                } else {
                    conclusion
                }
            } else if status.is_empty() {
                "PENDING".to_string()
            } else {
                status
            };
            (
                text(it, "name").unwrap_or_default(),
                state,
                text(it, "detailsUrl"),
                text(it, "workflowName"),
            )
        };
        if name.is_empty() {
            continue;
        }
        let check = PullCheck {
            bucket: bucket(&state),
            name,
            workflow,
            state,
            url,
            started_at: ts(it.get("startedAt")),
            completed_at: ts(it.get("completedAt")),
        };
        match out
            .iter_mut()
            .find(|c| c.name == check.name && c.workflow == check.workflow)
        {
            Some(seen) if check.started_at.unwrap_or(0) >= seen.started_at.unwrap_or(0) => {
                *seen = check
            }
            Some(_) => {}
            None => out.push(check),
        }
    }
    out
}

/// The checks counted as `gh.prStatus` counts them: skipped and neutral ones pass, cancelled ones fail.
pub(crate) fn summary(checks: &[PullCheck]) -> Option<ChecksSummary> {
    if checks.is_empty() {
        return None;
    }
    let mut s = ChecksSummary {
        passed: 0,
        failed: 0,
        pending: 0,
    };
    for c in checks {
        match c.bucket {
            CheckBucket::Pass | CheckBucket::Skipping => s.passed += 1,
            CheckBucket::Fail | CheckBucket::Cancel => s.failed += 1,
            CheckBucket::Pending => s.pending += 1,
        }
    }
    Some(s)
}

/// `gh pr view --json` with [`PULL_FIELDS`].
pub(crate) fn parse_pull(v: &Value) -> Option<PullRequest> {
    let checks = checks_of(v.get("statusCheckRollup"));
    let auto_merge = v
        .get("autoMergeRequest")
        .filter(|a| a.is_object())
        .map(|a| PullAutoMerge {
            method: a
                .get("mergeMethod")
                .and_then(Value::as_str)
                .and_then(method_of),
            by: login(a, "enabledBy"),
            at: ts(a.get("enabledAt")),
        });
    Some(PullRequest {
        number: u32::try_from(v.get("number")?.as_u64()?).ok()?,
        url: text(v, "url")?,
        title: text(v, "title").unwrap_or_default(),
        body: v
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        state: text(v, "state").unwrap_or_else(|| "OPEN".into()),
        draft: v.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        author: login(v, "author"),
        base_ref: text(v, "baseRefName").unwrap_or_default(),
        base_oid: text(v, "baseRefOid"),
        head_ref: text(v, "headRefName").unwrap_or_default(),
        head_oid: text(v, "headRefOid").unwrap_or_default(),
        head_owner: login(v, "headRepositoryOwner"),
        cross_repo: v
            .get("isCrossRepository")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        mergeable: match v.get("mergeable").and_then(Value::as_str) {
            Some("MERGEABLE") => Some(true),
            Some("CONFLICTING") => Some(false),
            _ => None,
        },
        merge_state: text(v, "mergeStateStatus"),
        review_decision: text(v, "reviewDecision"),
        reviews: v
            .get("latestReviews")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|r| {
                Some(PullReview {
                    author: login(r, "author")?,
                    state: text(r, "state").unwrap_or_default(),
                    at: ts(r.get("submittedAt")),
                })
            })
            .collect(),
        approvals: None,
        checks_summary: summary(&checks),
        checks,
        additions: count(v, "additions"),
        deletions: count(v, "deletions"),
        changed_files: count(v, "changedFiles"),
        files: v
            .get("files")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|f| {
                Some(PullFile {
                    path: text(f, "path")?,
                    additions: count(f, "additions"),
                    deletions: count(f, "deletions"),
                })
            })
            .collect(),
        labels: v
            .get("labels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|l| text(l, "name"))
            .collect(),
        auto_merge,
        created_at: ts(v.get("createdAt")),
        updated_at: ts(v.get("updatedAt")),
        merged_at: ts(v.get("mergedAt")),
        closed_at: ts(v.get("closedAt")),
        merged_by: login(v, "mergedBy"),
    })
}

/// A GitHub repository as `--repo` takes it, from its web address and `nameWithOwner`:
/// `owner/name` on github.com, `host/owner/name` elsewhere.
pub(crate) fn gh_repo(url: &str, name_with_owner: &str) -> String {
    Repo {
        forge: Forge::Github,
        host: remote::parse(url).map_or_else(|| "github.com".to_string(), |r| r.web_host),
        path: name_with_owner.to_string(),
        remote: String::new(),
    }
    .gh_arg()
}

/// `gh repo view --json` with [`REPO_FIELDS`].
pub(crate) fn parse_repo(v: &Value) -> Option<PullRepo> {
    let allowed = |key: &str| v.get(key).and_then(Value::as_bool).unwrap_or(false);
    let methods = [
        ("mergeCommitAllowed", MergeMethod::Merge),
        ("squashMergeAllowed", MergeMethod::Squash),
        ("rebaseMergeAllowed", MergeMethod::Rebase),
    ]
    .into_iter()
    .filter(|(k, _)| allowed(k))
    .map(|(_, m)| m)
    .collect();
    Some(PullRepo {
        name_with_owner: text(v, "nameWithOwner")?,
        default_branch: v.get("defaultBranchRef").and_then(|d| text(d, "name")),
        methods,
        default_method: v
            .get("viewerDefaultMergeMethod")
            .and_then(Value::as_str)
            .and_then(method_of),
        delete_branch_on_merge: allowed("deleteBranchOnMerge"),
        viewer_permission: text(v, "viewerPermission"),
        forge: None,
        limits: Vec::new(),
    })
}

/// GitHub (GitLab) refused for its rate limits (primary or secondary), as gh (glab) reports it.
pub(crate) fn is_rate_limited(message: &str) -> bool {
    let l = message.to_lowercase();
    l.contains("rate limit") || l.contains("http 429") || l.contains("abuse detection")
}

/// How long an answer about `pr` holds.
pub(crate) fn ttl(pr: &PullRequest) -> Duration {
    if pr.state != "OPEN" {
        return TTL_ENDED;
    }
    let moving = pr.checks.iter().any(|c| c.bucket == CheckBucket::Pending)
        || pr.mergeable.is_none()
        || pr.merge_state.as_deref().is_none_or(|s| s == "UNKNOWN")
        || pr.auto_merge.is_some();
    if moving { TTL_MOVING } else { TTL_SETTLED }
}

/// The rate-limit pause: none, or until when, growing while GitHub keeps refusing.
#[derive(Debug, Default)]
pub(crate) struct Backoff {
    until: Option<(Instant, Millis)>,
    step: Option<Duration>,
}

impl Backoff {
    /// GitHub refused for its rate limits.
    pub(crate) fn hit(&mut self, now: Instant, now_ms: Millis) {
        let step = self.step.map_or(BACKOFF_MIN, |s| (s * 2).min(BACKOFF_MAX));
        self.step = Some(step);
        self.until = Some((now + step, now_ms + step.as_millis() as Millis));
    }

    /// GitHub answered.
    pub(crate) fn ok(&mut self) {
        *self = Self::default();
    }

    /// Until when reads wait (epoch milliseconds), while they do.
    pub(crate) fn blocked(&self, now: Instant) -> Option<Millis> {
        self.until.filter(|(at, _)| now < *at).map(|(_, ms)| ms)
    }
}

#[derive(Default)]
struct Slot {
    pr: Option<PullRequest>,
    at: Option<Instant>,
    at_ms: Millis,
}

/// One read of a pull request.
#[derive(Debug, Clone)]
pub(crate) struct Fetched {
    pub pr: PullRequest,
    /// When GitHub answered it.
    pub at: Millis,
    /// Older than it should be: GitHub failed or limits the rate.
    pub stale: bool,
}

/// Every read of the daemon goes through here: GitHub's (gh) and GitLab's (glab), by forge,
/// repository and number.
#[derive(Default)]
pub(crate) struct Cache {
    pulls: Mutex<HashMap<(Forge, String, u32), Arc<tokio::sync::Mutex<Slot>>>>,
    repos: Mutex<HashMap<(Forge, String), (Instant, PullRepo)>>,
    names: Mutex<HashMap<PathBuf, (Instant, Option<String>)>>,
    /// Each forge's rate limits hold back its own reads.
    backoff: Mutex<HashMap<Forge, Backoff>>,
}

fn not_found(n: u32, repo: SetRepo<'_>) -> ApiError {
    let words = repo.words();
    ApiError::new(
        "not_found",
        format!("{} is not a {} of {}", words.n(n), words.noun(), repo.name),
    )
}

/// The pause's error while nothing was read before it.
pub(crate) fn rate_limited(until: Millis, words: Words) -> ApiError {
    let s = ((until - now_ms()).max(0) + 999) / 1000;
    ApiError::new(
        "rate_limited",
        format!(
            "{} limits how often TeleFlock may ask it; it asks again in {s} s",
            words.site()
        ),
    )
    .retryable()
}

impl Cache {
    fn slot(&self, repo: SetRepo<'_>, n: u32) -> Arc<tokio::sync::Mutex<Slot>> {
        self.pulls
            .lock()
            .unwrap()
            .entry((repo.kind(), repo.name.to_string(), n))
            .or_default()
            .clone()
    }

    /// Until when the forge's rate limits hold reads back (epoch milliseconds); `None`: GitHub.
    pub(crate) fn blocked(&self, forge: Option<Forge>) -> Option<Millis> {
        self.backoff
            .lock()
            .unwrap()
            .get(&forge.unwrap_or(Forge::Github))
            .and_then(|b| b.blocked(Instant::now()))
    }

    fn note_failure(&self, forge: Forge, e: &ApiError) {
        if is_rate_limited(&e.message) {
            self.backoff
                .lock()
                .unwrap()
                .entry(forge)
                .or_default()
                .hit(Instant::now(), now_ms());
        }
    }

    /// Pull request `n` of `repo`: the cached answer while it holds ([`ttl`]; `refresh`: unless it
    /// is at least 5 s old), else GitHub's (GitLab's). One read at a time per pull request: callers
    /// meanwhile wait for it and share its answer. A failed read (not a missing pull request) serves
    /// the last answer as stale.
    pub(crate) async fn pull(
        &self,
        cwd: &Path,
        repo: SetRepo<'_>,
        n: u32,
        refresh: bool,
    ) -> Result<Fetched, ApiError> {
        let slot = self.slot(repo, n);
        let mut s = slot.lock().await;
        if let (Some(pr), Some(at)) = (&s.pr, s.at) {
            let age = at.elapsed();
            if age < if refresh { REFRESH_MIN } else { ttl(pr) } {
                return Ok(Fetched {
                    pr: pr.clone(),
                    at: s.at_ms,
                    stale: false,
                });
            }
        }
        if let Some(until) = self.blocked(repo.forge) {
            return match &s.pr {
                Some(pr) => Ok(Fetched {
                    pr: pr.clone(),
                    at: s.at_ms,
                    stale: true,
                }),
                None => Err(rate_limited(until, repo.words())),
            };
        }
        let read = match repo.forge {
            Some(Forge::Gitlab) => match repo.gitlab() {
                Some(project) => super::gitlab::fetch_mr(cwd, &project, n).await,
                None => Err(not_found(n, repo)),
            },
            _ => fetch_pull(cwd, repo, n).await,
        };
        match read {
            Ok(pr) => {
                self.backoff.lock().unwrap().remove(&repo.kind());
                s.pr = Some(pr.clone());
                s.at = Some(Instant::now());
                s.at_ms = now_ms();
                Ok(Fetched {
                    pr,
                    at: s.at_ms,
                    stale: false,
                })
            }
            Err(e) => {
                self.note_failure(repo.kind(), &e);
                match &s.pr {
                    Some(pr) if e.code != "not_found" => Ok(Fetched {
                        pr: pr.clone(),
                        at: s.at_ms,
                        stale: true,
                    }),
                    _ => Err(e),
                }
            }
        }
    }

    /// Tests: the forge just answered `pulls` (and which merges `repo` allows).
    #[cfg(test)]
    pub(crate) async fn answered(&self, repo: SetRepo<'_>, pulls: &[PullRequest]) {
        for pr in pulls {
            *self.slot(repo, pr.number).lock().await = Slot {
                pr: Some(pr.clone()),
                at: Some(Instant::now()),
                at_ms: now_ms(),
            };
        }
        let settings = PullRepo {
            name_with_owner: repo.name.to_string(),
            default_branch: Some("main".into()),
            methods: vec![MergeMethod::Squash],
            default_method: Some(MergeMethod::Squash),
            delete_branch_on_merge: false,
            viewer_permission: None,
            forge: repo.forge,
            limits: vec![],
        };
        self.repos.lock().unwrap().insert(
            (repo.kind(), repo.name.to_string()),
            (Instant::now(), settings),
        );
    }

    /// The next read of pull request `n` goes to GitHub (GitLab): it was merged, its auto-merge
    /// changed.
    pub(crate) async fn forget(&self, repo: SetRepo<'_>, n: u32) {
        self.slot(repo, n).lock().await.at = None;
    }

    /// The repository's merge settings (10 min); `None` when gh (glab) can't tell.
    pub(crate) async fn repo(&self, cwd: &Path, repo: SetRepo<'_>) -> Option<PullRepo> {
        let key = (repo.kind(), repo.name.to_string());
        if let Some((at, r)) = self.repos.lock().unwrap().get(&key)
            && at.elapsed() < REPO_TTL
        {
            return Some(r.clone());
        }
        if self.blocked(repo.forge).is_some() {
            return None;
        }
        let read = match repo.forge {
            Some(Forge::Gitlab) => super::gitlab::project(cwd, &repo.gitlab()?).await,
            _ => fetch_repo(cwd, repo.name).await,
        };
        let r = match read {
            Ok(r) => r?,
            Err(e) => {
                self.note_failure(repo.kind(), &e);
                return None;
            }
        };
        self.repos
            .lock()
            .unwrap()
            .insert(key, (Instant::now(), r.clone()));
        Some(r)
    }

    /// The GitHub repository (`--repo` form) a local checkout's remote names, cached 10 min;
    /// `None` for a folder whose remotes name none.
    pub(crate) async fn name_of(&self, dir: &Path) -> Result<Option<String>, ApiError> {
        if let Some((at, name)) = self.names.lock().unwrap().get(dir)
            && at.elapsed() < REPO_TTL
        {
            return Ok(name.clone());
        }
        let out = gh(
            dir,
            &["repo", "view", "--json", "nameWithOwner,url"],
            GH_TIMEOUT,
        )
        .await?;
        let name = if out.ok() {
            let v: Value = serde_json::from_slice(&out.stdout)
                .map_err(|e| ApiError::new("gh_error", format!("unexpected gh output: {e}")))?;
            text(&v, "nameWithOwner").map(|n| gh_repo(text(&v, "url").as_deref().unwrap_or(""), &n))
        } else {
            let err = gh_failure(&out);
            let lower = err.message.to_lowercase();
            // No GitHub remote is an answer about this folder; anything else is gh's trouble.
            if !(lower.contains("none of the git remotes")
                || lower.contains("no git remotes")
                || lower.contains("not a git repository"))
            {
                return Err(err);
            }
            None
        };
        self.names
            .lock()
            .unwrap()
            .insert(dir.to_path_buf(), (Instant::now(), name.clone()));
        Ok(name)
    }
}

/// One `gh repo view`: the repository's merge settings (`None`: gh's answer has none).
async fn fetch_repo(cwd: &Path, repo: &str) -> Result<Option<PullRepo>, ApiError> {
    let out = gh(
        cwd,
        &["repo", "view", repo, "--json", REPO_FIELDS],
        GH_TIMEOUT,
    )
    .await?;
    if !out.ok() {
        return Err(gh_failure(&out));
    }
    Ok(serde_json::from_slice::<Value>(&out.stdout)
        .ok()
        .as_ref()
        .and_then(parse_repo))
}

/// One `gh pr view`.
async fn fetch_pull(cwd: &Path, at: SetRepo<'_>, n: u32) -> Result<PullRequest, ApiError> {
    let repo = at.name;
    let num = n.to_string();
    let out = gh(
        cwd,
        &["pr", "view", &num, "--repo", repo, "--json", PULL_FIELDS],
        GH_TIMEOUT,
    )
    .await?;
    if !out.ok() {
        if is_no_pr(&out) {
            return Err(not_found(n, at));
        }
        let err = gh_failure(&out);
        if err
            .message
            .to_lowercase()
            .contains("could not resolve to a repository")
        {
            return Err(err.with_hint(format!("{repo} is not a repository gh can see: check the name and gh's sign-in on this host")));
        }
        return Err(err);
    }
    let v: Value = serde_json::from_slice(&out.stdout)
        .map_err(|e| ApiError::new("gh_error", format!("unexpected gh output: {e}")))?;
    parse_pull(&v).ok_or_else(|| {
        ApiError::new(
            "gh_error",
            "unexpected gh output: no pull request number or URL",
        )
    })
}
