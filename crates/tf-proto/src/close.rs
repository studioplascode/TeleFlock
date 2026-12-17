//! Closing a shell, a tab or a workspace the way the user means it (architecture §3.5 "Closing",
//! hosts ≥ 0.10.0; older ones answer `unknown_method`).
//!
//! * `pane.closeOrAsk`, `tab.closeOrAsk`, `workspace.closeOrAsk` close what nothing runs in at
//!   once. herdr's group rule never shows: a repository's main checkout workspace closes alone,
//!   and the linked worktree workspaces herdr groups under it stay open with their agents.
//! * Where closing would stop something (a command, background jobs, a program, an agent of a tab
//!   or workspace), they close nothing and answer `confirm` with what runs; asked again with
//!   `stop`, they close it anyway (herdr ends what runs in a pane it closes).
//! * An agent's own pane is not closed by `pane.closeOrAsk`: its card stops it or marks it done.

wire_struct! {
    /// `pane.closeOrAsk` (a pane id), `tab.closeOrAsk` (a tab id), `workspace.closeOrAsk` (a
    /// workspace id).
    pub struct CloseParams {
        pub id: String,
        /// The user confirmed stopping what runs there (a `confirm` answer's `running`, `agents`
        /// and `unsure`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub stop: bool,
    }
}

wire_enum! {
    /// What a close did.
    pub enum CloseOutcome {
        /// Closed, with its workspace when nothing else was left there.
        Closed,
        /// It was gone already.
        Gone,
        /// Nothing closed: that would stop what `running`, `agents` and `unsure` say. Ask the user,
        /// then call again with `stop`.
        Confirm,
    }
}

wire_struct! {
    pub struct CloseResult {
        pub outcome: CloseOutcome,
        /// `confirm`: what runs in its shells, as the user knows it: a command line (`npm run dev`)
        /// or a program (`vim`), each once.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub running: Vec<String>,
        /// `confirm`: the agents working there, by name (a tab's or a workspace's; an agent's own
        /// pane is never closed this way).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub agents: Vec<String>,
        /// `confirm`: what runs in a shell there can't be told on this host (no process facts), so
        /// something may be running.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub unsure: bool,
    }
}
