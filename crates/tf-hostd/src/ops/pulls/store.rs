//! `<home>/pulls.json` (§3.40 "The set"): every herdr session's presented sets, what the user
//! decided about each, and what went back to the agent. Pure apart from [`StoreData::load`] and
//! [`StoreData::save`].

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use tf_proto::{
    ApiError, Forge, Millis, PullEntry, PullReviewEdit, PullSend, PullSet, PullSetStatus,
    PullSetSummary, PullVerdict, PullsInfo,
};
use tracing::warn;

use super::Words;

/// Sets kept per herdr session (the newest).
pub const SETS_PER_SESSION: usize = 50;
/// Sets that are not waiting on the user go after this long.
pub const KEEP_MS: Millis = 30 * 24 * 3600 * 1000;
/// Summaries in `HostInfo.pulls`.
pub const SUMMARIES: usize = 30;
/// Sent and dismissed sets stay in the summaries this long.
pub const RECENT_MS: Millis = 24 * 3600 * 1000;
/// A note the user leaves on one pull request.
pub const NOTE_MAX: usize = 8 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stored {
    pub herdr_session: String,
    pub set: PullSet,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreData {
    /// Moves with every change (`PullsInfo.rev`).
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub sets: Vec<Stored>,
}

/// A presentation as the agent tool prepared it (§3.40 "Presenting").
#[derive(Debug, Clone)]
pub struct Presented {
    pub agent_id: String,
    pub agent_name: String,
    pub session_id: Option<String>,
    pub call_id: Option<String>,
    /// The agent named the set (a set with the same title, agent and repository gets the version).
    pub title: Option<String>,
    pub note: Option<String>,
    pub repo: String,
    /// `None`: GitHub.
    pub forge: Option<Forge>,
    pub cwd: Option<String>,
    /// In the agent's order, each with its dependencies, title and head.
    pub pulls: Vec<PullEntry>,
    /// The id of the set this presents again.
    pub set: Option<String>,
}

fn not_found(id: &str) -> ApiError {
    ApiError::new(
        "not_found",
        format!("no pull request set `{id}` in this session"),
    )
}

impl StoreData {
    /// The file's sets; an unreadable file is set aside as `.bad-<ms>` and the store starts empty.
    pub fn load(path: &Path) -> Self {
        match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(data) => data,
                Err(e) => {
                    let bad = path.with_extension(format!("json.bad-{}", crate::util::now_ms()));
                    warn!(path = %path.display(), "pull requests: unreadable store ({e}); set aside as {}", bad.display());
                    let _ = std::fs::rename(path, &bad);
                    Self::default()
                }
            },
            Err(_) => Self::default(),
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec(self).map_err(std::io::Error::other)?;
        crate::paths::write_atomic(path, &bytes)
    }

    pub fn get(&self, session: &str, id: &str) -> Result<&PullSet, ApiError> {
        self.sets
            .iter()
            .find(|s| s.herdr_session == session && s.set.id == id)
            .map(|s| &s.set)
            .ok_or_else(|| not_found(id))
    }

    fn get_mut(&mut self, session: &str, id: &str) -> Result<&mut PullSet, ApiError> {
        self.sets
            .iter_mut()
            .find(|s| s.herdr_session == session && s.set.id == id)
            .map(|s| &mut s.set)
            .ok_or_else(|| not_found(id))
    }

    /// The session's sets, newest first.
    pub fn list(&self, session: &str) -> Vec<PullSet> {
        let mut out: Vec<PullSet> = self
            .sets
            .iter()
            .filter(|s| s.herdr_session == session)
            .map(|s| s.set.clone())
            .collect();
        out.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
        out
    }

    /// Records a presentation: a new set, or the next version of the set it presents again (by id,
    /// else by the title the agent gave, for the same agent, forge and repository). A next version is the
    /// user's turn again; it keeps the user's order where they had changed it (new pull requests go
    /// last, in the agent's order), and every pull request's review. Returns the set and whether it
    /// is new.
    pub fn present(
        &mut self,
        session: &str,
        p: Presented,
        id: impl FnOnce() -> String,
        now: Millis,
    ) -> Result<(PullSet, bool), ApiError> {
        let numbers: Vec<u32> = p.pulls.iter().map(|e| e.number).collect();
        let found = match &p.set {
            Some(id) => Some(
                self.sets
                    .iter()
                    .position(|s| s.herdr_session == session && s.set.id == *id)
                    .ok_or_else(|| not_found(id))?,
            ),
            None => p.title.as_deref().and_then(|t| {
                self.sets.iter().position(|s| {
                    s.herdr_session == session
                        && s.set.agent_id == p.agent_id
                        && s.set.repo == p.repo
                        && s.set.forge == p.forge
                        && s.set.title.eq_ignore_ascii_case(t)
                })
            }),
        };
        let words = Words::of(p.forge);
        let title = p.title.clone().unwrap_or_else(|| match p.pulls.as_slice() {
            [one] => one.title.clone().map_or_else(
                || words.n(one.number),
                |t| format!("{} {t}", words.n(one.number)),
            ),
            many => words.count(many.len()),
        });
        let set = match found {
            Some(i) => {
                let old = &self.sets[i].set;
                let kept: HashMap<u32, &PullEntry> =
                    old.pulls.iter().map(|e| (e.number, e)).collect();
                let user_ordered =
                    old.pulls.iter().map(|e| e.number).collect::<Vec<_>>() != old.suggested;
                let mut order: Vec<u32> = if user_ordered {
                    old.pulls
                        .iter()
                        .map(|e| e.number)
                        .filter(|n| numbers.contains(n))
                        .collect()
                } else {
                    Vec::new()
                };
                let rest: Vec<u32> = numbers
                    .iter()
                    .copied()
                    .filter(|n| !order.contains(n))
                    .collect();
                order.extend(rest);
                let pulls = order
                    .iter()
                    .filter_map(|n| p.pulls.iter().find(|e| e.number == *n))
                    .map(|e| match kept.get(&e.number) {
                        Some(k) => PullEntry {
                            verdict: k.verdict,
                            note: k.note.clone(),
                            reviewed_head: k.reviewed_head.clone(),
                            reviewed_at: k.reviewed_at,
                            ..e.clone()
                        },
                        None => e.clone(),
                    })
                    .collect();
                let set = PullSet {
                    agent_id: p.agent_id,
                    agent_name: p.agent_name,
                    session_id: p.session_id.or(old.session_id.clone()),
                    call_id: p.call_id,
                    title: if p.title.is_some() || p.set.is_none() {
                        title
                    } else {
                        old.title.clone()
                    },
                    note: p.note.or(old.note.clone()),
                    repo: p.repo,
                    forge: p.forge,
                    cwd: p.cwd.or(old.cwd.clone()),
                    pulls,
                    suggested: numbers,
                    status: PullSetStatus::Review,
                    version: old.version + 1,
                    updated_at: now,
                    notification_id: None,
                    ..old.clone()
                };
                self.sets[i].set = set.clone();
                (set, false)
            }
            None => {
                let set = PullSet {
                    id: id(),
                    agent_id: p.agent_id,
                    agent_name: p.agent_name,
                    session_id: p.session_id,
                    call_id: p.call_id,
                    title,
                    note: p.note,
                    repo: p.repo,
                    forge: p.forge,
                    cwd: p.cwd,
                    pulls: p.pulls,
                    suggested: numbers,
                    status: PullSetStatus::Review,
                    version: 1,
                    created_at: now,
                    updated_at: now,
                    notification_id: None,
                    sent: None,
                };
                self.sets.push(Stored {
                    herdr_session: session.to_string(),
                    set: set.clone(),
                });
                (set, true)
            }
        };
        self.prune(now);
        self.rev += 1;
        Ok(set)
    }

    /// The notification that announced the set's newest version.
    pub fn noted(&mut self, session: &str, id: &str, notification: String) {
        if let Ok(set) = self.get_mut(session, id) {
            set.notification_id = Some(notification);
            self.rev += 1;
        }
    }

    /// `pulls.update`: the user's order (a permutation of the set), reviews, dismiss / reopen.
    pub fn update(
        &mut self,
        session: &str,
        id: &str,
        order: Option<&[u32]>,
        reviews: &[PullReviewEdit],
        status: Option<PullSetStatus>,
        now: Millis,
    ) -> Result<PullSet, ApiError> {
        let set = self.get_mut(session, id)?;
        if let Some(order) = order {
            let mut want: Vec<u32> = order.to_vec();
            want.sort_unstable();
            let mut have: Vec<u32> = set.pulls.iter().map(|e| e.number).collect();
            have.sort_unstable();
            if want != have {
                return Err(ApiError::new(
                    "invalid_params",
                    "the order must name every pull request of the set once",
                ));
            }
        }
        for r in reviews {
            if !set.pulls.iter().any(|e| e.number == r.number) {
                return Err(ApiError::new(
                    "invalid_params",
                    format!("#{} is not in this set", r.number),
                ));
            }
            if r.note.as_ref().is_some_and(|n| n.len() > NOTE_MAX) {
                return Err(ApiError::new(
                    "invalid_params",
                    format!("a note is at most {} KiB", NOTE_MAX / 1024),
                ));
            }
        }
        if status == Some(PullSetStatus::Sent) {
            return Err(ApiError::new(
                "invalid_params",
                "a set is sent with pulls.send",
            ));
        }
        if let Some(order) = order {
            let mut pulls = std::mem::take(&mut set.pulls);
            set.pulls = order
                .iter()
                .filter_map(|n| {
                    pulls
                        .iter()
                        .position(|e| e.number == *n)
                        .map(|i| pulls.swap_remove(i))
                })
                .collect();
        }
        for r in reviews {
            if let Some(e) = set.pulls.iter_mut().find(|e| e.number == r.number) {
                let note = r
                    .note
                    .as_deref()
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .map(str::to_string);
                let reviewed = r.verdict.is_some() || note.is_some();
                e.verdict = r.verdict;
                e.note = note;
                e.reviewed_head = if reviewed {
                    r.head.clone().or(e.head.clone())
                } else {
                    None
                };
                e.reviewed_at = reviewed.then_some(now);
            }
        }
        if let Some(status) = status {
            set.status = status;
        }
        set.updated_at = now;
        let out = set.clone();
        self.rev += 1;
        Ok(out)
    }

    /// The last read of a pull request's title and head (summaries count reviews against the head).
    /// True when something changed.
    pub fn seen(&mut self, session: &str, id: &str, number: u32, title: &str, head: &str) -> bool {
        let Ok(set) = self.get_mut(session, id) else {
            return false;
        };
        let Some(e) = set.pulls.iter_mut().find(|e| e.number == number) else {
            return false;
        };
        if e.title.as_deref() == Some(title) && e.head.as_deref() == Some(head) {
            return false;
        }
        e.title = Some(title.to_string());
        e.head = Some(head.to_string()).filter(|h| !h.is_empty());
        self.rev += 1;
        true
    }

    /// `pulls.send` delivered: the agent's turn now.
    pub fn sent(&mut self, session: &str, id: &str, send: PullSend) -> Result<PullSet, ApiError> {
        let set = self.get_mut(session, id)?;
        set.updated_at = send.at;
        set.sent = Some(send);
        set.status = PullSetStatus::Sent;
        let out = set.clone();
        self.rev += 1;
        Ok(out)
    }

    /// Per session the newest [`SETS_PER_SESSION`]; sets that are not the user's turn go after
    /// [`KEEP_MS`].
    fn prune(&mut self, now: Millis) {
        self.sets
            .retain(|s| s.set.status == PullSetStatus::Review || now - s.set.updated_at < KEEP_MS);
        let mut per: HashMap<&str, Vec<Millis>> = HashMap::new();
        for s in &self.sets {
            per.entry(s.herdr_session.as_str())
                .or_default()
                .push(s.set.updated_at);
        }
        let cut: HashMap<String, Millis> = per
            .into_iter()
            .filter(|(_, v)| v.len() > SETS_PER_SESSION)
            .map(|(k, mut v)| {
                v.sort_unstable_by(|a, b| b.cmp(a));
                (k.to_string(), v[SETS_PER_SESSION - 1])
            })
            .collect();
        if !cut.is_empty() {
            let mut kept: HashMap<String, usize> = HashMap::new();
            self.sets
                .sort_by_key(|s| std::cmp::Reverse(s.set.updated_at));
            self.sets.retain(|s| {
                let n = kept.entry(s.herdr_session.clone()).or_default();
                *n += 1;
                !cut.contains_key(&s.herdr_session) || *n <= SETS_PER_SESSION
            });
        }
    }

    /// `HostInfo.pulls` of `session`: the sets waiting on the user, oldest first, then those sent or
    /// dismissed within [`RECENT_MS`], newest first; at most [`SUMMARIES`].
    pub fn info(&self, session: &str, now: Millis) -> PullsInfo {
        let mut waiting: Vec<&PullSet> = Vec::new();
        let mut recent: Vec<&PullSet> = Vec::new();
        for s in self
            .sets
            .iter()
            .filter(|s| s.herdr_session == session)
            .map(|s| &s.set)
        {
            if s.status == PullSetStatus::Review {
                waiting.push(s);
            } else if now - s.updated_at < RECENT_MS {
                recent.push(s);
            }
        }
        waiting.sort_by_key(|s| s.updated_at);
        recent.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
        let sets = waiting
            .into_iter()
            .chain(recent)
            .take(SUMMARIES)
            .map(summary)
            .collect();
        PullsInfo {
            rev: self.rev,
            sets,
            forges: Vec::new(),
        }
    }
}

/// A verdict or note that is about the pull request's head as last read.
pub fn reviewed_now(e: &PullEntry) -> bool {
    (e.verdict.is_some() || e.note.is_some())
        && (e.reviewed_head.is_none() || e.head.is_none() || e.reviewed_head == e.head)
}

pub fn summary(s: &PullSet) -> PullSetSummary {
    PullSetSummary {
        id: s.id.clone(),
        agent_id: s.agent_id.clone(),
        agent_name: s.agent_name.clone(),
        title: s.title.clone(),
        repo: s.repo.clone(),
        forge: s.forge,
        status: s.status,
        version: s.version,
        numbers: s.pulls.iter().map(|e| e.number).collect(),
        reviewed: s
            .pulls
            .iter()
            .filter(|e| e.verdict.is_some() && reviewed_now(e))
            .count() as u32,
        created_at: s.created_at,
        updated_at: s.updated_at,
        notification_id: s.notification_id.clone(),
        sent_at: s.sent.as_ref().map(|x| x.at),
        call_id: s.call_id.clone(),
    }
}

/// Approved and changes-requested counts, for words.
pub fn verdicts(s: &PullSet) -> (usize, usize) {
    let n = |v: PullVerdict| s.pulls.iter().filter(|e| e.verdict == Some(v)).count();
    (n(PullVerdict::Approved), n(PullVerdict::Changes))
}
