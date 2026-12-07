//! The host's policy for TeleFlock's agent tools (`host.agentTools`, `host.agentToolsSet`) and the
//! grants "Allow for this session" made.
//!
//! * The policy lives in `<home>/agent-tools.json` (owner-only, atomic writes). No file: the
//!   defaults (reads allowed, every action asks). A file that exists but cannot be read or parsed is
//!   kept aside as `.bad-<ms>` and the host fails closed: every group asks, reads included, until
//!   the user saves the policy again (nothing runs without the user).
//! * A grant ("Allow for this session") covers one group for one agent of one omp session (the main
//!   agent or one of its subagents): later calls of that group from it run without asking while the
//!   group stays at `ask`. Grants live in memory; the oldest sessions' are forgotten past
//!   [`MAX_SESSIONS`].

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tf_proto::{AgentToolMode, AgentToolsPolicy, AgentToolsSetParams, ApiError};
use tracing::{error, info};

use crate::paths::write_atomic;
use crate::util::now_ms;

pub const FILE: &str = "agent-tools.json";
/// omp sessions whose grants are kept (the least recently used go first).
const MAX_SESSIONS: usize = 256;

/// One group of agent tools: one policy row in Settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Group {
    Read,
    Dispatch,
    Message,
    Automations,
    Notify,
}

impl Group {
    pub fn mode(self, p: &AgentToolsPolicy) -> AgentToolMode {
        match self {
            Self::Read => p.read,
            Self::Dispatch => p.dispatch,
            Self::Message => p.message,
            Self::Automations => p.automations,
            Self::Notify => p.notify,
        }
    }

    /// The group's key on the wire (`AgentToolsPolicy` field, `ask.group`).
    pub fn key(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Dispatch => "dispatch",
            Self::Message => "message",
            Self::Automations => "automations",
            Self::Notify => "notify",
        }
    }

    /// What the group does, for "… is turned off on this host".
    pub fn doing(self) -> &'static str {
        match self {
            Self::Read => "Reading TeleFlock (board, usage, activity, automations)",
            Self::Dispatch => "Starting agents",
            Self::Message => "Messaging other agents",
            Self::Automations => "Changing automations",
            Self::Notify => "Notifying the user",
        }
    }
}

/// The user's answer to an approval question, as the bridge sends it back (`approve`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Approve {
    Once,
    Session,
    Deny,
}

impl Approve {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "once" => Some(Self::Once),
            "session" => Some(Self::Session),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }
}

/// Why a call that runs may run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Allowed {
    /// The group is `allow`.
    Policy,
    /// The user allowed this call.
    Once,
    /// The user allowed it for the session now.
    Session,
    /// An earlier "Allow for this session".
    Granted,
}

impl Allowed {
    /// For the activity entry.
    pub fn words(self) -> &'static str {
        match self {
            Self::Policy => "allowed on this host",
            Self::Once => "you allowed it once",
            Self::Session | Self::Granted => "you allowed it for the session",
        }
    }
}

/// What happens to one call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Run(Allowed),
    /// The user has to answer first.
    Ask,
    /// The group is `off`.
    Off,
    /// The user said no.
    Denied,
}

/// Decides one call of a group in `mode`: `off` refuses whatever was answered, a denial wins over
/// `allow` (the policy changed while the question was open), `ask` runs once answered, or when the
/// asking agent holds a grant.
pub fn decide(mode: AgentToolMode, approve: Option<Approve>, granted: bool) -> Verdict {
    match (mode, approve) {
        (AgentToolMode::Off, _) => Verdict::Off,
        (_, Some(Approve::Deny)) => Verdict::Denied,
        (AgentToolMode::Allow, _) => Verdict::Run(Allowed::Policy),
        (AgentToolMode::Ask, Some(Approve::Once)) => Verdict::Run(Allowed::Once),
        (AgentToolMode::Ask, Some(Approve::Session)) => Verdict::Run(Allowed::Session),
        (AgentToolMode::Ask, None) if granted => Verdict::Run(Allowed::Granted),
        (AgentToolMode::Ask, None) => Verdict::Ask,
    }
}

/// The policy and the grants.
pub struct Policy {
    file: PathBuf,
    policy: Mutex<AgentToolsPolicy>,
    /// The grants: omp session id → its last use (a counter: the least recently used session goes
    /// first) and its (agent, group) grants.
    grants: Mutex<Grants>,
}

#[derive(Default)]
struct Grants {
    tick: u64,
    sessions: HashMap<String, (u64, HashSet<(String, Group)>)>,
}

impl Policy {
    pub fn open(home: &Path) -> Self {
        let file = home.join(FILE);
        let policy = load(&file);
        Self { file, policy: Mutex::new(policy), grants: Mutex::new(Grants::default()) }
    }

    pub fn get(&self) -> AgentToolsPolicy {
        self.policy.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// `host.agentToolsSet`: saved before it takes effect.
    pub fn set(&self, p: &AgentToolsSetParams) -> Result<AgentToolsPolicy, ApiError> {
        let mut cur = self.policy.lock().unwrap_or_else(|p| p.into_inner());
        let next = cur.clone().with(p);
        let bytes = serde_json::to_vec_pretty(&next).map_err(|e| ApiError::new("internal", e.to_string()))?;
        write_atomic(&self.file, &bytes).map_err(|e| ApiError::new("io_error", format!("writing {}: {e}", self.file.display())))?;
        info!(policy = ?next, "agent tools policy saved");
        *cur = next.clone();
        Ok(next)
    }

    pub fn granted(&self, session: &str, agent: &str, group: Group) -> bool {
        let mut g = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        g.tick += 1;
        let tick = g.tick;
        match g.sessions.get_mut(session) {
            Some((at, set)) if set.contains(&(agent.to_string(), group)) => {
                *at = tick;
                true
            }
            _ => false,
        }
    }

    pub fn grant(&self, session: &str, agent: &str, group: Group) {
        let mut g = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        if !g.sessions.contains_key(session) && g.sessions.len() >= MAX_SESSIONS {
            let oldest = g.sessions.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                g.sessions.remove(&k);
            }
        }
        g.tick += 1;
        let tick = g.tick;
        let (at, set) = g.sessions.entry(session.to_string()).or_default();
        *at = tick;
        set.insert((agent.to_string(), group));
    }
}

/// The stored policy; see the module docs for a file that cannot be read.
fn load(file: &Path) -> AgentToolsPolicy {
    let why = match std::fs::read(file) {
        Ok(bytes) => match serde_json::from_slice::<AgentToolsPolicy>(&bytes) {
            Ok(p) => return p,
            Err(e) => e.to_string(),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return AgentToolsPolicy::default(),
        Err(e) => format!("read: {e}"),
    };
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let copy = file.with_file_name(format!("{name}.bad-{}", now_ms()));
    match std::fs::copy(file, &copy) {
        Ok(_) => error!(file = %file.display(), kept = %copy.display(), "the agent tools policy is unreadable ({why}); every group asks until it is saved again"),
        Err(e) => error!(file = %file.display(), "the agent tools policy is unreadable ({why}) and could not be kept aside ({e}); every group asks until it is saved again"),
    }
    let ask = AgentToolMode::Ask;
    AgentToolsPolicy { read: ask, dispatch: ask, message: ask, automations: ask, notify: ask }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AgentToolMode::{Allow, Ask, Off};

    #[test]
    fn verdicts() {
        assert_eq!(decide(Allow, None, false), Verdict::Run(Allowed::Policy));
        assert_eq!(decide(Ask, None, false), Verdict::Ask);
        assert_eq!(decide(Ask, None, true), Verdict::Run(Allowed::Granted));
        assert_eq!(decide(Ask, Some(Approve::Once), false), Verdict::Run(Allowed::Once));
        assert_eq!(decide(Ask, Some(Approve::Session), false), Verdict::Run(Allowed::Session));
        // A denial stands even when the group became `allow` while the question was open; `off`
        // refuses whatever the user answered, grants included.
        assert_eq!(decide(Allow, Some(Approve::Deny), false), Verdict::Denied);
        assert_eq!(decide(Ask, Some(Approve::Deny), true), Verdict::Denied);
        assert_eq!(decide(Off, Some(Approve::Once), true), Verdict::Off);
        assert_eq!(decide(Off, None, false), Verdict::Off);
    }

    #[test]
    fn grants_are_per_session_agent_and_group() {
        let dir = tempfile::tempdir().unwrap();
        let p = Policy::open(dir.path());
        p.grant("s1", "main", Group::Dispatch);
        assert!(p.granted("s1", "main", Group::Dispatch));
        assert!(!p.granted("s1", "main", Group::Message), "another group");
        assert!(!p.granted("s1", "sub-1", Group::Dispatch), "a subagent of the session");
        assert!(!p.granted("s2", "main", Group::Dispatch), "another session");
        for i in 0..MAX_SESSIONS {
            p.grant(&format!("other-{i}"), "main", Group::Notify);
        }
        assert!(!p.granted("s1", "main", Group::Dispatch), "the least recently used session's grants go first");
        assert!(p.granted(&format!("other-{}", MAX_SESSIONS - 1), "main", Group::Notify));
    }

    #[test]
    fn saved_changes_survive_and_a_damaged_file_asks_for_everything() {
        let dir = tempfile::tempdir().unwrap();
        let p = Policy::open(dir.path());
        assert_eq!(p.get(), AgentToolsPolicy::default());
        let set = AgentToolsSetParams { dispatch: Some(Allow), notify: Some(Off), read: None, message: None, automations: None };
        p.set(&set).unwrap();
        let again = Policy::open(dir.path()).get();
        assert_eq!((again.read, again.dispatch, again.message, again.notify), (Allow, Allow, Ask, Off));

        std::fs::write(dir.path().join(FILE), b"{ not json").unwrap();
        let closed = Policy::open(dir.path()).get();
        assert_eq!((closed.read, closed.dispatch, closed.message, closed.automations, closed.notify), (Ask, Ask, Ask, Ask, Ask));
        let kept: Vec<_> = std::fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with("agent-tools.json.bad-")).collect();
        assert_eq!(kept.len(), 1, "the damaged bytes are kept aside");
    }
}
