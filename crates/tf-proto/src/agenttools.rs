//! TeleFlock's agent tools (`teleflock_*`, bridge 2.9.0, hosts ≥ 0.9.8; architecture §3.37): what an
//! omp agent on a host may do through TeleFlock (read the board, usage, activity and automations;
//! start agents; change automations; notify the user) and the host's policy for each group of them
//! (`host.agentTools`, `host.agentToolsSet`). Hosts before 0.9.8 answer `unknown_method`. Messages
//! between agents are omp's own (`agent://`): 0.9.9 dropped `teleflock_message` and its group.

wire_enum! {
    /// What agents on a host may do with one group of TeleFlock's agent tools.
    pub enum AgentToolMode {
        /// Without asking.
        Allow,
        /// Ask the user each time, in the agent's terminal and in TeleFlock (whichever answers
        /// first): Allow once, Allow for this session (that agent's omp session), Deny.
        Ask,
        /// Refused: the tool tells the agent that the user turned it off.
        Off,
    }
}

wire_struct! {
    /// A host's policy for TeleFlock's agent tools, per group. A group missing from a stored or
    /// sent policy takes its default.
    #[serde(default)]
    pub struct AgentToolsPolicy {
        /// `teleflock_agents`, `teleflock_usage`, `teleflock_activity`, `teleflock_automations`:
        /// the board, spend, tokens and subscription limits, the activity feed, the automations
        /// and their runs. Default `allow`.
        pub read: AgentToolMode,
        /// `teleflock_dispatch`: start a new agent in a new worktree, a folder or a chat. Default `ask`.
        pub dispatch: AgentToolMode,
        /// `teleflock_automation`: create, change, turn on or off, run now and delete automations.
        /// Default `ask`.
        pub automations: AgentToolMode,
        /// `teleflock_notify`: send the user's devices a notification. Default `ask`.
        pub notify: AgentToolMode,
    }
}

impl Default for AgentToolsPolicy {
    fn default() -> Self {
        Self {
            read: AgentToolMode::Allow,
            dispatch: AgentToolMode::Ask,
            automations: AgentToolMode::Ask,
            notify: AgentToolMode::Ask,
        }
    }
}

wire_struct! {
    /// `host.agentToolsSet`: the groups to change; the others keep their mode.
    pub struct AgentToolsSetParams {
        pub read: Option<AgentToolMode>,
        pub dispatch: Option<AgentToolMode>,
        pub automations: Option<AgentToolMode>,
        pub notify: Option<AgentToolMode>,
    }
}

impl AgentToolsPolicy {
    /// This policy with the groups `p` names changed.
    pub fn with(mut self, p: &AgentToolsSetParams) -> Self {
        for (slot, set) in [
            (&mut self.read, p.read),
            (&mut self.dispatch, p.dispatch),
            (&mut self.automations, p.automations),
            (&mut self.notify, p.notify),
        ] {
            if let Some(mode) = set {
                *slot = mode;
            }
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads are allowed and every action asks until the user says otherwise; a stored policy that
    /// lacks a group (one added later) takes that group's default, and one that names a group no
    /// longer there (`message`, hosts ≤ 0.9.8) still loads, not a parse error.
    #[test]
    fn defaults_and_missing_groups() {
        let p: AgentToolsPolicy = serde_json::from_value(serde_json::json!({ "dispatch": "off" })).unwrap();
        assert_eq!(p, AgentToolsPolicy { dispatch: AgentToolMode::Off, ..AgentToolsPolicy::default() });
        let old: AgentToolsPolicy = serde_json::from_value(serde_json::json!({ "message": "allow", "notify": "off" })).unwrap();
        assert_eq!(old, AgentToolsPolicy { notify: AgentToolMode::Off, ..AgentToolsPolicy::default() });
        assert_eq!(serde_json::to_value(AgentToolsPolicy::default()).unwrap(), serde_json::json!({ "read": "allow", "dispatch": "ask", "automations": "ask", "notify": "ask" }));
    }

    #[test]
    fn set_changes_only_the_named_groups() {
        let set = AgentToolsSetParams { notify: Some(AgentToolMode::Allow), read: Some(AgentToolMode::Off), dispatch: None, automations: None };
        let p = AgentToolsPolicy::default().with(&set);
        assert_eq!((p.read, p.dispatch, p.automations, p.notify), (AgentToolMode::Off, AgentToolMode::Ask, AgentToolMode::Ask, AgentToolMode::Allow));
    }
}
