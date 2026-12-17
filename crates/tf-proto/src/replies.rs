//! Suggested replies and follow-ups (architecture §3.42, hosts ≥ 0.10.0): what the last message of
//! an omp agent's turn asks of the user, sorted on the host by omp's tiny model role, the replies
//! offered for it, and what the agent left for later.

use crate::Millis;
use crate::model::NeedsYou;

/// `NeedsYou.requestId` of a suggested reply: `reply:<turn>`. `agent.answer` sends the chosen
/// option's label (or `Answer.text`, the user's own words) to the agent as a message. Decide for me
/// never answers it.
pub const REPLY_REQUEST_PREFIX: &str = "reply:";

/// The request is a suggested reply ([`REPLY_REQUEST_PREFIX`]), not a dialog of omp's.
pub fn is_reply_request(request_id: &str) -> bool {
    request_id.starts_with(REPLY_REQUEST_PREFIX)
}

wire_enum! {
    /// What the last message of a turn asks of the user.
    pub enum ReplyKind {
        /// Whether to go on, or to do one more thing: a yes and a no.
        Continue,
        /// A pick between alternatives it lists.
        Options,
        /// Facts or a decision only the user has.
        Info,
    }
}

wire_struct! {
    /// [`crate::model::Agent::replies`]: suggested replies to the last message of the agent's latest
    /// turn.
    pub struct TurnReplies {
        pub kind: ReplyKind,
        /// The model is sure the message waits for the user's answer: the card is in Needs you and
        /// `Agent.needs` is `ask`. Otherwise the card stays in Review, with the replies on it.
        pub sure: bool,
        /// The question and its replies as an ask: kind `ask`, `requestId` `reply:<turn>`, one option
        /// per reply (its label is exactly the message sent), `allowOther` for the user's own words
        /// (`Answer.text`). No option is ★ recommended.
        pub ask: NeedsYou,
    }
}

wire_enum! {
    /// Where a follow-up comes from.
    pub enum FollowUpSource {
        /// Listed under "Next:", "Next steps" and the like.
        Next,
        /// Listed under "Out of scope:", "Not done", "Later", "Left to do" and the like, or an
        /// unchecked box (`- [ ]`) in the message.
        Later,
        /// An open item of the agent's todo list when its turn ended.
        Todo,
    }
}

wire_struct! {
    /// One thing the agent left for later ([`crate::model::Agent::follow_ups`]).
    pub struct FollowUp {
        /// Stable while it is open; `agent.followUpsDone` takes it.
        pub id: String,
        /// In the agent's words, one line (at most 300 chars).
        pub text: String,
        pub source: FollowUpSource,
        /// When the turn that named it ended (host time).
        pub at: Millis,
    }
}

wire_struct! {
    /// `agent.followUpsDone`: these follow-ups were sent, drafted or dismissed; they leave the agent
    /// on every device, and the same words in a later message don't bring them back.
    pub struct FollowUpsDoneParams {
        pub agent_id: String,
        pub ids: Vec<String>,
    }
}

wire_struct! {
    /// [`crate::model::HostInfo::replies`]: this host suggests replies and keeps follow-ups.
    pub struct RepliesInfo {
        /// Off (`host.repliesSet`): no message is sorted and no follow-up is kept.
        pub enabled: bool,
    }
}

wire_struct! {
    /// `host.repliesSet`.
    pub struct RepliesSetParams {
        pub enabled: bool,
    }
}
