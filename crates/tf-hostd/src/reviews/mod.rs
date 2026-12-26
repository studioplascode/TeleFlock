//! Review requests: someone asks the user to review a pull request, an agent of theirs reviews it
//! first and presents it with its review, the user has the last word (architecture §3.39; wire
//! types `tf_proto::pulls`).
//!
//! Off by default, switched on per watched GitHub repository in PR feedback's settings
//! (`RepoSettings.reviews`). One service per daemon ([`start`]), with a store of its own
//! ([`store`]):
//!
//! * Every minute it **looks** at each such repository's open pull requests ([`github`]:
//!   conditional requests, rate limits honoured) for ones that name the account gh is signed in
//!   with among their reviewers. A new one is queued, or waits for the user's word: it was there
//!   when the switch was turned on, it is a draft, or its author may not push to the repository.
//!   What the list no longer says is read by itself: merged, closed, answered on GitHub, asked
//!   again ([`Service::read`]).
//! * While something is under way it **goes on** every few seconds ([`Service::go_on`]): the next
//!   agents start, a few at a time ([`launch`]); one that rests without having presented its pull
//!   request is reminded once; what was approved, merged or closed is wound up ([`closing`]).
//! * The agent **presents** its pull request with `present_pull_requests` ([`asked`], §3.40): the
//!   set takes the request's place, and what the user answers comes in here ([`approve`],
//!   [`ask_changes`]).
//!
//! What it says to agents and to the user is worded in [`message`].

mod answer;
mod closing;
mod github;
#[cfg(all(test, unix))]
mod host_tests;
mod launch;
mod message;
mod present;
mod store;
#[cfg(test)]
mod tests;

pub(crate) use answer::{approve, ask_changes, skip_request, start_request};
pub(crate) use present::{Asked, asked};

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use tf_proto::host::ClientInfo;
use tf_proto::model::{
    ActivityKind, Agent, HerdrState, HostPage, Notification, NotifyAction, NotifyKind,
};
use tf_proto::{
    ApiError, ArchiveParams, Delivery, HostMethod, Millis, PromptParams, PullApproval, PullSet,
    PullSetStatus, PullVerdict, ReviewClosing, ReviewRequest, ReviewRequests, ReviewWait, StopMode,
    StopParams,
};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

use crate::automations::github::{Account, Api, Fail, Gh, account, limited_until, split};
use crate::clients::ClientHandle;
use crate::daemon::Daemon;
use crate::ops::moves::rev;
use crate::ops::{Ctx, pulls};
use crate::prfeedback;
use crate::util::{new_id, now_ms};
use closing::{Closing, Left, Step, Why};
use github::{Open, Pull};
use store::{AgentRef, Key, Look, Made, Notice, Record, Stage, StoreData, Tree, Watch};

/// The store's file under the hostd home.
pub const FILE: &str = "reviews.json";
/// The first look after the daemon starts (its sessions' contexts come up first).
const FIRST: Duration = Duration::from_secs(20);
/// How often what is under way goes on.
const TICK: Duration = Duration::from_secs(3);
/// An agent rests this long after its turn before it is told to finish (a lab home's shorter looks
/// shorten it, down to [`REST_MIN_MS`]).
const REST_MS: Millis = 60_000;
const REST_MIN_MS: Millis = 5_000;
/// An agent missing from its board this long is gone (herdr's panes come back under new ids).
const MISSING_MS: Millis = 30_000;
/// How often a request no agent has is read by itself while the list doesn't go back to it.
const PAST_MS: Millis = 3_600_000;

/// One per hostd home.
pub struct Service {
    file: PathBuf,
    data: Mutex<StoreData>,
    daemon: Mutex<Weak<Daemon>>,
    /// Looks now.
    kick: tokio::sync::Notify,
    /// Goes on now.
    stir: tokio::sync::Notify,
    looking: AtomicBool,
    /// Between two looks (ms).
    every: AtomicI64,
    /// Each repository's open pull requests as last listed.
    lists: Mutex<HashMap<String, Arc<Open>>>,
    /// When each pull request was last read by itself, and the ETag of what it said once that was
    /// dealt with.
    reads: Mutex<HashMap<Key, (Millis, Option<String>)>>,
    /// Since when a request's agent is missing from its board, or ended there and it isn't decided
    /// whether it comes back. A board that isn't known says neither ([`Service::note_missing`]).
    missing: Mutex<HashMap<Key, Millis>>,
    /// Requests something is being done about in the background: one thing at a time.
    busy: Mutex<HashSet<Key>>,
    /// Requests the user was told are ready, until the turn their agent presented them in is over.
    announced: Mutex<HashSet<Key>>,
    /// One answer at a time per request, whoever gives it: the user on two devices, GitHub, the
    /// agent that presents it.
    turns: Mutex<HashMap<Key, Arc<tokio::sync::Mutex<()>>>>,
    /// The `rev` in the file. Held while it is written.
    saved: Mutex<u64>,
    /// Something changed that no app was told yet.
    changed: AtomicBool,
}

static SERVICES: Mutex<Vec<(PathBuf, Arc<Service>)>> = Mutex::new(Vec::new());

/// The service of the home `home` (loaded on first use).
pub(crate) fn service(home: &Path) -> Arc<Service> {
    let mut all = SERVICES.lock().unwrap();
    if let Some((_, s)) = all.iter().find(|(h, _)| h == home) {
        return s.clone();
    }
    let s = Arc::new(Service::open(home.join(FILE)));
    all.push((home.to_path_buf(), s.clone()));
    s
}

/// Starts the service of the daemon's home (`daemon::run`).
pub fn start(daemon: &Arc<Daemon>) {
    let svc = service(&daemon.paths.home);
    *svc.daemon.lock().unwrap() = Arc::downgrade(daemon);
    let every = prfeedback::every(&daemon.paths);
    svc.every
        .store(every.as_millis() as Millis, Ordering::Relaxed);
    tokio::spawn(svc.run(every, daemon.shutdown.child_token()));
}

/// The board of a herdr session asks whose turns end without a word of its own
/// ([`Service::tells_of`]).
pub(crate) fn start_session(ctx: &Ctx) {
    ctx.state.set_reviews(service(&ctx.paths.home));
}

/// The settings changed (`prFeedback.configSet`): where review requests are off nothing starts any
/// more, a repository switched on is looked at now, and every app sees in how many they are on.
pub(crate) async fn settings_changed(ctx: &Ctx) {
    let svc = service(&ctx.paths.home);
    let on = svc.on(&ctx.paths.home);
    svc.with(|d| {
        d.settle(&on, now_ms());
        d.rev += 1;
    });
    svc.show(ctx).await;
    svc.kick.notify_one();
}

/// Something about a request's set changed elsewhere (its pull request was merged or closed): what
/// is under way goes on now.
pub(crate) fn stir(home: &Path) {
    service(home).stir.notify_one();
}

/// The requests of herdr session `session` no agent has presented yet, and the store's `rev`.
pub(crate) fn requests(home: &Path, session: &str) -> (u64, Vec<ReviewRequest>) {
    service(home).read(|d| (d.rev, d.rows(session)))
}

/// The pull request that agent `agent_id` reviews (or reviewed) for the user.
pub(crate) struct Reviewed {
    pub agent_id: String,
    pub repo: String,
    pub number: u32,
}

/// What `agents`, the board of herdr session `session`, review for the user, also the ones that are
/// only coming up: others' pull requests, none of it their own work (`crate::prfeedback`,
/// `crate::radar`).
pub(crate) fn reviewed_by(home: &Path, session: &str, agents: &[Agent]) -> Vec<Reviewed> {
    let here: Vec<Record> = service(home).read(|d| {
        let here = d.records.iter().filter(|r| r.session == session);
        here.cloned().collect()
    });
    let mut out = Vec::new();
    for r in here {
        let its = |a: &&Agent| match &r.agent {
            Some(known) => known.is(a),
            None => launch::comes_up(&r, a),
        };
        out.extend(agents.iter().filter(its).map(|a| Reviewed {
            agent_id: a.id.clone(),
            repo: r.repo.clone(),
            number: r.number,
        }));
    }
    out
}

/// A failed read of GitHub's, as a failure worth another try.
fn fail(f: Fail) -> ApiError {
    ApiError::new("github", f.message).retryable()
}

/// The device the service's own messages to agents come from.
fn own_client() -> ClientHandle {
    let info = ClientInfo {
        app: "tf-hostd".into(),
        version: crate::HOSTD_VERSION.into(),
        platform: std::env::consts::OS.into(),
        device: "Review requests".into(),
        features: None,
    };
    ClientHandle::new("review-requests".into(), info)
}

impl Service {
    fn open(file: PathBuf) -> Service {
        let data = StoreData::load(&file);
        Service {
            saved: Mutex::new(data.rev),
            file,
            data: Mutex::new(data),
            daemon: Mutex::new(Weak::new()),
            kick: tokio::sync::Notify::new(),
            stir: tokio::sync::Notify::new(),
            looking: AtomicBool::new(false),
            every: AtomicI64::new(REST_MS),
            lists: Mutex::default(),
            reads: Mutex::default(),
            missing: Mutex::default(),
            busy: Mutex::default(),
            announced: Mutex::default(),
            turns: Mutex::default(),
            changed: AtomicBool::new(false),
        }
    }

    fn read<R>(&self, f: impl FnOnce(&StoreData) -> R) -> R {
        f(&self.data.lock().unwrap())
    }

    /// A change, written down when this returns. One that changed nothing writes nothing; any other
    /// moves `rev`.
    fn with<R>(&self, f: impl FnOnce(&mut StoreData) -> R) -> R {
        let out = {
            let mut data = self.data.lock().unwrap();
            let before = data.clone();
            let out = f(&mut data);
            if *data == before {
                return out;
            }
            data.rev += 1;
            out
        };
        self.changed.store(true, Ordering::Relaxed);
        self.save();
        out
    }

    /// Writes the requests as they are now, unless the file has them. They stay free meanwhile:
    /// whoever reads them with a board locked never waits for the disk.
    fn save(&self) {
        let mut saved = self.saved.lock().unwrap();
        let (rev, bytes) = self.read(|d| (d.rev, serde_json::to_vec(d)));
        if rev == *saved {
            return;
        }
        let written = bytes
            .map_err(std::io::Error::other)
            .and_then(|b| crate::paths::write_atomic(&self.file, &b));
        match written {
            Ok(()) => *saved = rev,
            Err(e) => warn!(path = %self.file.display(), "review requests: save failed: {e}"),
        }
    }

    fn record(&self, key: &Key) -> Option<Record> {
        self.read(|d| d.find(&key.repo, key.number).cloned())
    }

    /// The turn of `a`, an agent of herdr session `session`, is over, and the user hears of it from
    /// here, if at all: it has yet to present its pull request, it presented it in this turn, or it
    /// is being closed.
    pub(crate) fn tells_of(&self, session: &str, a: &Agent) -> bool {
        let found = self.read(|d| {
            let r = d.records.iter().find(|r| {
                r.session == session && r.agent.as_ref().is_some_and(|known| known.is(a))
            })?;
            Some((r.key(), r.stage == Stage::Reviewing || r.closing.is_some()))
        });
        let Some((key, owed)) = found else {
            return false;
        };
        self.announced.lock().unwrap().remove(&key) || owed
    }

    /// Between two looks.
    fn every(&self) -> Millis {
        self.every.load(Ordering::Relaxed)
    }

    /// The repositories review requests are on in.
    fn on(&self, home: &Path) -> Vec<String> {
        prfeedback::reviewed(home)
            .into_iter()
            .map(|(r, _)| r)
            .collect()
    }

    /// How a repository's requests are reviewed, while they are.
    fn settings(&self, repo: &str) -> Option<ReviewRequests> {
        let home = self.file.parent()?;
        prfeedback::reviewed(home)
            .into_iter()
            .find(|(r, _)| r.eq_ignore_ascii_case(repo))
            .map(|(_, how)| how)
    }

    /// Whoever holds this answers the request `key`; the others wait and then see what came of it.
    async fn turn(&self, key: &Key) -> tokio::sync::OwnedMutexGuard<()> {
        let turn = {
            let mut turns = self.turns.lock().unwrap();
            turns.retain(|_, t| Arc::strong_count(t) > 1);
            turns.entry(key.clone()).or_default().clone()
        };
        turn.lock_owned().await
    }

    /// Every session of the daemon sees what changed (`ctx`'s alone where there is no daemon).
    async fn show(&self, ctx: &Ctx) {
        if self.changed.load(Ordering::Relaxed) {
            match ctx.daemon() {
                Some(d) => self.show_all(&d.all_ctxs().await),
                None => self.show_all(&[ctx.arc()]),
            }
        }
    }

    fn show_all(&self, ctxs: &[Arc<Ctx>]) {
        for n in self.with(StoreData::notices_over) {
            if let Some(ctx) = ctxs.first() {
                ctx.notify
                    .read_everywhere(&n.session, vec![n.id], "TeleFlock");
            }
        }
        for c in ctxs {
            pulls::publish_requests(c);
        }
        self.changed.store(false, Ordering::Relaxed);
    }

    // ───────────────────────────── the loops ─────────────────────────────

    async fn run(self: Arc<Self>, every: Duration, cancel: CancellationToken) {
        let mut look_at = tokio::time::Instant::now() + FIRST;
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let stirred = tokio::select! {
                _ = cancel.cancelled() => return,
                _ = self.kick.notified() => {
                    look_at = tokio::time::Instant::now();
                    false
                }
                _ = self.stir.notified() => true,
                _ = tick.tick() => false,
            };
            let Some(daemon) = self.daemon.lock().unwrap().upgrade() else {
                return;
            };
            if tokio::time::Instant::now() >= look_at && !self.looking.swap(true, Ordering::Relaxed)
            {
                look_at = tokio::time::Instant::now() + every;
                let (svc, daemon) = (self.clone(), daemon.clone());
                tokio::spawn(async move {
                    let _over = Over(&svc.looking);
                    svc.look(&daemon).await;
                    svc.stir.notify_one();
                });
            }
            if stirred || self.read(StoreData::moving) {
                let ctxs = daemon.all_ctxs().await;
                self.go_on(&ctxs).await;
            }
        }
    }

    /// Does `work` about `key` in the background, unless something is being done about it already.
    fn spawn(self: &Arc<Self>, key: &Key, work: impl Future<Output = ()> + Send + 'static) {
        if !self.busy.lock().unwrap().insert(key.clone()) {
            return;
        }
        let done = Done(self.clone(), key.clone());
        tokio::spawn(async move {
            let _done = done;
            work.await;
        });
    }

    /// Looks at every repository review requests are on in, and at the pull requests of the others
    /// that an agent of ours still has.
    async fn look(&self, daemon: &Arc<Daemon>) {
        let on = self.on(&daemon.paths.home);
        self.with(|d| d.settle(&on, now_ms()));
        let mut ctxs = daemon.all_ctxs().await;
        let sessions = self.read(|d| {
            let of = d.records.iter().map(|r| r.session.clone());
            of.collect::<HashSet<String>>()
        });
        let shut = |s: &String| !ctxs.iter().any(|c| c.herdr_session == *s);
        if (ctxs.is_empty() && !on.is_empty()) || sessions.iter().any(shut) {
            crate::refusal::open_known(daemon).await;
            ctxs = daemon.all_ctxs().await;
        }
        if ctxs.is_empty() {
            return;
        }
        self.note_missing(&ctxs, now_ms());
        for repo in &on {
            self.look_at(&ctxs, repo).await;
        }
        let rest: Vec<Key> = self.read(|d| {
            let off = |r: &&Record| !on.iter().any(|o| o.eq_ignore_ascii_case(&r.repo));
            let ours = d.records.iter().filter(off).filter(|r| !r.ended);
            ours.filter(|r| r.stage != Stage::Starting)
                .map(Record::key)
                .collect()
        });
        for key in rest {
            if let Some(me) = account(&key.repo).await {
                self.read_by_itself(&ctxs, &key, &me).await;
            }
        }
        let gone = |k: &Key| self.read(|d| d.find(&k.repo, k.number).is_none());
        self.reads.lock().unwrap().retain(|k, _| !gone(k));
        self.announced.lock().unwrap().retain(|k| !gone(k));
        if self.changed.load(Ordering::Relaxed) {
            self.show_all(&ctxs);
        }
    }

    async fn look_at(&self, ctxs: &[Arc<Ctx>], repo: &str) {
        let (host, path) = split(repo);
        if limited_until(host).is_some() {
            return;
        }
        let Some(me) = account(repo).await else {
            debug!(%repo, "review requests: gh can't say which account it is signed in with");
            return;
        };
        let api = Gh::new(host, repo);
        let seen = self.read(|d| d.seen(repo).map(str::to_string));
        if seen.is_none() {
            // Switched on, maybe again: what was read while it was off is dealt with now.
            let mut reads = self.reads.lock().unwrap();
            reads.retain(|k, _| !k.repo.eq_ignore_ascii_case(repo));
        }
        let known = self.lists.lock().unwrap().get(repo).cloned();
        let known = known.filter(|_| seen.is_some());
        let newest = known.as_ref().and_then(|o| o.pulls.first());
        let since = newest.map(|p| p.updated_at.as_str()).or(seen.as_deref());
        let etag = known.as_ref().and_then(|o| o.etag.as_deref());
        let open = match github::open_pulls(&api, path, etag, since).await {
            Ok(Some(open)) => {
                let open = Arc::new(open);
                self.lists
                    .lock()
                    .unwrap()
                    .insert(repo.to_string(), open.clone());
                open
            }
            Ok(None) => known.unwrap_or_default(),
            Err(f) => {
                warn!(%repo, "review requests: couldn't list the open pull requests: {}", f.message);
                return;
            }
        };
        let mut trusted = HashSet::new();
        let mut new = false;
        for p in open.pulls.iter().filter(|p| p.asks(&me)) {
            new |= self.read(|d| d.find(repo, p.number).is_none());
            if !launch::outsiders(&api, repo, p, false).await {
                trusted.insert(p.number);
            }
        }
        let session = if new {
            self.session_of(ctxs, repo).await
        } else {
            String::new()
        };
        let look = Look {
            repo,
            session: &session,
            me: &me,
            open: &open,
            trusted: &trusted,
        };
        let found = self.with(|d| d.look(&look, now_ms()));
        let key = |number: u32| Key {
            repo: repo.to_string(),
            number,
        };
        for pull in open
            .pulls
            .iter()
            .filter(|p| found.outside.contains(&p.number))
        {
            let key = key(pull.number);
            let at = self.record(&key).map(|r| r.session);
            if let Some(ctx) = ctxs.iter().find(|c| Some(&c.herdr_session) == at.as_ref()) {
                self.outside(ctx, &key, pull);
            }
        }
        for number in found.read {
            self.read_by_itself(ctxs, &key(number), &me).await;
        }
        let lately = now_ms() - PAST_MS;
        for key in found.past.into_iter().map(key) {
            let read = self.reads.lock().unwrap().get(&key).map(|(at, _)| *at);
            if read.is_none_or(|at| at < lately) {
                self.read_by_itself(ctxs, &key, &me).await;
            }
        }
    }

    /// The herdr session a repository's requests show in: the one a checkout of it is open in, else
    /// the default one.
    async fn session_of(&self, ctxs: &[Arc<Ctx>], repo: &str) -> String {
        if let Ok(at) = self.place(ctxs, repo).await {
            return at.ctx.herdr_session.clone();
        }
        let default = ctxs.iter().find(|c| c.herdr_session == "default");
        default
            .or(ctxs.first())
            .map(|c| c.herdr_session.clone())
            .unwrap_or_default()
    }

    /// Reads the pull request of a request by itself and does what it says.
    async fn read_by_itself(&self, ctxs: &[Arc<Ctx>], key: &Key, me: &Account) {
        let (host, path) = split(&key.repo);
        let Some(r) = self.record(key).filter(|_| limited_until(host).is_none()) else {
            return;
        };
        let Some(ctx) = ctxs.iter().find(|c| c.herdr_session == r.session) else {
            return;
        };
        let api = Gh::new(host, &key.repo);
        let known = self.reads.lock().unwrap().get(key).cloned();
        let etag = known.and_then(|(_, etag)| etag);
        let _turn = self.turn(key).await;
        let etag = match github::pull(&api, path, key.number, etag.as_deref()).await {
            Ok(None) => etag,
            Ok(Some((pull, etag))) => {
                let dealt = self.says(ctx, key, &pull, &api, me).await;
                etag.filter(|_| dealt)
            }
            Err(f) => {
                warn!(repo = %key.repo, number = key.number, "review requests: couldn't read it: {}", f.message);
                etag
            }
        };
        let mut reads = self.reads.lock().unwrap();
        reads.insert(key.clone(), (now_ms(), etag));
    }

    /// Does what `pull`, read just now, says about its request. `false`: not all of it could be done
    /// now; the next look reads it again.
    async fn says(&self, ctx: &Ctx, key: &Key, pull: &Pull, api: &impl Api, me: &Account) -> bool {
        let Some(r) = self.record(key) else {
            return true;
        };
        if !pull.open {
            let why = if pull.merged {
                Why::Merged
            } else {
                Why::Closed
            };
            self.ended(ctx, key, why).await;
            return true;
        }
        if pull.asks(me) {
            // Switched off, nothing new begins; the first look after that reads it again.
            let off = self.settings(&key.repo).is_none();
            return r.asked || r.ended || off || self.again(ctx, &r, pull, api, me).await;
        }
        if r.idle() {
            self.with(|d| d.remove(key));
            return true;
        }
        let path = split(&key.repo).1;
        let mine = match github::my_reviews(api, path, key.number, me).await {
            Ok(mine) => mine.into_iter().rfind(|m| m.id > r.mine),
            Err(f) => {
                warn!(repo = %key.repo, number = key.number, "review requests: couldn't read its reviews: {}", f.message);
                return false;
            }
        };
        // Withdrawn, or answered on GitHub itself: an approval ends it like one given here; asking
        // for changes or a comment answers it for now, and its agent stays.
        let on = r.stage != Stage::Over;
        let how = mine.as_ref().filter(|_| on).map(|m| m.state.as_str());
        let approval = (how == Some("APPROVED")).then(|| PullApproval {
            at: now_ms(),
            head: mine.as_ref().and_then(|m| m.commit.clone()),
            device: None,
        });
        if matches!(how, Some("CHANGES_REQUESTED" | "COMMENTED")) {
            self.set_aside(ctx, &r, "GitHub").await;
        }
        self.with(|d| {
            if let Some(r) = d.find_mut(&key.repo, key.number) {
                r.asked = false;
                r.updated.clone_from(&pull.updated_at);
                r.mine = mine.as_ref().map_or(r.mine, |m| m.id);
                if approval.is_some() {
                    r.approved.clone_from(&approval);
                }
            }
        });
        if let Some(approval) = approval {
            self.approved(ctx, key, approval, None).await;
        }
        true
    }

    /// The user is asked for another review of a pull request that has a record: the agent that
    /// reviewed it looks at what is new, else a new one does, told what was found before.
    async fn again(
        &self,
        ctx: &Ctx,
        r: &Record,
        pull: &Pull,
        api: &impl Api,
        me: &Account,
    ) -> bool {
        // What the last round left goes first.
        if r.closing.is_some() {
            return false;
        }
        let key = r.key();
        if r.stage == Stage::Reviewing || r.stage == Stage::Starting {
            // Its agent is at it still.
            self.with(|d| d.find_mut(&key.repo, key.number).map(|r| r.asked = true));
            return true;
        }
        let path = split(&key.repo).1;
        let Ok(mine) = github::my_reviews(api, path, key.number, me).await else {
            return false;
        };
        let last = mine.last().cloned();
        if let Some(m) = &last {
            self.with(|d| d.find_mut(&key.repo, key.number).map(|r| r.mine = m.id));
        }
        let outside = launch::outsiders(api, &key.repo, pull, true).await;
        let client = own_client();
        match self.look_again(ctx, r, pull, outside, true, &client).await {
            Ok(true) => {}
            Ok(false) => {
                let commit = last.and_then(|m| m.commit).or_else(|| r.reviewed.clone());
                self.anew(ctx, r, commit).await;
                let waits = self.with(|d| {
                    let r = d.find_mut(&key.repo, key.number).filter(|r| !r.by_hand)?;
                    r.place(false, pull.draft, outside);
                    r.wait
                });
                if waits == Some(ReviewWait::Outside) {
                    self.outside(ctx, &key, pull);
                }
            }
            Err(e) => {
                debug!(repo = %key.repo, number = key.number, "review requests: its agent can't look again yet: {}", e.message);
                return false;
            }
        }
        self.with(|d| d.find_mut(&key.repo, key.number).map(|r| r.asked = true));
        true
    }

    // ───────────────────────────── the agent ─────────────────────────────

    /// The card of the agent on `r`, wherever its session runs now.
    fn card(&self, ctx: &Ctx, r: &Record) -> Option<Agent> {
        let a = r.agent.as_ref()?;
        ctx.state.with_agents(|agents| a.card(agents).cloned())
    }

    /// Keeps [`Service::missing`]: whose card is not on their board now, or tells nothing yet.
    fn note_missing(&self, ctxs: &[Arc<Ctx>], now: Millis) {
        let mut gone: HashSet<Key> = HashSet::new();
        for ctx in ctxs.iter().filter(|c| c.state.knows_agents()) {
            let here = self.read(|d| {
                let here = d
                    .records
                    .iter()
                    .filter(|r| r.session == ctx.herdr_session && r.agent.is_some());
                here.cloned().collect::<Vec<_>>()
            });
            let lost = |r: &Record| self.card(ctx, r).is_none_or(|a| store::undecided(&a));
            gone.extend(here.iter().filter(|r| lost(r)).map(Record::key));
        }
        let mut missing = self.missing.lock().unwrap();
        missing.retain(|k, _| gone.contains(k));
        for key in gone {
            missing.entry(key).or_insert(now);
        }
    }

    /// The agent of the request `key`, which its board (a known one) doesn't have, is gone for good.
    fn is_gone(&self, key: &Key, now: Millis) -> bool {
        let mut missing = self.missing.lock().unwrap();
        now - *missing.entry(key.clone()).or_insert(now) >= MISSING_MS
    }

    /// The card of the agent that has `r`, while its worktree is there too; `None`: it is gone for
    /// good. Refused while that can't be told (its herdr is away, or its pane has come back only
    /// just now): a new agent would be the second one on the same pull request then.
    fn there(&self, ctx: &Ctx, r: &Record) -> Result<Option<Agent>, ApiError> {
        let (Some(agent), Some(tree)) = (&r.agent, &r.tree) else {
            return Ok(None);
        };
        if !Path::new(&tree.path).is_dir() {
            return Ok(None);
        }
        let card = self.card(ctx, r);
        let known = ctx.state.knows_agents();
        if card.is_some() || (known && self.is_gone(&r.key(), now_ms())) {
            return Ok(card);
        }
        let e = ApiError::new("busy", format!("{} isn't on the board now", agent.name));
        Err(e.with_hint("Try again in half a minute").retryable())
    }

    /// Tells the agent that reviewed `pull` to look at what is new and present it again; `outside`:
    /// without checking any of it out. `false`: it or its worktree is gone.
    async fn look_again(
        &self,
        ctx: &Ctx,
        r: &Record,
        pull: &Pull,
        outside: bool,
        asked: bool,
        client: &ClientHandle,
    ) -> Result<bool, ApiError> {
        let (Some(a), Some(tree)) = (self.there(ctx, r)?, &r.tree) else {
            return Ok(false);
        };
        let set = r.set.as_deref().filter(|id| pulls::set(ctx, id).is_ok());
        let text = message::news(&message::News {
            pull,
            repo: &r.repo,
            remote: &tree.remote,
            outside,
            given: &r.given,
            reviewed: r.reviewed.as_deref(),
            set,
            asked,
        });
        self.tell(ctx, &a.id, text.clone(), client).await?;
        self.with(|d| {
            let r = d.find_mut(&r.repo, r.number)?;
            r.told(Some(now_ms()));
            r.given.clone_from(&pull.head);
            r.outside = outside;
            r.changes = false;
            Some(())
        });
        if let Some(id) = set {
            let by = client.info().device.clone();
            let cleared = |s: &mut PullSet| {
                if let Some(e) = s.pulls.first_mut() {
                    (e.verdict, e.note) = (None, None);
                }
                if let Some(q) = &mut s.request {
                    (q.approved, q.closing) = (None, None);
                }
            };
            pulls::sent_request(ctx, id, text, &by, cleared).await?;
        }
        ctx.state.record_activity_as(
            &a.id,
            &a.name,
            ActivityKind::Prompted,
            format!("Looks at #{} again", r.number),
            Some(format!("{} · {}", message::one_line(&r.title), r.repo)),
        );
        Ok(true)
    }

    /// A new agent reviews `r` again. What the one before left is taken away if nothing is lost
    /// with it.
    async fn anew(&self, ctx: &Ctx, r: &Record, commit: Option<String>) {
        let set = r.set.as_deref().and_then(|id| pulls::set(ctx, id).ok());
        self.set_aside(ctx, r, "Review requests").await;
        let before = launch::before(set.as_ref(), commit.or_else(|| r.reviewed.clone()));
        self.with(|d| {
            if let Some(r) = d.find_mut(&r.repo, r.number) {
                r.again(before, now_ms());
            }
        });
        if let Some(tree) = r.tree.clone() {
            let (svc, ctx, key) = (service(&ctx.paths.home), ctx.arc(), r.key());
            tokio::spawn(async move {
                if let Some(pull) = read_now(&key).await {
                    let made = svc.read(|d| d.made.clone());
                    let client = own_client();
                    let left =
                        closing::clear(&ctx, &tree, &pull, &made, &client, false, || {}).await;
                    svc.forget_branch(&tree).await;
                    info!(repo = %key.repo, number = key.number, path = %tree.path, "review requests: the last round's worktree: {left:?}");
                }
            });
        }
    }

    /// A message to a request's agent, into the turn that runs as what the user types is; a parked
    /// agent resumes with it.
    async fn tell(
        &self,
        ctx: &Ctx,
        agent_id: &str,
        text: String,
        client: &ClientHandle,
    ) -> Result<(), ApiError> {
        let p = PromptParams {
            agent_id: agent_id.to_string(),
            text,
            images: Vec::new(),
            delivery: Delivery::Auto,
            send_id: None,
        };
        crate::ops::agent::prompt(ctx, p, client).await
    }

    /// The set of `r` is no longer the user's turn: they answered elsewhere.
    async fn set_aside(&self, ctx: &Ctx, r: &Record, by: &str) {
        let Some(id) = &r.set else { return };
        let turn = |s: &PullSet| s.finished.is_none() && s.status != PullSetStatus::Dismissed;
        if !pulls::set(ctx, id).is_ok_and(|s| turn(&s)) {
            return;
        }
        let set = pulls::change_request(ctx, id, |s| {
            s.status = PullSetStatus::Dismissed;
            s.updated_at = now_ms();
        });
        if let Some(set) = set.await {
            pulls::announced_read(ctx, &set, by);
        }
    }

    /// The user approved the request's pull request, here or on GitHub itself; the record says so
    /// already ([`Record::approved`]). `answered`: the set they did it in, which may be an earlier
    /// round's.
    async fn approved(&self, ctx: &Ctx, key: &Key, approval: PullApproval, answered: Option<&str>) {
        let Some(r) = self.record(key) else { return };
        let device = approval.device.as_deref();
        let mut sets: Vec<&str> = r.set.as_deref().into_iter().chain(answered).collect();
        sets.dedup();
        for id in sets {
            let set = pulls::change_request(ctx, id, |s| {
                if let Some(q) = &mut s.request {
                    q.approved = Some(approval.clone());
                }
                if let Some(e) = s.pulls.first_mut() {
                    e.verdict = Some(PullVerdict::Approved);
                    e.reviewed_head.clone_from(&approval.head);
                    e.reviewed_at = Some(approval.at);
                }
                s.status = PullSetStatus::Dismissed;
                s.updated_at = approval.at;
            });
            if let Some(set) = set.await {
                pulls::announced_read(ctx, &set, device.unwrap_or("GitHub"));
            }
        }
        if let Some(a) = &r.agent {
            ctx.state.record_activity_as(
                &a.id,
                &a.name,
                ActivityKind::Answered,
                format!("You approved {} on GitHub", r.n()),
                Some(format!("{} · {}", message::one_line(&r.title), r.repo)),
            );
        }
        info!(repo = %r.repo, number = r.number, ?device, "review requests: approved");
        self.close(ctx, key, Why::Approved).await;
    }

    /// The request's pull request was merged or closed.
    async fn ended(&self, ctx: &Ctx, key: &Key, why: Why) {
        let found = self.with(|d| {
            let r = d.find_mut(&key.repo, key.number)?;
            r.ended = true;
            let through = matches!(r.stage, Stage::Over | Stage::Skipped) || r.idle();
            Some((through, r.closing.is_some(), r.set.is_some()))
        });
        let Some((through, closing, shown)) = found else {
            return;
        };
        if shown {
            // Its set finishes with what GitHub says of the pull request.
            pulls::reread(ctx, &key.repo, key.number).await;
        }
        match (through, closing) {
            (_, true) => {}
            (true, _) => self.with(|d| d.remove(key)),
            _ => self.close(ctx, key, why).await,
        }
    }

    // ───────────────────────────── what is under way ─────────────────────────────

    /// Goes on with everything under way, by the boards as they are now.
    async fn go_on(self: &Arc<Self>, ctxs: &[Arc<Ctx>]) {
        let now = now_ms();
        self.note_missing(ctxs, now);
        for ctx in ctxs.iter().filter(|c| c.state.knows_agents()) {
            let session = &ctx.herdr_session;
            let state = &ctx.state;
            let cards = state.with_agents(|agents| self.read(|d| d.cards(session, agents)));
            self.with(|d| d.follow(&cards));
            let here: Vec<Record> = self.read(|d| {
                let here = d.records.iter().filter(|r| r.session == *session);
                here.cloned().collect()
            });
            for r in here {
                self.goes_on(ctx, r, now).await;
            }
        }
        let known = ctxs.iter().filter(|c| c.state.knows_agents());
        let boards: Vec<&str> = known.map(|c| c.herdr_session.as_str()).collect();
        // Without any board nobody knows where a checkout is open.
        let held = |repo: &str| boards.is_empty() || limited_until(split(repo).0).is_some();
        for key in self.read(|d| d.next(now, &boards, held)) {
            if self.busy.lock().unwrap().contains(&key) {
                continue;
            }
            self.with(|d| {
                if let Some(r) = d.find_mut(&key.repo, key.number) {
                    r.stage = Stage::Starting;
                    r.retry_at = None;
                }
            });
            let (svc, at, ctxs) = (self.clone(), key.clone(), ctxs.to_vec());
            self.spawn(&key, async move { launch::start(&svc, &ctxs, &at).await });
        }
        if self.changed.load(Ordering::Relaxed) {
            self.show_all(ctxs);
        }
    }

    async fn goes_on(self: &Arc<Self>, ctx: &Arc<Ctx>, r: Record, now: Millis) {
        let key = r.key();
        if self.busy.lock().unwrap().contains(&key) {
            return;
        }
        // Nobody is at its start any more: the daemon ended, or herdr never answered.
        if r.agent.is_none() && (r.stage == Stage::Starting || r.launch.is_some()) {
            let state = &ctx.state;
            match state.with_agents(|agents| launch::cut_short(&r, agents, now)) {
                launch::CutShort::Up(agent, pane) => {
                    let (svc, ctx) = (self.clone(), ctx.clone());
                    self.spawn(&key, async move {
                        launch::adopt(&svc, &ctx, &r, agent, &pane).await;
                    });
                    return;
                }
                launch::CutShort::Wait => return,
                launch::CutShort::Nothing if r.closing.is_none() => {
                    let (svc, ctx) = (self.clone(), ctx.clone());
                    self.spawn(&key, async move {
                        if let Some(tree) = &r.tree {
                            launch::take_back(&ctx, tree).await;
                            svc.forget_branch(tree).await;
                        }
                        let e = ApiError::new("cut_short", "Its agent did not come up");
                        svc.start_failed(&[ctx], &r.key(), &e).await;
                    });
                    return;
                }
                launch::CutShort::Nothing => {}
            }
        }
        if r.half_approved() {
            let (svc, ctx) = (self.clone(), ctx.clone());
            self.spawn(&key, async move {
                let at = r.key();
                let _turn = svc.turn(&at).await;
                let now = svc.record(&at).filter(Record::half_approved);
                if let Some(approval) = now.and_then(|r| r.approved) {
                    svc.approved(&ctx, &at, approval, None).await;
                }
            });
            return;
        }
        if let Some(c) = &r.closing {
            if c.next_at.is_none_or(|at| at <= now) {
                let (svc, ctx) = (self.clone(), ctx.clone());
                self.spawn(&key, async move { svc.wind_up(&ctx, r).await });
            }
            return;
        }
        // Merged or closed as its set was told (`pulls.merge`, a look of the sets' own).
        if r.stage != Stage::Over
            && let Some(set) = r.set.as_deref().and_then(|id| pulls::set(ctx, id).ok())
            && let Some(f) = &set.finished
        {
            let why = if f.merged > 0 {
                Why::Merged
            } else {
                Why::Closed
            };
            let (svc, ctx, at) = (self.clone(), ctx.clone(), key.clone());
            self.spawn(&key, async move {
                let _turn = svc.turn(&at).await;
                svc.ended(&ctx, &at, why).await;
            });
            return;
        }
        if r.agent.is_some() && matches!(r.stage, Stage::Reviewing | Stage::Failed) {
            self.watch(ctx, r, now).await;
        }
    }

    /// Looks after the agent of `r`, which has yet to present its pull request.
    async fn watch(self: &Arc<Self>, ctx: &Arc<Ctx>, r: Record, now: Millis) {
        let key = r.key();
        let card = self.card(ctx, &r);
        if card.as_ref().is_none_or(store::undecided) && !self.is_gone(&key, now) {
            return;
        }
        if r.stage == Stage::Failed {
            // The user brought it back to it.
            let at_work = |a: &Agent| {
                a.parked.is_none() && matches!(a.state, HerdrState::Working | HerdrState::Blocked)
            };
            if card.is_some_and(|a| at_work(&a)) {
                self.with(|d| {
                    let r = d.find_mut(&key.repo, key.number)?;
                    if r.stage == Stage::Failed {
                        r.stage = Stage::Reviewing;
                        r.error = None;
                    }
                    Some(())
                });
            }
            return;
        }
        let rest = self.every().clamp(REST_MIN_MS, REST_MS);
        let text = match store::watch(&r, card.as_ref(), rest, now) {
            Watch::Fine => return,
            Watch::Unsaid => r.task.clone().unwrap_or_default(),
            Watch::Rests => message::finish(&r.repo, r.number),
            Watch::Over(how) => {
                self.gave_up(ctx, &r, how).await;
                return;
            }
        };
        let Some(a) = card else { return };
        let (svc, ctx) = (self.clone(), ctx.clone());
        self.spawn(&key, async move {
            let p = PromptParams {
                agent_id: a.id,
                text,
                images: Vec::new(),
                delivery: Delivery::FollowUp,
                send_id: None,
            };
            let told = crate::ops::agent::prompt_live(&ctx, p, &own_client()).await;
            match &told {
                Ok(()) => info!(repo = %r.repo, number = r.number, agent = %a.name, "review requests: told its agent to go on"),
                Err(e) => warn!(repo = %r.repo, number = r.number, agent = %a.name, "review requests: couldn't tell its agent to go on: {}", e.message),
            }
            svc.with(|d| {
                let r = d.find_mut(&r.repo, r.number)?;
                r.told_at = Some(now_ms());
                match told {
                    Ok(()) => r.reminded = true,
                    Err(_) => r.tries += 1,
                }
                Some(())
            });
        });
    }

    /// Its agent will not present it by itself any more (it `stopped` or `ended`): the user hears
    /// so. Looking at what is new only, the set it presented before is their turn again.
    async fn gave_up(&self, ctx: &Ctx, r: &Record, how: &str) {
        let name = r.agent.as_ref().map_or("Its agent", |a| &a.name);
        let set = r.set.as_deref().filter(|id| pulls::set(ctx, id).is_ok());
        let error = format!("{name} {how} without presenting it");
        let by = format!("{} by {}", r.n(), message::one_line(&r.author));
        let body = format!("{} · {error}", message::one_line(&r.title));
        info!(repo = %r.repo, number = r.number, "review requests: {error}");
        let gave_up = self.with(|d| {
            let now = d.find_mut(&r.repo, r.number)?;
            // Not if it presented it, or was told something, just now.
            if (now.stage, now.told_at) != (Stage::Reviewing, r.told_at) {
                return None;
            }
            if set.is_some() {
                now.stage = Stage::Presented;
            } else {
                now.stage = Stage::Failed;
                now.set = None;
                now.error = Some(error);
            }
            Some(())
        });
        if gave_up.is_none() {
            return;
        }
        let Some(id) = set else {
            self.notify(ctx, &r.key(), format!("No review of {by}"), body);
            return;
        };
        let note = new_id("n");
        let set = pulls::change_request(ctx, id, |s| {
            if s.status == PullSetStatus::Sent {
                s.status = PullSetStatus::Review;
                s.updated_at = now_ms();
                s.notification_id = Some(note.clone());
            }
        });
        if set
            .await
            .is_some_and(|s| s.notification_id.as_ref() == Some(&note))
        {
            let title = format!("{by} waits for your review");
            ctx.state
                .broadcast_notification(notification(note, title, body));
        }
    }

    // ───────────────────────────── closing ─────────────────────────────

    /// The request is over: its agent is marked done and its worktree goes ([`closing`]), a step at a
    /// time.
    async fn close(&self, ctx: &Ctx, key: &Key, why: Why) {
        let now = now_ms();
        let found = self.with(|d| {
            let r = d.find_mut(&key.repo, key.number)?;
            r.stage = if why == Why::Skipped {
                Stage::Skipped
            } else {
                Stage::Over
            };
            r.wait = None;
            r.error = None;
            r.task = None;
            r.retry_at = None;
            if r.agent.is_some() || r.tree.is_some() {
                r.closing.get_or_insert_with(|| Closing::new(why, now));
            }
            let found = (r.set.clone(), r.closing.is_some());
            if r.ended && r.closing.is_none() {
                d.remove(key);
            }
            Some(found)
        });
        let Some((set, closing)) = found else { return };
        if let Some(id) = &set {
            let begun = ReviewClosing {
                done: !closing,
                kept: None,
                path: None,
            };
            show_closing(ctx, id, begun).await;
        }
        self.show(ctx).await;
        self.stir.notify_one();
    }

    /// The next step of a closing.
    async fn wind_up(&self, ctx: &Ctx, r: Record) {
        let (Some(c), key) = (&r.closing, r.key()) else {
            return;
        };
        let now = now_ms();
        let name = r.agent.as_ref().map_or("its agent", |a| &a.name);
        let card = self.card(ctx, &r);
        // herdr's panes may only just have come back, under new ids.
        let lost = r.agent.is_some() && card.is_none() && c.marked_at.is_none();
        if lost && !self.is_gone(&key, now) {
            return;
        }
        let step = closing::agent_step(card.as_ref(), name, c, now);
        let change = |f: &dyn Fn(&mut Closing)| {
            self.with(|d| {
                let r = d.find_mut(&key.repo, key.number)?;
                r.closing.as_mut().map(f)
            });
        };
        let id = card.map(|a| a.id).unwrap_or_default();
        match step {
            Step::Wait => {}
            Step::Interrupt => {
                change(&|c| c.stopped_at = Some(now));
                let stop = HostMethod::AgentStop(StopParams {
                    agent_id: id,
                    mode: StopMode::Interrupt,
                });
                self.ask(ctx, &r, stop).await;
            }
            Step::MarkDone => {
                change(&|c| {
                    c.marked_at = Some(now_ms());
                    c.marks += 1;
                });
                let done = HostMethod::AgentArchive(ArchiveParams {
                    agent_id: id,
                    archived: true,
                    close: Some(true),
                });
                if !self.ask(ctx, &r, done).await {
                    change(&|c| c.marked_at = None);
                }
            }
            Step::Stays(why) => self.closed(ctx, &r, Some(why)).await,
            Step::Gone => {
                if r.tree.is_some()
                    && let Some(until) = limited_until(split(&key.repo).0)
                {
                    change(&|c| c.next_at = Some(until));
                    return;
                }
                let left = match &r.tree {
                    Some(tree) => match read_now(&key).await {
                        Some(pull) => {
                            let made = self.read(|d| d.made.clone());
                            let begins = || {
                                change(&|c| c.removing = true);
                            };
                            let client = own_client();
                            closing::clear(ctx, tree, &pull, &made, &client, c.removing, begins)
                                .await
                        }
                        None => Left::Later("GitHub can't be asked about its commits".into()),
                    },
                    None => Left::Nothing,
                };
                match left {
                    Left::Nothing => self.closed(ctx, &r, None).await,
                    Left::Kept(why) => self.closed(ctx, &r, Some(why)).await,
                    Left::Later(why) => {
                        let on = self.with(|d| {
                            let r = d.find_mut(&key.repo, key.number)?;
                            Some(r.closing.as_mut()?.look_later(now_ms()))
                        });
                        debug!(repo = %r.repo, number = r.number, "review requests: its worktree is looked at again: {why}");
                        if on == Some(false) {
                            self.closed(ctx, &r, Some(why)).await;
                        }
                    }
                }
            }
        }
    }

    /// Does a step of a closing as the app's buttons do it. `false`: it can't be done now.
    async fn ask(&self, ctx: &Ctx, r: &Record, req: HostMethod) -> bool {
        match crate::ops::agent::handle(ctx, req, &own_client()).await {
            Ok(_) => true,
            Err(e) => {
                warn!(repo = %r.repo, number = r.number, "review requests: closing its agent: {}", e.message);
                false
            }
        }
    }

    /// A closing is over. `kept`: why the worktree stays. The set hears of it first: cut short in
    /// between, the closing is gone through once more, and finds nothing to do.
    async fn closed(&self, ctx: &Ctx, r: &Record, kept: Option<String>) {
        let Some(c) = &r.closing else { return };
        let path = r.tree.as_ref().map(|t| t.path.clone());
        let path = path.filter(|_| kept.is_some());
        if let Some(id) = &r.set {
            let closing = ReviewClosing {
                done: true,
                kept: kept.clone(),
                path,
            };
            show_closing(ctx, id, closing).await;
        }
        self.with(|d| {
            let Some(r) = d.find_mut(&r.repo, r.number) else {
                return;
            };
            r.closing = None;
            if kept.is_none() {
                (r.agent, r.tree) = (None, None);
            }
            if r.ended {
                let key = r.key();
                d.remove(&key);
            }
        });
        if let Some(tree) = &r.tree {
            self.forget_branch(tree).await;
        }
        let because = c.why.words(&r.n());
        info!(repo = %r.repo, number = r.number, ?kept, "review requests: closed, {because}");
        if let Some(a) = &r.agent {
            let detail = match &kept {
                Some(why) => format!("{because}. Its worktree stays: {why}"),
                None => format!("{because}. Its worktree is gone"),
            };
            ctx.state.record_activity_as(
                &a.id,
                &a.name,
                ActivityKind::Stopped,
                format!("The review of {} is over", r.n()),
                Some(detail),
            );
        }
        self.show(ctx).await;
    }

    /// A review's branch that is gone is no longer TeleFlock's: whoever makes one of that name next
    /// keeps it.
    async fn forget_branch(&self, tree: &Tree) {
        let full = format!("refs/heads/{}", tree.branch);
        if rev(Path::new(&tree.root), &full).await.is_none() {
            self.disown(&Made::of(tree));
        }
    }

    fn disown(&self, made: &Made) {
        self.with(|d| d.made.retain(|m| m != made));
    }

    // ───────────────────────────── notifications ─────────────────────────────

    /// Nothing happens by itself for a pull request from outside: the user is told that it waits.
    fn outside(&self, ctx: &Ctx, key: &Key, pull: &Pull) {
        let author = message::one_line(&pull.author);
        let title = format!("#{} by {author} asks for your review", pull.number);
        let body = format!(
            "{} · {}, so no agent looks at it before you say so",
            message::one_line(&pull.title),
            message::outsider(pull, &key.repo)
        );
        self.notify(ctx, key, title, body);
    }

    /// A notification about the request `key`, which no agent has; it opens Pull requests.
    fn notify(&self, ctx: &Ctx, key: &Key, title: String, body: String) {
        let id = new_id("n");
        self.with(|d| {
            d.notices.push(Notice {
                repo: key.repo.clone(),
                number: key.number,
                session: ctx.herdr_session.clone(),
                id: id.clone(),
            });
        });
        ctx.state
            .broadcast_notification(notification(id, title, body));
    }
}

/// The agent that ran as card `from` in omp session `was` starts again as `to`, in a new session
/// (`crate::restart`): the review it was at is `to`'s.
pub(crate) fn hand_over(ctx: &Ctx, from: &str, was: Option<&str>, to: &str) {
    service(&ctx.paths.home).with(|d| {
        for r in d.records.iter_mut() {
            let its = |a: &&mut AgentRef| {
                a.id == from || was.is_some_and(|w| a.session.as_deref() == Some(w))
            };
            if r.session != ctx.herdr_session {
                continue;
            }
            let Some(a) = r.agent.as_mut().filter(its) else {
                continue;
            };
            (a.id, a.session) = (to.to_string(), None);
            if matches!(r.stage, Stage::Reviewing | Stage::Failed) {
                r.told(Some(now_ms()));
            }
        }
    });
}

/// Something about a request waits for the user; it opens Pull requests.
fn notification(id: String, title: String, body: String) -> Notification {
    Notification {
        id,
        at: now_ms(),
        kind: NotifyKind::Info,
        agent_id: String::new(),
        title,
        body,
        request_id: None,
        actions: vec![NotifyAction {
            id: HostPage::Pulls.action_id().into(),
            label: "Open".into(),
            answer: None,
        }],
        waits: Some(true),
    }
}

/// How far the closing of a review is, on the set `id` that shows it, which is nobody's turn any
/// more.
async fn show_closing(ctx: &Ctx, id: &str, closing: ReviewClosing) {
    pulls::change_request(ctx, id, |s| {
        if let Some(q) = &mut s.request {
            q.closing = Some(closing);
        }
        if s.finished.is_none() {
            s.status = PullSetStatus::Dismissed;
        }
    })
    .await;
}

/// The account gh is signed in with where `repo` is.
async fn signed_in(repo: &str) -> Result<Account, ApiError> {
    account(repo).await.ok_or_else(|| {
        ApiError::new(
            "gh_error",
            "gh can't say which GitHub account it is signed in with",
        )
        .with_hint("Sign in from Host setup in the app")
    })
}

/// The request's pull request as GitHub has it now.
async fn read_now(key: &Key) -> Option<Pull> {
    let (host, path) = split(&key.repo);
    if limited_until(host).is_some() {
        return None;
    }
    let api = Gh::new(host, &key.repo);
    let read = github::pull(&api, path, key.number, None).await;
    read.ok().flatten().map(|(p, _)| p)
}

/// Lets the next look go when this one is over, however it ends.
struct Over<'a>(&'a AtomicBool);

impl Drop for Over<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

/// Lets the next thing be done about a request when this one is over, however it ends.
struct Done(Arc<Service>, Key);

impl Drop for Done {
    fn drop(&mut self) {
        self.0.busy.lock().unwrap().remove(&self.1);
    }
}
