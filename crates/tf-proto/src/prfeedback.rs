//! PR feedback finds its agent (architecture §3.46, app §6.36; hosts ≥ 0.10.0).
//!
//! Optional and off by default: switched on per host, then per repository. While it is on,
//! tf-hostd watches the open pull requests its agents opened from their branches (and the ones they
//! presented for review, §3.40), and GitLab merge requests the same way, for new reviews, line
//! comments and conversation comments from others. Each one becomes an item of the agent that made
//! the pull request: a live agent shows it as a queued chip (`💬 @alice · src/url.ts:42`, Send ·
//! Edit · Dismiss), a parked or Done one as an Inbox item and a notification with Revive & address
//! (the agent resumes with the comments). Per repository, auto-send hands feedback from people with
//! write access and from allow-listed bots to the agent as follow-ups by itself, for a few rounds
//! per pull request; past them the feedback waits and the agent's card asks the user (Needs you).
//! Anything else needs the user's tap and reaches the agent marked untrusted.
//!
//! Hosts before 0.10.0 answer `prFeedback.*` with `unknown_method` and publish no
//! `HostInfo.prFeedback`, so apps leave the feature out for them.

use crate::Millis;
use crate::forge::Forge;

/// The rounds auto-send hands one pull request's feedback to its agent before the user decides,
/// in a repository switched on without a number of its own.
pub const PR_FEEDBACK_ROUNDS: u32 = 3;
/// The most rounds a repository may allow.
pub const PR_FEEDBACK_MAX_ROUNDS: u32 = 10;

wire_enum! {
    /// What a piece of feedback is.
    pub enum PrFeedbackKind {
        /// A submitted review with a summary or a verdict (GitHub's reviews).
        Review,
        /// A comment on a line of the changes (GitHub's review comments, GitLab's diff notes).
        Line,
        /// A comment in the conversation (GitHub's pull request comments, GitLab's notes).
        Comment,
    }
}

wire_enum! {
    /// A review's verdict ([`PrFeedbackKind::Review`]).
    pub enum PrReviewVerdict { Approved, ChangesRequested, Commented }
}

wire_struct! {
    /// One piece of outside feedback on an agent's pull request that waits for the user.
    pub struct PrFeedbackItem {
        pub id: String,
        /// The agent that made the pull request (its card; a parked one keeps its id).
        pub agent_id: String,
        pub agent_name: String,
        /// `owner/name` (`host/owner/name` on GitHub Enterprise); on GitLab `host/group/…/name`.
        pub repo: String,
        /// Absent: GitHub.
        pub forge: Option<Forge>,
        /// The pull request's number (a merge request's iid).
        pub number: u32,
        /// The pull request's title when the watch last read it.
        pub title: Option<String>,
        pub kind: PrFeedbackKind,
        /// Who wrote it: a GitHub login (`coderabbitai[bot]`) or a GitLab username.
        pub author: String,
        /// Written by a bot.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub bot: bool,
        /// From someone with write access to the repository (GitHub's permission check: admin,
        /// maintain or write, whatever their association; GitLab's Developer or above with an
        /// active membership) or from a bot on the repository's list: auto-send may hand it over.
        /// Anything else waits for the user's tap and reaches the agent marked untrusted.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub trusted: bool,
        /// The author's access in words: GitHub's association and role (`member, read access`,
        /// `collaborator, write access`, `no association`), GitLab's role (`developer`), when the
        /// forge says it.
        pub access: Option<String>,
        pub verdict: Option<PrReviewVerdict>,
        /// The file and line a line comment is on (the line in the new version, else the old).
        pub path: Option<String>,
        pub line: Option<u32>,
        /// What it says, Markdown as written, without control characters; cut at 2000
        /// characters (`cut`): the agent gets the whole text.
        pub text: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub cut: bool,
        /// Its web address.
        pub url: String,
        /// When it was written (the forge's clock).
        pub at: Millis,
        /// It waits because auto-send stopped for its pull request (the round cap, or paused): while
        /// its agent rests, the agent's card asks the user (Needs you).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub held: bool,
    }
}

wire_struct! {
    /// A pull request the watch follows for one of the session's agents.
    pub struct PrFeedbackPull {
        pub agent_id: String,
        pub repo: String,
        pub forge: Option<Forge>,
        pub number: u32,
        pub title: Option<String>,
        pub url: Option<String>,
        /// Auto-send is on for its repository.
        pub auto_send: bool,
        /// Rounds auto-send handed to the agent since the user last sent its feedback themselves.
        pub rounds: u32,
        /// The repository's cap on them.
        pub max_rounds: u32,
        /// The user paused auto-send for this pull request (`prFeedback.pause`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub paused: bool,
        /// Why the watch's last look at it failed.
        pub error: Option<String>,
    }
}

wire_struct! {
    /// `HostInfo.prFeedback` (hosts ≥ 0.10.0): published while PR feedback is on for the host.
    pub struct PrFeedbackInfo {
        /// Moves with every change.
        pub rev: u64,
        /// The feedback waiting for the user in this herdr session, oldest first.
        #[serde(default)]
        pub items: Vec<PrFeedbackItem>,
        /// The pull requests watched for this herdr session's agents.
        #[serde(default)]
        pub pulls: Vec<PrFeedbackPull>,
    }
}

wire_struct! {
    /// A repository as PR feedback names it.
    pub struct PrFeedbackRepoRef {
        pub repo: String,
        /// Absent: GitHub.
        pub forge: Option<Forge>,
    }
}

wire_struct! {
    /// One repository's PR feedback settings.
    pub struct PrFeedbackRepo {
        pub repo: String,
        pub forge: Option<Forge>,
        /// Its agents' pull requests are watched.
        pub on: bool,
        /// "Auto-send from collaborators and review bots": trusted feedback reaches the agent as a
        /// follow-up by itself, for up to `maxRounds` rounds per pull request.
        pub auto_send: bool,
        pub max_rounds: u32,
        /// Bots whose feedback auto-send takes (`coderabbitai[bot]`), as the forge names them.
        pub bots: Vec<String>,
    }
}

wire_struct! {
    /// `prFeedback.config` and `prFeedback.configSet`'s answer: the host's settings.
    pub struct PrFeedbackConfig {
        /// PR feedback is on for this host (off by default); repositories still need theirs on.
        pub enabled: bool,
        pub repos: Vec<PrFeedbackRepo>,
        /// Repositories of this host's agents (their checkouts' forge remotes) without settings yet.
        pub suggested: Vec<PrFeedbackRepoRef>,
        /// The bots a repository switched on starts with.
        pub default_bots: Vec<String>,
    }
}

wire_struct! {
    /// `prFeedback.configSet`: the host's switch and one repository's settings; what is absent stays.
    pub struct PrFeedbackConfigSetParams {
        pub enabled: Option<bool>,
        pub repo: Option<PrFeedbackRepoSet>,
    }
}

wire_struct! {
    /// One repository's changes. A repository first named here starts off, without auto-send,
    /// with 3 rounds and the default bots.
    pub struct PrFeedbackRepoSet {
        pub repo: String,
        pub forge: Option<Forge>,
        pub on: Option<bool>,
        pub auto_send: Option<bool>,
        /// 1–10.
        pub max_rounds: Option<u32>,
        pub bots: Option<Vec<String>>,
        /// Forget the repository's settings.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub remove: bool,
    }
}

wire_struct! {
    /// `prFeedback.send`: feedback to its agent as one message (a follow-up while it works); a
    /// parked agent is resumed with it (Revive & address). Restarts auto-send's round count of the
    /// pull requests it covers.
    pub struct PrFeedbackSendParams {
        pub agent_id: String,
        /// The items to send; every item waiting for the agent when empty.
        #[serde(default)]
        pub ids: Vec<String>,
        /// The message as the user edited it, sent instead of TeleFlock's.
        pub text: Option<String>,
        /// Only compose the message.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub dry_run: bool,
    }
}

wire_struct! {
    pub struct PrFeedbackSendResult {
        /// The message as the agent gets it.
        pub text: String,
        /// The items it sent (none on a dry run).
        #[serde(default)]
        pub sent: Vec<String>,
        /// The agent was parked and resumes with the message.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub revived: bool,
    }
}

wire_struct! {
    /// Items of one agent: `prFeedback.edit` (their message for the composer; they leave the
    /// waiting list) and `prFeedback.dismiss`. Every item waiting for the agent when `ids` is empty.
    pub struct PrFeedbackItemsParams {
        pub agent_id: String,
        #[serde(default)]
        pub ids: Vec<String>,
    }
}

wire_struct! {
    pub struct PrFeedbackEdited {
        /// The message as Send would have sent it.
        pub text: String,
    }
}

wire_struct! {
    /// `prFeedback.pause`: pause or resume auto-send for one pull request.
    pub struct PrFeedbackPauseParams {
        pub repo: String,
        pub forge: Option<Forge>,
        pub number: u32,
        pub paused: bool,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// GitHub's items carry no forge, and flags that are off stay off the wire; an older or newer
    /// peer's item without them still reads.
    #[test]
    fn items_keep_off_flags_off_the_wire() {
        let item = PrFeedbackItem {
            id: "fb1".into(),
            agent_id: "a1".into(),
            agent_name: "ana".into(),
            repo: "acme/app".into(),
            forge: None,
            number: 42,
            title: Some("Fix URL parsing".into()),
            kind: PrFeedbackKind::Line,
            author: "alice".into(),
            bot: false,
            trusted: true,
            access: Some("collaborator".into()),
            verdict: None,
            path: Some("src/url.ts".into()),
            line: Some(42),
            text: "Breaks for IPv6 hosts.".into(),
            cut: false,
            url: "https://github.com/acme/app/pull/42#discussion_r1".into(),
            at: 1,
            held: false,
        };
        let v = serde_json::to_value(&item).unwrap();
        assert_eq!(v["kind"], "line");
        assert_eq!(v["trusted"], true);
        for absent in ["forge", "bot", "cut", "held", "verdict"] {
            assert!(v.get(absent).is_none(), "{absent} should be absent: {v}");
        }
        let back: PrFeedbackItem = serde_json::from_value(v).unwrap();
        assert_eq!(back, item);
        let info: PrFeedbackInfo = serde_json::from_value(serde_json::json!({ "rev": 2 })).unwrap();
        assert!(info.items.is_empty() && info.pulls.is_empty());
        assert_eq!(
            serde_json::to_value(PrReviewVerdict::ChangesRequested).unwrap(),
            "changesRequested"
        );
    }
}
