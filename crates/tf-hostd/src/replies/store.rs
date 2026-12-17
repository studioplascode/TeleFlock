//! `<home>/replies.json` (architecture §3.42): per herdr session whether suggested replies are on,
//! and per omp session its latest turn (the key, what the model made of its message), its open
//! follow-ups and the words of the ones already handled. 0600, written atomically by the session's
//! worker within a second of a change and when its context closes; read when the context starts.
//! An unreadable file is set aside (`.bad-<ms>`), never overwritten blindly.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tf_proto::{FollowUpSource, Millis};

use super::scan::Classified;
use crate::paths::{Paths, load_json, write_atomic};

pub const FILE: &str = "replies.json";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct FileData {
    version: u32,
    /// herdr session → its data.
    sessions: BTreeMap<String, SessionFile>,
}

/// One herdr session's data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionFile {
    pub enabled: bool,
    /// omp session id → what its turns left.
    pub sessions: BTreeMap<String, OmpReplies>,
}

impl Default for SessionFile {
    fn default() -> Self {
        SessionFile {
            enabled: true,
            sessions: BTreeMap::new(),
        }
    }
}

/// What one omp session's turns left.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OmpReplies {
    /// Its latest turn tf-hostd saw end.
    pub turn: Option<Turn>,
    /// Open follow-ups, newest turn first.
    pub follow_ups: Vec<StoredFollowUp>,
    /// The words (`scan::norm`) of follow-ups sent, drafted or dismissed, oldest first: a later
    /// message naming them again brings none back.
    pub handled: Vec<String>,
    /// Last change (old sessions are swept).
    pub at: Millis,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    /// `scan::turn_key`: the replies' request is `reply:<key>`.
    pub key: String,
    /// The replica's newest conversation row when the turn ended: the replies hold while it is.
    pub row_at: Millis,
    pub ended_at: Millis,
    /// The question in the agent's words (`scan::question_of`); empty when it asks nothing.
    pub question: String,
    pub state: TurnState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum TurnState {
    /// The model is sorting its message (a restart drops it: [`load`] settles it).
    Pending,
    /// It asks something: the model's kind, certainty and replies.
    Sorted { result: Classified },
    /// It asks nothing, the model failed, or the user answered or dismissed the replies.
    Settled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFollowUp {
    pub id: String,
    pub text: String,
    pub source: FollowUpSource,
    pub at: Millis,
}

/// Serializes every read-modify-write (one daemon per home; tests use several homes).
static LOCK: Mutex<()> = Mutex::new(());

pub fn path(paths: &Paths) -> PathBuf {
    paths.home.join(FILE)
}

/// One herdr session's data (the default when there is none). A turn that was being sorted when
/// the daemon stopped is settled: its call is gone.
pub fn load(path: &Path, session: &str) -> SessionFile {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut data = load_json::<FileData>(path)
        .sessions
        .remove(session)
        .unwrap_or_default();
    for s in data.sessions.values_mut() {
        if let Some(t) = s.turn.as_mut().filter(|t| t.state == TurnState::Pending) {
            t.state = TurnState::Settled;
        }
    }
    data
}

/// Replaces one herdr session's data (the default one is dropped from the file).
pub fn save(path: &Path, session: &str, data: &SessionFile) -> io::Result<()> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut file: FileData = load_json(path);
    if *data == SessionFile::default() {
        if file.sessions.remove(session).is_none() {
            return Ok(());
        }
    } else {
        file.sessions.insert(session.to_string(), data.clone());
    }
    file.version = 1;
    let bytes = serde_json::to_vec(&file).map_err(io::Error::other)?;
    write_atomic(path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::ReplyKind;

    #[test]
    fn a_session_round_trips_and_a_pending_turn_comes_back_settled() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        let mut data = SessionFile::default();
        let sorted = Turn {
            key: "k1".into(),
            row_at: 5,
            ended_at: 6,
            question: "Shall I?".into(),
            state: TurnState::Sorted {
                result: Classified {
                    kind: Some(ReplyKind::Continue),
                    sure: true,
                    replies: vec!["Yes".into(), "No".into()],
                },
            },
        };
        data.sessions.insert(
            "s1".into(),
            OmpReplies {
                turn: Some(sorted.clone()),
                ..Default::default()
            },
        );
        data.sessions.insert(
            "s2".into(),
            OmpReplies {
                turn: Some(Turn {
                    state: TurnState::Pending,
                    ..sorted.clone()
                }),
                ..Default::default()
            },
        );
        save(&file, "default", &data).unwrap();
        let back = load(&file, "default");
        assert_eq!(back.sessions["s1"].turn, Some(sorted.clone()));
        assert_eq!(
            back.sessions["s2"].turn.as_ref().map(|t| &t.state),
            Some(&TurnState::Settled)
        );
        // Another herdr session is untouched; the default data leaves the file.
        assert_eq!(load(&file, "other"), SessionFile::default());
        save(&file, "default", &SessionFile::default()).unwrap();
        assert_eq!(load(&file, "default"), SessionFile::default());
    }
}
