//! PR feedback finds its agent (architecture §3.46; wire types `tf_proto::prfeedback`).
//!
//! Optional, off by default: the host's switch and each repository's (`prFeedback.configSet`).
//! While on, one task per daemon ([`watch`]) follows the open pull requests (GitLab merge requests)
//! the agents opened from their branches and the ones they presented for review (§3.40), for
//! reviews, line comments and conversation comments from others ([`github`] through the
//! automations' GitHub watch client: conditional requests, rate limits honoured; [`gitlab`]
//! through the forge layer). What it finds becomes items of the agent that made the pull request
//! ([`store`]):
//!
//! * a live agent shows them as queued chips: Send hands them over as one message
//!   ([`message::compose`]) into the turn that runs, Edit takes that message into the composer,
//!   Dismiss puts them aside;
//! * a parked or Done agent gets an Inbox item and a notification with Revive & address: Send
//!   resumes it with the feedback;
//! * with auto-send on for the repository, feedback from people with write access and from listed
//!   bots goes to a live agent as a follow-up by itself, up to the repository's rounds per pull
//!   request; past them, or while paused, it waits for the user's Send. What it can't hand over
//!   (the agent waits for an answer, restarts) waits for the user after a few tries, announced
//!   with why. Anything else needs the user's tap and reaches the agent marked untrusted.
//!
//! The issues agents were started from ([`record_origins`]: Dispatch's tasks on issues, an
//! automation's run on an issue event) are followed the same way ([`issues`]): comments written
//! after the agent got the issue, and edits of the comments it has, become its items, batched
//! when they come a few minutes apart.
//!
//! The account gh (glab) is signed in with is the user's, and every agent on the host posts with
//! it too ([`posts`]): what an agent posted itself never comes back to it, another agent's post
//! always needs the user's tap and is never called theirs, and what else that account wrote is
//! trusted but never sent by itself: no agent's rows can say for certain who wrote it.
//!
//! The app sees the waiting items in `HostInfo.prFeedback`. They never put their agent in Needs you:
//! it rests in Review with them. A notification is answered through `agent.answer` with its
//! `prfb:…` request id ([`answer`]).
//!
//! A repository's settings also say whether an agent reviews what the user is asked to review in it
//! (`RepoSettings.reviews`): that is `crate::reviews`' work. The feedback on those pull requests is
//! their authors', so the agent that reviews one never owns it here ([`watch`]).

pub mod github;
pub mod gitlab;
pub mod issues;
pub mod message;
pub mod posts;
pub mod store;
#[cfg(test)]
mod issue_tests;
#[cfg(test)]
mod tests;
mod watch;

#[cfg(all(test, unix))]
pub(crate) use watch::goes_to;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde_json::Value;
use tf_proto::host::ClientInfo;
use tf_proto::model::{ActivityKind, Agent};
use tf_proto::{
    AgentIssue, AnswerParams, ApiError, Delivery, Empty, Forge, HostMethod, PrFeedbackEdited,
    PrFeedbackItemsParams, PrFeedbackRepoRef, PrFeedbackSendParams, PrFeedbackSendResult,
    PromptParams, ReviewRequests,
};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::clients::ClientHandle;
use crate::daemon::Daemon;
use crate::ops::{Ctx, to_value};
use crate::util::now_ms;
use store::{PullKey, Status, StoreData};

/// The store's file under the hostd home.
pub const FILE: &str = "pr-feedback.json";
/// How often the watch looks.
const EVERY: Duration = Duration::from_secs(60);
/// The first look after the daemon starts (its sessions' contexts come up first).
const FIRST: Duration = Duration::from_secs(20);
/// The prefix of PR feedback's request ids (`agent.answer`): `prfb:<notification id>` answers what a
/// notification announced.
const PREFIX: &str = "prfb:";

/// One per hostd home: the settings, the watch's state and the feedback.
pub struct Service {
    file: PathBuf,
    data: Mutex<StoreData>,
    daemon: Mutex<Weak<Daemon>>,
    kick: tokio::sync::Notify,
    /// One delivery at a time, each reading what still waits under it: a piece of feedback reaches
    /// its agent once, whichever device (or auto-send) sends it.
    sending: tokio::sync::Mutex<()>,
    /// How long an issue's comments wait for more before they are announced or auto-sent
    /// ([`store::BATCH_MS`]; a lab home's `TF_HOSTD_PR_FEEDBACK_BATCH`).
    batch: AtomicI64,
    /// Auto-send's failed deliveries in a row per agent (session, agent id): past
    /// [`store::AUTO_TRIES`] what it took waits for the user (`StoreData::auto_failed`).
    auto_tries: Mutex<HashMap<(String, String), u32>>,
    /// A change was noted ([`Service::note`]) and not written down yet.
    dirty: AtomicBool,
    /// A hash of what the file holds: the same contents are never written again.
    saved: AtomicU64,
}

static SERVICES: Mutex<Vec<(PathBuf, Arc<Service>)>> = Mutex::new(Vec::new());
/// The daemon's service (`start`): what notifications ask ([`still_waits`]).
static DAEMON: OnceLock<Arc<Service>> = OnceLock::new();

/// The service of the home `home` (loaded on first use).
pub fn service(home: &Path) -> Arc<Service> {
    let mut all = SERVICES.lock().unwrap();
    if let Some((_, s)) = all.iter().find(|(h, _)| h == home) {
        return s.clone();
    }
    let s = Arc::new(Service::open(home.join(FILE)));
    all.push((home.to_path_buf(), s.clone()));
    s
}

/// Starts the watch of the daemon's home (`daemon::run`).
pub fn start(daemon: &Arc<Daemon>) {
    let svc = service(&daemon.paths.home);
    *svc.daemon.lock().unwrap() = Arc::downgrade(daemon);
    if DAEMON.set(svc.clone()).is_err() {
        warn!("PR feedback: the watch already runs");
        return;
    }
    let every = every(&daemon.paths);
    if !daemon.paths.is_default_home()
        && let Some(secs) = std::env::var("TF_HOSTD_PR_FEEDBACK_BATCH")
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
    {
        svc.batch.store(secs.max(1) * 1000, Ordering::Relaxed);
    }
    tokio::spawn(svc.run(every, daemon.shutdown.child_token()));
}

/// The watch's interval, and the review requests' (`crate::reviews`): a minute; a lab home may
/// shorten it with `TF_HOSTD_PR_FEEDBACK_EVERY` (seconds, at least 2).
pub(crate) fn every(paths: &crate::paths::Paths) -> Duration {
    if paths.is_default_home() {
        return EVERY;
    }
    std::env::var("TF_HOSTD_PR_FEEDBACK_EVERY")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .map_or(EVERY, |s| Duration::from_secs(s.max(2)))
}

/// The repositories whose review requests an agent takes first, with how
/// ([`store::StoreData::reviewed`]).
pub(crate) fn reviewed(home: &Path) -> Vec<(String, ReviewRequests)> {
    service(home).read(|d| {
        d.reviewed()
            .map(|(repo, how)| (repo.to_string(), how.clone()))
            .collect()
    })
}

/// An agent started in `ctx`'s session from `issues` (`AgentSpec.issues`, `ops::agent::start_agent`;
/// an automation's run on an issue event): its origins, kept for PR feedback whether it is on or
/// not, so the issues' later comments can reach it.
pub fn record_origins(ctx: &Ctx, agent_id: &str, name: &str, issues: &[AgentIssue]) {
    let origins = issues::origins_of(&ctx.herdr_session, agent_id, name, issues, now_ms());
    if origins.is_empty() {
        return;
    }
    let numbers: Vec<u32> = origins.iter().map(|o| o.number).collect();
    let svc = service(&ctx.paths.home);
    svc.with(|d| {
        for o in origins {
            d.record_origin(o);
        }
    });
    info!(session = %ctx.herdr_session, agent = %agent_id, issues = ?numbers, "PR feedback: the agent's issues are kept for their comments");
    svc.publish(ctx);
}

/// Agent `from` goes on as `to` in a new omp session (`crate::restart`: an ended card whose omp
/// never saved its session starts again): the issues it started from, and their comments waiting
/// for it, are `to`'s now.
pub fn hand_over(ctx: &Ctx, from: &str, to: &str, name: &str) {
    if from == to || to.is_empty() {
        return;
    }
    let svc = service(&ctx.paths.home);
    if svc.with(|d| d.hand_over(&ctx.herdr_session, from, to, name)) {
        info!(session = %ctx.herdr_session, %from, %to, "PR feedback: the agent's issues go on with its new session");
        svc.publish(ctx);
    }
}

impl Service {
    fn open(file: PathBuf) -> Service {
        let data = StoreData::load(&file);
        // What the file holds already (none when it is missing): a round that changes nothing
        // after the daemon starts writes nothing either.
        let saved = if file.exists() {
            serde_json::to_vec(&data).map_or(0, |b| content_hash(&b))
        } else {
            0
        };
        Service {
            data: Mutex::new(data),
            file,
            daemon: Mutex::new(Weak::new()),
            kick: tokio::sync::Notify::new(),
            sending: tokio::sync::Mutex::new(()),
            batch: AtomicI64::new(store::BATCH_MS),
            auto_tries: Mutex::new(HashMap::new()),
            dirty: AtomicBool::new(false),
            saved: AtomicU64::new(saved),
        }
    }

    /// How long an issue's comments wait for more ([`Service::batch`]).
    fn batch(&self) -> tf_proto::Millis {
        self.batch.load(Ordering::Relaxed)
    }

    fn read<R>(&self, f: impl FnOnce(&StoreData) -> R) -> R {
        f(&self.data.lock().unwrap())
    }

    /// A change, written down at once (with whatever was noted before it).
    fn with<R>(&self, f: impl FnOnce(&mut StoreData) -> R) -> R {
        let mut data = self.data.lock().unwrap();
        let out = f(&mut data);
        self.save(&data);
        out
    }

    /// A change of the watch's, written down at the end of its round ([`Self::flush`]).
    fn note<R>(&self, f: impl FnOnce(&mut StoreData) -> R) -> R {
        let out = f(&mut self.data.lock().unwrap());
        self.dirty.store(true, Ordering::Relaxed);
        out
    }

    /// Changes the settings, once they are saved.
    fn change<R>(&self, f: impl FnOnce(&mut StoreData) -> Result<R, ApiError>) -> Result<R, ApiError> {
        let mut data = self.data.lock().unwrap();
        let mut next = data.clone();
        let out = f(&mut next)?;
        self.write(&next)?;
        *data = next;
        Ok(out)
    }

    /// Writes down what was noted, if anything.
    fn flush(&self) {
        if self.dirty.load(Ordering::Relaxed) {
            self.save(&self.data.lock().unwrap());
        }
    }

    /// [`Self::write`]; what can't be written now the end of the next round writes.
    fn save(&self, data: &StoreData) {
        match self.write(data) {
            Ok(()) => self.dirty.store(false, Ordering::Relaxed),
            Err(e) => {
                self.dirty.store(true, Ordering::Relaxed);
                warn!("PR feedback: {}", e.message);
            }
        }
    }

    /// Writes `data` (atomically, fsynced), unless the file holds it already: a round that found
    /// nothing new (GitHub's 304s) writes nothing.
    fn write(&self, data: &StoreData) -> Result<(), ApiError> {
        let failed = |e: std::io::Error| ApiError::new("io_error", format!("write {}: {e}", self.file.display()));
        let bytes = serde_json::to_vec(data).map_err(|e| failed(e.into()))?;
        let hash = content_hash(&bytes);
        if self.saved.load(Ordering::Relaxed) != hash {
            crate::paths::write_atomic(&self.file, &bytes).map_err(failed)?;
            self.saved.store(hash, Ordering::Relaxed);
        }
        Ok(())
    }

    async fn run(self: Arc<Self>, every: Duration, cancel: CancellationToken) {
        let mut next = tokio::time::Instant::now() + FIRST;
        loop {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = self.kick.notified() => {}
                _ = tokio::time::sleep_until(next) => {}
            }
            next = tokio::time::Instant::now() + every;
            let Some(daemon) = self.daemon.lock().unwrap().upgrade() else {
                return;
            };
            watch::round(&self, &daemon).await;
        }
    }

    /// Shows the session what it holds now (`HostInfo.prFeedback`).
    fn publish(&self, ctx: &Ctx) {
        let batch = self.batch();
        ctx.state
            .set_pr_feedback(self.read(|d| d.info(&ctx.herdr_session, batch)));
    }

    /// Every session of the daemon sees it ([`Self::publish`]).
    async fn publish_all(&self, ctx: &Ctx) {
        match ctx.daemon() {
            Some(d) => {
                for c in d.all_ctxs().await {
                    self.publish(&c);
                }
            }
            None => self.publish(ctx),
        }
    }

    /// `items` (all of the agent's waiting ones when empty; auto-send's own when `auto`) to their
    /// agent as one message, once: they are settled on disk as sent before it goes out (a crash
    /// never sends them twice) and put back when it can't go. Returns the message, what it sent and
    /// whether the agent was parked (it resumes with it). Auto-send's go only to a live agent, on
    /// a path that never resumes or revives one (`ops::agent::prompt_live`, which looks again under
    /// this delivery's lock right before it sends).
    async fn deliver(
        &self,
        ctx: &Ctx,
        agent_id: &str,
        ids: &[String],
        auto: bool,
        client: &ClientHandle,
    ) -> Result<(String, Vec<String>, bool), ApiError> {
        let _one = self.sending.lock().await;
        // Auto-send never revives a Done agent (parked, or marked done since it took the feedback):
        // the round hands what it took to the user instead (`StoreData::unauto`).
        if auto && ctx.state.agent(agent_id).is_some_and(|a| done(&a)) {
            return Err(ApiError::new(
                "parked",
                "The agent is done: auto-send doesn't revive it",
            ));
        }
        let session = ctx.herdr_session.clone();
        let items = if auto {
            let batch = self.batch();
            self.with(|d| d.auto_ready(&session, agent_id, now_ms(), batch))
        } else {
            self.read(|d| d.waiting(&session, agent_id, ids))
        };
        if items.is_empty() {
            return Err(nothing_waits());
        }
        let text = message::compose(&items);
        let sent: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
        let revived = ctx
            .state
            .agent(agent_id)
            .is_some_and(|a| a.parked.is_some());
        let undo = self.with(|d| d.sent(&sent, !auto, now_ms()));
        let first = undo.rounds.first().map(|(k, _)| k.clone());
        let params = PromptParams {
            agent_id: agent_id.to_string(),
            text: text.clone(),
            images: Vec::new(),
            // What the user sends is for now: it joins the turn that runs and ends a `wait` the
            // agent sits in, as a message of theirs does. What goes by itself waits for its end.
            delivery: if auto { Delivery::FollowUp } else { Delivery::Auto },
            send_id: None,
        };
        let went = if auto {
            crate::ops::agent::prompt_live(ctx, params, client).await
        } else {
            crate::ops::agent::prompt(ctx, params, client).await
        };
        if let Err(e) = went {
            self.with(|d| d.restore(undo));
            return Err(e);
        }
        let round = first.and_then(|t| {
            self.read(|d| {
                d.thread_state(&t).map(|(rounds, _)| {
                    (
                        rounds,
                        d.settings(t.key.forge, &t.key.repo)
                            .map_or(0, |s| s.max_rounds),
                    )
                })
            })
        });
        let (title, detail) = message::sent_words(&items, if auto { round } else { None });
        ctx.state
            .record_activity(agent_id, ActivityKind::Prompted, title, Some(detail));
        info!(agent = %agent_id, items = sent.len(), auto, revived, device = %client.info().device, "PR feedback: sent to the agent");
        self.publish(ctx);
        Ok((text, sent, revived))
    }
}

/// A hash of the store's serialized contents ([`Service::save`]).
fn content_hash(bytes: &[u8]) -> u64 {
    use std::hash::Hasher as _;
    let mut h = twox_hash::XxHash64::with_seed(0);
    h.write(bytes);
    h.finish()
}

fn nothing_waits() -> ApiError {
    ApiError::new("not_found", "No feedback waits for this agent")
        .with_hint("It was sent, taken into a composer or dismissed already")
}

/// An agent the user is done with: parked, or marked done. Auto-send never sends to it (a message
/// would bring it back).
pub(crate) fn done(a: &Agent) -> bool {
    a.parked.is_some() || a.archived
}

/// The device auto-send's messages come from (the author the transcript names).
fn auto_client() -> ClientHandle {
    let info = ClientInfo {
        app: "tf-hostd".into(),
        version: crate::HOSTD_VERSION.into(),
        platform: std::env::consts::OS.into(),
        device: "PR feedback".into(),
        features: None,
    };
    ClientHandle::new("pr-feedback".into(), info)
}

/// `prFeedback.*`.
pub async fn handle(ctx: &Ctx, req: HostMethod, client: &ClientHandle) -> Result<Value, ApiError> {
    use HostMethod as M;
    let svc = service(&ctx.paths.home);
    match req {
        M::PrFeedbackConfigReq(_) => to_value(config(ctx, &svc).await),
        M::PrFeedbackConfigSet(p) => {
            let wake = svc.change(|d| d.configure(p.enabled, p.repo.as_ref()))?;
            info!(enabled = ?p.enabled, repo = ?p.repo.as_ref().map(|r| &r.repo), device = %client.info().device, "PR feedback: settings changed");
            if wake {
                svc.kick.notify_one();
            }
            svc.publish_all(ctx).await;
            crate::reviews::settings_changed(ctx).await;
            to_value(config(ctx, &svc).await)
        }
        M::PrFeedbackSend(p) => to_value(send(ctx, &svc, p, client).await?),
        M::PrFeedbackEdit(p) => to_value(edit(ctx, &svc, p)?),
        M::PrFeedbackDismiss(p) => {
            dismiss(ctx, &svc, &p.agent_id, &p.ids)?;
            to_value(Empty {})
        }
        M::PrFeedbackPause(p) => {
            let key = PullKey {
                forge: p.forge.unwrap_or(Forge::Github),
                repo: p.repo.clone(),
                number: p.number,
                issue: p.issue,
            };
            if p.issue {
                // The board is asked with PR feedback's data unlocked.
                let agents: Vec<String> = svc.read(|d| {
                    d.origins
                        .iter()
                        .filter(|o| o.session == ctx.herdr_session && o.key() == key)
                        .map(|o| o.agent_id.clone())
                        .collect()
                });
                let live: HashSet<String> = agents
                    .into_iter()
                    .filter(|id| ctx.state.agent(id).is_some_and(|a| !done(&a)))
                    .collect();
                svc.with(|d| {
                    d.pause_issue(
                        &ctx.herdr_session,
                        &key,
                        p.agent_id.as_deref(),
                        p.paused,
                        &|id: &str| live.contains(id),
                    )
                })?;
            } else {
                let live = svc
                    .read(|d| d.pull(&key).map(|p| p.agent_id.clone()))
                    .and_then(|id| ctx.state.agent(&id))
                    .is_some_and(|a| !done(&a));
                svc.with(|d| d.pause(&key, p.paused, live))?;
            }
            if !p.paused {
                // What auto-send held back may go now.
                svc.kick.notify_one();
            }
            svc.publish(ctx);
            to_value(Empty {})
        }
        other => Err(ApiError::new(
            "unknown_method",
            format!("{} is not a PR feedback method", other.name()),
        )),
    }
}

/// `prFeedback.config`: the settings, and the repositories open on this host without settings.
async fn config(ctx: &Ctx, svc: &Service) -> tf_proto::PrFeedbackConfig {
    let mut suggested: Vec<PrFeedbackRepoRef> = Vec::new();
    let ctxs = match ctx.daemon() {
        Some(d) => d.all_ctxs().await,
        None => vec![ctx.arc()],
    };
    // A checkout nobody works in counts too: a review request needs no more (§3.39).
    let boards: Vec<_> = ctxs.iter().map(|c| c.state.snapshot()).collect();
    let open = boards
        .iter()
        .flat_map(|b| &b.workspaces)
        .map(|w| w.repo.as_ref().map_or(&w.cwd, |r| &r.root));
    let at_work = boards
        .iter()
        .flat_map(|b| &b.agents)
        .filter(|a| a.parked.is_none() && !a.chat)
        .filter_map(|a| a.cwd.as_ref());
    let mut seen = HashSet::new();
    for dir in open.chain(at_work).filter(|d| seen.insert(*d)).take(40) {
        let Ok(Some(repo)) = crate::forge::detect(Path::new(dir)).await else {
            continue;
        };
        let r = PrFeedbackRepoRef {
            repo: repo_key(&repo),
            forge: store::wire_forge(repo.forge),
        };
        if !suggested.contains(&r) {
            suggested.push(r);
        }
    }
    svc.read(|d| d.config(suggested))
}

/// How PR feedback names a forge repository: GitHub `owner/name` (`host/owner/name` on GitHub
/// Enterprise, as gh's `--repo` takes it), GitLab `host/group/…/name`.
pub fn repo_key(repo: &crate::forge::Repo) -> String {
    match repo.forge {
        Forge::Github => repo.gh_arg(),
        Forge::Gitlab => gitlab::key_of(repo),
    }
}

/// `prFeedback.send`.
async fn send(
    ctx: &Ctx,
    svc: &Service,
    p: PrFeedbackSendParams,
    client: &ClientHandle,
) -> Result<PrFeedbackSendResult, ApiError> {
    if p.dry_run {
        let items = svc.read(|d| d.waiting(&ctx.herdr_session, &p.agent_id, &p.ids));
        if items.is_empty() {
            return Err(nothing_waits());
        }
        return Ok(PrFeedbackSendResult {
            text: message::compose(&items),
            sent: Vec::new(),
            revived: false,
        });
    }
    let (text, sent, revived) = svc.deliver(ctx, &p.agent_id, &p.ids, false, client).await?;
    Ok(PrFeedbackSendResult {
        text,
        sent,
        revived,
    })
}

/// `prFeedback.edit`: the message for the composer; the items leave the waiting list.
fn edit(ctx: &Ctx, svc: &Service, p: PrFeedbackItemsParams) -> Result<PrFeedbackEdited, ApiError> {
    let items = svc.read(|d| d.waiting(&ctx.herdr_session, &p.agent_id, &p.ids));
    if items.is_empty() {
        return Err(nothing_waits());
    }
    let text = message::compose(&items);
    let ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    svc.with(|d| d.handled(&ids, Status::Edited, now_ms()));
    ctx.state.record_activity(
        &p.agent_id,
        ActivityKind::Answered,
        "Took PR feedback into the composer".into(),
        Some(
            items
                .iter()
                .map(message::label)
                .collect::<Vec<_>>()
                .join(", "),
        ),
    );
    svc.publish(ctx);
    Ok(PrFeedbackEdited { text })
}

/// `prFeedback.dismiss`.
fn dismiss(ctx: &Ctx, svc: &Service, agent_id: &str, ids: &[String]) -> Result<(), ApiError> {
    let items = svc.read(|d| d.waiting(&ctx.herdr_session, agent_id, ids));
    if items.is_empty() {
        return Err(nothing_waits());
    }
    let ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    svc.with(|d| d.handled(&ids, Status::Dismissed, now_ms()));
    ctx.state.record_activity(
        agent_id,
        ActivityKind::Answered,
        "Dismissed PR feedback".into(),
        Some(
            items
                .iter()
                .map(message::label)
                .collect::<Vec<_>>()
                .join(", "),
        ),
    );
    svc.publish(ctx);
    Ok(())
}

/// A PR feedback notification's request id.
pub fn owns(request_id: &str) -> bool {
    request_id.starts_with(PREFIX)
}

/// `agent.answer` of a PR feedback notification: `send` hands the feedback over (Send, Revive &
/// address), `dismiss` (or a cancel) puts it aside. It never sends untrusted comments (the
/// notification offers only Open for them): the user reads those in the strip or the Inbox first.
pub async fn answer(ctx: &Ctx, p: AnswerParams, client: &ClientHandle) -> Result<(), ApiError> {
    let svc = service(&ctx.paths.home);
    let items: Vec<store::Item> = svc
        .read(|d| d.of_batch(&p.request_id[PREFIX.len()..]))
        .into_iter()
        .filter(|i| i.agent_id == p.agent_id && i.session == ctx.herdr_session)
        .collect();
    if items.is_empty() {
        return Err(nothing_waits());
    }
    let ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    match (
        p.answer.cancel,
        p.answer.choices.first().map(String::as_str),
    ) {
        (true, _) | (false, Some("dismiss")) => dismiss(ctx, &svc, &p.agent_id, &ids),
        (false, Some("send")) if items.iter().any(|i| !i.trusted) => Err(ApiError::new(
            "invalid_params",
            "Comments from outside the repository aren't sent from a notification",
        )
        .with_hint("Open the agent and send them from its feedback chips")),
        (false, Some("send")) => svc
            .deliver(ctx, &p.agent_id, &ids, false, client)
            .await
            .map(drop),
        _ => Err(ApiError::new(
            "invalid_params",
            "answer PR feedback with send or dismiss",
        )),
    }
}

/// Whether what the notification with request id `request_id` announced still waits (its pushed
/// copies stay until it doesn't, `notify::still_relevant`), also for a parked agent.
pub fn still_waits(request_id: &str) -> bool {
    DAEMON.get().is_some_and(|svc| {
        request_id
            .strip_prefix(PREFIX)
            .is_some_and(|b| svc.read(|d| d.batch_waits(b)))
    })
}
