//! Suggest work (architecture §3.49, app §6.39; hosts ≥ 0.10.0, older ones answer
//! `unknown_method`).
//!
//! Dispatch's "Suggest work" asks the host for a handful of concrete tasks in a repository, on
//! request only: TODO, FIXME and HACK clusters in the files agents start from, open issues labelled
//! for agents (or quiet for a month), the user's own pull or merge requests with failing checks or
//! conflicts, and the default branch's failing checks. `suggest.work` reads them once (a short
//! cache serves the same scan again), ranks them by their evidence and drafts each one's task, its
//! sources quoted as data. Nothing runs in the background and nothing is stored.
//!
//! The repository's files are read for any checkout; the forge's part needs a remote on GitHub
//! (gh) or GitLab (glab). What could not be read is named in `skipped` (gh or glab missing or
//! signed out, a rate limit, no remote on a forge), never an error of the whole call: the TODO
//! part still answers; so is what was read only in part (`partial`). Errors: `invalid_params`,
//! `not_found` (no such folder), `git_error` (not a git repository, or no such base).
//!
//! `suggest.peek` reads a file a suggestion quotes from the checkout's working tree (a scan in place
//! has no commit to read it at): only a file git tracks there, only where it resolves inside the
//! checkout and outside its `.git`.

use crate::Millis;
use crate::refs::{ForgeRepoRef, ForgeRole};

/// The most suggestions one answer holds.
pub const SUGGESTIONS_MAX: usize = 6;
/// The most branches `busy` may name.
pub const SUGGEST_BUSY_MAX: usize = 400;
/// The most suggestions `skip` may name.
pub const SUGGEST_SKIP_MAX: usize = 100;

wire_struct! {
    pub struct SuggestWorkParams {
        /// The repository's checkout on the host (Dispatch's repository root).
        pub cwd: String,
        /// The commit new tasks start from: Dispatch's base for the repository when one was picked
        /// (`origin/main`, a branch). Absent: the checkout's default base, as new worktrees take it.
        pub base: Option<String>,
        /// Tasks run in the checkout itself ("In this folder"): its working tree is read instead of
        /// a commit.
        pub in_place: Option<bool>,
        /// Branches agents work on now, on any host (at most [`SUGGEST_BUSY_MAX`]): a pull or merge
        /// request on one, or an issue one is named after (`issue-142-…`), is not suggested.
        pub busy: Option<Vec<String>>,
        /// Suggestions Dispatch sent that are still under way (their ids, at most
        /// [`SUGGEST_SKIP_MAX`]): left out, so the next best take their places.
        pub skip: Option<Vec<String>>,
        /// Read everything again instead of answering from the last 2 minutes' scan.
        pub refresh: Option<bool>,
    }
}

wire_enum! {
    /// What a suggestion works on.
    pub enum SuggestionKind {
        /// TODO, FIXME and HACK comments in one file or one folder.
        Todo,
        /// An open issue labelled for agents, or quiet for a month.
        Issue,
        /// One of the user's open pull or merge requests: failing checks, conflicts.
        Pull,
        /// The default branch's failing checks.
        Ci,
    }
}

wire_enum! {
    pub enum SuggestionSourceKind {
        /// A line of a file (a TODO comment).
        File,
        Issue,
        /// A pull request (GitLab: a merge request).
        Pull,
        /// A check (a job) that failed.
        Check,
        /// A commit (the default branch's head).
        Commit,
    }
}

wire_struct! {
    /// Where a suggestion comes from: a chip that opens it.
    pub struct SuggestionSource {
        pub kind: SuggestionSourceKind,
        /// What the chip says: `retry.rs:42`, `#142`, `!7`, `test-linux`, `1a2b3c4`.
        pub label: String,
        /// A file, relative to the repository's root.
        pub path: Option<String>,
        pub line: Option<u32>,
        /// An issue's, pull or merge request's number.
        pub number: Option<u32>,
        /// Its page on the forge (a file at the commit read, its line marked).
        pub url: Option<String>,
        /// One line about it: the comment's text, the issue's title, the check's workflow.
        pub note: Option<String>,
    }
}

wire_struct! {
    /// An issue's last comment, for "stale for a reason?".
    pub struct SuggestionQuote {
        pub author: Option<String>,
        /// The author's role in the repository, when the forge said.
        pub role: Option<ForgeRole>,
        pub at: Option<Millis>,
        /// Its start, one line, at most 160 characters.
        pub text: String,
    }
}

wire_struct! {
    pub struct Suggestion {
        /// Stable while its sources stand: `todo:src/net`, `issue:142`, `pull:57`, `ci:main`.
        pub id: String,
        pub kind: SuggestionKind,
        /// One line: the task's gist (a TODO cluster's weightiest comment, an issue's title, …).
        pub title: String,
        /// Why it was suggested, one line: the evidence (`2 FIXMEs, 1 TODO · untouched for 8 months`).
        pub why: String,
        /// The drafted task: what the agent is asked to do, with the repository's and the forge's
        /// text quoted as data. An issue's task names it (`#142`): Dispatch adds its text and
        /// comments when the task starts.
        pub prompt: String,
        #[serde(default)]
        pub sources: Vec<SuggestionSource>,
        pub quote: Option<SuggestionQuote>,
        /// The issue the task works on.
        pub issue: Option<u32>,
        /// Who opened that issue, and their role in the repository when the forge said.
        pub author: Option<String>,
        pub author_role: Option<ForgeRole>,
        /// A pull or merge request's branch.
        pub branch: Option<String>,
    }
}

wire_struct! {
    /// A file a suggestion quotes, read from the checkout's working tree for its peek (`suggest.peek`;
    /// answered as `fs.read` answers). Refused (`invalid_params`) for a path that is no plain path
    /// inside the repository (absolute, `~`, `.`, `..`, empty or `.git` parts, control or invisible
    /// characters, backslashes) or that resolves outside the checkout or into its `.git` (a symlink);
    /// `not_found` for a file git doesn't track there.
    pub struct SuggestPeekParams {
        /// The checkout (`WorkSuggestions.root`; any folder of it).
        pub cwd: String,
        /// `SuggestionSource.path`: relative to the checkout's top folder.
        pub path: String,
        /// At most this much of it (default 256 KiB, at most 1 MiB).
        pub max_bytes: Option<u64>,
    }
}

wire_struct! {
    /// A part of the scan that could not be read, and why.
    pub struct SuggestSkip {
        /// `forge` (issues, pull or merge requests, checks) or `files` (the TODO comments).
        pub what: String,
        /// `no_remote`, `cli_missing`, `not_signed_in`, `rate_limited`, `gh_error`, `glab_error`,
        /// `timeout`, `git_error`; `partial` when only part was read (the rest still answers): a
        /// sample of the TODO comments, or a forge's answer that left something out.
        pub code: String,
        pub message: String,
        pub hint: Option<String>,
    }
}

wire_struct! {
    /// What the scan looked at, for an answer without suggestions.
    pub struct SuggestLooked {
        /// TODO, FIXME and HACK comments found.
        pub todos: u32,
        /// Open issues looked at.
        pub issues: u32,
        /// The user's open pull or merge requests.
        pub pulls: u32,
        /// The default branch's checks were read.
        #[serde(default)]
        pub ci: bool,
    }
}

wire_struct! {
    pub struct WorkSuggestions {
        /// The forge repository the checkout's remote names, when it is on one.
        pub repo: Option<ForgeRepoRef>,
        /// The checkout's top folder: file sources are relative to it.
        pub root: String,
        /// What was read: the base (`origin/main`), absent for the working tree (in place).
        pub base: Option<String>,
        /// The base's commit (a full sha; absent for the working tree): file sources are as it has
        /// them.
        pub commit: Option<String>,
        /// Best first, at most [`SUGGESTIONS_MAX`]; none when nothing stands out.
        #[serde(default)]
        pub suggestions: Vec<Suggestion>,
        #[serde(default)]
        pub skipped: Vec<SuggestSkip>,
        pub looked: SuggestLooked,
        /// When the scan ran (a cached answer keeps its time).
        pub at: Millis,
    }
}
