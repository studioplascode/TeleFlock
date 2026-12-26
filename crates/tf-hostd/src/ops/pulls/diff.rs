//! `pulls.diff` (§3.40 "Changes"): what a pull request changes, against its merge base as GitHub
//! shows it, in the `git.diff` shape Review reads. Made in the set's local checkout when its
//! commits are there or can be fetched (objects only), so Review reads either side of a file with
//! `git.show`; else `gh pr diff` (a GitLab merge request's diffs through glab).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use tf_proto::{ApiError, ChangedFile, PullDiff, PullRequest};
use tracing::debug;

use super::SetRepo;
use super::github::GH_TIMEOUT;
use crate::forge::cli::{gh, gh_failure};
use crate::forge::{self, Repo};
use crate::ops::git::{self, DIFF_CAP_BYTES};

const QUICK: Duration = Duration::from_secs(10);
const SLOW: Duration = Duration::from_secs(60);
const FETCH: Duration = Duration::from_secs(120);
/// Diffs kept (by pull request and head): the app reads one again on every head it sees.
const KEEP: usize = 8;

static CACHE: Mutex<VecDeque<(String, PullDiff)>> = Mutex::new(VecDeque::new());

fn cached(key: &str) -> Option<PullDiff> {
    CACHE
        .lock()
        .unwrap()
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, d)| d.clone())
}

fn keep(key: String, diff: &PullDiff) {
    let mut c = CACHE.lock().unwrap();
    c.retain(|(k, _)| *k != key);
    c.push_front((key, diff.clone()));
    c.truncate(KEEP);
}

/// The commit exists in the checkout.
async fn has_commit(root: &Path, sha: &str) -> bool {
    git::git(
        root,
        &["cat-file", "-e", &format!("{sha}^{{commit}}")],
        QUICK,
    )
    .await
    .is_ok_and(|o| o.ok())
}

/// The remote of the checkout at `root` that is GitLab project `project` (`origin` when none says
/// so): where its merge requests' refs are fetched from.
async fn gitlab_remote(root: &Path, project: &Repo) -> String {
    forge::detect(root)
        .await
        .ok()
        .flatten()
        .filter(|r| {
            r.forge == project.forge
                && r.host.eq_ignore_ascii_case(&project.host)
                && r.path.eq_ignore_ascii_case(&project.path)
                && !r.remote.is_empty()
        })
        .map_or_else(|| "origin".to_string(), |r| r.remote)
}

/// `pr`'s changes, in `cwd` (the set's checkout) when it can, else through `gh pr diff` (a GitLab
/// merge request's diffs).
pub(crate) async fn pull_diff(
    cwd: Option<&Path>,
    home: &Path,
    repo: SetRepo<'_>,
    pr: &PullRequest,
) -> Result<PullDiff, ApiError> {
    let gitlab = repo.gitlab();
    let key = match &gitlab {
        Some(_) => format!("gitlab:{}!{}@{}", repo.name, pr.number, pr.head_oid),
        None => format!("{}#{}@{}", repo.name, pr.number, pr.head_oid),
    };
    if let Some(d) = cached(&key) {
        return Ok(d);
    }
    if let Some(root) = cwd.filter(|_| !pr.head_oid.is_empty()) {
        // GitHub keeps a pull request's head at `refs/pull/<n>/head`, GitLab a merge request's at
        // `refs/merge-requests/<iid>/head`.
        let (head_ref, remote) = match &gitlab {
            Some(project) => (
                format!("refs/merge-requests/{}/head", pr.number),
                gitlab_remote(root, project).await,
            ),
            None => (
                format!("refs/pull/{}/head", pr.number),
                "origin".to_string(),
            ),
        };
        match local(root, pr, &head_ref, &remote).await {
            Ok(d) => {
                keep(key, &d);
                return Ok(d);
            }
            Err(e) => debug!(
                number = pr.number,
                "pull request diff: not in the checkout ({e}); asking gh or glab"
            ),
        }
    }
    let d = match &gitlab {
        Some(project) => remote_gitlab(cwd.unwrap_or(home), project, pr.number).await?,
        None => remote(cwd.unwrap_or(home), repo.name, pr.number).await?,
    };
    keep(key, &d);
    Ok(d)
}

/// In the checkout: the head (`head_ref` of `remote`) and the base branch fetched when missing,
/// objects only, then the diff from the merge base to the head.
async fn local(
    cwd: &Path,
    pr: &PullRequest,
    head_ref: &str,
    remote: &str,
) -> Result<PullDiff, String> {
    let root: PathBuf = git::toplevel(cwd).await.map_err(|e| e.message)?;
    let head = pr.head_oid.as_str();
    let base = pr.base_oid.as_deref().filter(|b| !b.is_empty());
    let mut wanted: Vec<String> = Vec::new();
    if !has_commit(&root, head).await {
        wanted.push(head_ref.to_string());
    }
    if let Some(b) = base
        && !has_commit(&root, b).await
        && !pr.base_ref.is_empty()
    {
        wanted.push(format!("refs/heads/{}", pr.base_ref));
    }
    if !wanted.is_empty() {
        fetch_objects(&root, remote, &wanted).await?;
        if !has_commit(&root, head).await {
            return Err("the head commit is not in the checkout".into());
        }
    }
    let against = match base {
        Some(b) if has_commit(&root, b).await => git::merge_base(&root, head, &[b])
            .await
            .ok_or("no merge base")?,
        _ => return Err("the base commit is not in the checkout".into()),
    };
    let range = [against.as_str(), head];
    let patch_args: Vec<&str> =
        [&["diff", "-M", "--no-color", "-U3"][..], &range, &["--"]].concat();
    let ns_args: Vec<&str> = [&["diff", "-M", "--numstat", "-z"][..], &range, &["--"]].concat();
    let name_args: Vec<&str> =
        [&["diff", "-M", "--name-status", "-z"][..], &range, &["--"]].concat();
    let (p, n, s) = tokio::try_join!(
        git::git(&root, &patch_args, SLOW),
        git::git(&root, &ns_args, SLOW),
        git::git(&root, &name_args, SLOW)
    )
    .map_err(|e| e.message)?;
    for o in [&p, &n, &s] {
        if !o.ok() {
            return Err(format!("git diff: {}", o.message()));
        }
    }
    let counts: HashMap<String, git::NumStat> = git::parse_numstat_z(&n.stdout)
        .into_iter()
        .map(|x| (x.path.clone(), x))
        .collect();
    let mut files: Vec<ChangedFile> = git::parse_name_status_z(&s.stdout)
        .into_iter()
        .map(|(status, path, old_path)| {
            let c = counts.get(&path);
            ChangedFile {
                added: c.and_then(|c| c.added).unwrap_or(0),
                removed: c.and_then(|c| c.removed).unwrap_or(0),
                status,
                old_path,
                path,
            }
        })
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let (patch, truncated) = capped(p.stdout);
    Ok(PullDiff {
        patch,
        files,
        truncated,
        base: Some(against),
        head: Some(head.to_string()),
        root: Some(root.display().to_string()),
    })
}

/// Fetches `refs` of `remote` into the repository at `root`, objects only: no ref of the user's
/// repository moves, FETCH_HEAD included.
pub(crate) async fn fetch_objects(
    root: &Path,
    remote: &str,
    refs: &[String],
) -> Result<(), String> {
    let mut args = vec![
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--quiet",
        remote,
    ];
    args.extend(refs.iter().map(String::as_str));
    let out = git::git_remote(root, &args, FETCH)
        .await
        .map_err(|e| e.message)?;
    if out.ok() {
        Ok(())
    } else {
        Err(format!("git fetch: {}", out.message()))
    }
}

/// `gh pr diff`: GitHub's own diff; no side of a file can be read then (no `root`).
async fn remote(cwd: &Path, repo: &str, n: u32) -> Result<PullDiff, ApiError> {
    let num = n.to_string();
    let out = gh(cwd, &["pr", "diff", &num, "--repo", repo], GH_TIMEOUT).await?;
    if !out.ok() {
        let err = gh_failure(&out);
        if err.message.to_lowercase().contains("too large") || err.message.contains("406") {
            return Err(err.with_hint("GitHub does not show diffs this large; TeleFlock shows it when the pull request's commits are in a checkout on this host"));
        }
        return Err(err);
    }
    let (patch, truncated) = capped(out.stdout);
    Ok(PullDiff {
        patch,
        files: Vec::new(),
        truncated,
        base: None,
        head: None,
        root: None,
    })
}

/// GitLab's own diff of a merge request (its diffs through glab, with each file's counts); no side
/// of a file can be read then.
async fn remote_gitlab(cwd: &Path, project: &Repo, iid: u32) -> Result<PullDiff, ApiError> {
    let (patch, files) = super::gitlab::patch(cwd, project, iid).await?;
    let (patch, truncated) = capped(patch.into_bytes());
    Ok(PullDiff {
        patch,
        files,
        truncated,
        base: None,
        head: None,
        root: None,
    })
}

/// The patch within `git.diff`'s cap, cut at a line's end.
fn capped(mut patch: Vec<u8>) -> (String, bool) {
    let truncated = patch.len() > DIFF_CAP_BYTES;
    if truncated {
        patch.truncate(DIFF_CAP_BYTES);
        if let Some(nl) = patch.iter().rposition(|b| *b == b'\n') {
            patch.truncate(nl + 1);
        }
    }
    (String::from_utf8_lossy(&patch).into_owned(), truncated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::git::tests::sh;

    /// A pull request whose head and base are in the checkout: the diff runs from their merge base
    /// (what GitHub shows, not the base's later commits), with the files' stats, and names both sides.
    #[tokio::test]
    async fn local_diff_from_the_merge_base() {
        let td = tempfile::tempdir().unwrap();
        let dir = td.path();
        let rev = |r: &str| {
            String::from_utf8(
                std::process::Command::new("git")
                    .args(["rev-parse", r])
                    .current_dir(dir)
                    .output()
                    .unwrap()
                    .stdout,
            )
            .unwrap()
            .trim()
            .to_string()
        };
        sh(dir, &["init", "-q", "-b", "main"]);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        sh(dir, &["add", "."]);
        sh(dir, &["commit", "-q", "-m", "init"]);
        sh(dir, &["checkout", "-q", "-b", "topic"]);
        std::fs::write(dir.join("feature.txt"), "one\ntwo\n").unwrap();
        sh(dir, &["add", "feature.txt"]);
        sh(dir, &["commit", "-q", "-m", "feature"]);
        let head = rev("HEAD");
        sh(dir, &["checkout", "-q", "main"]);
        std::fs::write(dir.join("later.txt"), "base moved on\n").unwrap();
        sh(dir, &["add", "later.txt"]);
        sh(dir, &["commit", "-q", "-m", "later on the base"]);
        let base = rev("HEAD");
        let mut pr = super::super::tests::pr(7, "main", "topic", &["feature.txt"]);
        pr.head_oid = head.clone();
        pr.base_oid = Some(base);
        let d = local(dir, &pr, "refs/pull/7/head", "origin").await.unwrap();
        assert_eq!(
            d.files
                .iter()
                .map(|f| (f.path.as_str(), f.added))
                .collect::<Vec<_>>(),
            vec![("feature.txt", 2)]
        );
        assert!(
            d.patch.contains("+++ b/feature.txt") && !d.patch.contains("later.txt"),
            "{}",
            d.patch
        );
        assert_eq!(d.head.as_deref(), Some(head.as_str()));
        assert!(d.root.is_some() && d.base.is_some());
        // A head the checkout does not have (and cannot fetch: no origin) is not made up.
        pr.head_oid = "0123456789abcdef0123456789abcdef01234567".into();
        assert!(local(dir, &pr, "refs/pull/7/head", "origin").await.is_err());
    }
}
