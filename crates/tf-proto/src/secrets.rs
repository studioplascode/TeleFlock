//! Secrets for agents (architecture §3.36): a value the user gives an omp agent (a token, a
//! password, a key file) without it entering the transcript, the session file, a log line, a
//! notification, the activity feed, the inbox or the model's context.
//!
//! * The value lands in a file on the host, owner-only: `<hostd home>/secrets/<omp session
//!   id>/<name>` (folders 0700, file 0600, written atomically). The agent gets the file's path and,
//!   when omp masks the value in its session (omp ≥ 19.4 with TeleFlock's bridge ≥ 2.9.0 and omp's
//!   `secrets.enabled` not `off`), omp's placeholder for it.
//! * `agent.secretSend`: the user sends one; the agent receives a message naming it, its path and
//!   placeholder, and how to use it without reading it.
//! * The agent asks for one with the bridge's `request_secret` tool: a dialog whose
//!   [`crate::UiRequest::secret`] / [`crate::NeedsYou::secret`] says the answer is a secret. The app
//!   shows a masked field; tf-hostd passes the answer on without keeping, logging or showing it, and
//!   decide for me never answers it.
//! * `agent.secrets` lists a session's secrets (never their values), `agent.secretDelete` removes
//!   one. They stay until the user deletes them or deletes the agent's chat (`chat.delete`).

use crate::methods::Delivery;
use crate::Millis;

/// Longest secret name. Names are `[A-Za-z0-9][A-Za-z0-9._-]*` (letters, digits, `.`, `_`, `-`,
/// starting with a letter or a digit) and unique per session regardless of case.
pub const SECRET_NAME_MAX: usize = 48;
/// Largest secret value in bytes (UTF-8).
pub const SECRET_VALUE_MAX: usize = 64 * 1024;
/// Longest note (`agent.secretSend`) or reason (`request_secret`), in characters.
pub const SECRET_NOTE_MAX: usize = 500;

/// Whether `name` is a valid secret name (see [`SECRET_NAME_MAX`]).
pub fn valid_secret_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty() && b.len() <= SECRET_NAME_MAX && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

wire_enum! {
    /// How a stored secret came to the agent.
    pub enum SecretSource {
        /// The user sent it (`agent.secretSend`).
        Sent,
        /// The agent asked for it (`request_secret`) and the user gave it.
        Requested,
    }
}

wire_enum! {
    /// Whether omp masks a secret's value in the agent's session.
    pub enum SecretMasking {
        /// omp masks the value in tool output and in what the model reads, and puts it back for
        /// the placeholder in the arguments of its own tools (bash, …).
        Omp,
        /// omp's secret protection is off (`secrets.enabled: off`): the agent has the path alone.
        Off,
        /// This omp or its TeleFlock bridge cannot mask it (omp < 19.4, bridge < 2.9.0, no
        /// bridge): the agent has the path alone.
        Unsupported,
    }
}

wire_struct! {
    /// One stored secret, never its value.
    pub struct SecretInfo {
        pub name: String,
        /// Absolute path of its file on the host.
        pub path: String,
        /// Bytes.
        pub size: u64,
        /// When it was stored (host time).
        pub created: Millis,
        pub source: SecretSource,
        /// The user's note (sent) or the agent's reason (requested).
        pub note: Option<String>,
    }
}

wire_struct! {
    /// `agent.secrets` / `agent.secretDelete`: the secrets of the agent's current omp session.
    pub struct SecretList {
        /// The omp session they belong to.
        pub session_id: String,
        /// Their folder on the host (it may not exist yet).
        pub dir: String,
        /// Oldest first.
        pub secrets: Vec<SecretInfo>,
        /// Whether omp masks them in the agent's session now.
        pub masking: SecretMasking,
    }
}

wire_struct! {
    /// `agent.secretSend` (hosts ≥ 0.9.8, `SessionMeta::secrets` present): stores `value` for the
    /// agent's current omp session and tells the agent. The value goes into the file only.
    pub struct SecretSendParams {
        pub agent_id: String,
        /// See [`valid_secret_name`]. A secret of that name (any case) is replaced.
        pub name: String,
        /// The value, exactly as given (a trailing newline stays). Not empty, at most
        /// [`SECRET_VALUE_MAX`] bytes.
        pub value: String,
        /// What it is for, shown to the agent and in the list (at most [`SECRET_NOTE_MAX`] chars).
        pub note: Option<String>,
        /// How the message naming it reaches the agent, as the composer sends: `auto` steers while
        /// the agent works and starts a turn otherwise, `followUp` waits for the end of the turn.
        pub deliver: Delivery,
    }
}

wire_struct! {
    /// What `agent.secretSend` did.
    pub struct SecretSent {
        pub secret: SecretInfo,
        /// omp's placeholder for the value in the agent's session (`masking: omp`).
        pub placeholder: Option<String>,
        pub masking: SecretMasking,
        /// A secret of that name was there and is replaced.
        pub replaced: bool,
    }
}

wire_struct! {
    /// `agent.secretDelete`: one secret of the agent's current omp session, by name.
    pub struct SecretRef {
        pub agent_id: String,
        pub name: String,
    }
}

wire_struct! {
    /// A dialog that asks for a secret ([`crate::UiRequest::secret`], [`crate::NeedsYou::secret`],
    /// hosts ≥ 0.9.8 with bridge ≥ 2.9.0). Answer it with `Answer.text` (the value, exactly) or
    /// `cancel`; apps show a masked field and keep no draft of it. For apps that predate it the
    /// dialog reads as a confirmation with no options and a `message` saying where to answer, and
    /// tf-hostd refuses an answer without text.
    pub struct SecretAsk {
        /// The name the agent stores it under (`request_secret`); absent for an omp prompt of its
        /// own (`/secrets add`).
        pub name: Option<String>,
        /// Why the agent asks.
        pub reason: Option<String>,
        /// The value may span lines (a key file).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub multiline: bool,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::methods::HostMethod;
    use serde_json::json;

    #[test]
    fn secret_names() {
        for ok in ["A", "ADMIN_TOKEN", "db.password", "key-1", "9lives", &"x".repeat(SECRET_NAME_MAX)] {
            assert!(valid_secret_name(ok), "{ok}");
        }
        for bad in ["", ".env", "..", "_x", "-x", "a/b", "a b", "ä", "a\0", &"x".repeat(SECRET_NAME_MAX + 1)] {
            assert!(!valid_secret_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn methods_parse() {
        let HostMethod::AgentSecretSend(p) =
            HostMethod::parse("agent.secretSend", json!({ "agentId": "a1", "name": "TOKEN", "value": "v\n", "deliver": "followUp" })).unwrap()
        else {
            panic!("agent.secretSend");
        };
        assert_eq!((p.value.as_str(), p.note, p.deliver), ("v\n", None, Delivery::FollowUp));
        assert!(matches!(HostMethod::parse("agent.secrets", json!({ "agentId": "a1" })).unwrap(), HostMethod::AgentSecrets(_)));
        assert!(matches!(HostMethod::parse("agent.secretDelete", json!({ "agentId": "a1", "name": "TOKEN" })).unwrap(), HostMethod::AgentSecretDelete(_)));
    }

    /// An older host's dialog has no `secret`; `multiline: false` stays off the wire.
    #[test]
    fn secret_ask_is_optional() {
        let ask: SecretAsk = serde_json::from_value(json!({ "name": "TOKEN" })).unwrap();
        assert!(!ask.multiline);
        assert_eq!(serde_json::to_value(&ask).unwrap(), json!({ "name": "TOKEN" }));
        let old: crate::UiRequest = serde_json::from_value(json!({
            "id": "1", "kind": "editor", "title": "t", "options": [], "allowOther": false, "allowChat": false
        }))
        .unwrap();
        assert!(old.secret.is_none());
    }
}
