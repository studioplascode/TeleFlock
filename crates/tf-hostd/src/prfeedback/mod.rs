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
//! * a live agent shows them as queued chips: Send hands them over as one follow-up
//!   ([`message::compose`]), Edit takes that message into the composer, Dismiss puts them aside;
//! * a parked or Done agent gets an Inbox item and a notification with Revive & address: Send
//!   resumes it with the feedback;
//! * with auto-send on for the repository, feedback from people with write access and from listed
//!   bots goes to a live agent as a follow-up by itself, up to the repository's rounds per pull
//!   request; past them, or while paused, it waits and the agent's card asks the user (Needs you,
//!   [`attach`]). Anything else needs the user's tap and reaches the agent marked untrusted.
//!
//! The app sees the waiting items in `HostInfo.prFeedback`. Notifications and the Needs-you card
//! are answered through `agent.answer` with their `prfb:…` request ids ([`answer`]).

pub mod github;
pub mod gitlab;
pub mod message;
pub mod store;
#[cfg(test)]
mod tests;
mod watch;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde_json::Value;
use tf_proto::host::ClientInfo;
use tf_proto::model::{ActivityKind, Agent, Column, NeedsKind, NeedsOption, NeedsYou, OptionTone};
use tf_proto::{
    AnswerParams, ApiError, Delivery, Empty, Forge, HostMethod, PrFeedbackEdited,
    PrFeedbackItemsParams, PrFeedbackRepoRef, PrFeedbackSendParams, PrFeedbackSendResult,
    PromptParams,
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
/// notification announced, `prfb:agent:<agent id>:<tag>` an agent's Needs-you card (the tag names
/// what it sends, [`store::card_tag`]).
const PREFIX: &str = "prfb:";
const AGENT_PREFIX: &str = "prfb:agent:";

/// One per hostd home: the settings, the watch's state and the feedback.
pub struct Service {
    file: PathBuf,
    data: Mutex<StoreData>,
    daemon: Mutex<Weak<Daemon>>,
    kick: tokio::sync::Notify,
    /// The store's `rev` each session was last shown.
    shown: Mutex<HashMap<String, u64>>,
    /// One delivery at a time, each reading what still waits under it: a piece of feedback reaches
    /// its agent once, whichever device (or auto-send) sends it.
    sending: tokio::sync::Mutex<()>,
}

static SERVICES: Mutex<Vec<(PathBuf, Arc<Service>)>> = Mutex::new(Vec::new());
/// The daemon's service (`start`): what the board ([`attach`]) and notifications ([`still_waits`]) ask.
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
    tokio::spawn(svc.run(every, daemon.shutdown.child_token()));
}

/// The watch's interval: a minute; a lab home may shorten it with `TF_HOSTD_PR_FEEDBACK_EVERY`
/// (seconds, at least 2).
fn every(paths: &crate::paths::Paths) -> Duration {
    if paths.is_default_home() {
        return EVERY;
    }
    std::env::var("TF_HOSTD_PR_FEEDBACK_EVERY")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .map_or(EVERY, |s| Duration::from_secs(s.max(2)))
}

impl Service {
    fn open(file: PathBuf) -> Service {
        Service {
            data: Mutex::new(StoreData::load(&file)),
            file,
            daemon: Mutex::new(Weak::new()),
            kick: tokio::sync::Notify::new(),
            shown: Mutex::new(HashMap::new()),
            sending: tokio::sync::Mutex::new(()),
        }
    }

    fn read<R>(&self, f: impl FnOnce(&StoreData) -> R) -> R {
        f(&self.data.lock().unwrap())
    }

    /// A change, written down at once.
    fn with<R>(&self, f: impl FnOnce(&mut StoreData) -> R) -> R {
        let mut data = self.data.lock().unwrap();
        let out = f(&mut data);
        if let Err(e) = data.save(&self.file) {
            warn!(path = %self.file.display(), "PR feedback: save failed: {e}");
        }
        out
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

    /// Shows the session what it holds now (`HostInfo.prFeedback`), and rebuilds its board when it
    /// moved (an agent's Needs-you card comes or goes, [`attach`]).
    fn publish(&self, ctx: &Ctx) {
        let info = self.read(|d| d.info(&ctx.herdr_session));
        let rev = self.read(|d| d.rev);
        let moved = self
            .shown
            .lock()
            .unwrap()
            .insert(ctx.herdr_session.clone(), rev)
            != Some(rev);
        ctx.state.set_pr_feedback(info);
        if moved {
            ctx.state.mark_dirty();
        }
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
    /// whether the agent was parked (it resumes with it).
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
            self.with(|d| d.auto_ready(&session, agent_id))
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
            delivery: Delivery::FollowUp,
        };
        if let Err(e) = crate::ops::agent::prompt(ctx, params, client).await {
            self.with(|d| d.restore(undo));
            return Err(e);
        }
        let round = first.and_then(|k| {
            self.read(|d| {
                d.pull(&k).map(|p| {
                    (
                        p.rounds,
                        d.settings(k.forge, &k.repo).map_or(0, |s| s.max_rounds),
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

fn nothing_waits() -> ApiError {
    ApiError::new("not_found", "No PR feedback waits for this agent")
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
            let wake = svc.with(|d| d.configure(p.enabled, p.repo.as_ref()))?;
            info!(enabled = ?p.enabled, repo = ?p.repo.as_ref().map(|r| &r.repo), device = %client.info().device, "PR feedback: settings changed");
            if wake {
                svc.kick.notify_one();
            }
            svc.publish_all(ctx).await;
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
            };
            let live = svc
                .read(|d| d.pull(&key).map(|p| p.agent_id.clone()))
                .and_then(|id| ctx.state.agent(&id))
                .is_some_and(|a| !done(&a));
            svc.with(|d| d.pause(&key, p.paused, live))?;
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

/// `prFeedback.config`: the settings, and the repositories of this host's agents without settings.
async fn config(ctx: &Ctx, svc: &Service) -> tf_proto::PrFeedbackConfig {
    let mut suggested: Vec<PrFeedbackRepoRef> = Vec::new();
    let ctxs = match ctx.daemon() {
        Some(d) => d.all_ctxs().await,
        None => vec![ctx.arc()],
    };
    let mut dirs: Vec<String> = ctxs
        .iter()
        .flat_map(|c| c.state.snapshot().agents)
        .filter(|a| a.parked.is_none() && !a.chat)
        .filter_map(|a| a.cwd)
        .collect();
    dirs.sort();
    dirs.dedup();
    for dir in dirs.iter().take(40) {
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

/// A request id of PR feedback's (a notification's or a Needs-you card's).
pub fn owns(request_id: &str) -> bool {
    request_id.starts_with(PREFIX)
}

/// A Needs-you card's request id: `prfb:agent:<agent id>:<tag>`, the tag naming what it sends
/// ([`store::card_tag`]).
fn card_request(agent_id: &str, items: &[store::Item]) -> String {
    format!("{AGENT_PREFIX}{agent_id}:{}", store::card_tag(items))
}

/// The agent id and tag of a Needs-you card's request id (after [`AGENT_PREFIX`]).
fn card_of(rest: &str) -> (&str, &str) {
    rest.rsplit_once(':').unwrap_or((rest, ""))
}

/// `agent.answer` of a PR feedback request: `send` hands the feedback over (Send, Revive &
/// address), `dismiss` (or a cancel) puts it aside. A Needs-you card's answer takes what the card
/// showed or nothing: when what waits changed since, it is refused (the card shows the change).
pub async fn answer(ctx: &Ctx, p: AnswerParams, client: &ClientHandle) -> Result<(), ApiError> {
    let svc = service(&ctx.paths.home);
    let items = match p.request_id.strip_prefix(AGENT_PREFIX).map(card_of) {
        Some((agent, tag)) if agent == p.agent_id => {
            let items = svc.read(|d| d.card(&ctx.herdr_session, agent));
            if !items.is_empty() && store::card_tag(&items) != tag {
                return Err(
                    ApiError::new("not_found", "The PR feedback on this card changed")
                        .with_hint("Look at the card again: it shows what waits now"),
                );
            }
            items
        }
        Some(_) => Vec::new(),
        None => svc
            .read(|d| d.of_batch(&p.request_id[PREFIX.len()..]))
            .into_iter()
            .filter(|i| i.agent_id == p.agent_id && i.session == ctx.herdr_session)
            .collect(),
    };
    if items.is_empty() {
        return Err(nothing_waits());
    }
    let ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    match (
        p.answer.cancel,
        p.answer.choices.first().map(String::as_str),
    ) {
        (true, _) | (false, Some("dismiss")) => dismiss(ctx, &svc, &p.agent_id, &ids),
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
    let Some(svc) = DAEMON.get() else {
        return false;
    };
    // A Needs-you card's push holds while anything of its agent's waits, whatever the card shows
    // now (an answer to an out-of-date card is refused, `answer`).
    match request_id.strip_prefix(AGENT_PREFIX).map(card_of) {
        Some((agent, _)) => svc.read(|d| {
            d.items
                .iter()
                .any(|i| i.status == Status::Waiting && i.agent_id == agent)
        }),
        None => request_id
            .strip_prefix(PREFIX)
            .is_some_and(|b| svc.read(|d| d.batch_waits(b))),
    }
}

/// The board's agents of `session` (`state::Store::rebuild`): an agent that rests in Review while
/// auto-send stopped for its pull request (the round cap, or paused) asks the user, Needs you
/// with a card that sends or dismisses what waits. Only when the agent asks nothing else.
pub fn attach(session: &str, agents: &mut [Agent]) {
    let Some(svc) = DAEMON.get() else { return };
    let needs = svc.read(|d| d.needs(session));
    if needs.is_empty() {
        return;
    }
    for a in agents.iter_mut() {
        if a.parked.is_some() || a.archived || a.needs.is_some() || a.column != Column::Review {
            continue;
        }
        let Some(n) = needs.get(&a.id) else { continue };
        let (question, detail) = message::needs_words(n);
        let count = n.waiting.len();
        a.needs = Some(NeedsYou {
            kind: NeedsKind::Confirm,
            request_id: Some(card_request(&a.id, &n.waiting)),
            since: n.since,
            title: "PR feedback".into(),
            question,
            detail: Some(detail),
            options: vec![
                NeedsOption {
                    id: "send".into(),
                    label: if count == 1 {
                        "Send it".into()
                    } else {
                        format!("Send all {count}")
                    },
                    description: None,
                    recommended: false,
                    tone: OptionTone::Primary,
                },
                NeedsOption {
                    id: "dismiss".into(),
                    label: "Dismiss".into(),
                    description: None,
                    recommended: false,
                    tone: OptionTone::Neutral,
                },
            ],
            multi: false,
            allow_other: false,
            allow_chat: false,
            command: None,
            answerable: true,
            context: None,
            step: None,
            browser: false,
            secret: None,
        });
        a.column = Column::Needs;
    }
}
