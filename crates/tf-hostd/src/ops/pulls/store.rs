//! `<home>/pulls.json` (§3.40 "The set"): every herdr session's presented sets, what the user
//! decided about each, and what went back to the agent. [`Store`] is the file with the sets in
//! memory; [`StoreData`] is pure apart from [`StoreData::load`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tf_proto::model::Agent;
use tf_proto::{
    ApiError, Forge, Millis, PullEntry, PullRequest, PullReviewEdit, PullSend, PullSet,
    PullSetFinished, PullSetRequest, PullSetStatus, PullSetSummary, PullVerdict, PullsInfo,
};
use tracing::warn;

use super::{SetRepo, Words};

/// Sets kept per herdr session (the newest).
pub const SETS_PER_SESSION: usize = 50;
/// Sets that are not waiting on the user go after this long.
pub const KEEP_MS: Millis = 30 * 24 * 3600 * 1000;
/// Summaries in `HostInfo.pulls`.
pub const SUMMARIES: usize = 30;
/// Sent, dismissed and finished sets stay in the summaries this long.
pub const RECENT_MS: Millis = 24 * 3600 * 1000;
/// A note the user leaves on one pull request.
pub const NOTE_MAX: usize = 8 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stored {
    pub herdr_session: String,
    pub set: PullSet,
    /// While the set is finished: the status it goes back to when one of its pull requests opens
    /// again (`set.status` is never `review` meanwhile).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<PullSetStatus>,
}

impl Stored {
    /// Finishes the set once every pull request is merged or closed (the last of them at `at`,
    /// else now), and takes that back when one is open again. True when something changed.
    fn settle(&mut self, at: Option<Millis>, now: Millis) -> bool {
        let set = &mut self.set;
        let done = !set.pulls.is_empty() && set.pulls.iter().all(ended);
        let merged = set.pulls.iter().filter(|e| merged(e)).count() as u32;
        match (done, set.finished.as_mut()) {
            (true, None) => {
                self.turn = Some(set.status);
                if set.status == PullSetStatus::Review {
                    set.status = PullSetStatus::Dismissed;
                }
                set.finished = Some(PullSetFinished {
                    at: at.unwrap_or(now),
                    merged,
                });
                set.updated_at = now;
                true
            }
            (true, Some(f)) if f.merged != merged => {
                f.merged = merged;
                true
            }
            (false, Some(_)) => {
                set.finished = None;
                let turn = self.turn.take().unwrap_or(PullSetStatus::Review);
                set.status = if over(set) {
                    PullSetStatus::Dismissed
                } else {
                    turn
                };
                set.updated_at = now;
                true
            }
            _ => false,
        }
    }
}

/// A review request the user is through with: approved, or its agent and worktree go. It is never
/// their turn again, whatever becomes of the pull request.
fn over(set: &PullSet) -> bool {
    set.request
        .as_ref()
        .is_some_and(|r| r.approved.is_some() || r.closing.is_some())
}

/// Merged or closed when tf-hostd last read it.
pub fn ended(e: &PullEntry) -> bool {
    e.state.as_deref().is_some_and(|s| s != "OPEN")
}

fn merged(e: &PullEntry) -> bool {
    e.state.as_deref() == Some("MERGED")
}

/// What [`StoreData::seen`] changed.
#[derive(Debug, Default, PartialEq)]
pub struct Seen {
    pub changed: bool,
    /// The sets that finished with it: their herdr session and the notification that announced them.
    pub finished: Vec<(String, Option<String>)>,
}

/// A set whose agent goes on under another card or name ([`StoreData::moved`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Moved {
    pub set: String,
    pub agent_id: String,
    pub agent_name: String,
}

/// The card of the agent a set belongs to now: the one it names, while that runs the set's omp
/// session (or no card is known to); else the card of that session, a running one before a parked
/// one. `None`: neither is on the board.
fn agent_now<'a>(set: &PullSet, agents: &'a [Agent]) -> Option<&'a Agent> {
    let named = agents.iter().find(|a| a.id == set.agent_id);
    let Some(sid) = set.session_id.as_deref() else {
        return named;
    };
    let runs = |a: &&Agent| {
        a.omp
            .as_ref()
            .is_some_and(|o| o.session_id.as_deref() == Some(sid))
    };
    if named.is_some_and(|a| runs(&a)) {
        return named;
    }
    agents
        .iter()
        .filter(runs)
        .find(|a| a.parked.is_none())
        .or_else(|| agents.iter().find(runs))
        .or(named)
}

/// A presentation comes from the agent that presented `set`: the same omp session where both name
/// theirs (its card changes when herdr restores its pane or it is resumed), else the same card.
fn same_agent(set: &PullSet, p: &Presented) -> bool {
    match (&set.session_id, &p.session_id) {
        (Some(a), Some(b)) => a == b,
        _ => set.agent_id == p.agent_id,
    }
}

/// The file and its sets in memory. A change is written with the sets unlocked ([`Self::save`]):
/// whoever reads them (the state store does, under its own lock) never waits for the disk.
pub struct Store {
    file: PathBuf,
    data: Mutex<StoreData>,
    /// The `rev` in the file. Held from the copy to the rename, so an older copy never lands after
    /// a newer one.
    saved: Mutex<u64>,
}

impl Store {
    pub fn open(file: PathBuf) -> Self {
        let data = StoreData::load(&file);
        Self {
            file,
            saved: Mutex::new(data.rev),
            data: Mutex::new(data),
        }
    }

    pub fn read<R>(&self, f: impl FnOnce(&StoreData) -> R) -> R {
        f(&self.data.lock().unwrap())
    }

    /// Changes the sets; also says whether there is something to [`Self::save`] now (`rev` moves
    /// with every change).
    pub fn change<R>(&self, f: impl FnOnce(&mut StoreData) -> R) -> (R, bool) {
        let mut data = self.data.lock().unwrap();
        let rev = data.rev;
        let out = f(&mut data);
        (out, data.rev != rev)
    }

    /// Writes the sets as they are now, unless the file has them. Blocking.
    pub fn save(&self) {
        let mut saved = self.saved.lock().unwrap();
        let (rev, bytes) = {
            let data = self.data.lock().unwrap();
            if data.rev == *saved {
                return;
            }
            (data.rev, serde_json::to_vec(&*data))
        };
        let written = bytes
            .map_err(std::io::Error::other)
            .and_then(|b| crate::paths::write_atomic(&self.file, &b));
        match written {
            Ok(()) => *saved = rev,
            Err(e) => warn!(path = %self.file.display(), "pull requests: save failed: {e}"),
        }
    }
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
    /// In the agent's order, each with its dependencies, title, head and state.
    pub pulls: Vec<PullEntry>,
    /// When the last of them was merged or closed, as far as the forge says.
    pub ended_at: Option<Millis>,
    /// The id of the set this presents again.
    pub set: Option<String>,
    /// It is a pull request the user was asked to review (`crate::reviews`).
    pub request: Option<PullSetRequest>,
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

    pub fn get(&self, session: &str, id: &str) -> Result<&PullSet, ApiError> {
        self.sets
            .iter()
            .find(|s| s.herdr_session == session && s.set.id == id)
            .map(|s| &s.set)
            .ok_or_else(|| not_found(id))
    }

    fn stored_mut(&mut self, session: &str, id: &str) -> Result<&mut Stored, ApiError> {
        self.sets
            .iter_mut()
            .find(|s| s.herdr_session == session && s.set.id == id)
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
    /// user's turn again, a finished set's too (unless every pull request it names is merged or
    /// closed); it keeps the user's order where they had changed it (new pull requests go last, in the
    /// agent's order), and every pull request's review. The agent's own review stays until it gives
    /// a newer one. A review request's next version answers what the user asked for: their verdict
    /// and note go. Returns the set and whether it is new.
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
                        && same_agent(&s.set, &p)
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
        let ended_at = p.ended_at;
        let (i, new) = match found {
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
                let answered = p.request.is_some();
                let pulls = order
                    .iter()
                    .filter_map(|n| p.pulls.iter().find(|e| e.number == *n))
                    .map(|e| match kept.get(&e.number) {
                        Some(k) if answered => PullEntry {
                            review: e.review.clone().or_else(|| k.review.clone()),
                            ..e.clone()
                        },
                        Some(k) => PullEntry {
                            verdict: k.verdict,
                            note: k.note.clone(),
                            reviewed_head: k.reviewed_head.clone(),
                            reviewed_at: k.reviewed_at,
                            review: e.review.clone().or_else(|| k.review.clone()),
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
                    finished: None,
                    request: p.request,
                    ..old.clone()
                };
                self.sets[i] = Stored {
                    herdr_session: session.to_string(),
                    set,
                    turn: None,
                };
                (i, false)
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
                    finished: None,
                    request: p.request,
                };
                self.sets.push(Stored {
                    herdr_session: session.to_string(),
                    set,
                    turn: None,
                });
                (self.sets.len() - 1, true)
            }
        };
        self.sets[i].settle(ended_at, now);
        let set = self.sets[i].set.clone();
        self.prune(now);
        self.rev += 1;
        Ok((set, new))
    }

    /// The notification that announced the set's newest version.
    pub fn noted(&mut self, session: &str, id: &str, notification: String) {
        if let Ok(s) = self.stored_mut(session, id) {
            s.set.notification_id = Some(notification);
            self.rev += 1;
        }
    }

    /// The sets of `session` whose agent goes on under another card or name on the board `agents`
    /// (parked cards included): compared in place, nothing is copied while every set is current.
    pub fn moved(&self, session: &str, agents: &[Agent]) -> Vec<Moved> {
        self.sets
            .iter()
            .filter(|s| s.herdr_session == session)
            .filter_map(|s| {
                let a = agent_now(&s.set, agents)?;
                (a.id != s.set.agent_id || a.name != s.set.agent_name).then(|| Moved {
                    set: s.set.id.clone(),
                    agent_id: a.id.clone(),
                    agent_name: a.name.clone(),
                })
            })
            .collect()
    }

    /// Sets go to the agents [`Self::moved`] found.
    pub fn follow(&mut self, session: &str, moved: Vec<Moved>) {
        for m in moved {
            if let Ok(s) = self.stored_mut(session, &m.set) {
                s.set.agent_id = m.agent_id;
                s.set.agent_name = m.agent_name;
                self.rev += 1;
            }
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
        let stored = self.stored_mut(session, id)?;
        let set = &mut stored.set;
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
        if let Some(status) = status.filter(|_| !over(set)) {
            // A finished set is nobody's turn, whatever an app before 0.10.1 offers for it.
            match set.finished {
                Some(_) => stored.turn = Some(status),
                None => set.status = status,
            }
        }
        set.updated_at = now;
        let out = set.clone();
        self.rev += 1;
        Ok(out)
    }

    /// Changes the set `id` of a review request (`crate::reviews`): its approval, its closing, whose
    /// turn it is. `None`: there is no such set any more.
    pub(crate) fn change_request(
        &mut self,
        session: &str,
        id: &str,
        f: impl FnOnce(&mut PullSet),
    ) -> Option<PullSet> {
        let set = &mut self.stored_mut(session, id).ok()?.set;
        f(set);
        let out = set.clone();
        self.rev += 1;
        Some(out)
    }

    /// What the forge says of pull requests of `repo` now, noted in every set that has them: their
    /// titles, heads (what summaries count reviews against) and states, and which sets they finish.
    pub(crate) fn seen(&mut self, repo: SetRepo<'_>, pulls: &[PullRequest], now: Millis) -> Seen {
        let mut out = Seen::default();
        for s in self
            .sets
            .iter_mut()
            .filter(|s| s.set.forge == repo.forge && s.set.repo.eq_ignore_ascii_case(repo.name))
        {
            let (mut changed, mut ended_at) = (false, None);
            for e in &mut s.set.pulls {
                let Some(pr) = pulls.iter().find(|p| p.number == e.number) else {
                    continue;
                };
                ended_at = ended_at.max(pr.merged_at.or(pr.closed_at));
                let head = Some(pr.head_oid.as_str()).filter(|h| !h.is_empty());
                if e.title.as_deref() == Some(pr.title.as_str())
                    && e.head.as_deref() == head
                    && e.state.as_deref() == Some(pr.state.as_str())
                {
                    continue;
                }
                e.title = Some(pr.title.clone());
                e.head = head.map(str::to_string);
                e.state = Some(pr.state.clone());
                changed = true;
            }
            let was = s.set.finished.is_some();
            changed |= s.settle(ended_at, now);
            if !was && s.set.finished.is_some() {
                out.finished
                    .push((s.herdr_session.clone(), s.set.notification_id.clone()));
            }
            out.changed |= changed;
        }
        if out.changed {
            self.rev += 1;
        }
        out
    }

    /// The open pull requests of `session`'s sets that wait on the user or were sent within
    /// [`RECENT_MS`], by repository, each repository with a checkout of it: what may have been merged
    /// or closed since it was read.
    pub fn unfinished(&self, session: &str, now: Millis) -> Vec<Unfinished> {
        let mut out: Vec<Unfinished> = Vec::new();
        for s in self.sets.iter().filter(|s| {
            s.herdr_session == session
                && s.set.finished.is_none()
                && match s.set.status {
                    PullSetStatus::Review => true,
                    PullSetStatus::Sent => now - s.set.updated_at < RECENT_MS,
                    PullSetStatus::Dismissed => false,
                }
        }) {
            let i = out
                .iter()
                .position(|u| u.forge == s.set.forge && u.repo.eq_ignore_ascii_case(&s.set.repo))
                .unwrap_or_else(|| {
                    out.push(Unfinished {
                        forge: s.set.forge,
                        repo: s.set.repo.clone(),
                        cwd: None,
                        numbers: Vec::new(),
                    });
                    out.len() - 1
                });
            let u = &mut out[i];
            if u.cwd.is_none() {
                u.cwd = s.set.cwd.clone();
            }
            for e in s.set.pulls.iter().filter(|e| !ended(e)) {
                if !u.numbers.contains(&e.number) {
                    u.numbers.push(e.number);
                }
            }
        }
        out
    }

    /// `pulls.send` delivered: the agent's turn now. `updated_at` is the send's own time, so the app
    /// tells a review changed after it.
    pub fn sent(&mut self, session: &str, id: &str, send: PullSend) -> Result<PullSet, ApiError> {
        let set = &mut self.stored_mut(session, id)?.set;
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

    /// `HostInfo.pulls` of `session`: the sets waiting on the user, oldest first, then those sent,
    /// dismissed or finished within [`RECENT_MS`], newest first; at most [`SUMMARIES`].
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
            requests: Vec::new(),
            review_repos: None,
        }
    }
}

/// Pull requests of one repository to look at again ([`StoreData::unfinished`]).
#[derive(Debug, Clone, PartialEq)]
pub struct Unfinished {
    pub forge: Option<Forge>,
    pub repo: String,
    pub cwd: Option<String>,
    pub numbers: Vec<u32>,
}

/// A verdict or note that is about the pull request's head as last read.
pub fn reviewed_now(e: &PullEntry) -> bool {
    (e.verdict.is_some() || e.note.is_some())
        && (e.reviewed_head.is_none() || e.head.is_none() || e.reviewed_head == e.head)
}

pub fn summary(s: &PullSet) -> PullSetSummary {
    let gone = s.pulls.iter().filter(|e| ended(e)).count() as u32;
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
            .filter(|e| !ended(e) && e.verdict.is_some() && reviewed_now(e))
            .count() as u32,
        ended: (gone > 0).then_some(gone),
        created_at: s.created_at,
        updated_at: s.updated_at,
        notification_id: s.notification_id.clone(),
        sent_at: s.sent.as_ref().map(|x| x.at),
        call_id: s.call_id.clone(),
        session_id: s.session_id.clone(),
        finished: s.finished.clone(),
        request: s.request.clone(),
        advice: s
            .request
            .as_ref()
            .and(s.pulls.first())
            .and_then(|e| Some(e.review.as_ref()?.advice)),
        findings: s
            .request
            .as_ref()
            .and(s.pulls.first())
            .and_then(|e| Some(e.review.as_ref()?.findings.len() as u32)),
    }
}

/// Approved and changes-requested counts of the open ones, for words.
pub fn verdicts(s: &PullSet) -> (usize, usize) {
    let n = |v: PullVerdict| {
        s.pulls
            .iter()
            .filter(|e| !ended(e) && e.verdict == Some(v))
            .count()
    };
    (n(PullVerdict::Approved), n(PullVerdict::Changes))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// While one save is still writing (a slow disk): the sets stay free, and the save that waits
    /// for it writes them as they are when its turn comes, never as they were when it was asked.
    #[test]
    fn a_slow_disk_holds_up_nobody_and_keeps_the_newest() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("pulls.json"));
        store.change(|d| d.rev += 1);
        let writing = store.saved.lock().unwrap();
        std::thread::scope(|s| {
            let save = s.spawn(|| store.save());
            // Long enough for it to wait for the file; nothing below depends on that.
            std::thread::sleep(std::time::Duration::from_millis(50));
            store.change(|d| d.rev += 1);
            assert_eq!(store.read(|d| d.rev), 2);
            drop(writing);
            save.join().unwrap();
        });
        assert_eq!(StoreData::load(&store.file).rev, 2);
    }
}
