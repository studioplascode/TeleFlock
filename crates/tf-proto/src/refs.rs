//! Issue and pull request references (architecture §3.45, app §6.34; hosts ≥ 0.10.0, older ones
//! answer `unknown_method`).
//!
//! `#12` names an issue or a pull request on GitHub (they share their numbers) and an issue on
//! GitLab, where `!7` names a merge request. tf-hostd resolves such references against the forge
//! of a checkout's remote (`forge.refs`), lists the repository's open issues and pull or merge
//! requests for the composers' `#` picker (`forge.items`) and reads an issue's text and comments
//! for a task (`forge.issue`), through `gh` and `glab` on the host, each answer cached for a short
//! while.
//!
//! Errors are typed by code: `no_remote` (the checkout has no remote on GitHub or GitLab),
//! `cli_missing` (gh or glab is not installed), `not_signed_in` (it has no working sign-in for the
//! forge's host), `rate_limited` (retryable: the forge limits how often it may be asked), else
//! `gh_error` / `glab_error`; `forge.issue` answers `not_found` for a number that is no issue.

use crate::Millis;
use crate::forge::Forge;
use crate::methods::ChecksSummary;

/// The most references one `forge.refs` resolves.
pub const REFS_PER_CALL: usize = 50;
/// The most items one `forge.items` lists.
pub const ITEMS_PER_CALL: u32 = 50;

wire_enum! {
    /// An issue, or a pull request (GitLab: a merge request).
    pub enum ForgeItemKind { Issue, Pull }
}

wire_enum! {
    /// `merged` only for pull and merge requests. A draft is `open` with `draft`.
    pub enum ForgeItemState { Open, Closed, Merged }
}

wire_enum! {
    /// Where a pull or merge request's reviews stand: GitHub's review decision; GitLab's approvals
    /// (`approved` once none are left to give, `required` while some are).
    pub enum ForgeReview { Approved, ChangesRequested, Required }
}

wire_enum! {
    /// Who wrote an issue or a comment, to its repository (`forge.issue`, `suggest.work`; hosts ≥
    /// 0.10.0): GitHub's author association, a member's or a collaborator's write access confirmed
    /// by GitHub's permission check; GitLab's role in the project (its groups' included), for an
    /// active user. The repository's team ([`ForgeRole::team`]) are those who may push to it:
    /// GitHub's owner and the members and collaborators whose write access is confirmed, GitLab's
    /// Developers, Maintainers and Owners. Only their comments may refine what a task on an issue
    /// does. Everyone else writes from outside it.
    pub enum ForgeRole {
        /// GitHub: owns the repository. GitLab: the project's Owner.
        Owner,
        /// GitHub: a member of the organization that owns the repository, with write access to it
        /// (GitHub's permission check: admin, maintain or write).
        Member,
        /// GitHub: a member of the organization that owns the repository whose write access to it
        /// isn't confirmed: GitHub's permission check says read or triage, or couldn't be read.
        MemberUnconfirmed,
        /// GitHub: invited to collaborate on the repository, with write access to it.
        Collaborator,
        /// GitHub: invited to collaborate on the repository, write access not confirmed (as for
        /// [`ForgeRole::MemberUnconfirmed`]).
        CollaboratorUnconfirmed,
        /// GitLab: Maintainer.
        Maintainer,
        /// GitLab: Developer.
        Developer,
        /// GitLab: Reporter (reads the project and manages its issues; may not push).
        Reporter,
        /// GitLab: Planner.
        Planner,
        /// GitLab: Guest.
        Guest,
        /// GitHub: has committed to the repository before.
        Contributor,
        /// GitHub: their first contribution to the repository.
        FirstTimeContributor,
        /// GitHub: has never contributed on GitHub before.
        FirstTimer,
        /// GitHub: a placeholder for an imported user.
        Mannequin,
        /// No association with the repository (GitLab: not a member, a membership not active yet, or
        /// a user who is blocked, banned or deactivated).
        None,
    }
}

impl ForgeRole {
    /// One of the repository's team, who may push to it: GitHub's owner, a member or collaborator
    /// whose write access is confirmed; GitLab's Owner, Maintainer or Developer.
    pub fn team(self) -> bool {
        matches!(self, Self::Owner | Self::Member | Self::Collaborator | Self::Maintainer | Self::Developer)
    }
}

wire_struct! {
    pub struct ForgeLabel {
        pub name: String,
        /// `rrggbb` (no `#`), when the forge gives one.
        pub color: Option<String>,
    }
}

wire_struct! {
    /// The repository answers are about.
    pub struct ForgeRepoRef {
        pub forge: Forge,
        /// `owner/name` (GitLab `group/sub/name`), with the host before it when that is not
        /// github.com or gitlab.com.
        pub name: String,
        /// Its web page.
        pub url: String,
    }
}

wire_struct! {
    /// An issue or a pull/merge request, as a reference's chip and hover card show it.
    pub struct ForgeItem {
        /// The reference that names it: `#12`; a GitLab merge request's `!7`.
        pub id: String,
        pub kind: ForgeItemKind,
        pub number: u32,
        pub title: String,
        pub state: ForgeItemState,
        #[serde(default)]
        pub draft: bool,
        /// Why a closed GitHub issue was closed: `completed`, `notPlanned`, `duplicate`.
        pub state_reason: Option<String>,
        pub url: String,
        /// The author's login (GitLab: username).
        pub author: Option<String>,
        #[serde(default)]
        pub labels: Vec<ForgeLabel>,
        #[serde(default)]
        pub assignees: Vec<String>,
        pub created_at: Option<Millis>,
        pub updated_at: Option<Millis>,
        /// When it was closed, or merged.
        pub closed_at: Option<Millis>,
        /// How many comments it has (its description not counted).
        pub comments: Option<u32>,
        /// The start of its description as one line of plain text, at most 300 characters.
        pub excerpt: Option<String>,
        /// A pull or merge request's branch, and the branch it merges into.
        pub head_ref: Option<String>,
        pub base_ref: Option<String>,
        /// Its branch is in another repository (a fork).
        #[serde(default)]
        pub cross_repo: bool,
        /// Its head's checks (GitLab: its head pipeline's jobs). Absent: none, or not read
        /// (`detailed`).
        pub checks: Option<ChecksSummary>,
        /// Absent: no review asked for or given yet, or not read (`detailed`).
        pub review: Option<ForgeReview>,
        /// Everything its hover card shows was read: the description's start, a pull or merge
        /// request's checks and review. Not so in GitHub's rows of `forge.items` (hosts ≥ 0.10.3)
        /// and for a GitLab merge request without `detail`.
        #[serde(default)]
        pub detailed: bool,
    }
}

wire_struct! {
    pub struct ForgeRefsParams {
        /// A folder of the checkout (an agent's worktree): its remote names the forge and the
        /// repository.
        pub cwd: String,
        /// `#12` and `!7`, at most [`REFS_PER_CALL`]. `!7` names nothing on GitHub.
        pub refs: Vec<String>,
        /// Read again what was read more than 10 s ago (a hover card opening).
        pub refresh: Option<bool>,
        /// Pull and merge requests with their checks and review (GitLab reads each one's head
        /// pipeline and approvals; GitHub always sends them).
        pub detail: Option<bool>,
    }
}

wire_struct! {
    pub struct ForgeRefsResult {
        pub repo: ForgeRepoRef,
        /// What the references name, one item each (`id` is the reference as asked).
        #[serde(default)]
        pub items: Vec<ForgeItem>,
        /// The references that name nothing: no such issue, pull or merge request.
        #[serde(default)]
        pub missing: Vec<String>,
        /// A read failed (a rate limit, gh or glab down for a moment): `items` are the last
        /// answers read, older than they should be.
        #[serde(default)]
        pub stale: bool,
    }
}

wire_struct! {
    pub struct ForgeItemsParams {
        pub cwd: String,
        /// Words looked for in titles and descriptions. A number also finds that issue, pull or
        /// merge request, open or not.
        pub query: Option<String>,
        /// Only those assigned to the account gh or glab is signed in with.
        pub mine: Option<bool>,
        /// Only those with this label.
        pub label: Option<String>,
        /// Only issues, or only pull or merge requests (absent: both).
        pub kind: Option<ForgeItemKind>,
        /// At most this many (default 30, at most [`ITEMS_PER_CALL`]).
        pub limit: Option<u32>,
        /// The app takes the last list the host has while it reads a newer one (`refreshing`), and
        /// waits up to this long (ms, ≤ 20 000) for that one. Absent (apps before 0.10.3): the
        /// answer waits for a list under 30 s old. Older hosts ignore it and always wait.
        pub wait_ms: Option<u32>,
    }
}

wire_struct! {
    pub struct ForgeItemsResult {
        pub repo: ForgeRepoRef,
        /// Open ones, the latest updated first; a number asked for comes first, whatever its state.
        #[serde(default)]
        pub items: Vec<ForgeItem>,
        /// This is the last list; the host reads a newer one now (only for an ask with `waitMs`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub refreshing: bool,
    }
}

wire_struct! {
    pub struct ForgeIssueParams {
        pub cwd: String,
        pub number: u32,
    }
}

wire_struct! {
    pub struct ForgeComment {
        /// The forge's id of the comment (GitHub's node id, GitLab's note id): with `rev`, what a
        /// task's agent was given of it ([`SeenComment`]).
        pub id: Option<String>,
        /// A hash of its whole text as the forge keeps it (16 hex digits): an edit changes it.
        pub rev: Option<String>,
        pub author: Option<String>,
        /// The author's role in the repository (hosts ≥ 0.10.0; absent when the forge didn't say).
        pub role: Option<ForgeRole>,
        pub at: Option<Millis>,
        /// As written (Markdown).
        pub body: String,
    }
}

wire_struct! {
    /// An issue's text, read for a task that works on it.
    pub struct ForgeIssue {
        pub repo: ForgeRepoRef,
        pub item: ForgeItem,
        /// The issue's author's role in the repository (hosts ≥ 0.10.0; absent when the forge
        /// didn't say).
        pub author_role: Option<ForgeRole>,
        /// Its description as written (Markdown), at most 20 000 characters.
        pub body: String,
        /// Its comments, oldest first: the newest 50 (GitLab's system notes left out), each at
        /// most 4 000 characters.
        #[serde(default)]
        pub comments: Vec<ForgeComment>,
        /// Older comments left out.
        #[serde(default)]
        pub more_comments: u32,
        /// The images its description and comments show, as absolute addresses: links, never
        /// fetched.
        #[serde(default)]
        pub images: Vec<String>,
        /// The description or a comment was cut at its limit.
        #[serde(default)]
        pub cut: bool,
        /// When tf-hostd read it from the forge (host clock; a cached answer: when it was read):
        /// comments written after it are new to a task sent with it.
        pub read_at: Option<Millis>,
    }
}

wire_struct! {
    /// A comment a task's first prompt carried (`ForgeComment.id` and `rev`).
    pub struct SeenComment {
        pub id: String,
        pub rev: String,
    }
}

wire_struct! {
    /// An issue an agent starts from (`AgentSpec.issues`, hosts ≥ 0.10.0; older ones ignore the
    /// field): Dispatch's tasks on issues (picked with `#`, Start one per issue, `#12` typed in the
    /// task). tf-hostd keeps it with the agent through its restarts and resumes, and PR feedback
    /// (§3.46) brings the agent the issue's later comments and their edits.
    pub struct AgentIssue {
        /// Absent: GitHub.
        pub forge: Option<Forge>,
        /// The issue's web address (`ForgeItem.url`): its forge host, repository and number.
        pub url: String,
        pub number: u32,
        pub title: Option<String>,
        /// When its text was read for the task (`ForgeIssue.readAt`): comments written after it
        /// are new to the agent.
        pub read_at: Option<Millis>,
        /// The comments the first prompt carried: they never come to the agent again, an edit of
        /// one does.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<SeenComment>>", optional)]
        pub seen: Vec<SeenComment>,
    }
}
