//! Notes the user writes on agents (architecture §3.5 "Notes", hosts ≥ 0.10.2).

use crate::Millis;

/// The most characters a note holds.
pub const NOTE_MAX: usize = 500;

wire_struct! {
    /// The user's note on an agent (`Agent.note`): a few words of their own ("merge after Friday"),
    /// shown on its card on every device. omp's agents may read it (`teleflock_agents`).
    pub struct AgentNote {
        /// Trimmed, 1 to 500 characters, line breaks included.
        pub text: String,
        pub at: Millis,
        /// The device it was written on.
        pub by: String,
    }
}

wire_struct! {
    /// `agent.setNote`: the note an agent has from now on. An empty text takes it away.
    pub struct SetNoteParams {
        pub agent_id: String,
        pub text: String,
    }
}
