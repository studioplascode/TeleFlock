//! Reading one worktree for the radar (§3.44): its changed files (committed, staged, unstaged and
//! untracked alike) with their changed lines against the merge base with the default branch, and
//! what moved on that branch since. Bounded: a few git calls, the hunk diff only for files within a
//! line budget and with `-U0` (no context), and only its headers kept.

use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

use tf_proto::RadarFile;

use super::ignore::Ignore;
use super::overlap::Range;
use crate::ops::git;

const QUICK: Duration = Duration::from_secs(10);
const DIFF: Duration = Duration::from_secs(30);
/// Changed files kept per worktree.
pub const MAX_FILES: usize = 400;
/// A file with more changed lines than this counts whole (not diffed for its hunks).
const FILE_LINES: u32 = 4_000;
/// Changed lines diffed for hunks per read, over all files; the files past it count whole.
const HUNK_BUDGET: u32 = 20_000;
/// Ranges kept per file: the rest become one range.
const MAX_RANGES: usize = 64;

/// A repository's default branch and remote, as the worker caches them per repository.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Repo {
    /// The default branch's refs: the local branch and its remote-tracking branch, as far as they
    /// exist (`git::default_branch`).
    pub refs: Vec<String>,
    /// `remote.origin.url`, else the first remote's URL.
    pub remote: Option<String>,
}

pub async fn repo(top: &Path) -> Repo {
    let refs = git::default_branch(top)
        .await
        .map(|d| d.refs)
        .unwrap_or_default();
    let url = |name: String| async move {
        let o = git::git(
            top,
            &["config", "--get", &format!("remote.{name}.url")],
            QUICK,
        )
        .await
        .ok()?;
        o.ok().then(|| o.line()).filter(|u| !u.is_empty())
    };
    let mut remote = url("origin".into()).await;
    if remote.is_none()
        && let Some(first) = git::git(top, &["remote"], QUICK)
            .await
            .ok()
            .filter(|o| o.ok())
            .and_then(|o| o.stdout_str().lines().next().map(str::to_string))
    {
        remote = url(first).await;
    }
    Repo { refs, remote }
}

/// The default branch moved under the worktree: what [`read`] found.
#[derive(Debug, Clone, PartialEq)]
pub struct Upstream {
    /// The ref with the most new commits (`origin/main` before `main` when as many).
    pub base: String,
    pub commits: u32,
    /// The worktree's changed files those commits change too, by path.
    pub files: Vec<String>,
}

/// One worktree as read.
#[derive(Debug, Clone, PartialEq)]
pub struct Read {
    /// The merge base (a commit; the empty tree before the first commit).
    pub base: String,
    /// By path; at most [`MAX_FILES`], the ignore list applied.
    pub files: Vec<RadarFile>,
    pub more: u32,
    pub upstream: Option<Upstream>,
    /// The default branch's refs and their commits when read: once they move, it is read again.
    pub tips: Vec<String>,
}

pub async fn read(top: &Path, repo: &Repo, ignore: &Ignore) -> Result<Read, String> {
    let fail = |e: tf_proto::ApiError| e.message;
    let head = git::git(
        top,
        &["rev-parse", "-q", "--verify", "HEAD^{commit}"],
        QUICK,
    )
    .await
    .map_err(fail)?;
    let head = head.ok().then(|| head.line()).filter(|h| !h.is_empty());
    let base = match &head {
        Some(h) => git::merge_base(top, "HEAD", &repo.refs)
            .await
            .unwrap_or_else(|| h.clone()),
        None => {
            let o = git::git_with_input(
                top,
                &["hash-object", "-t", "tree", "--stdin"],
                Some(b""),
                QUICK,
            )
            .await
            .map_err(fail)?;
            if !o.ok() {
                return Err(o.message());
            }
            o.line()
        }
    };
    let ns = git::git(top, &["diff", "--numstat", "-z", "-M", &base], DIFF)
        .await
        .map_err(fail)?;
    if !ns.ok() {
        return Err(ns.message());
    }
    let untracked = git::git(
        top,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        DIFF,
    )
    .await
    .map_err(fail)?;
    if !untracked.ok() {
        return Err(untracked.message());
    }

    let tracked: Vec<git::NumStat> = git::parse_numstat_z(&ns.stdout)
        .into_iter()
        .filter(|n| {
            !ignore.matches(&n.path) && !n.old_path.as_deref().is_some_and(|o| ignore.matches(o))
        })
        .collect();
    let mut files: Vec<(RadarFile, Option<u32>)> = tracked
        .into_iter()
        .map(|n| {
            let lines = n.added.zip(n.removed).map(|(a, r)| a + r);
            (
                RadarFile {
                    path: n.path,
                    from: n.old_path,
                    hunks: None,
                    added: false,
                },
                lines,
            )
        })
        .collect();
    files.extend(
        String::from_utf8_lossy(&untracked.stdout)
            .split('\0')
            .filter(|p| !p.is_empty() && !ignore.matches(p))
            .map(|p| {
                (
                    RadarFile {
                        path: p.to_string(),
                        from: None,
                        hunks: None,
                        added: true,
                    },
                    None,
                )
            }),
    );
    files.sort_by(|a, b| a.0.path.cmp(&b.0.path));
    files.dedup_by(|a, b| a.0.path == b.0.path);
    let more = files.len().saturating_sub(MAX_FILES) as u32;
    files.truncate(MAX_FILES);

    // Hunks for the files within the budget; the rest count whole.
    let mut budget = HUNK_BUDGET;
    let mut wanted: Vec<usize> = Vec::new();
    for (i, (f, lines)) in files.iter().enumerate() {
        match lines {
            Some(n) if !f.added && *n <= FILE_LINES && *n <= budget => {
                budget -= n;
                wanted.push(i);
            }
            _ => {}
        }
    }
    if !wanted.is_empty() {
        let mut args: Vec<String> = [
            "diff",
            "-U0",
            "--no-color",
            "-M",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            base.as_str(),
            "--",
        ]
        .map(String::from)
        .to_vec();
        for &i in &wanted {
            let f = &files[i].0;
            // A rename is only found with both of its paths in the pathspec.
            args.extend(
                f.from
                    .iter()
                    .chain([&f.path])
                    .map(|p| format!(":(literal){p}")),
            );
        }
        let patch = git::git(top, &args, DIFF).await.map_err(fail)?;
        if !patch.ok() {
            return Err(patch.message());
        }
        let parsed = parse_hunks(&String::from_utf8_lossy(&patch.stdout));
        for &i in &wanted {
            let f = &mut files[i].0;
            match parsed.iter().find(|h| h.path == f.path) {
                Some(h) if h.added => f.added = true,
                Some(h) => f.hunks = Some(cap(h.ranges.clone())),
                // In the numstat, not in the patch: a change without lines (a mode change).
                None => f.hunks = Some(Vec::new()),
            }
        }
    }
    let files: Vec<RadarFile> = files.into_iter().map(|(f, _)| f).collect();

    // The default branch since the merge base: which of these files moved there too.
    let mut tips = Vec::new();
    let mut upstream = None;
    if head.is_some() && !repo.refs.is_empty() {
        let mut args = vec!["rev-parse".to_string()];
        args.extend(repo.refs.iter().map(|r| format!("{r}^{{commit}}")));
        let o = git::git(top, &args, QUICK).await.map_err(fail)?;
        if o.ok() {
            tips = o.stdout_str().lines().map(str::to_string).collect();
        }
        let mine: BTreeSet<&str> = files
            .iter()
            .flat_map(|f| f.from.iter().map(String::as_str).chain([f.path.as_str()]))
            .collect();
        let mut moved: BTreeSet<String> = BTreeSet::new();
        let mut best: Option<(String, u32)> = None;
        for (r, tip) in repo.refs.iter().zip(&tips) {
            if *tip == base {
                continue;
            }
            let count = git::git(
                top,
                &["rev-list", "--count", &format!("{base}..{tip}")],
                QUICK,
            )
            .await
            .map_err(fail)?;
            let commits: u32 = count
                .ok()
                .then(|| count.line().parse().ok())
                .flatten()
                .unwrap_or(0);
            if commits == 0 {
                continue;
            }
            let names = git::git(
                top,
                &["diff", "--name-only", "-z", "--no-renames", &base, tip],
                DIFF,
            )
            .await
            .map_err(fail)?;
            if names.ok() {
                moved.extend(
                    String::from_utf8_lossy(&names.stdout)
                        .split('\0')
                        .filter(|p| mine.contains(p))
                        .map(str::to_string),
                );
            }
            // The remote-tracking branch (listed after the local one) wins a tie: it is what a
            // rebase onto `origin/<name>` brings.
            if best.as_ref().is_none_or(|(_, n)| commits >= *n) {
                best = Some((r.clone(), commits));
            }
        }
        if let Some((base, commits)) = best.filter(|_| !moved.is_empty()) {
            upstream = Some(Upstream {
                base,
                commits,
                files: moved.into_iter().collect(),
            });
        }
    }
    Ok(Read {
        base,
        files,
        more,
        upstream,
        tips,
    })
}

/// The changed ranges of one file in a `-U0` patch.
#[derive(Debug, Clone, PartialEq)]
pub struct FileHunks {
    /// Its path after the change (before it, for a deletion).
    pub path: String,
    /// A new file: it counts whole.
    pub added: bool,
    /// Sorted by start.
    pub ranges: Vec<Range>,
}

/// The hunk headers of a `git diff -U0 --src-prefix=a/ --dst-prefix=b/` patch, per file. Content
/// lines are skipped by the counts of their hunk's header, so a changed line that reads like a
/// header (`--- x`) is never taken for one.
pub fn parse_hunks(patch: &str) -> Vec<FileHunks> {
    let mut out: Vec<FileHunks> = Vec::new();
    let (mut old_left, mut new_left) = (0u32, 0u32);
    let mut minus: Option<String> = None;
    let mut added = false;
    for line in patch.lines() {
        if old_left > 0 || new_left > 0 {
            match line.as_bytes().first() {
                Some(b'-') => old_left = old_left.saturating_sub(1),
                Some(b'+') => new_left = new_left.saturating_sub(1),
                Some(b' ') => {
                    old_left = old_left.saturating_sub(1);
                    new_left = new_left.saturating_sub(1);
                }
                _ => {}
            }
            continue;
        }
        if line.starts_with("diff --git ") {
            minus = None;
            added = false;
        } else if line.starts_with("new file mode") {
            added = true;
        } else if let Some(p) = line.strip_prefix("--- ") {
            minus = (p != "/dev/null").then(|| strip_side(&unquote(p), "a/"));
        } else if let Some(p) = line.strip_prefix("+++ ") {
            let path = if p == "/dev/null" {
                minus.clone()
            } else {
                Some(strip_side(&unquote(p), "b/"))
            };
            if let Some(path) = path {
                out.push(FileHunks {
                    path,
                    added,
                    ranges: Vec::new(),
                });
            }
        } else if line.starts_with("@@ ")
            && let Some((start, count, new_count)) = hunk_header(line)
        {
            if let Some(f) = out.last_mut() {
                f.ranges.push(if count == 0 {
                    (start + 1, start + 1)
                } else {
                    (start, start + count)
                });
            }
            old_left = count;
            new_left = new_count;
        }
    }
    for f in &mut out {
        f.ranges.sort_unstable();
    }
    out
}

/// `@@ -a[,b] +c[,d] @@`: `(a, b, d)` (a missing count is 1).
fn hunk_header(line: &str) -> Option<(u32, u32, u32)> {
    let rest = line.strip_prefix("@@ -")?;
    let (old, rest) = rest.split_once(" +")?;
    let (new, _) = rest.split_once(" @@")?;
    let count = |s: &str| -> Option<(u32, u32)> {
        match s.split_once(',') {
            Some((a, b)) => Some((a.parse().ok()?, b.parse().ok()?)),
            None => Some((s.parse().ok()?, 1)),
        }
    };
    let (a, b) = count(old)?;
    let (_, d) = count(new)?;
    Some((a, b, d))
}

fn strip_side(p: &str, side: &str) -> String {
    p.strip_prefix(side).unwrap_or(p).to_string()
}

/// A path git quoted (`"a\tb"`, octal bytes for what is not printable).
fn unquote(p: &str) -> String {
    let Some(inner) = p.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return p.to_string();
    };
    let mut bytes = Vec::with_capacity(inner.len());
    let mut it = inner.bytes().peekable();
    while let Some(b) = it.next() {
        if b != b'\\' {
            bytes.push(b);
            continue;
        }
        match it.next() {
            Some(b'n') => bytes.push(b'\n'),
            Some(b't') => bytes.push(b'\t'),
            Some(b'r') => bytes.push(b'\r'),
            Some(b'a') => bytes.push(7),
            Some(b'b') => bytes.push(8),
            Some(b'f') => bytes.push(12),
            Some(b'v') => bytes.push(11),
            Some(d @ b'0'..=b'7') => {
                let mut v = u32::from(d - b'0');
                for _ in 0..2 {
                    match it.peek() {
                        Some(n @ b'0'..=b'7') => {
                            v = v * 8 + u32::from(n - b'0');
                            it.next();
                        }
                        _ => break,
                    }
                }
                bytes.push(v as u8);
            }
            Some(other) => bytes.push(other),
            None => bytes.push(b'\\'),
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// At most [`MAX_RANGES`]: the ones past the last kept become one range from its start to the
/// last end.
fn cap(mut ranges: Vec<Range>) -> Vec<Range> {
    if ranges.len() > MAX_RANGES {
        let end = ranges.last().map(|r| r.1).unwrap_or(0);
        ranges.truncate(MAX_RANGES);
        if let Some(last) = ranges.last_mut() {
            last.1 = last.1.max(end);
        }
    }
    ranges
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Hunk headers become ranges of the base, insertions empty ranges before the next line;
    /// renames, deletions, new files and quoted paths land on the right file; a removed line that
    /// reads like a header is content.
    #[test]
    fn hunk_headers_per_file() {
        let patch = "\
diff --git a/src/a.rs b/src/a.rs
index 1..2 100644
--- a/src/a.rs
+++ b/src/a.rs
@@ -10,2 +10,3 @@ fn main() {
---- not a header
-x
+y
+++ also content
+z
@@ -40,0 +42,2 @@
+one
+two
@@ -50 +52 @@
-a
+b
diff --git a/old.rs b/new.rs
similarity index 90%
rename from old.rs
rename to new.rs
--- a/old.rs
+++ b/new.rs
@@ -3 +3 @@
-p
+q
diff --git a/gone.rs b/gone.rs
deleted file mode 100644
--- a/gone.rs
+++ /dev/null
@@ -1,4 +0,0 @@
-1
-2
-3
-4
diff --git a/fresh.rs b/fresh.rs
new file mode 100644
--- /dev/null
+++ b/fresh.rs
@@ -0,0 +1,2 @@
+a
+b
diff --git \"a/sp ace\\tx.rs\" \"b/sp ace\\tx.rs\"
--- \"a/sp ace\\tx.rs\"
+++ \"b/sp ace\\tx.rs\"
@@ -7,0 +8 @@
+k
";
        let got = parse_hunks(patch);
        let by = |p: &str| {
            got.iter()
                .find(|f| f.path == p)
                .cloned()
                .unwrap_or_else(|| panic!("{p} in {got:?}"))
        };
        assert_eq!(by("src/a.rs").ranges, vec![(10, 12), (41, 41), (50, 51)]);
        assert_eq!(by("new.rs").ranges, vec![(3, 4)]);
        assert_eq!(by("gone.rs").ranges, vec![(1, 5)]);
        assert!(by("fresh.rs").added);
        assert_eq!(by("sp ace\tx.rs").ranges, vec![(8, 8)]);
        assert_eq!(got.len(), 5);
    }

    #[test]
    fn octal_quoted_paths() {
        assert_eq!(unquote("\"a/caf\\303\\251.txt\""), "a/café.txt");
        assert_eq!(unquote("plain/path"), "plain/path");
    }

    #[test]
    fn ranges_past_the_cap_become_one() {
        let ranges: Vec<Range> = (0..100).map(|i| (i * 10 + 1, i * 10 + 2)).collect();
        let capped = cap(ranges);
        assert_eq!(capped.len(), MAX_RANGES);
        assert_eq!(capped.last(), Some(&(631, 992)));
    }

    fn sh(dir: &Path, args: &[&str]) {
        let st = std::process::Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            st.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&st.stderr)
        );
    }

    fn lines(n: u32, tag: &str) -> String {
        (1..=n).map(|i| format!("{tag} line {i}\n")).collect()
    }

    /// A worktree against its merge base: committed, staged, unstaged and untracked changes with
    /// their lines; ignored files left out; the default branch moving under it.
    #[tokio::test]
    async fn reads_a_worktree_against_its_merge_base() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("repo");
        std::fs::create_dir(&main).unwrap();
        sh(&main, &["init", "-q", "-b", "main"]);
        std::fs::write(main.join("a.txt"), lines(30, "a")).unwrap();
        std::fs::write(main.join("b.txt"), lines(30, "b")).unwrap();
        std::fs::write(main.join("Cargo.lock"), "lock 1\n").unwrap();
        sh(&main, &["add", "-A"]);
        sh(&main, &["commit", "-qm", "base"]);
        let wt = tmp.path().join("wt");
        sh(
            &main,
            &["worktree", "add", "-q", "-b", "feat", wt.to_str().unwrap()],
        );

        // committed on the branch: line 5 of a.txt
        let mut a = lines(30, "a");
        a = a.replace("a line 5\n", "A LINE 5\n");
        std::fs::write(wt.join("a.txt"), &a).unwrap();
        sh(&wt, &["commit", "-qam", "five"]);
        // unstaged: line 20 of a.txt; a lockfile; an untracked file
        std::fs::write(wt.join("a.txt"), a.replace("a line 20\n", "A LINE 20\n")).unwrap();
        std::fs::write(wt.join("Cargo.lock"), "lock 2\n").unwrap();
        std::fs::write(wt.join("new.txt"), "hello\n").unwrap();

        let repo = repo(&wt).await;
        assert_eq!(repo.refs, vec!["main".to_string()]);
        let r = read(&wt, &repo, &Ignore::defaults()).await.unwrap();
        let paths: Vec<_> = r.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["a.txt", "new.txt"], "the lockfile is left out");
        assert_eq!(r.files[0].hunks, Some(vec![(5, 6), (20, 21)]));
        assert!(r.files[1].added && r.files[1].hunks.is_none());
        assert!(r.upstream.is_none());

        // main moves: a commit touching a.txt and b.txt
        std::fs::write(
            main.join("a.txt"),
            lines(30, "a").replace("a line 29\n", "MAIN 29\n"),
        )
        .unwrap();
        std::fs::write(main.join("b.txt"), lines(31, "b")).unwrap();
        sh(&main, &["commit", "-qam", "main moved"]);
        let r = read(&wt, &repo, &Ignore::defaults()).await.unwrap();
        let up = r.upstream.expect("main moved under the worktree");
        assert_eq!(
            (up.base.as_str(), up.commits, up.files),
            ("main", 1, vec!["a.txt".to_string()]),
            "b.txt is not one of its files"
        );
        assert_eq!(r.tips.len(), 1);
    }
}
