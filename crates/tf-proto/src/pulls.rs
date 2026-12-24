//! Pull request review (architecture §3.40, app §6.29; hosts ≥ 0.10.0).
//!
//! An agent that opened several GitHub pull requests presents them as one set (the bridge's
//! `present_pull_requests`, a `pulls` call of the agent tools §3.37). tf-hostd keeps the set for
//! the agent's herdr session, reads the pull requests through `gh` on the host, and the user
//! reviews them in TeleFlock: the description, the changes (Review's diff viewer), CI, reviews,
//! mergeability and the conflicts the set's own pull requests may have with each other. Then the
//! user either tells the agent in one message what to merge in which order (`pulls.send`) or
//! merges a pull request itself (`pulls.merge`).
//!
//! GitLab merge requests (hosts ≥ 0.10.0) are read through `glab` into the same shapes: a set's
//! `forge` is `gitlab`, a merge request's number is its iid (`!7`), its checks are its head
//! pipeline's jobs and GitLab's approvals stand in for reviews. Fields that only GitLab fills are
//! absent for GitHub, so older apps and hosts read each other unchanged.
//!
//! Hosts ≥ 0.10.1 say when a set is finished (every pull request merged or closed) in fields of
//! their own (`finished`, a [`PullEntry`]'s `state`), never in a new [`PullSetStatus`]: an app of
//! 0.10.0 reads every message whole and would drop one with a status it doesn't know. `status` is
//! then never `review`, so that app takes a finished set as put aside.

use crate::Millis;
use crate::forge::{Forge, ForgeCli};
use crate::methods::{ChecksSummary, MergeMethod};
use crate::session::ChangedFile;

/// Most pull requests in one set.
pub const PULLS_PER_SET: usize = 20;

wire_enum! {
    /// Whose turn a set is (Gerrit's attention set, for one user): `review` waits on the user,
    /// `sent` went back to the agent with the user's decision, `dismissed` was put aside.
    pub enum PullSetStatus { Review, Sent, Dismissed }
}

wire_enum! {
    /// The user's verdict on one pull request, given in TeleFlock (not a GitHub review).
    pub enum PullVerdict { Approved, Changes }
}

wire_struct! {
    /// One pull request of a set, as the agent named it, with what the user decided about it.
    pub struct PullEntry {
        pub number: u32,
        /// Pull requests of the set that must merge before this one: the agent's `dependsOn`
        /// (stacks are found from the branches, [`PullPlan::edges`]).
        #[serde(default)]
        pub depends_on: Vec<u32>,
        /// Its title when tf-hostd last read it (summaries, the message to the agent).
        pub title: Option<String>,
        /// Its head commit when tf-hostd last read it.
        pub head: Option<String>,
        pub verdict: Option<PullVerdict>,
        /// What the user wants changed, or wants the agent to know (plain text or Markdown).
        pub note: Option<String>,
        /// The head commit the verdict and note were given at: a pull request whose head moved
        /// since then shows "changed since you reviewed it".
        pub reviewed_head: Option<String>,
        pub reviewed_at: Option<Millis>,
        /// Its state when tf-hostd last read it, as [`PullRequest`]'s (hosts ≥ 0.10.1): a `MERGED`
        /// or `CLOSED` one leaves the merge order and the review counts.
        pub state: Option<String>,
    }
}

wire_struct! {
    /// A set whose pull requests are all merged or closed: nothing waits for the user any more.
    pub struct PullSetFinished {
        /// When the last of them was merged or closed (when tf-hostd saw it, where the forge
        /// doesn't say).
        pub at: Millis,
        /// How many were merged (0: all of them were closed).
        pub merged: u32,
    }
}

wire_struct! {
    /// How the agent is to go about it (`pulls.send`).
    pub struct PullInstructions {
        /// Merge the approved pull requests one at a time in the set's order.
        pub merge: bool,
        /// Rebase a pull request that conflicts with its updated base and resolve the conflicts.
        pub fix_conflicts: bool,
        /// Wait for its checks before each merge, and fix what fails.
        pub wait_ci: bool,
        /// Delete each branch once merged.
        pub delete_branch: bool,
        /// The merge method (absent: the repository's default).
        pub method: Option<MergeMethod>,
    }
}

wire_struct! {
    /// What `pulls.send` sent the agent.
    pub struct PullSend {
        pub at: Millis,
        /// The TeleFlock device it came from.
        pub device: String,
        pub instructions: PullInstructions,
        /// The pull requests approved, in the order the agent got them.
        pub order: Vec<u32>,
        /// The message as the agent got it.
        pub text: String,
    }
}

wire_struct! {
    /// A set of pull requests an agent presented for review.
    pub struct PullSet {
        pub id: String,
        /// The presenting agent's omp session (`session_id`), and the card and name of the agent
        /// that runs it: hosts ≥ 0.10.1 keep both current when the session goes on under another
        /// card (herdr restored its pane, a done agent resumed).
        pub agent_id: String,
        pub agent_name: String,
        pub session_id: Option<String>,
        /// The `present_pull_requests` call that presented this version (its transcript row).
        pub call_id: Option<String>,
        pub title: String,
        /// The agent's summary of the set, Markdown (≤ 8 KiB).
        pub note: Option<String>,
        /// `owner/name`, or `host/owner/name` on GitHub Enterprise; on GitLab always
        /// `host/group/…/name` (`gitlab.com/group/sub/name`).
        pub repo: String,
        /// Absent: GitHub (and every set of a host before 0.10.0); `gitlab`: GitLab merge requests.
        pub forge: Option<Forge>,
        /// The local checkout of the repository on the host `gh` (`glab`) and `git` run in (the
        /// agent's repository root when its remote is this repository).
        pub cwd: Option<String>,
        /// In the merge order: the agent's, then the user's.
        pub pulls: Vec<PullEntry>,
        /// The order the agent suggested.
        pub suggested: Vec<u32>,
        pub status: PullSetStatus,
        /// 1, then +1 each time the agent presents the set again.
        pub version: u32,
        pub created_at: Millis,
        pub updated_at: Millis,
        /// The notification of the newest version (`HostPage::Pulls` opens the set by it).
        pub notification_id: Option<String>,
        /// What went to the agent, once the user told it. Hosts leave `updated_at` at the send's
        /// `at` until the user changes something of the set again.
        pub sent: Option<PullSend>,
        /// Every pull request is merged or closed (hosts ≥ 0.10.1); presenting the set again with
        /// an open one ends it.
        pub finished: Option<PullSetFinished>,
    }
}

wire_struct! {
    /// One set in [`PullsInfo`]: enough for the Inbox and the lists without a call.
    pub struct PullSetSummary {
        pub id: String,
        pub agent_id: String,
        pub agent_name: String,
        pub title: String,
        pub repo: String,
        /// As [`PullSet::forge`].
        pub forge: Option<Forge>,
        pub status: PullSetStatus,
        pub version: u32,
        /// The pull requests in the set's order.
        pub numbers: Vec<u32>,
        /// How many of the open ones have a verdict for their current head.
        pub reviewed: u32,
        /// How many of `numbers` are merged or closed (hosts ≥ 0.10.1; absent: none known).
        pub ended: Option<u32>,
        pub created_at: Millis,
        pub updated_at: Millis,
        pub notification_id: Option<String>,
        pub sent_at: Option<Millis>,
        pub call_id: Option<String>,
        /// As [`PullSet`]'s (hosts ≥ 0.10.1).
        pub session_id: Option<String>,
        /// As [`PullSet`]'s (hosts ≥ 0.10.1).
        pub finished: Option<PullSetFinished>,
    }
}

wire_struct! {
    /// `HostInfo.pulls` (hosts ≥ 0.10.0; its presence says the host reviews pull requests): the
    /// sets waiting on the user, oldest first, then those sent, dismissed or finished in the last
    /// day, newest first; at most 30.
    pub struct PullsInfo {
        /// Moves with every change of the session's sets (an open set view reads again).
        pub rev: u64,
        #[serde(default)]
        pub sets: Vec<PullSetSummary>,
        /// The forge CLIs on the host (hosts ≥ 0.10.0): `gh`, and `glab` when it is installed or a
        /// set is on GitLab. Absent from older hosts, which review GitHub pull requests only.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<ForgeCli>>", optional)]
        pub forges: Vec<ForgeCli>,
    }
}

wire_enum! {
    /// One check as `gh pr checks` sorts them.
    pub enum CheckBucket { Pass, Fail, Pending, Skipping, Cancel }
}

wire_struct! {
    /// A check run or a commit status of a pull request's head; a job of a merge request's head
    /// pipeline on GitLab.
    pub struct PullCheck {
        /// The check run's name, or the status's context; the job's name.
        pub name: String,
        /// The workflow of a GitHub Actions job; a GitLab job's stage.
        pub workflow: Option<String>,
        pub bucket: CheckBucket,
        /// GitHub's word for it (`SUCCESS`, `FAILURE`, `IN_PROGRESS`, `QUEUED`, …); a GitLab job's
        /// status in capitals (`SUCCESS`, `FAILED`, `RUNNING`, `MANUAL`, …; `FAILED (allowed)` for a
        /// failure its pipeline allows, which passes).
        pub state: String,
        /// Its details page: the job's log, the external CI's page.
        pub url: Option<String>,
        pub started_at: Option<Millis>,
        pub completed_at: Option<Millis>,
    }
}

wire_struct! {
    /// A GitHub review (the latest of each reviewer).
    pub struct PullReview {
        pub author: String,
        /// `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`, `PENDING`.
        pub state: String,
        pub at: Option<Millis>,
    }
}

wire_struct! {
    /// A file a pull request changes.
    pub struct PullFile {
        pub path: String,
        pub additions: u32,
        pub deletions: u32,
    }
}

wire_struct! {
    /// GitHub's auto-merge on a pull request; GitLab's "merge when the pipeline succeeds".
    pub struct PullAutoMerge {
        pub method: Option<MergeMethod>,
        pub by: Option<String>,
        pub at: Option<Millis>,
    }
}

wire_struct! {
    /// A GitLab merge request's approvals (GitLab's review state, in place of GitHub's reviews and
    /// review decision).
    pub struct PullApprovals {
        /// GitLab counts it approved: no approval its rules require is missing.
        pub approved: bool,
        /// Approvals its rules require (0: none required).
        pub required: u32,
        /// Approvals still missing.
        pub left: u32,
        /// Who approved, by username.
        #[serde(default)]
        pub by: Vec<String>,
    }
}

wire_struct! {
    /// A pull request as GitHub has it now (`gh pr view --json …`).
    pub struct PullRequest {
        pub number: u32,
        pub url: String,
        pub title: String,
        /// The description, Markdown.
        pub body: String,
        /// `OPEN` | `CLOSED` | `MERGED`.
        pub state: String,
        pub draft: bool,
        pub author: Option<String>,
        pub base_ref: String,
        pub base_oid: Option<String>,
        pub head_ref: String,
        pub head_oid: String,
        /// The head branch's owner when it lives in a fork.
        pub head_owner: Option<String>,
        pub cross_repo: bool,
        /// GitHub's `mergeable`: absent while GitHub computes it.
        pub mergeable: Option<bool>,
        /// GitHub's `mergeStateStatus`: `CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, `UNSTABLE`,
        /// `HAS_HOOKS`, `DRAFT`, `UNKNOWN` (GitLab's `detailed_merge_status` in these words).
        pub merge_state: Option<String>,
        /// `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED` (absent: no review required); on
        /// GitLab from its approvals.
        pub review_decision: Option<String>,
        #[serde(default)]
        pub reviews: Vec<PullReview>,
        /// GitLab's approvals (merge requests only).
        pub approvals: Option<PullApprovals>,
        #[serde(default)]
        pub checks: Vec<PullCheck>,
        /// The checks counted (absent: none ran).
        pub checks_summary: Option<ChecksSummary>,
        pub additions: u32,
        pub deletions: u32,
        pub changed_files: u32,
        #[serde(default)]
        pub files: Vec<PullFile>,
        #[serde(default)]
        pub labels: Vec<String>,
        pub auto_merge: Option<PullAutoMerge>,
        pub created_at: Option<Millis>,
        pub updated_at: Option<Millis>,
        pub merged_at: Option<Millis>,
        pub closed_at: Option<Millis>,
        pub merged_by: Option<String>,
    }
}

wire_struct! {
    /// A repository's merge settings (`gh repo view`; a GitLab project's).
    pub struct PullRepo {
        pub name_with_owner: String,
        pub default_branch: Option<String>,
        /// The methods the repository allows, in GitHub's order (merge, squash, rebase); GitLab's
        /// merge and squash (it has no rebase merge).
        pub methods: Vec<MergeMethod>,
        /// The viewer's default method (GitHub's own choice in its merge box).
        pub default_method: Option<MergeMethod>,
        /// GitHub deletes head branches once merged.
        pub delete_branch_on_merge: bool,
        /// `ADMIN`, `MAINTAIN`, `WRITE`, `TRIAGE`, `READ` (GitLab's owner, maintainer, developer,
        /// reporter, guest).
        pub viewer_permission: Option<String>,
        /// Absent: GitHub; `gitlab`: a GitLab project.
        pub forge: Option<Forge>,
        /// What review can't do here that it does on GitHub, in the app's words (the app shows
        /// them as they are, after the forge's name).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub limits: Vec<String>,
    }
}

wire_enum! {
    /// Why one pull request merges after another: the agent said so, or it is stacked on it (its
    /// base branch is the other's head branch).
    pub enum PullEdgeKind { Agent, Stack }
}

wire_struct! {
    pub struct PullEdge {
        pub before: u32,
        pub after: u32,
        pub kind: PullEdgeKind,
    }
}

wire_struct! {
    /// Two pull requests of the set that change the same files: whichever merges second may
    /// conflict.
    pub struct PullOverlap {
        pub a: u32,
        pub b: u32,
        /// The files both change (at most 20).
        pub files: Vec<String>,
        /// More files both change than listed.
        pub more: u32,
    }
}

wire_struct! {
    /// What the set's pull requests mean for each other.
    pub struct PullPlan {
        pub edges: Vec<PullEdge>,
        pub overlaps: Vec<PullOverlap>,
        /// An order that keeps every edge, as close to the set's order as they allow.
        pub order: Vec<u32>,
        /// The edges contradict each other: no order keeps them all.
        pub cycle: bool,
    }
}

wire_struct! {
    /// `pulls.get`: a set with its pull requests as GitHub has them now.
    pub struct PullSetView {
        pub set: PullSet,
        /// In the set's order; a pull request GitHub did not answer for is missing (see `errors`).
        pub pulls: Vec<PullRequest>,
        pub repo: Option<PullRepo>,
        pub plan: PullPlan,
        /// Why a pull request could not be read: `#<n>: <reason>`.
        #[serde(default)]
        pub errors: Vec<String>,
        /// The oldest answer among `pulls` (they are cached for every device).
        pub fetched_at: Option<Millis>,
        /// Some answers are older than they should be (GitHub failed or limits the rate).
        #[serde(default)]
        pub stale: bool,
        /// GitHub limits the rate: no new reads before then.
        pub rate_limited_until: Option<Millis>,
    }
}

wire_struct! {
    pub struct PullSetRef { pub id: String }
}

wire_struct! {
    pub struct PullSetGetParams {
        pub id: String,
        /// Read from GitHub now (when the last read is at least 5 s old), not from the cache.
        #[serde(default)]
        pub refresh: bool,
    }
}

wire_struct! {
    pub struct PullSetList {
        /// The session's sets, newest first.
        pub sets: Vec<PullSet>,
    }
}

wire_struct! {
    pub struct PullDiffParams {
        pub id: String,
        pub number: u32,
    }
}

wire_struct! {
    /// `pulls.diff`: what a pull request changes (the `git.diff` shape), against its merge base as
    /// GitHub shows it.
    pub struct PullDiff {
        pub patch: String,
        pub files: Vec<ChangedFile>,
        pub truncated: bool,
        /// The merge base (the old side) and the head (the new side), when the diff was made in a
        /// local checkout: both sides of a file read with `git.show` there (`root`).
        pub base: Option<String>,
        pub head: Option<String>,
        pub root: Option<String>,
    }
}

wire_struct! {
    /// `pulls.image` (hosts ≥ 0.10.1): a picture a pull request's description names, as the forge
    /// serves it to the host's `gh` (`glab`) sign-in.
    pub struct PullImageParams {
        pub id: String,
        pub number: u32,
        /// The picture's address as the description has it (HTML entities resolved).
        pub src: String,
    }
}

wire_struct! {
    /// One pull request's review as the user leaves it (the whole review: absent fields clear).
    pub struct PullReviewEdit {
        pub number: u32,
        pub verdict: Option<PullVerdict>,
        pub note: Option<String>,
        /// The head commit the user looked at.
        pub head: Option<String>,
    }
}

wire_struct! {
    pub struct PullSetUpdateParams {
        pub id: String,
        /// The set's pull requests in the user's merge order (all of them, each once).
        pub order: Option<Vec<u32>>,
        #[serde(default)]
        pub reviews: Vec<PullReviewEdit>,
        /// `dismissed` puts the set aside, `review` brings it back.
        pub status: Option<PullSetStatus>,
    }
}

wire_struct! {
    pub struct PullSendParams {
        pub id: String,
        pub instructions: PullInstructions,
        /// The user's own words to the agent, added after the decisions.
        pub message: Option<String>,
        /// Compose the message without sending it.
        #[serde(default)]
        pub dry_run: bool,
    }
}

wire_struct! {
    pub struct PullSendResult {
        pub text: String,
        /// The set after it was sent (absent for a dry run).
        pub set: Option<PullSet>,
    }
}

wire_struct! {
    pub struct PullMergeParams {
        pub id: String,
        pub number: u32,
        pub method: MergeMethod,
        /// GitHub's auto-merge: merge once the requirements are met (GitLab: merge when the
        /// pipeline succeeds).
        #[serde(default)]
        pub auto: bool,
        #[serde(default)]
        pub delete_branch: bool,
        /// The head commit the user reviewed: GitHub (GitLab) refuses the merge when the branch
        /// moved since.
        pub head: Option<String>,
        /// Turn auto-merge (merge when the pipeline succeeds) off instead.
        #[serde(default)]
        pub disable_auto: bool,
    }
}

wire_struct! {
    pub struct PullMergeResult {
        /// Merged now.
        pub merged: bool,
        /// Auto-merge is on (it merges once the requirements are met).
        pub auto: bool,
        /// What happened, in words.
        pub message: String,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A set as an older app or host writes it still reads: missing lists default, missing
    /// options stay empty.
    #[test]
    fn sets_without_optional_fields_parse() {
        let set: PullSet = serde_json::from_value(serde_json::json!({
            "id": "ps1", "agentId": "a", "agentName": "ana", "title": "Board polish", "repo": "o/r",
            "pulls": [{"number": 12}], "suggested": [12], "status": "review", "version": 1, "createdAt": 1, "updatedAt": 2
        }))
        .unwrap();
        assert_eq!(
            (
                set.pulls[0].depends_on.len(),
                set.pulls[0].verdict,
                set.sent.is_none()
            ),
            (0, None, true)
        );
        let info: PullsInfo = serde_json::from_value(serde_json::json!({ "rev": 3 })).unwrap();
        assert!(info.sets.is_empty() && info.forges.is_empty());
        assert_eq!(set.forge, None, "a set of an older host is GitHub's");
        assert_eq!(
            serde_json::to_value(PullSetStatus::Dismissed).unwrap(),
            "dismissed"
        );
        assert_eq!(
            serde_json::to_value(CheckBucket::Skipping).unwrap(),
            "skipping"
        );
    }

    /// GitHub's sets and repositories go out as before 0.10.0 (no forge fields); a GitLab set
    /// names its forge, and the host its CLIs.
    #[test]
    fn forge_fields_only_where_they_apply() {
        let repo = PullRepo {
            name_with_owner: "o/r".into(),
            default_branch: Some("main".into()),
            methods: vec![MergeMethod::Squash],
            default_method: None,
            delete_branch_on_merge: false,
            viewer_permission: None,
            forge: None,
            limits: vec![],
        };
        let github = serde_json::to_value(&repo).unwrap();
        assert!(
            github.get("forge").is_none() && github.get("limits").is_none(),
            "{github}"
        );
        let gitlab = serde_json::to_value(PullRepo {
            forge: Some(Forge::Gitlab),
            limits: vec!["no rebase merge".into()],
            ..repo
        })
        .unwrap();
        assert_eq!(
            (&gitlab["forge"], &gitlab["limits"][0]),
            (
                &serde_json::json!("gitlab"),
                &serde_json::json!("no rebase merge")
            )
        );
        let info = PullsInfo {
            rev: 1,
            sets: vec![],
            forges: vec![ForgeCli {
                forge: Forge::Gitlab,
                cli: "glab".into(),
                installed: true,
                signed_in: None,
                hosts: vec!["gitlab.com".into()],
            }],
        };
        let back: PullsInfo = serde_json::from_value(serde_json::to_value(&info).unwrap()).unwrap();
        assert_eq!(back, info);
    }
}
