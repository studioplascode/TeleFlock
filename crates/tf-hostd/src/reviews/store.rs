//! What review requests keep (`<home>/reviews.json`, 0600, written atomically when it changed): a
//! [`Record`] per pull request the user is asked to review, the repositories looked at since
//! review requests were switched on there, and the branches TeleFlock made for the reviews. What a
//! look means for them ([`StoreData::look`]), whose agent starts next ([`StoreData::next`]) and
//! what an agent's card says of its review ([`watch`]) is decided here, without I/O.

use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use tf_proto::autoresume::AutoResumeStatus;
use tf_proto::model::{Agent, HerdrState};
use tf_proto::{
    Millis, PullApproval, PullFinding, PullSet, PullVerdict, ReviewRequest, ReviewRequestState,
    ReviewWait,
};
use tracing::warn;

use super::closing::{Closing, Why};
use super::github::{Open, Pull};
use crate::automations::github::Account;

/// Agents that start or review at a time; the other requests wait, the oldest first.
pub const AT_ONCE: usize = 3;
/// A start that fails for a passing reason is tried this often in all, and so is a message its agent
/// can't be given.
const STARTS: u32 = 3;
/// An agent that has not begun with what it was told this long after never got it (hostd hands a
/// new agent its task within 90 s, unless it restarts meanwhile).
const UNSAID_MS: Millis = 120_000;
/// An agent told something while its card was closed comes back on another one within this time.
const BACK_MS: Millis = 30_000;
/// GitHub may name the user among a pull request's reviewers this long after they reviewed it here.
const LAG_MS: Millis = 30_000;
/// How often the newest update a look saw is written down ([`Looked::seen`]).
const SEEN_MS: Millis = 3_600_000;

/// Where a request is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    /// It waits for the user's word ([`Record::wait`]).
    Waiting,
    /// Its agent starts once there is room ([`AT_ONCE`]).
    Queued,
    /// Its worktree is made, its agent starts.
    Starting,
    /// Its agent is at it and has not presented it since it was told to.
    Reviewing,
    /// No agent has it: the start failed, or the agent ended without presenting it.
    Failed,
    /// Its agent presented it; the set has the rest.
    Presented,
    /// The user put it away.
    Skipped,
    /// Approved, merged or closed. The record stays while the pull request is open: the user may be
    /// asked again.
    Over,
}

/// The agent on a request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRef {
    pub id: String,
    pub name: String,
    /// Its omp session, once the board knows it: what it is followed by.
    pub session: Option<String>,
}

impl AgentRef {
    /// `a` is its card: the one that runs its omp session. The id alone tells only until that is
    /// known: whatever starts in its pane after it gets the same one.
    pub fn is(&self, a: &Agent) -> bool {
        match &self.session {
            Some(known) => a.omp.as_ref().and_then(|o| o.session_id.as_ref()) == Some(known),
            None => a.id == self.id,
        }
    }

    /// Its card among `agents`, a live one before a parked one.
    pub fn card<'a>(&self, agents: &'a [Agent]) -> Option<&'a Agent> {
        let its = agents.iter().filter(|a| self.is(a));
        its.min_by_key(|a| a.parked.is_some())
    }
}

/// The worktree made for a review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tree {
    pub path: String,
    /// The checkout it was made from, and that one's remote that is the pull request's repository.
    pub root: String,
    pub remote: String,
    pub branch: String,
    /// The commit it was made at. It came from GitHub: nothing up to it is lost with the worktree.
    pub at: String,
}

/// herdr was asked for the agent `name`: whether it came up is found out from the board when nobody
/// heard the answer (hostd restarted in between).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    pub at: Millis,
    pub name: String,
}

/// A review the user gave on GitHub.
#[derive(Debug, Clone, PartialEq)]
pub struct Mine {
    pub id: u64,
    /// `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`.
    pub state: String,
    pub body: String,
    pub commit: Option<String>,
}

/// The round before, for a new agent that looks at the pull request again.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Before {
    /// The commit the user reviewed last.
    pub commit: Option<String>,
    /// What the agent of that round had found.
    #[serde(default)]
    pub findings: Vec<PullFinding>,
}

/// A pull request the user is asked to review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    /// As PR feedback's settings name the repository.
    pub repo: String,
    pub number: u32,
    pub title: String,
    pub url: String,
    pub author: String,
    /// When a look first saw this request (the host's clock).
    pub at: Millis,
    /// The herdr session it shows in and whose board its agent is on.
    pub session: String,
    pub stage: Stage,
    pub wait: Option<ReviewWait>,
    pub error: Option<String>,
    /// GitHub names the user among its reviewers, as last read. Only once it was read without them
    /// does naming them again ask for another review.
    #[serde(default)]
    pub asked: bool,
    /// Its code comes from somebody who may not push to the repository, as GitHub last said: its
    /// agent reads the changes and runs none of them. Asked again before every round.
    #[serde(default)]
    pub outside: bool,
    /// The user said start: neither a draft nor an outside author holds it.
    #[serde(default)]
    pub by_hand: bool,
    /// GitHub's `updated_at` when the pull request was last read by itself.
    #[serde(default)]
    pub updated: String,
    /// Starts, or messages to its agent, that failed in a row, and when the next start may be tried.
    #[serde(default)]
    pub tries: u32,
    pub retry_at: Option<Millis>,
    pub launch: Option<Launch>,
    pub agent: Option<AgentRef>,
    pub tree: Option<Tree>,
    /// Its agent's task, until the agent is seen at work.
    pub task: Option<String>,
    /// When the agent was last told something, and whether that was only to go on with it.
    pub told_at: Option<Millis>,
    #[serde(default)]
    pub reminded: bool,
    /// Why its agent can't push to the pull request's branch, in words.
    pub no_push: Option<String>,
    /// The set that shows it.
    pub set: Option<String>,
    /// The head commit its agent was last pointed to, and the one it had reviewed when it last
    /// presented it.
    #[serde(default)]
    pub given: String,
    pub reviewed: Option<String>,
    /// The user had its agent change the pull request, and has not had it look again since: only
    /// then are there commits of the agent's own to push, and is an outsider's code checked out.
    #[serde(default)]
    pub changes: bool,
    /// The id of the newest review the user had given when it was last read: only a newer one is an
    /// answer to this request.
    #[serde(default)]
    pub mine: u64,
    /// The approval that ends this round, once GitHub has it.
    pub approved: Option<PullApproval>,
    pub before: Option<Before>,
    pub closing: Option<Closing>,
    /// Merged or closed: the record goes once nothing is left to close.
    #[serde(default)]
    pub ended: bool,
}

impl Record {
    fn new(repo: &str, session: &str, p: &Pull, now: Millis) -> Record {
        Record {
            repo: repo.to_string(),
            number: p.number,
            title: p.title.clone(),
            url: p.url.clone(),
            author: p.author.clone(),
            at: now,
            session: session.to_string(),
            ..Record::blank()
        }
    }

    fn blank() -> Record {
        Record {
            repo: String::new(),
            number: 0,
            title: String::new(),
            url: String::new(),
            author: String::new(),
            at: 0,
            session: String::new(),
            stage: Stage::Queued,
            wait: None,
            error: None,
            asked: true,
            outside: false,
            by_hand: false,
            updated: String::new(),
            tries: 0,
            retry_at: None,
            launch: None,
            agent: None,
            tree: None,
            task: None,
            told_at: None,
            reminded: false,
            no_push: None,
            set: None,
            given: String::new(),
            reviewed: None,
            changes: false,
            mine: 0,
            approved: None,
            before: None,
            closing: None,
            ended: false,
        }
    }

    /// The record of a request whose set outlived it (an unreadable store): `set` shows it, `agent`
    /// reviewed it in `tree`. Whose code it is GitHub says again before the next round.
    pub fn of_set(
        set: &PullSet,
        key: &Key,
        agent: AgentRef,
        tree: Option<Tree>,
        session: &str,
    ) -> Record {
        let e = set.pulls.iter().find(|e| e.number == key.number);
        let request = set.request.as_ref();
        Record {
            repo: key.repo.clone(),
            number: key.number,
            title: e.and_then(|e| e.title.clone()).unwrap_or_default(),
            url: String::new(),
            author: request.map(|r| r.author.clone()).unwrap_or_default(),
            at: request.map_or(set.created_at, |r| r.asked_at),
            session: session.to_string(),
            stage: Stage::Presented,
            outside: true,
            agent: Some(agent),
            tree,
            no_push: request.and_then(|r| r.no_push.clone()),
            set: Some(set.id.clone()),
            reviewed: e.and_then(|e| e.review.as_ref()?.head.clone()),
            changes: e.is_some_and(|e| e.verdict == Some(PullVerdict::Changes)),
            ..Record::blank()
        }
    }

    pub fn key(&self) -> Key {
        Key {
            repo: self.repo.clone(),
            number: self.number,
        }
    }

    /// `#142`.
    pub fn n(&self) -> String {
        format!("#{}", self.number)
    }

    /// Queued, or what holds it. `first`: it was there when review requests were switched on.
    pub fn place(&mut self, first: bool, draft: bool, outside: bool) {
        self.outside = outside;
        self.wait = match (first, draft, outside) {
            (true, _, _) => Some(ReviewWait::Before),
            (_, true, _) => Some(ReviewWait::Draft),
            (_, _, true) => Some(ReviewWait::Outside),
            _ => None,
        };
        self.stage = if self.wait.is_some() {
            Stage::Waiting
        } else {
            Stage::Queued
        };
    }

    /// Its agent starts as soon as there is room, whatever happened before.
    pub fn queue(&mut self, by_hand: bool) {
        self.stage = Stage::Queued;
        self.wait = None;
        self.error = None;
        self.by_hand = by_hand;
        self.tries = 0;
        self.retry_at = None;
    }

    /// Its agent has it now: told `at` what to do (`None`: that never got to it).
    pub fn told(&mut self, at: Option<Millis>) {
        self.stage = Stage::Reviewing;
        self.error = None;
        self.approved = None;
        self.tries = 0;
        self.told_at = at;
        self.reminded = false;
    }

    /// A new agent reviews it from the start; `before` is what it hears of the round it follows.
    pub fn again(&mut self, before: Option<Before>, now: Millis) {
        self.at = now;
        self.agent = None;
        self.tree = None;
        self.launch = None;
        self.task = None;
        self.set = None;
        self.reviewed = None;
        self.changes = false;
        self.approved = None;
        self.before = before;
        self.queue(self.by_hand);
    }

    /// Its start failed: tried again after `every` (then three times that) while the reason may
    /// pass (`passing`), else it has failed. True when it has.
    pub fn start_failed(&mut self, why: &str, passing: bool, every: Millis, now: Millis) -> bool {
        self.tries += 1;
        self.launch = None;
        self.agent = None;
        self.tree = None;
        self.task = None;
        let last = !passing || self.tries >= STARTS;
        self.stage = if last { Stage::Failed } else { Stage::Queued };
        self.error = last.then(|| why.to_string());
        self.retry_at = (!last).then(|| now + every * Millis::from(self.tries * 2 - 1));
        last
    }

    /// GitHub has the user's approval, but the daemon ended before that was dealt with here.
    pub fn half_approved(&self) -> bool {
        self.approved.is_some() && !self.asked && self.stage != Stage::Over && !self.ended
    }

    /// Nothing of ours is on it: no agent has it or starts, no approval is being dealt with, nothing
    /// is left to close.
    pub fn idle(&self) -> bool {
        self.agent.is_none()
            && self.tree.is_none()
            && self.approved.is_none()
            && self.closing.is_none()
            && matches!(
                self.stage,
                Stage::Waiting | Stage::Queued | Stage::Failed | Stage::Skipped
            )
    }

    /// One of the few that start or review at a time. Looking at what is new in a pull request that
    /// is presented already is not among them.
    fn takes_room(&self) -> bool {
        match self.stage {
            Stage::Starting => true,
            Stage::Reviewing => self.set.is_none(),
            _ => false,
        }
    }

    /// The row in the list of requests no agent has presented (`PullsInfo.requests`).
    fn row(&self) -> Option<ReviewRequest> {
        let state = match self.stage {
            Stage::Waiting => ReviewRequestState::Waiting,
            Stage::Queued => ReviewRequestState::Queued,
            Stage::Starting => ReviewRequestState::Starting,
            Stage::Reviewing if self.set.is_none() => ReviewRequestState::Reviewing,
            Stage::Failed if self.set.is_none() => ReviewRequestState::Failed,
            _ => return None,
        };
        let agent = self.agent.as_ref();
        Some(ReviewRequest {
            repo: self.repo.clone(),
            number: self.number,
            title: self.title.clone(),
            url: self.url.clone(),
            author: self.author.clone(),
            at: self.at,
            state,
            wait: self.wait,
            error: self.error.clone(),
            agent_id: agent.map(|a| a.id.clone()),
            agent_name: agent.map(|a| a.name.clone()),
        })
    }
}

/// A request's pull request, named as its record does.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Key {
    pub repo: String,
    pub number: u32,
}

/// A branch TeleFlock made for a review, in the repository at `root`: only these are ever deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Made {
    pub root: String,
    pub branch: String,
}

impl Made {
    pub fn of(tree: &Tree) -> Made {
        Made {
            root: tree.root.clone(),
            branch: tree.branch.clone(),
        }
    }
}

/// The notification `id` told the user of `session` about a request that waits or failed: it is
/// read on every device once that is over.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub repo: String,
    pub number: u32,
    pub session: String,
    pub id: String,
}

/// A repository looked at since review requests were switched on there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Looked {
    pub repo: String,
    /// The newest update in its list `at` that time: after a break the list is read back to it.
    pub seen: String,
    pub at: Millis,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreData {
    /// Moves with every change (`PullsInfo.rev` is the sum of the two stores').
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub looked: Vec<Looked>,
    #[serde(default)]
    pub records: Vec<Record>,
    #[serde(default)]
    pub made: Vec<Made>,
    #[serde(default)]
    pub notices: Vec<Notice>,
}

/// One look at a repository's open pull requests.
pub struct Look<'a> {
    pub repo: &'a str,
    /// The herdr session new requests belong to.
    pub session: &'a str,
    pub me: &'a Account,
    pub open: &'a Open,
    /// The ones among them whose author may push to the repository.
    pub trusted: &'a HashSet<u32>,
}

/// What a look leaves to do.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Found {
    /// The list and the record disagree: each is read by itself before anything is done about it.
    pub read: Vec<u32>,
    /// No agent has them, and the list was not read as far back as they are: read by themselves now
    /// and then.
    pub past: Vec<u32>,
    /// They wait for the user's word because of who made them, and nobody has told the user yet.
    pub outside: Vec<u32>,
}

fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

impl StoreData {
    /// The file's contents; an unreadable file is set aside as `.bad-<ms>` and the store starts
    /// empty.
    pub fn load(path: &Path) -> StoreData {
        match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(data) => data,
                Err(e) => {
                    let bad = path.with_extension(format!("json.bad-{}", crate::util::now_ms()));
                    warn!(path = %path.display(), "review requests: unreadable store ({e}); set aside as {}", bad.display());
                    let _ = std::fs::rename(path, &bad);
                    StoreData::default()
                }
            },
            Err(_) => StoreData::default(),
        }
    }

    pub fn find(&self, repo: &str, number: u32) -> Option<&Record> {
        self.records
            .iter()
            .find(|r| r.number == number && same(&r.repo, repo))
    }

    pub fn find_mut(&mut self, repo: &str, number: u32) -> Option<&mut Record> {
        self.records
            .iter_mut()
            .find(|r| r.number == number && same(&r.repo, repo))
    }

    /// The newest update the list of `repo` had when that was last written down; `None` before its
    /// first look.
    pub fn seen(&self, repo: &str) -> Option<&str> {
        let looked = self.looked.iter().find(|l| same(&l.repo, repo));
        looked.map(|l| l.seen.as_str())
    }

    pub fn remove(&mut self, key: &Key) {
        self.records
            .retain(|r| !(r.number == key.number && same(&r.repo, &key.repo)));
    }

    /// Review requests are on in the repositories `on` now. In another one nothing starts any more:
    /// what no agent has goes, an agent that is only starting is called off, and switched on again
    /// the repository has its first look again. Agents at work and what is being closed stay.
    pub fn settle(&mut self, on: &[String], now: Millis) {
        let is_on = |repo: &str| on.iter().any(|o| same(o, repo));
        self.looked.retain(|l| is_on(&l.repo));
        for r in self.records.iter_mut().filter(|r| !is_on(&r.repo)) {
            if r.stage == Stage::Starting {
                r.stage = Stage::Skipped;
                r.closing = Some(Closing::new(Why::Skipped, now));
            }
        }
        self.records.retain(|r| {
            let through = matches!(r.stage, Stage::Over | Stage::Skipped) && r.closing.is_none();
            is_on(&r.repo) || !(r.idle() || through)
        });
    }

    /// What `l` says of the repository's requests: new ones get a record (all of them wait on the
    /// first look), a draft that is ready goes on, and one the user is no longer asked on goes while
    /// no agent has it.
    pub fn look(&mut self, l: &Look<'_>, now: Millis) -> Found {
        let mut found = Found::default();
        let first = self.seen(l.repo).is_none();
        let mut asking: HashSet<u32> = HashSet::new();
        for p in l.open.pulls.iter().filter(|p| p.asks(l.me)) {
            asking.insert(p.number);
            let outside = !l.trusted.contains(&p.number);
            let waits = match self.find_mut(l.repo, p.number) {
                None => {
                    let mut r = Record::new(l.repo, l.session, p, now);
                    r.place(first, p.draft, outside);
                    let waits = r.wait;
                    self.records.push(r);
                    waits
                }
                // Open again, while what it left is still being closed: a new record comes after it.
                Some(r) if r.ended => None,
                // Called off with the switch, which is on again.
                Some(r) if first && r.stage == Stage::Skipped => {
                    r.asked = true;
                    r.place(first, p.draft, outside);
                    r.wait
                }
                Some(r) if !r.asked => {
                    if r.approved.as_ref().is_none_or(|a| now - a.at > LAG_MS) {
                        found.read.push(p.number);
                    }
                    None
                }
                Some(r) => {
                    r.title.clone_from(&p.title);
                    r.url.clone_from(&p.url);
                    let was = r.wait;
                    let free = matches!(r.stage, Stage::Waiting | Stage::Queued) && !r.by_hand;
                    if free && was != Some(ReviewWait::Before) {
                        r.place(false, p.draft, outside);
                    }
                    r.wait.filter(|w| was != Some(*w))
                }
            };
            if waits == Some(ReviewWait::Outside) {
                found.outside.push(p.number);
            }
        }
        let newest = l.open.pulls.first().map_or("", |p| &p.updated_at);
        match self.looked.iter_mut().find(|k| same(&k.repo, l.repo)) {
            Some(k) if now - k.at < SEEN_MS || k.seen == newest => {}
            Some(k) => (k.seen, k.at) = (newest.to_string(), now),
            None => self.looked.push(Looked {
                repo: l.repo.to_string(),
                seen: newest.to_string(),
                at: now,
            }),
        }
        self.records.retain(|r| {
            if !same(&r.repo, l.repo) || asking.contains(&r.number) || r.ended {
                return true;
            }
            let listed = l.open.pulls.iter().find(|p| p.number == r.number);
            if r.idle() {
                if listed.is_none() && !l.open.whole {
                    found.past.push(r.number);
                    return true;
                }
                return false;
            }
            // Read since it last changed: there is nothing new about it.
            let known = !r.asked && listed.is_some_and(|p| p.updated_at == r.updated);
            if r.stage != Stage::Starting && !known {
                found.read.push(r.number);
            }
            true
        });
        found
    }

    /// Whose agents start now: the oldest requests first, as many as there is room for. Only the
    /// herdr sessions `boards` can tell how their reviews stand: those of others take no room.
    /// `held`: nothing starts for this repository now.
    pub fn next(&self, now: Millis, boards: &[&str], held: impl Fn(&str) -> bool) -> Vec<Key> {
        let takes = |r: &&Record| r.takes_room() && boards.contains(&r.session.as_str());
        let taken = self.records.iter().filter(takes).count();
        let mut queued: Vec<&Record> = self
            .records
            .iter()
            .filter(|r| r.stage == Stage::Queued && r.closing.is_none() && !r.half_approved())
            .filter(|r| r.retry_at.is_none_or(|at| at <= now) && !held(&r.repo))
            .collect();
        queued.sort_by_key(|r| (r.at, r.number));
        queued
            .into_iter()
            .take(AT_ONCE.saturating_sub(taken))
            .map(Record::key)
            .collect()
    }

    /// Something is on its way that the next few seconds may bring on.
    pub fn moving(&self) -> bool {
        self.records.iter().any(|r| match r.stage {
            Stage::Queued | Stage::Starting | Stage::Reviewing => true,
            // The user may bring its agent back to it.
            Stage::Failed => r.agent.is_some(),
            _ => r.closing.is_some() || r.half_approved(),
        })
    }

    /// `PullsInfo.requests` of `session`, the oldest first.
    pub fn rows(&self, session: &str) -> Vec<ReviewRequest> {
        let mut rows: Vec<ReviewRequest> = self
            .records
            .iter()
            .filter(|r| r.session == session)
            .filter_map(Record::row)
            .collect();
        rows.sort_by_key(|r| (r.at, r.number));
        rows
    }

    /// The cards that run the agents of `session`'s requests now, by its board `agents` (parked cards
    /// included).
    pub fn cards(&self, session: &str, agents: &[Agent]) -> Vec<(Key, Agent)> {
        let here = self.records.iter().filter(|r| r.session == session);
        here.filter_map(|r| Some((r.key(), r.agent.as_ref()?.card(agents)?.clone())))
            .collect()
    }

    /// The requests' agents go on under these cards.
    pub fn follow(&mut self, cards: &[(Key, Agent)]) {
        for (key, a) in cards {
            let Some(r) = self.find_mut(&key.repo, key.number) else {
                continue;
            };
            if let Some(known) = &mut r.agent {
                known.id.clone_from(&a.id);
                known.name.clone_from(&a.name);
                if known.session.is_none() && a.parked.is_none() {
                    known.session = a.omp.as_ref().and_then(|o| o.session_id.clone());
                }
            }
            if r.task.is_some() && seen_at_work(a) {
                r.task = None;
                r.reminded = false;
            }
        }
    }

    /// Takes out the notifications about requests that neither wait nor failed any more.
    pub fn notices_over(&mut self) -> Vec<Notice> {
        let all = std::mem::take(&mut self.notices);
        let (hold, over) = all.into_iter().partition(|n: &Notice| {
            let r = self.find(&n.repo, n.number);
            r.is_some_and(|r| matches!(r.stage, Stage::Waiting | Stage::Failed))
        });
        self.notices = hold;
        over
    }
}

/// The agent got a message and took it up.
fn seen_at_work(a: &Agent) -> bool {
    a.state == HerdrState::Working
        || a.turns > 0
        || a.omp
            .as_ref()
            .is_some_and(|o| o.last_turn_ended_at.is_some() || o.undo.is_some())
}

/// Its omp ended by itself, and whether it comes back is not decided yet: that takes herdr, and a
/// moment once it is up.
pub fn undecided(a: &Agent) -> bool {
    let ended = a.parked.as_ref().is_some_and(|p| p.ended.is_some());
    ended && a.auto_resume.is_none() && !a.archived
}

/// What an agent's card says of the review it owes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Watch {
    /// It is at it, waits for an answer, or stopped only just now.
    Fine,
    /// Its task never reached it.
    Unsaid,
    /// It rests without having presented the pull request, and nobody told it to finish yet.
    Rests,
    /// It will not present it by itself any more: it `stopped` (still there) or `ended`.
    Over(&'static str),
}

/// What becomes of `r`'s review by its agent's card `a` (`None`: gone from a board that would have
/// it). It rests once its turn is over for `rest` and nothing it left running brings it on.
pub fn watch(r: &Record, a: Option<&Agent>, rest: Millis, now: Millis) -> Watch {
    let told_at = r.told_at.unwrap_or(0);
    let told = now - told_at;
    let ended = if told < BACK_MS {
        Watch::Fine
    } else {
        Watch::Over("ended")
    };
    let Some(a) = a else { return ended };
    let resumes = a
        .auto_resume
        .as_ref()
        .is_some_and(|t| t.status != AutoResumeStatus::Manual);
    if resumes {
        return Watch::Fine;
    }
    if a.parked.is_some() || a.archived {
        return ended;
    }
    let Some(since) = resting_since(a) else {
        return Watch::Fine;
    };
    // It has yet to begin with what it was told last, or stopped only just now.
    let waits = if since < told_at {
        told < UNSAID_MS
    } else {
        now - since < rest
    };
    match (waits, r.reminded || r.tries >= STARTS) {
        (true, _) => Watch::Fine,
        (false, true) => Watch::Over("stopped"),
        (false, false) if r.task.is_some() => Watch::Unsaid,
        (false, false) => Watch::Rests,
    }
}

/// Since when a live agent's turn is over, if nothing it left running (subagents, jobs it waits
/// for, a compaction, a retry, messages in its queue) brings it on and it waits for no answer.
pub fn resting_since(a: &Agent) -> Option<Millis> {
    let o = a.omp.as_ref()?;
    let on = !matches!(a.state, HerdrState::Idle | HerdrState::Done)
        || a.needs.is_some()
        || o.compaction.is_some()
        || o.retry.is_some()
        || o.subagents.as_ref().is_some_and(|s| s.live > 0)
        || o.jobs.as_ref().is_some_and(|j| j.waiting)
        || !o.queue.steering.is_empty()
        || !o.queue.follow_up.is_empty();
    (!on).then_some(a.state_since)
}
