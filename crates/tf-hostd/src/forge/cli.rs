//! The forge CLIs' runners: `gh` (GitHub) and `glab` (GitLab), as every TeleFlock feature runs
//! them: no shell, no TTY (stdin closed), no prompts, colors or update checks, a timeout (the
//! process group is killed with it), and failures as `gh_error` / `glab_error` with a hint for
//! their usual causes.

use std::path::{Path, PathBuf};
use std::time::Duration;

use tf_proto::ApiError;

use crate::ops::git::{self, CmdOut};

/// Every gh run (the GitHub path as it always was).
pub const GH_ENV: &[(&str, &str)] = &[
    ("GH_PROMPT_DISABLED", "1"),
    ("GH_NO_UPDATE_NOTIFIER", "1"),
    ("NO_COLOR", "1"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("LC_ALL", "C"),
];

/// Every glab run: no prompts, update check or telemetry, no colors, no git credential prompts.
/// Not the older `NO_PROMPT`: glab ≥ 1.79 answers it with a deprecation warning on stderr.
pub const GLAB_ENV: &[(&str, &str)] = &[
    ("GLAB_NO_PROMPT", "1"),
    ("GLAB_CHECK_UPDATE", "false"),
    ("GLAB_SEND_TELEMETRY", "false"),
    ("NO_COLOR", "1"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("LC_ALL", "C"),
];

/// gh is not installed (every `gh.*` pull request method's error then).
pub fn no_gh() -> ApiError {
    crate::ops::gh_auth::no_gh()
}

/// [`no_glab`]'s message.
const GLAB_MISSING: &str = "glab (the GitLab CLI) is missing on this host";
/// The start of [`glab_failure`]'s message for a sign-in that is missing or does not work.
const GLAB_SIGNED_OUT: &str = "glab has no working sign-in for ";

/// glab is not installed. Worded so that apps before 0.10.0, which stop asking a host for pull
/// requests when gh is missing there, take it as one repository's failure.
pub fn no_glab() -> ApiError {
    ApiError::new("glab_error", GLAB_MISSING)
        .with_hint("Install it from Host setup in the app, then sign in to GitLab there.")
}

/// Why glab can't answer anything for a host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GlabDown {
    /// glab is not installed.
    Missing,
    /// No working sign-in for the host.
    SignedOut,
}

/// A glab error that says glab can't answer for the host at all ([`no_glab`], a sign-in
/// failure), as opposed to one request failing.
pub fn glab_down(e: &ApiError) -> Option<GlabDown> {
    match e.code.as_str() {
        "glab_error" if e.message == GLAB_MISSING => Some(GlabDown::Missing),
        "glab_error" if e.message.starts_with(GLAB_SIGNED_OUT) => Some(GlabDown::SignedOut),
        _ => None,
    }
}

pub fn gh_bin() -> Result<PathBuf, ApiError> {
    git::resolve_bin("gh").ok_or_else(no_gh)
}

pub fn glab_bin() -> Result<PathBuf, ApiError> {
    git::resolve_bin("glab").ok_or_else(no_glab)
}

/// A test's own `gh`: it runs in the test's folder, and wherever its arguments name the test's
/// GitHub host.
#[cfg(test)]
pub(crate) struct TestGh {
    pub host: String,
    pub dir: PathBuf,
    pub bin: PathBuf,
}

#[cfg(test)]
pub(crate) static TEST_GHS: std::sync::Mutex<Vec<TestGh>> = std::sync::Mutex::new(Vec::new());

#[cfg(test)]
fn gh_for(cwd: &Path, args: &[&str]) -> Result<PathBuf, ApiError> {
    let all = TEST_GHS.lock().unwrap();
    let own = all
        .iter()
        .find(|t| cwd.starts_with(&t.dir) || args.iter().any(|a| a.contains(&t.host)));
    own.map(|t| t.bin.clone()).map_or_else(gh_bin, Ok)
}

#[cfg(not(test))]
fn gh_for(_: &Path, _: &[&str]) -> Result<PathBuf, ApiError> {
    gh_bin()
}

/// Runs gh in `cwd`. Non-zero exits are returned (callers decide); a missing gh, spawn failures
/// and timeouts are errors.
pub(crate) async fn gh(cwd: &Path, args: &[&str], timeout: Duration) -> Result<CmdOut, ApiError> {
    let bin = gh_for(cwd, args)?;
    git::run_cmd(&bin, args, Some(cwd), GH_ENV, None, timeout)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::TimedOut => ApiError::new(
                "timeout",
                format!("gh {} timed out", args.first().unwrap_or(&"")),
            )
            .retryable(),
            _ => ApiError::new("gh_error", format!("failed to run gh: {e}")),
        })
}

/// Runs glab in `cwd`, as [`gh`] runs gh.
pub(crate) async fn glab(cwd: &Path, args: &[&str], timeout: Duration) -> Result<CmdOut, ApiError> {
    let bin = glab_bin()?;
    glab_with(&bin, cwd, args, &[], timeout).await
}

/// [`glab`] with a given binary and extra environment (tests, the sign-in).
pub(crate) async fn glab_with(
    bin: &Path,
    cwd: &Path,
    args: &[&str],
    extra: &[(&str, &str)],
    timeout: Duration,
) -> Result<CmdOut, ApiError> {
    let env: Vec<(&str, &str)> = GLAB_ENV.iter().chain(extra).copied().collect();
    git::run_cmd(bin, args, Some(cwd), &env, None, timeout)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::TimedOut => ApiError::new(
                "timeout",
                format!("glab {} timed out", args.first().unwrap_or(&"")),
            )
            .retryable(),
            std::io::ErrorKind::NotFound => no_glab(),
            _ => ApiError::new("glab_error", format!("failed to run glab: {e}")),
        })
}

/// Maps a failed gh run to `gh_error` with a hint for the common causes.
pub(crate) fn gh_failure(out: &CmdOut) -> ApiError {
    let msg = out.message();
    let lower = msg.to_lowercase();
    let err = ApiError::new(
        "gh_error",
        if msg.is_empty() {
            format!("gh failed (exit {})", out.code)
        } else {
            msg.clone()
        },
    );
    if lower.contains("gh auth login")
        || lower.contains("not logged into")
        || lower.contains("authentication")
        || lower.contains("http 401")
    {
        err.with_hint("gh is not signed in on this host. Sign in from Host setup in the app (or run `gh auth login` on the host, or set GH_TOKEN for the daemon).")
    } else if lower.contains("not a git repository") {
        err.with_hint("This folder is not inside a git repository.")
    } else if lower.contains("none of the git remotes")
        || lower.contains("no git remotes")
        || lower.contains("could not determine")
    {
        err.with_hint(
            "This repository has no GitHub remote. Add one with `git remote add origin <url>`.",
        )
    } else if lower.contains("must first push")
        || lower.contains("push the current branch")
        || lower.contains("no commits between")
    {
        err.with_hint("Push the branch (with at least one commit beyond the base) before creating a pull request.")
    } else if lower.contains("already exists") {
        err.with_hint("A pull request for this branch already exists.")
    } else if lower.contains("not mergeable") || lower.contains("merge conflict") {
        err.with_hint("The pull request has conflicts or failing required checks.")
    } else if lower.contains("could not resolve to a pullrequest")
        || lower.contains("no pull requests found")
    {
        err.with_hint("There is no pull request for this branch yet.")
    } else {
        err
    }
}

pub(crate) fn is_no_pr(out: &CmdOut) -> bool {
    let m = out.message().to_lowercase();
    m.contains("no pull requests found")
        || m.contains("could not resolve to a pullrequest")
        || m.contains("no open pull requests")
}

/// glab's words for a sign-in that is missing or does not work (omp's pattern, glab 1.x).
pub fn is_glab_auth_failure(message: &str) -> bool {
    let m = message.to_lowercase();
    [
        "glab auth login",
        "401 unauthorized",
        "(http 401)",
        "has not been authenticated",
        "not authenticated",
        "invalid_grant",
        "invalid_token",
        "unauthorized_client",
        "token is expired",
        "no token found",
        "no token provided",
    ]
    .iter()
    .any(|w| m.contains(w))
}

/// Whether a git `credential.<url>.helper` value runs `program`'s credential helper:
/// `!<program> auth git-credential`, the program as a path or bare name, quoted when its path
/// has spaces (`!'/opt/my tools/glab' auth git-credential`), `.exe` on Windows. Written by
/// `gh auth setup-git` (`gh`) and by glab's sign-in (`glab`); one CLI's helper never counts for
/// the other.
pub fn helper_runs(value: &str, program: &str) -> bool {
    let Some(cmd) = value.trim().strip_prefix('!') else {
        return false;
    };
    let cmd = cmd.trim_start();
    let quoted = |q: char| cmd.strip_prefix(q).and_then(|r| r.split_once(q));
    let (exe, rest) = quoted('\'')
        .or_else(|| quoted('"'))
        .unwrap_or_else(|| cmd.split_once(char::is_whitespace).unwrap_or((cmd, "")));
    let name = exe.rsplit(['/', '\\']).next().unwrap_or(exe);
    let name = name
        .strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name);
    name == program && rest.split_whitespace().take(2).eq(["auth", "git-credential"])
}

/// What a failed glab run said, as one line: glab ≥ 1.79 prints its errors through fang (an
/// `ERROR` badge line, then the error wrapped over padded lines) even into a pipe, and
/// deprecation warnings come first; those are dropped and the wrapped lines joined.
pub fn glab_said(text: &str) -> String {
    let mut words: Vec<&str> = Vec::new();
    for line in text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with("DEPRECATION WARNING") {
            continue;
        }
        if line == "ERROR" {
            continue;
        }
        let line = line
            .strip_prefix("ERROR ")
            .or_else(|| line.strip_prefix("ERROR:"))
            .map_or(line, str::trim_start);
        words.extend(line.split_whitespace());
    }
    let said = words.join(" ");
    if said.chars().count() > 400 {
        format!("{}…", said.chars().take(400).collect::<String>())
    } else {
        said
    }
}

/// Maps a failed glab run to `glab_error` with a hint for the common causes. `host` names the
/// GitLab host the run talked to, for the sign-in hint.
pub(crate) fn glab_failure(out: &CmdOut, host: &str) -> ApiError {
    let msg = out.message();
    let lower = msg.to_lowercase();
    let said = glab_said(&msg);
    if is_glab_auth_failure(&msg) {
        // Not glab's own text: older apps read "gh auth login" / "not authenticated" as gh being
        // signed out on the whole host.
        return ApiError::new("glab_error", format!("{GLAB_SIGNED_OUT}{host}")).with_hint(format!(
            "Sign in to GitLab from Host setup in the app (or run `glab auth login --hostname {host}` on the host)."
        ));
    }
    let err = ApiError::new(
        "glab_error",
        if said.is_empty() {
            format!("glab failed (exit {})", out.code)
        } else {
            said
        },
    );
    if lower.contains("404") && (lower.contains("project") || lower.contains("not found")) {
        err.with_hint(format!("GitLab ({host}) does not show this project to glab's sign-in: check the remote and that the account can see it."))
    } else if lower.contains("403") || lower.contains("forbidden") {
        err.with_hint("glab's account may not do that in this project (GitLab answered 403).")
    } else if lower.contains("could not find any git remote")
        || lower.contains("no git remote")
        || lower.contains("not a git repository")
    {
        err.with_hint("This repository has no GitLab remote.")
    } else if lower.contains("already exists") {
        err.with_hint("A merge request for this branch already exists.")
    } else if lower.contains("sha does not match") {
        err.with_hint("The branch moved since you looked: read it again before merging.")
    } else if lower.contains("405")
        || lower.contains("406")
        || lower.contains("not mergeable")
        || lower.contains("cannot be merged")
    {
        err.with_hint("GitLab can't merge it yet: conflicts, a pipeline that must pass, missing approvals, unresolved threads, or a rebase the project needs.")
    } else {
        err
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_helpers_by_cli() {
        let gh = "!/usr/bin/gh auth git-credential";
        let glab = "!/home/u/.local/bin/glab auth git-credential";
        assert!(helper_runs(gh, "gh") && !helper_runs(gh, "glab"));
        assert!(helper_runs(glab, "glab") && !helper_runs(glab, "gh"), "a glab helper is not gh's");
        assert!(helper_runs("!gh auth git-credential", "gh"));
        assert!(helper_runs(
            "!'/opt/my tools/glab' auth git-credential",
            "glab"
        ));
        assert!(helper_runs(
            r"!'C:\Program Files\GitHub CLI\gh.exe' auth git-credential",
            "gh"
        ));
        for other in [
            "",
            "store",
            "!",
            "osxkeychain",
            "!/usr/bin/gh auth status",
            "!/usr/bin/ghx auth git-credential",
            "gh auth git-credential",
        ] {
            assert!(!helper_runs(other, "gh"), "{other:?}");
        }
    }

    fn out(s: &str) -> CmdOut {
        CmdOut {
            code: 1,
            stdout: vec![],
            stderr: s.into(),
        }
    }

    #[test]
    fn gh_failure_hints() {
        assert!(
            gh_failure(&out(
                "To get started with GitHub CLI, please run:  gh auth login"
            ))
            .hint
            .unwrap()
            .contains("gh auth login")
        );
        assert!(is_no_pr(&out("no pull requests found for branch \"feat\"")));
        assert!(gh_failure(&out("aborted: you must first push the current branch to a remote, or use the --head flag")).hint.is_some());
    }

    #[test]
    fn glab_failures_by_cause() {
        let signed_out = glab_failure(
            &out("ERROR: 401 Unauthorized. To use glab, run glab auth login"),
            "gitlab.example.com",
        );
        assert_eq!(signed_out.code, "glab_error");
        assert_eq!(
            signed_out.message,
            "glab has no working sign-in for gitlab.example.com"
        );
        assert!(
            signed_out
                .hint
                .as_deref()
                .unwrap()
                .contains("glab auth login --hostname gitlab.example.com")
        );
        // Older apps stop asking the host when a gh error says this; a glab error must not.
        let old_app_quiet = |e: &ApiError| {
            let words =
                format!("{} {}", e.message, e.hint.clone().unwrap_or_default()).to_lowercase();
            e.code == "gh_error"
                && (words.contains("not installed")
                    || words.contains("not authenticated")
                    || words.contains("gh auth login"))
        };
        assert!(!old_app_quiet(&signed_out) && !old_app_quiet(&no_glab()));
        assert_eq!(
            (glab_down(&signed_out), glab_down(&no_glab())),
            (Some(GlabDown::SignedOut), Some(GlabDown::Missing))
        );
        let moved = glab_failure(
            &out("ERROR: SHA does not match HEAD of source branch: abc"),
            "gitlab.com",
        );
        assert!(moved.hint.unwrap().contains("moved"));
        let gone = glab_failure(&out("glab: 404 Project Not Found (HTTP 404)"), "gitlab.com");
        assert!(gone.hint.unwrap().contains("does not show this project"));
        // glab ≥ 1.79: a deprecation warning first, then fang's `ERROR` badge and the wrapped error.
        let fang = glab_failure(
            &out(
                "DEPRECATION WARNING: The environment variable X has been deprecated.\n\n   ERROR   \n\n  POST https://gitlab.com/api/v4/projects/1/merge_requests: 409   \n  {message: [Another open merge request already exists for this source branch: !3]}   \n",
            ),
            "gitlab.com",
        );
        assert_eq!(
            fang.message,
            "POST https://gitlab.com/api/v4/projects/1/merge_requests: 409 {message: [Another open merge request already exists for this source branch: !3]}"
        );
        assert!(fang.hint.unwrap().contains("already exists"));
        assert_eq!(
            glab_said("ERRORS were found\n"),
            "ERRORS were found",
            "only the badge word goes"
        );
        let plain = glab_failure(
            &CmdOut {
                code: 3,
                stdout: vec![],
                stderr: String::new(),
            },
            "gitlab.com",
        );
        assert_eq!(
            (
                plain.message.as_str(),
                plain.hint.clone(),
                glab_down(&plain)
            ),
            ("glab failed (exit 3)", None, None)
        );
    }
}
