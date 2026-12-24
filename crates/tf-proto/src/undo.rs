//! Taking back the last message to an agent (architecture §3.5 "Undo", hosts ≥ 0.10.1; older ones
//! answer `unknown_method`).
//!
//! `agent.undoMessage` takes the newest message out of the agent's transcript, on every device: what
//! the agent does because of it stops, and its session steps back to right before it. A message that
//! began a turn leaves the agent resting as before; one that steered a running turn lets that turn go
//! on without it. What the agent did since is not undone: files stay as they are, commands that ran
//! have run. When there is such a thing, the call changes nothing and answers `confirm` with it; asked
//! again with `confirmed`, it takes the message back anyway. [`OmpInfo::undo`](crate::OmpInfo::undo)
//! says which message can go.

use crate::Millis;
use crate::session::ImageRef;

wire_struct! {
    /// [`OmpInfo::undo`](crate::OmpInfo::undo): the message that can be taken back.
    pub struct UndoPoint {
        /// Its row in the transcript (`UserItem.id`).
        pub id: String,
        /// When it was sent.
        pub at: Millis,
    }
}

wire_struct! {
    /// `agent.undoMessage`.
    pub struct UndoMessageParams {
        pub agent_id: String,
        /// The message ([`UndoPoint::id`]).
        pub message_id: String,
        /// The user confirmed what stays (a `confirm` answer's `ran`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub confirmed: bool,
    }
}

wire_enum! {
    /// What `agent.undoMessage` did.
    pub enum UndoOutcome {
        /// The message is out of the transcript.
        Removed,
        /// It was gone already (a second tap, another device).
        Gone,
        /// Nothing changed: the agent did what `ran` says since. Ask the user, then call again with
        /// `confirmed`.
        Confirm,
    }
}

wire_struct! {
    /// What an agent did since a message, which taking the message back does not undo.
    #[derive(Copy, Default, Eq)]
    pub struct UndoRan {
        /// Shell commands and code it ran.
        pub commands: u32,
        /// Files it edited.
        pub files: u32,
        /// Subagents it started; the ones that still run stop.
        pub subagents: u32,
        /// Other tools it used that can change something (an MCP server's, the browser, …).
        pub tools: u32,
        /// Background commands it started that still run, among `commands`: they stop.
        pub background: u32,
    }
}

wire_struct! {
    pub struct UndoResult {
        pub outcome: UndoOutcome,
        /// `confirm`: what the agent did since.
        pub ran: Option<UndoRan>,
        /// `removed`: the message, to write it again.
        pub text: Option<String>,
        /// `removed`: its images.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<ImageRef>>", optional)]
        pub images: Vec<ImageRef>,
        /// `removed`: the agent goes on without it, with the turn it steered or with what came
        /// meanwhile; otherwise it rests where it was before the message.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub resumed: bool,
    }
}
