//! Pull request review, the host side (architecture §3.40; wire types `tf_proto::pulls`).
//!
//! * An agent presents a set of pull requests with the bridge's `present_pull_requests` (2.10.0): a
//!   `pulls` call of the agent tools (`crate::agent_tools`), prepared here ([`Present`]) and run
//!   here ([`present`]): every pull request is read before anything is recorded, the set is kept
//!   ([`store`]), the user's devices are notified and `HostInfo.pulls` moves.
//! * `pulls.*` serve the app: the set with its pull requests as GitHub has them now ([`github`]: one
//!   cache for the daemon, rate limits honoured), what they mean for each other ([`plan`]), each
//!   one's changes ([`diff`]) and its description's pictures ([`image`]), the user's review, the one
//!   message that tells the agent ([`message`]) and merges the user does itself.
//! * A set goes with its agent's omp session to the card that runs it now ([`follow`]), and is
//!   finished once every pull request is merged or closed ([`note`]): whoever merged them, since
//!   [`watch`] looks for those merged elsewhere.
//! * GitLab merge requests (hosts ≥ 0.10.0) take the same paths through glab ([`gitlab`]). A set is
//!   on GitLab when its repository is (`crate::forge`: the checkout's remote, a merge request's
//!   URL, a GitLab host); everything else is GitHub, as it always was.
//! * A pull request the user was asked to review is presented by the agent that reviewed it for them,
//!   with its review ([`review`]); `crate::reviews` finds those, starts their agents and takes the
//!   user's answer (`PullSet.request`, `pulls.approve`, `pulls.askChanges`).

pub mod diff;
pub mod github;
pub mod gitlab;
pub mod image;
pub mod message;
pub mod plan;
mod review;
pub mod store;
#[cfg(test)]
mod tests;
mod watch;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tf_proto::model::{ActivityKind, HostPage, Notification, NotifyAction, NotifyKind};
use tf_proto::{
    ApiError, CheckBucket, Delivery, Empty, Forge, HostMethod, ImageBlob, MergeMethod,
    PULLS_PER_SET, PromptParams, PullDiff, PullDiffParams, PullEntry, PullImageParams,
    PullInstructions, PullMergeParams, PullMergeResult, PullPlan, PullRequest, PullSend,
    PullSendParams, PullSendResult, PullSet, PullSetList, PullSetStatus, PullSetView, PullsInfo,
};
use tracing::info;

use crate::agent_tools::Caller;
use crate::agent_tools::methods::Reply;
use crate::clients::ClientHandle;
use crate::forge::cli::{gh, gh_failure, glab, glab_down, glab_failure};
use crate::forge::{self, Repo};
use crate::ops::{Ctx, to_value};
use crate::prfeedback;
use crate::util::{clip, new_id, now_ms};
use github::Cache;
use store::{Presented, Store, StoreData};
pub(crate) use watch::look_now_and_then;

/// Pull requests read from GitHub at once.
const PARALLEL: usize = 4;
/// GitHub takes a moment to see a push: so often, and this long apart, a pull request is read again
/// while it lacks commits that its agent made because the user wanted something changed.
const PUSH_READS: u32 = 3;
const PUSH_WAIT: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_millis(1_500)
};
/// A merge can wait for GitHub's checks of the base branch. Public for the app's request timeouts
/// (tf-client `timeout_for`), which must outlast it.
pub const MERGE_TIMEOUT: Duration = Duration::from_secs(180);
/// The agent's summary of a set.
const SET_NOTE_MAX: usize = 8 * 1024;
const TITLE_MAX: usize = 120;

/// How a forge names what a set holds: GitHub's pull requests (`#12`), GitLab's merge requests
/// (`!12`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Words {
    gitlab: bool,
}

impl Words {
    pub(crate) fn of(forge: Option<Forge>) -> Self {
        Self {
            gitlab: forge == Some(Forge::Gitlab),
        }
    }

    pub(crate) fn gitlab(self) -> bool {
        self.gitlab
    }

    /// `pull request` | `merge request`.
    pub(crate) fn noun(self) -> &'static str {
        if self.gitlab {
            "merge request"
        } else {
            "pull request"
        }
    }

    /// `#12` | `!12`.
    pub(crate) fn n(self, n: u32) -> String {
        format!("{}{n}", if self.gitlab { '!' } else { '#' })
    }

    /// `1 pull request`, `3 merge requests`.
    pub(crate) fn count(self, n: usize) -> String {
        plural(n, self.noun())
    }

    /// `GitHub` | `GitLab`.
    pub(crate) fn site(self) -> &'static str {
        if self.gitlab { "GitLab" } else { "GitHub" }
    }
}

/// A set's repository as every read names it: its forge (`None`: GitHub) and `PullSet.repo`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SetRepo<'a> {
    pub forge: Option<Forge>,
    pub name: &'a str,
}

impl<'a> SetRepo<'a> {
    pub(crate) fn of(set: &'a PullSet) -> Self {
        Self {
            forge: set.forge,
            name: &set.repo,
        }
    }

    /// GitHub unless the set is GitLab's.
    pub(crate) fn kind(self) -> Forge {
        self.forge.unwrap_or(Forge::Github)
    }

    pub(crate) fn words(self) -> Words {
        Words::of(self.forge)
    }

    /// The GitLab project of a GitLab set (`PullSet.repo` is `host/path` there).
    pub(crate) fn gitlab(self) -> Option<Repo> {
        if self.forge != Some(Forge::Gitlab) {
            return None;
        }
        let (host, path) = self.name.split_once('/')?;
        Some(Repo {
            forge: Forge::Gitlab,
            host: host.to_string(),
            path: path.to_string(),
            remote: String::new(),
        })
    }
}

/// A repository as a set names it (`PullSet.repo`): gh's `--repo` form on GitHub (`owner/name`,
/// `host/owner/name`), `host/path` on GitLab.
pub(crate) fn set_name(r: &Repo) -> String {
    match r.forge {
        Forge::Github => r.gh_arg(),
        Forge::Gitlab => format!("{}/{}", r.host, r.path),
    }
}

/// `PullSet.forge` of a repository's forge: GitHub's stays absent.
fn forge_field(f: Forge) -> Option<Forge> {
    (f == Forge::Gitlab).then_some(f)
}

/// One per hostd home: the sets, the cache of what GitHub and GitLab said and their pictures.
pub struct Pulls {
    store: Arc<Store>,
    pub(crate) cache: Cache,
    images: image::Images,
    watch: watch::Watch,
}

static SERVICES: Mutex<Vec<(PathBuf, Arc<Pulls>)>> = Mutex::new(Vec::new());

/// The service of the home `home` (loaded on first use).
pub fn service(home: &Path) -> Arc<Pulls> {
    let mut all = SERVICES.lock().unwrap();
    if let Some((_, s)) = all.iter().find(|(h, _)| h == home) {
        return s.clone();
    }
    let s = Arc::new(Pulls::open(home.join("pulls.json")));
    all.push((home.to_path_buf(), s.clone()));
    s
}

impl Pulls {
    pub fn open(file: PathBuf) -> Self {
        Self {
            store: Arc::new(Store::open(file)),
            cache: Cache::default(),
            images: image::Images::default(),
            watch: watch::Watch::default(),
        }
    }

    fn read<R>(&self, f: impl FnOnce(&StoreData) -> R) -> R {
        self.store.read(f)
    }

    /// A change, on disk when this returns.
    async fn with<R>(&self, f: impl FnOnce(&mut StoreData) -> R) -> R {
        let (out, changed) = self.store.change(f);
        if changed {
            let _ = self.write().await;
        }
        out
    }

    /// Writes what changed, on the blocking pool, awaited or not.
    fn write(&self) -> tokio::task::JoinHandle<()> {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || store.save())
    }
}

/// `HostInfo.pulls` of herdr session `session` (`ops::host::probe_info`).
pub fn info(home: &Path, session: &str) -> PullsInfo {
    info_of(&service(home), home, session)
}

/// The sets of herdr session `session`, newest first (as `pulls.list` answers).
pub fn sets(home: &Path, session: &str) -> Vec<PullSet> {
    service(home).read(|d| d.list(session))
}

/// The session's sets, with the review requests no agent has presented yet and the forge CLIs on
/// the host: gh, and glab when it is installed or a set is on GitLab. Both stores' `rev`s only move
/// forward, and so does their sum.
fn info_of(svc: &Pulls, home: &Path, session: &str) -> PullsInfo {
    let mut info = svc.read(|d| d.info(session, now_ms()));
    let (rev, requests) = crate::reviews::requests(home, session);
    info.rev += rev;
    info.requests = requests;
    info.review_repos = Some(prfeedback::reviewed(home).len() as u32);
    let gitlab = forge::cli_status(Forge::Gitlab);
    let shown = gitlab.installed || info.sets.iter().any(|s| s.forge == Some(Forge::Gitlab));
    info.forges = std::iter::once(forge::cli_status(Forge::Github))
        .chain(shown.then_some(gitlab))
        .collect();
    info
}

/// Every device of the session sees the change (`HostInfo.pulls`).
fn publish(ctx: &Ctx, svc: &Pulls) {
    let info = info_of(svc, &ctx.paths.home, &ctx.herdr_session);
    ctx.state.set_pulls(Some(info));
}

/// [`publish`], for a change of the review requests' (`crate::reviews`).
pub(crate) fn publish_requests(ctx: &Ctx) {
    publish(ctx, &service(&ctx.paths.home));
}

/// The session's set `id`.
pub(crate) fn set(ctx: &Ctx, id: &str) -> Result<PullSet, ApiError> {
    service(&ctx.paths.home).read(|d| d.get(&ctx.herdr_session, id).cloned())
}

/// Changes the set `id` of a review request and shows it ([`StoreData::change_request`]).
pub(crate) async fn change_request(
    ctx: &Ctx,
    id: &str,
    f: impl FnOnce(&mut PullSet),
) -> Option<PullSet> {
    let svc = service(&ctx.paths.home);
    let set = svc
        .with(|d| d.change_request(&ctx.herdr_session, id, f))
        .await?;
    publish(ctx, &svc);
    Some(set)
}

/// What went to a review request's agent about the set `id`: it is the agent's turn, and what
/// announced the set is read on every device (`by`: the one it was answered on).
pub(crate) async fn sent_request(
    ctx: &Ctx,
    id: &str,
    text: String,
    by: &str,
    f: impl FnOnce(&mut PullSet),
) -> Result<PullSet, ApiError> {
    let svc = service(&ctx.paths.home);
    let send = PullSend {
        at: now_ms(),
        device: by.to_string(),
        instructions: NOTHING_TO_MERGE,
        order: Vec::new(),
        text,
    };
    let session = &ctx.herdr_session;
    let set = svc
        .with(|d| {
            let sent = d.sent(session, id, send)?;
            Ok::<_, ApiError>(d.change_request(session, id, f).unwrap_or(sent))
        })
        .await?;
    announced_read(ctx, &set, by);
    publish(ctx, &svc);
    Ok(set)
}

/// A review request's agent merges nothing.
const NOTHING_TO_MERGE: PullInstructions = PullInstructions {
    merge: false,
    wait_ci: false,
    fix_conflicts: false,
    delete_branch: false,
    method: None,
};

/// Pull request `n` of the GitHub repository `repo` as it is now, noted in every set that has it.
pub(crate) async fn reread(ctx: &Ctx, repo: &str, n: u32) {
    let svc = service(&ctx.paths.home);
    let at = SetRepo {
        forge: None,
        name: repo,
    };
    svc.cache.forget(at, n).await;
    if let Ok(f) = svc.cache.pull(&ctx.paths.home, at, n, false).await {
        note(ctx, &svc, at, &[f.pr], at.words().site()).await;
    }
}

/// May the account gh is signed in with push to the GitHub repository `repo`? GitHub's word for its
/// permission (`READ`, `TRIAGE`, `WRITE`, …); `None`: it can't be asked now.
pub(crate) async fn viewer_permission(home: &Path, repo: &str) -> Option<String> {
    let at = SetRepo {
        forge: None,
        name: repo,
    };
    service(home).cache.repo(home, at).await?.viewer_permission
}

/// The session's sets go with their agents' omp sessions to the cards that run them now (herdr gave
/// a restored pane a new terminal, a done agent was resumed) and take the agents' names. Called on
/// every board change (the state store's flusher): ids are compared in memory, and the store is
/// written only when an agent moved.
pub fn follow(ctx: &Ctx) {
    let svc = service(&ctx.paths.home);
    let session = &ctx.herdr_session;
    let moved = ctx
        .state
        .with_agents(|agents| svc.read(|d| d.moved(session, agents)));
    if moved.is_empty() {
        return;
    }
    for m in &moved {
        info!(set = %m.set, agent = %m.agent_id, "pull requests: the set's agent is {} now", m.agent_name);
    }
    svc.store.change(|d| d.follow(session, moved));
    svc.write();
    publish(ctx, &svc);
}

/// What the forge says of pull requests of `repo` now, noted in every set that has them. A set they
/// finish is no longer the user's turn on any device; what announced it is read there too (`by`:
/// the device that merged, else the forge).
async fn note(ctx: &Ctx, svc: &Pulls, repo: SetRepo<'_>, pulls: &[PullRequest], by: &str) {
    let seen = svc.with(|d| d.seen(repo, pulls, now_ms())).await;
    let finished = !seen.finished.is_empty();
    for (session, notification) in seen.finished {
        ctx.notify
            .read_everywhere(&session, notification.into_iter().collect(), by);
    }
    if seen.changed {
        publish(ctx, svc);
    }
    if finished {
        // A review request's agent is through with it.
        crate::reviews::stir(&ctx.paths.home);
    }
}

/// The user dealt with the set: the notification that announced it is read on every device.
pub(crate) fn announced_read(ctx: &Ctx, set: &PullSet, by: &str) {
    ctx.notify.read_everywhere(
        &ctx.herdr_session,
        set.notification_id.clone().into_iter().collect(),
        by,
    );
}

/// Where gh (glab) and git run for a set: its checkout while it is there, else hostd's home (every
/// call names the repository).
fn gh_dir(set: &PullSet, home: &Path) -> PathBuf {
    set.cwd
        .as_deref()
        .map(PathBuf::from)
        .filter(|d| d.is_dir())
        .unwrap_or_else(|| home.to_path_buf())
}

fn plural(n: usize, one: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {one}s")
    }
}

/// `pulls.*`.
pub async fn handle(ctx: &Ctx, req: HostMethod, client: &ClientHandle) -> Result<Value, ApiError> {
    use HostMethod as M;
    let svc = service(&ctx.paths.home);
    match req {
        M::PullsList(_) => to_value(PullSetList {
            sets: svc.read(|d| d.list(&ctx.herdr_session)),
        }),
        M::PullsGet(p) => to_value(get(ctx, &svc, &p.id, p.refresh).await?),
        M::PullsDiff(p) => to_value(diff_of(ctx, &svc, &p).await?),
        M::PullsImage(p) => to_value(image_of(ctx, &svc, &p).await?),
        M::PullsUpdate(p) => {
            let update = |d: &mut StoreData| {
                d.update(
                    &ctx.herdr_session,
                    &p.id,
                    p.order.as_deref(),
                    &p.reviews,
                    p.status,
                    now_ms(),
                )
            };
            let set = svc.with(update).await?;
            publish(ctx, &svc);
            if p.status == Some(PullSetStatus::Dismissed) {
                announced_read(ctx, &set, &client.info().device);
            }
            to_value(set)
        }
        M::PullsSend(p) => to_value(send(ctx, &svc, p, client).await?),
        M::PullsMerge(p) => to_value(merge(ctx, &svc, p, client).await?),
        M::PullsApprove(p) => to_value(crate::reviews::approve(ctx, p, client).await?),
        M::PullsAskChanges(p) => to_value(crate::reviews::ask_changes(ctx, p, client).await?),
        M::PullsReviewStart(p) => {
            crate::reviews::start_request(ctx, &p, client).await?;
            to_value(Empty {})
        }
        M::PullsReviewSkip(p) => {
            crate::reviews::skip_request(ctx, &p, client).await?;
            to_value(Empty {})
        }
        other => Err(ApiError::new(
            "unknown_method",
            format!("{} is not a pull request method", other.name()),
        )),
    }
}

/// Every pull request of `numbers`, read at most [`PARALLEL`] at a time, in order.
async fn read_all(
    svc: &Pulls,
    dir: &Path,
    repo: SetRepo<'_>,
    numbers: &[u32],
    refresh: bool,
) -> Vec<(u32, Result<github::Fetched, ApiError>)> {
    futures::stream::iter(numbers.iter().copied())
        .map(|n| async move { (n, svc.cache.pull(dir, repo, n, refresh).await) })
        .buffered(PARALLEL)
        .collect()
        .await
}

/// [`read_all`], whatever the cache has.
async fn read_anew(
    svc: &Pulls,
    dir: &Path,
    repo: SetRepo<'_>,
    numbers: &[u32],
) -> Vec<(u32, Result<github::Fetched, ApiError>)> {
    for n in numbers {
        svc.cache.forget(repo, *n).await;
    }
    read_all(svc, dir, repo, numbers, false).await
}

/// `pulls.get`.
async fn get(ctx: &Ctx, svc: &Pulls, id: &str, refresh: bool) -> Result<PullSetView, ApiError> {
    let set = svc.read(|d| d.get(&ctx.herdr_session, id).cloned())?;
    let dir = gh_dir(&set, &ctx.paths.home);
    let numbers: Vec<u32> = set.pulls.iter().map(|e| e.number).collect();
    let forge = set.forge;
    let (reads, repo) = tokio::join!(
        read_all(svc, &dir, SetRepo::of(&set), &numbers, refresh),
        svc.cache.repo(&dir, SetRepo::of(&set))
    );
    let words = Words::of(forge);
    let mut pulls = Vec::new();
    let mut errors = Vec::new();
    let mut stale = false;
    let mut fetched_at: Option<i64> = None;
    for (n, r) in reads {
        match r {
            Ok(f) => {
                stale |= f.stale;
                fetched_at = Some(fetched_at.map_or(f.at, |a| a.min(f.at)));
                pulls.push(f.pr);
            }
            Err(e) => errors.push(format!("{}: {}", words.n(n), e.message)),
        }
    }
    note(ctx, svc, SetRepo::of(&set), &pulls, words.site()).await;
    let set = svc.read(|d| d.get(&ctx.herdr_session, id).cloned())?;
    let plan = plan::plan(&set.pulls, &pulls);
    Ok(PullSetView {
        set,
        pulls,
        repo,
        plan,
        errors,
        fetched_at,
        stale,
        rate_limited_until: svc.cache.blocked(forge),
    })
}

/// `pulls.diff`.
async fn diff_of(ctx: &Ctx, svc: &Pulls, p: &PullDiffParams) -> Result<PullDiff, ApiError> {
    let set = svc.read(|d| d.get(&ctx.herdr_session, &p.id).cloned())?;
    let repo = SetRepo::of(&set);
    if !set.pulls.iter().any(|e| e.number == p.number) {
        return Err(ApiError::new(
            "invalid_params",
            format!("{} is not in this set", repo.words().n(p.number)),
        ));
    }
    let dir = gh_dir(&set, &ctx.paths.home);
    let pr = svc.cache.pull(&dir, repo, p.number, false).await?.pr;
    let checkout = set.cwd.as_deref().map(Path::new).filter(|d| d.is_dir());
    diff::pull_diff(checkout, &ctx.paths.home, repo, &pr).await
}

/// `pulls.image`: a picture the pull request's description names.
async fn image_of(ctx: &Ctx, svc: &Pulls, p: &PullImageParams) -> Result<ImageBlob, ApiError> {
    let set = svc.read(|d| d.get(&ctx.herdr_session, &p.id).cloned())?;
    let repo = SetRepo::of(&set);
    if !set.pulls.iter().any(|e| e.number == p.number) {
        return Err(ApiError::new(
            "invalid_params",
            format!("{} is not in this set", repo.words().n(p.number)),
        ));
    }
    let dir = gh_dir(&set, &ctx.paths.home);
    let pr = svc.cache.pull(&dir, repo, p.number, false).await?.pr;
    svc.images.get(&dir, &set.id, repo, &pr, &p.src).await
}

/// `pulls.send`: the message to the presenting agent. It reaches the turn that runs, as what the
/// user types into the session does (omp's steer: an agent sitting in a `wait` reads it at once);
/// an idle agent starts a turn with it, a parked one is resumed with it.
async fn send(
    ctx: &Ctx,
    svc: &Pulls,
    p: PullSendParams,
    client: &ClientHandle,
) -> Result<PullSendResult, ApiError> {
    follow(ctx);
    let set = svc.read(|d| d.get(&ctx.herdr_session, &p.id).cloned())?;
    let words = Words::of(set.forge);
    if let Some(r) = &set.request {
        // An app from before 0.10.4 would tell the agent to merge someone else's work.
        return Err(invalid(format!(
            "@{} asked you to review this {}: nothing about it goes to {} this way",
            r.author,
            words.noun(),
            set.agent_name
        ))
        .with_hint(
            "Update TeleFlock on this device to approve it or have it changed from here, or answer on GitHub",
        ));
    }
    let dir = gh_dir(&set, &ctx.paths.home);
    let numbers: Vec<u32> = set.pulls.iter().map(|e| e.number).collect();
    let (reads, repo) = tokio::join!(
        read_all(svc, &dir, SetRepo::of(&set), &numbers, false),
        svc.cache.repo(&dir, SetRepo::of(&set))
    );
    let pulls: HashMap<u32, PullRequest> = reads
        .into_iter()
        .filter_map(|(n, r)| r.ok().map(|f| (n, f.pr)))
        .collect();
    let live: Vec<PullRequest> = pulls.values().cloned().collect();
    note(ctx, svc, SetRepo::of(&set), &live, words.site()).await;
    let set = svc.read(|d| d.get(&ctx.herdr_session, &p.id).cloned())?;
    let plan = plan::plan(&set.pulls, &live);
    let (text, order) = message::compose(
        &set,
        &pulls,
        &plan.edges,
        repo.and_then(|r| r.default_method),
        &p.instructions,
        p.message.as_deref(),
    );
    if p.dry_run {
        return Ok(PullSendResult { text, set: None });
    }
    if set.finished.is_some() {
        return Err(ApiError::new(
            "invalid_params",
            format!(
                "every {} of this set is merged or closed already",
                words.noun()
            ),
        ));
    }
    if ctx.state.agent(&set.agent_id).is_none() {
        return Err(ApiError::new(
            "not_found",
            format!("{} is no longer on this host's board", set.agent_name),
        )
        .with_hint("Copy the message and give it to another agent"));
    }
    crate::ops::agent::prompt(
        ctx,
        PromptParams {
            agent_id: set.agent_id.clone(),
            text: text.clone(),
            images: Vec::new(),
            delivery: Delivery::Auto,
            send_id: None,
        },
        client,
    )
    .await?;
    let send = PullSend {
        at: now_ms(),
        device: client.info().device.clone(),
        instructions: p.instructions,
        order: order.clone(),
        text: text.clone(),
    };
    let set = svc
        .with(|d| d.sent(&ctx.herdr_session, &p.id, send))
        .await?;
    announced_read(ctx, &set, &client.info().device);
    let (approved, changes) = store::verdicts(&set);
    let listed = || {
        order
            .iter()
            .map(|n| words.n(*n))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let what = match (order.is_empty(), changes) {
        (false, 0) => format!("merge {}", listed()),
        (false, c) => format!("merge {}; changes on {}", listed(), words.count(c)),
        (true, 0) => format!("{} approved, nothing to merge yet", approved),
        (true, c) => format!("changes on {}", words.count(c)),
    };
    let open = set.pulls.iter().filter(|e| !store::ended(e)).count();
    ctx.state.record_activity(
        &set.agent_id,
        ActivityKind::Answered,
        format!("You reviewed {}", words.count(open)),
        Some(format!("{what} · {}", set.title)),
    );
    info!(set = %set.id, agent = %set.agent_id, device = %client.info().device, "pull requests: sent the review to the agent");
    publish(ctx, svc);
    Ok(PullSendResult {
        text,
        set: Some(set),
    })
}

pub(crate) fn is_sha(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The hint for a refused merge, by gh's words.
fn merge_hint(message: &str) -> Option<&'static str> {
    let l = message.to_lowercase();
    if l.contains("head branch was modified") || l.contains("head commit") && l.contains("match") {
        Some("The branch moved since you reviewed it: look at the new commits, then merge again")
    } else if l.contains("auto merge is not allowed")
        || l.contains("auto-merge is not allowed")
        || l.contains("enablepullrequestautomerge")
    {
        Some(
            "This repository does not allow auto-merge (GitHub → Settings → General → Allow auto-merge): merge once the checks pass, or ask the agent",
        )
    } else if l.contains("clean status") {
        Some("It can merge now: choose Merge instead")
    } else if l.contains("not mergeable")
        || l.contains("base branch policy")
        || l.contains("required status check")
        || l.contains("review is required")
    {
        Some(
            "GitHub's branch protection blocks it for now: wait for the checks and reviews (Merge when checks pass), or tell the agent",
        )
    } else if l.contains("merge conflict") || l.contains("conflict") {
        Some("It conflicts with its base: tell the agent to rebase it and resolve the conflicts")
    } else {
        None
    }
}

/// `gh pr merge` as GitHub's merge box: `--repo` merges on GitHub and leaves every local checkout
/// alone (it deletes no local branch); hostd's home is no repository at all.
async fn merge_github(home: &Path, set: &PullSet, p: &PullMergeParams) -> Result<(), ApiError> {
    let num = p.number.to_string();
    let mut args: Vec<&str> = vec!["pr", "merge", &num, "--repo", &set.repo];
    if p.disable_auto {
        args.push("--disable-auto");
    } else {
        args.push(match p.method {
            MergeMethod::Merge => "--merge",
            MergeMethod::Squash => "--squash",
            MergeMethod::Rebase => "--rebase",
        });
        if p.auto {
            args.push("--auto");
        }
        if p.delete_branch {
            args.push("--delete-branch");
        }
        if let Some(head) = p.head.as_deref() {
            args.extend(["--match-head-commit", head]);
        }
    }
    let out = gh(home, &args, MERGE_TIMEOUT).await?;
    if !out.ok() {
        let mut err = gh_failure(&out);
        if let Some(h) = merge_hint(&err.message) {
            err.hint = Some(h.into());
        }
        return Err(err);
    }
    Ok(())
}

/// `glab mr merge` (or turning "merge when the pipeline succeeds" off) with `-R`: GitLab merges,
/// every local checkout stays as it is.
async fn merge_gitlab(
    svc: &Pulls,
    home: &Path,
    dir: &Path,
    set: &PullSet,
    project: &Repo,
    p: &PullMergeParams,
) -> Result<(), ApiError> {
    if p.disable_auto {
        return gitlab::cancel_auto(home, project, p.number).await;
    }
    let flag = forge::gitlab::auto_merge_flag(home).await;
    let args = gitlab::merge_args(p.number, project, p, flag)?;
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = glab(home, &argv, MERGE_TIMEOUT).await?;
    if out.ok() {
        return Ok(());
    }
    let mut err = glab_failure(&out, &project.host);
    if glab_down(&err).is_none() {
        let behind = svc
            .cache
            .pull(dir, SetRepo::of(set), p.number, false)
            .await
            .is_ok_and(|f| f.pr.merge_state.as_deref() == Some("BEHIND"));
        if let Some(h) = gitlab::merge_hint(&err.message, behind) {
            err.hint = Some(h.into());
        }
    }
    Err(err)
}

/// `pulls.merge`: the user merges (or turns auto-merge on or off) itself, as GitHub's merge box
/// (GitLab's merge widget) would: branch protection decides, never `--admin`. The set's last one
/// merged finishes the set.
async fn merge(
    ctx: &Ctx,
    svc: &Pulls,
    p: PullMergeParams,
    client: &ClientHandle,
) -> Result<PullMergeResult, ApiError> {
    let set = svc.read(|d| d.get(&ctx.herdr_session, &p.id).cloned())?;
    let repo = SetRepo::of(&set);
    let words = repo.words();
    if !set.pulls.iter().any(|e| e.number == p.number) {
        return Err(ApiError::new(
            "invalid_params",
            format!("{} is not in this set", words.n(p.number)),
        ));
    }
    if !p.disable_auto
        && let Some(head) = p.head.as_deref()
        && !is_sha(head)
    {
        return Err(ApiError::new(
            "invalid_params",
            format!("`{head}` is not a commit id"),
        ));
    }
    let dir = gh_dir(&set, &ctx.paths.home);
    match repo.gitlab() {
        Some(project) => merge_gitlab(svc, &ctx.paths.home, &dir, &set, &project, &p).await?,
        None => merge_github(&ctx.paths.home, &set, &p).await?,
    }
    for e in &set.pulls {
        svc.cache.forget(repo, e.number).await;
    }
    let now = svc
        .cache
        .pull(&dir, repo, p.number, false)
        .await
        .ok()
        .map(|f| f.pr);
    if let Some(pr) = &now {
        note(
            ctx,
            svc,
            repo,
            std::slice::from_ref(pr),
            &client.info().device,
        )
        .await;
    }
    let merged = now.as_ref().is_some_and(|pr| pr.state == "MERGED");
    let auto = now.as_ref().is_some_and(|pr| pr.auto_merge.is_some());
    let n = words.n(p.number);
    let message = if p.disable_auto {
        format!("Auto-merge is off for {n}")
    } else if merged {
        format!("Merged {n}")
    } else if (auto || p.auto) && words.gitlab() {
        format!("{n} merges once its pipeline succeeds")
    } else if auto || p.auto {
        format!("{n} merges once GitHub's requirements are met")
    } else {
        format!("{} took the merge of {n}", words.site())
    };
    let title = now
        .as_ref()
        .map(|pr| pr.title.clone())
        .or_else(|| {
            set.pulls
                .iter()
                .find(|e| e.number == p.number)
                .and_then(|e| e.title.clone())
        })
        .unwrap_or_default();
    if ctx.state.agent(&set.agent_id).is_some() {
        ctx.state.record_activity(
            &set.agent_id,
            ActivityKind::Committed,
            format!("You: {message}"),
            Some(format!("{} · {}", clip(&title, 100), set.repo)),
        );
    }
    info!(set = %set.id, number = p.number, merged, auto, "pull requests: {message}");
    svc.with(|d| d.rev += 1).await;
    publish(ctx, svc);
    Ok(PullMergeResult {
        merged,
        auto: auto && !p.disable_auto,
        message,
    })
}

// ───────────────────────────── the agent tool ─────────────────────────────

/// A pull request as the agent may name it: `12`, `"#12"`, `"!12"` (a GitLab merge request), or
/// its URL.
#[derive(Deserialize)]
#[serde(untagged)]
enum PullArg {
    Number(u64),
    Text(String),
}

#[derive(Deserialize)]
struct DependsArg {
    pull: PullArg,
    #[serde(default)]
    after: Vec<PullArg>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct PresentArgs {
    repo: Option<String>,
    pulls: Vec<PullArg>,
    order: Vec<PullArg>,
    #[serde(alias = "dependsOn")]
    depends_on: Vec<DependsArg>,
    title: Option<String>,
    note: Option<String>,
    set: Option<String>,
    /// The agent's own reviews of them (bridge 2.14.0).
    reviews: Vec<review::ReviewArg>,
    /// The tool call's id, added by the bridge (its transcript row).
    #[serde(rename = "callId")]
    call_id: Option<String>,
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new("invalid_params", msg)
}

/// What a pull request's name says about its repository.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Named {
    /// `12` or `#12`: one of the set's repository, whichever forge it is on.
    Number,
    /// `!12`: a merge request of the set's repository, which is on GitLab then.
    Gitlab,
    /// Its web address names its repository.
    Url(Repo),
}

/// A pull request's number, and what its name says about its repository.
fn pull_number(a: &PullArg) -> Result<(u32, Named), ApiError> {
    let positive = |n: u64| u32::try_from(n).ok().filter(|n| *n > 0);
    match a {
        PullArg::Number(n) => positive(*n)
            .map(|n| (n, Named::Number))
            .ok_or_else(|| invalid(format!("{n} is not a pull request number"))),
        PullArg::Text(s) => {
            let t = s.trim();
            if t.starts_with("https://") || t.starts_with("http://") {
                return forge::remote::change_url(t)
                    .and_then(|(forge, host, path, n)| {
                        let repo = Repo {
                            forge,
                            host,
                            path,
                            remote: String::new(),
                        };
                        Some((positive(n)?, Named::Url(repo)))
                    })
                    .ok_or_else(|| {
                        invalid(format!("`{t}` is not a pull request or merge request URL"))
                    });
            }
            let (digits, named) = match t.strip_prefix('!') {
                Some(iid) => (iid, Named::Gitlab),
                None => (t.trim_start_matches('#'), Named::Number),
            };
            digits
                .parse::<u64>()
                .ok()
                .and_then(positive)
                .map(|n| (n, named))
                .ok_or_else(|| invalid(format!("`{t}` is not a pull request number")))
        }
    }
}

/// `owner/name` or `host/owner/name`.
pub(crate) fn repo_name(s: &str) -> Option<String> {
    let t = s.trim().trim_end_matches(".git").trim_matches('/');
    let ok = |p: &str| {
        !p.is_empty()
            && p != "."
            && p != ".."
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    };
    let parts: Vec<&str> = t.split('/').collect();
    (matches!(parts.len(), 2 | 3)
        && parts.iter().all(|p| ok(p))
        && (parts.len() == 2 || parts[0].contains('.')))
    .then(|| t.to_string())
}

/// `host/group/…/name` on a host GitLab is on (`gitlab.example.com/team/app`): a GitLab project
/// by name.
fn gitlab_name(s: &str) -> Option<Repo> {
    let t = s.trim().trim_end_matches(".git").trim_matches('/');
    let (host, path) = t.split_once('/')?;
    let ok = |p: &str| {
        !p.is_empty()
            && p != "."
            && p != ".."
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    };
    let host = host.to_ascii_lowercase();
    (host.contains('.')
        && path.split('/').count() >= 2
        && path.split('/').all(ok)
        && forge::hosts::classify(&host) == Some(Forge::Gitlab))
    .then(|| Repo {
        forge: Forge::Gitlab,
        host,
        path: path.to_string(),
        remote: String::new(),
    })
}

/// The same repository (forge, host and path; case does not matter).
fn same_repo(a: &Repo, b: &Repo) -> bool {
    a.forge == b.forge
        && a.host.eq_ignore_ascii_case(&b.host)
        && a.path.eq_ignore_ascii_case(&b.path)
}

/// `name` names `r`: its path on the hosted forge, or `host/path`.
fn names(r: &Repo, name: &str) -> bool {
    let name = name.trim().trim_end_matches(".git").trim_matches('/');
    name.eq_ignore_ascii_case(&r.path)
        || name.eq_ignore_ascii_case(&format!("{}/{}", r.host, r.path))
}

/// A prepared `present_pull_requests` call: checked, its repository found and every pull request
/// read, before the policy decides.
pub struct Present {
    presented: Presented,
    pulls: Vec<PullRequest>,
    /// The caller reviews it for the user, who was asked to.
    asked: Option<crate::reviews::Asked>,
}

impl Present {
    pub fn count(&self) -> usize {
        self.presented.pulls.len()
    }

    /// `3 pull requests of o/r`.
    pub fn words(&self) -> String {
        format!(
            "{} of {}",
            Words::of(self.presented.forge).count(self.count()),
            self.presented.repo
        )
    }

    pub async fn prepare(c: &Caller, p: &Value) -> Result<Present, ApiError> {
        let a: PresentArgs =
            serde_json::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
        if a.pulls.is_empty() {
            return Err(invalid(
                "give `pulls`: the numbers of the pull requests to present",
            ));
        }
        let mut numbers: Vec<u32> = Vec::new();
        let mut url_repo: Option<Repo> = None;
        let mut bang = false;
        for arg in &a.pulls {
            let (n, named) = pull_number(arg)?;
            match named {
                Named::Url(r) => {
                    if url_repo.as_ref().is_some_and(|u| !same_repo(u, &r)) {
                        return Err(invalid(
                            "one set holds pull requests of one repository: present the others as another set",
                        ));
                    }
                    url_repo = Some(r);
                }
                Named::Gitlab => bang = true,
                Named::Number => {}
            }
            if !numbers.contains(&n) {
                numbers.push(n);
            }
        }
        // Until the repository is found, the agent's own words: `!12` and merge request URLs.
        let words = Words::of(
            (bang || url_repo.as_ref().is_some_and(|u| u.forge == Forge::Gitlab))
                .then_some(Forge::Gitlab),
        );
        if numbers.len() > PULLS_PER_SET {
            return Err(invalid(format!(
                "a set holds at most {PULLS_PER_SET} {}s",
                words.noun()
            )));
        }
        let title = a
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string);
        if title
            .as_ref()
            .is_some_and(|t| t.chars().count() > TITLE_MAX)
        {
            return Err(invalid(format!(
                "a title is at most {TITLE_MAX} characters"
            )));
        }
        let note = a
            .note
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string);
        if note.as_ref().is_some_and(|n| n.len() > SET_NOTE_MAX) {
            return Err(invalid(format!(
                "a note is at most {} KiB: present a longer write-up as a document and mention it",
                SET_NOTE_MAX / 1024
            )));
        }
        // The order: the agent's first, then the rest as listed.
        let mut order: Vec<u32> = Vec::new();
        for arg in &a.order {
            let (n, _) = pull_number(arg)?;
            if !numbers.contains(&n) {
                return Err(invalid(format!(
                    "`order` names {}, which is not in `pulls`",
                    words.n(n)
                )));
            }
            if !order.contains(&n) {
                order.push(n);
            }
        }
        let rest: Vec<u32> = numbers
            .iter()
            .copied()
            .filter(|n| !order.contains(n))
            .collect();
        order.extend(rest);
        let mut deps: HashMap<u32, Vec<u32>> = HashMap::new();
        for d in &a.depends_on {
            let (n, _) = pull_number(&d.pull)?;
            if !numbers.contains(&n) {
                return Err(invalid(format!(
                    "`depends_on` names {}, which is not in `pulls`",
                    words.n(n)
                )));
            }
            for after in &d.after {
                let (m, _) = pull_number(after)?;
                if m == n || !numbers.contains(&m) {
                    return Err(invalid(format!(
                        "{} can only wait for another {} of `pulls`, not {}",
                        words.n(n),
                        words.noun(),
                        words.n(m)
                    )));
                }
                deps.entry(n).or_default().push(m);
            }
        }
        let own = c.agent.cwd.as_deref().map(Path::new);
        let mut reviews = review::parse(&a.reviews, &numbers, words, own, now_ms())?;
        let mut found = resolve_repo(c, a.repo.as_deref(), url_repo, bang).await?;
        let github = found.forge.is_none().then_some(found.repo.as_str());
        let asked = crate::reviews::asked(c, github, &numbers, a.set.as_deref(), &reviews).await?;
        let svc = service(&c.ctx.paths.home);
        let dir = found
            .cwd
            .clone()
            .unwrap_or_else(|| c.ctx.paths.home.clone());
        let mut pulls = read_presented(&svc, &dir, &mut found, &order).await?;
        if let Some(a) = &asked {
            for _ in 0..PUSH_READS {
                if !a.ahead(&pulls[0].head_oid).await {
                    break;
                }
                tokio::time::sleep(PUSH_WAIT).await;
                pulls = read_presented(&svc, &dir, &mut found, &order).await?;
            }
        }
        for pr in &pulls {
            if let Some(r) = reviews.get_mut(&pr.number) {
                r.head = match &asked {
                    Some(a) => a.head(&pr.head_oid).await,
                    None => Some(pr.head_oid.clone()).filter(|h| !h.is_empty()),
                };
            }
        }
        let (title, set, request) = match &asked {
            Some(a) => (Some(a.title(&pulls[0].title)), a.set(), Some(a.request())),
            None => {
                let set = a.set.map(|s| s.trim().to_string());
                (title, set.filter(|s| !s.is_empty()), None)
            }
        };
        let entries = pulls
            .iter()
            .map(|pr| PullEntry {
                number: pr.number,
                depends_on: deps.get(&pr.number).cloned().unwrap_or_default(),
                title: Some(pr.title.clone()),
                head: Some(pr.head_oid.clone()).filter(|h| !h.is_empty()),
                verdict: None,
                note: None,
                reviewed_head: None,
                reviewed_at: None,
                state: Some(pr.state.clone()),
                review: reviews.remove(&pr.number),
            })
            .collect();
        let presented = Presented {
            agent_id: c.agent.id.clone(),
            agent_name: c.agent.name.clone(),
            session_id: Some(c.session.clone()),
            call_id: a.call_id.filter(|s| !s.is_empty() && s.len() <= 200),
            title,
            note,
            repo: found.repo,
            forge: found.forge,
            cwd: found.cwd.map(|d| d.display().to_string()),
            pulls: entries,
            ended_at: pulls
                .iter()
                .filter_map(|p| p.merged_at.or(p.closed_at))
                .max(),
            set,
            request,
        };
        Ok(Present {
            presented,
            pulls,
            asked,
        })
    }
}

/// Where a presented set's pull requests are.
struct Resolved {
    /// `None`: GitHub.
    forge: Option<Forge>,
    /// `PullSet.repo`.
    repo: String,
    /// The local checkout gh (glab) and git use.
    cwd: Option<PathBuf>,
    /// Found from a checkout's remote rather than named.
    detected: bool,
}

impl Resolved {
    fn of(r: &Repo, cwd: Option<PathBuf>, detected: bool) -> Self {
        Self {
            forge: forge_field(r.forge),
            repo: set_name(r),
            cwd,
            detected,
        }
    }

    fn set_repo(&self) -> SetRepo<'_> {
        SetRepo {
            forge: self.forge,
            name: &self.repo,
        }
    }
}

/// Every presented pull request as it is now (the agent may have pushed to it just before), read
/// before anything is recorded. A GitLab checkout's project that lacks the merge requests may be a
/// fork: they are then looked for in the project it was forked from, where its merge requests go (as
/// gh looks in a fork's parent).
async fn read_presented(
    svc: &Pulls,
    dir: &Path,
    found: &mut Resolved,
    order: &[u32],
) -> Result<Vec<PullRequest>, ApiError> {
    let reads = read_anew(svc, dir, found.set_repo(), order).await;
    let missing = reads
        .iter()
        .any(|(_, r)| r.as_ref().is_err_and(|e| e.code == "not_found"));
    if missing
        && found.detected
        && let Some(project) = found.set_repo().gitlab()
        && let Some(parent) = gitlab::parent(dir, &project).await
    {
        let name = set_name(&parent);
        let parent_repo = SetRepo {
            forge: found.forge,
            name: &name,
        };
        let again = read_anew(svc, dir, parent_repo, order).await;
        if again.iter().all(|(_, r)| r.is_ok()) {
            let pulls = again
                .into_iter()
                .filter_map(|(_, r)| r.ok().map(|f| f.pr))
                .collect();
            found.repo = name;
            return Ok(pulls);
        }
    }
    reads.into_iter().map(|(_, r)| r.map(|f| f.pr)).collect()
}

/// `dir` when it is a checkout of `repo`: for GitHub when gh names it so (as it always did), for
/// GitLab when its forge remote is the project.
async fn checkout_of(
    svc: &Pulls,
    repo: &Repo,
    dir: Option<&PathBuf>,
    own: Option<&Repo>,
) -> Option<PathBuf> {
    let dir = dir?;
    match repo.forge {
        Forge::Gitlab => own.filter(|o| same_repo(o, repo)).map(|_| dir.clone()),
        // A checkout on GitLab names no GitHub repository: no need to ask gh.
        Forge::Github if own.is_some_and(|o| o.forge == Forge::Gitlab) => None,
        Forge::Github => {
            let name = set_name(repo);
            svc.cache
                .name_of(dir)
                .await
                .ok()
                .flatten()
                .filter(|n| n.eq_ignore_ascii_case(&name))
                .map(|_| dir.clone())
        }
    }
}

/// The GitHub repository gh names for a checkout (as it always did).
async fn github_of(svc: &Pulls, root: &Path, missing: String) -> Result<Repo, ApiError> {
    let name = svc
        .cache
        .name_of(root)
        .await?
        .ok_or_else(|| invalid(missing))?;
    Ok(github_repo(&name))
}

/// A GitHub repository as gh's `--repo` names it (`owner/name`, `host/owner/name`).
fn github_repo(name: &str) -> Repo {
    let (host, path) = match name.split('/').collect::<Vec<_>>().as_slice() {
        [host, owner, repo] => (host.to_string(), format!("{owner}/{repo}")),
        _ => ("github.com".to_string(), name.to_string()),
    };
    Repo {
        forge: Forge::Github,
        host,
        path,
        remote: String::new(),
    }
}

/// The set's repository, its forge, and the local checkout of it gh (glab) and git use: given as a
/// folder, a URL, `owner/name` or `host/owner/name`, else by the pull requests' URLs, else the
/// caller's own repository. It is on GitLab when the folder's (the caller's checkout's) remote is,
/// when a URL or the host is GitLab's, or when a name is the caller's GitLab checkout's; anything
/// else is GitHub, found as it always was (gh names a folder's repository). `bang`: the agent named
/// a merge request `!n`, so the repository must be on GitLab.
async fn resolve_repo(
    c: &Caller,
    given: Option<&str>,
    url_repo: Option<Repo>,
    bang: bool,
) -> Result<Resolved, ApiError> {
    let svc = service(&c.ctx.paths.home);
    let own = match c.agent.cwd.as_deref() {
        Some(cwd) => crate::ops::git::repo_top(Path::new(cwd))
            .await
            .ok()
            .flatten()
            .map(|t| t.root),
        None => None,
    };
    let own_repo = match &own {
        Some(root) => forge::detect(root).await.ok().flatten(),
        None => None,
    };
    let found = match given.map(str::trim).filter(|g| !g.is_empty()) {
        Some(g)
            if g.starts_with('/')
                || g.starts_with('~')
                || g.starts_with('.')
                || g.contains('\\') =>
        {
            let path = crate::paths::expand_tilde(g);
            if !path.is_absolute() || !path.is_dir() {
                return Err(ApiError::new(
                    "not_found",
                    format!("{} is not a folder on this host", path.display()),
                ));
            }
            let root = crate::ops::git::repo_top(&path)
                .await?
                .map(|t| t.root)
                .ok_or_else(|| {
                    ApiError::new(
                        "not_git_repo",
                        format!("{} is not inside a git repository", path.display()),
                    )
                })?;
            match forge::detect(&root).await.ok().flatten() {
                Some(r) if r.forge == Forge::Gitlab => Resolved::of(&r, Some(root), true),
                _ => {
                    let missing = format!(
                        "{} has no GitHub or GitLab remote: give `repo` as owner/name or the repository's URL",
                        root.display()
                    );
                    let r = github_of(&svc, &root, missing).await?;
                    Resolved::of(&r, Some(root), false)
                }
            }
        }
        Some(g) if g.contains("://") || g.starts_with("git@") => {
            // A pull request's (merge request's) address names its repository too.
            let change = forge::remote::change_url(g).map(|(forge, host, path, _)| Repo {
                forge,
                host,
                path,
                remote: String::new(),
            });
            let r = change.or_else(|| forge::repo_of_url(g)).ok_or_else(|| {
                invalid(format!(
                    "`{g}` is not a GitHub or GitLab repository gh or glab know: give owner/name, or a folder on this host"
                ))
            })?;
            let dir = checkout_of(&svc, &r, own.as_ref(), own_repo.as_ref()).await;
            Resolved::of(&r, dir, false)
        }
        Some(g) => {
            // The caller's GitLab checkout or a merge request's URL naming it, a GitLab host, else
            // GitHub as always.
            let gitlab = own_repo
                .as_ref()
                .filter(|o| o.forge == Forge::Gitlab && names(o, g))
                .or_else(|| {
                    url_repo
                        .as_ref()
                        .filter(|u| u.forge == Forge::Gitlab && names(u, g))
                })
                .cloned()
                .or_else(|| gitlab_name(g));
            match (gitlab, repo_name(g)) {
                (Some(r), _) => {
                    let dir = checkout_of(&svc, &r, own.as_ref(), own_repo.as_ref()).await;
                    Resolved::of(&r, dir, false)
                }
                (None, Some(name)) => {
                    let r = github_repo(&name);
                    let dir = checkout_of(&svc, &r, own.as_ref(), own_repo.as_ref()).await;
                    Resolved {
                        forge: None,
                        repo: name,
                        cwd: dir,
                        detected: false,
                    }
                }
                (None, None) => {
                    return Err(invalid(format!(
                        "`{g}` is no repository: give owner/name, the repository's URL, or a folder on this host"
                    )));
                }
            }
        }
        None => match &url_repo {
            Some(r) => {
                let dir = checkout_of(&svc, r, own.as_ref(), own_repo.as_ref()).await;
                Resolved::of(r, dir, false)
            }
            None => {
                let root =
                    own.ok_or_else(|| invalid("give `repo`: your folder is not a git repository"))?;
                match own_repo {
                    Some(r) if r.forge == Forge::Gitlab => Resolved::of(&r, Some(root), true),
                    _ => {
                        let missing = format!(
                            "give `repo`: {} has no GitHub or GitLab remote",
                            root.display()
                        );
                        let r = github_of(&svc, &root, missing).await?;
                        Resolved::of(&r, Some(root), false)
                    }
                }
            }
        },
    };
    let words = Words::of(found.forge);
    if let Some(u) = &url_repo {
        let here = SetRepo {
            forge: found.forge,
            name: &found.repo,
        };
        let theirs = SetRepo {
            forge: forge_field(u.forge),
            name: &set_name(u),
        };
        if here.forge != theirs.forge || !here.name.eq_ignore_ascii_case(theirs.name) {
            return Err(invalid(format!(
                "the {}s' URLs name another repository than {}",
                words.noun(),
                found.repo
            )));
        }
    }
    if bang && found.forge != Some(Forge::Gitlab) {
        return Err(invalid(format!(
            "`!n` names GitLab merge requests, but {} is on GitHub: give `repo` as the GitLab project (its URL, or a folder whose remote is on GitLab)",
            found.repo
        )));
    }
    Ok(found)
}

/// One pull request in words for the model: `open; checks 9 passed; mergeable`.
fn pull_words(pr: &PullRequest, plan: &PullPlan, words: Words) -> String {
    let mut parts = vec![match pr.state.as_str() {
        "MERGED" => "merged".to_string(),
        "CLOSED" => "closed".to_string(),
        _ if pr.draft => "draft".to_string(),
        _ => "open".to_string(),
    }];
    for e in plan.edges.iter().filter(|e| e.after == pr.number) {
        parts.push(match e.kind {
            tf_proto::PullEdgeKind::Stack => format!("stacked on {}", words.n(e.before)),
            tf_proto::PullEdgeKind::Agent => format!("after {}", words.n(e.before)),
        });
    }
    if pr.state == "OPEN" {
        let failed: Vec<&str> = pr
            .checks
            .iter()
            .filter(|c| matches!(c.bucket, CheckBucket::Fail | CheckBucket::Cancel))
            .map(|c| c.name.as_str())
            .take(3)
            .collect();
        parts.push(match &pr.checks_summary {
            None => "no checks".to_string(),
            Some(s) => {
                let mut w = Vec::new();
                if s.failed > 0 {
                    w.push(format!("{} failed ({})", s.failed, failed.join(", ")));
                }
                if s.pending > 0 {
                    w.push(format!("{} running", s.pending));
                }
                if s.passed > 0 {
                    w.push(format!("{} passed", s.passed));
                }
                format!("checks {}", w.join(", "))
            }
        });
        parts.push(match (pr.mergeable, pr.merge_state.as_deref()) {
            (Some(false), _) | (_, Some("DIRTY")) => format!("conflicts with {}", pr.base_ref),
            (_, Some("BEHIND")) => format!("behind {}", pr.base_ref),
            (_, Some("BLOCKED")) if words.gitlab() => {
                "not mergeable yet (its pipeline, approvals or open threads)".to_string()
            }
            (_, Some("BLOCKED")) => "blocked by branch protection for now".to_string(),
            (Some(true), _) => "mergeable".to_string(),
            _ => "mergeability not known yet".to_string(),
        });
    }
    parts.join("; ")
}

/// Runs a prepared `present_pull_requests` call: records the set (or its next version), notifies the
/// user's devices (unless every pull request is merged or closed already: nothing waits for the
/// user then), and tells the model what the user sees.
pub async fn present(c: &Caller, p: Present, how: String) -> Result<Reply, ApiError> {
    let svc = service(&c.ctx.paths.home);
    let now = now_ms();
    let session = c.ctx.herdr_session.clone();
    let words = Words::of(p.presented.forge);
    // An approval on its way to GitHub is through before the set changes.
    let _turn = match &p.asked {
        Some(a) => Some(a.turn().await?),
        None => None,
    };
    let (set, new) = svc
        .with(|d| d.present(&session, p.presented, || new_id("ps"), now))
        .await?;
    let count = set.pulls.len();
    if let Some(a) = &p.asked {
        a.presented(&c.ctx, &set);
    }
    if set.finished.is_none() {
        let notification = new_id("n");
        let (title, body) = match &p.asked {
            Some(a) => a.ready(&set),
            None => (
                format!("{} wants you to review {}", c.who(), words.count(count)),
                if set.version > 1 {
                    format!("{} · version {}", set.title, set.version)
                } else {
                    set.title.clone()
                },
            ),
        };
        c.ctx.state.broadcast_notification(Notification {
            id: notification.clone(),
            at: now,
            kind: NotifyKind::Info,
            agent_id: c.agent.id.clone(),
            title,
            body,
            request_id: None,
            actions: vec![NotifyAction {
                id: HostPage::Pulls.action_id().into(),
                label: "Review".into(),
                answer: None,
            }],
            waits: Some(true),
        });
        svc.with(|d| d.noted(&session, &set.id, notification)).await;
    }
    publish(&c.ctx, &svc);
    let plan = plan::plan(&set.pulls, &p.pulls);
    let by_number: HashMap<u32, &PullRequest> = p.pulls.iter().map(|pr| (pr.number, pr)).collect();
    let mut lines = vec![format!(
        "Presented {} of {} to the user for review in TeleFlock: set \"{}\" (“{}”){}.",
        words.count(count),
        set.repo,
        set.id,
        set.title,
        if new {
            String::new()
        } else {
            format!(", version {}", set.version)
        }
    )];
    for e in &set.pulls {
        if let Some(pr) = by_number.get(&e.number) {
            lines.push(format!(
                "- {} {}: {}",
                words.n(pr.number),
                pr.title,
                pull_words(pr, &plan, words)
            ));
        }
    }
    for o in plan.overlaps.iter().take(5) {
        let more = if o.more > 0 {
            format!(" and {} more", o.more)
        } else {
            String::new()
        };
        lines.push(format!(
            "Overlap: {} and {} both change {}{more}: whichever merges second may conflict.",
            words.n(o.a),
            words.n(o.b),
            o.files.join(", ")
        ));
    }
    if plan.cycle {
        lines.push("Your dependencies contradict each other: no order keeps them all.".into());
    }
    lines.push(if let Some(a) = &p.asked {
        a.told(&set).await
    } else if set.finished.is_some() {
        format!(
            "They are all merged or closed already, so the set is listed as finished and the user was not asked to review it. To present open {}s as its next version, call present_pull_requests again with set \"{}\".",
            words.noun(),
            set.id
        )
    } else {
        format!(
            "The user reviews them in TeleFlock and sends you their decision as a message: what to merge in which order, and what to change. Don't merge them before that. To show a new version later (after changes), call present_pull_requests again with set \"{}\".",
            set.id
        )
    });
    let mut details = json!({
        "set": set.id,
        "version": set.version,
        "repo": set.repo,
        "title": set.title,
        "pulls": p.pulls.iter().map(|pr| json!({ "number": pr.number, "title": pr.title, "url": pr.url, "state": pr.state, "checks": pr.checks_summary, "mergeable": pr.mergeable })).collect::<Vec<_>>(),
        "plan": plan,
    });
    if let Some(f) = set.forge {
        details["forge"] = json!(f);
    }
    info!(set = %set.id, version = set.version, agent = %c.agent.id, count, "pull requests presented");
    let did = match &p.asked {
        Some(a) => a.did(&set),
        None => format!("Presented {} for review", words.count(count)),
    };
    Ok(Reply {
        text: lines.join("\n"),
        details,
        activity: Some((
            ActivityKind::Asked,
            did,
            format!("{} · {} · {how}", set.title, set.repo),
        )),
        notify: None,
    })
}
